const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const bus = require('../src/lib/event-bus');
const { open } = require('../src/db');
const { GroupHub } = require('../src/lib/group-hub');
const { buildIdentity } = require('../src/lib/identity');
const { createDispatcher } = require('../src/lib/dispatch');
const { stubFlow } = require('./delivery-flow-stub.cjs');
const {
  createNudger,
  runNudgeRound,
  createNudgePacer,
  backoffIntervalMs,
  appendNote,
  lastMovedAt,
} = require('../src/lib/nudge');

const MIN = 60 * 1000;
const NOW = Date.parse('2026-09-20T12:00:00Z');
const PACING = {
  baseIntervalMs: 30 * MIN,
  backoffCapMs: 4 * 60 * MIN,
  backoffAfter: 3,
};
const IDLE = {
  assigned: 10 * MIN,
  submitted: 10 * MIN,
  accepted: 10 * MIN,
  rejected: 10 * MIN,
  in_progress: 40 * MIN,
  auditing: 40 * MIN,
};
const workspace = { get: (id) => id === 'gate' ? { id: 'gate', transport: 'terminal' } : null };
const copied = stubFlow({ review: 'gate', merge: 'merger', after_merge: 'none' });

function order(status, idleMinutes, fields = {}) {
  return {
    id: fields.id || `WO-${status}`,
    title: fields.title || 'Do the work',
    status,
    assignee: fields.assignee || 'worker',
    delivery_flow: copied,
    timeline: JSON.stringify([{ status, ts: new Date(NOW - idleMinutes * MIN).toISOString() }]),
    ...fields,
  };
}

function round(orders, options = {}) {
  const sent = [];
  const notes = [];
  const result = runNudgeRound({
    listByStatus: (status) => orders.filter((item) => item.status === status),
    now: options.now == null ? NOW : options.now,
    pacer: options.pacer || createNudgePacer(PACING),
    lastNudged: options.lastNudged || new Map(),
    send: (status, item, owner) => { sent.push({ status, id: item.id, owner }); return true; },
    writeNote: (timeline, id) => notes.push({ timeline, id }),
    logsOf: options.logsOf || (() => []),
    workspace,
    idleMsByStatus: IDLE,
    normalizeAgentId: (id) => id,
    backoffCapMs: PACING.backoffCapMs,
    ...(options.notifyBackoff ? { notifyBackoff: options.notifyBackoff } : {}),
  });
  return { sent, notes, result };
}

test('actionable orders use the two configured idle thresholds and the copied roles', () => {
  const cases = [
    ['assigned', 10, 'worker'],
    ['submitted', 10, 'gate'],
    ['accepted', 10, 'merger'],
    ['rejected', 10, 'worker'],
    ['in_progress', 40, 'worker'],
    ['auditing', 40, 'gate'],
  ];
  for (const [status, threshold, ownerId] of cases) {
    assert.equal(round([order(status, threshold - 1)]).sent.length, 0, `${status} before threshold`);
    assert.deepEqual(round([order(status, threshold)]).sent, [
      { status, id: `WO-${status}`, owner: ownerId },
    ]);
  }

  const delivery_flow = stubFlow({ review: 'user', merge: 'merger', after_merge: 'none' });
  assert.equal(round([order('submitted', 60, { delivery_flow })]).sent.length, 0, 'do not nudge the user');
  for (const status of ['draft', 'paused', 'pending_restart', 'closed']) {
    assert.equal(round([order(status, 600)]).sent.length, 0, status);
  }
});

test('one owner gets one reminder per round and orders rotate across rounds', () => {
  const orders = [
    order('in_progress', 70, { id: 'WO-1' }),
    order('in_progress', 60, { id: 'WO-2' }),
    order('in_progress', 50, { id: 'WO-3' }),
  ];
  const pacer = createNudgePacer(PACING);
  const lastNudged = new Map();
  const ids = [];
  for (let step = 0; step < 3; step++) {
    const { sent } = round(orders, { now: NOW + step * 30 * MIN, pacer, lastNudged });
    assert.equal(sent.length, 1);
    ids.push(sent[0].id);
  }
  assert.equal(new Set(ids).size, 3);
});

test('unanswered reminders back off once each, cap at four hours, and owner activity clears immediately', () => {
  const item = order('in_progress', 60, { id: 'WO-BACKOFF' });
  const logs = [];
  const pacer = createNudgePacer(PACING);
  const lastNudged = new Map();
  let clock = NOW;
  const backoffCalls = [];
  const options = { pacer, lastNudged, logsOf: () => logs,
    notifyBackoff: payload => backoffCalls.push(payload) };

  round([item], { now: clock, ...options });
  clock += 30 * MIN;
  round([item], { now: clock, ...options });
  const once = pacer._state.get('worker').strikes;
  round([item], { now: clock, ...options });
  assert.equal(pacer._state.get('worker').strikes, once, 'one sent reminder is not settled twice');

  clock += 30 * MIN;
  round([item], { now: clock, ...options });
  clock += 30 * MIN;
  const escalated = round([item], { now: clock, ...options });
  assert.equal(pacer._state.get('worker').strikes, 3);
  assert.equal(pacer._state.get('worker').pending, false);
  assert.equal(escalated.result.notes.length, 1, 'entering backoff is recorded');
  assert.equal(backoffCalls.length, 1, 'only entering backoff notifies dispatchers');
  assert.deepEqual(backoffCalls[0].orders.map(row => row.id), ['WO-BACKOFF']);
  assert.equal(backoffIntervalMs(3, PACING), 60 * MIN);
  assert.equal(backoffIntervalMs(99, PACING), 4 * 60 * MIN);

  clock += 30 * MIN;
  round([item], { now: clock, ...options });
  clock += 30 * MIN;
  const deepened = round([item], { now: clock, ...options });
  assert.equal(pacer._state.get('worker').strikes, 4);
  assert.equal(deepened.result.notes.length, 1, 'deepening backoff is recorded');
  assert.equal(backoffCalls.length, 1, 'later backoff steps do not notify again');

  logs.push({ agent_name: 'worker', ts: new Date(clock + 5 * MIN).toISOString() });
  const recovered = round([item], {
    now: clock + 6 * MIN,
    ...options,
  });
  assert.equal(recovered.sent.length, 0, 'the owner log also removes the order from this round');
  assert.equal(pacer._state.get('worker').strikes, 0, 'the same movement clears existing backoff');
  assert.equal(recovered.result.notes.length, 1, 'clearing backoff is recorded');
  assert.equal(backoffCalls.length, 1, 'clearing backoff does not notify');
});

test('a dispatcher notification failure does not stop backoff bookkeeping', () => {
  const item = order('in_progress', 60, { id: 'WO-NOTIFY-FAIL' });
  const pacer = createNudgePacer(PACING);
  const lastNudged = new Map();
  const options = {
    pacer,
    lastNudged,
    notifyBackoff: () => { throw new Error('notify failed'); },
  };
  let clock = NOW;
  round([item], { now: clock, ...options });
  clock += 30 * MIN;
  round([item], { now: clock, ...options });
  round([item], { now: clock, ...options });
  clock += 30 * MIN;
  round([item], { now: clock, ...options });
  clock += 30 * MIN;
  let result;
  assert.doesNotThrow(() => { result = round([item], { now: clock, ...options }); });
  assert.equal(result.result.notes.length, 1);
  assert.equal(pacer._state.get('worker').strikes, 3);
});

test('a backoff note is persisted without moving updated_at or masquerading as a transition', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mousecrew-nudge-'));
  const store = open(path.join(dir, 'test.db'));
  try {
    const transitionAt = '2026-09-20T10:00:00.000Z';
    store.order.create.run({
      id: 'WO-NOTE', project_id: null, title: 'Note test', description: null,
      status: 'in_progress', assignee: 'worker', repo: null, created_by: null,
      timeline: JSON.stringify([{ status: 'in_progress', ts: transitionAt }]),
    });
    store.db.prepare('UPDATE work_orders SET updated_at = ? WHERE id = ?')
      .run('2026-09-20 10:30:00', 'WO-NOTE');
    const before = store.order.getById.get('WO-NOTE');
    appendNote(before, {
      type: 'nudge_backoff', actor: 'system', ts: '2026-09-20T11:00:00.000Z', comment: 'backoff',
    }, (timeline, id) => store.order.appendTimelineNote.run(timeline, id));
    const after = store.order.getById.get('WO-NOTE');
    const note = JSON.parse(after.timeline).at(-1);

    assert.equal(after.updated_at, before.updated_at);
    assert.equal(note.status, undefined);
    assert.equal(lastMovedAt(after, 'worker', () => []), Date.parse(transitionAt),
      'the scheduler note is not treated as order movement');
  } finally {
    store.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('the real scan reaches a remote owner once and drops work that goes stale while queued', async t => {
  let current = order('submitted', 20, { id: 'WO-SEND', assignee: 'worker' });
  const rows = [current];
  const store = {
    order: {
      getByStatus: { all: (status) => rows.filter((item) => item.status === status) },
      getById: { get: () => current },
      appendTimelineNote: { run: () => {} },
    },
    log: { byOrder: { all: () => [] } },
  };
  const agents = [{ id: 'gate', displayName: 'Reviewer', transport: 'remote' }];
  const identity = buildIdentity(agents);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mousecrew-nudge-hub-'));
  const groupStore = open(path.join(dir, 'group.db'));
  const hub = new GroupHub({ store: groupStore, identity, getManager: () => manager, archive: { append() {} } });
  t.after(() => { hub.detach(); groupStore.close(); fs.rmSync(dir, { recursive: true, force: true }); });
  const frames = [];
  hub.addClient({ write: line => frames.push(JSON.parse(line.slice(6))), end() {} });
  const remoteWorkspace = {
    get: (id) => agents.find((agent) => agent.id === id) || null,
  };
  const delivered = [];
  const manager = {
    remotes: new Map([['gate', {
      online: true,
      sendFn: async (message) => { delivered.push(message); return { text: 'working' }; },
    }]]),
    get: (id) => agents.find((agent) => agent.id === id) || null,
    waitForRemote: async () => true,
  };
  const dispatcher = createDispatcher({
    manager,
    identity,
    hub: { post: () => {}, broadcast: () => {} },
    workspace: remoteWorkspace,
    config: { remoteBridge: { reconnectWaitMs: 1 } },
  });
  const posts = [];
  const onPost = (event) => posts.push(event);
  bus.on('group:post', onPost);
  const dispatched = [];
  const onDispatch = (payload) => dispatched.push(payload);
  bus.on('group:dispatch_mentions', onDispatch);

  try {
    const nudger = createNudger({
      store,
      identity,
      notifier: { send: async () => {} },
      workspace: remoteWorkspace,
      config: { nudge: { enabled: false, scanMs: 5 * MIN, ...PACING,
        claimIdleMs: 10 * MIN, progressIdleMs: 40 * MIN } },
    });
    const result = nudger.scanOnce(NOW);
    await new Promise((resolve) => setImmediate(resolve));

    assert.deepEqual(result.sent, [{ owner: 'gate', id: 'WO-SEND' }]);
    assert.equal(posts.length, 1, 'the group copy is posted once');
    assert.equal(dispatched.length, 1, 'the addressed dispatch copy is emitted once');
    assert.equal(delivered.length, 1, 'the remote owner receives the dispatched copy once');
    assert.match(delivered[0], /WO-SEND/);
    assert.equal(dispatched[0].caller, 'order:nudge', 'a nudge names itself to the ledger');
    assert.deepEqual(dispatched[0].orderRef, { id: 'WO-SEND' }, 'the order id travels as a field');
    assert.deepEqual(dispatched[0].to, ['gate'], 'the wake is addressed to the owner window, not derived from text');
    assert.deepEqual(posts[0].extraMeta.to, ['gate'], 'the stored copy carries the same recipient');
    assert.equal(posts[0].extraMeta.order_id, 'WO-SEND');
    const persisted = hub.history({ limit: 10 });
    assert.equal(persisted.length, 1);
    assert.equal(JSON.parse(persisted[0].metadata).order_id, 'WO-SEND');
    assert.equal(frames.length, 1);
    assert.equal(frames[0].order_id, 'WO-SEND');
    assert.equal(frames[0].content, persisted[0].content);
    assert.match(posts[0].content, /is waiting on you/);
    assert.match(posts[0].content, /mousecrew accept WO-SEND -s gate/);
    assert.match(posts[0].content, /order_accept tool/);
    assert.match(posts[0].content, /mousecrew show WO-SEND/);
    assert.match(posts[0].content, /order_show tool/);
    assert.doesNotMatch(posts[0].content, /submitted|\d+\s*min/i);

    current = order('submitted', 20, { id: 'WO-FRESH', assignee: 'worker' });
    rows.splice(0, rows.length, current);
    manager.remotes.delete('gate');
    manager.waitForRemote = async () => {
      current = { ...current, status: 'rejected' };
      manager.remotes.set('gate', {
        online: true,
        sendFn: async (message) => { delivered.push(message); return { text: 'working' }; },
      });
      return true;
    };
    nudger.scanOnce(NOW + 30 * MIN);
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(delivered.length, 1,
      'the real dispatcher rechecks freshness after reconnect and drops the stale reminder');
  } finally {
    bus.off('group:post', onPost);
    bus.off('group:dispatch_mentions', onDispatch);
    dispatcher.detach();
  }
});

test('a cross-line side nudge keeps the same-mouse freshness identity after retargeting', () => {
  const workspaces = [{ id: 'seat', displayName: '梅位' }];
  const identity = buildIdentity([{
    id: 'wrong-side', workspace: 'seat', displayName: '梅位 · 别线',
    side: { parentThread: '别线', branch: '别线实现', collected: false },
  }], workspaces);
  const current = order('assigned', 20, {
    id: 'WO-CROSS', assignee: 'wrong-side', thread: '主线',
  });
  const store = {
    order: {
      getByStatus: { all: status => status === current.status ? [current] : [] },
      getById: { get: () => current },
      appendTimelineNote: { run: () => {} },
    },
    log: { byOrder: { all: () => [] } },
  };
  const dispatches = [];
  const capture = event => dispatches.push(event);
  bus.on('group:dispatch_mentions', capture);
  try {
    const nudger = createNudger({
      store, identity, notifier: { send: async () => {} }, workspace,
      config: { nudge: { enabled: false, scanMs: 5 * MIN, ...PACING,
        claimIdleMs: 10 * MIN, progressIdleMs: 40 * MIN } },
    });
    nudger.scanOnce(NOW);
    assert.deepEqual(dispatches[0].to, ['seat']);
    assert.equal(dispatches[0].freshness().skip, false);
  } finally {
    bus.off('group:dispatch_mentions', capture);
  }
});

test('a terminal nudge names both tools and available mousecrew commands', () => {
  const current = order('submitted', 20, { id: 'WO-TERMINAL', assignee: 'worker' });
  const store = {
    order: {
      getByStatus: { all: (status) => status === current.status ? [current] : [] },
      getById: { get: () => current },
      appendTimelineNote: { run: () => {} },
    },
    log: { byOrder: { all: () => [] } },
  };
  const identity = buildIdentity([{ id: 'gate', displayName: 'Reviewer', transport: 'terminal' }]);
  const posts = [];
  const capture = event => posts.push(event);
  bus.on('group:post', capture);
  try {
    const nudger = createNudger({
      store, identity, notifier: { send: async () => {} }, workspace,
      config: { nudge: { enabled: false, scanMs: 5 * MIN, ...PACING,
        claimIdleMs: 10 * MIN, progressIdleMs: 40 * MIN } },
    });
    nudger.scanOnce(NOW);
    assert.equal(posts.length, 1);
    assert.match(posts[0].content, /order_accept tool/);
    assert.match(posts[0].content, /mousecrew accept WO-TERMINAL -s gate/);
    assert.match(posts[0].content, /order_show tool/);
    assert.match(posts[0].content, /mousecrew show WO-TERMINAL/);
  } finally {
    bus.off('group:post', capture);
  }
});

test('an App nudge names tools without teaching an unavailable mousecrew command', () => {
  const current = order('submitted', 20, { id: 'WO-APP', assignee: 'worker' });
  const store = {
    order: {
      getByStatus: { all: (status) => status === current.status ? [current] : [] },
      getById: { get: () => current },
      appendTimelineNote: { run: () => {} },
    },
    log: { byOrder: { all: () => [] } },
  };
  const agents = [{ id: 'gate', displayName: 'Reviewer', transport: 'local' }];
  const identity = buildIdentity(agents);
  const localWorkspace = {
    get: (id) => agents.find(agent => agent.id === id) || null,
  };
  const posts = [];
  const capture = event => posts.push(event);
  bus.on('group:post', capture);
  try {
    const nudger = createNudger({
      store, identity, notifier: { send: async () => {} }, workspace: localWorkspace,
      config: { nudge: { enabled: false, scanMs: 5 * MIN, ...PACING,
        claimIdleMs: 10 * MIN, progressIdleMs: 40 * MIN } },
    });
    nudger.scanOnce(NOW);
    assert.equal(posts.length, 1);
    assert.match(posts[0].content, /order_accept tool/);
    assert.match(posts[0].content, /order_show tool/);
    assert.doesNotMatch(posts[0].content, /mousecrew/);
  } finally {
    bus.off('group:post', capture);
  }
});

test('the real scan wires first backoff entry to the dispatcher notifier', () => {
  const current = order('in_progress', 60, {
    id: 'WO-WIRED',
    timeline: JSON.stringify([
      { from: 'draft', status: 'assigned', actor: 'dispatcher', ts: new Date(NOW - 70 * MIN).toISOString() },
      { from: 'assigned', status: 'in_progress', actor: 'worker', ts: new Date(NOW - 60 * MIN).toISOString() },
    ]),
  });
  const store = {
    order: {
      getByStatus: { all: status => status === 'in_progress' ? [current] : [] },
      getById: { get: () => current },
      appendTimelineNote: { run: timeline => { current.timeline = timeline; } },
    },
    log: { byOrder: { all: () => [] } },
  };
  const localIdentity = {
    normalizeAgentId: id => id,
    displayNameOf: id => id,
    isKnown: id => ['worker', 'dispatcher'].includes(id),
    sameMouse: (left, right) => left === right,
  };
  const localWorkspace = {
    mergeGate: null,
    isSelfManaged: () => false,
    get: id => ['worker', 'dispatcher'].includes(id) ? { id } : null,
  };
  const events = [];
  const onDispatch = event => { if (event.caller === 'order:dispatcher-notify') events.push(event); };
  bus.on('group:dispatch_mentions', onDispatch);
  try {
    const nudger = createNudger({
      store, identity: localIdentity, notifier: { send: async () => {} }, workspace: localWorkspace,
      config: { nudge: { enabled: false, scanMs: 5 * MIN, ...PACING,
        claimIdleMs: 10 * MIN, progressIdleMs: 40 * MIN } },
    });
    for (let step = 0; step <= 3; step++) nudger.scanOnce(NOW + step * 30 * MIN);
    assert.equal(events.length, 1);
    assert.deepEqual(events[0].to, ['dispatcher']);
    assert.equal(Object.hasOwn(events[0], 'orderRef'), false);
  } finally {
    bus.off('group:dispatch_mentions', onDispatch);
  }
});

test('pending-restart notification keeps its hourly cadence', () => {
  const pending = { id: 'WO-RESTART', status: 'pending_restart' };
  const store = {
    order: {
      getByStatus: { all: (status) => status === 'pending_restart' ? [pending] : [] },
      getById: { get: () => pending },
      appendTimelineNote: { run: () => {} },
    },
    log: { byOrder: { all: () => [] } },
  };
  const notices = [];
  const nudger = createNudger({
    store,
    identity: { normalizeAgentId: (id) => id, displayNameOf: (id) => id },
    notifier: { send: async (...args) => { notices.push(args); } },
    workspace,
    config: { nudge: { enabled: false, scanMs: 5 * MIN, ...PACING,
      claimIdleMs: 10 * MIN, progressIdleMs: 40 * MIN } },
  });
  nudger.scanOnce(NOW);
  nudger.scanOnce(NOW + 30 * MIN);
  nudger.scanOnce(NOW + 61 * MIN);
  assert.equal(notices.length, 2);
});
