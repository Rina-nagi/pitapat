'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { build } = require('../src/server');
const { normalizeAgent } = require('../src/config');
const {
  PI_CLI, TOKEN, fakeUpstream, sleepDescendants, waitUntil, destroy, describeProcesses,
} = require('./watchdog-live-fixture');

// 收尾那一刻子进程可能还在目录里写：这几种错误是暂时的，重试到真删掉。
const REMOVAL_CODES = new Set(['EBUSY', 'EPERM', 'ENOTEMPTY']);

function flat(text, max = 220) {
  const line = String(text ?? '').replace(/\s+/g, ' ').trim();
  return line.length > max ? `${line.slice(0, max)}…` : line;
}

// 剩下的是谁：映像名、命令行、爹的映像名和命令行。进程表读不了就照实说。
function describeRows(rows) {
  let table;
  try {
    table = describeProcesses(rows.map(row => row.pid));
  } catch (error) {
    return rows.map(row => `- pid ${row.pid}, the process table could not be read: ${flat(error.message)}`).join('\n');
  }
  const byPid = new Map(table.map(row => [row.pid, row]));
  return rows.map(row => {
    const own = byPid.get(row.pid);
    const parent = own && byPid.get(own.ppid);
    const self = own
      ? `${own.name} (pid ${own.pid}) ${flat(own.command)}`
      : `pid ${row.pid} (not in the process table any more)`;
    const father = parent
      ? `${parent.name} (pid ${parent.pid}) ${flat(parent.command)}`
      : `pid ${own?.ppid ?? row.ppid} (not in the process table)`;
    return `- ${self}; parent ${father}`;
  }).join('\n');
}

function upstreamSummary(upstream) {
  const kinds = new Map();
  for (const request of upstream.requests) {
    const kind = request.kind || 'unrecorded';
    kinds.set(kind, (kinds.get(kind) || 0) + 1);
  }
  return kinds.size ? [...kinds].map(([kind, count]) => `${kind}×${count}`).join(', ') : 'none';
}

// 起场卡住时，让人看得出卡在哪：pi 起没起、它现在有哪些子孙、假上游收到了什么。
function runtimeState(runtime, upstream) {
  const parts = [];
  try {
    const proc = runtime.proc;
    parts.push(proc ? `pi pid ${proc.pid} started (exitCode ${proc.exitCode ?? 'still running'})` : 'the pi process never started');
    if (proc) {
      let descendants = null;
      try { descendants = sleepDescendants(proc.pid, ''); } catch (error) { parts.push(`the process table could not be read: ${flat(error.message)}`); }
      if (descendants) {
        parts.push(descendants.length
          ? `descendants: ${descendants.map(row => `${flat(row.command, 120)} (pid ${row.pid})`).join('; ')}`
          : 'no descendants');
      }
    }
  } catch (error) {
    parts.push(`the pi state could not be read: ${flat(error.message)}`);
  }
  parts.push(`fake upstream requests: ${upstreamSummary(upstream)}`);
  return parts.join('; ');
}

// 这张进程表里，roots 自己和此刻还挂在他们下面的进程。roots 靠 pid + birthTicks 认，认的是同一个进程，不是重号。
function liveTree(rows, roots) {
  const matched = new Set();
  const alive = [];
  for (const row of rows) {
    if (!roots.some(root => row.pid === root.pid && row.birthTicks === root.birthTicks)) continue;
    matched.add(row.pid);
    alive.push(row);
  }
  let changed = true;
  while (changed) {
    changed = false;
    for (const row of rows) {
      if (matched.has(row.pid) || !matched.has(row.ppid)) continue;
      matched.add(row.pid);
      alive.push(row);
      changed = true;
    }
  }
  return alive;
}

async function waitForTreeExit(table, roots, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const alive = liveTree(await table(), roots);
    if (!alive.length) return { alive, waited: timeoutMs - (deadline - Date.now()) };
    if (Date.now() >= deadline) return { alive, waited: timeoutMs };
    await new Promise(resolve => setTimeout(resolve, 100));
  }
}

function leftover(dir) {
  if (!dir) return '';
  try {
    const entries = fs.readdirSync(dir).slice(0, 10);
    return `\nobjects left in ${dir}: ${entries.length ? entries.join(', ') : '(none)'}`;
  } catch (error) {
    return `\n${dir} could not be listed: ${error.code}`;
  }
}

async function removeRoot(root, roots, table) {
  const deadline = Date.now() + 6_000;
  for (;;) {
    try {
      fs.rmSync(root, { recursive: true, force: true });
      return;
    } catch (error) {
      if (!REMOVAL_CODES.has(error.code)) {
        throw new Error(`removing the test work directory failed: ${error.code}: ${error.message}`);
      }
      if (Date.now() >= deadline) {
        let stillAlive = [];
        try { stillAlive = liveTree(await table(), roots); } catch {}
        throw new Error(`the test work directory must be removable after cleanup: ${error.code} after 6 s: ${error.message}`
          + leftover(error.path)
          + (stillAlive.length ? `\nstill running:\n${describeRows(stillAlive)}` : ''));
      }
      await new Promise(resolve => setTimeout(resolve, 100));
    }
  }
}

for (const action of ['stop', 'restart']) {
  test(`Windows real Pi ${action} cleans the foreground process tree`, {
    skip: process.platform !== 'win32', timeout: 90_000,
  }, async t => {
    const readWindowsProcesses = require('../kit/core/background/readWindowsProcesses');
    const runWindowsStepsAsync = require('../kit/core/background/runWindowsStepsAsync');
    const table = () => runWindowsStepsAsync(readWindowsProcesses([]));
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mousecrew-pi-tree-'));
    for (const directory of ['home', 'data', 'work', 'sessions', 'agent', 'tmp', 'projects']) {
      fs.mkdirSync(path.join(root, directory), { recursive: true });
    }
    const upstream = await fakeUpstream();
    const roots = [];
    let ctx;
    let tracked = [];
    const problems = [];
    try {
      fs.writeFileSync(path.join(root, 'agent', 'models.json'), JSON.stringify({ providers: {
        fake: { baseUrl: upstream.url, api: 'openai-completions', apiKey: 'fake-key',
          models: [{ id: 'fake-1', contextWindow: 100_000, maxTokens: 4096 }] },
      } }));
      const raw = [{
        id: 'worker', displayName: '现场鼠', workspace: 'ws', transport: 'local',
        runner: 'pi', permissions: 'never', workDir: path.join(root, 'work'),
        localMcp: false, kimiCu: false, idleTimeoutMs: 600_000,
        turnIdleMs: 600_000, turnHardMs: 600_000,
        pi: { provider: 'fake', model: 'fake-1', sessionDir: path.join(root, 'sessions'),
          extensions: [], args: ['--no-skills'], command: [process.execPath, PI_CLI], env: {
            HOME: path.join(root, 'home'), TMPDIR: path.join(root, 'tmp'),
            PI_CODING_AGENT_DIR: path.join(root, 'agent'), PI_OFFLINE: '1',
            PI_TELEMETRY: '0', PI_SKIP_VERSION_CHECK: '1',
          } },
      }];
      const workspaces = [{ id: 'ws', name: 'Probe' }];
      const tokenFile = path.join(root, 'data', 'auth.json');
      const agentsFile = path.join(root, 'agents.json');
      fs.writeFileSync(tokenFile, JSON.stringify({ token: TOKEN }), { mode: 0o600 });
      fs.writeFileSync(agentsFile, JSON.stringify({ workspaces, agents: raw }));
      ctx = build({ config: {
        host: '127.0.0.1', port: 0, dbPath: path.join(root, 'data', 'probe.db'),
        archivePath: path.join(root, 'data', 'archive.jsonl'), tokenFile, workspaces,
        projectsDir: path.join(root, 'projects'),
        projectDiscoveryFile: path.join(root, 'data', 'project-discovery.json'),
        claudeAccountsDir: path.join(root, 'data', 'claude-accounts'),
        nudge: { enabled: false }, delivery: {}, contextWatch: { enabled: false },
        notify: { type: 'none' }, remoteBridge: { enabled: false },
      }, agents: raw.map(agent => normalizeAgent(agent, workspaces)), roster: raw, agentsFile });
      const runtime = ctx.manager.runtime('worker');
      runtime.send('WATCHDOG-LIVE-START', { source: 'dm', caller: 'dm' }).catch(() => {});
      try {
        await waitUntil(() => runtime.proc && sleepDescendants(runtime.proc.pid).length, 'foreground sleep');
      } catch (error) {
        throw new Error(`${error.message} (${runtimeState(runtime, upstream)})`);
      }
      const proc = runtime.proc;
      const readStarted = Date.now();
      const rows = await table();
      const processTableReadMs = Date.now() - readStarted;
      const procRow = rows.find(row => row.pid === proc.pid);
      const selected = new Set([proc.pid]);
      const births = new Map(rows.map(row => [row.pid, row.birthMs]));
      const recycled = new Set();
      let changed = true;
      while (changed) {
        changed = false;
        for (const row of rows) {
          if (selected.has(row.pid) || !selected.has(row.ppid)) continue;
          // Windows 会回收 pid：比父进程还早出生的进程不可能是它的子孙，它的 ppid 指的是
          // 那个号被回收给我们的进程之前的主子。不挡掉，随便一个老进程都会被算成旧 pi 的子孙。
          if (row.birthMs < births.get(row.ppid)) { recycled.add(row.pid); continue; }
          selected.add(row.pid);
          changed = true;
        }
      }
      tracked = rows.filter(row => selected.has(row.pid));
      assert.ok(tracked.length >= 3, 'real Pi and foreground shell tree must be present');
      roots.push({ pid: proc.pid, birthTicks: procRow.birthTicks });
      const kill = proc.kill.bind(proc);
      let elapsed;
      const started = Date.now();
      proc.kill = (...args) => { elapsed ??= Date.now() - started; return kill(...args); };
      runtime[action]();
      await waitUntil(() => elapsed !== undefined, 'old pi termination');
      if (action === 'restart') {
        await waitUntil(() => runtime.proc && runtime.proc !== proc, 'replacement pi');
        const replacementRow = (await table()).find(row => row.pid === runtime.proc.pid);
        roots.push({ pid: runtime.proc.pid, birthTicks: replacementRow.birthTicks });
      }
      const deadline = Date.now() + 30_000;
      let remaining;
      do {
        const current = await table();
        remaining = tracked.filter(old => current.some(row => row.pid === old.pid && row.birthTicks === old.birthTicks));
        if (!remaining.length) break;
        await new Promise(resolve => setTimeout(resolve, 100));
      } while (Date.now() < deadline);
      const detail = remaining.length
        ? `at the 30 s wall ${remaining.length} of ${tracked.length} tracked processes still matched:\n${describeRows(remaining)}`
        : '';
      assert.deepEqual(remaining, [], ['the original Pi and its recorded descendants must be gone', detail].filter(Boolean).join('\n'));
      t.diagnostic(JSON.stringify({ action, processTableReadMs, terminationWaitMs: elapsed, tracked: tracked.length, droppedRecycledPids: recycled.size }));
    } catch (error) {
      problems.push(error);
    }
    const cleanup = async () => {
      if (ctx) {
        try { await destroy(ctx); } catch (error) { problems.push(new Error(`destroying the test server failed: ${flat(error.message)}`)); }
      }
      // destroyAll 停 pi 是异步的；它们没退干净时删目录会撞 EBUSY / ENOTEMPTY，等一会儿再删。
      if (roots.length) {
        try {
          const { alive, waited } = await waitForTreeExit(table, roots, 8_000);
          if (alive.length) problems.push(new Error(`pi processes were still alive ${waited} ms after destroyAll:\n${describeRows(alive)}`));
        } catch (error) { problems.push(new Error(`waiting for the pi processes to exit failed: ${flat(error.message)}`)); }
      }
      try { await upstream.close(); } catch (error) { problems.push(new Error(`closing the fake upstream failed: ${flat(error.message)}`)); }
      try { await removeRoot(root, roots, table); } catch (error) { problems.push(error); }
    };
    try { await cleanup(); } catch (error) { problems.push(error); }
    if (!problems.length) return;
    const [first, ...rest] = problems;
    if (rest.length) first.message += `\n\ncleanup also failed:\n${rest.map(error => `- ${error.message}`).join('\n')}`;
    throw first;
  });
}