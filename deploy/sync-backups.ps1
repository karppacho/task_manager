# Windows PowerShell 5.1. Downloads only completed backups; never changes the server.
[CmdletBinding()]
param(
    [string]$Server,
    [ValidateRange(1, 65535)][int]$Port = 22,
    [string]$IdentityFile = (Join-Path $env:USERPROFILE '.ssh\id_ed25519_taskmanager'),
    [string]$BackupDirectory = (Join-Path ([Environment]::GetFolderPath('MyDocuments')) 'TaskManager Backups'),
    [string]$RemoteRoot = '/opt/task-manager',
    [string]$SshExecutable = 'ssh.exe',
    [string]$ScpExecutable = 'scp.exe',
    [string]$ConfigPath,
    [switch]$InitializeOnly
)

Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'

function Assert-PlainPath([string]$Path) {
    $current = [IO.Path]::GetFullPath($Path)
    while ($current) {
        if (Test-Path -LiteralPath $current) {
            if ((Get-Item -LiteralPath $current -Force).Attributes -band [IO.FileAttributes]::ReparsePoint) {
                throw 'A configured path contains a symlink or junction.'
            }
        }
        $parent = [IO.Path]::GetDirectoryName($current)
        if ($parent -eq $current) { break }
        $current = $parent
    }
}

function Assert-InBackupDirectory([string]$Path) {
    $absolute = [IO.Path]::GetFullPath($Path)
    if (-not $absolute.StartsWith($script:backupRoot + [IO.Path]::DirectorySeparatorChar, [StringComparison]::OrdinalIgnoreCase)) {
        throw 'A destination escapes the backup directory.'
    }
    Assert-PlainPath $absolute
    return $absolute
}

function Initialize-PrivateDirectory([string]$Path) {
    Assert-PlainPath $Path
    $sid = [Security.Principal.WindowsIdentity]::GetCurrent().User
    $marker = Join-Path $Path '.taskmanager-backup-sync.json'
    if (Test-Path -LiteralPath $Path) {
        if (-not (Get-Item -LiteralPath $Path -Force).PSIsContainer) { throw 'Backup destination is not a directory.' }
        if (Test-Path -LiteralPath $marker) {
            Assert-PlainPath $marker
            $owner = Get-Content -LiteralPath $marker -Raw | ConvertFrom-Json
            if ($owner.schema -ne 1 -or $owner.ownerSid -ne $sid.Value) { throw 'Backup directory ownership marker does not match.' }
            $existingAcl = Get-Acl -LiteralPath $Path
            $rules = @($existingAcl.Access)
            $allowedSids = @($sid.Value, 'S-1-5-18')
            if (-not $existingAcl.AreAccessRulesProtected -or $rules.Count -ne 2) { throw 'Backup directory permissions were changed; inspect them before syncing.' }
            foreach ($rule in $rules) {
                if ($rule.IdentityReference.Translate([Security.Principal.SecurityIdentifier]).Value -notin $allowedSids -or $rule.AccessControlType -ne 'Allow' -or $rule.FileSystemRights -ne 'FullControl' -or $rule.InheritanceFlags -ne 'ContainerInherit, ObjectInherit') { throw 'Backup directory permissions were changed; inspect them before syncing.' }
            }
            # Do not reapply ACLs during another process's exclusive lock.
            return
        } elseif (@(Get-ChildItem -LiteralPath $Path -Force).Count -ne 0) {
            throw 'Refusing to change permissions of an existing nonempty unmarked directory.'
        }
    } else {
        [void][IO.Directory]::CreateDirectory($Path)
    }
    # Protect this dedicated directory only. Existing unrelated directories are never changed.
    $acl = New-Object Security.AccessControl.DirectorySecurity
    $acl.SetOwner($sid)
    $acl.SetAccessRuleProtection($true, $false)
    $inheritance = [Security.AccessControl.InheritanceFlags]'ContainerInherit, ObjectInherit'
    foreach ($identity in @($sid, (New-Object Security.Principal.SecurityIdentifier('S-1-5-18')))) {
        $rule = New-Object Security.AccessControl.FileSystemAccessRule($identity, 'FullControl', $inheritance, 'None', 'Allow')
        [void]$acl.AddAccessRule($rule)
    }
    Set-Acl -LiteralPath $Path -AclObject $acl
    if (-not (Test-Path -LiteralPath $marker)) {
        @{ schema = 1; ownerSid = $sid.Value } | ConvertTo-Json | Set-Content -LiteralPath $marker -Encoding UTF8
    }
}

function Assert-Archive([string]$Path, $Descriptor) {
    Assert-PlainPath $Path
    $file = Get-Item -LiteralPath $Path -Force
    if ($file.PSIsContainer -or $file.Length -ne [long]$Descriptor.bytes) { throw 'Backup size verification failed; no existing archive was overwritten.' }
    $hash = (Get-FileHash -LiteralPath $Path -Algorithm SHA256).Hash
    if ($hash -ine $Descriptor.sha256) { throw 'Backup checksum verification failed; no existing archive was overwritten.' }
}

function Write-SyncStatus([string]$State, [string]$Failure) {
    $destination = Assert-InBackupDirectory (Join-Path $script:backupRoot 'last-sync.json')
    if (Test-Path -LiteralPath $destination) {
        $old = Get-Content -LiteralPath $destination -Raw | ConvertFrom-Json
        if ($old.schema -ne 1 -or $old.kind -ne 'taskmanager-backup-sync-status') { throw 'Refusing to replace an unrelated status file.' }
    }
    $record = [ordered]@{
        schema = 1; kind = 'taskmanager-backup-sync-status'; attemptedAt = $script:attemptedAt
        successfulAt = $null; status = $State; downloaded = $script:downloaded
        existingVerified = $script:existing; latestSourceAt = $script:latestSourceAt
        failure = $Failure
    }
    if ($State -eq 'success') { $record.successfulAt = [DateTimeOffset]::UtcNow.ToString('o') }
    elseif ($null -ne $script:previousSuccessfulAt) { $record.successfulAt = $script:previousSuccessfulAt }
    $temporary = Assert-InBackupDirectory ($destination + '.' + [Guid]::NewGuid().ToString('N') + '.partial')
    try {
        [IO.File]::WriteAllText($temporary, ($record | ConvertTo-Json), (New-Object Text.UTF8Encoding($false)))
        [void](Assert-InBackupDirectory $destination)
        if (Test-Path -LiteralPath $destination) { [IO.File]::Replace($temporary, $destination, [System.Management.Automation.Language.NullString]::Value) }
        else { Move-Item -LiteralPath $temporary -Destination $destination -ErrorAction Stop }
    } finally {
        if (Test-Path -LiteralPath $temporary) { Remove-Item -LiteralPath (Assert-InBackupDirectory $temporary) }
    }
}

$lock = $null
$partial = $null
$statusReady = $false
$script:attemptedAt = [DateTimeOffset]::UtcNow.ToString('o')
$script:previousSuccessfulAt = $null
$script:downloaded = 0
$script:existing = 0
$script:latestSourceAt = $null
try {
    if ($ConfigPath) {
        Assert-PlainPath $ConfigPath
        $config = Get-Content -LiteralPath $ConfigPath -Raw | ConvertFrom-Json
        foreach ($name in @('Server', 'Port', 'IdentityFile', 'BackupDirectory', 'RemoteRoot', 'SshExecutable', 'ScpExecutable')) {
            Set-Variable -Name $name -Value $config.$name
        }
    }
    if ($Server -cnotmatch '^[a-z_][a-z0-9_-]*@(?:[A-Za-z0-9](?:[A-Za-z0-9.-]*[A-Za-z0-9])?)$') { throw 'Unsupported SSH server name.' }
    if ($Port -lt 1 -or $Port -gt 65535) { throw 'Invalid SSH port.' }
    if ($RemoteRoot -cnotmatch '^/(?:[A-Za-z0-9_-]+/)*[A-Za-z0-9_-]+$') { throw 'Unsupported remote root.' }
    $script:backupRoot = [IO.Path]::GetFullPath($BackupDirectory).TrimEnd('\', '/')
    Initialize-PrivateDirectory $script:backupRoot
    $lockPath = Assert-InBackupDirectory (Join-Path $script:backupRoot '.sync.lock')
    try { $lock = [IO.File]::Open($lockPath, 'OpenOrCreate', 'ReadWrite', 'None') }
    catch [IO.IOException] { throw 'Another backup sync is already running, or the lock cannot be opened.' }
    if ($InitializeOnly) { Write-Output 'Backup directory initialized.'; return }
    $statusPath = Assert-InBackupDirectory (Join-Path $script:backupRoot 'last-sync.json')
    if (Test-Path -LiteralPath $statusPath) {
        $oldStatus = Get-Content -LiteralPath $statusPath -Raw | ConvertFrom-Json
        if ($oldStatus.schema -ne 1 -or $oldStatus.kind -ne 'taskmanager-backup-sync-status') { throw 'Refusing to replace an unrelated status file.' }
        $script:previousSuccessfulAt = $oldStatus.successfulAt
    }
    $statusReady = $true
    $IdentityFile = [IO.Path]::GetFullPath($IdentityFile)
    Assert-PlainPath $IdentityFile
    if (-not (Test-Path -LiteralPath $IdentityFile -PathType Leaf)) { throw 'SSH identity file is missing.' }
    $ssh = (Get-Command $SshExecutable -ErrorAction Stop).Source
    $scp = (Get-Command $ScpExecutable -ErrorAction Stop).Source
    $options = @('-o', 'BatchMode=yes', '-o', 'IdentitiesOnly=yes', '-o', 'StrictHostKeyChecking=yes', '-o', 'ConnectTimeout=15', '-o', 'ServerAliveInterval=15', '-o', 'ServerAliveCountMax=3', '-i', $IdentityFile)
    $sshArgs = $options + @('-p', [string]$Port, $Server, "python3 $RemoteRoot/deploy/backup.py list --json")
    $raw = @(& $ssh @sshArgs 2>$null)
    if ($LASTEXITCODE -ne 0) { throw 'SSH backup listing failed. Check connectivity, host key and key authorization.' }
    $json = ($raw -join "`n").Trim()
    if (-not ($json.StartsWith('[') -and $json.EndsWith(']'))) { throw 'The server returned an invalid backup list.' }
    $parsed = ConvertFrom-Json -InputObject $json
    $descriptors = @()
    if ($json -notmatch '^\[\s*\]$') { $descriptors = @($parsed) }
    $seen = @{}
    # Validate the entire listing before downloading any archive.
    foreach ($item in $descriptors) {
        if ($item.schema -isnot [int] -or $item.schema -ne 1 -or $item.archive -isnot [string] -or $item.sha256 -isnot [string] -or $item.archive -cnotmatch '^taskmanager-backup-[0-9]{8}T[0-9]{6}Z-[0-9a-f]{6}\.tar\.gz$' -or $item.sha256 -cnotmatch '^[0-9a-f]{64}$') { throw 'Invalid backup descriptor.' }
        if (($item.bytes -isnot [int] -and $item.bytes -isnot [long]) -or $item.bytes -le 0) { throw 'Invalid backup size.' }
        if ($item.createdAt -isnot [string] -or $item.createdAt -cnotmatch '^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|\+00:00)$') { throw 'Invalid backup timestamp.' }
        [void][DateTimeOffset]::Parse($item.createdAt, [Globalization.CultureInfo]::InvariantCulture)
        if ($seen.ContainsKey($item.archive)) { throw 'Duplicate archive in backup listing.' }
        $seen[$item.archive] = $true
    }
    if ($descriptors.Count -gt 0) {
        $script:latestSourceAt = ($descriptors | ForEach-Object { [DateTimeOffset]::Parse($_.createdAt, [Globalization.CultureInfo]::InvariantCulture) } | Sort-Object -Descending | Select-Object -First 1).ToUniversalTime().ToString('o')
    }
    foreach ($item in ($descriptors | Sort-Object archive)) {
        $destination = Assert-InBackupDirectory (Join-Path $script:backupRoot $item.archive)
        if (Test-Path -LiteralPath $destination) {
            Assert-Archive $destination $item
            $existing++
            continue
        }
        $drive = New-Object IO.DriveInfo([IO.Path]::GetPathRoot($script:backupRoot))
        if ([decimal]$drive.AvailableFreeSpace -lt ([decimal]$item.bytes + 2GB)) {
            throw 'Insufficient disk space: this archive plus a 2 GiB reserve is required. Existing backups were preserved.'
        }
        $partial = Assert-InBackupDirectory ($destination + '.' + [Guid]::NewGuid().ToString('N') + '.partial')
        $scpArgs = $options + @('-q', '-P', [string]$Port, "${Server}:$RemoteRoot/deploy/private/backups/$($item.archive)", $partial)
        $null = & $scp @scpArgs 2>$null
        if ($LASTEXITCODE -ne 0) { throw 'Backup download failed; it will be retried on the next sync.' }
        Assert-Archive $partial $item
        # Same-directory rename publishes only a complete verified file. Never use -Force.
        [void](Assert-InBackupDirectory $destination)
        [void](Assert-InBackupDirectory $partial)
        Move-Item -LiteralPath $partial -Destination $destination -ErrorAction Stop
        $partial = $null
        $downloaded++
    }
    Write-Output "Backup sync complete: downloaded=$downloaded existingVerified=$existing. No archives deleted."
    if ($descriptors.Count -eq 0) { throw 'The server has no completed backups.' }
    $latest = ($descriptors | ForEach-Object { [DateTimeOffset]::Parse($_.createdAt, [Globalization.CultureInfo]::InvariantCulture) } | Sort-Object -Descending | Select-Object -First 1)
    if ($latest -lt [DateTimeOffset]::UtcNow.AddHours(-36)) { throw 'Latest completed backup is older than 36 hours. Downloads were retained; inspect the nightly server job.' }
    Write-SyncStatus 'success' $null
} catch {
    if ($statusReady) {
        $safeFailure = 'Backup synchronization failed. Check connectivity, configuration and completed archive integrity.'
        if ($_.Exception.Message -match '^(Insufficient disk space:|SSH backup listing failed\.|Backup download failed;|Backup size verification failed;|Backup checksum verification failed;|Invalid backup |Duplicate archive |Latest completed backup is older than|The server has no completed backups\.|SSH identity file is missing\.)') { $safeFailure = $_.Exception.Message }
        try { Write-SyncStatus 'error' $safeFailure } catch { [Console]::Error.WriteLine('Could not update the protected backup status file.') }
    }
    [Console]::Error.WriteLine('Backup sync failed: ' + $_.Exception.Message)
    exit 1
} finally {
    if ($partial -and (Test-Path -LiteralPath $partial)) {
        $safePartial = Assert-InBackupDirectory $partial
        Remove-Item -LiteralPath $safePartial -ErrorAction SilentlyContinue
    }
    if ($lock) { $lock.Dispose() }
}
