param(
  [Parameter(Mandatory = $true)][string]$Name,
  [Parameter(Mandatory = $true)][string]$Evidence,
  [string]$Command = '',
  [string]$CommandFile = '',
  [string]$WorkingDirectory = '',
  [int]$TimeoutSeconds = 3600
)
# Creates a one-time scheduled task in the signed-in desktop session at normal priority, runs one
# command there, waits for it, then deletes the task. ASCII only: Windows PowerShell reads this
# file with the ANSI code page (schtasks /Create gives no priority switch: default is below normal).
$ErrorActionPreference = 'Continue'
[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)

$taskName = 'mousecrew-w1b-' + $Name
$evidenceDir = [IO.Path]::GetFullPath($Evidence)
New-Item -ItemType Directory -Force -Path $evidenceDir | Out-Null
$runScript = Join-Path $evidenceDir ($Name + '-run.ps1')
$logPath = Join-Path $evidenceDir ($Name + '-task.log')
$exitPath = Join-Path $evidenceDir ($Name + '-task.exit')
$taskXml = Join-Path $evidenceDir ($Name + '-task.xml')
$schtasks = Join-Path $env:SystemRoot 'System32\schtasks.exe'
$powershell = Join-Path $env:SystemRoot 'System32\WindowsPowerShell\v1.0\powershell.exe'

function L($s) { [Console]::Out.WriteLine('SESSION_TASK ' + $s) }

if ($CommandFile) { $Command = (Get-Content -LiteralPath $CommandFile -Raw).Trim() }
if (-not $Command) { throw 'Pass -Command or -CommandFile.' }

foreach ($stale in @($logPath, $exitPath)) { if (Test-Path -LiteralPath $stale) { Remove-Item -LiteralPath $stale -Force } }

$template = @'
$ErrorActionPreference = 'Continue'
__PREAMBLE__
& {
__COMMAND__
} *> "__LOG__"
$code = $LASTEXITCODE
if ($null -eq $code) { $code = 0 }
Set-Content -LiteralPath "__EXIT__" -Value $code
exit $code
'@
$preamble = $(if ($WorkingDirectory) { 'Set-Location "' + $WorkingDirectory + '"' } else { '' })
$body = $template.Replace('__PREAMBLE__', $preamble).Replace('__COMMAND__', $Command).Replace('__LOG__', $logPath).Replace('__EXIT__', $exitPath)
Set-Content -LiteralPath $runScript -Value $body -Encoding UTF8

$taskCommand = '"' + $powershell + '" -NoProfile -NonInteractive -ExecutionPolicy Bypass -File "' + $runScript + '"'
$startAt = (Get-Date).AddMinutes(10).ToString('HH:mm')
& $schtasks /Create /TN $taskName /TR $taskCommand /SC ONCE /ST $startAt /RL LIMITED /IT /F | Out-Null
if ($LASTEXITCODE -ne 0) { throw ('schtasks /Create failed: ' + $LASTEXITCODE) }

$plain = ((& $schtasks /Query /TN $taskName /XML) -join "`n")
if ($plain -notmatch '<Priority>') { L 'default task xml has no Priority element (default 7, below normal)' }
$priority = '<Priority>4</Priority>'
if ($plain -match '<MultipleInstancesPolicy>') {
  $withPriority = $plain -replace '<MultipleInstancesPolicy>', ($priority + "`r`n    <MultipleInstancesPolicy>")
} else {
  throw 'The task xml has no MultipleInstancesPolicy element to anchor the priority.'
}
Set-Content -LiteralPath $taskXml -Value $withPriority -Encoding Unicode
& $schtasks /Create /TN $taskName /XML $taskXml /F | Out-Null
if ($LASTEXITCODE -ne 0) { throw ('schtasks /Create /XML failed: ' + $LASTEXITCODE) }

$verify = ((& $schtasks /Query /TN $taskName /XML) -join "`n")
$task = [xml]$verify
$readPriority = [string]$task.Task.Settings.Priority
L ('task priority ' + $readPriority + ' logon ' + $task.Task.Principals.Principal.LogonType + ' runlevel ' + $task.Task.Principals.Principal.RunLevel)
if ($readPriority -ne '4') { throw ('priority was not applied: ' + $readPriority) }

& $schtasks /Run /TN $taskName | Out-Null
if ($LASTEXITCODE -ne 0) { throw ('schtasks /Run failed: ' + $LASTEXITCODE) }
L ('started ' + $Name + ' at ' + (Get-Date).ToUniversalTime().ToString('s'))

$deadline = (Get-Date).AddSeconds($TimeoutSeconds)
$exitCode = $null
$polls = 0
while ((Get-Date) -lt $deadline) {
  if (Test-Path -LiteralPath $exitPath) {
    Start-Sleep -Milliseconds 300
    $exitCode = [int]((Get-Content -LiteralPath $exitPath -Raw).Trim())
    break
  }
  $polls++
  if ($polls % 20 -eq 0) {
    $state = ((& $schtasks /Query /TN $taskName /FO LIST /V 2>&1) -join "`n")
    if ($state -match 'Status:\s*Ready' -and -not (Test-Path -LiteralPath $exitPath) -and $polls -ge 40) {
      L 'the task finished without writing an exit code; the wrapper likely failed to parse'
      if (Test-Path -LiteralPath $logPath) { Get-Content -LiteralPath $logPath -Tail 20 }
      $exitCode = 125
      break
    }
  }
  Start-Sleep -Milliseconds 500
}

if ($exitCode -eq $null) {
  $info = ((& $schtasks /Query /TN $taskName /FO LIST /V 2>&1) -join "`n")
  L ('timed out after ' + $TimeoutSeconds + 's; state: ' + $(if ($info -match 'Status:\s*(\S+)') { $Matches[1] } else { 'unknown' }))
  if (Test-Path -LiteralPath $logPath) { Get-Content -LiteralPath $logPath -Tail 20 }
  $exitCode = 124
}

& $schtasks /Delete /TN $taskName /F | Out-Null
$left = ((& $schtasks /Query /TN $taskName 2>&1) -join ' ')
L ('exit ' + $exitCode + ' task removed ' + (-not ($left -match [regex]::Escape($taskName))))
if (Test-Path -LiteralPath $logPath) { Get-Content -LiteralPath $logPath -Tail 25 }
exit $exitCode