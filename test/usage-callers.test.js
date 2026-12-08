// usage-callers.test.js — the "who woke this turn" column, end to end: the real
// lifetick / session-wash / dispatcher paths reach a real AgentRuntime (fake pi
// process), and the usage row in a real ledger carries the right caller. The
// dm/TG/bridge-delivery rows are covered over HTTP in routes-*.test.js; self-wake
// is covered in usage.test.js.

const test = require('node:test');
const cleanupDirs = [];
test.after(() => {
  for (const dir of cleanupDirs) fs.rmSync(dir, { recursive: true, force: true });
});

const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { createFakeProcess: fakeProcess } = require('./fixtures/pi-fixture');
const { AgentManager } = require('../src/lib/agent-manager');
const { LogBook } = require('../src/lib/logbook');
const { normalizeAgent } = require('../src/config');
const { open } = require('../src/db');
const { UsageLedger } = require('../src/lib/usage-ledger');
const createLifetick = require('../src/lib/lifetick');
const washSession = require('../src/lib/session-wash');
const { createDispatcher } = require('../src/lib/dispatch');
const { createSideThreads } = require('../src/lib/side-threads');
const { createThreadWatchStore } = require('../src/lib/thread-watch-store');
const { createThreadWatcher } = require('../src/lib/thread-watcher');
const { buildIdentity } = require('../src/lib/identity');
const { WorkspaceRules } = require('../src/lib/workspace');
const bus = require('../src/lib/event-bus');

function harness(t, { agentIds = ['tester'], wakeMessage } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mousecrew-callers-'));
  cleanupDirs.push(dir);
  const procs = new Map();
  const book = new LogBook(dir, { mirror: false });
  const store = open(path.join(dir, 'usage.db'));
  const ledger = new UsageLedger(store.db);
  const crew = agentIds.map((id) => normalizeAgent({
    id, workspace: id, transport: 'local', runner: 'pi', workDir: dir, lifetick: true,
    ...(wakeMessage !== undefined ? { wakeMessage } : {}),
    idleTimeoutMs: 60_000, turnIdleMs: 60_000, turnHardMs: 120_000,
    pi: { provider: 'kimi-coding', model: `k3-${id}`, sessionDir: '/tmp/pi-sessions', extensions: [], args: [] },
  }));
  const manager = new AgentManager(crew, {
    dataDir: dir,
    logbook: book,
    kimiQuota: { get: () => Promise.resolve(null) },
    spawn: (command, args) => {
      // The billing probe answers itself and stays out of the process map.
      if (Array.isArray(args) && args.includes('auth') && args.includes('check')) {
        const p = fakeProcess();
        process.nextTick(() => {
          p.say({ status: 'ready', provider: 'kimi-coding', authType: 'api_key' });
          p.emit('close', 0, null);
        });
        return p;
      }
      const p = fakeProcess();
      const owner = agentIds.find((id) => args.includes(`k3-${id}`));
      procs.set(owner || args, p); // keyed by owning agent id (models carry it)
      return p;
    },
  });
  // Wired the way server.js wires it: usage events land in the ledger.
  manager.on('usage', (row) => ledger.record(row));
  t.after(async () => {
    await manager.destroyAll();
    book.close();
    store.close();
  });
  const procsList = () => [...procs.values()];

  async function answerTurn(id, text = 'an answer') {
    let proc;
    for (let i = 0; i < 50 && !proc; i += 1) {
      proc = procs.get(id);
      if (!proc) await new Promise((resolve) => setImmediate(resolve));
    }
    if (!proc) throw new Error(`no process spawned for ${id}`);
    proc.say({
      type: 'response', command: 'get_state', success: true,
      data: { sessionId: `${id}-sess`, isStreaming: false },
    });
    await new Promise((resolve) => setImmediate(resolve));
    proc.say({
      type: 'message_end',
      message: {
        role: 'assistant', stopReason: 'stop', provider: 'kimi-coding', model: 'k3',
        content: [{ type: 'text', text }], usage: { input: 10, output: 5, cost: { total: 0.001 } },
      },
    });
    proc.say({ type: 'agent_settled' });
    await new Promise((resolve) => setImmediate(resolve));
    await new Promise((resolve) => setImmediate(resolve));
  }

  function callers() {
    return ledger.db.prepare('SELECT agent, source, caller, turn_id, provider, input_tokens, output_tokens FROM usage_rows ORDER BY id').all();
  }

  return { manager, ledger, store, answerTurn, callers, procsList };
}

test('an App heartbeat turn records caller heartbeat', async (t) => {
  const { manager, answerTurn, callers } = harness(t);
  const timers = new Set();
  let now = 0;
  const clock = {
    setTimeout(fn, ms) { const timer = { fn, at: now + ms }; timers.add(timer); return timer; },
    clearTimeout(timer) { timers.delete(timer); },
    async tick(ms) {
      const end = now + ms;
      for (;;) {
        const timer = [...timers].sort((a, b) => a.at - b.at)[0];
        if (!timer || timer.at > end) break;
        now = timer.at; timers.delete(timer); await timer.fn();
      }
      now = end;
    },
  };
  const alarm = createLifetick({ manager, clock, logger: { warn: () => {} } });
  t.after(() => alarm.stop());
  manager.get('tester').lifetick = true;
  manager.get('tester').wakeMessage = 'wake up';
  manager.lifetick?.humanMessage?.('tester');
  alarm.humanMessage('tester');
  for (let i = 0; i < 49; i += 1) await clock.tick(60_000);
  // The 50th minute fires the wake; the clock waits on it, so answer in flight.
  const wakeTick = clock.tick(60_000);
  await answerTurn('tester');
  await wakeTick;
  const rows = callers();
  assert.equal(rows.length, 1);
  assert.equal(rows[0].caller, 'heartbeat');
  assert.equal(rows[0].source, 'background', 'source keeps its old value');
});

test('a thread watch turn records caller watch', async (t) => {
  const { manager, store, answerTurn, callers } = harness(t);
  store.thread.create.run('Watch caller', 'tester', 'building', 'public', 'main', '', 'read result', null, '', '', null, '');
  const watches = createThreadWatchStore({ store });
  watches.create({
    thread: 'Watch caller', owner: 'tester', kind: 'time', waiting_for: 'the result',
    fire_at: '2000-01-01T00:00:00Z',
  });
  const watcher = createThreadWatcher({
    watches, threads: createSideThreads({ store }), manager,
    dispatcher: { deliverDirect: (id, text, options) => manager.sendBackgroundMessage(id, text, options) },
    clock: { setInterval: () => ({ unref() {} }), clearInterval: () => {} },
  });
  t.after(() => watcher.stop());
  watcher.start();
  await answerTurn('tester');
  assert.equal(callers().at(-1).caller, 'watch');
  assert.equal(callers().at(-1).source, 'background');
});

test('a session wash turn records caller wash', async (t) => {
  const { manager, answerTurn, callers } = harness(t);
  // A wash only happens over a session that has content — put one in first.
  const dmWork = manager.runtime('tester').send('old conversation', { source: 'dm', caller: 'dm' });
  await answerTurn('tester');
  await dmWork;
  const fallback = washSession(manager, 'tester', { onProgress: () => {}, timeoutMs: 5_000 });
  await answerTurn('tester');
  const result = await fallback.catch((error) => error);
  assert.ok(result, 'wash settles');
  const rows = callers();
  assert.equal(rows.length, 2, 'the dm turn and the wash turn');
  assert.equal(rows[1].caller, 'wash');
  assert.equal(rows[1].source, 'background', 'source keeps its old value');
});

test('a pi compaction call records caller compaction, inside a turn and between turns', async (t) => {
  const { manager, ledger, answerTurn, procsList } = harness(t);
  const runtime = manager.runtime('tester');
  const rows = () => ledger.db.prepare(
    'SELECT caller, source, turn_id, provider, model, input_tokens, output_tokens, list_price_usd FROM usage_rows ORDER BY id',
  ).all();
  const work = runtime.send('hello', { source: 'dm', caller: 'dm' });
  for (let i = 0; i < 50 && !procsList().length; i += 1) await new Promise((resolve) => setImmediate(resolve));
  const [proc] = procsList();
  const compacted = (usage, extra = {}) => proc.say({
    type: 'compaction_end', reason: 'threshold', aborted: false, willRetry: false,
    result: { tokensBefore: 900_000, estimatedTokensAfter: 40_000, ...(usage ? { usage } : {}) }, ...extra,
  });
  proc.say({ type: 'response', command: 'get_state', success: true, data: { sessionId: 'tester-sess', isStreaming: false } });
  await new Promise((resolve) => setImmediate(resolve));
  // Mid-turn, before any reply in this process: the window's configured provider and model.
  compacted({ input: 900_000, output: 3_000, cacheRead: 0, cacheWrite: 0, cost: { total: 0.5 } });
  await new Promise((resolve) => setImmediate(resolve));
  await answerTurn('tester');
  await work;
  // Between turns, after a reply: the model that last answered.
  compacted({ input: 800_000, output: 2_000, cacheRead: 0, cacheWrite: 0, cost: { total: 0.4 } });
  // No call made (an extension handed its own summary back), and an aborted one: no row.
  compacted(null);
  compacted({ input: 1, output: 1, cost: { total: 0 } }, { aborted: true, result: null });
  await new Promise((resolve) => setImmediate(resolve));

  const recorded = rows();
  assert.deepEqual(recorded.map(row => row.caller), ['compaction', 'dm', 'compaction']);
  assert.equal(recorded[0].turn_id, recorded[1].turn_id, 'compaction inside a turn carries that turn');
  assert.equal(recorded[0].source, 'dm');
  assert.deepEqual([recorded[0].provider, recorded[0].model], ['kimi-coding', 'k3-tester']);
  assert.deepEqual([recorded[0].input_tokens, recorded[0].output_tokens, recorded[0].list_price_usd], [900_000, 3_000, 0.5]);
  assert.equal(recorded[2].turn_id, null, 'compaction between turns has no turn');
  assert.equal(recorded[2].source, null);
  assert.deepEqual([recorded[2].provider, recorded[2].model], ['kimi-coding', 'k3']);
  assert.equal(recorded[2].input_tokens, 800_000);
});

test('a group mention from a human records caller group; an order wake and a nudge record their own', async (t) => {
  const { manager, answerTurn, callers } = harness(t);
  const identity = buildIdentity(manager.list());
  const posted = [];
  const hub = { post: (m) => { posted.push(m); return m.sender; }, broadcast: () => {} };
  const dispatcher = createDispatcher({
    manager, identity, hub,
    workspace: new WorkspaceRules(manager.list()),
    config: { remoteBridge: { reconnectWaitMs: 10 }, workspaces: [] },
  });
  t.after(() => dispatcher.detach());

  dispatcher.dispatchMentions('@tester hello from the group', 'human');
  await answerTurn('tester');
  assert.equal(callers().at(-1).caller, 'group', 'a human @ in the group');

  bus.emit('group:dispatch_mentions', { content: '@tester WO-1 has work for you', sender: 'system', caller: 'order:wake' });
  await answerTurn('tester');
  assert.equal(callers().at(-1).caller, 'order:wake', 'an order wake-up');

  bus.emit('group:dispatch_mentions', { content: '@tester WO-1 is waiting on you', sender: 'system', caller: 'order:nudge' });
  await answerTurn('tester');
  assert.equal(callers().at(-1).caller, 'order:nudge', 'an order nudge');
});

test('an @ inside another agent’s reply records caller group too', async (t) => {
  const { manager, answerTurn, callers, procsList } = harness(t, { agentIds: ['tester', 'other'] });
  const identity = buildIdentity(manager.list());
  const hub = { post: (m) => m.sender, broadcast: () => {} };
  const dispatcher = createDispatcher({
    manager, identity, hub,
    workspace: new WorkspaceRules(manager.list()),
    config: { remoteBridge: { reconnectWaitMs: 10 }, workspaces: [] },
  });
  t.after(() => dispatcher.detach());

  // The human pings "other"; other's reply mentions tester, which wakes tester
  // through the reply-dispatch path — still a group wake.
  dispatcher.dispatchMentions('@other please answer and cc @tester', 'human');
  await answerTurn('other', '@tester look at this');
  await new Promise((resolve) => setImmediate(resolve));
  await answerTurn('tester');
  const rows = callers();
  console.log('RELAY', JSON.stringify(rows), 'procs=', procsList().length);
  assert.equal(rows.length, 2);
  assert.equal(rows[0].caller, 'group');
  assert.equal(rows[1].caller, 'group', 'an @ relayed by another agent is still a group wake');
  assert.equal(rows[1].agent, 'tester');
});

test('a meeting turn (deliverTo with meeting caller) records caller meeting', async (t) => {
  const { manager, answerTurn, callers } = harness(t);
  const identity = buildIdentity(manager.list());
  const hub = { post: (m) => m.sender, broadcast: () => {} };
  const dispatcher = createDispatcher({
    manager, identity, hub,
    workspace: new WorkspaceRules(manager.list()),
    config: { remoteBridge: { reconnectWaitMs: 10 }, workspaces: [] },
  });
  t.after(() => dispatcher.detach());

  const delivery = dispatcher.deliverTo('tester', '[meeting m1] your turn', { source: 'meeting:m1', caller: 'meeting' });
  await answerTurn('tester');
  await delivery;
  const rows = callers();
  assert.equal(rows.length, 1);
  assert.equal(rows[0].caller, 'meeting');
  assert.equal(rows[0].source, 'meeting:m1', 'source keeps its old value');
});
