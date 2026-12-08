'use strict';

const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const { execFile, execFileSync } = require('node:child_process');

const PI_CLI = path.resolve(
  __dirname, '../desktop/node_modules/@earendil-works/pi-coding-agent/dist/bundle/cli.js',
);
const FOLLOWUP = '上一轮被打断了：最后那条命令 0 分钟没输出、已经停掉；后台任务都还在。要长等的命令放 background_run';
const TOKEN = 'watchdog-followup-live-token';
const BACKGROUND_COMMAND = 'sleep 300';

function messageText(message) {
  if (typeof message?.content === 'string') return message.content;
  return (message?.content || []).filter(block => block.type === 'text')
    .map(block => block.text).join('\n');
}

function lastUser(body) {
  return [...(body.messages || [])].reverse().find(message => message.role === 'user');
}

function sse(res, events) {
  res.writeHead(200, { 'content-type': 'text/event-stream' });
  for (const event of events) res.write(`data: ${JSON.stringify(event)}\n\n`);
  res.write('data: [DONE]\n\n');
  res.end();
}

function toolResponse(res, id, name = 'bash', args = { command: 'sleep 600' }, suffix = 'sleep') {
  sse(res, [
    { id, object: 'chat.completion.chunk', model: 'fake-1', choices: [{
      index: 0, delta: { role: 'assistant', tool_calls: [{
        index: 0, id: `${id}-${suffix}`, type: 'function',
        function: { name, arguments: JSON.stringify(args) },
      }] }, finish_reason: null,
    }] },
    { id, object: 'chat.completion.chunk', model: 'fake-1',
      choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }] },
    { id, object: 'chat.completion.chunk', model: 'fake-1', choices: [],
      usage: { prompt_tokens: 64, completion_tokens: 8, total_tokens: 72 } },
  ]);
}

function textResponse(res, id, text) {
  sse(res, [
    { id, object: 'chat.completion.chunk', model: 'fake-1',
      choices: [{ index: 0, delta: { role: 'assistant', content: text }, finish_reason: null }] },
    { id, object: 'chat.completion.chunk', model: 'fake-1',
      choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] },
    { id, object: 'chat.completion.chunk', model: 'fake-1', choices: [],
      usage: { prompt_tokens: 96, completion_tokens: 6, total_tokens: 102 } },
  ]);
}

async function fakeUpstream() {
  const state = { requests: [] };
  const server = http.createServer((req, res) => {
    let raw = '';
    req.setEncoding('utf8');
    req.on('data', chunk => { raw += chunk; });
    req.on('end', () => {
      const body = JSON.parse(raw);
      const serialized = JSON.stringify(body);
      const user = messageText(lastUser(body));
      const record = { at: new Date().toISOString(), serialized, user };
      state.requests.push(record);
      const id = `watchdog-${state.requests.length}`;
      if (user.includes('WATCHDOG-LIVE-START') && !serialized.includes(BACKGROUND_COMMAND)) {
        // 先起一条真的后台任务（真进程，走 kit/pi/background.js 那条 notify），不是手填账本
        record.kind = 'initial-tool';
        toolResponse(res, id, 'background_run',
          { command: BACKGROUND_COMMAND, label: 'watchdog-live', waitSeconds: 0 }, 'background');
      } else if (user.includes('WATCHDOG-LIVE-START') && !serialized.includes('sleep 600')) {
        record.kind = 'foreground-tool';
        toolResponse(res, id);
      } else if (serialized.includes(FOLLOWUP) || serialized.includes('清掉了 1 个后台任务')) {
        record.kind = 'followup';
        textResponse(res, id, 'WATCHDOG-LIVE-DONE');
      } else {
        record.kind = 'other';
        textResponse(res, id, 'WATCHDOG-LIVE-OTHER');
      }
    });
  });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  state.url = `http://127.0.0.1:${server.address().port}/v1`;
  state.close = () => new Promise(resolve => {
    server.closeAllConnections?.();
    server.close(resolve);
  });
  return state;
}

// One full process table costs a WMI query on Windows, and the waits below poll every
// 25ms; keep the last snapshot for a moment instead of paying for it on every poll.
let processTableCache = null;
let processTableCachedAt = 0;

function processTable() {
  if (Date.now() - processTableCachedAt < 2000 && processTableCache) return processTableCache;
  const table = readProcessTable();
  processTableCache = table;
  processTableCachedAt = Date.now();
  return table;
}

const WINDOWS_PROCESS_MODULES = 'Import-Module Microsoft.PowerShell.Utility -ErrorAction Stop; Import-Module CimCmdlets -ErrorAction Stop; ';
const PROCESS_TABLE_QUERY = WINDOWS_PROCESS_MODULES + 'Get-CimInstance Win32_Process'
  + ' | Select-Object ProcessId,ParentProcessId,CommandLine | ConvertTo-Json -Compress';

function parseWindowsTable(out) {
  const rows = JSON.parse(out);
  return (Array.isArray(rows) ? rows : [rows]).map(row => ({
    pid: row.ProcessId, ppid: row.ParentProcessId, command: row.CommandLine || '',
  }));
}

function parsePsTable(out) {
  return out.split('\n').map(line => line.match(/^\s*(\d+)\s+(\d+)\s+(.*)$/)).filter(Boolean)
    .map(([, pid, ppid, command]) => ({ pid: Number(pid), ppid: Number(ppid), command }));
}

function readProcessTable() {
  if (process.platform === 'win32') {
    return parseWindowsTable(execFileSync('powershell', ['-NoProfile', '-NonInteractive', '-Command',
      PROCESS_TABLE_QUERY,
    ], { encoding: 'utf8', timeout: 30_000, windowsHide: true }));
  }
  return parsePsTable(execFileSync('/bin/ps', ['-axo', 'pid=,ppid=,command='], { encoding: 'utf8' }));
}

function readProcessTableAsync() {
  if (process.platform === 'win32') {
    return new Promise((resolve, reject) => {
      execFile('powershell', ['-NoProfile', '-NonInteractive', '-Command', PROCESS_TABLE_QUERY], {
        encoding: 'utf8', timeout: 30_000, windowsHide: true, maxBuffer: 8 * 1024 * 1024,
      }, (error, out) => {
        if (error) { reject(error); return; }
        try { resolve(parseWindowsTable(out)); } catch (parseError) { reject(parseError); }
      });
    });
  }
  return new Promise((resolve, reject) => {
    execFile('/bin/ps', ['-axo', 'pid=,ppid=,command='], { encoding: 'utf8' }, (error, out) => {
      if (error) { reject(error); return; }
      try { resolve(parsePsTable(out)); } catch (parseError) { reject(parseError); }
    });
  });
}

// 诊断用：现查一次带映像名和命令行的进程表（不经过 processTable() 的 2 秒缓存）。
function processDetails() {
  if (process.platform !== 'win32') return [];
  const out = execFileSync('powershell', ['-NoProfile', '-NonInteractive', '-Command',
    WINDOWS_PROCESS_MODULES + 'Get-CimInstance Win32_Process | Select-Object ProcessId,ParentProcessId,Name,CommandLine | ConvertTo-Json -Compress',
  ], { encoding: 'utf8', timeout: 30_000, windowsHide: true });
  const rows = JSON.parse(out);
  return (Array.isArray(rows) ? rows : [rows]).map(row => ({
    pid: row.ProcessId, ppid: row.ParentProcessId, name: row.Name || '',
    command: row.CommandLine || '',
  }));
}

// 诊断用：现查一次整张表（不经 processTable() 的 2 秒缓存），Windows 上带映像名，
// Mac 上从 ps 的命令行取文件名。那台忙时查一次要 1～几秒，只在收尾出事那一回调。
function processTableDetailed() {
  if (process.platform === 'win32') return processDetails();
  return readProcessTable().map(row => ({
    pid: row.pid, ppid: row.ppid,
    name: path.basename(row.command.split(/\s+/)[0] || ''), command: row.command,
  }));
}

// 诊断用：现查一次整张表，带映像名、命令行和出生时刻（毫秒；Mac 的 ps 只有秒级，不折）。
// 出生时刻用来挡 pid 回收：比父进程还早出生的行不可能是它的子孙，它的 ppid 指的是那个号
// 被回收给我们的进程之前的主子。Windows 上 CreationDate 是毫秒级。
function processTableWithBirths() {
  if (process.platform !== 'win32') {
    return processTableDetailed().map(row => ({ ...row, birthMs: null }));
  }
  const executable = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  const out = execFileSync(executable, ['-NoProfile', '-NonInteractive', '-Command',
    WINDOWS_PROCESS_MODULES + 'Get-CimInstance Win32_Process | Where-Object { $null -ne $_.CreationDate }'
    + ' | Select-Object ProcessId,ParentProcessId,Name,CommandLine,'
    + "@{n='birthMs';e={([DateTimeOffset]$_.CreationDate).ToUnixTimeMilliseconds()}} | ConvertTo-Json -Compress",
  ], { encoding: 'utf8', timeout: 30_000, windowsHide: true });
  const rows = JSON.parse(out);
  return (Array.isArray(rows) ? rows : [rows]).map(row => ({
    pid: row.ProcessId, ppid: row.ParentProcessId, name: row.Name || '',
    command: row.CommandLine || '', birthMs: Number(row.birthMs),
  }));
}

// 给定几个 pid，回它们自己加它们爹的那几行，好看清剩下的是谁、谁起的。
function describeProcesses(pids) {
  const table = processDetails();
  const wanted = new Set(pids);
  const parents = new Set(table.filter(row => wanted.has(row.pid)).map(row => row.ppid));
  return table.filter(row => wanted.has(row.pid) || parents.has(row.pid));
}

function branchOf(rows, rootPid) {
  const branch = new Set([rootPid]);
  let changed = true;
  while (changed) {
    changed = false;
    for (const row of rows) {
      if (!branch.has(row.ppid) || branch.has(row.pid)) continue;
      branch.add(row.pid);
      changed = true;
    }
  }
  return rows.filter(row => branch.has(row.pid));
}

function sleepDescendants(rootPid, needle = 'sleep 600') {
  return branchOf(processTable(), rootPid).filter(row => row.command.includes(needle));
}

const clip = (text, max = 200) => {
  const line = String(text ?? '').replace(/\s+/g, ' ').trim();
  return line.length > max ? `${line.slice(0, max)}…` : line;
};

function describeSleepWait(runtime, needle, upstream, lastError) {
  const kinds = upstream?.requests?.length
    ? upstream.requests.map(request => request.kind || 'other').join(' → ')
    : '(none)';
  const lines = [`fake upstream request kinds: ${kinds}`];
  const piPid = runtime.proc?.pid;
  if (!piPid) {
    lines.push('no Pi process was running at that moment');
    return lines.join('\n');
  }
  let rows;
  try {
    rows = processTableDetailed();
  } catch (error) {
    lines.push(`Pi pid ${piPid}: the process table could not be read: ${clip(error.message)}`);
    return lines.join('\n');
  }
  const branch = branchOf(rows, piPid);
  if (!branch.some(row => row.pid === piPid)) lines.push(`Pi pid ${piPid} is not in the process table`);
  lines.push(`processes in the branch of Pi pid ${piPid}:`);
  for (const row of branch) {
    lines.push(`- ${clip(row.name || '?')} pid ${row.pid} (parent ${row.ppid}): ${clip(row.command)}`);
  }
  const loose = rows.filter(row => row.command.includes(needle) && !branch.some(owner => owner.pid === row.pid));
  if (loose.length) {
    lines.push(`rows running ${needle} that hang off no Pi of this run:`);
    for (const row of loose) lines.push(`- ${clip(row.name || '?')} pid ${row.pid} (parent ${row.ppid}): ${clip(row.command)}`);
  }
  if (lastError) lines.push(`the last process table read failed: ${clip(lastError)}`);
  return lines.join('\n');
}

async function waitForSleep(runtime, needle, label, upstream, { afterKind = null, deadlineMs = 30_000 } = {}) {
  const deadline = Date.now() + deadlineMs;
  let reads = 0;
  let slowest = 0;
  let lastError = null;
  while (Date.now() < deadline) {
    const piPid = runtime.proc?.pid;
    const dispatched = !afterKind || upstream.requests.some(request => request.kind === afterKind);
    if (piPid && dispatched) {
      const started = Date.now();
      let rows = null;
      try { rows = await readProcessTableAsync(); } catch (error) { lastError = error.message; }
      reads += 1;
      slowest = Math.max(slowest, Date.now() - started);
      const found = rows && branchOf(rows, piPid).filter(row => row.command.includes(needle));
      if (found?.length) return found;
    }
    await new Promise(resolve => setTimeout(resolve, 25));
  }
  throw new Error(`timed out waiting for ${label} after ${deadlineMs} ms`
    + ` (${reads} process table reads, slowest ${slowest} ms)\n`
    + describeSleepWait(runtime, needle, upstream, lastError));
}

function liveSleepPids(pids, needle = 'sleep 600') {
  if (process.platform === 'win32') {
    // Liveness only: asking WMI again on every poll is what made this file hit the
    // runner's 20s file timeout. A zero signal just tests whether the pid still exists.
    return pids.filter(pid => {
      try { process.kill(pid, 0); return true; } catch { return false; }
    });
  }
  const rows = new Map(processTable().map(row => [row.pid, row.command]));
  return pids.filter(pid => rows.get(pid)?.includes(needle));
}

async function sleepAliveNow(pids, needle = 'sleep 600') {
  if (process.platform !== 'win32') return liveSleepPids(pids, needle);
  const rows = await readProcessTableAsync();
  const wanted = new Set(pids);
  return rows.filter(row => wanted.has(row.pid) && row.command.includes(needle)).map(row => row.pid);
}

async function waitForSleepGone(pids, needle, label, deadlineMs = 30_000) {
  const deadline = Date.now() + deadlineMs;
  const wanted = new Set(pids);
  let lastError = null;
  for (;;) {
    let alive = pids;
    try { alive = await sleepAliveNow(pids, needle); } catch (error) { lastError = error.message; }
    if (!alive.length) return [];
    if (Date.now() >= deadline) {
      const lines = [`timed out waiting for ${label} after ${deadlineMs} ms`,
        `still running: ${alive.join(',')}`];
      try {
        const table = processTableDetailed();
        for (const row of table.filter(row => wanted.has(row.pid))) {
          lines.push(`- ${clip(row.name || '?')} pid ${row.pid} (parent ${row.ppid}): ${clip(row.command)}`);
        }
      } catch (error) {
        lines.push(`the process table could not be read: ${clip(error.message)}`);
      }
      if (lastError) lines.push(`the last process table read failed: ${clip(lastError)}`);
      throw new Error(lines.join('\n'));
    }
    await new Promise(resolve => setTimeout(resolve, 25));
  }
}

async function killAndWait(pids, needle = 'sleep 600') {
  // Windows 上 rmdir 会撞 EBUSY：进程刚被 kill 时它还拿着 work 目录。等它真没了再往下走。
  let live = process.platform === 'win32' ? await sleepAliveNow(pids, needle) : liveSleepPids(pids, needle);
  for (const pid of live) {
    try { process.kill(pid, 'SIGKILL'); } catch {}
  }
  const deadline = Date.now() + 15_000;
  while (live.length && Date.now() < deadline) {
    await new Promise(resolve => setTimeout(resolve, 25));
    if (process.platform !== 'win32') live = liveSleepPids(pids, needle);
    else {
      try { live = await sleepAliveNow(pids, needle); } catch { /* 表读不到就下一拍再核 */ }
    }
  }
  return live;
}

async function waitUntil(read, label, timeoutMs = 30_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const value = read();
    if (value) return value;
    await new Promise(resolve => setTimeout(resolve, 25));
  }
  throw new Error(`timed out waiting for ${label}`);
}

async function destroy(ctx) {
  ctx.watchdogFollowup.stop();
  ctx.meetings.detach();
  ctx.projectDocuments.detach();
  ctx.hub.detach();
  ctx.dispatcher.detach();
  ctx.nudger.stop();
  ctx.lifetick.stop();
  ctx.telegram.destroy();
  ctx.homeBridge?.destroy();
  await ctx.manager.destroyAll();
  ctx.logbook.close();
  return ctx.store.close();
}

// 删目录撞上这几种是「还拿着」：别的错误当场报，不等。
const REMOVAL_CODES = new Set(['EBUSY', 'EPERM', 'ENOTEMPTY']);

function flat(text, max = 220) {
  const line = String(text ?? '').replace(/\s+/g, ' ').trim();
  return line.length > max ? `${line.slice(0, max)}…` : line;
}

function stillRunning(pid) {
  try { process.kill(pid, 0); return true; } catch { return false; }
}

// 已经成僵尸（Mac 上 ps 的命令行就是 `<defunct>`）的不算活着：它不占目录，
// 而 kill(pid, 0) 对它照样成功，不挡掉就会把「目录晚放」报成「进程还在」。
function zombie(row) {
  return process.platform !== 'win32' && Boolean(row) && row.command.startsWith('<defunct>');
}

// 收尾说不出谁还活着就分不出是测试等得不够还是产品没收干净。只在有人没退 / 删目录失败时查：
// 这一条起过的每一只 pi 活没活、挂在它下面的子孙是谁（映像名、命令行、爹）、
// 爹已经退了而挂不到任何一只 pi 下面的照实写「归属认不出」。
// 查一次整张表在那台忙时要 1～几秒，所以绿的路上不调它。
function cleanupRoster({ piStarts, sleepPids, backgroundPids }) {
  let table;
  try {
    table = processTableWithBirths();
  } catch (error) {
    return { alive: true, text: `the process table could not be read: ${flat(error.message)}` };
  }
  const byPid = new Map(table.map(row => [row.pid, row]));
  const described = new Set();
  const recycled = new Set();
  const lines = [];
  let alive = false;

  // 认一只记下的进程只凭它起的时候记下的时刻：同一个号、出生比那次起跑还晚的，是号被回收以后
  // 接了这个号的别的进程，不是它。没记下时刻的才退回表里那一行。
  const startsAt = new Map(piStarts.map(start => [start.pid, start.at]));
  const reusedAt = pid => {
    const at = startsAt.get(pid);
    const born = byPid.get(pid)?.birthMs;
    return Number.isFinite(at) && Number.isFinite(born) && born > at ? born : null;
  };
  const rowOf = pid => (reusedAt(pid) ? undefined : byPid.get(pid));
  // 这一支从几点起：记下的起跑时刻优先；没记下的（记下的 sleep）用表里自己那行。
  const startedAt = pid => startsAt.get(pid) ?? rowOf(pid)?.birthMs ?? null;
  // 比爹还早出生的行不可能是它的子孙：Windows 回收 pid 以后，旧进程留在 ppid 里的号被
  // 我们新起的子进程接住，那条无关的老进程就会被串进这一支。挡掉的记下来。
  const fromBefore = (row, father) => father !== null && Number.isFinite(row.birthMs)
    && row.birthMs < father;

  // 判活只有三种：表里在、不是僵尸 ⇒ 在；表里没有但 pid 还吃信号 ⇒ 在（表和探针之间跑掉的、
  // 表被截断的）；僵尸 ⇒ 已经退了（它不占目录，kill(pid, 0) 对它照样成功）。
  // Windows 上 kill(pid, 0) 对开不了的进程回 EPERM，探针说不清，所以表里有就保守算活。
  const liveness = pid => {
    const row = byPid.get(pid);
    if (row) return zombie(row) ? 'zombie' : 'listed';
    return stillRunning(pid) ? 'unlisted' : 'exited';
  };

  const describe = (pid, label) => {
    // 号被回收了：本场那只已经退了，现在占着这个号的是别人的进程——不报成它，也不进名单。
    const reused = reusedAt(pid);
    const own = reused ? undefined : byPid.get(pid);
    const state = reused ? 'exited' : liveness(pid);
    if (state === 'exited') {
      lines.push(`${label} pid ${pid}: exited`);
    } else if (state === 'zombie') {
      lines.push(`${label} pid ${pid}: already exited, zombie in the process table: ${flat(own.command)}`);
    } else if (state === 'unlisted') {
      alive = true;
      lines.push(`${label} pid ${pid} is still running but not in the process table`);
    } else {
      alive = true;
      lines.push(`${label} pid ${pid} is still running: ${flat(own.name)} ${flat(own.command)}`);
    }
    // 爹退了不等于它这一支都退了：表里挂在它下面的照样走一遍，别因为上面那句「exited」跳过后代。
    const branch = new Set([pid]);
    described.add(pid);
    let changed = true;
    while (changed) {
      changed = false;
      for (const row of table) {
        if (branch.has(row.pid) || !branch.has(row.ppid)) continue;
        if (fromBefore(row, startedAt(row.ppid))) { recycled.add(row.pid); continue; }
        // 号被拿走以后才起的，是这个号的新主人那一支，不算这一支。
        if (reusedAt(row.ppid) !== null && row.birthMs >= reusedAt(row.ppid)) continue;
        branch.add(row.pid);
        described.add(row.pid);
        changed = true;
        const parent = rowOf(row.ppid);
        const who = `parent ${parent
          ? `${flat(parent.name)} pid ${parent.pid}`
          : `pid ${row.ppid} (not in the process table)`}`;
        if (zombie(row)) {
          lines.push(`- already exited under ${label} pid ${pid}, zombie in the process table:`
            + ` ${flat(row.name)} pid ${row.pid}, ${who}: ${flat(row.command)}`);
        } else {
          alive = true;
          lines.push(`- still running under ${label} pid ${pid}: ${flat(row.name)} pid ${row.pid},`
            + ` ${who}: ${flat(row.command)}`);
        }
      }
    }
  };

  piStarts.forEach((start, index) => describe(start.pid, `pi #${index + 1} (${start.detail})`));
  sleepPids.forEach(pid => describe(pid, 'recorded foreground sleep 600'));
  backgroundPids.forEach(pid => describe(pid, 'recorded background sleep 300'));

  // 记下的时候只跟了当时那只 pi，换过 pi 之后起的、或者爹已经退了的，挂不回任何一支：
  // 命令行里带本条这两个 sleep 的就是这场的，报出来，归属照实写认不出。
  const firstStartedAt = startedAt(piStarts[0]?.pid);
  for (const row of table) {
    if (described.has(row.pid) || zombie(row)) continue;
    if (fromBefore(row, firstStartedAt)) continue;
    const background = row.command.includes(BACKGROUND_COMMAND);
    if (!background && !row.command.includes('sleep 600')) continue;
    alive = true;
    const parent = byPid.get(row.ppid);
    lines.push(`- ${flat(row.name)} pid ${row.pid}, parent ${parent
      ? `${flat(parent.name)} pid ${parent.pid}`
      : `pid ${row.ppid} (not in the process table)`}, none of the Pi started here is its parent`
      + ` (归属认不出), looks like this test's ${background ? 'background sleep 300' : 'sleep 600'}:
  ${flat(row.command)}`);
  }

  if (recycled.size) {
    lines.push(`- dropped ${recycled.size} process row(s) born before the process whose pid they`
      + ' name as their parent (that pid was reused)');
  }
  return { alive, text: lines.length ? lines.join('\n') : 'no process from this test is still running' };
}

// 删目录：本场进程都退了还删不掉 ⇒ 目录晚放，再等一会儿；还有活着的 ⇒ 连名单一起报，
// 不拿等待盖过去。等的那会儿不重复查表。
async function removeRoot(root, roster) {
  const deadline = Date.now() + 6_000;
  let rosterRead = null;
  const check = () => (rosterRead ??= roster());
  for (;;) {
    try {
      fs.rmSync(root, { recursive: true, force: true });
      return;
    } catch (error) {
      if (!REMOVAL_CODES.has(error.code)) {
        throw new Error(`removing the test root failed: ${error.code}: ${error.message}\n${check().text}`);
      }
      if (check().alive) {
        throw new Error(`the test root must be removable after cleanup: ${error.code}: ${error.message}`
          + ` while this test's processes are still running:\n${check().text}`);
      }
      if (Date.now() >= deadline) {
        throw new Error(`the test root must be removable after cleanup: ${error.code} after 6 s:`
          + ` ${error.message}\n${check().text}`);
      }
      await new Promise(resolve => setTimeout(resolve, 100));
    }
  }
}

// 测试自己红了的话，头一个错是它的，收尾的错跟在后面。
function firstError(problems) {
  const [first, ...rest] = problems;
  if (rest.length) {
    first.message += `\n\ncleanup also failed:\n${rest.map(error => `- ${error.message}`).join('\n')}`;
  }
  return first;
}

module.exports = {
  PI_CLI, TOKEN, FOLLOWUP, BACKGROUND_COMMAND, fakeUpstream, sleepDescendants, waitForSleep,
  liveSleepPids, sleepAliveNow, waitForSleepGone, killAndWait, waitUntil, destroy, describeProcesses,
  processTableDetailed, processTableWithBirths,
  flat, stillRunning, cleanupRoster, removeRoot, firstError,
};
