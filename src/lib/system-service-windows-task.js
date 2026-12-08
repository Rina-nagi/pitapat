// system-service-windows-task.js — the task definition itself: where the files
// live, the PowerShell that reads one task back as JSON, the XML, and the one
// rule that says a task is ours. The launcher the task runs is its own file
// (system-service-windows-launcher.js).
//
// Kept apart from the three verbs (system-service-windows.js) so that "what a
// task looks like" and "install / status / uninstall" stay one thing each.
//
const fs = require('node:fs');
const path = require('node:path');
const { atomicWrite } = require('./atomic-file');
const { SCHEDULED_TASK } = require('./system-service-common');
const startupPaths = require('../../kit/core/startup/startupPaths');

const LAUNCHER_NAME = 'launch.vbs';
const RECORD_NAME = 'service.json';

// keep the numbers and the English timestamp: no message text, no localized
// column names — a Chinese Windows answers the same way as an English one.
// A missing task name and a task store that cannot be read are told apart from
// "there is no such task": the first two answer ok:false with a reason, only
// an empty list answers exists:false (a query that silently fails would make
// `status` say "never installed" about an installed service).
const DESCRIBE_SCRIPT = `$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
Import-Module Microsoft.PowerShell.Utility -ErrorAction Stop
$name = $env:MOUSECREW_SVC_TASK
if ([string]::IsNullOrEmpty($name)) {
  Write-Output '{"ok":false,"why":"没有把计划任务的名字递进来"}'
  exit 0
}
try {
  Import-Module ScheduledTasks -ErrorAction Stop
  $all = Get-ScheduledTask -TaskPath '\\'
} catch {
  [ordered]@{ ok = $false; why = [string]$_.Exception.Message } | ConvertTo-Json -Compress
  exit 0
}
$task = @($all | Where-Object { $_.TaskName -eq $name })[0]
if ($null -eq $task) {
  Write-Output '{"ok":true,"exists":false}'
  exit 0
}
try {
  $info = Get-ScheduledTaskInfo -TaskName $name
  $action = @($task.Actions)[0]
  [ordered]@{
    ok = $true
    exists = $true
    state = [string]$task.State
    logon = [string]$task.Principal.LogonType
    runLevel = [string]$task.Principal.RunLevel
    userId = [string]$task.Principal.UserId
    command = [string]$action.Execute
    arguments = [string]$action.Arguments
    lastRun = $info.LastRunTime.ToString('yyyy-MM-dd HH:mm:ss')
    lastResult = ('0x{0:x8}' -f $info.LastTaskResult)
  } | ConvertTo-Json -Compress
} catch {
  [ordered]@{ ok = $false; why = [string]$_.Exception.Message } | ConvertTo-Json -Compress
  exit 0
}`;

function failed(result) {
  return result.error || result.status !== 0;
}

// Which process is actually running THIS backend with THIS data directory.
// The task instance is wscript.exe, and Windows keeps no main pid for a task,
// so the command line is the only honest read: our node, our script and our
// data directory in one process, the command line starting with that node — a
// `cmd /c ... node ...` wrapper carries the same three strings and is not the
// backend (measured on the box while writing this). Without it status could
// only show whatever the record says, and install could take a hand-run
// backend for its own.
const FIND_SCRIPT = `$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
Import-Module Microsoft.PowerShell.Utility -ErrorAction Stop
$node = $env:MOUSECREW_SVC_NODE
$bin = $env:MOUSECREW_SVC_BIN
$dir = $env:MOUSECREW_SVC_DATA
try {
  Import-Module CimCmdlets -ErrorAction Stop
  $all = Get-CimInstance Win32_Process
} catch {
  [ordered]@{ ok = $false; why = [string]$_.Exception.Message } | ConvertTo-Json -Compress
  exit 0
}
$hit = @($all | Where-Object {
  $null -ne $_.CommandLine -and
  $_.CommandLine.StartsWith('"' + $node + '"') -and
  $_.CommandLine.IndexOf($bin, [System.StringComparison]::OrdinalIgnoreCase) -ge 0 -and
  $_.CommandLine.IndexOf($dir, [System.StringComparison]::OrdinalIgnoreCase) -ge 0
})
if ($hit.Count -eq 0) {
  Write-Output '{"ok":true,"pid":null}'
  exit 0
}
[ordered]@{ ok = $true; pid = [int]$hit[0].ProcessId } | ConvertTo-Json -Compress`;

// The launcher is a wscript.exe whose command line names our own launch.vbs —
// that is how it is found and ended. Never by image name: another script may be
// running under wscript on the same box.
const LAUNCHER_SCRIPT = `$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
Import-Module Microsoft.PowerShell.Utility -ErrorAction Stop
$path = $env:MOUSECREW_SVC_LAUNCHER
if ([string]::IsNullOrEmpty($path)) {
  Write-Output '{"ok":false,"why":"没有把启动脚本的路径递进来"}'
  exit 0
}
try {
  Import-Module CimCmdlets -ErrorAction Stop
  $all = Get-CimInstance Win32_Process -Filter "Name = 'wscript.exe'"
} catch {
  [ordered]@{ ok = $false; why = [string]$_.Exception.Message } | ConvertTo-Json -Compress
  exit 0
}
$hit = @($all | Where-Object {
  $null -ne $_.CommandLine -and
  $_.CommandLine.IndexOf($path, [System.StringComparison]::OrdinalIgnoreCase) -ge 0
})
Write-Output ('{"ok":true,"pids":[' + (@($hit | ForEach-Object { [int]$_.ProcessId }) -join ',') + ']}')`;

async function launcherPids(ctx, run) {
  const script = Buffer.from(LAUNCHER_SCRIPT, 'utf16le').toString('base64');
  const result = await run(powershell(ctx), [
    '-NoLogo', '-NoProfile', '-NonInteractive', '-EncodedCommand', script,
  ], {
    env: { ...ctx.env, MOUSECREW_SVC_LAUNCHER: launcherPath(ctx) },
  });
  if (failed(result)) return { ok: false, why: why(result) };
  let payload;
  try {
    payload = JSON.parse(String(result.stdout || '').trim());
  } catch {
    return { ok: false, why: `认不出系统回的话：${String(result.stdout || '').trim().slice(0, 200)}` };
  }
  if (!payload || payload.ok === false) return { ok: false, why: (payload && payload.why) || '系统没说为什么' };
  return { ok: true, pids: Array.isArray(payload.pids) ? payload.pids : [] };
}

function why(result) {
  const text = `${result.stderr || ''}${result.stdout || ''}`.trim();
  return text || (result.error && result.error.message) || '未知原因';
}

function system32(ctx, name) {
  return ctx.env.SystemRoot ? path.join(ctx.env.SystemRoot, 'System32', name) : name;
}

function powershell(ctx) {
  return ctx.env.SystemRoot
    ? path.join(ctx.env.SystemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
    : 'powershell.exe';
}

function serviceDirectory(ctx) {
  return startupPaths.windowsDirectory(ctx.home, ctx.env);
}

function launcherPath(ctx) {
  return path.join(serviceDirectory(ctx), LAUNCHER_NAME);
}

function recordPath(ctx) {
  return path.join(serviceDirectory(ctx), RECORD_NAME);
}

function definitionPath(ctx) {
  return startupPaths.windowsDefinition(ctx.home, ctx.env);
}

function accountName(value, computer) {
  const text = String(value || '').trim().toLowerCase();
  const prefix = computer ? `${String(computer).trim().toLowerCase()}\\` : '';
  return prefix && text.startsWith(prefix) ? text.slice(prefix.length) : text;
}

function taskUserId(ctx) {
  const computer = ctx.env.COMPUTERNAME;
  const user = ctx.env.USERNAME || ctx.user;
  return computer ? `${computer}\\${user}` : user;
}

async function describe(ctx, run) {
  const script = Buffer.from(DESCRIBE_SCRIPT, 'utf16le').toString('base64');
  const result = await run(powershell(ctx), [
    '-NoLogo', '-NoProfile', '-NonInteractive', '-EncodedCommand', script,
  ], { env: { ...ctx.env, MOUSECREW_SVC_TASK: ctx.taskName || SCHEDULED_TASK } });
  if (failed(result)) return { ok: false, why: why(result) };
  let payload;
  try {
    payload = JSON.parse(String(result.stdout || '').trim());
  } catch {
    return { ok: false, why: `认不出系统回的话：${String(result.stdout || '').trim().slice(0, 200)}` };
  }
  if (!payload || payload.exists !== true) {
    if (payload && payload.ok === false) return { ok: false, why: payload.why || '系统没说为什么' };
    return { ok: true, exists: false };
  }
  return { ok: true, exists: true, task: payload };
}

// `identity` is what the process was started with, which is not always what
// this install would use: a node upgrade means the task keeps running the old
// node until we rewrite it, and asking with the new paths would come back
// "not ours" — the shape of the audit's B4 finding. Callers pass the installed
// identity (the record) and fall back to this install's paths.
async function runningBackendPid(ctx, run, dataDir, identity = {}) {
  const script = Buffer.from(FIND_SCRIPT, 'utf16le').toString('base64');
  const result = await run(powershell(ctx), [
    '-NoLogo', '-NoProfile', '-NonInteractive', '-EncodedCommand', script,
  ], {
    env: {
      ...ctx.env,
      MOUSECREW_SVC_NODE: identity.nodePath || ctx.nodePath,
      MOUSECREW_SVC_BIN: identity.binPath || ctx.binPath,
      MOUSECREW_SVC_DATA: dataDir,
    },
  });
  if (failed(result)) return { ok: false, why: why(result) };
  let payload;
  try {
    payload = JSON.parse(String(result.stdout || '').trim());
  } catch {
    return { ok: false, why: `认不出系统回的话：${String(result.stdout || '').trim().slice(0, 200)}` };
  }
  if (!payload || payload.ok === false) return { ok: false, why: (payload && payload.why) || '系统没说为什么' };
  return { ok: true, pid: Number.isInteger(payload.pid) && payload.pid > 0 ? payload.pid : null };
}

function readInstalled(ctx) {
  try {
    const record = JSON.parse(fs.readFileSync(recordPath(ctx), 'utf8'));
    return record && typeof record === 'object' && typeof record.dataDir === 'string' ? record : null;
  } catch {
    return null;
  }
}

// Our task is the one whose action starts our launcher and nothing else —
// never the name, and never a command line that merely mentions the path.
function isOurs(ctx, task) {
  const flatten = (value) => String(value || '').trim().replace(/\s+/g, ' ').toLowerCase();
  if (path.basename(String(task.command || '')).toLowerCase() !== 'wscript.exe') return false;
  return flatten(task.arguments) === flatten(`//nologo "${launcherPath(ctx)}"`);
}

function noNewline(value, what) {
  const s = String(value);
  if (/[\n\r]/.test(s)) throw new Error(`${what}里有换行，写不了计划任务`);
  return s;
}

function xmlText(value, what) {
  return noNewline(value, what).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

function vbsText(value, what) {
  return `"${noNewline(value, what).replace(/"/g, '""')}"`;
}

function renderTaskXml({ userId, launcher, wscript }) {
  return `<?xml version="1.0" encoding="UTF-16"?>
<Task version="1.2" xmlns="http://schemas.microsoft.com/windows/2004/02/mit/task">
  <RegistrationInfo>
    <Description>mousecrew backend (per-user)</Description>
  </RegistrationInfo>
  <Triggers>
    <LogonTrigger>
      <Enabled>true</Enabled>
      <UserId>${xmlText(userId, '用户名')}</UserId>
    </LogonTrigger>
  </Triggers>
  <Principals>
    <Principal id="Author">
      <UserId>${xmlText(userId, '用户名')}</UserId>
      <LogonType>InteractiveToken</LogonType>
      <RunLevel>LeastPrivilege</RunLevel>
    </Principal>
  </Principals>
  <Settings>
    <MultipleInstancesPolicy>IgnoreNew</MultipleInstancesPolicy>
    <DisallowStartIfOnBatteries>false</DisallowStartIfOnBatteries>
    <StopIfGoingOnBatteries>false</StopIfGoingOnBatteries>
    <AllowHardTerminate>true</AllowHardTerminate>
    <StartWhenAvailable>true</StartWhenAvailable>
    <ExecutionTimeLimit>PT0S</ExecutionTimeLimit>
    <Enabled>true</Enabled>
    <RestartOnFailure>
      <Interval>PT1M</Interval>
      <Count>3</Count>
    </RestartOnFailure>
  </Settings>
  <Actions Context="Author">
    <Exec>
      <Command>${xmlText(wscript, 'wscript 路径')}</Command>
      <Arguments>//nologo "${xmlText(launcher, '启动脚本路径')}"</Arguments>
    </Exec>
  </Actions>
</Task>
`;
}

function installedDataDir(ctx) {
  const record = readInstalled(ctx);
  return record ? record.dataDir : null;
}

function writeUtf16(file, text) {
  atomicWrite(fs, file, Buffer.concat([
    Buffer.from([0xff, 0xfe]),
    Buffer.from(String(text), 'utf16le'),
  ]));
}

module.exports = {
  accountName,
  definitionPath,
  describe,
  installedDataDir,
  isOurs,
  launcherPath,
  launcherPids,
  recordPath,
  renderTaskXml,
  runningBackendPid,
  serviceDirectory,
  system32,
  readInstalled,
  taskUserId,
  vbsText,
  writeUtf16,
};
