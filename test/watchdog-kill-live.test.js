'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { build } = require('../src/server');
const { normalizeAgent } = require('../src/config');
const createWatchdogInterrupt = require('../src/lib/watchdog-interrupt');

const {
  PI_CLI, TOKEN, BACKGROUND_COMMAND, fakeUpstream, waitForSleep, waitForSleepGone, killAndWait,
  waitUntil,
  destroy, flat, stillRunning, cleanupRoster, removeRoot, firstError,
} = require('./watchdog-live-fixture');

// 这套现场里唯一「不真」的一处：打断根本送不到 pi（runner.abort 换成不写 stdin），
// 好让限时那条后手露出来。真 pi 一定响应 abort，造不出「它不理」的现场；
// 其余全真：真 pi、真后台任务、真前台 sleep、真整窗杀、真补话。
test('real Pi that never answers the interrupt is killed at the deadline; the note counts the cleaned background tasks', {
  timeout: 180_000,
}, async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mousecrew-watchdog-late-'));
  for (const directory of ['home', 'data', 'work', 'sessions', 'agent', 'tmp', 'projects']) {
    fs.mkdirSync(path.join(root, directory), { recursive: true });
  }
  const upstream = await fakeUpstream();
  let ctx = null;
  let sleepPids = [];
  let backgroundPids = [];
  // 这一条起过的每只 pi：runtime.proc 会被换掉，中途那只只活了零点几秒、轮询会漏，
  // 所以认「进程起来」那个事件（它同步发在 this.proc 指上新进程之后），不靠采样。
  const piStarts = [];
  let bodyError = null;
  try {
    fs.writeFileSync(path.join(root, 'agent', 'models.json'), JSON.stringify({ providers: {
      fake: { baseUrl: upstream.url, api: 'openai-completions', apiKey: 'fake-key',
        models: [{ id: 'fake-1', contextWindow: 100_000, maxTokens: 4096 }] },
    } }));
    const raw = [{
      id: 'worker', displayName: '现场鼠', workspace: 'ws', transport: 'local',
      runner: 'pi', permissions: 'never', workDir: path.join(root, 'work'),
      localMcp: false, kimiCu: false, idleTimeoutMs: 60_000,
      turnIdleMs: 3000, turnHardMs: 600_000,
      pi: {
        provider: 'fake', model: 'fake-1', sessionDir: path.join(root, 'sessions'),
        extensions: [], args: ['--no-skills'], command: [process.execPath, PI_CLI], env: {
          HOME: path.join(root, 'home'), TMPDIR: path.join(root, 'tmp'),
          PI_CODING_AGENT_DIR: path.join(root, 'agent'), PI_OFFLINE: '1',
          PI_TELEMETRY: '0', PI_SKIP_VERSION_CHECK: '1',
        },
      },
    }];
    const workspaces = [{ id: 'ws', name: 'Probe' }];
    const agents = raw.map(agent => normalizeAgent(agent, workspaces));
    const tokenFile = path.join(root, 'data', 'auth.json');
    const agentsFile = path.join(root, 'agents.json');
    fs.writeFileSync(tokenFile, JSON.stringify({ token: TOKEN }), { mode: 0o600 });
    fs.writeFileSync(agentsFile, JSON.stringify({ workspaces, agents: raw }, null, 2));
    const config = {
      host: '127.0.0.1', port: 0, dbPath: path.join(root, 'data', 'probe.db'),
      archivePath: path.join(root, 'data', 'archive.jsonl'), tokenFile, workspaces,
      projectsDir: path.join(root, 'projects'),
      projectDiscoveryFile: path.join(root, 'data', 'project-discovery.json'),
      claudeAccountsDir: path.join(root, 'data', 'claude-accounts'),
      nudge: { enabled: false }, delivery: {}, contextWatch: { enabled: false },
      notify: { type: 'none' }, remoteBridge: { enabled: false },
    };
    ctx = build({ config, agents, roster: raw, agentsFile });
    const events = [];
    for (const name of ['watchdog', 'done', 'flow', 'log']) {
      ctx.manager.on(name, value => events.push({ at: new Date().toISOString(), name, value }));
    }

    const runtime = ctx.manager.runtime('worker');
    runtime.runner.abort = () => {};
    const watchdog = createWatchdogInterrupt(runtime, { settleMs: 5000 });
    let sleepsSeen = false;
    let heldTurn = null;
    runtime._watchdog = (turn) => {
      if (sleepsSeen) { watchdog(turn); return; }
      heldTurn = turn;
    };
    ctx.manager.on('log', value => {
      if (value.kind !== 'process-start' || !runtime.proc?.pid) return;
      piStarts.push({ pid: runtime.proc.pid, at: Date.now(), detail: flat(value.message) });
    });
    const work = runtime.send('WATCHDOG-LIVE-START', { source: 'dm', caller: 'dm' }).catch(() => {});
    await waitUntil(() => upstream.requests.some(request => request.kind === 'initial-tool'),
      'first upstream request');
    await waitUntil(() => runtime.backgroundTaskCount() === 1, 'real background task');
    const sleeping = await waitForSleep(runtime, 'sleep 600', 'sleep 600 child', upstream,
      { afterKind: 'foreground-tool' });
    sleepPids = sleeping.map(row => row.pid);
    backgroundPids = (await waitForSleep(runtime, BACKGROUND_COMMAND, 'background sleep process',
      upstream, { afterKind: 'initial-tool' })).map(row => row.pid);
    const piPid = runtime.proc.pid;
    const oldProc = runtime.proc;
    const kill = oldProc.kill.bind(oldProc);
    let terminatedAt;
    oldProc.kill = (...args) => { terminatedAt ??= Date.now(); return kill(...args); };

    sleepsSeen = true;
    if (heldTurn) watchdog(heldTurn);
    const interrupt = await waitUntil(
      () => events.find(event => event.name === 'watchdog' && event.value.interrupted), 'interrupt attempt');
    assert.equal(interrupt.value.backgroundTasks, 1);
    const late = await waitUntil(
      () => events.find(event => event.name === 'watchdog' && event.value.late), 'late kill', 120_000);
    assert.equal(late.value.backgroundTasks, 1, '清掉的那个数从账本里读');
    await waitUntil(() => runtime.proc && runtime.proc.pid !== piPid, 'pi replaced', 30_000);
    await waitForSleepGone(sleepPids, 'sleep 600', 'foreground sleep gone');

    const followupRequest = await waitUntil(
      () => upstream.requests.find(request => request.kind === 'followup'), 'follow-up upstream request');
    assert.match(followupRequest.user, /清掉了 1 个后台任务/);
    assert.ok(!followupRequest.user.includes('后台任务都还在'), '打断那句已经被真话换掉');
    assert.equal(upstream.requests.filter(request => request.kind === 'followup').length, 1, '一个事故只补一句');
    await work;
    t.diagnostic(JSON.stringify({
      piPid, replacedPid: runtime.proc?.pid ?? null, piStarted: piStarts.length,
      interrupted: interrupt.at, late: late.at,
      terminationWaitMs: terminatedAt - Date.parse(late.at),
      backgroundAfter: runtime.backgroundTaskCount(),
    }));
  } catch (error) {
    bodyError = error;
  }
  // 收尾把自己出的错攒起来；测试本身红了的话头一个错是它的（见 firstError）。
  const problems = bodyError ? [bodyError] : [];
  const note = error => problems.push(error instanceof Error ? error : new Error(String(error)));
  const roster = () => cleanupRoster({ piStarts, sleepPids, backgroundPids });
  // 最后那只 pi 在 destroy 之前取：destroy 会把 runtime.proc 收掉。
  const lastProc = ctx?.manager.runtime('worker')?.proc ?? null;
  if (ctx) {
    try { await destroy(ctx); } catch (error) { note(new Error(`destroying the test server failed: ${flat(error.message)}`)); }
  }
  // destroy 的收尸是异步的（stdin 即合、SIGTERM +200ms、SIGKILL 兜底 +5s）；
  // 它的 cwd 就是 work，pi 没退干净 rmdir 会撞 EBUSY。等它死透再删；15 秒还没退就明说。
  if (lastProc) {
    const exited = () => lastProc.exitCode !== null || lastProc.signalCode !== null
      || !stillRunning(lastProc.pid);
    const deadline = Date.now() + 15_000;
    let gone = false;
    while (Date.now() < deadline) {
      if (exited()) { gone = true; break; }
      await new Promise(resolve => setTimeout(resolve, 25));
    }
    if (!gone) {
      note(new Error(`the last Pi (pid ${lastProc.pid}) was still alive 15000 ms after destroyAll:\n${roster().text}`));
    }
  }
  const stragglers = [
    ...await killAndWait(sleepPids),
    ...await killAndWait(backgroundPids, BACKGROUND_COMMAND),
  ];
  try { await upstream.close(); } catch (error) { note(new Error(`closing the fake upstream failed: ${flat(error.message)}`)); }
  if (stragglers.length) {
    t.diagnostic(`leftover processes before rm: ${stragglers.join(',')}`);
  }
  try { await removeRoot(root, roster); } catch (error) { note(error); }
  if (problems.length) throw firstError(problems);
});
