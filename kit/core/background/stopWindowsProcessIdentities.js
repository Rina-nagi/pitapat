'use strict';

const path = require('node:path');
const { execFile } = require('node:child_process');

const KILL_SCRIPT = `$ErrorActionPreference='Stop'
Import-Module Microsoft.PowerShell.Utility -ErrorAction Stop
Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
public static class MousecrewProcessStop {
  [DllImport("kernel32.dll", SetLastError=true)] public static extern IntPtr OpenProcess(uint access, bool inherit, int pid);
  [DllImport("kernel32.dll", SetLastError=true)] public static extern bool GetProcessTimes(IntPtr handle, out long created, out long exited, out long kernel, out long user);
  [DllImport("kernel32.dll", SetLastError=true)] public static extern bool TerminateProcess(IntPtr handle, uint code);
  [DllImport("kernel32.dll")] public static extern bool CloseHandle(IntPtr handle);
}
'@
function Write-StopFailure($targetRow) {
  $current=$null
  try {
    $current=[Diagnostics.Process]::GetProcessById([int]$targetRow.pid)
    if($current.HasExited) { [Console]::WriteLine("$($targetRow.pid):gone"); return }
  } catch [ArgumentException] { [Console]::WriteLine("$($targetRow.pid):gone"); return }
  catch {}
  finally { if($null -ne $current) { $current.Dispose() } }
  [Console]::WriteLine("$($targetRow.pid):unavailable")
}
$rows=ConvertFrom-Json ([Console]::In.ReadToEnd())
foreach($row in $rows) {
  $h=[MousecrewProcessStop]::OpenProcess(0x1001,$false,[int]$row.pid)
  if($h -eq [IntPtr]::Zero) { Write-StopFailure $row; continue }
  try {
    [long]$c=0; [long]$e=0; [long]$k=0; [long]$u=0
    if(-not [MousecrewProcessStop]::GetProcessTimes($h,[ref]$c,[ref]$e,[ref]$k,[ref]$u)) { Write-StopFailure $row; continue }
    if([Math]::Abs([long]($c - [long]$row.birthTicks)) -ge 10) { [Console]::WriteLine("$($row.pid):changed"); continue }
    if(-not [MousecrewProcessStop]::TerminateProcess($h,1)) { Write-StopFailure $row }
  } finally { [void][MousecrewProcessStop]::CloseHandle($h) }
}`;

async function stopWindowsProcessIdentities(rows) {
  if (!rows.length) return '';
  const executable = path.join(process.env.SystemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  const failures = await new Promise((resolve, reject) => {
    const child = execFile(executable, ['-NoProfile', '-NonInteractive', '-EncodedCommand',
      Buffer.from(KILL_SCRIPT, 'utf16le').toString('base64')],
    { encoding: 'utf8', windowsHide: true, timeout: 10000, maxBuffer: 1024 * 1024 },
    (error, stdout) => error ? reject(error) : resolve(stdout));
    child.stdin.on('error', reject);
    child.stdin.end(JSON.stringify(rows.map(({ pid, birthTicks }) => ({ pid, birthTicks }))));
  });
  return failures.split(/\r?\n/).filter(line => !/^\d+:gone$/.test(line.trim())).join('\n');
}

module.exports = stopWindowsProcessIdentities;
