const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { createFakeProcess: fakeProcess } = require('./fixtures/pi-fixture');
const { AgentRuntime } = require('../src/lib/agent-runtime');
const { normalizeAgent } = require('../src/config');

function makeRuntime(over = {}, deps = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mousecrew-status-'));
  const procs = [];
  const cfg = normalizeAgent({
    id: 'tester', transport: 'local', runner: 'pi', workDir: dir,
    idleTimeoutMs: 60_000, turnIdleMs: 60_000, turnHardMs: 120_000,
    pi: { provider: 'provider-a', model: 'model-a', sessionDir: '/tmp/pi-sessions', extensions: [], args: [] },
    ...over,
  });
  const rt = new AgentRuntime(cfg, {
    dataDir: dir,
    spawn: (command, args, options) => {
      const p = fakeProcess();
      procs.push(p);
      return p;
    },
    ...deps,
  });
  return { rt, procs, dir };
}

async function tick() {
  await new Promise(resolve => setImmediate(resolve));
}

// Brings a fresh pi runtime into a running turn. The job promise comes back in a
// wrapper: returning it bare from an async function would adopt it, and awaiting the
// helper would wait for the whole turn instead of the handshake.
async function beginTurn(rt, procs, message = 'hello', opts = {}) {
  const work = rt.send(message, opts);
  await tick();
  procs[0].say({
    type: 'response', command: 'get_state', success: true,
    data: { sessionId: 'pi-status', isStreaming: false },
  });
  await tick();
  return { work };
}

async function finishTurn(rt, procs, text = 'done') {
  procs[0].say({
    type: 'message_end',
    message: { role: 'assistant', stopReason: 'stop', content: [{ type: 'text', text }], usage: {} },
  });
  procs[0].say({ type: 'agent_settled' });
  await tick();
}

test('status narrates one turn: waiting, thinking, tool by name, waiting again, then nothing', async () => {
  const { rt, procs } = makeRuntime();
  assert.equal(rt.status().activity, null);
  assert.equal(rt.status().turn, null);

  const work = rt.send('hello', { source: 'dm' });
  await tick();
  // Queued at the head while the process is still waking: the step is visible already.
  assert.equal(rt.status().activity.phase, 'waking_up');

  procs[0].say({
    type: 'response', command: 'get_state', success: true,
    data: { sessionId: 'pi-status', isStreaming: false },
  });
  await tick();
  assert.equal(rt.status().activity.phase, 'waiting_model');
  const turn = rt.status().turn;
  assert.ok(Number.isFinite(Date.parse(turn.startedAt)));
  assert.ok(Number.isFinite(Date.parse(turn.lastActivityAt)));

  procs[0].say({ type: 'message_update', assistantMessageEvent: { type: 'thinking_start', contentIndex: 0 } });
  await tick();
  assert.equal(rt.status().activity.phase, 'thinking');

  procs[0].say({ type: 'tool_execution_start', toolCallId: 'tool-1', toolName: 'read', args: {} });
  await tick();
  assert.equal(rt.status().activity.phase, 'tool');
  assert.equal(rt.status().activity.tool, 'read');

  procs[0].say({ type: 'tool_execution_end', toolCallId: 'tool-1', toolName: 'read', result: { content: [] } });
  await tick();
  assert.equal(rt.status().activity.phase, 'waiting_model');

  await finishTurn(rt, procs);
  await work;
  assert.equal(rt.status().activity, null);
  assert.equal(rt.status().turn, null);
  rt.destroy();
});

test('retry counts ride up from the pi runner and clear on recovery and on turn end', async () => {
  const { rt, procs } = makeRuntime();
  const { work } = await beginTurn(rt, procs);
  procs[0].say({ type: 'auto_retry_start', attempt: 1, maxAttempts: 3, delayMs: 1000, errorMessage: 'busy' });
  await tick();
  assert.deepEqual(rt.status().activity, {
    phase: 'retrying', since: rt.status().activity.since, attempt: 1, maxAttempts: 3,
  });
  procs[0].say({ type: 'auto_retry_start', attempt: 2, maxAttempts: 3, delayMs: 1000, errorMessage: 'busy' });
  await tick();
  assert.equal(rt.status().activity.attempt, 2);

  procs[0].say({ type: 'auto_retry_end', success: true, attempt: 2 });
  await tick();
  assert.equal(rt.status().activity.phase, 'waiting_model');
  assert.equal(rt.status().activity.attempt, undefined);

  await finishTurn(rt, procs);
  await work;
  assert.equal(rt.status().activity, null);
  rt.destroy();
});

test('retry counts ride up from the claude runner too', async () => {
  const { rt, procs } = makeRuntime({ runner: 'claude', pi: undefined });
  const work = rt.send('hello', { source: 'dm' });
  await tick();
  procs[0].say({ type: 'system', subtype: 'init', session_id: 'claude-status' });
  await tick();
  procs[0].say({
    type: 'system', subtype: 'api_retry', attempt: 2, max_retries: 5,
    retry_delay_ms: 1200, error_status: 529, error: 'overloaded',
  });
  await tick();
  const activity = rt.status().activity;
  assert.equal(activity.phase, 'retrying');
  assert.equal(activity.attempt, 2);
  assert.equal(activity.maxAttempts, 5);
  procs[0].say({ type: 'result', result: 'ok' });
  await work;
  assert.equal(rt.status().activity, null);
  rt.destroy();
});

test('lastActivityAt moves with runner signals and stands still without them', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1_000 });
  const { rt, procs } = makeRuntime();
  const { work } = await beginTurn(rt, procs);
  const started = rt.status().turn;
  assert.equal(Date.parse(started.startedAt), 1_000);
  assert.equal(Date.parse(started.lastActivityAt), 1_000);

  t.mock.timers.tick(5_000);
  assert.equal(Date.parse(rt.status().turn.lastActivityAt), 1_000, 'no signal, no movement');

  procs[0].say({ type: 'message_update', assistantMessageEvent: { type: 'thinking_start', contentIndex: 0 } });
  await tick();
  assert.equal(Date.parse(rt.status().turn.lastActivityAt), 6_000);

  t.mock.timers.tick(7_000);
  procs[0].say({ type: 'message_update', assistantMessageEvent: { type: 'thinking_end', contentIndex: 0 } });
  await tick();
  assert.equal(Date.parse(rt.status().turn.lastActivityAt), 13_000);

  await finishTurn(rt, procs);
  await work;
  rt.destroy();
});

test('waiting for approval is a step, and the stillness clock stops at the request', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 10_000 });
  const { rt, procs } = makeRuntime({ runner: 'claude', pi: undefined });
  const work = rt.send('hello', { source: 'dm' });
  await tick();
  procs[0].say({ type: 'system', subtype: 'init', session_id: 'claude-approval' });
  await tick();

  t.mock.timers.tick(2_000);
  procs[0].say({
    type: 'control_request', request_id: 'req-1',
    request: { subtype: 'can_use_tool', tool_name: 'Bash', display_name: 'Run', input: {} },
  });
  await tick();
  assert.equal(rt.status().state, 'waiting_approval');
  assert.equal(rt.status().activity.phase, 'waiting_approval');
  assert.equal(Date.parse(rt.status().turn.lastActivityAt), 12_000);

  t.mock.timers.tick(30_000);
  assert.equal(Date.parse(rt.status().turn.lastActivityAt), 12_000, 'waiting on a human is not runner activity');

  rt.answerApproval('req-1', 'allow');
  await tick();
  assert.equal(rt.status().state, 'busy');
  assert.equal(rt.status().activity.phase, 'waiting_model');
  assert.equal(Date.parse(rt.status().turn.lastActivityAt), 12_000, 'a human answer is not runner activity either');

  procs[0].say({ type: 'result', result: 'ok' });
  await work;
  rt.destroy();
});

test('a hidden turn (group source) carries the same step and timing detail', async () => {
  const { rt, procs } = makeRuntime();
  const { work } = await beginTurn(rt, procs, 'group work', { source: 'group' });
  procs[0].say({ type: 'message_update', assistantMessageEvent: { type: 'thinking_start', contentIndex: 0 } });
  await tick();
  assert.equal(rt.status().activity.phase, 'thinking');
  assert.ok(rt.status().turn);
  await finishTurn(rt, procs);
  await work;
  assert.equal(rt.status().activity, null);
  rt.destroy();
});

test('why the process is away: never started, one-shot by design, idle shutdown, config change, error', async (t) => {
  // never started
  const fresh = makeRuntime();
  assert.deepEqual(fresh.rt.status().process, { reason: 'never-started', at: null });
  assert.equal(fresh.rt.status().processAlive, false);
  fresh.rt.destroy();

  // one-shot runner: no resident process by design, and it must not read as "gone"
  const oneShot = makeRuntime({ runner: 'exec', pi: undefined, exec: { command: 'fake-cli', args: [] } });
  assert.deepEqual(oneShot.rt.status().process, { reason: 'one-shot', at: null });
  oneShot.rt.destroy();

  // idle shutdown: the idle timer stands the process down and says when
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 100_000 });
  const idle = makeRuntime({ idleTimeoutMs: 60_000 });
  const { work } = await beginTurn(idle.rt, idle.procs);
  await finishTurn(idle.rt, idle.procs);
  await work;
  assert.equal(idle.rt.status().process, null, 'process alive after the turn');
  t.mock.timers.tick(60_000);
  await tick();
  const gone = idle.rt.status().process;
  assert.equal(gone.reason, 'idle-shutdown');
  assert.equal(Date.parse(gone.at), 160_000);
  assert.equal(idle.rt.status().processAlive, false);
  idle.rt.destroy();
  t.mock.timers.reset();

  // config change: the gap between stop() and start() is one synchronous beat, so the
  // spawn hook of the replacement process is the one place the reason is observable.
  const flipping = makeRuntime();
  const { work: flipWork } = await beginTurn(flipping.rt, flipping.procs);
  await finishTurn(flipping.rt, flipping.procs);
  await flipWork;
  let midRestart = null;
  const originalSpawn = flipping.rt._spawn;
  flipping.rt._spawn = (...args) => {
    midRestart = flipping.rt.status().process;
    return originalSpawn(...args);
  };
  flipping.rt.updateConfig({ ...flipping.rt.cfg, model: 'model-b' });
  assert.equal(midRestart?.reason, 'config-change');
  assert.ok(Number.isFinite(Date.parse(midRestart?.at)));
  assert.equal(flipping.rt.status().process, null, 'persistent runner comes right back');
  flipping.rt.destroy();

  // error: exit code 1, waiting on restart attempt 1 at a known moment
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 500_000 });
  const crashed = makeRuntime();
  const { work: crashWork } = await beginTurn(crashed.rt, crashed.procs);
  await finishTurn(crashed.rt, crashed.procs);
  await crashWork;
  crashed.procs[0].emit('close', 1);
  await tick();
  const down = crashed.rt.status().process;
  assert.equal(down.reason, 'error');
  assert.equal(Date.parse(down.at), 500_000);
  assert.equal(down.restartAttempt, 1);
  assert.equal(Date.parse(down.nextRestartAt), 502_000);
  t.mock.timers.tick(2_000);
  await tick();
  assert.equal(crashed.rt.status().process, null, 'restart brings the process back');
  assert.equal(crashed.rt.status().processAlive, true);
  crashed.rt.destroy();
});

test('the third pre-ready failure has no next restart in public status', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 700_000 });
  t.after(() => t.mock.timers.reset());
  const { rt, procs } = makeRuntime(
    { runner: 'claude', pi: undefined }, { startFailureLimit: 3 },
  );
  rt.start();
  procs[0].emit('close', 1);
  t.mock.timers.tick(2_000);
  procs[1].emit('close', 1);
  t.mock.timers.tick(4_000);
  procs[2].emit('close', 1);

  assert.deepEqual(rt.status().process, {
    reason: 'error', at: new Date(706_000).toISOString(), restartAttempt: 3,
  });
  assert.equal(rt.status().state, 'error');
  rt.destroy();
});

test('status never carries tool input or error text, only names and numbers', async () => {
  const { rt, procs } = makeRuntime();
  const { work } = await beginTurn(rt, procs);
  const toolWord = 'zqxkv-never-elsewhere';
  const errorWord = 'wqrtnb-never-elsewhere';
  procs[0].say({
    type: 'tool_execution_start', toolCallId: 'tool-9', toolName: 'bash',
    args: { command: `touch ${toolWord}` },
  });
  await tick();
  // checked while the tool step is the current one, not after it is replaced
  assert.equal(rt.status().activity.phase, 'tool');
  assert.ok(!JSON.stringify(rt.status()).includes(toolWord), 'tool input stays out of status');

  procs[0].say({ type: 'auto_retry_start', attempt: 1, maxAttempts: 2, delayMs: 500, errorMessage: `boom ${errorWord}` });
  await tick();

  const table = JSON.stringify(rt.status());
  assert.ok(!table.includes(toolWord), 'tool input stays out of status');
  assert.ok(!table.includes(errorWord), 'error text stays out of status');
  // positive control: the status still describes both events
  assert.equal(rt.status().activity.phase, 'retrying');
  assert.equal(rt.status().activity.attempt, 1);

  procs[0].say({ type: 'auto_retry_end', success: false, attempt: 1, finalError: 'gone' });
  procs[0].say({
    type: 'message_end',
    message: { role: 'assistant', stopReason: 'stop', content: [{ type: 'text', text: 'x' }], usage: {} },
  });
  procs[0].say({ type: 'agent_settled' });
  await work.catch(() => {});
  rt.destroy();
});

test('a one-shot turn reports waiting_model while the per-turn process runs', async () => {
  const { rt, procs } = makeRuntime({ runner: 'exec', pi: undefined, exec: { command: 'fake-cli', args: [] } });
  const work = rt.send('hello', { source: 'dm' });
  await tick();
  assert.equal(rt.status().activity.phase, 'waiting_model');
  assert.ok(Number.isFinite(Date.parse(rt.status().turn.startedAt)));
  procs[0].stdout.write('answer\n');
  procs[0].emit('close', 0);
  await work;
  await tick();
  assert.equal(rt.status().activity, null);
  assert.equal(rt.status().turn, null);
  rt.destroy();
});

test('every pre-existing status field is still there with its value intact', async () => {
  const { rt, procs } = makeRuntime();
  const legacy = {
    id: 'tester', transport: 'local', runner: 'pi', state: 'stopped', queueLength: 0,
    processAlive: false, sessionId: null, localSessionId: null,
    context: { tokens: null, limit: 200_000, window: null, sessionBytes: null },
    sessionMessages: 0, compactions: 0, lastRotate: null, rotationStatus: null,
    rotationWaitMs: null, rotateQueued: false, backgroundTasksActive: 0,
  };
  const before = rt.status();
  for (const [key, value] of Object.entries(legacy)) {
    assert.deepEqual(before[key], value, `field ${key}`);
  }
  assert.ok(Array.isArray(before.approvals));
  assert.equal(typeof before.stats.messages, 'number');

  const { work } = await beginTurn(rt, procs);
  const busy = rt.status();
  assert.equal(busy.state, 'busy');
  assert.equal(busy.processAlive, true);
  assert.equal(busy.context.limit, 200_000);
  assert.equal(typeof busy.localSessionId, 'string', 'a started process owns a local session id');
  await finishTurn(rt, procs);
  await work;
  rt.destroy();
});

test('a recovery batched with a tool start does not wipe out the running tool (claude wire shape)', async () => {
  const { rt, procs } = makeRuntime({ runner: 'claude', pi: undefined });
  const work = rt.send('hello', { source: 'dm' });
  await tick();
  procs[0].say({ type: 'system', subtype: 'init', session_id: 'claude-merge' });
  await tick();
  procs[0].say({
    type: 'system', subtype: 'api_retry', attempt: 1, max_retries: 5,
    retry_delay_ms: 800, error_status: 529, error: 'overloaded',
  });
  await tick();
  assert.equal(rt.status().activity.phase, 'retrying');
  // The claude layer ends the recovered batch with the recovery note, after the tool
  // start. The step must stay on the tool, not fall back to waiting_model.
  procs[0].say({
    type: 'assistant',
    message: { role: 'assistant', content: [
      { type: 'tool_use', id: 'toolu_a', name: 'Read', input: {} },
    ], usage: {} },
  });
  await tick();
  assert.equal(rt.status().activity.phase, 'tool');
  assert.equal(rt.status().activity.tool, 'Read');

  procs[0].say({
    type: 'user',
    message: { role: 'user', content: [
      { type: 'tool_result', tool_use_id: 'toolu_a', content: 'ok' },
    ] },
  });
  await tick();
  assert.equal(rt.status().activity.phase, 'waiting_model');
  procs[0].say({ type: 'result', result: 'done' });
  await work;
  assert.equal(rt.status().activity, null);
  rt.destroy();
});

test('with two tools running, one ending keeps the step on the other; since began with the first', async () => {
  const { rt, procs } = makeRuntime({ runner: 'claude', pi: undefined });
  const work = rt.send('hello', { source: 'dm' });
  await tick();
  procs[0].say({ type: 'system', subtype: 'init', session_id: 'claude-parallel' });
  await tick();
  procs[0].say({
    type: 'assistant',
    message: { role: 'assistant', content: [
      { type: 'tool_use', id: 'toolu_1', name: 'Read', input: {} },
      { type: 'tool_use', id: 'toolu_2', name: 'Bash', input: {} },
    ], usage: {} },
  });
  await tick();
  assert.equal(rt.status().activity.phase, 'tool');
  const since = rt.status().activity.since;

  procs[0].say({
    type: 'user',
    message: { role: 'user', content: [
      { type: 'tool_result', tool_use_id: 'toolu_1', content: 'file body' },
    ] },
  });
  await tick();
  const mid = rt.status().activity;
  assert.equal(mid.phase, 'tool', 'Bash is still running');
  assert.equal(mid.tool, 'Bash');
  assert.equal(mid.since, since, 'the step began when the tool phase began');

  procs[0].say({
    type: 'user',
    message: { role: 'user', content: [
      { type: 'tool_result', tool_use_id: 'toolu_2', content: 'output' },
    ] },
  });
  await tick();
  assert.equal(rt.status().activity.phase, 'waiting_model');
  procs[0].say({ type: 'result', result: 'done' });
  await work;
  assert.equal(rt.status().activity, null);
  rt.destroy();
});

test('an unspawned local agent carries the same three fields through the manager status entry', () => {
  const { AgentManager } = require('../src/lib/agent-manager');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mousecrew-unspawned-'));
  const persistent = normalizeAgent({
    id: 'never-touched-pi', transport: 'local', runner: 'pi', workDir: dir,
    pi: { provider: 'provider-a', model: 'model-a', sessionDir: '/tmp/pi-sessions', extensions: [], args: [] },
  });
  const perTurn = normalizeAgent({
    id: 'never-touched-exec', transport: 'local', runner: 'exec', workDir: dir,
    exec: { command: 'fake-cli', args: [] },
  });
  const manager = new AgentManager([persistent, perTurn], { dataDir: dir });
  const table = manager.status();

  const legacyKeys = [
    'id', 'transport', 'runner', 'state', 'queueLength', 'processAlive', 'sessionId',
    'context', 'sessionMessages', 'compactions', 'lastRotate', 'rotationStatus',
    'rotationWaitMs', 'rotateQueued', 'approvals',
  ];
  for (const key of legacyKeys) {
    assert.ok(key in table['never-touched-pi'], `old key ${key} still present`);
    assert.ok(key in table['never-touched-exec'], `old key ${key} still present`);
  }
  assert.equal(table['never-touched-pi'].state, 'unspawned');
  assert.equal(table['never-touched-exec'].state, 'unspawned');

  assert.equal(table['never-touched-pi'].activity, null);
  assert.equal(table['never-touched-pi'].login, null);
  assert.equal(table['never-touched-pi'].turn, null);
  assert.deepEqual(table['never-touched-pi'].process, { reason: 'never-started', at: null });
  assert.equal(table['never-touched-exec'].activity, null);
  assert.equal(table['never-touched-exec'].turn, null);
  assert.deepEqual(table['never-touched-exec'].process, { reason: 'one-shot', at: null });
  assert.equal(manager.instances.size, 0, 'reading status must not build runtimes');
  manager.destroyAll();
});

test('window speed starts null, follows counted steps, and survives a session change', async () => {
  const { rt } = makeRuntime();
  assert.equal(rt.status().speed, null, 'no counted step yet — the field is null, not absent');

  const speeds = [];
  rt.on('speed', (payload) => speeds.push(payload));

  // A rejected step publishes nothing and stays invisible in the status.
  rt._handleSignal({ type: 'usage', provider: 'codex', model: 'm', output: 10, stepMs: null });
  rt._handleSignal({ type: 'usage', provider: 'codex', model: 'm', output: 0, stepMs: 2000 });
  rt._handleSignal({ type: 'usage', provider: 'codex', model: 'm', output: 10, stepMs: 300 });
  assert.equal(speeds.length, 0);
  assert.equal(rt.status().speed, null);

  rt._handleSignal({ type: 'usage', provider: 'codex', model: 'm', output: 100, stepMs: 2000 });
  assert.deepEqual(speeds, [{ agent: 'tester', tokensPerSecond: 50, steps: 1 }]);
  assert.deepEqual(rt.status().speed, { tokensPerSecond: 50, steps: 1 });

  rt._handleSignal({ type: 'usage', provider: 'codex', model: 'm', output: 50, stepMs: 1000 });
  assert.deepEqual(speeds.at(-1), { agent: 'tester', tokensPerSecond: 50, steps: 2 });
  assert.deepEqual(rt.status().speed, { tokensPerSecond: 50, steps: 2 });

  // The speed belongs to the window, not the session — a new session keeps it.
  rt.newSession();
  assert.deepEqual(rt.status().speed, { tokensPerSecond: 50, steps: 2 });
  rt.destroy();
});

test('a call settled while the process ends lands one ledger row, one speed step, one event', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: 1_000 });
  const { rt, procs } = makeRuntime({ runner: 'claude', pi: undefined });
  const work = rt.send('hello', { source: 'dm' });
  await tick();
  procs[0].say({ type: 'system', subtype: 'init', session_id: 'claude-settle' });
  await tick();
  procs[0].say({
    type: 'stream_event',
    event: { type: 'message_start', message: { model: 'claude-m', usage: { input_tokens: 50, output_tokens: 100 } } },
  });
  procs[0].say({
    type: 'stream_event',
    event: { type: 'content_block_start', index: 0, content_block: { type: 'text' } },
  });
  await tick();
  t.mock.timers.tick(2_000);
  // No message_stop — the call's counts sit in pendingUsage when the process ends.
  const rows = [];
  const speeds = [];
  rt.on('usage', (row) => rows.push(row));
  rt.on('speed', (payload) => speeds.push(payload));
  rt.stop();

  assert.equal(rows.length, 1, 'the settled call lands exactly one ledger row');
  assert.deepEqual(Object.keys(rows[0]).sort(), [
    'agent', 'billing', 'cacheRead', 'cacheWrite', 'caller', 'input',
    'listPriceUsd', 'model', 'output', 'provider', 'reasoning', 'source',
    'ts', 'turnId',
  ].sort(), 'the row handed to the ledger is exactly the contract fields — no stepMs');
  assert.deepEqual(speeds, [{ agent: 'tester', tokensPerSecond: 50, steps: 1 }]);
  assert.deepEqual(rt.status().speed, { tokensPerSecond: 50, steps: 1 });

  // The settle happens once: nothing is pending for a second settle to double-count.
  rt._settlePendingUsage();
  assert.equal(rows.length, 1);
  assert.equal(speeds.length, 1);

  await work.catch(() => {});
  rt.destroy();
});

test('a pi call that streamed content then ended in error still counts toward speed', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: 50_000 });
  const { rt, procs } = makeRuntime();
  const work = rt.send('hello', { source: 'dm' });
  await tick();
  procs[0].say({
    type: 'response', command: 'get_state', success: true,
    data: { sessionId: 'pi-err', isStreaming: false },
  });
  await tick();

  const speeds = [];
  rt.on('speed', (payload) => speeds.push(payload));

  procs[0].say({
    type: 'message_update',
    assistantMessageEvent: { type: 'text_delta', contentIndex: 0, delta: 'hal' },
  });
  t.mock.timers.tick(2_000);
  procs[0].say({
    type: 'message_end',
    message: {
      role: 'assistant', stopReason: 'error', errorMessage: 'provider blew up',
      content: [{ type: 'text', text: 'hal' }], usage: { output: 100 },
    },
  });
  await tick();
  procs[0].say({ type: 'agent_settled' });
  await work.catch(() => {});

  // 100 tokens over the faked 2000ms => 50/s; an error stop still spent its tokens.
  assert.deepEqual(speeds, [{ agent: 'tester', tokensPerSecond: 50, steps: 1 }]);
  assert.deepEqual(rt.status().speed, { tokensPerSecond: 50, steps: 1 });
  rt.destroy();
});

test('an unspawned agent status carries no speed field at all', () => {
  const { AgentManager } = require('../src/lib/agent-manager');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mousecrew-speed-unspawned-'));
  const cfg = normalizeAgent({
    id: 'fresh-pi', transport: 'local', runner: 'pi', workDir: dir,
    pi: { provider: 'provider-a', model: 'model-a', sessionDir: '/tmp/pi-sessions', extensions: [], args: [] },
  });
  const manager = new AgentManager([cfg], { dataDir: dir });
  assert.equal('speed' in manager.status()['fresh-pi'], false);
  manager.destroyAll();
});
