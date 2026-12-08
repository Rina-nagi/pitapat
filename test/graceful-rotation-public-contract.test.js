'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { AgentManager } = require('../src/lib/agent-manager');
const { normalizeAgent } = require('../src/config');
const { createSideWindows } = require('../src/lib/side-window');
const { fakeProcess, finishClaude, prompts } = require('./fixtures/runtime-contract-harness');

const WORK_HANDOFF = '这是测试窗\n\n## 正在做\n继续\n\n## 不属于哪件事的话\n无\n\n## 手上还有\n无\n\n## 想到但没深入的\n无';
const flush = () => new Promise(resolve => setImmediate(resolve));
async function settle() { await flush(); await flush(); }
async function many(count = 8) { for (let index = 0; index < count; index++) await flush(); }

function selectSession(runtime, sessionId, title = 'Session') {
  runtime.adoptSession(sessionId, title, 'claude');
  const selected = runtime.listSessions().sessions.find(entry => entry.sessionId === sessionId);
  assert.equal(runtime.switchSession(selected.localSessionId).ok, true);
  return selected.localSessionId;
}

function makeManaged(t, { config = {}, wash, realWash = false } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mousecrew-rotate-contract-'));
  const procs = [];
  const calls = [];
  let sequence = 0;
  const cfg = normalizeAgent({
    id: 'tester', transport: 'local', runner: 'claude', workDir: root,
    claudeHome: path.join(root, 'claude-home'), compactKind: 'work',
    idleTimeoutMs: 60_000, turnIdleMs: 60_000, turnHardMs: 120_000,
    ...config,
  });
  const defaultWash = async (manager, id, options) => {
    const runtime = manager.runtime(id);
    const token = runtime.beginSessionChange();
    if (!token) return { status: 'busy' };
    try {
      options.onProgress({ type: 'wash', phase: 'start', auto: true });
      if (!runtime.currentSessionHasContent()) {
        runtime.newSession(token);
        return { status: 'plain' };
      }
      const sessionId = `washed-${++sequence}`;
      assert.equal(runtime.adoptSession(sessionId, null, runtime.cfg.runner), true);
      const adopted = runtime.listSessions().sessions.find(entry => entry.sessionId === sessionId);
      const switched = runtime.switchSession(adopted.localSessionId, 'wash', token);
      options.onProgress({
        type: 'wash', phase: 'done', auto: true, localSessionId: switched.localSessionId,
      });
      return { status: 'done', sessionId, localSessionId: switched.localSessionId };
    } finally {
      runtime.endSessionChange(token);
    }
  };
  const washSession = async (manager, id, options) => {
    calls.push({ id, options: { auto: options.auto, rotate: options.rotate } });
    return (wash || defaultWash)(manager, id, options, defaultWash);
  };
  const deps = {
    dataDir: root,
    spawn: () => { const proc = fakeProcess(); procs.push(proc); return proc; },
  };
  if (!realWash) deps.washSession = washSession;
  const manager = new AgentManager([cfg], deps);
  const openings = [];
  const realBackground = manager.sendBackgroundMessage.bind(manager);
  manager.sendBackgroundMessage = (id, message, options) => {
    openings.push({ id, options });
    return realBackground(id, message, options);
  };
  const runtime = manager.runtime(cfg.id);
  t.after(() => { manager.destroyAll(); fs.rmSync(root, { recursive: true, force: true }); });
  return { root, cfg, manager, runtime, procs, calls, openings };
}

async function makeIdle(made, sessionId = 'old-session') {
  selectSession(made.runtime, sessionId);
  made.runtime.start();
  const initial = made.runtime.send('initial turn', { source: 'dm' });
  await settle();
  made.procs[0].say({ type: 'system', subtype: 'init', session_id: sessionId });
  made.procs[0].say({ type: 'assistant', message: { content: [{ type: 'text', text: 'ready' }] } });
  finishClaude(made.procs[0], 'ready', sessionId);
  await initial;
  made.procs[0].written.length = 0;
  await settle();
  assert.equal(made.runtime.status().state, 'idle');
  return sessionId;
}

function writeClaudeRecord(cfg, sessionId) {
  const directory = path.join(
    cfg.claudeHome, 'projects', path.resolve(cfg.workDir).replace(/[^A-Za-z0-9]/g, '-'),
  );
  fs.mkdirSync(directory, { recursive: true });
  fs.writeFileSync(path.join(directory, `${sessionId}.jsonl`), `${JSON.stringify({
    type: 'user', uuid: 'user-1', parentUuid: null, isMeta: false,
    message: { role: 'user', content: 'current work' },
  })}\n`);
}

async function makeRealIdleWithContent(made, sessionId = 'old-session') {
  const work = made.runtime.send('current work', { source: 'dm' });
  made.procs[0].say({ type: 'system', subtype: 'init', session_id: sessionId });
  finishClaude(made.procs[0], 'done', sessionId);
  await work;
  writeClaudeRecord(made.cfg, sessionId);
  await settle();
  return sessionId;
}

function finishRealHandoff(made, sessionId) {
  const target = made.runtime.currentJob.message.match(/存到 (.+?)。/)[1];
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, WORK_HANDOFF);
  const fresh = new Date(Date.now() + 1000);
  fs.utimesSync(target, fresh, fresh);
  finishClaude(made.procs.at(-1), 'written', sessionId);
}

function incident() {
  return {
    reason: 'prewrite_failed', detail: 'EXIT_7', at: '2026-11-02T00:00:00.000Z',
    current: 10, limit: 20, by: 'tokens', stage: 'prewrite_failed',
  };
}

test('idle, empty, and stopped windows rotate through the wash owner', async t => {
  const idle = makeManaged(t);
  const from = await makeIdle(idle);
  const washEvents = [];
  idle.manager.on('wash', event => washEvents.push(event));
  assert.deepEqual(idle.runtime.rotate(), { queued: false, rotating: true });
  assert.equal(idle.runtime.status().rotationStatus, 'pending_confirmation');
  await settle();
  assert.equal(idle.calls.length, 1);
  assert.deepEqual(idle.calls[0].options, { auto: true, rotate: true });
  assert.equal(idle.runtime.status().rotationStatus, 'verified');
  assert.equal(idle.runtime.status().lastRotate.from, from);
  assert.notEqual(idle.runtime.status().lastRotate.to, from);
  assert.equal(washEvents.some(event => Object.hasOwn(event, 'auto')), false);
  const task = idle.runtime.send('REAL TASK', { source: 'dm' });
  const newProcess = idle.procs.at(-1);
  newProcess.say({ type: 'system', subtype: 'init', session_id: 'washed-1' });
  assert.deepEqual(prompts(newProcess), ['REAL TASK']);
  finishClaude(newProcess, 'done', 'washed-1');
  await task;

  const empty = makeManaged(t);
  assert.deepEqual(empty.runtime.rotate(), { queued: false, rotating: true });
  await settle();
  assert.equal(empty.runtime.status().rotationStatus, 'verified');
  assert.equal(empty.runtime.currentSessionHasContent(), false);

  const stopped = makeManaged(t);
  selectSession(stopped.runtime, 'stopped-session');
  assert.equal(stopped.runtime.status().state, 'stopped');
  assert.deepEqual(stopped.runtime.rotate(), { queued: false, rotating: true });
  await settle();
  assert.equal(stopped.runtime.status().lastRotate.from, 'stopped-session');
  assert.equal(stopped.runtime.status().rotationStatus, 'verified');
});

test('busy and queued work finish in the old session before one wash starts', async t => {
  const made = makeManaged(t);
  selectSession(made.runtime, 'old-session');
  const first = made.runtime.send('FIRST', { source: 'dm' });
  const second = made.runtime.send('SECOND', { source: 'dm' });
  assert.deepEqual(made.runtime.rotate(), { queued: true });
  assert.deepEqual(made.runtime.rotate(), { queued: true });
  assert.equal(made.runtime.status().rotateQueued, true);
  made.procs[0].say({ type: 'system', subtype: 'init', session_id: 'old-session' });
  finishClaude(made.procs[0], 'first done', 'old-session');
  await first;
  assert.deepEqual(prompts(made.procs[0]), ['FIRST', 'SECOND']);
  assert.equal(made.calls.length, 0);
  finishClaude(made.procs[0], 'second done', 'old-session');
  await second;
  await settle();
  assert.equal(made.calls.length, 1);
  assert.equal(made.runtime.status().rotateQueued, false);
  assert.equal(made.runtime.status().rotationStatus, 'verified');
});

test('an approval keeps rotation queued until the approved turn settles', async t => {
  const made = makeManaged(t);
  const work = made.runtime.send('NEEDS APPROVAL', { source: 'dm' });
  made.procs[0].say({ type: 'system', subtype: 'init', session_id: 'old-session' });
  made.procs[0].say({
    type: 'control_request', request_id: 'approval-1',
    request: {
      subtype: 'can_use_tool', tool_name: 'Bash', display_name: 'Run command',
      input: { command: 'true' },
    },
  });
  assert.equal(made.runtime.status().state, 'waiting_approval');
  assert.deepEqual(made.runtime.rotate(), { queued: true });
  assert.deepEqual(made.runtime.answerApproval('approval-1', 'allow'), {
    ok: true, requestId: 'approval-1', decision: 'allow',
  });
  finishClaude(made.procs[0], 'approved', 'old-session');
  await work;
  await settle();
  assert.equal(made.calls.length, 1);
  assert.equal(made.runtime.status().rotationStatus, 'verified');
});

test('a pending Claude background follow-up keeps rotation queued until it settles', async t => {
  const made = makeManaged(t);
  await makeIdle(made);
  made.procs[0].say({ type: 'system', subtype: 'background_tasks_changed', tasks: [{ task_id: 'task-a', run_id: 'run-a', task_type: 'local_agent' }] });
  made.procs[0].say({
    type: 'system', subtype: 'task_notification', task_id: 'task-a', run_id: 'run-a',
    status: 'completed', summary: 'background result',
  });
  made.procs[0].say({ type: 'system', subtype: 'background_tasks_changed', tasks: [] });
  assert.deepEqual(made.runtime.rotate(), { queued: true });
  assert.equal(made.calls.length, 0);
  made.procs[0].say({ type: 'system', subtype: 'init', session_id: 'old-session' });
  made.procs[0].say({ type: 'result', result: 'background follow-up', session_id: 'old-session' });
  await settle();
  assert.equal(made.calls.length, 1);
  assert.equal(made.runtime.status().rotationStatus, 'verified');
});

test('another session change records queued rotation on success and retries it on failure', async t => {
  const success = makeManaged(t);
  selectSession(success.runtime, 'old-session');
  const token = success.runtime.beginSessionChange();
  assert.ok(token);
  assert.deepEqual(success.runtime.rotate(), { queued: true });
  await settle();
  assert.equal(success.calls.length, 0);
  success.runtime.newSession(token);
  success.runtime.endSessionChange(token);
  await settle();
  const changed = success.runtime.status();
  assert.equal(success.calls.length, 0);
  assert.equal(changed.rotateQueued, false);
  assert.equal(changed.rotationStatus, 'verified');
  assert.equal(changed.lastRotate.from, 'old-session');
  assert.notEqual(changed.lastRotate.to, 'old-session');

  const failed = makeManaged(t);
  selectSession(failed.runtime, 'old-session');
  const failedToken = failed.runtime.beginSessionChange();
  assert.ok(failedToken);
  assert.deepEqual(failed.runtime.rotate(), { queued: true });
  await settle();
  assert.equal(failed.calls.length, 0, 'the request event has already checked the held token');
  failed.runtime.endSessionChange(failedToken);
  await settle();
  assert.equal(failed.calls.length, 1, 'session-change:end is the retry trigger');
  assert.equal(failed.runtime.status().rotationStatus, 'verified');
});

test('switch and import transitions cancel a queued request before its idle checkpoint', async t => {
  const transitions = [
    ['switch', made => {
      const target = made.runtime.listSessions().sessions.find(entry => entry.sessionId === 'target-session');
      return made.runtime.switchSession(target.localSessionId);
    }],
    ['import-existing', made => made.runtime.adoptImportedSession(
      'target-session', 'Target', 'claude',
    )],
  ];
  for (const [name, transition] of transitions) {
    await t.test(name, async st => {
      const made = makeManaged(st);
      selectSession(made.runtime, 'old-session');
      made.runtime.adoptSession('target-session', 'Target', 'claude');
      const current = made.runtime.send('CURRENT', { source: 'dm' });
      made.procs[0].say({ type: 'system', subtype: 'init', session_id: 'old-session' });
      assert.deepEqual(made.runtime.rotate(), { queued: true });
      finishClaude(made.procs[0], 'done', 'old-session');
      assert.notEqual(transition(made)?.ok, false);
      await current;
      await settle();
      assert.equal(made.calls.length, 0);
      assert.equal(made.runtime.status().rotateQueued, false);
      assert.equal(made.runtime.status().rotationStatus, null);
    });
  }
});

test('duplicate active requests do not start a second wash', async t => {
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  const made = makeManaged(t, { wash: async (manager, id, options, defaultWash) => {
    await gate;
    return defaultWash(manager, id, options);
  } });
  await makeIdle(made);
  assert.deepEqual(made.runtime.rotate(), { queued: false, rotating: true });
  await flush();
  assert.equal(made.calls.length, 1);
  assert.deepEqual(made.runtime.rotate(), { queued: false, rotating: true });
  assert.equal(made.calls.length, 1);
  release();
  await settle();
  assert.equal(made.runtime.status().rotationStatus, 'verified');
});

test('wash locks reject new requests and a queued refusal does not suppress automatic fallback', async t => {
  const locked = makeManaged(t);
  selectSession(locked.runtime, 'old-session');
  assert.equal(locked.runtime.markWashFailure(incident()), true);
  assert.deepEqual(locked.runtime.rotate(), { ok: false, reason: 'wash_locked' });
  assert.equal(locked.runtime.status().rotateQueued, false);

  const control = makeManaged(t);
  const controlEvents = [];
  control.manager.on('wash', event => controlEvents.push(event));
  selectSession(control.runtime, 'old-session');
  const controlWork = control.runtime.send('CURRENT', { source: 'dm' });
  control.procs[0].say({ type: 'system', subtype: 'init', session_id: 'old-session' });
  assert.equal(control.runtime.markWashFailure(incident()), true);
  finishClaude(control.procs[0], 'done', 'old-session');
  await controlWork;
  await settle();
  assert.equal(controlEvents.filter(event => event.phase === 'start').length, 1);
  finishClaude(control.procs[0], 'forgot', 'old-session');
  await settle();
  finishClaude(control.procs[0], 'still forgot', 'old-session');
  await settle();

  const queued = makeManaged(t);
  const washEvents = [];
  queued.manager.on('wash', event => washEvents.push(event));
  selectSession(queued.runtime, 'old-session');
  const work = queued.runtime.send('CURRENT', { source: 'dm' });
  queued.procs[0].say({ type: 'system', subtype: 'init', session_id: 'old-session' });
  assert.deepEqual(queued.runtime.rotate(), { queued: true });
  assert.equal(queued.runtime.markWashFailure(incident()), true);
  finishClaude(queued.procs[0], 'done', 'old-session');
  await work;
  await settle();
  assert.equal(washEvents.filter(event => event.phase === 'start').length, 1);
  assert.equal(queued.runtime.currentJob.opts.caller, 'wash');
  assert.equal(queued.runtime.status().rotationStatus, 'failed');
  assert.deepEqual(queued.runtime.status().lastRotate, {
    ...queued.runtime.status().lastRotate,
    from: 'old-session',
    to: 'old-session',
    reason: 'wash_locked',
  });
  finishClaude(queued.procs[0], 'forgot', 'old-session');
  await settle();
  finishClaude(queued.procs[0], 'still forgot', 'old-session');
  await settle();
});

test('a collected side refuses rotation without queueing', t => {
  const made = makeManaged(t, {
    config: { side: { parent: 'main', branch: 'Branch', parentThread: 'Thread', collected: true } },
  });
  assert.deepEqual(made.runtime.rotate(), { ok: false, reason: 'side_collected' });
  assert.equal(made.runtime.status().rotateQueued, false);
  assert.equal(made.calls.length, 0);
});

test('wash failure keeps the old session, records the reason, and does not retry', async t => {
  const made = makeManaged(t, { wash: async () => ({ status: 'skipped', reason: 'timeout' }) });
  const from = await makeIdle(made);
  assert.deepEqual(made.runtime.rotate(), { queued: false, rotating: true });
  await settle();
  assert.equal(made.calls.length, 1);
  const status = made.runtime.status();
  assert.equal(status.rotationStatus, 'failed');
  assert.deepEqual(status.lastRotate, {
    ...status.lastRotate, ok: false, from, to: from, reason: 'timeout',
  });
  made.runtime.keepAlive();
  await settle();
  assert.equal(made.calls.length, 1);
});

test('a first-turn failure records from when rotation starts, after the CLI session is known', async t => {
  const made = makeManaged(t, { wash: async () => ({ status: 'skipped', reason: 'timeout' }) });
  const work = made.runtime.send('CURRENT', { source: 'dm' });
  const requestedFrom = made.runtime.localSessionId;
  assert.deepEqual(made.runtime.rotate(), { queued: true });
  made.procs[0].say({ type: 'system', subtype: 'init', session_id: 'first-cli-session' });
  finishClaude(made.procs[0], 'done', 'first-cli-session');
  await work;
  await settle();

  const status = made.runtime.status();
  assert.notEqual(status.lastRotate.from, requestedFrom);
  assert.equal(status.lastRotate.from, 'first-cli-session');
  assert.equal(status.lastRotate.to, 'first-cli-session');
  assert.equal(status.lastRotate.reason, 'timeout');
});

test('empty rotation uses real wash without starting a process or opening turn', async t => {
  const made = makeManaged(t, { realWash: true });
  assert.deepEqual(made.runtime.rotate(), { queued: false, rotating: true });
  await many();
  const status = made.runtime.status();
  assert.equal(status.rotationStatus, 'verified');
  assert.equal(made.procs.length, 0);
  assert.equal(made.runtime.currentJob, null);
});

test('stopped content uses real wash and starts one process for the handoff', async t => {
  const made = makeManaged(t, { realWash: true });
  const from = await makeRealIdleWithContent(made);
  made.runtime.stop();
  await settle();
  const before = made.procs.length;

  assert.deepEqual(made.runtime.rotate(), { queued: false, rotating: true });
  await many(3);
  assert.equal(made.procs.length, before + 1);
  assert.equal(made.runtime.currentJob.opts.caller, 'wash');
  finishRealHandoff(made, from);
  for (let pass = 0; pass < 20 && made.runtime.status().rotationStatus !== 'verified'; pass++) await flush();
  assert.equal(made.runtime.status().rotationStatus, 'verified');
});

test('a starting process keeps real rotation queued until readiness', async t => {
  const made = makeManaged(t, { realWash: true, config: {
    runner: 'pi',
    pi: {
      provider: 'provider-a', model: 'model-a',
      sessionDir: path.join(os.tmpdir(), 'mousecrew-rotate-starting-pi'),
      extensions: [], args: [],
    },
  } });
  made.runtime.start();
  assert.equal(made.runtime.status().state, 'starting');
  assert.deepEqual(made.runtime.rotate(), { queued: true });
  assert.equal(made.runtime.status().rotateQueued, true);

  made.procs[0].say({
    type: 'response', command: 'get_state', success: true,
    data: { sessionId: 'empty-session', isStreaming: false },
  });
  await many();
  const status = made.runtime.status();
  assert.equal(status.rotationStatus, 'verified');
  assert.equal(status.rotateQueued, false);
  assert.equal(made.runtime.currentJob, null);
});

test('real rotation waits for active, pending, and settling background work', async t => {
  await t.test('active task', async st => {
    const made = makeManaged(st, { realWash: true });
    const from = await makeRealIdleWithContent(made);
    const phases = [];
    made.manager.on('wash', event => phases.push(event.phase));
    made.procs[0].say({ type: 'system', subtype: 'background_tasks_changed', tasks: [{ task_id: 'task-a', task_type: 'local_agent' }] });
    assert.deepEqual(made.runtime.rotate(), { queued: true });
    await settle();
    assert.deepEqual(phases, []);

    made.procs[0].say({ type: 'system', subtype: 'background_tasks_changed', tasks: [] });
    await many();
    assert.equal(made.runtime.currentJob.opts.caller, 'wash');
    assert.equal(phases[0], 'start');
    finishRealHandoff(made, from);
    await many();
  });

  for (const phase of ['pending', 'turn']) {
    await t.test(`Claude follow-up ${phase}`, async st => {
      const made = makeManaged(st, { realWash: true });
      const from = await makeRealIdleWithContent(made);
      const phases = [];
      made.manager.on('wash', event => phases.push(event.phase));
      made.procs[0].say({ type: 'system', subtype: 'background_tasks_changed', tasks: [{ task_id: 'task-a', run_id: 'run-a', task_type: 'local_agent' }] });
      made.procs[0].say({
        type: 'system', subtype: 'task_notification', session_id: from,
        task_id: 'task-a', run_id: 'run-a', status: 'completed', summary: 'done',
      });
      made.procs[0].say({ type: 'system', subtype: 'background_tasks_changed', tasks: [] });
      if (phase === 'turn') {
        made.procs[0].say({ type: 'system', subtype: 'init', session_id: from });
        await settle();
      }
      assert.deepEqual(made.runtime.rotate(), { queued: true });
      await settle();
      assert.deepEqual(phases, []);

      if (phase === 'pending') {
        made.procs[0].say({ type: 'system', subtype: 'init', session_id: from });
        await settle();
        assert.deepEqual(phases, []);
      }
      made.procs[0].say({
        type: 'result', result: 'follow-up done', session_id: from,
        origin: { kind: 'task-notification', producer: 'session-task', runId: 'run-a' },
      });
      await many();
      assert.equal(made.runtime.currentJob.opts.caller, 'wash');
      assert.equal(phases[0], 'start');
      finishRealHandoff(made, from);
      await many();
    });
  }
});

function collectedSide(made) {
  const rosterStore = {
    roster: [made.cfg],
    workspaces: [{ id: made.cfg.workspace, displayName: 'W', workDir: made.root }],
    commitRoster(roster, workspaces, apply) { this.roster = roster; apply(roster); },
  };
  const logs = [];
  const sides = createSideWindows({
    manager: made.manager, rosterStore, store: {}, collectTimeoutMs: 2000,
    homeBridge: { requestData: async () => null },
    logbook: { append: (entry) => logs.push(entry.text) },
  });
  return { rosterStore, sides, logs };
}

const SIDE_CONFIG = {
  workspace: 'ws',
  side: { parent: 'main', parentThread: 'Main', branch: 'Branch', collected: false, resume: 'session' },
};

// A rotation requested while the side writes its collect note is work still
// to do: it runs once the note is answered, the collect stays its hand, and the
// next idle collects.
test('a rotation queued during the collect note runs first; the collect waits and collects at the next idle', async t => {
  const made = makeManaged(t, { realWash: true, config: SIDE_CONFIG });
  const from = await makeRealIdleWithContent(made);
  const { sides, logs } = collectedSide(made);
  const before = made.procs.length;
  const collecting = sides.collect('tester');
  await settle();
  assert.deepEqual(made.runtime.rotate(), { queued: true });
  finishClaude(made.procs.at(-1), 'next step noted', from);
  await collecting;
  await many();

  assert.notEqual(made.manager.get('tester').side.collected, true, 'this collect stays its hand');
  assert.ok(logs.some(line => line.includes('这次不收')), 'one line says it stayed');
  assert.equal(made.runtime.currentJob?.opts.caller, 'wash', 'the queued rotation is writing its handoff');
  assert.equal(made.procs.length, before, 'the collect stopped nothing and started nothing');
  finishRealHandoff(made, from);
  for (let pass = 0; pass < 20 && made.runtime.status().rotationStatus !== 'verified'; pass++) await flush();
  const rotated = made.runtime.status();
  assert.equal(rotated.rotationStatus, 'verified', 'the rotation ran to the end');
  assert.notEqual(rotated.lastRotate.to, from);
  assert.equal(made.procs.length, before + 1, 'only the new session the rotation itself opened');
  assert.match(made.runtime.currentJob?.message || '', /新会话/, 'the new session gets its opening turn');
  finishClaude(made.procs.at(-1), 'settled in', rotated.lastRotate.to);
  for (let pass = 0; pass < 20 && made.runtime.currentJob; pass++) await flush();
  assert.equal(made.runtime.currentJob, null);
  assert.equal(made.runtime.state, 'idle', 'the collect never stopped the rotating window');
  assert.notEqual(made.manager.get('tester').side.collected, true);

  const again = sides.collect('tester');
  for (let pass = 0; pass < 20 && made.runtime.currentJob?.opts.caller !== 'side-window'; pass++) await flush();
  assert.equal(made.runtime.currentJob?.opts.caller, 'side-window', 'a fresh collect note went out');
  finishClaude(made.procs.at(-1), 'next step noted again', rotated.lastRotate.to);
  await again;
  assert.equal(made.manager.get('tester').side.collected, true, 'the next idle collects');
});

// session-rotate.js checkpoint: a rotation still queued when the side is
// recorded collected settles as side_collected — no new process, no handoff.
test('a rotation still queued when the side is recorded collected fails cleanly with side_collected', async t => {
  const made = makeManaged(t, { realWash: true, config: SIDE_CONFIG });
  const from = await makeRealIdleWithContent(made);
  const { rosterStore } = collectedSide(made);
  const before = made.procs.length;
  const work = made.runtime.send('other work', { source: 'dm' });
  await settle();
  assert.deepEqual(made.runtime.rotate(), { queued: true });
  // Recorded the way collect() commits the roster.
  const roster = rosterStore.roster.map(agent => (agent.id === 'tester'
    ? { ...agent, side: { ...agent.side, collected: true } } : agent));
  rosterStore.commitRoster(roster, rosterStore.workspaces, agents => {
    assert.equal(made.manager.rename('tester', agents.find(agent => agent.id === 'tester')), true);
  });
  assert.equal(made.runtime.cfg.side.collected, true);
  finishClaude(made.procs.at(-1), 'done', from);
  await work;
  await many();

  const status = made.runtime.status();
  assert.equal(status.rotationStatus, 'failed');
  assert.equal(status.lastRotate.reason, 'side_collected');
  assert.equal(status.lastRotate.from, from);
  assert.equal(status.lastRotate.to, from);
  assert.equal(made.procs.length, before);
  assert.equal(made.runtime.currentJob, null);
});

test('a rotate requested during a real automatic wash survives that wash failing', async t => {
  const made = makeManaged(t, { realWash: true, config: {
    autoWash: { enabled: true, by: 'tokens', limit: 200_000 },
  } });
  const from = await makeRealIdleWithContent(made);
  made.manager._handoffPrewrites.get('tester')?.destroy();
  made.manager._handoffPrewrites.delete('tester');
  const oldLocalSessionId = made.runtime.localSessionId;
  const phases = [];
  made.manager.on('wash', event => phases.push(event.phase));
  made.runtime._handleSignal({ type: 'context', tokens: 250_000, final: true });
  await many();
  assert.equal(made.runtime.currentJob.opts.caller, 'wash');
  assert.deepEqual(made.runtime.rotate(), { queued: true });

  finishClaude(made.procs.at(-1), 'forgot', from);
  await many();
  finishClaude(made.procs.at(-1), 'still forgot', from);
  for (let pass = 0; pass < 20 && phases.filter(phase => phase === 'start').length < 2; pass++) await flush();

  assert.equal(made.runtime.sessionId, from);
  assert.equal(made.runtime.localSessionId, oldLocalSessionId);
  assert.deepEqual(phases.slice(0, 4), ['start', 'rewrite', 'skipped', 'start']);
  assert.equal(made.runtime.status().rotationStatus, 'pending_confirmation');
  finishRealHandoff(made, from);
  for (let pass = 0; pass < 20 && made.runtime.status().rotationStatus !== 'verified'; pass++) await flush();
  assert.equal(made.runtime.status().rotationStatus, 'verified');
});

test('a real rotate timeout keeps the old session and records the reason', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: Date.now() });
  t.after(() => t.mock.timers.reset());
  const made = makeManaged(t, { realWash: true, config: {
    turnIdleMs: 20 * 60 * 1000, turnHardMs: 20 * 60 * 1000,
  } });
  const from = await makeRealIdleWithContent(made);
  const localSessionId = made.runtime.localSessionId;
  made.runtime.rotate();
  await many();
  assert.equal(made.runtime.currentJob.opts.caller, 'wash');

  t.mock.timers.tick(10 * 60 * 1000);
  await many();
  const status = made.runtime.status();
  assert.equal(status.rotationStatus, 'failed');
  assert.equal(status.lastRotate.reason, 'timeout');
  assert.equal(status.lastRotate.from, from);
  assert.equal(status.lastRotate.to, from);
  assert.equal(made.runtime.localSessionId, localSessionId);
});

test('a real rotate forge failure keeps the old session and records the reason', async t => {
  const made = makeManaged(t, { realWash: true });
  const from = await makeRealIdleWithContent(made);
  const localSessionId = made.runtime.localSessionId;
  const recordFile = path.join(made.root, 'preserved-record.jsonl');
  fs.copyFileSync(made.runtime.currentSessionFile(), recordFile);
  made.runtime.currentSessionFile = () => recordFile;
  fs.rmSync(made.cfg.claudeHome, { recursive: true, force: true });
  fs.writeFileSync(made.cfg.claudeHome, 'not a directory');

  made.runtime.rotate();
  await many();
  finishRealHandoff(made, from);
  await many();
  const status = made.runtime.status();
  assert.equal(status.rotationStatus, 'failed');
  assert.equal(status.lastRotate.reason, 'forge_failed');
  assert.equal(status.lastRotate.from, from);
  assert.equal(status.lastRotate.to, from);
  assert.equal(made.runtime.localSessionId, localSessionId);
});

test('a real rotate waits out a notification folded into the handoff turn, then switches', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: Date.now() });
  t.after(() => t.mock.timers.reset());
  const made = makeManaged(t, { realWash: true });
  const from = await makeRealIdleWithContent(made);
  const localSessionId = made.runtime.localSessionId;
  const phases = [];
  made.manager.on('wash', event => phases.push(event.phase));
  made.runtime.rotate();
  await many();
  assert.equal(made.runtime.currentJob.opts.caller, 'wash');
  made.procs.at(-1).say({ type: 'system', subtype: 'background_tasks_changed', tasks: [{ task_id: 'task-folded', task_type: 'local_agent' }] });
  made.procs.at(-1).say({
    type: 'system', subtype: 'task_notification', session_id: from,
    task_id: 'task-folded', status: 'completed', summary: 'folded into the handoff turn',
  });
  made.procs.at(-1).say({ type: 'system', subtype: 'background_tasks_changed', tasks: [] });
  finishRealHandoff(made, from);
  await many();
  assert.equal(made.runtime.localSessionId, localSessionId, 'still waiting while the follow-up is pending');
  assert.equal(phases.includes('done') || phases.includes('skipped'), false);

  t.mock.timers.tick(30_000);
  await many();
  assert.notEqual(made.runtime.localSessionId, localSessionId);
  assert.equal(phases.includes('done'), true);
  assert.notEqual(made.runtime.status().rotationStatus, 'failed');
});

test('a notification folded into the handoff turn does not hold the switch', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: Date.now() });
  t.after(() => t.mock.timers.reset());
  const made = makeManaged(t, { realWash: true });
  const from = await makeRealIdleWithContent(made);
  const localSessionId = made.runtime.localSessionId;
  const phases = [];
  made.manager.on('wash', event => phases.push(event.phase));
  made.runtime.rotate();
  await many();
  assert.equal(made.runtime.currentJob.opts.caller, 'wash');
  made.procs.at(-1).say({ type: 'system', subtype: 'background_tasks_changed', tasks: [{ task_id: 'task-folded', task_type: 'local_agent' }] });
  made.procs.at(-1).say({
    type: 'system', subtype: 'task_notification', session_id: from,
    task_id: 'task-folded', run_id: 'run-folded', status: 'completed', summary: 'folded into the handoff turn',
  });
  made.procs.at(-1).say({ type: 'system', subtype: 'background_tasks_changed', tasks: [] });
  made.procs.at(-1).say({ type: 'user', isReplay: true, origin: { kind: 'task-notification', runId: 'run-folded' }, message: { content: 'folded' } });
  finishRealHandoff(made, from);
  await many();
  assert.notEqual(made.runtime.localSessionId, localSessionId);
  assert.equal(phases.includes('done'), true);
  assert.notEqual(made.runtime.status().rotationStatus, 'failed');
});

test('a message queued during a failed real rotate returns to the old session', async t => {
  const made = makeManaged(t, { realWash: true });
  const from = await makeRealIdleWithContent(made);
  const localSessionId = made.runtime.localSessionId;
  made.runtime.rotate();
  await many();
  const answer = made.runtime.send('DM DURING WASH', { source: 'dm' });

  finishClaude(made.procs.at(-1), 'forgot', from);
  await many();
  finishClaude(made.procs.at(-1), 'still forgot', from);
  await many();
  assert.equal(made.runtime.status().rotationStatus, 'failed');
  assert.equal(made.runtime.status().lastRotate.reason, 'no_file');
  assert.equal(made.runtime.localSessionId, localSessionId);
  assert.equal(prompts(made.procs.at(-1)).at(-1), 'DM DURING WASH');

  finishClaude(made.procs.at(-1), 'dm answer', from);
  const result = await answer;
  assert.equal(result.text, 'dm answer');
  assert.equal(result.localSessionId, localSessionId);
});

test('removing a queued window prevents real wash from starting later', async t => {
  const made = makeManaged(t, { realWash: true });
  await makeRealIdleWithContent(made);
  const phases = [];
  made.manager.on('wash', event => phases.push(event.phase));
  made.procs[0].emit('close', 1);
  await settle();
  assert.equal(made.runtime.status().state, 'error');
  assert.deepEqual(made.runtime.rotate(), { queued: true });
  const before = made.procs.length;

  assert.equal(made.manager.remove('tester'), true);
  await new Promise(resolve => setTimeout(resolve, 2300));
  assert.equal(made.manager.get('tester'), null);
  assert.equal(made.procs.length, before);
  assert.deepEqual(phases, []);
});

test('an error-state request stays queued and runs after the process restarts', async t => {
  const made = makeManaged(t);
  await makeIdle(made);
  made.procs[0].emit('close', 1);
  await settle();
  assert.equal(made.runtime.status().state, 'error');
  assert.deepEqual(made.runtime.rotate(), { queued: true });
  assert.equal(made.runtime.status().rotateQueued, true);
  assert.equal(made.calls.length, 0);

  await new Promise(resolve => setTimeout(resolve, 2100));
  made.procs.at(-1).say({ type: 'system', subtype: 'init', session_id: 'old-session' });
  await settle();
  assert.equal(made.calls.length, 1);
  assert.equal(made.runtime.status().rotationStatus, 'verified');
});

test('a busy wash token leaves rotation queued without spinning and retries on a later idle event', async t => {
  let attempts = 0;
  const made = makeManaged(t, { wash: async (manager, id, options, defaultWash) => {
    attempts += 1;
    if (attempts === 1) return { status: 'busy' };
    return defaultWash(manager, id, options);
  } });
  await makeIdle(made);
  made.runtime.rotate();
  await settle();
  assert.equal(made.calls.length, 1);
  assert.equal(made.runtime.status().rotateQueued, true);
  await settle();
  assert.equal(made.calls.length, 1);
  made.runtime.keepAlive();
  await settle();
  assert.equal(made.calls.length, 2);
  assert.equal(made.runtime.status().rotationStatus, 'verified');
});

test('queued rotation is memory-only and disappears with the runtime', t => {
  const made = makeManaged(t);
  selectSession(made.runtime, 'old-session');
  const token = made.runtime.beginSessionChange();
  made.runtime.rotate();
  assert.equal(made.runtime.status().rotateQueued, true);
  made.manager.destroyAll();
  const replacement = new AgentManager([made.cfg], { dataDir: made.root });
  t.after(() => replacement.destroyAll());
  const status = replacement.status().tester;
  assert.equal(status.rotateQueued, false);
  assert.equal(status.rotationStatus, null);
  assert.equal(status.lastRotate, null);
  made.runtime.endSessionChange(token);
});
// ─── forced rotation (rotate --force): the emergency exit that skips the wash ───
// Public surface only: runtime.rotate({ force: true }) is what the route calls,
// status()/listSessions()/send() are what a person checks afterwards.

test('forced rotation opens an empty session at once and marks lastRotate forced', async t => {
  const made = makeManaged(t);
  const from = await makeIdle(made);
  const localFrom = made.runtime.localSessionId;
  writeClaudeRecord(made.cfg, from);
  const sessionFile = made.runtime.currentSessionFile();
  assert.equal(fs.existsSync(sessionFile), true, 'the old session has a file on disk');
  assert.deepEqual(made.runtime.rotate({ force: true }), { queued: false, rotating: true });

  const status = made.runtime.status();
  assert.equal(status.rotationStatus, 'verified');
  assert.equal(status.lastRotate.forced, true);
  assert.equal(status.lastRotate.from, from);
  assert.notEqual(status.lastRotate.to, from);
  assert.equal(status.lastRotate.reason, undefined);
  assert.equal(status.lastRotate.ok, true);
  assert.equal(status.rotateQueued, false);
  assert.equal(made.calls.length, 0, 'forced rotation never reaches the wash');
  assert.equal(made.openings.length, 0, 'forced rotation delivers no opening reminder');
  assert.equal(made.runtime.localSessionId !== localFrom, true);
  assert.equal(made.runtime.currentSessionHasContent(), false);
  assert.equal(fs.existsSync(sessionFile), true, 'the old session file stays on disk');
  assert.ok(made.runtime.listSessions().sessions.some(entry => entry.sessionId === from));
});

test('forced rotation covers empty, stopped, and error windows', async t => {
  const empty = makeManaged(t);
  assert.deepEqual(empty.runtime.rotate({ force: true }), { queued: false, rotating: true });
  assert.equal(empty.runtime.status().lastRotate.forced, true);

  const stopped = makeManaged(t);
  selectSession(stopped.runtime, 'stopped-session');
  assert.equal(stopped.runtime.status().state, 'stopped');
  assert.deepEqual(stopped.runtime.rotate({ force: true }), { queued: false, rotating: true });
  assert.equal(stopped.runtime.status().lastRotate.from, 'stopped-session');

  const error = makeManaged(t);
  await makeIdle(error);
  error.procs[0].emit('close', 1);
  await settle();
  assert.equal(error.runtime.status().state, 'error');
  assert.deepEqual(error.runtime.rotate({ force: true }), { queued: false, rotating: true });
  assert.equal(error.runtime.status().lastRotate.forced, true);
});

test('forced rotation revives an error window whose wedged process is still alive', async t => {
  const made = makeManaged(t);
  await makeIdle(made);
  const wedged = made.procs[0];
  wedged.stdin.writable = false; // the wedged upstream: writing to it fails
  const dead = made.runtime.send('WEDGED TURN', { source: 'dm' });
  await assert.rejects(dead);
  await settle();
  assert.equal(made.runtime.status().state, 'error');
  assert.ok(made.runtime.proc, 'the wedged process is still attached');

  const oldLocal = made.runtime.localSessionId;
  const queued = made.runtime.send('WORK AFTER WEDGED', { source: 'dm' });
  assert.equal(made.runtime.status().queueLength, 1);
  assert.deepEqual(made.runtime.rotate({ force: true }), { queued: false, rotating: true });
  assert.equal(made.runtime.status().lastRotate.forced, true);

  const replacement = made.procs.at(-1);
  assert.notEqual(replacement, wedged, 'the wedged process was retired');
  assert.equal(wedged.killed, true);
  replacement.say({ type: 'system', subtype: 'init', session_id: 'revived-session' });
  await settle();
  assert.deepEqual(prompts(replacement), ['WORK AFTER WEDGED']);
  finishClaude(replacement, 'answered', 'revived-session');
  const result = await queued;
  assert.equal(result.text, 'answered');
  assert.notEqual(result.localSessionId, oldLocal, 'the message belongs to the new session');
  assert.equal(made.runtime.status().state, 'idle', 'the window is usable again');
  assert.equal(made.openings.length, 0);
});

test('forced rotation ignores the wash lock and the lock dies with the old session', async t => {
  const made = makeManaged(t);
  await makeIdle(made);
  assert.equal(made.runtime.markWashFailure(incident()), true);
  assert.equal(made.runtime.status().washLocked, true);
  assert.deepEqual(made.runtime.rotate(), { ok: false, reason: 'wash_locked' },
    'a normal rotate is still refused while locked');
  assert.deepEqual(made.runtime.rotate({ force: true }), { queued: false, rotating: true });
  const status = made.runtime.status();
  assert.equal(status.lastRotate.forced, true);
  assert.equal(status.washLocked, false, 'the lock lived on the old session');
  assert.equal(made.runtime.washFailure(), null);
});

test('forced rotation delivers held and queued messages once, into the new session', async t => {
  const made = makeManaged(t);
  await makeIdle(made);
  const oldLocal = made.runtime.localSessionId;
  assert.equal(made.runtime.markWashFailure(incident()), true);
  const held = made.runtime.send('HELD MESSAGE', { source: 'dm' });
  assert.equal(made.runtime.status().queueLength, 1);
  assert.deepEqual(prompts(made.procs.at(-1)), [], 'the wash lock holds the queue');

  assert.deepEqual(made.runtime.rotate({ force: true }), { queued: false, rotating: true });
  await new Promise(resolve => setTimeout(resolve, 2100));
  const replacement = made.procs.at(-1);
  replacement.say({ type: 'system', subtype: 'init', session_id: 'forced-session' });
  await settle();
  assert.deepEqual(prompts(replacement), ['HELD MESSAGE']);
  finishClaude(replacement, 'answered', 'forced-session');
  const result = await held;
  assert.equal(result.text, 'answered');
  assert.equal(result.localSessionId === oldLocal, false, 'the message belongs to the new session');
  assert.deepEqual(prompts(replacement).filter(text => text === 'HELD MESSAGE').length, 1);
});

test('forced rotation refuses while a turn runs, an approval waits, or a wash holds the token', async t => {
  const busy = makeManaged(t);
  const work = busy.runtime.send('TURN RUNNING', { source: 'dm' });
  assert.deepEqual(busy.runtime.rotate({ force: true }), { ok: false, reason: 'agent_busy' });
  assert.equal(busy.runtime.status().lastRotate, null);
  busy.procs[0].say({ type: 'system', subtype: 'init', session_id: 'old-session' });
  finishClaude(busy.procs[0], 'done', 'old-session');
  await work;

  const approval = makeManaged(t);
  const pending = approval.runtime.send('NEEDS APPROVAL', { source: 'dm' });
  approval.procs[0].say({ type: 'system', subtype: 'init', session_id: 'old-session' });
  approval.procs[0].say({
    type: 'control_request', request_id: 'approval-1',
    request: { subtype: 'can_use_tool', tool_name: 'Bash', display_name: 'Run command', input: { command: 'true' } },
  });
  assert.equal(approval.runtime.status().state, 'waiting_approval');
  assert.deepEqual(approval.runtime.rotate({ force: true }), { ok: false, reason: 'agent_busy' });
  approval.runtime.answerApproval('approval-1', 'allow');
  finishClaude(approval.procs[0], 'approved', 'old-session');
  await pending;

  const starting = makeManaged(t, { config: {
    runner: 'pi',
    pi: {
      provider: 'provider-a', model: 'model-a',
      sessionDir: path.join(os.tmpdir(), `mousecrew-force-starting-${Math.random().toString(36).slice(2)}`),
      extensions: [], args: [],
    },
  } });
  starting.runtime.start();
  assert.equal(starting.runtime.status().state, 'starting');
  assert.deepEqual(starting.runtime.rotate({ force: true }), { ok: false, reason: 'agent_busy' });

  const background = makeManaged(t);
  await makeIdle(background);
  background.procs[0].say({ type: 'system', subtype: 'background_tasks_changed', tasks: [{ task_id: 'task-b', run_id: 'run-b', task_type: 'local_agent' }] });
  background.procs[0].say({
    type: 'system', subtype: 'task_notification', task_id: 'task-b', run_id: 'run-b',
    status: 'completed', summary: 'background result',
  });
  background.procs[0].say({ type: 'system', subtype: 'background_tasks_changed', tasks: [] });
  await settle();
  assert.deepEqual(background.runtime.rotate({ force: true }), { ok: false, reason: 'agent_busy' },
    'a pending background follow-up holds the session');
  background.procs[0].say({ type: 'system', subtype: 'init', session_id: 'old-session' });
  finishClaude(background.procs[0], 'bg done', 'old-session');
  await settle();

  const held = makeManaged(t);
  selectSession(held.runtime, 'old-session');
  const token = held.runtime.beginSessionChange();
  assert.ok(token);
  assert.deepEqual(held.runtime.rotate({ force: true }), { ok: false, reason: 'agent_busy' });
  held.runtime.newSession(token);
  held.runtime.endSessionChange(token);
  await settle();
  assert.deepEqual(held.runtime.rotate({ force: true }), { queued: false, rotating: true },
    'once the token is released the emergency exit works again');
});

test('forced rotation refuses while another rotation wash is performing', async t => {
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  const made = makeManaged(t, { wash: async (manager, id, options, defaultWash) => {
    await gate;
    return defaultWash(manager, id, options);
  } });
  await makeIdle(made);
  assert.deepEqual(made.runtime.rotate(), { queued: false, rotating: true });
  await flush();
  assert.equal(made.calls.length, 1, 'a wash is performing');
  assert.deepEqual(made.runtime.rotate({ force: true }), { ok: false, reason: 'agent_busy' });
  release();
  await settle();
  assert.equal(made.runtime.status().lastRotate.forced, undefined,
    'the wash rotation settles without a forced marker');
});

test('forced rotation supersedes a queued rotation and settles as forced', async t => {
  let firstWash = true;
  const made = makeManaged(t, { wash: async (manager, id, options, defaultWash) => {
    if (firstWash) { firstWash = false; return { status: 'busy' }; }
    return defaultWash(manager, id, options);
  } });
  const from = await makeIdle(made);
  assert.deepEqual(made.runtime.rotate(), { queued: false, rotating: true });
  await settle();
  assert.equal(made.calls.length, 1);
  assert.equal(made.runtime.status().rotateQueued, true,
    'a busy wash token left the rotation parked in the queue');

  assert.deepEqual(made.runtime.rotate({ force: true }), { queued: false, rotating: true });
  await settle();
  const status = made.runtime.status();
  assert.equal(status.rotateQueued, false);
  assert.equal(status.rotationStatus, 'verified');
  assert.equal(status.lastRotate.forced, true);
  assert.equal(status.lastRotate.from, from);
  assert.equal(made.calls.length, 1, 'the parked wash rotation never ran');
});

test('a collected side refuses forced rotation without changing anything', t => {
  const made = makeManaged(t, {
    config: { side: { parent: 'main', branch: 'Branch', parentThread: 'Thread', collected: true } },
  });
  assert.deepEqual(made.runtime.rotate({ force: true }), { ok: false, reason: 'side_collected' });
  assert.equal(made.runtime.status().lastRotate, null);
});

test('a failed rotation never locks the wash (precheck finding G)', async t => {
  const made = makeManaged(t, { wash: async () => ({ status: 'skipped', reason: 'timeout' }) });
  const from = await makeIdle(made);
  assert.deepEqual(made.runtime.rotate(), { queued: false, rotating: true });
  await settle();
  const status = made.runtime.status();
  assert.equal(status.rotationStatus, 'failed');
  assert.equal(status.lastRotate.reason, 'timeout');
  assert.equal(status.lastRotate.to, from);
  assert.equal(status.washLocked, false, 'a failed rotate must not leave a wash lock');
  assert.equal(made.runtime.washFailure(), null);
});

test('a starting window keeps rotation queued; the wash does not start before readiness (precheck finding H)', async t => {
  const made = makeManaged(t, { realWash: true, config: {
    runner: 'pi',
    pi: {
      provider: 'provider-a', model: 'model-a',
      sessionDir: path.join(os.tmpdir(), `mousecrew-rotate-starting-pi-${process.pid}-${Math.random().toString(36).slice(2)}`),
      extensions: [], args: [],
    },
  } });
  made.runtime.adoptSession('pi-content-session', 'Old', 'pi');
  const adopted = made.runtime.listSessions().sessions.find(e => e.sessionId === 'pi-content-session');
  assert.equal(made.runtime.switchSession(adopted.localSessionId).ok, true);
  assert.equal(made.runtime.currentSessionHasContent(), true);
  const phases = [];
  made.manager.on('wash', event => phases.push(event.phase));

  made.runtime.start();
  assert.equal(made.runtime.status().state, 'starting');
  assert.deepEqual(made.runtime.rotate(), { queued: true });
  // Let every checkpoint beat pass before asserting: the wash must not have begun.
  await many(12);
  assert.equal(made.runtime.status().rotateQueued, true);
  assert.equal(made.runtime.currentJob, null, 'no wash turn may start while starting');
  assert.deepEqual(phases, []);
  assert.equal(made.runtime.localSessionId, adopted.localSessionId, 'the old session stays current');
});
