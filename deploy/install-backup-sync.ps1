# Installs a current-user, passwordless Task Scheduler job; does not contact the server.
[CmdletBinding()]
param(
    [Parameter(Mandatory = $true)][string]$Server,
    [ValidateRange(1, 65535)][int]$Port = 22,
    [string]$IdentityFile = (Join-Path $env:USERPROFILE '.ssh\id_ed25519_taskmanager'),
    [string]$BackupDirectory = (Join-Path ([Environment]::GetFolderPath('MyDocuments')) 'TaskManager Backups'),
    [string]$RemoteRoot = '/opt/task-manager',
    [switch]$PrepareOnly
)
Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'
$taskName = 'TaskManager-BackupSync'
$sid = [Security.Principal.WindowsIdentity]::GetCurrent().User.Value
$description = "Task Manager backup sync schema 1; owner $sid"
$installRoot = [IO.Path]::GetFullPath((Join-Path $env:LOCALAPPDATA 'TaskManager\BackupSync'))
$scriptPath = Join-Path $installRoot 'sync-backups.ps1'
$configPath = Join-Path $installRoot 'config.json'
$IdentityFile = [IO.Path]::GetFullPath($IdentityFile)
$BackupDirectory = [IO.Path]::GetFullPath($BackupDirectory)
$powershell = Join-Path $PSHOME 'powershell.exe'
$ssh = (Get-Command ssh.exe -ErrorAction Stop).Source
$scp = (Get-Command scp.exe -ErrorAction Stop).Source
$existing = @(Get-ScheduledTask -ErrorAction Stop | Where-Object { $_.TaskName -eq $taskName -and $_.TaskPath -eq '\' })
if ($existing.Count -gt 0) {
    if ($existing[0].Principal.UserId -eq $sid) { $existingSid = $sid }
    else { $existingSid = (New-Object Security.Principal.NTAccount($existing[0].Principal.UserId)).Translate([Security.Principal.SecurityIdentifier]).Value }
    if ($existing[0].Description -ne $description -or $existingSid -ne $sid) { throw 'An unrelated scheduled task already uses this name; nothing was changed.' }
}
function Escape-Xml([string]$Value) { return [Security.SecurityElement]::Escape($Value) }
$arguments = '-NoProfile -NonInteractive -WindowStyle Hidden -ExecutionPolicy Bypass -File "' + $scriptPath + '" -ConfigPath "' + $configPath + '"'
# Explicit UTC boundary: 00:10 UTC = 03:10 Moscow, independent of the PC time zone.
$boundary = [DateTime]::UtcNow.ToString('yyyy-MM-dd') + 'T00:10:00Z'
$xml = @"
<?xml version="1.0" encoding="UTF-16"?>
<Task version="1.2" xmlns="http://schemas.microsoft.com/windows/2004/02/mit/task">
  <RegistrationInfo><Description>$(Escape-Xml $description)</Description></RegistrationInfo>
  <Triggers>
    <CalendarTrigger><Repetition><Interval>PT1H</Interval><Duration>P1D</Duration><StopAtDurationEnd>false</StopAtDurationEnd></Repetition><StartBoundary>$boundary</StartBoundary><Enabled>true</Enabled><ScheduleByDay><DaysInterval>1</DaysInterval></ScheduleByDay></CalendarTrigger>
    <LogonTrigger><Enabled>true</Enabled><UserId>$sid</UserId></LogonTrigger>
  </Triggers>
  <Principals><Principal id="Author"><UserId>$sid</UserId><LogonType>InteractiveToken</LogonType><RunLevel>LeastPrivilege</RunLevel></Principal></Principals>
  <Settings><MultipleInstancesPolicy>IgnoreNew</MultipleInstancesPolicy><DisallowStartIfOnBatteries>false</DisallowStartIfOnBatteries><StopIfGoingOnBatteries>false</StopIfGoingOnBatteries><StartWhenAvailable>true</StartWhenAvailable><RunOnlyIfNetworkAvailable>false</RunOnlyIfNetworkAvailable><AllowStartOnDemand>true</AllowStartOnDemand><Enabled>true</Enabled><WakeToRun>false</WakeToRun><ExecutionTimeLimit>PT2H</ExecutionTimeLimit></Settings>
  <Actions Context="Author"><Exec><Command>$(Escape-Xml $powershell)</Command><Arguments>$(Escape-Xml $arguments)</Arguments><WorkingDirectory>$(Escape-Xml $installRoot)</WorkingDirectory></Exec></Actions>
</Task>
"@
if ($PrepareOnly) {
    [pscustomobject]@{ TaskName = $taskName; Schedule = '03:10 Moscow, hourly thereafter and at current-user logon'; BackupDirectory = $BackupDirectory; Script = $scriptPath; Account = $sid; WakeToRun = $false; Xml = $xml }
    return
}
$source = Join-Path $PSScriptRoot 'sync-backups.ps1'
if (-not (Test-Path -LiteralPath $IdentityFile -PathType Leaf)) { throw 'SSH key is missing.' }
# Reuse the downloader's path, ownership and ACL checks for both dedicated directories.
& $powershell -NoProfile -NonInteractive -ExecutionPolicy Bypass -File $source -BackupDirectory $installRoot -InitializeOnly
if ($LASTEXITCODE -ne 0) { throw 'Could not prepare the dedicated installation directory.' }
& $powershell -NoProfile -NonInteractive -ExecutionPolicy Bypass -File $source -BackupDirectory $BackupDirectory -InitializeOnly
if ($LASTEXITCODE -ne 0) { throw 'Could not prepare the backup directory.' }
foreach ($target in @($scriptPath, $configPath)) {
    $absolute = [IO.Path]::GetFullPath($target)
    if (-not $absolute.StartsWith($installRoot + '\', [StringComparison]::OrdinalIgnoreCase)) { throw 'Installation target escaped its directory.' }
    if (Test-Path -LiteralPath $absolute) {
        $item = Get-Item -LiteralPath $absolute -Force
        if ($item.PSIsContainer -or ($item.Attributes -band [IO.FileAttributes]::ReparsePoint)) { throw 'An installation target is a directory or link; nothing will be overwritten.' }
    }
}
Copy-Item -LiteralPath $source -Destination $scriptPath -Force
@{ Server = $Server; Port = $Port; IdentityFile = $IdentityFile; BackupDirectory = $BackupDirectory; RemoteRoot = $RemoteRoot; SshExecutable = $ssh; ScpExecutable = $scp } | ConvertTo-Json | Set-Content -LiteralPath $configPath -Encoding UTF8
$null = Register-ScheduledTask -TaskName $taskName -TaskPath '\' -Xml $xml -Force -ErrorAction Stop
Write-Output "Installed $taskName. Backups: $BackupDirectory"
Write-Output 'Runs at 03:10 Moscow, hourly and at logon. This PC must be on, signed in and able to reach the server. No password stored; missed archives are downloaded on the next run. No archive retention/deletion is configured.'
