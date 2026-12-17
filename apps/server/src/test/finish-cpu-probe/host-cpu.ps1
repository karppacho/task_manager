param([Parameter(Mandatory=$true)][ValidatePattern('^[a-f0-9]{40}$')][string]$ExpectedProbeSha)
$ErrorActionPreference='Stop'
$probeRoot=[IO.Path]::GetFullPath((Join-Path $PSScriptRoot '../../../../..'))
if ((Split-Path -Leaf $probeRoot) -ne 'tm-finish-l-cpu-probe') { throw 'Wrong owned probe root' }
if ((git -C $probeRoot rev-parse HEAD) -ne $ExpectedProbeSha -or (git -C $probeRoot branch --show-current) -ne 'finish/l-cpu-probe' -or (git -C $probeRoot status --porcelain --untracked-files=no)) { throw 'Probe source changed' }
$probeOut=Join-Path $probeRoot '.tmp/finish-cpu-probe'
[IO.Directory]::CreateDirectory($probeOut) | Out-Null
$artifactOut=Join-Path $probeOut $ExpectedProbeSha
[IO.Directory]::CreateDirectory($artifactOut) | Out-Null
$probeLock=Join-Path $probeOut 'cpu-window.lock'
$probeOwner=[guid]::NewGuid().ToString()
$probeLockStream=[IO.File]::Open($probeLock,[IO.FileMode]::CreateNew,[IO.FileAccess]::Write,[IO.FileShare]::None)
try { $ownerBytes=[Text.Encoding]::UTF8.GetBytes($probeOwner);$probeLockStream.Write($ownerBytes,0,$ownerBytes.Length) } finally { $probeLockStream.Dispose() }
$probeHandle=$null
function Read-CpuSnapshot {
  $rows=@{};$skipped=0
  foreach($item in Get-Process) {
    try { $started=$item.StartTime.ToUniversalTime().ToString('o');$seconds=$item.TotalProcessorTime.TotalSeconds;$rows[$item.Id]=@{Name=$item.ProcessName;PID=$item.Id;StartUTC=$started;CpuSeconds=$seconds} }
    catch { $skipped++ }
    finally { $item.Dispose() }
  }
  return @{Rows=$rows;Skipped=$skipped}
}
try {
  $probeHandle=[IO.File]::Open((Join-Path $artifactOut 'host.json'),[IO.FileMode]::CreateNew,[IO.FileAccess]::Write,[IO.FileShare]::None)
  $before=Read-CpuSnapshot;$utc=[DateTime]::UtcNow.ToString('o');$clock=[Diagnostics.Stopwatch]::StartNew()
  Start-Sleep -Milliseconds 2000
  $after=Read-CpuSnapshot;$clock.Stop();$rows=@()
  foreach($key in $before.Rows.Keys) {
    $first=$before.Rows[$key];$last=$after.Rows[$key]
    if($last -and $last.StartUTC -eq $first.StartUTC -and $last.CpuSeconds -ge $first.CpuSeconds) {
      $delta=$last.CpuSeconds-$first.CpuSeconds
      $rows+=@{Name=$last.Name;PID=$last.PID;StartUTC=$last.StartUTC;CpuSeconds=$delta;PercentOneCore=100*$delta/$clock.Elapsed.TotalSeconds}
    }
  }
  $ownObserver=$rows|Where-Object {$_.PID -eq $PID}|Select-Object -First 1
  $report=@{Utc=$utc;ElapsedMs=$clock.Elapsed.TotalMilliseconds;LogicalProcessors=[Environment]::ProcessorCount;OwnObserverPID=$PID;OwnObserver=$ownObserver;ReadableBefore=$before.Rows.Count;ReadableAfter=$after.Rows.Count;MatchedCount=$rows.Count;UnmatchedBefore=$before.Rows.Count-$rows.Count;UnmatchedAfter=$after.Rows.Count-$rows.Count;SkippedBefore=$before.Skipped;SkippedAfter=$after.Skipped;Top=@($rows|Sort-Object -Property {$_.CpuSeconds} -Descending|Select-Object -First 10);Boundary='Partial host coverage: inaccessible, new, exited or identity-unmatched processes are excluded. Sequential reads make percentages approximate. Separate snapshot, not simultaneous with native bootstrap2s; no retrospective attribution. PID/start matched; no args/env/credentials.'}
  $bytes=[Text.Encoding]::UTF8.GetBytes(($report|ConvertTo-Json -Depth 5)+"`n");$probeHandle.Write($bytes,0,$bytes.Length)
} finally {
  if($probeHandle) {$probeHandle.Dispose()}
  if([IO.File]::ReadAllText($probeLock) -ne $probeOwner) {throw 'Probe lock owner changed; no removal'}
  [IO.File]::Delete($probeLock)
}
