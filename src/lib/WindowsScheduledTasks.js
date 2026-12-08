const POWERSHELL = 'powershell.exe';
const SCHTASKS = 'schtasks.exe';
// 计划任务那几种状态都是 COM 的数字码，不跟着系统语言变；查询只读这些码和 .NET 的字段，
// 不回话里的字（中文和英文系统上一样）。
const STATUS_BY_CODE = new Map([[0, 'unknown'], [1, 'disabled'], [2, 'not_running'], [3, 'not_running'], [4, 'running']]);
const NOT_FOUND_HRESULTS = new Set(['0x80070002', '0x8007007b']);

// 任务名和文件夹名从环境变量读进来，只当数据交给 GetFolder/GetTask，⛔ 拼进脚本正文。
const STATUS_SCRIPT = `$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
Import-Module Microsoft.PowerShell.Utility -ErrorAction Stop
try {
  $service = New-Object -ComObject Schedule.Service
  $service.Connect()
  $task = $service.GetFolder($env:MOUSECREW_RESIDENT_FOLDER).GetTask($env:MOUSECREW_RESIDENT_TASK)
  $pids = @()
  foreach ($instance in $task.GetInstances(0)) { $pids += [int]$instance.EnginePID }
  $identity = [System.Security.Principal.WindowsIdentity]::GetCurrent()
  $currentSid = [string]$identity.User.Value
  $currentName = [string]$identity.Name
  $taskXml = [xml]$task.Xml
  $principals = @($taskXml.Task.Principals.Principal)
  $principal = $null
  foreach ($candidate in $principals) { if ($candidate.id -eq 'Author') { $principal = $candidate; break } }
  if (-not $principal) { $principal = $principals[0] }
  $taskOwner = ([string]$principal.UserId).Trim()
  $taskGroup = ([string]$principal.GroupId).Trim()
  $owner = if ($taskOwner.StartsWith('S-1-')) { if ($taskOwner -eq $currentSid) { 'self' } else { 'other' } }
    elseif ($taskOwner) { if ($taskOwner -ieq $currentName) { 'self' } else { 'other' } }
    elseif ($taskGroup) { 'other' }
    else { 'unknown' }
  $payload = [ordered]@{
    ok = $true
    owner = $owner
    state = [int]$task.State
    enabled = [bool]$task.Enabled
    lastRunTime = ([datetime]$task.LastRunTime).ToString('yyyy-MM-dd HH:mm:ss')
    lastTaskResult = ('0x{0:x8}' -f $task.LastTaskResult)
    pids = $pids
  }
} catch {
  $exception = $_.Exception
  $payload = [ordered]@{
    ok = $false
    hresult = ('0x{0:x8}' -f $exception.HResult)
    message = $exception.Message
  }
}
$payload | ConvertTo-Json -Compress -Depth 4`;

function taskFolderAndName(taskPath) {
  const value = String(taskPath);
  const cut = value.lastIndexOf('\\');
  if (cut < 0) return { folder: '\\', name: value };
  return { folder: value.slice(0, cut) || '\\', name: value.slice(cut + 1) };
}

function codedError(code) {
  const error = new Error(`scheduled task ${code}`);
  error.code = code;
  return error;
}

function status(state, values = {}) {
  return {
    state,
    pid: values.pid ?? null,
    lastRunTime: values.lastRunTime ?? null,
    lastResult: values.lastResult ?? null,
    raw: values.raw ?? null,
  };
}

class WindowsScheduledTasks {
  constructor({ run, within, env, timeoutMs = 5000, commandTimeoutMs = 20000 } = {}) {
    if (typeof run !== 'function') throw new TypeError('run is required');
    if (typeof within !== 'function') throw new TypeError('within is required');
    this.run = run;
    this.within = within;
    this.env = env || {};
    this.timeoutMs = timeoutMs;
    this.commandTimeoutMs = commandTimeoutMs;
    this.script = Buffer.from(STATUS_SCRIPT, 'utf16le').toString('base64');
  }

  emptyStatus() { return status('other_platform'); }

  async _query(taskPath, timeoutMs) {
    const { folder, name } = taskFolderAndName(taskPath);
    const env = { ...this.env, MOUSECREW_RESIDENT_FOLDER: folder, MOUSECREW_RESIDENT_TASK: name };
    return this.within(
      Promise.resolve().then(() => this.run(POWERSHELL, [
        '-NoLogo', '-NoProfile', '-NonInteractive', '-EncodedCommand', this.script,
      ], { env, timeout: timeoutMs })),
      timeoutMs,
      { status: null, stdout: '', stderr: '', timedOut: true },
    );
  }

  async status(taskPath, timeoutMs = this.timeoutMs) {
    const result = await this._query(taskPath, timeoutMs);
    if (result.error?.code === 'ENOENT') return status('unsupported');
    if (result.timedOut) return status('unknown', { raw: '查询超时' });
    if (result.error || result.status !== 0) return status('unknown', { raw: String(result.error?.message || result.status) });
    let payload;
    try { payload = JSON.parse(String(result.stdout || '').trim()); }
    catch { return status('unknown', { raw: String(result.stdout || '').trim().slice(0, 200) || null }); }
    if (!payload || payload.ok !== true) {
      if (payload && NOT_FOUND_HRESULTS.has(payload.hresult)) return status('not_found');
      return status('unknown', { raw: payload?.message || null });
    }
    const pids = Array.isArray(payload.pids) ? payload.pids.filter(Number.isInteger) : [];
    const code = Number.isInteger(payload.state) ? payload.state : -1;
    // 只认当前用户的计划任务：归属读自任务定义里的 Principals/Principal（实测 COM 的 Principal 属性在这台回空串），
    // 名字对不上、或只写了组身份，都算别人的；两样都读不出就说认不出。
    // 别人的任务照实说，不给 End / Run；读不出归属也照实说认不出。
    const owner = typeof payload.owner === 'string' ? payload.owner : 'unknown';
    const values = {
      pid: pids.length ? pids[0] : null,
      lastRunTime: typeof payload.lastRunTime === 'string' ? payload.lastRunTime : null,
      lastResult: typeof payload.lastTaskResult === 'string' ? payload.lastTaskResult : null,
    };
    if (owner === 'other') return status('not_current_user', values);
    if (owner !== 'self') return status('owner_unknown', values);
    // 停用的任务在计划任务里可能还是「在跑」（量过：state 留着 4，Enabled 变 false），
    // 那时候 /Run 会被计划任务自己拒掉，所以认成停用，不认成在跑。
    const state = payload.enabled === false ? 'disabled' : (STATUS_BY_CODE.get(code) || 'unknown');
    return status(state, { ...values, raw: STATUS_BY_CODE.has(code) ? null : `state=${code}` });
  }

  async _schtasks(args, tolerateFailure = false) {
    const result = await this.within(
      Promise.resolve().then(() => this.run(SCHTASKS, args, { env: this.env, timeout: this.commandTimeoutMs })),
      this.commandTimeoutMs,
      { status: null, stdout: '', stderr: '', timedOut: true },
    );
    if (tolerateFailure) return result;
    if (result.timedOut || result.error || result.status !== 0) throw codedError('restart_failed');
    return result;
  }

  async restart(task, { waitMs = 5000, pollMs = 100, onLog = () => {} } = {}) {
    let before = status('unknown');
    let after = status('unknown');
    try {
      before = await this.status(task);
      // 状态读不出（查询超时、回话认不出）和归属读不出一样，都不知道该不该动它：一个命令都不发。
      if (['unknown', 'not_found', 'not_current_user', 'owner_unknown', 'disabled', 'other_platform', 'unsupported'].includes(before.state)) {
        throw codedError(before.state);
      }
      if (before.state === 'running') await this._schtasks(['/End', '/TN', task], true);
      await this._schtasks(['/Run', '/TN', task]);
      const deadline = Date.now() + waitMs;
      const changed = () => (after.lastRunTime !== null && after.lastRunTime !== before.lastRunTime)
        || (after.pid !== null && after.pid !== before.pid);
      while (Date.now() < deadline) {
        after = await this.status(task, Math.max(1, deadline - Date.now()));
        if (changed()) break;
        await new Promise(resolve => setTimeout(resolve, Math.min(pollMs, deadline - Date.now())));
      }
      const confirmed = changed();
      onLog('info', `confirmed=${confirmed} baseline=${before.state} pid=${before.pid ?? '-'}->${after.pid ?? '-'}`);
      return { ok: true, before: { pid: before.pid, lastRunTime: before.lastRunTime }, after: { pid: after.pid, lastRunTime: after.lastRunTime }, confirmed };
    } catch (error) {
      const code = error.code || 'failed';
      onLog('error', `result=${code} baseline=${before.state} pid=${before.pid ?? '-'}->${after.pid ?? '-'}`);
      throw error;
    }
  }
}

module.exports = WindowsScheduledTasks;