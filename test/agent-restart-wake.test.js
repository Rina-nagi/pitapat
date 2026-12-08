const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { EventEmitter } = require('events');
const { createFakeProcess } = require('./fixtures/pi-fixture');
const { AgentRuntime } = require('../src/lib/agent-runtime');
const { AgentManager } = require('../src/lib/agent-manager');
const { LogBook } = require('../src/lib/logbook');
const { createDispatcher } = require('../src/lib/dispatch');
const { normalizeAgent } = require('../src/config');

function fakeProcess({ holdClose = false, closeOnSigkill = false } = {}) {
  const proc = createFakeProcess({ onKill(proc, signal) {
    proc.killedWith = signal;
    proc.signals.push(signal);
    if (proc.exitCode === null && (!holdClose || (closeOnSigkill && signal === 'SIGKILL'))) {
      proc.closeNow(signal === 'SIGKILL' ? 137 : 143, signal);
    }
  } });
  Object.defineProperty(proc, 'closed', { get: () => proc.exitCode !== null });
  proc.signals = [];
  proc.killedWith = null;
  return proc;
}

function makeRuntime(t, over = {}, deps = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mousecrew-restart-'));
  const procs = [];
  const spawns = [];
  const cfg = normalizeAgent({
    id: 'tester', transport: 'local', runner: 'pi', workDir: dir,
    idleTimeoutMs: 60_000, turnIdleMs: 60_000, turnHardMs: 120_000,
    pi: { provider: 'provider-a', model: 'model-a', sessionDir: '/tmp/pi-sessions', extensions: [], args: [] },
    ...over,
  });
  const book = new LogBook(dir, { mirror: false });
  t.after(() => { try { book.close(); } catch {} });
  const rt = new AgentRuntime(cfg, {
    dataDir: dir,
    logbook: book,
    spawn: (command, args, options) => {
      // pi's billing probe (`pi auth check`) is not a window process: it
      // answers itself and stays out of procs/spawns.
      if (Array.isArray(args) && args.includes('auth') && args.includes('check')) {
        const p = fakeProcess();
        process.nextTick(() => {
          p.say({ status: 'ready', provider: 'provider-a', authType: 'api_key' });
          p.emit('close', 0, null);
        });
        return p;
      }
      const p = fakeProcess(over.__spawn || {});
      procs.push(p);
      spawns.push({ command, args });
      return p;
    },
    ...deps,
  });
  // Wired the way the production manager wires it (server.js build): runtime events
  // become logbook rows.
  rt.on('flow', (event) => book.recordFlow(event));
  rt.on('log', (event) => book.recordAgentLog(event));
  t.after(() => { try { rt.destroy(); } catch {} });
  return { rt, procs, spawns, book, dir };
}

async function tick() {
  await new Promise(resolve => setImmediate(resolve));
}

async function handshake(procs, index = 0, sessionId = 'pi-sess') {
  procs[index].say({
    type: 'response', command: 'get_state', success: true,
    data: { sessionId, isStreaming: false },
  });
  await tick();
}

// Brings a fresh pi runtime into a running turn (see agent-status-detail.test.js for
// why the job promise comes back wrapped).
async function beginTurn(rt, procs, message = 'hello', opts = {}) {
  const work = rt.send(message, opts);
  await tick();
  await handshake(procs, procs.length - 1);
  return { work };
}

async function finishTurn(procs, index = 0, text = 'done') {
  procs[index].say({
    type: 'message_end',
    message: { role: 'assistant', stopReason: 'stop', content: [{ type: 'text', text }], usage: {} },
  });
  procs[index].say({ type: 'agent_settled' });
  await tick();
}

function sayDeltas(procs, text, index = 0) {
  procs[index].say({ type: 'message_update', assistantMessageEvent: { type: 'text_delta', delta: text } });
}

function syntheticTurn(message, reject = () => {}) {
  return { message, opts: { source: 'background' }, resolve() {}, reject, _chunks: [], _startedAt: Date.now() };
}

// --- 甲、重启这一只 ---

test('restart while idle: old collected, new started with the same session, never an error state', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1_000 });
  const { rt, procs, spawns } = makeRuntime(t, { __spawn: { holdClose: true } });
  const { work } = await beginTurn(rt, procs);
  await finishTurn(procs);
  await work;
  const sessionId = rt.sessionId;
  const states = [];
  rt.on('state', (s) => states.push(typeof s === 'string' ? s : s.state));

  const result = rt.restart();
  assert.equal(result.ok, true);
  assert.equal(result.interrupted, false);
  // The replacement is not spawned while the old one is still alive.
  assert.equal(procs.length, 1);
  assert.equal(rt.status().process.reason, 'requested-restart');
  assert.equal(rt.status().process.restartAttempt, undefined);
  assert.equal(rt.status().state, 'stopped');

  t.mock.timers.tick(200); // SIGTERM lands; the fake still holds its close
  assert.equal(procs[0].killedWith, 'SIGTERM');
  assert.equal(procs.length, 1, 'still no second process before the old one exits');

  procs[0].closeNow(143, 'SIGTERM');
  await tick();
  assert.equal(procs.length, 2, 'the old close is what starts the replacement');
  assert.ok(spawns[1].args.includes('--session'));
  assert.ok(spawns[1].args.includes(sessionId));
  assert.ok(!states.includes('error'), `states seen: ${states.join(',')}`);
});

test('a wedged process that never exits is force-killed at 5s, then the replacement starts', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1_000 });
  const { rt, procs } = makeRuntime(t, { __spawn: { holdClose: true } });
  const { work } = await beginTurn(rt, procs);
  await finishTurn(procs);
  await work;

  rt.restart();
  t.mock.timers.tick(200);
  assert.equal(procs[0].killedWith, 'SIGTERM');
  t.mock.timers.tick(4_900);
  assert.equal(procs.length, 1, 'no replacement before the old one is gone');
  t.mock.timers.tick(200); // the 5s hard kill
  assert.equal(procs[0].killedWith, 'SIGKILL');
  assert.equal(procs.length, 1, 'even the hard kill does not start the replacement');
  procs[0].closeNow(137, 'SIGKILL');
  await tick();
  assert.equal(procs.length, 2);
});

test('restart mid-turn with output: the waiter gets the incomplete text, the book gets one plain ending', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1_000 });
  const { rt, procs, book } = makeRuntime(t);
  const { work } = await beginTurn(rt, procs);
  sayDeltas(procs, 'half-written ');
  await tick();
  const errorsBefore = rt.stats.errors;

  const result = rt.restart();
  assert.equal(result.interrupted, true);
  const settled = await work;
  assert.equal(settled.partial, true);
  assert.equal(settled.text, 'half-written ');
  assert.equal(rt.stats.errors, errorsBefore, 'a requested restart is not an error');
  const endings = book.query().entries.filter((row) => row.kind === 'turn-end');
  assert.equal(endings.length, 1);
  assert.equal(endings[0].level, 'info', 'a restart interruption is a plain line');
  assert.match(endings[0].text, /^turn restarted in /);
  assert.match(endings[0].text, /restarted on request/);
  await tick();
});

test('restart mid-turn without output: the waiter waits for the replacement answer', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1_000 });
  const { rt, procs, book } = makeRuntime(t);
  const { work } = await beginTurn(rt, procs);
  await tick();
  const errorsBefore = rt.stats.errors;

  const result = rt.restart();
  assert.equal(result.interrupted, true);
  let settled = false;
  work.then(() => { settled = true; }, () => { settled = true; });
  await tick();
  assert.equal(settled, false);
  t.mock.timers.tick(200);
  await tick();
  await handshake(procs, 1);
  await finishTurn(procs, 1, 'replacement answer');
  assert.equal((await work).text, 'replacement answer');
  assert.equal(rt.stats.errors, errorsBefore);
  const endings = book.query().entries.filter((row) => row.kind === 'turn-end');
  assert.equal(endings.length, 2);
  assert.equal(endings[0].level, 'info');
  assert.match(endings[0].text, /^turn restarted /);
  await tick();
});

test('stop and restart settle partial group and DM turns through the same result path', async (t) => {
  async function groupSettlement(action) {
    const { rt, procs } = makeRuntime(t);
    const manager = new EventEmitter();
    manager.get = () => rt.cfg;
    manager.runtime = () => rt;
    manager.list = () => [rt.cfg];
    const posts = [];
    const done = [];
    rt.on('done', event => done.push(event));
    const dispatcher = createDispatcher({
      manager,
      identity: { normalizeAgentId: value => value, recipientIdOf: value => value, displayNameOf: value => value },
      hub: { post: value => posts.push(value), broadcast() {} },
      config: {},
    });
    t.after(() => dispatcher.detach());
    const work = dispatcher.dispatchTo('tester', 'probe', 'sender', { reDispatch: false });
    await tick();
    await handshake(procs);
    const executionSession = rt.currentJob.localSessionId;
    sayDeltas(procs, 'partial probe');
    await tick();
    let settled = false;
    work.then(() => { settled = true; }, () => { settled = true; });
    rt[action]();
    await tick();
    assert.equal(settled, true, `${action} settles the interrupted group turn`);
    await work;
    return { executionSession, posts, done };
  }

  const stopped = await groupSettlement('stop');
  const restarted = await groupSettlement('restart');
  for (const sample of [stopped, restarted]) {
    assert.deepEqual(sample.posts.map(post => post.content), ['partial probe']);
    assert.equal(sample.done.length, 1, 'the window copy receives one done marker');
    assert.equal(sample.done[0].localSessionId, sample.executionSession);
    assert.equal(sample.done[0].text, 'partial probe');
    assert.equal(sample.done[0].partial, true);
    assert.equal(sample.done[0].turn.incomplete, true);
  }
  assert.deepEqual(Object.keys(stopped.done[0]).sort(), Object.keys(restarted.done[0]).sort());

  async function dmSettlement(action) {
    const { rt, procs } = makeRuntime(t);
    const { work } = await beginTurn(rt, procs, 'direct probe', { source: 'dm' });
    const executionSession = rt.currentJob.localSessionId;
    const sessionId = rt.sessionId;
    sayDeltas(procs, 'direct fragment');
    await tick();
    const openTurn = structuredClone(rt.currentJob._turn);
    rt[action]();
    return { action, executionSession, sessionId, openTurn, result: await work };
  }

  const stoppedDm = await dmSettlement('stop');
  const restartedDm = await dmSettlement('restart');
  const comparable = (sample) => {
    const result = structuredClone(sample.result);
    assert.equal(result.localSessionId, sample.executionSession, 'DM settlement keeps the executing session');
    assert.equal(result.sessionId, sample.sessionId, 'DM settlement keeps the CLI session');
    assert.ok(result.turn, 'DM settlement keeps the turn');
    assert.equal(result.turn.id, sample.openTurn.id, 'DM settlement keeps the executing turn id');
    assert.equal(result.turn.startedAt, sample.openTurn.startedAt, 'DM settlement keeps the turn start time');
    assert.equal(result.text, 'direct fragment');
    assert.equal(result.partial, true);
    assert.equal(result.turn.incomplete, true);
    assert.deepEqual(
      result.turn.items.filter(item => item.type === 'text').map(item => item.text),
      ['direct fragment'],
    );
    const processFlows = result.turn.items.filter(item => item.type === 'flow' && item.kind === 'process');
    if (sample.action === 'stop') assert.deepEqual(processFlows, []);
    else {
      assert.equal(processFlows.length, 1);
      const [flow] = processFlows;
      assert.match(flow.id, /^process-\d+$/);
      assert.ok(Number.isFinite(Date.parse(flow.ts)));
      assert.deepEqual(flow, {
        type: 'flow', id: flow.id, kind: 'process',
        text: 'process restarted on request', ts: flow.ts,
      });
    }
    result.turn.items = result.turn.items.filter(item => item.type !== 'flow' || item.kind !== 'process');
    assert.ok(Number.isFinite(result.turn.durationMs));
    for (const item of result.turn.items) {
      const openItem = sample.openTurn.items.find(candidate => candidate.id === item.id);
      if (item.startedAt !== undefined) {
        assert.equal(
          item.startedAt, openItem ? openItem.startedAt : result.turn.startedAt,
          `DM settlement keeps ${item.id} start time`,
        );
        item.startedAt = '<item-started-at>';
      }
      if (item.ts !== undefined) {
        if (openItem) assert.equal(item.ts, openItem.ts, `DM settlement keeps ${item.id} timestamp`);
        else assert.ok(Number.isFinite(Date.parse(item.ts)), `${item.id} has a valid timestamp`);
        item.ts = '<item-timestamp>';
      }
      if (item.durationMs !== undefined) {
        assert.ok(Number.isFinite(item.durationMs), `${item.id} has a final duration`);
        item.durationMs = '<item-duration-ms>';
      }
    }
    result.localSessionId = '<local-session-id>';
    result.sessionId = '<session-id>';
    result.turn.id = '<turn-id>';
    result.turn.startedAt = '<turn-started-at>';
    result.turn.durationMs = '<turn-duration-ms>';
    return result;
  };
  const stoppedResult = comparable(stoppedDm);
  const restartedResult = comparable(restartedDm);
  assert.deepEqual(stoppedResult, restartedResult);
});

test('four restarts in a row keep the session; nothing ever lands on error', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1_000 });
  const { rt, procs, spawns } = makeRuntime(t, { __spawn: { holdClose: true } });
  const { work } = await beginTurn(rt, procs);
  await finishTurn(procs);
  await work;
  const sessionId = rt.sessionId;

  for (let round = 0; round < 4; round++) {
    const before = procs.length - 1;
    rt.restart();
    t.mock.timers.tick(200);
    procs[before].closeNow(143, 'SIGTERM');
    await tick();
    assert.equal(procs.length, before + 2);
    await handshake(procs, procs.length - 1, sessionId);
    assert.equal(rt.status().state, 'idle');
  }
  assert.equal(rt.sessionId, sessionId);
  for (const call of spawns.slice(1)) {
    assert.ok(call.args.includes(sessionId), 'every replacement resumes the same session');
  }
});

test('queued messages survive a restart and run on the new process', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1_000 });
  const { rt, procs } = makeRuntime(t);
  const first = await beginTurn(rt, procs, 'first');
  const second = rt.send('second', { source: 'dm' });
  await tick();
  assert.equal(rt.queue.length, 1);

  rt.restart();
  t.mock.timers.tick(200);
  await tick();
  await tick();
  assert.equal(procs.length, 2);
  await handshake(procs, 1);
  await tick();
  assert.equal(rt.status().state, 'busy');
  assert.ok(procs[1].written.some((line) => line.includes('first')));
  assert.ok(!procs[1].written.some((line) => line.includes('second')));
  await finishTurn(procs, 1);
  await first.work;
  assert.ok(procs[1].written.some((line) => line.includes('second')));
  await finishTurn(procs, 1);
  await second;
});

test('restart while waiting on approval cancels the cards', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1_000 });
  const { rt, procs } = makeRuntime(t, { runner: 'claude', pi: undefined });
  const work = rt.send('hello', { source: 'dm' });
  await tick();
  procs[0].say({ type: 'system', subtype: 'init', session_id: 'claude-restart' });
  await tick();
  procs[0].say({
    type: 'control_request', request_id: 'req-1',
    request: { subtype: 'can_use_tool', tool_name: 'Bash', display_name: 'Run', input: {} },
  });
  await tick();
  assert.equal(rt.status().state, 'waiting_approval');
  const resolved = [];
  rt.on('approval:resolved', (event) => resolved.push(event));

  rt.restart();
  assert.deepEqual(resolved.map((event) => event.decision), ['cancelled']);
  await work.catch(() => {});
});

test('stop settles a waiting-approval turn and keeps the idle stop behavior', async (t) => {
  const waiting = makeRuntime(t, { runner: 'claude', pi: undefined });
  const waitingWork = waiting.rt.send('hello', { source: 'dm' });
  await tick();
  waiting.procs[0].say({ type: 'system', subtype: 'init', session_id: 'claude-stop-approval' });
  await tick();
  waiting.procs[0].say({
    type: 'control_request', request_id: 'req-stop-approval',
    request: { subtype: 'can_use_tool', tool_name: 'Bash', display_name: 'Run', input: {} },
  });
  await tick();
  assert.equal(waiting.rt.status().state, 'waiting_approval');
  waiting.rt.stop();
  await assert.rejects(waitingWork, /process stopped mid-turn/);
  assert.equal(waiting.rt.status().state, 'stopped');
  assert.equal(waiting.rt.currentJob, null);

  const idle = makeRuntime(t);
  const { work } = await beginTurn(idle.rt, idle.procs, 'finished');
  await finishTurn(idle.procs);
  await work;
  assert.equal(idle.rt.status().state, 'idle');
  idle.rt.stop();
  assert.equal(idle.rt.status().state, 'stopped');
  assert.equal(idle.rt.currentJob, null);
});

test('a repeated Claude init does not overwrite waiting approval state', async (t) => {
  const { rt, procs } = makeRuntime(t, { runner: 'claude', pi: undefined });
  const work = rt.send('hello', { source: 'dm' });
  work.catch(() => {});
  await tick();
  procs[0].say({ type: 'system', subtype: 'init', session_id: 'claude-ready-state' });
  await tick();
  procs[0].say({
    type: 'control_request', request_id: 'req-ready-state',
    request: { subtype: 'can_use_tool', tool_name: 'Bash', display_name: 'Run', input: {} },
  });
  await tick();
  assert.equal(rt.status().state, 'waiting_approval');
  const states = [];
  rt.on('state', event => states.push(event.state));

  procs[0].say({ type: 'system', subtype: 'init', session_id: 'claude-ready-state' });
  await tick();
  assert.equal(rt.status().state, 'waiting_approval');
  assert.deepEqual(states, [], 'a per-turn Claude init emits no replacement state');
});

test('Claude init owns an unclaimed turn without replacing an App-owned turn', async (t) => {
  const empty = makeRuntime(t, { runner: 'claude', pi: undefined });
  empty.rt.wake();
  await tick();
  empty.rt._setState('starting');
  const emptyStates = [];
  empty.rt.on('state', event => emptyStates.push(event.state));
  empty.procs[0].say({ type: 'system', subtype: 'init', session_id: 'claude-empty' });
  await tick();
  assert.equal(empty.rt.status().state, 'busy');
  assert.deepEqual(emptyStates, ['idle', 'busy']);
  assert.equal(empty.book.query().entries.some(row => row.kind === 'turn-start'), false);
  assert.equal(empty.rt.readTurnSnapshot(), null);

  const starting = makeRuntime(t, { runner: 'claude', pi: undefined });
  const startingWork = starting.rt.send('hello', { source: 'dm' });
  startingWork.catch(() => {});
  await tick();
  starting.rt._setState('starting');
  const startingStates = [];
  starting.rt.on('state', event => startingStates.push(event.state));
  starting.procs[0].say({ type: 'system', subtype: 'init', session_id: 'claude-starting' });
  await tick();
  assert.equal(starting.rt.status().state, 'busy');
  assert.deepEqual(startingStates, ['busy']);

  const busy = makeRuntime(t, { runner: 'claude', pi: undefined });
  const busyWork = busy.rt.send('hello', { source: 'dm' });
  busyWork.catch(() => {});
  await tick();
  const busyStates = [];
  busy.rt.on('state', event => busyStates.push(event.state));
  busy.procs[0].say({ type: 'system', subtype: 'init', session_id: 'claude-busy' });
  await tick();
  assert.equal(busy.rt.status().state, 'busy');
  assert.deepEqual(busyStates, []);

  const idle = makeRuntime(t, { runner: 'claude', pi: undefined });
  idle.rt.wake();
  await tick();
  const idleStates = [];
  idle.rt.on('state', event => idleStates.push(event.state));
  idle.procs[0].say({ type: 'system', subtype: 'init', session_id: 'claude-idle' });
  await tick();
  assert.equal(idle.rt.status().state, 'busy');
  assert.deepEqual(idleStates, ['idle', 'busy']);
  assert.equal(idle.book.query().entries.some(row => row.kind === 'turn-start'), false);
  assert.equal(idle.rt.readTurnSnapshot(), null);
});

test('destroy discards queued, busy DM, and waiting-approval turns without settling them', async (t) => {
  async function remainsUnsettled(work) {
    let settled = false;
    work.then(() => { settled = true; }, () => { settled = true; });
    await tick();
    assert.equal(settled, false);
  }

  const startingEmpty = makeRuntime(t);
  startingEmpty.rt.wake();
  await tick();
  assert.equal(startingEmpty.rt.status().state, 'starting');
  startingEmpty.rt.destroy();
  assert.equal(startingEmpty.rt.status().state, 'stopped');
  assert.equal(startingEmpty.rt.currentJob, null);

  const startingActive = makeRuntime(t);
  startingActive.rt.wake();
  await tick();
  let startingActiveSettled = false;
  const activeWhileStarting = syntheticTurn('active while starting', () => { startingActiveSettled = true; });
  activeWhileStarting.resolve = () => { startingActiveSettled = true; };
  startingActive.rt.currentJob = activeWhileStarting;
  assert.equal(startingActive.rt.status().state, 'starting');
  startingActive.rt.destroy();
  await tick();
  assert.equal(startingActiveSettled, false);
  assert.equal(startingActive.rt.currentJob, null);

  const queued = makeRuntime(t);
  const queuedWork = queued.rt.send('queued while starting', { source: 'background' });
  await tick();
  assert.equal(queued.rt.status().state, 'starting');
  assert.deepEqual(queued.rt.queue.map(job => job.message), ['queued while starting']);
  queued.rt.destroy();
  await remainsUnsettled(queuedWork);

  const busy = makeRuntime(t);
  const { work: busyWork } = await beginTurn(busy.rt, busy.procs, 'direct busy', { source: 'dm' });
  sayDeltas(busy.procs, 'private fragment');
  await tick();
  busy.rt.destroy();
  assert.equal(busy.rt.currentJob, null);
  await remainsUnsettled(busyWork);

  const approval = makeRuntime(t, { runner: 'claude', pi: undefined });
  const approvalWork = approval.rt.send('approval', { source: 'dm' });
  await tick();
  approval.procs[0].say({ type: 'system', subtype: 'init', session_id: 'claude-destroy-approval' });
  await tick();
  approval.procs[0].say({
    type: 'control_request', request_id: 'req-destroy-approval',
    request: { subtype: 'can_use_tool', tool_name: 'Bash', display_name: 'Run', input: {} },
  });
  await tick();
  assert.equal(approval.rt.status().state, 'waiting_approval');
  approval.rt.destroy();
  assert.equal(approval.rt.currentJob, null);
  await remainsUnsettled(approvalWork);

  const idle = makeRuntime(t);
  const { work: finished } = await beginTurn(idle.rt, idle.procs, 'finished', { source: 'dm' });
  await finishTurn(idle.procs);
  await finished;
  idle.rt.destroy();
  assert.equal(idle.rt.status().state, 'stopped');
  assert.equal(idle.rt.currentJob, null);
});

test('destroyAll discards an in-flight group turn without publishing or settling it', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mousecrew-destroy-turn-'));
  const cfg = normalizeAgent({
    id: 'tester', transport: 'local', runner: 'pi', workDir: dir,
    pi: { provider: 'provider-a', model: 'model-a', sessionDir: '/tmp/pi-sessions', extensions: [], args: [] },
  });
  const procs = [];
  const book = new LogBook(dir, { mirror: false });
  const manager = new AgentManager([cfg], {
    dataDir: dir,
    logbook: book,
    spawn: (command, args) => {
      if (Array.isArray(args) && args.includes('auth') && args.includes('check')) {
        const proc = fakeProcess();
        process.nextTick(() => {
          proc.say({ status: 'ready', provider: 'provider-a', authType: 'api_key' });
          proc.emit('close', 0, null);
        });
        return proc;
      }
      const proc = fakeProcess();
      procs.push(proc);
      return proc;
    },
  });
  const posts = [];
  const done = [];
  manager.on('done', event => done.push(event));
  const dispatcher = createDispatcher({
    manager,
    identity: { normalizeAgentId: value => value, recipientIdOf: value => value, displayNameOf: value => value },
    hub: { post: value => posts.push(value), broadcast() {} },
    config: {},
  });
  t.after(() => { dispatcher.detach(); try { manager.destroyAll(); } catch {} try { book.close(); } catch {} });

  const work = dispatcher.dispatchTo('tester', 'probe', 'sender', { reDispatch: false });
  let settled = false;
  work.then(() => { settled = true; }, () => { settled = true; });
  await tick();
  await handshake(procs);
  sayDeltas(procs, 'partial probe');
  await tick();
  manager.destroyAll();
  await tick();

  assert.equal(settled, false, 'destroy leaves the discarded turn promise untouched');
  assert.deepEqual(posts, [], 'destroy publishes no partial group reply');
  assert.deepEqual(done, [], 'destroy emits no window done marker');
});

test('destroy lets an exec child finish through the same result path as c06b75c', async (t) => {
  const { rt, procs } = makeRuntime(t, {
    runner: 'exec', pi: undefined, exec: { command: 'fixture' },
  });
  const done = [];
  rt.on('done', event => done.push(event));
  const work = rt.send('exec probe', { source: 'dm' });
  let settled = false;
  let result = null;
  work.then(value => { settled = true; result = value; }, () => { settled = true; });
  await tick();
  procs[0].stdout.write('exec result');
  rt.destroy();
  await tick();
  assert.equal(settled, false, 'destroy itself does not settle the exec turn');
  procs[0].closeNow(0);
  await tick();
  assert.equal(settled, true, 'the exec child close keeps its base settlement path');
  assert.deepEqual(
    Object.keys(result).sort(),
    ['text', 'durationMs', 'cost', 'turn', 'localSessionId'].sort(),
  );
  assert.equal(result.text, 'exec result');
  assert.equal(result.localSessionId, null);
  assert.equal(result.partial, undefined);
  assert.equal(result.turn.incomplete, false);
  assert.deepEqual(done, [], 'destroy removes listeners before the exec child settles');
  assert.equal(rt.currentJob, null);
});

test('a stopped mid-turn side resumes its queued opening after the Pi handshake', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1_000 });
  const { rt, procs } = makeRuntime(t);
  const { work } = await beginTurn(rt, procs, 'turn interrupted by collection');

  const interrupted = assert.rejects(work, /process stopped mid-turn/);
  rt.stop();
  t.mock.timers.tick(200);
  await tick();
  const opening = rt.send('resume opening', { source: 'background', caller: 'order:wake' });
  await tick();
  assert.equal(rt.status().state, 'starting');
  assert.equal(rt.currentJob, null);
  await interrupted;
  assert.equal(rt._backgroundTurn, null);
  assert.deepEqual(rt.queue.map(job => job.message), ['resume opening']);

  await handshake(procs, 1);
  assert.equal(rt.status().state, 'busy');
  assert.equal(rt.currentJob?.message, 'resume opening');
  assert.deepEqual(rt.queue, []);
  await finishTurn(procs, 1);
  await opening;
});

test('ready handshake life table leaves starting with no turn, queued work, or an active turn', async (t) => {
  const empty = makeRuntime(t);
  assert.equal(empty.rt._readyHandshake.timeoutMs, 60_000);
  empty.rt.wake();
  await tick();
  await handshake(empty.procs);
  assert.equal(empty.rt.status().state, 'idle');

  const queued = makeRuntime(t);
  const queuedWork = queued.rt.send('queued opening', { source: 'background' });
  await tick();
  await handshake(queued.procs);
  assert.equal(queued.rt.status().state, 'busy');
  assert.equal(queued.rt.currentJob?.message, 'queued opening');
  await finishTurn(queued.procs);
  await queuedWork;

  const active = makeRuntime(t);
  active.rt.wake();
  await tick();
  const turn = syntheticTurn('already active');
  active.rt.currentJob = turn;
  await handshake(active.procs);
  assert.equal(active.rt.status().state, 'busy');
  assert.equal(active.rt.currentJob, turn);
});

test('a process exit while starting preserves the existing behavior in every turn state', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1_000 });
  for (const mode of ['empty', 'queued', 'active']) {
    const { rt, procs } = makeRuntime(t, {}, { readyHandshake: { timeoutMs: 1_000 } });
    let queuedWork = null;
    let activeRejected = false;
    if (mode === 'queued') {
      queuedWork = rt.send('queued opening', { source: 'background' });
      queuedWork.catch(() => {});
    } else {
      rt.wake();
      await tick();
      if (mode === 'active') rt.currentJob = syntheticTurn('active while starting', () => { activeRejected = true; });
    }
    await tick();
    procs[0].closeNow(1);
    await tick();
    assert.equal(rt.status().state, 'error', `${mode}: the ordinary crash path still owns the exit`);
    assert.ok(rt._restartTimer, `${mode}: the ordinary crash backoff is scheduled`);
    if (mode === 'queued') assert.deepEqual(rt.queue.map(job => job.message), ['queued opening']);
    if (mode === 'active') {
      assert.equal(activeRejected, true);
      assert.equal(rt.currentJob, null);
    }

    t.mock.timers.tick(2_000);
    await tick();
    assert.equal(procs.length, 2, `${mode}: one replacement starts after the ordinary backoff`);
    await handshake(procs, 1);
    if (mode === 'queued') {
      assert.equal(rt.currentJob?.message, 'queued opening');
      await finishTurn(procs, 1);
      await queuedWork;
    } else assert.equal(rt.status().state, 'idle');
    rt.destroy();
  }
});

test('stop, restart, and session replacement clear the starting timer in every turn state', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1_000 });
  for (const action of ['stop', 'restart', 'switch']) {
    for (const mode of ['empty', 'queued', 'active']) {
      const { rt, procs } = makeRuntime(t, {}, { readyHandshake: { timeoutMs: 1_000 } });
      let queuedWork = null;
      let activeRejected = false;
      if (mode === 'queued') {
        queuedWork = rt.send('queued opening', { source: 'background' });
        queuedWork.catch(() => {});
      } else {
        rt.wake();
        await tick();
        if (mode === 'active') rt.currentJob = syntheticTurn('active while starting', () => { activeRejected = true; });
      }
      await tick();
      const oldTimer = rt._readyHandshake.timer;
      assert.ok(oldTimer, `${action}/${mode}: timer armed before lifecycle change`);
      if (action === 'stop') rt.stop();
      else if (action === 'restart') rt.restart();
      else rt._killAndRestart('switch session', { requested: true });
      assert.notEqual(rt._readyHandshake.timer, oldTimer, `${action}/${mode}: old timer cleared`);
      if (action !== 'switch') assert.equal(rt._readyHandshake.timer, null);
      if (mode === 'queued') assert.deepEqual(rt.queue.map(job => job.message), ['queued opening']);
      if (mode === 'active') {
        assert.equal(activeRejected, true);
        assert.equal(rt.currentJob, null);
      }

      if (action === 'stop') {
        assert.equal(rt.status().state, 'stopped');
        t.mock.timers.tick(1_000);
        assert.equal(procs.length, 1, `${mode}: the cleared timer starts no replacement`);
      } else {
        if (action === 'restart') t.mock.timers.tick(200);
        await tick();
        assert.equal(procs.length, 2, `${action}/${mode}: lifecycle change starts exactly one replacement`);
        await handshake(procs, 1);
        if (mode === 'queued') {
          assert.equal(rt.currentJob?.message, 'queued opening');
          await finishTurn(procs, 1);
          await queuedWork;
        } else assert.equal(rt.status().state, 'idle');
      }
      rt.destroy();
    }
  }
});

test('the first missing ready handshake logs and restarts once in every turn state', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1_000 });
  for (const mode of ['empty', 'queued', 'active']) {
    const { rt, procs, book } = makeRuntime(t, {}, { readyHandshake: { timeoutMs: 1_000 } });
    let queuedWork = null;
    let activeRejected = false;
    if (mode === 'queued') queuedWork = rt.send('queued opening', { source: 'background' });
    else {
      rt.wake();
      await tick();
      if (mode === 'active') rt.currentJob = syntheticTurn('active while starting', () => { activeRejected = true; });
    }
    await tick();
    t.mock.timers.tick(1_000);
    await tick();
    const error = book.query().entries.find(row => row.level === 'error' && row.text.includes('起不来：握手没回'));
    assert.match(error?.text || '', /tester.*等了 1 秒.*(有|没有)一轮/);
    assert.equal(procs.length, 2, `${mode}: exactly one replacement started after the old close`);
    assert.equal(rt._restartTimer, null, `${mode}: handshake recovery does not use the crash backoff`);
    assert.equal(rt.status().state, 'starting');
    if (mode === 'queued') assert.deepEqual(rt.queue.map(job => job.message), ['queued opening']);
    if (mode === 'active') assert.equal(activeRejected, true);
    if (mode === 'queued') {
      await handshake(procs, 1);
      assert.equal(rt.currentJob?.message, 'queued opening');
      await finishTurn(procs, 1);
      await queuedWork;
    }
    rt.destroy();
  }
});

test('a ready timeout never spawns over a process that ignores TERM, and final failure collects it', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1_000 });
  const { rt, procs } = makeRuntime(
    t,
    { __spawn: { holdClose: true, closeOnSigkill: true } },
    { readyHandshake: { timeoutMs: 1_000 } },
  );
  const alive = () => procs.filter(proc => !proc.closed).length;

  rt.wake();
  await tick();
  t.mock.timers.tick(1_000);
  await tick();
  assert.deepEqual(procs[0].signals, ['SIGTERM']);
  assert.equal(procs.length, 1, 'no replacement starts while the old process is alive');
  assert.equal(alive(), 1);
  assert.equal(rt._dyingProc, procs[0]);

  t.mock.timers.tick(4_999);
  assert.equal(procs.length, 1);
  t.mock.timers.tick(1);
  await tick();
  assert.deepEqual(procs[0].signals, ['SIGTERM', 'SIGKILL']);
  assert.equal(procs.length, 2, 'the replacement starts only from the old close');
  assert.equal(alive(), 1, 'the close gate keeps the live process count at one');
  assert.equal(rt.status().state, 'starting');

  t.mock.timers.tick(1_000);
  await tick();
  assert.equal(rt.status().state, 'error');
  assert.equal(procs.length, 2, 'final failure never starts a third process');
  assert.equal(alive(), 1, 'the final failed process is still inside the stop grace period');
  t.mock.timers.tick(5_000);
  await tick();
  assert.deepEqual(procs[1].signals, ['SIGTERM', 'SIGKILL']);
  assert.equal(alive(), 0, 'the final failed process is force-collected too');
});

test('a second missing ready handshake stops with the failure reason and preserves queued work', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1_000 });
  for (const mode of ['empty', 'queued', 'active']) {
    const { rt, procs, book } = makeRuntime(t, {}, { readyHandshake: { timeoutMs: 1_000 } });
    let queuedWork = null;
    let activeSettled = false;
    if (mode === 'queued') {
      queuedWork = rt.send('queued opening', { source: 'background' });
      queuedWork.catch(() => {});
    } else rt.wake();
    await tick();
    t.mock.timers.tick(1_000);
    await tick();
    assert.equal(procs.length, 2);
    if (mode === 'active') {
      rt.currentJob = syntheticTurn('active on replacement', () => { activeSettled = true; });
      rt.currentJob.resolve = () => { activeSettled = true; };
    }

    t.mock.timers.tick(1_000);
    await tick();
    assert.equal(rt.status().state, 'error');
    assert.equal(rt.status().process.reason, '起不来：握手没回');
    assert.equal(rt.status().processAlive, false);
    assert.equal(rt._restartTimer, null, `${mode}: no third start is scheduled`);
    assert.ok(book.query().entries.some(row => row.level === 'error' && row.text.includes('重起后仍未就绪')));
    if (mode === 'queued') assert.deepEqual(rt.queue.map(job => job.message), ['queued opening']);
    if (mode === 'active') {
      assert.equal(activeSettled, true);
      assert.equal(rt.currentJob, null);
    }
    rt.destroy();
  }
});

test('ready handshake timers belong to one process generation and clear on lifecycle changes', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1_000 });

  const exited = makeRuntime(t, {}, { readyHandshake: { timeoutMs: 1_000 } });
  exited.rt.wake();
  await tick();
  exited.procs[0].closeNow(1);
  await tick();
  t.mock.timers.tick(1_000);
  assert.equal(exited.procs.length, 1);
  assert.ok(!exited.book.query().entries.some(row => row.text.includes('起不来：握手没回')));
  t.mock.timers.tick(1_000);
  await tick();
  await handshake(exited.procs, 1);
  t.mock.timers.tick(1_000);
  assert.equal(exited.procs.length, 2, 'a dead process handshake timer cannot hit its replacement');

  const stopped = makeRuntime(t, {}, { readyHandshake: { timeoutMs: 1_000 } });
  stopped.rt.wake();
  await tick();
  stopped.rt.stop();
  assert.equal(stopped.rt._readyHandshake.timer, null, 'stop clears the live handshake timer');
  t.mock.timers.tick(1_000);
  assert.equal(stopped.rt.status().state, 'stopped');
  assert.equal(stopped.procs.length, 1);

  const restarted = makeRuntime(t, {}, { readyHandshake: { timeoutMs: 1_000 } });
  restarted.rt.wake();
  await tick();
  t.mock.timers.tick(500);
  restarted.rt.restart();
  t.mock.timers.tick(200);
  await tick();
  assert.equal(restarted.procs.length, 2);
  t.mock.timers.tick(300);
  assert.equal(restarted.procs.length, 2, 'manual restart cleared the old half-spent timer');
  t.mock.timers.tick(700);
  await tick();
  assert.equal(restarted.procs.length, 3, 'the replacement gets its own full timeout');

  const switched = makeRuntime(t, {}, { readyHandshake: { timeoutMs: 1_000 } });
  switched.rt.wake();
  await tick();
  t.mock.timers.tick(500);
  switched.rt._killAndRestart('switch session', { requested: true });
  await tick();
  assert.equal(switched.procs.length, 2);
  t.mock.timers.tick(500);
  assert.equal(switched.procs.length, 2, 'session replacement cleared the old timer');
  t.mock.timers.tick(500);
  await tick();
  assert.equal(switched.procs.length, 3, 'the switched process gets its own full timeout');
});

test('a process stuck in starting restarts all the same', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1_000 });
  const { rt, procs } = makeRuntime(t);
  const work = rt.send('hello', { source: 'dm' });
  await tick();
  assert.equal(rt.status().state, 'starting', 'no handshake answer yet');

  const result = rt.restart();
  assert.equal(result.ok, true);
  t.mock.timers.tick(200);
  await tick();
  await tick();
  assert.equal(procs.length, 2);
  assert.equal(rt.status().state, 'starting', 'the replacement is the one waiting now');
  await handshake(procs, 1);
  assert.equal(rt.status().state, 'busy');
  await finishTurn(procs, 1);
  await work;
});

test('restart while an error restart is pending: the timer is gone and it starts now', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1_000 });
  const { rt, procs } = makeRuntime(t);
  const { work } = await beginTurn(rt, procs);
  await finishTurn(procs);
  await work;
  procs[0].closeNow(1); // crash: state error, restart scheduled in 2s
  await tick();
  assert.equal(rt.status().state, 'error');
  assert.ok(rt._restartTimer, 'the error restart timer is armed');

  rt.restart();
  assert.equal(rt._restartTimer, null, 'the pending timer is cancelled');
  assert.equal(procs.length, 2, 'the replacement starts now, not in 2s');
  t.mock.timers.tick(30_000);
  await tick();
  assert.equal(procs.length, 2, 'nothing else starts later');
});

test('a queued config restart is consumed by a requested restart', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1_000 });
  const { rt, procs, spawns } = makeRuntime(t, { __spawn: { holdClose: true } });
  const { work } = await beginTurn(rt, procs);
  assert.ok(spawns[0].args.includes('model-a'));

  const queued = rt.updateConfig({ ...rt.cfg, pi: { ...rt.cfg.pi, model: 'model-zz' } });
  assert.deepEqual(queued, { queued: true });
  const restarted = rt.restart();
  assert.equal(restarted.ok, true);
  t.mock.timers.tick(200);
  assert.equal(procs.length, 1, 'the replacement waits for the old process to exit');

  procs[0].closeNow(143, 'SIGTERM');
  await tick();
  assert.equal(procs.length, 2, 'one replacement starts');
  assert.ok(spawns[1].args.includes('model-zz'), 'the replacement carries the new config');
  assert.ok(!spawns[1].args.includes('model-a'), 'the old config is gone');
  await handshake(procs, 1);
  assert.equal(rt.status().state, 'busy', 'the interrupted opener resumes on the new config');
  await finishTurn(procs, 1);
  assert.equal((await work).text, 'done');
  assert.equal(rt.status().state, 'idle');
  t.mock.timers.tick(5_000);
  await tick();
  assert.equal(procs.length, 2, 'no second restart afterwards');
});

// --- 乙、现在叫起来 ---

test('wake an idle-shutdown agent: the process comes up with the old session, no turn opens', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1_000 });
  const { rt, procs, spawns, book } = makeRuntime(t, { idleTimeoutMs: 5_000 });
  const { work } = await beginTurn(rt, procs);
  await finishTurn(procs);
  await work;
  const sessionId = rt.sessionId;
  t.mock.timers.tick(5_000); // stands itself down
  await tick();
  assert.equal(rt.status().state, 'stopped');
  assert.equal(rt.status().process.reason, 'idle-shutdown');

  const before = book.query().entries.length;
  const result = rt.wake();
  assert.deepEqual(result, { ok: true });
  assert.equal(procs.length, 2);
  assert.ok(spawns[1].args.includes(sessionId), 'the old session is resumed');
  const fresh = book.query().entries.slice(before);
  assert.ok(!fresh.some((row) => row.kind === 'turn-start'), 'no turn opened');
  assert.ok(fresh.some((row) => row.text && row.text.includes('woken on request')), 'one plain line names the wake');
  await handshake(procs, 1, sessionId);
  assert.equal(rt.status().state, 'idle');
});

test('wake an unspawned agent through the manager: a runtime is built and the process starts', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1_000 });
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mousecrew-wake-'));
  const cfg = normalizeAgent({
    id: 'sleeper', transport: 'local', runner: 'pi', workDir: dir,
    pi: { provider: 'provider-a', model: 'model-a', sessionDir: '/tmp/pi-sessions', extensions: [], args: [] },
  });
  const procs = [];
  const manager = new AgentManager([cfg], {
    dataDir: dir,
    spawn: (command, args) => {
      if (Array.isArray(args) && args.includes('auth') && args.includes('check')) {
        const p = fakeProcess();
        process.nextTick(() => {
          p.say({ status: 'ready', provider: 'provider-a', authType: 'api_key' });
          p.emit('close', 0, null);
        });
        return p;
      }
      const p = fakeProcess(); procs.push(p); return p;
    },
  });
  t.after(() => manager.destroyAll());
  assert.equal(manager.status().sleeper.state, 'unspawned');

  const rt = manager.runtime('sleeper');
  const result = rt.wake();
  assert.equal(result.ok, true);
  assert.equal(procs.length, 1, 'the process starts without any message');
  await handshake(procs, 0, 'sess-new');
  assert.equal(rt.status().state, 'idle');
  assert.equal(rt.status().turn, null, 'still no turn');
});

test('wake while running a turn: nothing is spawned, the turn finishes untouched', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1_000 });
  const { rt, procs } = makeRuntime(t);
  const { work } = await beginTurn(rt, procs);
  const result = rt.wake();
  assert.deepEqual(result, { ok: false, reason: 'already-running' });
  assert.equal(procs.length, 1, 'wake never spawns over a live process');
  await finishTurn(procs);
  await work;
});

test('wake while the process is coming up says so and spawns nothing', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1_000 });
  const { rt, procs } = makeRuntime(t);
  const work = rt.send('hello', { source: 'dm' });
  await tick();
  assert.equal(rt.status().state, 'starting');
  const result = rt.wake();
  assert.deepEqual(result, { ok: false, reason: 'already-starting' });
  assert.equal(procs.length, 1);
  await handshake(procs, 0);
  await finishTurn(procs);
  await work;
});

test('wake during a pending error restart: timer cancelled, starts now, crash count untouched', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1_000 });
  const { rt, procs } = makeRuntime(t);
  const { work } = await beginTurn(rt, procs);
  await finishTurn(procs);
  await work;
  procs[0].closeNow(1);
  await tick();
  assert.equal(rt.status().state, 'error');
  const crashes = rt._restartCount;

  const result = rt.wake();
  assert.equal(result.ok, true);
  assert.equal(rt._restartTimer, null);
  assert.equal(procs.length, 2, 'starts now, not when the timer said');
  assert.equal(rt._restartCount, crashes, 'the crash count is for the runner layer to clear on ready');
});

test('a woken agent still stands itself down at the idle point', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1_000 });
  const { rt, procs } = makeRuntime(t, { idleTimeoutMs: 5_000 });
  const { work } = await beginTurn(rt, procs);
  await finishTurn(procs);
  await work;
  t.mock.timers.tick(5_000);
  await tick();
  assert.equal(rt.status().state, 'stopped');

  rt.wake();
  assert.equal(procs.length, 2);
  await handshake(procs, 1);
  assert.equal(rt.status().state, 'idle');
  t.mock.timers.tick(5_000); // it was woken by a human, not granted immortality
  await tick();
  assert.equal(procs.length, 2, 'idle shutdown kills it again, nothing new starts');
  assert.equal(rt.status().state, 'stopped');
  assert.equal(rt.status().process.reason, 'idle-shutdown');
});

test('a per-turn runner answers both doors with no-persistent-process', async (t) => {
  const { rt, book } = makeRuntime(t, { runner: 'exec', pi: undefined, exec: { command: 'fake-cli', args: [] } });
  assert.deepEqual(rt.restart(), { ok: false, reason: 'no-persistent-process' });
  assert.deepEqual(rt.wake(), { ok: false, reason: 'no-persistent-process' });
  const rows = book.query().entries.filter((row) => row.text && /^(wake|restart) requested/.test(row.text));
  assert.equal(rows.length, 2, 'each refused request still left one line');
  assert.ok(rows.every((row) => row.text.includes('no persistent process') && row.level === 'info'));
});

// --- 丙、守门：回话、状态、日志本里都不出现那一轮的正文 ---

test('nothing about the interrupted turn leaks into the reply, the status, or the book', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1_000 });
  const { rt, procs, book } = makeRuntime(t);
  const secret = 'restart-guard-word-never-stored';
  const { work } = await beginTurn(rt, procs, `please keep ${secret} safe`);
  sayDeltas(procs, `echoing ${secret}`);
  await tick();

  const reply = rt.restart();
  await work.catch(() => {});
  await tick();

  const haystack = JSON.stringify(reply)
    + JSON.stringify(rt.status())
    + book.query().entries.map((row) => JSON.stringify(row)).join('\n');
  assert.ok(!haystack.includes(secret), 'the turn text is nowhere in the reply, status, or book');
});

test('nothing jumps the gate: a message sent mid-restart waits for the old process to exit', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1_000 });
  const { rt, procs } = makeRuntime(t, { __spawn: { holdClose: true } });
  const { work } = await beginTurn(rt, procs);
  await finishTurn(procs);
  await work;

  rt.restart();
  t.mock.timers.tick(200); // SIGTERM landed; the fake holds its close
  assert.equal(procs.length, 1);

  // A message arrives while the old process is still dying — it must not spawn.
  const late = rt.send('late arrival', { source: 'dm' });
  await tick();
  assert.equal(procs.length, 1, 'the gate holds: no second process while the old one lives');
  assert.equal(rt.status().activity.phase, 'waking_up', 'the queued head is visible as waking up');

  procs[0].closeNow(143, 'SIGTERM');
  await tick();
  assert.equal(procs.length, 2, 'the close starts the replacement');
  await handshake(procs, 1);
  await tick();
  assert.ok(procs[1].written.some((line) => line.includes('late arrival')), 'the late message runs on the replacement');
  await finishTurn(procs, 1);
  await late;
});

test('wake during a restart window says restarting and spawns nothing', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1_000 });
  const { rt, procs } = makeRuntime(t, { __spawn: { holdClose: true } });
  const { work } = await beginTurn(rt, procs);
  await finishTurn(procs);
  await work;

  rt.restart();
  t.mock.timers.tick(200);
  const result = rt.wake();
  assert.deepEqual(result, { ok: false, reason: 'restarting' });
  assert.equal(procs.length, 1, 'wake does not jump the gate either');
  procs[0].closeNow(143, 'SIGTERM');
  await tick();
  assert.equal(procs.length, 2, 'the restart itself completes');
});

test('stopped mid-restart: the old close starts nothing, and afterwards it behaves like a stopped agent', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1_000 });
  const { rt, procs, book } = makeRuntime(t, { __spawn: { holdClose: true } });
  const { work } = await beginTurn(rt, procs);
  await finishTurn(procs);
  await work;

  rt.restart();
  t.mock.timers.tick(200);
  rt.stop(); // the window is stood down while the restart waits for the old close
  assert.equal(rt.status().state, 'stopped');

  procs[0].closeNow(143, 'SIGTERM');
  await tick();
  assert.equal(procs.length, 1, 'the old close starts nothing after a stop');
  assert.equal(rt._restartPending, false);
  assert.equal(rt.status().state, 'stopped');
  const starts = book.query().entries.filter((row) => /^starting /.test(row.text));
  assert.equal(starts.length, 1, 'no new starting line in the book');

  // afterwards it is just a stopped agent: wake works, a message starts it too
  const woken = rt.wake();
  assert.equal(woken.ok, true);
  assert.equal(procs.length, 2);
  await handshake(procs, 1);
  assert.equal(rt.status().state, 'idle');

  rt.stop();
  await tick();
  const late = rt.send('after the stop', { source: 'dm' });
  await tick();
  assert.equal(procs.length, 3, 'a message starts a stopped agent as usual');
  await handshake(procs, 2);
  await finishTurn(procs, 2);
  await late;
});

test('destroyed mid-restart: the old close starts nothing', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1_000 });
  const { rt, procs } = makeRuntime(t, { __spawn: { holdClose: true } });
  const { work } = await beginTurn(rt, procs);
  await finishTurn(procs);
  await work;

  rt.restart();
  t.mock.timers.tick(200);
  rt.destroy(); // archived/swept while the restart waits
  procs[0].closeNow(143, 'SIGTERM');
  await tick();
  assert.equal(procs.length, 1, 'the old close starts nothing after destroy');
  assert.equal(rt._restartPending, false);
});

test('a config change inside the restart window lands on the replacement process', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1_000 });
  const { rt, procs, spawns } = makeRuntime(t, { __spawn: { holdClose: true } });
  const { work } = await beginTurn(rt, procs);
  await finishTurn(procs);
  await work;
  assert.ok(spawns[0].args.includes('model-a'));

  rt.restart();
  t.mock.timers.tick(200);
  // The window: the old process is still dying. A config change lands on cfg now and
  // is picked up when the replacement's spawn args are built at start() time.
  const reply = rt.updateConfig({ ...rt.cfg, pi: { ...rt.cfg.pi, model: 'model-zz' } });
  assert.deepEqual(reply, { queued: false });

  procs[0].closeNow(143, 'SIGTERM');
  await tick();
  assert.equal(procs.length, 2);
  assert.ok(spawns[1].args.includes('model-zz'), 'the replacement carries the new model');
  assert.ok(!spawns[1].args.includes('model-a'), 'and not the old one');
  assert.equal(rt._pendingConfigRestart, false, 'no second restart queued behind it');
});

test('a tool left running by a restarted turn does not bleed into the next turn', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1_000 });
  const { rt, procs } = makeRuntime(t);
  const first = await beginTurn(rt, procs);
  procs[0].say({ type: 'tool_execution_start', toolCallId: 'old-tool', toolName: 'read', args: {} });
  await tick();
  assert.equal(rt.status().activity.phase, 'tool');

  rt.restart(); // the turn breaks with the tool still running — no tool end ever comes
  await first.work.catch(() => {});
  t.mock.timers.tick(200);
  await tick();
  await tick();
  await handshake(procs, 1);

  const second = rt.send('next turn', { source: 'dm' });
  await tick();
  procs[1].say({ type: 'tool_execution_start', toolCallId: 'new-tool', toolName: 'write', args: {} });
  await tick();
  assert.equal(rt.status().activity.phase, 'tool');
  assert.equal(rt.status().activity.tool, 'write');
  procs[1].say({ type: 'tool_execution_end', toolCallId: 'new-tool', toolName: 'write', result: { content: [] } });
  await tick();
  assert.equal(rt.status().activity.phase, 'waiting_model', "the previous turn's tool is gone, not resurrected");
  await finishTurn(procs, 1);
  await second;
});

test('the next turn does not inherit the previous turn\'s step moment', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1_000 });
  const { rt, procs } = makeRuntime(t);
  const first = await beginTurn(rt, procs);
  await tick();
  assert.equal(rt.status().activity.phase, 'waiting_model');
  const firstSince = rt.status().activity.since;
  await finishTurn(procs);
  await first.work;

  t.mock.timers.tick(9_000);
  const second = rt.send('second turn', { source: 'dm' });
  await tick();
  assert.equal(procs.length, 1, 'same persistent process');
  assert.equal(rt.status().activity.phase, 'waiting_model');
  assert.notEqual(rt.status().activity.since, firstSince, 'a new turn gets its own moment');
  assert.equal(Date.parse(rt.status().activity.since), 10_000);
  await finishTurn(procs);
  await second;
});

// --- The pre-close window after a stop cancels a restart: the old process is
// still dying, and no path (wake, a message, a second restart) may spawn over
// it. Cancelling the owed start is not the same as the old process being gone.

test('stopped mid-restart, then woken before the old close: wake is a new request, one process comes up', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1_000 });
  const { rt, procs } = makeRuntime(t, { __spawn: { holdClose: true } });
  const { work } = await beginTurn(rt, procs);
  await finishTurn(procs);
  await work;

  rt.restart();
  t.mock.timers.tick(200);
  rt.stop(); // cancels the owed start — the old process has not closed yet
  const result = rt.wake();
  assert.equal(result.ok, true, 'wake after the stop is itself a new request for the process');
  assert.equal(procs.length, 1, 'but nothing spawns over the still-dying old process');

  procs[0].closeNow(143, 'SIGTERM');
  await tick();
  assert.equal(procs.length, 2, 'the owed start lands on the old close');
  await handshake(procs, 1);
  assert.equal(rt.status().state, 'idle');
});

test('stopped mid-restart, then a message before the old close: queued, served on the close', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1_000 });
  const { rt, procs } = makeRuntime(t, { __spawn: { holdClose: true } });
  const { work } = await beginTurn(rt, procs);
  await finishTurn(procs);
  await work;

  rt.restart();
  t.mock.timers.tick(200);
  rt.stop();
  const late = rt.send('after the stop, before the close', { source: 'dm' });
  await tick();
  assert.equal(procs.length, 1, 'the message must not spawn over the still-dying old process');

  procs[0].closeNow(143, 'SIGTERM');
  await tick();
  assert.equal(procs.length, 2, 'a message that arrived after the stop is a new request: it is served');
  await handshake(procs, 1);
  await finishTurn(procs, 1);
  await late;
});

test('stopped mid-restart, then restarted again before the old close: the new request re-hangs the start', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1_000 });
  const { rt, procs, book } = makeRuntime(t, { __spawn: { holdClose: true } });
  const { work } = await beginTurn(rt, procs);
  await finishTurn(procs);
  await work;

  rt.restart();
  t.mock.timers.tick(200);
  rt.stop();
  const again = rt.restart();
  assert.equal(again.ok, true);
  assert.equal(procs.length, 1, 'the second restart spawns nothing over the still-dying old process');
  assert.ok(
    book.query().entries.some((row) => row.text && row.text.includes('restart is already in flight')),
    'the second request leaves its own line',
  );

  procs[0].closeNow(143, 'SIGTERM');
  await tick();
  assert.equal(procs.length, 2, 'the second restart is a new request: the close serves it');
});

// --- Every wake/restart request leaves one plain line in the book, including
// the ones that do nothing (the reason names why).

test('a wake that does nothing still leaves one line naming why', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1_000 });
  const { rt, procs, book } = makeRuntime(t, { __spawn: { holdClose: true } });
  const { work } = await beginTurn(rt, procs);
  rt.wake(); // a turn is in flight — already running
  await finishTurn(procs);
  await work;

  rt.restart();
  t.mock.timers.tick(200);
  rt.wake(); // the restart window
  procs[0].closeNow(143, 'SIGTERM');
  await tick();

  const rows = book.query().entries.filter((row) => row.text && row.text.startsWith('wake requested'));
  assert.ok(rows.some((row) => row.text.includes('already running')), 'one line for already-running');
  assert.ok(rows.some((row) => row.text.includes('restart is in flight')), 'one line for the restart window');
  assert.ok(rows.every((row) => row.level === 'info'), 'all plain level');
});

test('wake while the process is coming up leaves one line naming already-starting', async (t) => {
  const { rt, book } = makeRuntime(t);
  rt.start(); // pi runner: state sits at starting until the handshake
  const result = rt.wake();
  assert.deepEqual(result, { ok: false, reason: 'already-starting' });
  const rows = book.query().entries.filter((row) => row.text && row.text.startsWith('wake requested'));
  assert.ok(rows.some((row) => row.text.includes('already starting')), 'one line for already-starting');
});

// --- A queue that predates the stop is stood down with it: it is not a new
// request, and the old close must not serve it. (rev2's queue-length fallback
// could not tell the two apart.)

test('a message queued before the stop does not revive a cancelled restart on the old close', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1_000 });
  const { rt, procs } = makeRuntime(t, { __spawn: { holdClose: true } });
  const { work } = await beginTurn(rt, procs);
  work.catch(() => {}); // the restart below interrupts the turn in flight
  const queued = rt.send('queued before the stop', { source: 'dm' }); // parks behind the turn
  queued.catch(() => {});
  await tick();

  rt.restart(); // the turn in flight is settled; the queued one stays queued
  t.mock.timers.tick(200);
  rt.stop();
  assert.equal(rt.queue.length, 1, 'stop does not clear the queue');

  procs[0].closeNow(143, 'SIGTERM');
  await tick();
  assert.equal(procs.length, 1, 'no new request arrived after the stop: nothing starts');
  assert.equal(rt.status().state, 'stopped');
});

test('a message queued before a destroy does not spawn from a destroyed runtime on the old close', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1_000 });
  const { rt, procs } = makeRuntime(t, { __spawn: { holdClose: true } });
  const { work } = await beginTurn(rt, procs);
  work.catch(() => {}); // the restart below interrupts the turn in flight
  const queued = rt.send('queued before the destroy', { source: 'dm' });
  queued.catch(() => {});
  await tick();

  rt.restart();
  t.mock.timers.tick(200);
  rt.destroy();

  procs[0].closeNow(143, 'SIGTERM');
  await tick();
  assert.equal(procs.length, 1, 'a destroyed runtime spawns nothing, whatever the queue holds');
});

// --- The table (contract revision 4), rows not already pinned above.

test('restart, then restart again before the old close: exactly one replacement comes up', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1_000 });
  const { rt, procs } = makeRuntime(t, { __spawn: { holdClose: true } });
  const { work } = await beginTurn(rt, procs);
  await finishTurn(procs);
  await work;

  rt.restart();
  t.mock.timers.tick(200);
  const again = rt.restart();
  assert.equal(again.ok, true);
  assert.equal(procs.length, 1, 'the second restart spawns nothing over the dying process');

  procs[0].closeNow(143, 'SIGTERM');
  await tick();
  assert.equal(procs.length, 2, 'one replacement, not two');
});

test('restart, a message in the window, then stop: nothing starts, the message stays queued', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1_000 });
  const { rt, procs } = makeRuntime(t, { __spawn: { holdClose: true } });
  const { work } = await beginTurn(rt, procs);
  await finishTurn(procs);
  await work;

  rt.restart();
  t.mock.timers.tick(200);
  const queued = rt.send('in the window, before the stop', { source: 'dm' });
  queued.catch(() => {});
  await tick();
  rt.stop();

  procs[0].closeNow(143, 'SIGTERM');
  await tick();
  assert.equal(procs.length, 1, 'the stop cancelled everything: nothing starts');
  assert.equal(rt.queue.length, 1, 'the message waits in the queue');
});

test('destroyed mid-restart: no later path (message, wake, restart) ever starts a process', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1_000 });
  const { rt, procs } = makeRuntime(t, { __spawn: { holdClose: true } });
  const { work } = await beginTurn(rt, procs);
  await finishTurn(procs);
  await work;

  rt.restart();
  t.mock.timers.tick(200);
  rt.destroy();
  const queued = rt.send('after destroy', { source: 'dm' });
  queued.catch(() => {});
  assert.deepEqual(rt.wake(), { ok: false, reason: 'destroyed' });
  assert.deepEqual(rt.restart(), { ok: false, reason: 'destroyed' });

  procs[0].closeNow(143, 'SIGTERM');
  await tick();
  assert.equal(procs.length, 1, 'a destroyed runtime never starts anything again');
});

// --- The rev3 audit probe: a session job cancelled by endSessionChange shrinks the
// queue — queue length can never prove "someone asked after the stop".

test('a cancelled session job shrinks the queue; a message after the stop is still served', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1_000 });
  const { rt, procs } = makeRuntime(t, { __spawn: { holdClose: true } });
  const { work } = await beginTurn(rt, procs);
  await finishTurn(procs);
  await work;

  const token = rt.beginSessionChange();
  rt.restart();
  t.mock.timers.tick(200);
  const sessionJob = rt.send('session work', { source: 'dm', sessionChangeToken: token });
  sessionJob.catch(() => {});
  await tick();
  rt.stop();
  assert.equal(rt.queue.length, 1, 'the session job is parked');
  rt.endSessionChange(token); // cancels it — the queue shrinks to 0
  assert.equal(rt.queue.length, 0);

  const late = rt.send('a new message after the stop', { source: 'dm' });
  await tick();
  assert.equal(rt.queue.length, 1);
  assert.equal(procs.length, 1, 'nothing spawns over the still-dying old process');

  procs[0].closeNow(143, 'SIGTERM');
  await tick();
  assert.equal(procs.length, 2, 'the message is a new request: one process comes up');
  await handshake(procs, 1);
  await finishTurn(procs, 1);
  await late;
});

// --- A background follow-up turn in flight is a live turn too: restarting
// interrupts it (the reply says so) and it gets one plain restarted ending,
// not a process-lost error.

async function beginBackgroundTurn(procs, index = 0) {
  const task = {
    id: '01234567-89ab-cdef-0123-456789abcdef', label: 'Build',
    startedAt: new Date().toISOString(),
  };
  for (const [type, value] of [
    ['started', { ...task, status: 'running' }],
    ['finished', { ...task, status: 'exited', exitCode: 0, endedAt: new Date().toISOString() }],
  ]) {
    procs[index].say({
      type: 'extension_ui_request', method: 'notify',
      message: 'mousecrew-background:' + JSON.stringify({ type, task: value }),
    });
    await tick();
  }
}

test('restart during a background follow-up turn: interrupted says true, one plain restarted ending', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1_000 });
  const { rt, procs, book } = makeRuntime(t, { __spawn: { holdClose: true } });
  const { work } = await beginTurn(rt, procs);
  await finishTurn(procs);
  await work;

  await beginBackgroundTurn(procs);
  assert.ok(rt.status().turn, 'the background wake turn is a live turn');
  assert.equal(rt.currentJob.opts.source, 'background');
  assert.equal(rt.status().state, 'busy');

  const reply = rt.restart();
  assert.equal(reply.ok, true);
  assert.equal(reply.interrupted, true, 'the restart interrupted a live turn');
  t.mock.timers.tick(200);
  procs[0].closeNow(143, 'SIGTERM');
  await tick();

  const endings = book.query().entries.filter((row) => row.kind === 'turn-end');
  const restarted = endings.filter((row) => row.text.includes('restarted'));
  assert.equal(restarted.length, 1, 'exactly one restarted ending');
  assert.equal(restarted[0].level, 'info', 'plain level, not an error');
  assert.ok(
    !endings.some((row) => row.text.includes('process-lost')),
    'no process-lost error ending for a turn interrupted by the restart',
  );
  assert.equal(procs.length, 2, 'the replacement comes up on the old close');

  await tick();
  const after = book.query().entries.filter((row) => row.kind === 'turn-end');
  assert.equal(after.length, endings.length, 'the late old close adds no second ending');
});
