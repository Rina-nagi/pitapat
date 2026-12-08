param(
  [Parameter(Mandatory = $true)][ValidateSet('install', 'uninstall')][string]$Action,
  [Parameter(Mandatory = $true)][string]$Exe,
  [Parameter(Mandatory = $true)][string]$Evidence,
  [Parameter(Mandatory = $true)][string]$ProductName,
  [Parameter(Mandatory = $true)][string]$AppId,
  [Parameter(Mandatory = $true)][string]$InternalName,
  [string]$DataDir = '',
  [string]$InstallDir = '',
  [string]$Checkout = ''
)
# Runs inside a one-time scheduled task in the interactive session with normal priority
# (win-session-task.ps1). ASCII only: Windows PowerShell reads this file with the ANSI code page.
$ErrorActionPreference = 'Continue'
[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)

New-Item -ItemType Directory -Force -Path $Evidence | Out-Null
$logPath = Join-Path $Evidence ($Action + '.log')
$jsonPath = Join-Path $Evidence ($Action + '.json')
$uninstallKeyRoot = 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Uninstall'
if (-not $DataDir) { $DataDir = Join-Path $env:APPDATA $InternalName }
$updaterDir = Join-Path $env:LOCALAPPDATA ($InternalName + '-updater')

function W($s) {
  $line = '{0} {1}' -f (Get-Date).ToUniversalTime().ToString('HH:mm:ss.fff'), $s
  [Console]::Out.WriteLine($line)
  Add-Content -LiteralPath $logPath -Value $line -Encoding UTF8
}

function RegHits {
  $list = @()
  foreach ($key in (Get-ChildItem -LiteralPath $uninstallKeyRoot -ErrorAction SilentlyContinue)) {
    $display = [string]$key.GetValue('DisplayName', '')
    if ($display -ne $ProductName -and $display -notlike ($ProductName + ' *')) { continue }
    $list += [pscustomobject]@{
      key = $key.PSPath.Replace('Microsoft.PowerShell.Core\Registry::', '')
      displayName = $display
      displayVersion = [string]$key.GetValue('DisplayVersion', '')
      publisher = [string]$key.GetValue('Publisher', '')
      installLocation = [string]$key.GetValue('InstallLocation', '')
      uninstallString = [string]$key.GetValue('UninstallString', '')
      estimatedSizeKb = $key.GetValue('EstimatedSize', '')
    }
  }
  return , $list
}

function ShortcutPaths {
  $list = @()
  foreach ($directory in @((Join-Path $env:APPDATA 'Microsoft\Windows\Start Menu'), (Join-Path $env:ProgramData 'Microsoft\Windows\Start Menu'), (Join-Path $env:USERPROFILE 'Desktop'), 'C:\Users\Public\Desktop')) {
    if (-not (Test-Path -LiteralPath $directory)) { continue }
    foreach ($file in (Get-ChildItem -LiteralPath $directory -Recurse -Force -Filter *.lnk -ErrorAction SilentlyContinue)) {
      if ($file.BaseName -eq $ProductName) { $list += $file.FullName }
    }
  }
  return , $list
}

function ShortcutDetails($paths) {
  $shell = New-Object -ComObject Shell.Application
  $shellLink = New-Object -ComObject WScript.Shell
  $list = @()
  foreach ($path in $paths) {
    $entry = [ordered]@{ path = $path }
    try {
      $link = $shellLink.CreateShortcut($path)
      $entry.targetPath = $link.TargetPath
      $entry.arguments = $link.Arguments
      $entry.workingDirectory = $link.WorkingDirectory
      $entry.iconLocation = $link.IconLocation
    } catch { $entry.linkError = $_.Exception.Message }
    try {
      $folder = $shell.Namespace((Split-Path -Parent $path))
      $item = $folder.ParseName((Split-Path -Leaf $path))
      $entry.appUserModelId = [string]$item.ExtendedProperty('System.AppUserModel.ID')
    } catch { $entry.appUserModelIdError = $_.Exception.Message }
    $list += [pscustomobject]$entry
  }
  return , $list
}

function TreeStats($path) {
  if (-not (Test-Path -LiteralPath $path)) { return [pscustomobject]@{ exists = $false; files = 0; bytes = 0; longest = ''; longestLength = 0 } }
  $files = @(Get-ChildItem -LiteralPath $path -Recurse -File -Force -ErrorAction SilentlyContinue)
  $bytes = 0
  $longest = ''
  foreach ($file in $files) {
    $bytes += $file.Length
    if ($file.FullName.Length -gt $longest.Length) { $longest = $file.FullName }
  }
  return [pscustomobject]@{ exists = $true; files = $files.Count; bytes = $bytes; longest = $longest; longestLength = $longest.Length }
}

function TempDirs {
  $temp = Join-Path $env:LOCALAPPDATA 'Temp'
  $list = @(Get-ChildItem -LiteralPath $temp -Directory -Force -ErrorAction SilentlyContinue | Where-Object { $_.Name -match '^ns[eg][0-9A-Fa-f]+\.tmp$' })
  return , @($list | ForEach-Object {
    $count = @(Get-ChildItem -LiteralPath $_.FullName -Recurse -File -Force -ErrorAction SilentlyContinue).Count
    [pscustomobject]@{ name = $_.Name; files = $count }
  })
}

function LaneGate {
  $coordinators = @(Get-CimInstance Win32_Process -ErrorAction SilentlyContinue | Where-Object { $_.Name -eq 'python.exe' -and $_.CommandLine -like '*local-windows*' })
  $locks = @(Get-ChildItem -LiteralPath 'D:\mousecrew-test' -Filter 'lock-owner.json' -Recurse -Depth 2 -File -Force -ErrorAction SilentlyContinue)
  return [pscustomobject]@{ coordinators = $coordinators.Count; lockFiles = $locks.Count }
}

function DefenderState {
  try {
    $status = Get-MpComputerStatus -ErrorAction Stop
    return [pscustomobject]@{ realTimeProtection = [bool]$status.RealTimeProtectionEnabled; antimalware = [bool]$status.AntivirusEnabled }
  } catch { return [pscustomobject]@{ realTimeProtection = 'unknown'; antimalware = 'unknown' } }
}

function TraceHits($root, $needles) {
  $hitFiles = @()
  foreach ($needle in $needles) {
    if ([string]::IsNullOrWhiteSpace($needle)) { continue }
    $found = @(& (Join-Path $env:SystemRoot 'System32\findstr.exe') /S /I /M /C:$needle ($root + '\*') 2>$null)
    foreach ($file in $found) { if ($hitFiles -notcontains $file) { $hitFiles += $file } }
  }
  return , $hitFiles
}

$out = [ordered]@{ action = $Action; ok = $false; startedAt = (Get-Date).ToUniversalTime().ToString('s') }
$out.sessionId = (Get-Process -Id $PID).SessionId
$out.taskPriorityClass = (Get-Process -Id $PID).PriorityClass
$out.user = $env:USERNAME
$out.defender = DefenderState
W ('task session ' + $out.sessionId + ' priority ' + $out.taskPriorityClass + ' user ' + $env:USERNAME)

if ($Action -eq 'install') {
  if (-not $InstallDir) { $InstallDir = Join-Path $env:LOCALAPPDATA ('Programs\' + $InternalName) }
  $preRegistry = RegHits
  $preShortcuts = ShortcutPaths
  $out.precondition = [ordered]@{
    exeExists = (Test-Path -LiteralPath $Exe)
    exeBytes = $(if (Test-Path -LiteralPath $Exe) { (Get-Item -LiteralPath $Exe).Length } else { 0 })
    installDirExists = (Test-Path -LiteralPath $InstallDir)
    registryHits = $preRegistry.Count
    shortcuts = $preShortcuts
    laneGate = LaneGate
    tempDirs = TempDirs
    updaterExists = (Test-Path -LiteralPath $updaterDir)
  }
  W ('precondition exe=' + $out.precondition.exeExists + ' bytes=' + $out.precondition.exeBytes + ' installDir=' + $out.precondition.installDirExists + ' regHits=' + $preRegistry.Count + ' gate=' + ($out.precondition.laneGate | ConvertTo-Json -Compress))
  if (-not $out.precondition.exeExists) { $out.error = 'installer missing'; $out | ConvertTo-Json -Depth 8 | Set-Content -LiteralPath $jsonPath -Encoding UTF8; W 'ERROR installer missing'; exit 2 }
  if ($out.precondition.installDirExists -or $preRegistry.Count -gt 0) { $out.error = 'already installed'; $out | ConvertTo-Json -Depth 8 | Set-Content -LiteralPath $jsonPath -Encoding UTF8; W 'ERROR already installed'; exit 3 }

  $install = [ordered]@{}
  $t0 = Get-Date
  $process = Start-Process -FilePath $Exe -ArgumentList '/S' -PassThru
  try { $install.installerPriorityClass = [string]$process.PriorityClass } catch { $install.installerPriorityClass = 'unavailable' }
  W ('installer pid ' + $process.Id + ' priority ' + $install.installerPriorityClass)

  $deadline = $t0.AddMinutes(45)
  $registryHit = $null
  while ((Get-Date) -lt $deadline) {
    $hit = RegHits
    if ($hit.Count -gt 0) { $registryHit = $hit; break }
    $process.Refresh()
    if ($process.HasExited) { break }
    Start-Sleep -Milliseconds 500
  }
  $install.secondsToRegistry = [math]::Round(((Get-Date) - $t0).TotalSeconds, 2)
  $install.registryHits = $registryHit
  W ('registry after ' + $install.secondsToRegistry + 's hits=' + $(if ($registryHit) { $registryHit.Count } else { 0 }))

  $exitDeadline = $t0.AddMinutes(50)
  while ((Get-Date) -lt $exitDeadline) { $process.Refresh(); if ($process.HasExited) { break }; Start-Sleep -Milliseconds 500 }
  $install.installerExited = [bool]$process.HasExited
  $install.secondsToInstallerExit = [math]::Round(((Get-Date) - $t0).TotalSeconds, 2)
  if ($process.HasExited) { try { $install.installerExitCode = $process.ExitCode } catch { $install.installerExitCode = 'unavailable' } }
  W ('installer exited ' + $install.installerExited + ' at ' + $install.secondsToInstallerExit + 's code ' + $install.installerExitCode)
  if (-not $process.HasExited) { $out.error = 'installer still running'; $out.install = $install; $out | ConvertTo-Json -Depth 8 | Set-Content -LiteralPath $jsonPath -Encoding UTF8; exit 4 }
  if ($registryHit -eq $null) { $out.error = 'registry key never appeared'; $out.install = $install; $out | ConvertTo-Json -Depth 8 | Set-Content -LiteralPath $jsonPath -Encoding UTF8; exit 5 }

  $tree = TreeStats $InstallDir
  $install.installDir = $InstallDir
  $install.files = $tree.files
  $install.bytes = $tree.bytes
  $install.longestPath = $tree.longest
  $install.longestLength = $tree.longestLength
  $install.shortcuts = ShortcutDetails (ShortcutPaths)
  $install.aclSddl = $(try { (Get-Acl -LiteralPath $InstallDir).Sddl } catch { 'unavailable' })
  $install.traceHits = TraceHits $InstallDir @($env:USERPROFILE, 'D:\mousecrew-test', $Checkout)
  $install.laneGateAfter = LaneGate
  $install.tempDirsAfter = TempDirs
  $out.install = $install
  $out.ok = ($tree.files -gt 0 -and $registryHit.Count -gt 0)
  W ('installed files ' + $tree.files + ' bytes ' + $tree.bytes + ' longest ' + $tree.longestLength + ' shortcuts ' + $install.shortcuts.Count + ' traces ' + $install.traceHits.Count)
  foreach ($shot in $install.shortcuts) { W ('shortcut ' + $shot.path + ' target=' + $shot.targetPath + ' appUserModelId=' + $shot.appUserModelId) }
  W ('acl ' + $install.aclSddl)
  foreach ($trace in $install.traceHits) { W ('trace ' + $trace) }
}

if ($Action -eq 'uninstall') {
  if (-not $InstallDir) { $InstallDir = Join-Path $env:LOCALAPPDATA ('Programs\' + $InternalName) }
  $uninstaller = Join-Path $InstallDir ('Uninstall ' + $ProductName + '.exe')
  $preRegistry = RegHits
  $out.precondition = [ordered]@{
    installDirExists = (Test-Path -LiteralPath $InstallDir)
    uninstallerExists = (Test-Path -LiteralPath $uninstaller)
    registryHits = $preRegistry.Count
    shortcuts = ShortcutPaths
    updaterExists = (Test-Path -LiteralPath $updaterDir)
    dataDirExisted = (Test-Path -LiteralPath $DataDir)
  }
  W ('precondition dir=' + $out.precondition.installDirExists + ' uninstaller=' + $out.precondition.uninstallerExists + ' regHits=' + $preRegistry.Count + ' dataDir=' + $out.precondition.dataDirExisted)
  if (-not $out.precondition.uninstallerExists) { $out.error = 'uninstaller missing'; $out | ConvertTo-Json -Depth 8 | Set-Content -LiteralPath $jsonPath -Encoding UTF8; exit 6 }

  $createdData = $false
  if (-not $out.precondition.dataDirExisted) {
    New-Item -ItemType Directory -Force -Path $DataDir | Out-Null
    Set-Content -LiteralPath (Join-Path $DataDir 'w1b-data-marker.txt') -Value 'uninstall must keep this' -Encoding UTF8
    $createdData = $true
  }
  $marker = Join-Path $DataDir 'w1b-data-marker.txt'

  $uninstall = [ordered]@{}
  $u0 = Get-Date
  $process = Start-Process -FilePath $uninstaller -ArgumentList '/S' -PassThru
  try { $uninstall.uninstallerPriorityClass = [string]$process.PriorityClass } catch { $uninstall.uninstallerPriorityClass = 'unavailable' }
  W ('uninstaller pid ' + $process.Id + ' priority ' + $uninstall.uninstallerPriorityClass)

  $deadline = $u0.AddMinutes(20)
  $clean = $false
  while ((Get-Date) -lt $deadline) {
    $hits = RegHits
    $links = ShortcutPaths
    $dirThere = Test-Path -LiteralPath $InstallDir
    $updaterThere = Test-Path -LiteralPath $updaterDir
    if (($hits.Count -eq 0) -and ($links.Count -eq 0) -and (-not $dirThere) -and (-not $updaterThere)) { $clean = $true; break }
    $process.Refresh()
    if ($process.HasExited) { Start-Sleep -Seconds 3 }
    Start-Sleep -Milliseconds 500
  }
  $uninstall.secondsUntilClean = [math]::Round(((Get-Date) - $u0).TotalSeconds, 2)
  $uninstall.clean = $clean
  $exitDeadline = $u0.AddMinutes(25)
  while ((Get-Date) -lt $exitDeadline) { $process.Refresh(); if ($process.HasExited) { break }; Start-Sleep -Milliseconds 500 }
  $uninstall.uninstallerExited = [bool]$process.HasExited
  $uninstall.secondsToUninstallerExit = [math]::Round(((Get-Date) - $u0).TotalSeconds, 2)
  if ($process.HasExited) { try { $uninstall.uninstallerExitCode = $process.ExitCode } catch { $uninstall.uninstallerExitCode = 'unavailable' } }

  $updaterBytes = 0
  if (Test-Path -LiteralPath $updaterDir) { $updaterBytes = [int64]((Get-ChildItem -LiteralPath $updaterDir -Recurse -File -Force -ErrorAction SilentlyContinue | Measure-Object -Property Length -Sum).Sum) }
  $uninstall.readback = [ordered]@{
    installDirExists = (Test-Path -LiteralPath $InstallDir)
    uninstallerExists = (Test-Path -LiteralPath $uninstaller)
    registryHits = (RegHits).Count
    shortcuts = ShortcutPaths
    updaterDirExists = (Test-Path -LiteralPath $updaterDir)
    updaterBytes = $updaterBytes
    dataDirExists = (Test-Path -LiteralPath $DataDir)
    dataMarkerExists = (Test-Path -LiteralPath $marker)
    tempDirs = TempDirs
  }
  $out.uninstall = $uninstall
  $out.ok = ($clean -and -not $uninstall.readback.installDirExists -and -not $uninstall.readback.updaterDirExists -and $uninstall.readback.dataDirExists)
  W ('uninstall clean=' + $clean + ' at ' + $uninstall.secondsUntilClean + 's code ' + $uninstall.installerExitCode + ' updater=' + $uninstall.readback.updaterDirExists + ' data=' + $uninstall.readback.dataDirExists + ' marker=' + $uninstall.readback.dataMarkerExists)
  if ($createdData) {
    Remove-Item -LiteralPath $DataDir -Recurse -Force -ErrorAction SilentlyContinue
    $out.markerCleanup = -not (Test-Path -LiteralPath $DataDir)
  }
}

$out.finishedAt = (Get-Date).ToUniversalTime().ToString('s')
$out | ConvertTo-Json -Depth 8 | Set-Content -LiteralPath $jsonPath -Encoding UTF8
W ('done ok=' + $out.ok)
if ($out.ok) { exit 0 } else { exit 1 }