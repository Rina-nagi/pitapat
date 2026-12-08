'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { EventEmitter } = require('node:events');
const { open } = require('../src/db');
const { ensure } = require('../src/lib/schema-metadata');
const { normalizeAgent } = require('../src/config');
const { createRosterStore } = require('../src/lib/roster-store');
const { createSideWindows } = require('../src/lib/side-window');
const { createSideQueue } = require('../src/lib/side-queue');
const { createSideThreads } = require('../src/lib/side-threads');
const { createSideCollectOnMerge } = require('../src/lib/side-collect-on-merge');
const { createWindowOpening } = require('../src/lib/window-opening');
const { buildIdentity } = require('../src/lib/identity');
const bus = require('../src/lib/event-bus');
const { homeThreadName } = require('./home-thread-url.cjs');


// The report wiring is mandatory now: every construction hands the extras
// over. resolve() without a window turns any collect report into a no-op log.
function reportDeps(overrides = {}) {
  return {
    mainAgent: { resolve: () => ({ workspace: 'nowhere', window: null, problem: 'missing' }) },
    rosterStore: { roster: [], workspaces: [], commitRoster() { throw new Error('no roster writes expected'); } },
    identity: { sameMouse: () => false, normalizeAgentId: name => name },
    logbook: { append() {} },
    queue: { onWaiting() {}, waitingIn: () => 0 },
    ...overrides,
  };
}

const doneTimeline = JSON.stringify([{ from: 'accepted', status: 'closed' }]);
const cancelledTimeline = JSON.stringify([{ from: 'auditing', status: 'closed', cancelled: true }]);
const tick = () => new Promise((resolve) => setImmediate(resolve));

async function settle() {
  await tick();
  await tick();
}

function card(overrides = {}) {
  return {
    type: 'order_card', order_id: 'APP-1', from_status: 'auditing',
    to_status: 'pending_restart', ...overrides,
  };
}

function rig({ rows = null, orders = null, homeOrder = false } = {}) {
  const manager = Object.assign(new EventEmitter(), { get: () => null });
  const sideRows = rows || [
    { id: 'side-a', workspace: 'seat-a', side: { parentThread: 'line', collected: false } },
  ];
  const idle = new Map(sideRows.map((row) => [row.id, true]));
  const orderRows = new Map(Object.entries(orders || {
    'APP-1': { id: 'APP-1', thread: 'line', status: 'pending_restart', timeline: '[]' },
    'APP-2': { id: 'APP-2', thread: 'line', status: 'pending_restart', timeline: '[]' },
  }));
  let lineRows = [...orderRows.values()].map(({ id, status }) => ({ id, status }));
  let orderError = null;
  let lineError = null;
  let lineHook = null;
  let orderReads = 0;
  let lineReads = 0;
  const collects = [];
  const collectErrors = new Map();
  let collectPersists = true;
  const logs = [];
  const sides = {
    list: () => sideRows.map((row) => ({ ...row, side: row.side })),
    isIdleNow: (id) => idle.get(id) === true,
    async collect(id) {
      collects.push(id);
      if (collectErrors.has(id)) throw collectErrors.get(id);
      const row = sideRows.find((item) => item.id === id);
      if (row && idle.get(id) === true && collectPersists) row.side = { ...row.side, collected: true };
    },
    threads: {
      ...(homeOrder ? { homeBridge: { config: { kind: 'external' } } } : {}),
      async getThread() { return { owner: 'unknown' }; },
      async orderRow(id) {
        orderReads += 1;
        if (orderError) throw orderError;
        const row = orderRows.get(id);
        if (!row) throw new Error('order not found');
        return row;
      },
      async threadOrders() {
        lineReads += 1;
        if (lineError) throw lineError;
        if (lineHook) await lineHook();
        return lineRows;
      },
    },
  };
  createSideCollectOnMerge({ manager, sides, say: (text) => logs.push(text), ...reportDeps() });
  return {
    manager, sides, sideRows, idle, orderRows, collects, logs,
    reads: () => ({ order: orderReads, line: lineReads }),
    setLineRows(value) { lineRows = value; },
    setOrderError(value) { orderError = value; },
    setLineError(value) { lineError = value; },
    setLineHook(value) { lineHook = value; },
    setCollectError(id, value) { collectErrors.set(id, value); },
    setCollectPersists(value) { collectPersists = value; },
  };
}

async function emit(h, event = card()) {
  h.manager.emit('order-card', event);
  await settle();
}

test('only a newly landed, non-cancelled order card starts merge collection', async () => {
  for (const event of [
    card({ to_status: 'in_progress' }),
    card({ from_status: 'pending_restart', to_status: 'closed' }),
    card({ from_status: 'auditing', to_status: 'accepted' }),
  ]) {
    const h = rig();
    await emit(h, event);
    assert.deepEqual(h.collects, []);
    assert.deepEqual(h.reads(), { order: 0, line: 0 });
  }

  const cancelled = rig({ orders: {
    'APP-1': { id: 'APP-1', thread: 'line', status: 'closed', timeline: cancelledTimeline },
  } });
  await emit(cancelled, card({ to_status: 'closed' }));
  assert.deepEqual(cancelled.collects, []);
  assert.deepEqual(cancelled.reads(), { order: 1, line: 0 });

  const completed = rig({ orders: {
    'APP-1': { id: 'APP-1', thread: 'line', status: 'closed', timeline: doneTimeline },
  } });
  await emit(completed, card({ from_status: 'accepted', to_status: 'closed' }));
  assert.deepEqual(completed.collects, ['side-a']);
});

test('an idle side waits for every order on the line, then the next landing card collects it', async () => {
  const h = rig();
  h.setLineRows([
    { id: 'APP-1', status: 'pending_restart' },
    { id: 'APP-2', status: 'draft' },
  ]);
  await emit(h);
  assert.deepEqual(h.collects, []);
  assert.equal(h.sideRows[0].side.collected, false);

  h.orderRows.set('APP-2', { id: 'APP-2', thread: 'line', status: 'accepted', timeline: '[]' });
  h.setLineRows([
    { id: 'APP-1', status: 'pending_restart' },
    { id: 'APP-2', status: 'accepted' },
  ]);
  await emit(h, card({ order_id: 'APP-2', from_status: 'auditing', to_status: 'accepted' }));
  assert.deepEqual(h.collects, []);
  await emit(h);
  assert.deepEqual(h.collects, [], 'an approved but unmerged peer order keeps the side alive');

  h.orderRows.set('APP-2', { id: 'APP-2', thread: 'line', status: 'closed', timeline: doneTimeline });
  h.setLineRows([{ id: 'APP-1', status: 'pending_restart' }, { id: 'APP-2', status: 'closed' }]);
  await emit(h, card({ order_id: 'APP-2', from_status: 'accepted', to_status: 'closed' }));
  assert.deepEqual(h.collects, ['side-a']);
  assert.equal(h.sideRows[0].side.collected, true);
});

test('the home bridge still collects on its accepted card', async () => {
  const h = rig({ homeOrder: true, orders: {
    'APP-1': { id: 'APP-1', thread: 'line', status: 'accepted' },
  } });
  await emit(h, card({ from_status: 'submitted', to_status: 'accepted' }));
  assert.deepEqual(h.collects, ['side-a']);
});

test('a busy side is marked without reading the line and collects only after a truly idle state', async () => {
  const h = rig();
  h.idle.set('side-a', false);
  await emit(h);
  assert.deepEqual(h.collects, []);
  assert.deepEqual(h.reads(), { order: 1, line: 0 });

  h.manager.emit('state', { agent: 'side-a', state: 'idle' });
  await settle();
  assert.deepEqual(h.collects, [], 'an idle label alone does not bypass isIdleNow');
  assert.equal(h.reads().line, 0);

  h.idle.set('side-a', true);
  h.manager.emit('state', { agent: 'side-a', state: 'idle' });
  await settle();
  assert.deepEqual(h.collects, ['side-a']);
  assert.equal(h.reads().line, 1, 'the line is read at the idle edge');
});

test('order and line read failures never collect, and clear an idle mark', async () => {
  const orderFailure = rig();
  orderFailure.setOrderError(new Error('order down'));
  await emit(orderFailure);
  assert.deepEqual(orderFailure.collects, []);
  assert.match(orderFailure.logs[0], /读单 APP-1 失败/);

  const lineFailure = rig({ rows: [
    { id: 'side-a', workspace: 'seat-a', side: { parentThread: 'line', collected: false } },
    { id: 'side-b', workspace: 'seat-b', side: { parentThread: 'line', collected: false } },
  ] });
  lineFailure.idle.set('side-a', false);
  lineFailure.idle.set('side-b', false);
  await emit(lineFailure);
  lineFailure.setLineError(new Error('line down'));
  lineFailure.idle.set('side-a', true);
  lineFailure.manager.emit('state', { agent: 'side-a', state: 'idle' });
  await settle();
  assert.deepEqual(lineFailure.collects, []);
  assert.match(lineFailure.logs.at(-1), /读线「line」失败/);
  lineFailure.setLineError(null);
  lineFailure.idle.set('side-b', true);
  lineFailure.manager.emit('state', { agent: 'side-b', state: 'idle' });
  await settle();
  assert.deepEqual(lineFailure.collects, ['side-b'], 'another window on the line keeps its own mark');
  assert.equal(lineFailure.sideRows[1].side.collected, true);
  lineFailure.manager.emit('state', { agent: 'side-a', state: 'idle' });
  await settle();
  assert.deepEqual(lineFailure.collects, ['side-b'], 'the failed reader consumed its own mark');
  assert.equal(lineFailure.sideRows[0].side.collected, false);
});

test('an order read failure leaves existing marks alone and never marks an unrelated busy side', async () => {
  const marked = rig();
  marked.idle.set('side-a', false);
  await emit(marked);
  marked.setOrderError(new Error('order down'));
  await emit(marked, card({ order_id: 'APP-2' }));
  assert.match(marked.logs.at(-1), /读单 APP-2 失败/);
  marked.setOrderError(null);
  marked.idle.set('side-a', true);
  marked.manager.emit('state', { agent: 'side-a', state: 'idle' });
  await settle();
  assert.deepEqual(marked.collects, ['side-a'], 'the earlier known-line mark remains usable');

  const unrelated = rig();
  unrelated.idle.set('side-a', false);
  unrelated.setOrderError(new Error('order down'));
  await emit(unrelated);
  unrelated.setOrderError(null);
  unrelated.idle.set('side-a', true);
  unrelated.manager.emit('state', { agent: 'side-a', state: 'idle' });
  await settle();
  assert.deepEqual(unrelated.collects, []);
  assert.equal(unrelated.reads().line, 0, 'a failed unknown-line card creates no mark');
});

test('unreadable external order replies log one diagnostic and never collect', async () => {
  for (const [name, response, event] of [
    ['shape', { unexpected: true }, card()],
    ['closed timeline', { id: 'APP-1', thread: 'line', status: 'closed', timeline: '{' }, card({ to_status: 'closed' })],
  ]) {
    const manager = new EventEmitter();
    const logs = [];
    const collects = [];
    const threads = createSideThreads({
      store: null,
      homeBridge: { requestData: async () => response },
      createThread: () => ({ ok: false }),
    });
    createSideCollectOnMerge({
      manager,
      sides: {
        list: () => [{ id: 'side-a', workspace: 'seat-a', side: { parentThread: 'line', collected: false } }],
        isIdleNow: () => true,
        collect: async (id) => collects.push(id),
        threads,
      },
      say: (text) => logs.push(text),
      ...reportDeps(),
    });
    manager.emit('order-card', event);
    await settle();
    assert.deepEqual(collects, [], name);
    assert.equal(logs.length, 1, name);
    assert.match(logs[0], /读单 APP-1 回话读不懂，不收/, name);
  }
});

test('a marked side clears its mark when the idle read still finds unfinished work', async () => {
  const h = rig();
  h.idle.set('side-a', false);
  await emit(h);
  h.setLineRows([{ id: 'APP-1', status: 'draft' }]);
  h.idle.set('side-a', true);
  h.manager.emit('state', { agent: 'side-a', state: 'idle' });
  await settle();
  assert.deepEqual(h.collects, []);
  h.setLineRows([{ id: 'APP-1', status: 'pending_restart' }]);
  h.manager.emit('state', { agent: 'side-a', state: 'idle' });
  await settle();
  assert.deepEqual(h.collects, [], 'unfinished work consumed the one pending mark');
  assert.equal(h.reads().line, 1);
});

test('empty lines, non-idle state events, and incomplete collects keep their distinct boundaries', async () => {
  const empty = rig();
  empty.setLineRows([]);
  await emit(empty);
  assert.deepEqual(empty.collects, []);

  const state = rig();
  state.idle.set('side-a', false);
  await emit(state);
  state.idle.set('side-a', true);
  state.manager.emit('state', { agent: 'side-a', state: 'busy' });
  await settle();
  assert.deepEqual(state.collects, []);
  assert.equal(state.reads().line, 0);
  state.manager.emit('state', { agent: 'side-a', state: 'idle' });
  await settle();
  assert.deepEqual(state.collects, ['side-a']);

  const incomplete = rig();
  incomplete.setCollectPersists(false);
  await emit(incomplete);
  assert.deepEqual(incomplete.collects, ['side-a']);
  assert.equal(incomplete.sides.list()[0].side.collected, false);
  incomplete.setCollectPersists(true);
  incomplete.manager.emit('state', { agent: 'side-a', state: 'idle' });
  await settle();
  assert.deepEqual(incomplete.collects, ['side-a', 'side-a']);
  assert.equal(incomplete.sides.list()[0].side.collected, true);
});

test('collected sides are ignored and a repeated landed card preserves a busy mark', async () => {
  const collected = rig({ rows: [
    { id: 'side-a', workspace: 'seat-a', side: { parentThread: 'line', collected: true } },
  ] });
  await emit(collected);
  assert.deepEqual(collected.collects, []);
  assert.equal(collected.reads().line, 0);

  const marked = rig();
  marked.idle.set('side-a', false);
  await emit(marked);
  await emit(marked, card({ order_id: 'APP-2' }));
  assert.equal(marked.reads().line, 0);
  marked.idle.set('side-a', true);
  marked.manager.emit('state', { agent: 'side-a', state: 'idle' });
  await settle();
  assert.deepEqual(marked.collects, ['side-a']);
});

test('cancel, close-out, and return cards neither create nor erase busy marks', async () => {
  const cases = [
    ['cancel', card({ to_status: 'closed' }), { id: 'APP-1', thread: 'line', status: 'closed', timeline: cancelledTimeline }],
    ['pending close-out', card({ from_status: 'pending_restart', to_status: 'closed' }), null],
    ['local review passed', card({ from_status: 'auditing', to_status: 'accepted' }), null],
    ['return', card({ from_status: 'pending_restart', to_status: 'in_progress' }), null],
  ];
  for (const [name, event, replacement] of cases) {
    const unmarked = rig();
    if (replacement) unmarked.orderRows.set('APP-1', replacement);
    unmarked.idle.set('side-a', false);
    await emit(unmarked, event);
    unmarked.idle.set('side-a', true);
    unmarked.manager.emit('state', { agent: 'side-a', state: 'idle' });
    await settle();
    assert.deepEqual(unmarked.collects, [], `${name}: no new mark`);

    const marked = rig();
    marked.idle.set('side-a', false);
    await emit(marked);
    if (replacement) marked.orderRows.set('APP-1', replacement);
    await emit(marked, event);
    marked.setLineRows([{ id: 'APP-1', status: 'pending_restart' }]);
    marked.idle.set('side-a', true);
    marked.manager.emit('state', { agent: 'side-a', state: 'idle' });
    await settle();
    assert.deepEqual(marked.collects, ['side-a'], `${name}: existing mark remains`);

    const done = rig({
      rows: [{ id: 'side-a', workspace: 'seat-a', side: { parentThread: 'line', collected: true } }],
      orders: replacement ? { 'APP-1': replacement } : null,
    });
    await emit(done, event);
    assert.deepEqual(done.collects, [], `${name}: collected side stays untouched`);
  }
});

test('if the side becomes busy while the line is read, the mark returns for the next idle edge', async () => {
  const h = rig();
  let first = true;
  h.setLineHook(async () => {
    if (first) {
      first = false;
      h.idle.set('side-a', false);
    }
  });
  await emit(h);
  assert.deepEqual(h.collects, []);
  h.setLineHook(null);
  h.idle.set('side-a', true);
  h.manager.emit('state', { agent: 'side-a', state: 'idle' });
  await settle();
  assert.deepEqual(h.collects, ['side-a']);
  assert.equal(h.reads().line, 2);
});

test('every awake side on the same line participates, across workspaces', async () => {
  const h = rig({ rows: [
    { id: 'side-a', workspace: 'seat-a', side: { parentThread: 'line', collected: false } },
    { id: 'side-b', workspace: 'seat-b', side: { parentThread: 'line', collected: false } },
    { id: 'other', workspace: 'seat-a', side: { parentThread: 'other-line', collected: false } },
  ] });
  h.idle.set('side-b', false);
  await emit(h);
  assert.deepEqual(h.collects, ['side-a']);
  assert.equal(h.sideRows[1].side.collected, false);
  assert.equal(h.sideRows[2].side.collected, false);
  h.idle.set('side-b', true);
  h.manager.emit('state', { agent: 'side-b', state: 'idle' });
  await settle();
  assert.deepEqual(h.collects, ['side-a', 'side-b']);
});

test('manual collection invalidates a busy mark before the side is resumed', async () => {
  const h = rig();
  h.idle.set('side-a', false);
  await emit(h);
  h.sideRows[0].side = { ...h.sideRows[0].side, collected: true };
  h.sideRows[0].side = { ...h.sideRows[0].side, collected: false };
  h.idle.set('side-a', true);
  h.manager.emit('state', { agent: 'side-a', state: 'idle' });
  await settle();
  assert.deepEqual(h.collects, [], 'a mark belongs to the old awake generation, not the resumed side');
});

test('one side collection failure does not stop another workspace', async () => {
  const h = rig({ rows: [
    { id: 'side-a', workspace: 'seat-a', side: { parentThread: 'line', collected: false } },
    { id: 'side-b', workspace: 'seat-b', side: { parentThread: 'line', collected: false } },
  ] });
  h.setCollectError('side-a', new Error('reply failed'));
  await emit(h);
  assert.deepEqual(h.collects.sort(), ['side-a', 'side-b']);
  assert.equal(h.sideRows[1].side.collected, true);
  assert.match(h.logs.at(-1), /处理窗口 side-a 失败/);
});

function realRig(t, {
  secondSide = false, queue = false, holdSideA = false, resumeReadGate = false, pending = null, reportToMain = false,
  collectTimeoutMs = null, seatLimit = null,
} = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'side-collect-merge-'));
  const workspaces = [
    { id: 'seat-a', displayName: 'A', workDir: path.join(dir, 'a'), ...(seatLimit && { sideLimit: seatLimit }) },
    { id: 'seat-b', displayName: 'B', workDir: path.join(dir, 'b') },
  ];
  const raw = [
    reportToMain
      ? { id: 'main-a', displayName: '甲', workspace: 'seat-a', transport: 'local', runner: 'pi' }
      : { id: 'main-a', displayName: '甲', workspace: 'seat-a', transport: 'terminal', terminal: { adapter: 'none' } },
    { id: 'side-a', displayName: '甲 · line', workspace: 'seat-a', transport: 'terminal', terminal: { adapter: 'none' },
      side: { parent: 'main-a', branch: 'branch-a', parentThread: 'line', collected: false, resume: 'session' } },
  ];
  if (secondSide) raw.push(
    { id: 'main-b', displayName: '乙', workspace: 'seat-b', transport: 'terminal', terminal: { adapter: 'none' } },
    { id: 'side-b', displayName: '乙 · line', workspace: 'seat-b', transport: 'terminal', terminal: { adapter: 'none' },
      side: { parent: 'main-b', branch: 'branch-b', parentThread: 'line', collected: false, resume: 'session' } },
  );
  fs.writeFileSync(path.join(dir, 'agents.json'), JSON.stringify({ workspaces, agents: raw }));
  const registry = new Map(raw.map((row) => [row.id, normalizeAgent(row, workspaces)]));
  const runtimes = new Map([...registry].filter(([id]) => id.startsWith('side-')).map(([id]) => [id, {
    state: 'idle', proc: {}, currentJob: null, backgroundTaskCount: () => 0,
    _backgroundWakePending: false, _backgroundTurn: null, _claudeFollowupsPending: [],
    status: () => ({ context: { tokens: 0 }, compactions: 0 }),
    stop() { this.state = 'stopped'; this.proc = null; },
  }]));
  const sent = [];
  let releaseSideA = () => {};
  const sideAGate = holdSideA ? new Promise((resolve) => { releaseSideA = resolve; }) : Promise.resolve();
  const manager = Object.assign(new EventEmitter(), {
    get: (id) => registry.get(id) || null,
    list: () => [...registry.values()],
    runtime: (id) => runtimes.get(id) || null,
    rename(id, config) { if (!registry.has(id)) return false; registry.set(id, config); return true; },
    async sendBackgroundMessage(id, message, options) {
      sent.push({ id, message, options });
      if (id === 'side-a') await sideAGate;
      return { text: '' };
    },
  });
  const store = open(path.join(dir, 'test.db'));
  ensure(store.db);
  store.thread.create.run('line', 'owner', 'building', 'public', 'main', '', '', null, '', '', null, '');
  store.thread.create.run('branch-a', 'owner', 'building', 'public', 'branch', '', '', null, '', 'line', null, '甲 · line');
  if (secondSide) store.thread.create.run('branch-b', 'owner', 'building', 'public', 'branch', '', '', null, '', 'line', null, '乙 · line');
  store.order.create.run({
    id: 'APP-1', project_id: null, title: 'landed', description: null,
    status: 'pending_restart', assignee: 'seat-a', repo: null, created_by: 'owner', timeline: '[]',
  });
  store.db.prepare('UPDATE work_orders SET thread=? WHERE id=?').run('line', 'APP-1');
  let resumeReadHeld = false;
  let releaseResumeRead = () => {};
  let signalResumeRead = () => {};
  const resumeReadStarted = new Promise((resolve) => { signalResumeRead = resolve; });
  let resumeReadWait = Promise.resolve();
  const homeBridge = resumeReadGate || pending ? {
    threadProtocol: new (require('../src/lib/HomeThreadProtocol'))('external'),
    ...(pending ? { delivery: { hasPending: (id) => pending.has(id) } } : {}),
    async requestData(method, url, body) {
      if (method === 'get' && url === '/api/orders?brief=1&thread=line') {
        return store.db.prepare('SELECT id,status,title,assignee,thread,timeline FROM work_orders').all();
      }
      if (method === 'get' && url.startsWith('/api/orders/')) {
        return store.order.getById.get(decodeURIComponent(url.slice('/api/orders/'.length)));
      }
      if (url.startsWith('/api/threads/')) {
        const name = homeThreadName(url);
        if (method === 'get') {
          if (resumeReadHeld && name === 'branch-a') {
            signalResumeRead();
            await resumeReadWait;
          }
          return store.thread.get.get(name);
        }
        if (method === 'patch') {
          store.db.prepare('UPDATE threads SET holder=? WHERE name=?').run(body.holder, name);
          return { ok: true };
        }
      }
      throw new Error(`unexpected home request: ${method} ${url}`);
    },
  } : null;
  function holdResumeRead() {
    resumeReadHeld = true;
    resumeReadWait = new Promise((resolve) => {
      releaseResumeRead = () => {
        resumeReadHeld = false;
        resolve();
      };
    });
  }
  const rosterStore = createRosterStore({
    manager, identity: { replace() {} }, workspace: { refresh() {} },
    config: { workspaces }, roster: raw, agentsFile: path.join(dir, 'agents.json'),
  });
  let sideQueue = null;
  const opened = [];
  const sides = createSideWindows({
    manager, rosterStore, store, homeBridge, logbook: { append: () => {} },
    onCollect: (id, workspace) => sideQueue?.onCollected(id, workspace),
    ...(collectTimeoutMs ? { collectTimeoutMs } : {}),
  });
  if (queue) {
    sideQueue = createSideQueue({
      sides, rosterStore,
      openings: { async openSide(entry) { opened.push(entry); return { ok: true, status: 201, id: 'side-next' }; } },
    });
  }
  createSideCollectOnMerge({ manager, sides, ...reportDeps(reportToMain ? {
    mainAgent: { resolve: () => ({ workspace: 'seat-a', window: 'main-a', problem: null }) },
    rosterStore,
  } : {}), ...(sideQueue ? { queue: sideQueue } : {}) });
  t.after(async () => {
    releaseSideA();
    releaseResumeRead();
    await settleReal();
    store.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  return {
    manager, sides, runtimes, sent, rosterStore, store, queue: sideQueue, opened,
    releaseSideA, holdResumeRead, releaseResumeRead: () => releaseResumeRead(), resumeReadStarted,
  };
}

async function settleReal() {
  for (let i = 0; i < 8; i += 1) await tick();
}

test('the real side-window collect path sends the shared message and frees the queued seat', async (t) => {
  const h = realRig(t, { queue: true });
  h.queue.enqueueRequest({ workspace: 'seat-a', parentId: 'main-a', thread: 'next-line', branch: 'next-branch' });
  assert.equal(h.queue.queued().length, 1);
  h.manager.emit('order-card', card());
  await settleReal();
  const side = h.sides.list().find((row) => row.id === 'side-a');
  assert.equal(side.side.collected, true);
  assert.equal(h.sent.length, 1);
  assert.match(h.sent[0].message, /APP-1/);
  assert.match(h.sent[0].message, /thread_log/);
  assert.doesNotMatch(h.sent[0].message, /你闲满一小时/);
  assert.equal(h.queue.queued().length, 0);
  assert.equal(h.opened.length, 1);
});

test('a window waiting for a seat collects an idle side whose line already landed, with no new card', async (t) => {
  const h = realRig(t, { queue: true, seatLimit: 1 });
  h.queue.enqueueRequest({ workspace: 'seat-a', parentId: 'main-a', thread: 'next-line', branch: 'next-branch' });
  await settleReal();
  const side = h.sides.list().find((row) => row.id === 'side-a');
  assert.equal(side.side.collected, true);
  assert.equal(h.queue.queued().length, 0);
  assert.equal(h.opened.length, 1);
  assert.equal(h.opened[0].thread, 'next-line');
});

test('a merge while the home bridge still holds a message for the side waits until it is delivered', async (t) => {
  const pending = new Set(['side-a']);
  const h = realRig(t, { pending });
  h.manager.emit('order-card', card());
  await settleReal();
  assert.equal(h.sides.list().find((row) => row.id === 'side-a').side.collected, false,
    'a message waiting to reach the side keeps it open');
  assert.equal(h.sent.length, 0);
  pending.delete('side-a');
  h.manager.emit('state', { agent: 'side-a', state: 'idle' });
  await settleReal();
  assert.equal(h.sides.list().find((row) => row.id === 'side-a').side.collected, true);
  assert.equal(h.sent.length, 1, 'collected once, after the message went in');
});

test('a home message that arrives while the side writes its note keeps it open; the next idle collects once', async (t) => {
  const pending = new Set();
  const h = realRig(t, { holdSideA: true, pending, queue: true, reportToMain: true });
  h.queue.enqueueRequest({ workspace: 'seat-a', parentId: 'main-a', thread: 'next-line', branch: 'next-branch' });
  const sideA = () => h.sides.list().find((row) => row.id === 'side-a');
  const notes = () => h.sent.filter((m) => m.id === 'side-a');
  const reports = () => h.sent.filter((m) => m.id === 'main-a' && m.options?.caller === 'side-collect-report');
  const settleLong = async () => { for (let i = 0; i < 40; i += 1) await tick(); };
  const phases = [];
  h.manager.on('side:collect', ({ agent, phase }) => { if (agent === 'side-a') phases.push(phase); });
  h.manager.emit('order-card', card());
  await settleReal();
  assert.equal(notes().length, 1, 'nothing was waiting at the merge: the collect note went out');
  pending.add('side-a');
  h.releaseSideA();
  await settleLong();
  assert.equal(sideA().side.collected, false, 'the message that came in during the note keeps it open');
  assert.equal(h.runtimes.get('side-a').state, 'idle', 'the process was not stopped');
  assert.equal(h.opened.length, 0, 'no queued seat is handed out');
  assert.equal(reports().length, 0, 'no collect report goes to the main window');
  assert.deepEqual(phases, ['start', 'end'], 'the skipped collect still fires start and end once each');

  pending.delete('side-a');
  h.manager.emit('state', { agent: 'side-a', state: 'idle' });
  await settleLong();
  assert.equal(sideA().side.collected, true, 'the merge mark collects it on the next idle');
  assert.equal(notes().length, 2, 'once, with a fresh note');
  assert.equal(h.opened.length, 1);
  assert.equal(reports().length, 1, 'the main window gets exactly one collect report');
  const [report] = reports();
  assert.match(report.message, /分支「branch-a」，主线「line」/, 'the report names this line');
  assert.match(report.message, /APP-1｜landed/, 'the report carries the order that landed');
  assert.deepEqual(sideA().side.reported?.orders, ['APP-1'], 'the batch is marked reported on the roster');
});

test('a merge whose collect note times out with the turn still running keeps the side; the next idle collects once', async (t) => {
  const h = realRig(t, { holdSideA: true, queue: true, reportToMain: true, collectTimeoutMs: 60 });
  h.queue.enqueueRequest({ workspace: 'seat-a', parentId: 'main-a', thread: 'next-line', branch: 'next-branch' });
  const sideA = () => h.sides.list().find((row) => row.id === 'side-a');
  const notes = () => h.sent.filter((m) => m.id === 'side-a');
  const reports = () => h.sent.filter((m) => m.id === 'main-a' && m.options?.caller === 'side-collect-report');
  const settleLong = async () => { for (let i = 0; i < 40; i += 1) await tick(); };
  const runtime = h.runtimes.get('side-a');
  h.manager.emit('order-card', card());
  await settleReal();
  assert.equal(notes().length, 1, 'the collect note went out');
  Object.assign(runtime, { state: 'busy', currentJob: { text: 'the collect note' } });
  await new Promise((resolve) => setTimeout(resolve, 200));
  await settleLong();
  assert.equal(sideA().side.collected, false, 'a turn still running at the timeout keeps the side');
  assert.equal(runtime.state, 'busy', 'the running turn was not stopped');
  assert.equal(reports().length, 0, 'no collect report goes to the main window');
  assert.equal(h.opened.length, 0, 'no queued seat is handed out');

  Object.assign(runtime, { state: 'idle', currentJob: null });
  h.releaseSideA();
  h.manager.emit('state', { agent: 'side-a', state: 'idle' });
  await settleLong();
  assert.equal(sideA().side.collected, true, 'the merge mark collects it on the next idle');
  assert.equal(notes().length, 2, 'once, with a fresh note');
  assert.equal(reports().length, 1, 'the main window gets exactly one collect report');
  assert.equal(h.opened.length, 1);
});

test('an order opened on the thread while the side writes its note keeps it open, and the next idle leaves it open', async (t) => {
  const h = realRig(t, { holdSideA: true, reportToMain: true });
  const sideA = () => h.sides.list().find((row) => row.id === 'side-a');
  const notes = () => h.sent.filter((m) => m.id === 'side-a');
  const reports = () => h.sent.filter((m) => m.id === 'main-a' && m.options?.caller === 'side-collect-report');
  const settleLong = async () => { for (let i = 0; i < 40; i += 1) await tick(); };
  h.manager.emit('order-card', card());
  await settleReal();
  assert.equal(notes().length, 1, 'every order had landed at the merge: the collect note went out');
  h.store.order.create.run({
    id: 'APP-2', project_id: null, title: 'opened during the note', description: null,
    status: 'in_progress', assignee: 'seat-a', repo: null, created_by: 'owner', timeline: '[]',
  });
  h.store.db.prepare('UPDATE work_orders SET thread=? WHERE id=?').run('line', 'APP-2');
  h.releaseSideA();
  await settleLong();
  assert.equal(sideA().side.collected, false, 'the order that appeared during the note keeps the side');
  assert.equal(h.runtimes.get('side-a').state, 'idle', 'the process was not stopped');
  assert.equal(reports().length, 0, 'no collect report goes to the main window');

  h.manager.emit('state', { agent: 'side-a', state: 'idle' });
  await settleLong();
  assert.equal(sideA().side.collected, false, 'the new order has not landed: the next idle does not collect');
  assert.equal(notes().length, 1, 'no second collect note');
});

test('an idle side starts collecting while another workspace is still waiting for its reply', async (t) => {
  const h = realRig(t, { secondSide: true, holdSideA: true });
  h.manager.emit('order-card', card());
  await settleReal();
  assert.deepEqual(h.sent.map(({ id }) => id).sort(), ['side-a', 'side-b']);
  assert.equal(h.sides.list().find((row) => row.id === 'side-a').side.collected, false);
  assert.equal(h.sides.list().find((row) => row.id === 'side-b').side.collected, true);
  h.releaseSideA();
  await settleReal();
  assert.equal(h.sides.list().find((row) => row.id === 'side-a').side.collected, true);
});

test('a busy side keeps its mark and collects at idle while another workspace still waits', async (t) => {
  const h = realRig(t, { secondSide: true, holdSideA: true });
  h.runtimes.get('side-b').state = 'busy';
  h.manager.emit('order-card', card());
  await settleReal();
  assert.deepEqual(h.sent.map(({ id }) => id), ['side-a']);
  h.runtimes.get('side-b').state = 'idle';
  h.manager.emit('state', { agent: 'side-b', state: 'idle' });
  await settleReal();
  assert.deepEqual(h.sent.map(({ id }) => id).sort(), ['side-a', 'side-b']);
  assert.equal(h.sides.list().find((row) => row.id === 'side-b').side.collected, true);
  h.releaseSideA();
  await settleReal();
  assert.equal(h.sides.list().find((row) => row.id === 'side-a').side.collected, true);
});

test('cards arriving during a real collect never send a second collect message', async (t) => {
  const h = realRig(t, { holdSideA: true });
  h.manager.emit('order-card', card());
  await settleReal();
  assert.equal(h.sent.length, 1);

  h.manager.emit('order-card', card({ order_id: 'APP-1' }));
  h.manager.emit('order-card', card({ from_status: 'pending_restart', to_status: 'closed' }));
  h.manager.emit('order-card', card({ from_status: 'auditing', to_status: 'accepted' }));
  h.manager.emit('order-card', card({ from_status: 'pending_restart', to_status: 'in_progress' }));
  h.store.db.prepare('UPDATE work_orders SET status=?, timeline=? WHERE id=?')
    .run('closed', cancelledTimeline, 'APP-1');
  h.manager.emit('order-card', card({ to_status: 'closed' }));
  await settleReal();
  assert.equal(h.sent.length, 1);

  h.releaseSideA();
  await settleReal();
  assert.equal(h.sides.list()[0].side.collected, true);
});

test('a real manual collect invalidates its mark and resume hides the collected generation', async (t) => {
  const h = realRig(t, { resumeReadGate: true });
  h.runtimes.get('side-a').state = 'busy';
  h.manager.emit('order-card', card());
  await settleReal();
  assert.equal(h.sent.length, 0);

  h.runtimes.get('side-a').state = 'idle';
  await h.sides.collect('side-a');
  assert.equal(h.sides.list()[0].side.collected, true);
  assert.equal(h.sent.length, 1);

  h.holdResumeRead();
  const resuming = h.sides.resume({ id: 'side-a', orderRefs: [] });
  const resumePhase = await Promise.race([
    h.resumeReadStarted.then(() => 'reading'),
    resuming.then((result) => `settled:${JSON.stringify(result)}`),
  ]);
  assert.equal(resumePhase, 'reading');
  h.manager.emit('order-card', card({ from_status: 'in_progress', to_status: 'pending_restart' }));
  await settleReal();
  assert.equal(h.sides.list()[0].side.collected, true);
  assert.equal(h.sent.length, 1, 'a landing card cannot act during resume');

  h.releaseResumeRead();
  const resumed = await resuming;
  assert.equal(resumed.ok, true);
  assert.equal(h.sides.list()[0].side.collected, false);
  const sentAfterResume = h.sent.length;

  h.manager.emit('state', { agent: 'side-a', state: 'idle' });
  await settleReal();
  assert.equal(h.sides.list()[0].side.collected, false);
  assert.equal(h.sent.length, sentAfterResume, 'the pre-collect mark cannot act in the resumed generation');

  h.manager.emit('order-card', card({ from_status: 'in_progress', to_status: 'pending_restart' }));
  await settleReal();
  assert.equal(h.sides.list()[0].side.collected, true);
  assert.equal(h.sent.length, sentAfterResume + 1);
});

test('the collect report wiring is mandatory: a missing extra throws', () => {
  const manager = new EventEmitter();
  const sides = { list: () => [], isIdleNow: () => true, collect: async () => {}, threads: {} };
  for (const missing of ['mainAgent', 'rosterStore', 'identity', 'queue']) {
    assert.throws(
      () => createSideCollectOnMerge({ manager, sides, say: () => {}, ...reportDeps({ [missing]: null }) }),
      new RegExp(`${missing} is required`),
      `dropping ${missing} must fail construction — production and tests share one required input set`);
  }
});

test('report lines log in the collect kind (side-window), not the dispatch kind', async () => {
  const appended = [];
  const manager = new EventEmitter();
  manager.get = () => null;
  const sides = { list: () => [], isIdleNow: () => true, collect: async () => {},
    threads: { threadOrders: async () => [], getThread: async () => null } };
  createSideCollectOnMerge({ manager, sides, say: () => {},
    ...reportDeps({ logbook: { append: (entry, opts) => appended.push({ entry, opts }) } }) });
  // A collected side whose main agent resolves to nothing: the report writes
  // one logbook line via the collect category.
  manager.get = () => ({ id: 'side-1', displayName: 'S', workspace: 'ws',
    side: { parent: 'x', branch: 'b', parentThread: 'p', collected: true } });
  manager.emit('side:collect', { agent: 'side-1', phase: 'end' });
  await settle();

  assert.equal(appended.length, 1);
  assert.equal(appended[0].entry.kind, 'side-window');
  assert.equal(appended[0].entry.level, 'info');
  assert.deepEqual(appended[0].opts, { mirror: false });
});

const wrapupText = '你派的 APP-1（wrapup）合了。下一步：拉最新主干；依赖变了先装；跑全量并读汇总行，再读改动；用 thread_log 在主线记一笔；要重启才生效；做完重启用 order_restart_done 收这张。手上还有下一张就可以派了。';

function assertGroupWrapup(h) {
  const content = `@a ${wrapupText}`;
  assert.deepEqual(h.posts, [{ role: 'user', content, sender: 'system', extraMeta: { to: ['main-a'], order_id: 'APP-1' } }]);
  assert.deepEqual(h.wakes, [{ content, sender: 'system', caller: 'order:dispatcher-notify', to: ['main-a'] }]);
  assert.equal(h.notices().length, 0, 'the group wake must not also send a direct background notice');
}

function wrapupRig(t, { collected = false, busy = false, home = false, dispatchSide = true,
  dispatcher = 'planner', owner = 'seat-b', full = false, archived = false, unscopedDispatcher = false, resume = 'session' } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'side-wrapup-'));
  const workspaces = ['a', 'b'].map(letter => ({ id: `seat-${letter}`, displayName: letter,
    workDir: path.join(dir, letter), sideLimit: 1,
    homeIdentity: { id: `seat-${letter}`, aliases: letter === 'a' ? ['planner'] : ['线主人'] } }));
  const raw = workspaces.flatMap(space => {
    const letter = space.id.slice(-1);
    const main = { id: `main-${letter}`, displayName: letter, workspace: space.id, transport: 'local', runner: 'pi' };
    const side = { ...main, id: `side-${letter}`, displayName: `${letter} · line`,
      side: { parent: main.id, branch: `branch-${letter}`, parentThread: 'line', collected: letter === 'a' && collected, resume } };
    return letter === 'a' && !dispatchSide ? [main] : [main, side];
  });
  if (unscopedDispatcher) raw.push({ id: 'standalone', displayName: 'standalone',
    transport: 'terminal', terminal: { adapter: 'none' } });
  if (full) raw.push({ ...raw.find(row => row.id === 'side-a'), id: 'other-a', displayName: 'a · other',
    side: { parent: 'main-a', branch: 'other-branch', parentThread: 'other', collected: false, resume: 'session' } });
  const registry = new Map(raw.map(row => [row.id, normalizeAgent(row, workspaces)]));
  const stops = [], sent = [], logs = [], jobs = [], noteGates = new Map();
  const runtimes = new Map(raw.map(row => [row.id, { state: row.side?.collected ? 'stopped' : 'idle',
    proc: row.side?.collected ? null : {}, currentJob: null,
    backgroundTaskCount: () => jobs.filter(job => job.id === row.id).length,
    _backgroundWakePending: false, _backgroundTurn: null, _claudeFollowupsPending: [],
    status: () => ({ context: { tokens: 0 }, compactions: 0 }),
    beginSessionChange: () => null,
    stop() { stops.push(row.id); this.state = 'stopped'; this.proc = null; } }]));
  if (busy) Object.assign(runtimes.get('side-a'), { state: 'busy', currentJob: { text: 'old work' } });
  const manager = Object.assign(new EventEmitter(), {
    get: id => registry.get(id) || null, list: () => [...registry.values()], runtime: id => runtimes.get(id),
    rename(id, cfg) { registry.set(id, cfg); return true; },
    sendBackgroundMessage(id, message, options) {
      sent.push({ id, message, options });
      const rt = runtimes.get(id);
      if (options.caller === 'order:dispatcher-notify') {
        if (!rt.currentJob) rt.currentJob = { text: message };
        rt.state = 'busy'; rt.proc = {};
        return new Promise(resolve => jobs.push({ id, resolve }));
      }
      if (options.caller === 'side-window' && noteGates.has(id)) {
        rt.state = 'busy'; rt.currentJob = { text: 'collect note' };
        return noteGates.get(id).then(() => {
          rt.currentJob = jobs.some(job => job.id === id) ? { text: 'wrapup' } : null;
          rt.state = rt.currentJob ? 'busy' : 'idle';
          return { text: '' };
        });
      }
      if (rt?.state === 'stopped' && options.caller === 'side-window') { rt.state = 'idle'; rt.proc = {}; }
      return Promise.resolve({ text: '' });
    },
  });
  const identity = buildIdentity(manager.list(), workspaces);
  const agentsFile = path.join(dir, 'agents.json');
  fs.writeFileSync(agentsFile, JSON.stringify({ workspaces, agents: raw }));
  const rosterStore = createRosterStore({ manager, identity, workspace: { refresh() {} },
    config: { workspaces }, roster: raw, agentsFile });
  const store = open(path.join(dir, 'test.db'));
  ensure(store.db);
  store.thread.create.run('line', owner, 'building', 'public', 'main', '', '', null, '', '', null, '');
  for (const letter of ['a', 'b']) {
    store.thread.create.run(`branch-${letter}`, `seat-${letter}`, 'building', 'public', 'branch', '', '', null, '', 'line', null, '');
  }
  if (archived) store.db.prepare("UPDATE threads SET archived_at='2026-01-01' WHERE name='line'").run();
  const timeline = dispatcher ? [{ from: 'draft', status: 'assigned', actor: dispatcher }] : [];
  store.order.create.run({ id: 'APP-1', project_id: null, title: 'wrapup', description: null,
    status: 'pending_restart', assignee: 'seat-b', repo: null, created_by: owner, timeline: JSON.stringify(timeline) });
  store.db.prepare("UPDATE work_orders SET thread='line' WHERE id='APP-1'").run();
  const kind = typeof home === 'string' ? home : 'external';
  const homeBridge = home ? { config: { kind }, threadProtocol: new (require('../src/lib/HomeThreadProtocol'))(kind),
    async requestData(method, url, body) {
    if (url === '/api/orders?brief=1&thread=line') return store.db.prepare('SELECT * FROM work_orders').all();
    if (url.startsWith('/api/orders/')) {
      const row = store.order.getById.get(decodeURIComponent(url.slice(12)));
      return kind === 'mousecrew' ? { ...row, timeline: JSON.parse(row.timeline) } : row;
    }
    if (url.startsWith('/api/threads?')) return store.db.prepare("SELECT * FROM threads WHERE kind='branch'").all();
    const name = homeThreadName(url);
    if (method === 'patch') { store.db.prepare('UPDATE threads SET holder=? WHERE name=?').run(body.holder, name); return { ok: true }; }
    return store.thread.get.get(name);
  } } : null;
  const sides = createSideWindows({ manager, rosterStore, store, homeBridge, logbook: { append() {} } });
  const openings = createWindowOpening({ manager, rosterStore, sides, homeBridge, validateConfig: () => null });
  const queue = createSideQueue({ sides, openings, rosterStore });
  openings.setQueue(queue);
  createSideCollectOnMerge({ manager, sides, openings, identity, rosterStore, say: text => logs.push(text),
    mainAgent: { resolve: () => ({ workspace: 'seat-a', window: 'main-a' }) }, logbook: { append() {} }, queue });
  function finish(id = 'side-a') {
    for (let i = jobs.length - 1; i >= 0; i--) if (jobs[i].id === id) jobs.splice(i, 1)[0].resolve({ text: '' });
    Object.assign(runtimes.get(id), { state: 'idle', currentJob: null });
    manager.emit('state', { agent: id, state: 'idle' });
  }
  const posts = [], wakes = [];
  const onPost = event => posts.push(event);
  const onWake = event => wakes.push(event);
  bus.on('group:post', onPost);
  bus.on('group:dispatch_mentions', onWake);
  t.after(() => { bus.off('group:post', onPost); bus.off('group:dispatch_mentions', onWake); });
  const notices = () => sent.filter(item => item.options.caller === 'order:dispatcher-notify');
  const reports = () => sent.filter(item => item.options.caller === 'side-collect-report');
  const row = id => JSON.parse(fs.readFileSync(agentsFile, 'utf8')).agents.find(item => item.id === id);
  t.after(async () => { for (const job of jobs) job.resolve({ text: '' }); await settleReal(); store.close(); fs.rmSync(dir, { recursive: true, force: true }); });
  return { manager, sides, openings, queue, identity, store, runtimes, stops, sent, logs, posts, wakes, notices, reports, row, finish, noteGates };
}

for (const status of ['pending_restart', 'accepted', 'closed']) {
  test(`dispatcher idle side receives wrapup before collection on ${status}`, async t => {
    const home = status === 'accepted';
    const h = wrapupRig(t, { home });
    const from_status = home ? 'auditing' : 'accepted';
    assert.equal(h.identity.workspaceIdOf('planner'), 'seat-a');
    if (status !== 'pending_restart') h.store.db.prepare('UPDATE work_orders SET status=?, timeline=? WHERE id=?')
      .run(status, JSON.stringify([{ from: 'draft', status: 'assigned', actor: 'planner' }, { from: from_status, status }]), 'APP-1');
    await emit(h, card({ from_status, to_status: status, actor: 'gate' }));
    assert.deepEqual(h.notices().map(item => item.id), ['side-a']);
    assert.match(h.notices()[0].message, /你派的 APP-1.*合了.*拉最新主干.*thread_log/);
    assert.equal(h.row('side-a').side.collected, false);
    assert.deepEqual(h.stops, ['side-b'], 'the executor still collects normally');
    assert.equal(h.row('side-b').side.collected, true);
    h.finish(); await settleReal();
    assert.equal(h.row('side-a').side.collected, true);
    assert.deepEqual(h.stops.sort(), ['side-a', 'side-b']);
    if (status !== 'accepted') assert.equal(h.reports().length, 1);
  });
}

test('a busy dispatcher queues wrapup behind existing work without collecting it', async t => {
  const h = wrapupRig(t, { busy: true });
  await emit(h, card({ actor: 'gate' }));
  assert.equal(h.runtimes.get('side-a').currentJob.text, 'old work');
  assert.deepEqual(h.notices().map(item => item.id), ['side-a']);
  assert.equal(h.row('side-a').side.collected, false);
  assert.deepEqual(h.stops, ['side-b']);
  h.manager.emit('state', { agent: 'side-a', state: 'idle' }); await settleReal();
  assert.equal(h.row('side-a').side.collected, false, 'the queued wrapup is not idle');
  h.finish(); await settleReal();
  assert.equal(h.row('side-a').side.collected, true);
  assert.equal(h.reports().length, 1);
});

test('wrapup arriving during the collect note stays queued and prevents stopping', async t => {
  const h = wrapupRig(t);
  let release;
  h.noteGates.set('side-a', new Promise(resolve => { release = resolve; }));
  const collecting = h.sides.collect('side-a');
  await settleReal();
  assert.equal(h.runtimes.get('side-a').currentJob.text, 'collect note');
  await emit(h, card({ actor: 'gate' }));
  assert.deepEqual(h.notices().map(item => item.id), ['side-a']);
  h.noteGates.delete('side-a'); release(); await collecting;
  assert.equal(h.row('side-a').side.collected, false);
  assert.deepEqual(h.stops, ['side-b']);
  assert.equal(h.reports().length, 0);
  h.finish(); await settleReal();
  assert.equal(h.row('side-a').side.collected, true);
  assert.equal(h.reports().length, 1);
});

for (const home of [false, true]) {
  test(`a collected dispatcher resumes through the existing opening path (${home ? 'home' : 'generic'})`, async t => {
    const h = wrapupRig(t, { collected: true, home });
    await emit(h, card({ actor: 'gate' })); await settleReal();
    assert.equal(h.row('side-a').side.collected, false);
    assert.deepEqual(h.notices().map(item => item.id), ['side-a']);
    const resumed = h.sent.filter(item => item.id === 'side-a');
    // 合单通知那句自己带着走接回（C-003）：开场和通知是同一轮，不再先单独一轮开场。
    assert.equal(resumed.length, 1, 'the opening and the notice are one turn');
    assert.match(resumed[0].message, /你回来了/, 'that one turn carries the resume opening');
    assert.match(resumed[0].message, /合了/, 'and the merge notice');
    assert.deepEqual(h.notices()[0].options.orderRefs, undefined, 'a merge notice cannot rename the session');
    assert.deepEqual(h.stops, ['side-b']);
    h.finish(); await settleReal();
    assert.equal(h.row('side-a').side.collected, true);
    assert.equal(h.reports().length, 1);
  });

  test(`a collected dispatcher on a fresh session opens on its own turn before the merge notice (${home ? 'home' : 'generic'})`, async t => {
    const h = wrapupRig(t, { collected: true, home, resume: 'fresh' });
    await emit(h, card({ actor: 'gate' })); await settleReal();
    assert.equal(h.row('side-a').side.collected, false);
    assert.deepEqual(h.notices().map(item => item.id), ['side-a']);
    const resumed = h.sent.filter(item => item.id === 'side-a');
    assert.deepEqual(resumed.map(item => item.options.caller), ['side-window', 'order:dispatcher-notify'],
      'the opening is its own turn, the notice the next');
    assert.equal(resumed[0].options.resumeTrigger, true);
    assert.ok(!resumed[0].message.includes('你派的 APP-1'), 'the opening does not carry the notice');
    assert.ok(resumed[1].message.startsWith('你派的 APP-1（wrapup）合了。'), 'the notice goes as it is');
    assert.ok(!resumed[1].message.includes('你是「'), 'and without the opening');
    assert.deepEqual(h.stops, ['side-b']);
    h.finish(); await settleReal();
    assert.equal(h.row('side-a').side.collected, true);
    assert.equal(h.reports().length, 1);
  });
}

test('a dispatcher already resuming shares that resume and receives wrapup once', async t => {
  const h = wrapupRig(t, { collected: true });
  const read = h.sides.threads.getThread;
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  h.sides.threads.getThread = async name => { if (name === 'branch-a') await gate; return read(name); };
  const resuming = h.sides.resume({ id: 'side-a', orderRefs: [] });
  await emit(h, card({ actor: 'gate' }));
  assert.equal(h.notices().length, 0);
  assert.equal(h.row('side-a').side.collected, true);
  assert.deepEqual(h.stops, ['side-b'], 'a slow dispatcher resume cannot delay executor collection');
  release(); await resuming; await settleReal();
  assert.deepEqual(h.notices().map(item => item.id), ['side-a']);
  assert.equal(h.sent.filter(item => item.id === 'side-a').length, 2,
    'the bare resume this test started sends its own opening; the notice then finds the side awake and adds none');
  assert.equal(h.row('side-a').side.collected, false);
  assert.equal(h.stops.includes('side-a'), false);
  h.finish(); await settleReal();
  assert.equal(h.row('side-a').side.collected, true);
});

for (const [reason, options] of [['full', { full: true }], ['failed', { archived: true }]]) {
  for (const home of [false, true]) {
    test(`a collected dispatcher whose resume is ${reason} immediately reports to its main (${home ? 'home' : 'generic'})`, async t => {
      const h = wrapupRig(t, { collected: true, dispatcher: 'side-a', home, ...options });
      await emit(h, card({ actor: 'gate' })); await settleReal();
      if (home) {
        assert.deepEqual(h.notices().map(item => item.id), ['main-a']);
        assert.equal(h.notices()[0].message, wrapupText);
        assert.deepEqual(h.posts, []);
        assert.deepEqual(h.wakes, []);
      } else assertGroupWrapup(h);
      assert.equal(h.row('side-a').side.collected, true);
      assert.equal(h.stops.includes('side-a'), false);
      assert.equal(h.logs.filter(text => /改送主窗/.test(text)).length, 1);
      assert.match(h.logs.find(text => /改送主窗/.test(text)), reason === 'full' ? /排队/ : /已经归档/);
      assert.equal(h.sent.some(item => item.id === 'main-b' && item.options.caller === 'order:dispatcher-notify'), false);
      if (reason === 'full') {
        const pending = h.queue.has('seat-a', 'line');
        assert.ok(pending, 'the existing opening request remains queued');
        assert.equal(pending.sideId, 'side-a');
        assert.deepEqual(pending.orderRefs, []);
        assert.deepEqual(pending.messages, [], 'the wrapup itself must not wait in the opening queue');
      }
    });
  }
}

for (const home of [false, true]) {
  test(`a dispatcher with no side keeps the ${home ? 'silent home' : 'main window generic'} behavior`, async t => {
    const h = wrapupRig(t, { dispatchSide: false, home });
    await emit(h, card({ actor: 'gate' }));
    if (home) {
      assert.deepEqual(h.notices(), []);
      assert.deepEqual(h.posts, []);
      assert.deepEqual(h.wakes, []);
    } else assertGroupWrapup(h);
    assert.deepEqual(h.stops, ['side-b']);
  });
}

for (const home of [false, true]) {
  test(`a self-built order without an owner side stays silent (${home ? 'home' : 'generic'})`, async t => {
    const h = wrapupRig(t, { dispatcher: null, owner: 'seat-a', dispatchSide: false, home });
    await emit(h, card({ actor: 'gate' })); await settleReal();
    assert.deepEqual(h.notices(), []);
    assert.deepEqual(h.posts, []);
    assert.deepEqual(h.wakes, []);
    assert.equal(h.logs.length, 1);
    assert.match(h.logs[0], /没有派单记录.*线主人.*没有副窗.*不递/);
    assert.deepEqual(h.stops, ['side-b']);
    assert.equal(h.row('side-b').side.collected, true);
  });
}

test('without a dispatcher record the thread owner receives wrapup even when also the executor', async t => {
  const h = wrapupRig(t, { dispatcher: null, owner: 'seat-b' });
  await emit(h, card({ actor: 'gate' }));
  assert.deepEqual(h.notices().map(item => item.id), ['side-b']);
  assert.deepEqual(h.stops, ['side-a']);
  assert.equal(h.row('side-b').side.collected, false);
  h.finish('side-b'); await settleReal();
  assert.equal(h.row('side-b').side.collected, true);
});

for (const [name, fields] of [
  ['unknown dispatcher and owner', { dispatcher: null, owner: 'missing' }],
  ['merger is dispatcher', {}], ['unthreaded', {}], ['cancelled', {}],
]) {
  test(`${name} never sends a threaded wrapup`, async t => {
    const h = wrapupRig(t, fields);
    let event = card({ actor: name === 'merger is dispatcher' ? 'main-a' : 'gate' });
    if (name === 'unthreaded') h.store.db.prepare("UPDATE work_orders SET thread=NULL WHERE id='APP-1'").run();
    if (name === 'cancelled') {
      h.store.db.prepare("UPDATE work_orders SET status='closed',timeline=? WHERE id='APP-1'").run(cancelledTimeline);
      event = card({ to_status: 'closed', actor: 'gate' });
    }
    await emit(h, event); await settleReal();
    assert.equal(h.notices().length, 0);
    assert.deepEqual(h.stops.sort(), ['unthreaded', 'cancelled'].includes(name) ? [] : ['side-a', 'side-b']);
    if (name === 'unknown dispatcher and owner') assert.match(h.logs[0], /认不出/);
  });
}

for (const home of [false, true]) {
  test(`a known dispatcher without a workspace keeps the ${home ? 'silent home' : 'group generic'} behavior`, async t => {
    const h = wrapupRig(t, { dispatcher: 'standalone', unscopedDispatcher: true, home });
    assert.equal(h.identity.workspaceIdOf('standalone'), null);
    await emit(h, card({ actor: 'gate' })); await settleReal();
    assert.deepEqual(h.notices(), []);
    if (home) {
      assert.deepEqual(h.posts, []);
      assert.deepEqual(h.wakes, []);
    } else {
      const content = `@standalone ${wrapupText}`;
      assert.deepEqual(h.posts, [{ role: 'user', content, sender: 'system', extraMeta: { to: ['standalone'], order_id: 'APP-1' } }]);
      assert.deepEqual(h.wakes, [{ content, sender: 'system', caller: 'order:dispatcher-notify', to: ['standalone'] }]);
    }
    assert.deepEqual(h.stops.sort(), ['side-a', 'side-b']);
  });
}

test('an unknown recorded dispatcher never hands wrapup to a known thread owner', async t => {
  const h = wrapupRig(t, { dispatcher: 'remote-dispatcher', owner: 'seat-a', home: true });
  await emit(h, card({ actor: 'gate' })); await settleReal();
  assert.deepEqual(h.notices(), []);
  assert.deepEqual(h.posts, []);
  assert.deepEqual(h.wakes, []);
  assert.equal(h.logs.length, 1);
  assert.match(h.logs[0], /派单方「remote-dispatcher」认不出，不递/);
  assert.deepEqual(h.stops.sort(), ['side-a', 'side-b']);
  assert.equal(h.row('side-a').side.collected, true);
  assert.equal(h.row('side-b').side.collected, true);
});

test('home persists wrapup for a registered dispatcher device even without a local workspace', async t => {
  const h = wrapupRig(t, { dispatcher: 'standalone', unscopedDispatcher: true });
  h.manager.get('standalone').bridged = true;
  await emit(h, card({ actor: 'gate' }));
  const content = `@standalone ${wrapupText}`;
  assert.deepEqual(h.notices(), []);
  assert.deepEqual(h.posts, [{ role: 'user', content, sender: 'system', extraMeta: { to: ['standalone'], order_id: 'APP-1' } }]);
  assert.deepEqual(h.wakes, [{ content, sender: 'system', caller: 'order:dispatcher-notify', to: ['standalone'] }]);
  assert.deepEqual(h.stops.sort(), ['side-a', 'side-b']);
});

for (const dispatchSide of [true, false]) {
  test(`mousecrew member leaves wrapup to home with dispatcher ${dispatchSide ? 'side' : 'main'} and marks only the dispatcher side`, async t => {
    const h = wrapupRig(t, { home: 'mousecrew', dispatchSide, owner: 'seat-b' });
    await emit(h, card({ actor: 'gate' }));
    assert.deepEqual(h.notices(), []);
    assert.deepEqual(h.posts, []);
    assert.deepEqual(h.wakes, []);
    assert.deepEqual(h.stops, ['side-b']);
    if (dispatchSide) {
      assert.equal(h.row('side-a').side.collected, false);
      h.finish(); await settleReal();
      assert.equal(h.row('side-a').side.collected, true, 'the existing idle listener consumes the wrapup marker');
    }
  });
}

test('a later close card does not send wrapup again, and a new order keeps its dispatcher awake', async t => {
  const h = wrapupRig(t);
  await emit(h, card({ actor: 'gate' }));
  await emit(h, card({ from_status: 'pending_restart', to_status: 'closed', actor: 'gate' }));
  assert.deepEqual(h.notices().map(item => item.id), ['side-a']);
  h.store.order.create.run({ id: 'APP-2', project_id: null, title: 'next', description: null,
    status: 'assigned', assignee: 'seat-b', repo: null, created_by: 'seat-a', timeline: '[]' });
  h.store.db.prepare("UPDATE work_orders SET thread='line' WHERE id='APP-2'").run();
  h.finish(); await settleReal();
  assert.equal(h.row('side-a').side.collected, false);
  assert.equal(h.stops.includes('side-a'), false);
  assert.equal(h.reports().length, 0);
});
