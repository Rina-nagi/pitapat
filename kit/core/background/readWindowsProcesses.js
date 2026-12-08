const path = require('node:path');

const SCRIPT = `$PSModuleAutoLoadingPreference='None'
Import-Module Microsoft.PowerShell.Utility -ErrorAction Stop
Import-Module CimCmdlets -ErrorAction Stop
$ErrorActionPreference='Stop'
[Console]::InputEncoding=[Text.UTF8Encoding]::new($false)
[Console]::OutputEncoding=[Text.UTF8Encoding]::new($false)
while($null -ne ($line=[Console]::ReadLine())) {
try {
  $requested=[Collections.Generic.HashSet[int]]::new()
  if($line -ne '') { foreach($id in ($line -split ',')) { [void]$requested.Add([int]::Parse($id)) } }
  $rows=@(Get-CimInstance Win32_Process | ForEach-Object {
    $row=$_
    if($null -eq $row.CreationDate) { return }
    $kind=$null; $detail=$null
    if($requested.Contains([int]$row.ProcessId)) {
      $process=$null
      try {
        $process=[Diagnostics.Process]::GetProcessById([int]$row.ProcessId)
        $kind='native'
        foreach($module in $process.Modules) {
          if([String]::Equals($module.ModuleName,'msys-2.0.dll',[StringComparison]::OrdinalIgnoreCase)) { $kind='msys'; break }
        }
      } catch [ArgumentException] { $kind='gone' }
      catch { $kind='unknown'; $detail=$_.Exception.Message }
      finally { if($null -ne $process) { $process.Dispose() } }
    }
    [pscustomobject]@{pid=[int]$row.ProcessId;ppid=[int]$row.ParentProcessId;birthMs=([DateTimeOffset]$row.CreationDate).ToUnixTimeMilliseconds();birthTicks=$row.CreationDate.ToUniversalTime().ToFileTimeUtc().ToString();kind=$kind;detail=$detail}
  })
  [Console]::WriteLine((ConvertTo-Json -InputObject $rows -Compress -Depth 4))
} catch { [Console]::Error.WriteLine($_.Exception.Message); exit 1 }
}`;

function* readWindowsProcesses(modulePids) {
  if (!Array.isArray(modulePids) || modulePids.some(pid => !Number.isSafeInteger(pid) || pid < 2)) {
    throw new TypeError('Windows process ids must be positive integers');
  }
  const executable = path.join(process.env.SystemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  const result = yield { executable, args: ['-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(SCRIPT, 'utf16le').toString('base64')], options: {
    input: `${modulePids.join(',')}\n`,
    encoding: 'utf8',
    windowsHide: true,
    timeout: 10000,
    maxBuffer: 4 * 1024 * 1024,
  } };
  if (result.error || result.status !== 0) {
    throw new Error(`Windows process-table read failed: ${result.error?.message || result.stderr}`);
  }
  const rows = JSON.parse(result.stdout);
  if (!Array.isArray(rows) || rows.some(row => !Number.isSafeInteger(row.pid) || !Number.isSafeInteger(row.ppid)
      || !Number.isFinite(row.birthMs) || !/^\d+$/.test(row.birthTicks)
      || ![null, 'msys', 'native', 'gone', 'unknown'].includes(row.kind))) {
    throw new Error('Windows process-table reader returned an invalid row');
  }
  return rows;
}

module.exports = readWindowsProcesses;
