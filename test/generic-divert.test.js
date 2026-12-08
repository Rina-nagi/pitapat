'use strict';

// generic-divert.test.js — the self-contained (no homeBridge) half of 分窗 E:
// an order-bearing group message (@ + orderRef) routes into the mouse's side
// window on the order's main thread — open / collect / resume / queue — while
// threadless or lookup-failed messages keep landing on the main window.
// Same lookup the home-inbox divert uses: routeOrder() rides routeMain.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { open } = require('../src/db');
const { ensure } = require('../src/lib/schema-metadata');
const { createThread } = require('../src/lib/thread-create');
const { createSideThreads } = require('../src/lib/side-threads');
const { createSideQueue } = require('../src/lib/side-queue');
const { createSideDispatch } = require('../src/lib/side-dispatch');
const { createWindowOpening } = require('../src/lib/window-opening');

const flush = () => new Promise((r) => setImmediate(r));

function makeRig({ roster = [], threads = [], orders = [], sideOpen = {}, resume = {}, say } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'generic-divert-'));
  const store = open(path.join(dir, 't.db'));
  ensure(store.db);
  const project = { id: 'proj-a', name: 'P', prefix: 'APP', archived_at: null };
  const registry = { find: id => id === project.id ? project : null, records: () => [project] };
  for (const th of threads) {
    store.db.prepare(`INSERT INTO threads (name, owner, status, goal, next, prev, project, kind, parent, holder)
      VALUES (?,?,?,?,?,?,?,?,?,?)`).run(
      th.name, th.owner || 'w-main', th.status || 'building', th.goal || '', th.next || '', null,
      th.project || 'proj-a', th.kind || 'main', th.parent || '', th.holder || '');
  }
  store.db.prepare('INSERT INTO projects (id,name,prefix) VALUES (?,?,?)').run('proj-a', 'P', 'APP');
  for (const o of orders) {
    store.order.create.run({ id: o.id, project_id: 'proj-a', title: 't', description: '',
      status: o.status || 'in_progress', assignee: 'w-main', repo: null, created_by: 't', timeline: '[]' });
    store.db.prepare('UPDATE work_orders SET thread = ? WHERE id = ?').run(o.thread ?? null, o.id);
  }
  const threadRows = roster.map((a) => ({ ...a }));
  const opened = [];
  const resumed = [];
  const sides = {
    async open({ entry, orderRefs }) {
      const args = {
        workspaceId: entry.workspace,
        parentId: entry.side.parent,
        parentThread: entry.side.parentThread,
        branch: entry.side.branch,
        orderRefs,
      };
      opened.push(args);
      const r = sideOpen.next ? sideOpen.next(args) : null;
      if (r) return r;
      const id = `side-${opened.length}`;
      threadRows.push({ ...entry, id });
      return { ok: true, status: 201, id };
    },
    async resume({ id }) {
      resumed.push(id);
      const r = resume.next ? resume.next({ id }) : null;
      if (r) return r;
      const row = threadRows.find((a) => a.id === id);
      if (row?.side) row.side.collected = false;
      return { ok: true, status: 200, id, resumed: true };
    },
    async prepare({ id }) {
      resumed.push(id);
      const r = resume.next ? resume.next({ id }) : null;
      if (r) return r;
      const row = threadRows.find((a) => a.id === id);
      if (row?.side) row.side.collected = false;
      return { ok: true, status: 200, id, opening: `开场给 ${id}` };
    },
  };
  const logs = [];
  const sideThreads = createSideThreads({ store, homeBridge: null,
    createThread: (input) => createThread({ store, config: registry, input }),
    say: say || ((t) => logs.push(t)) });
  sides.threads = sideThreads;
  const rosterStore = {
    roster: threadRows,
    workspaces: [...new Set(threadRows.map((row) => row.workspace))]
      .filter(Boolean).map((id) => ({ id, displayName: id, workDir: `/tmp/${id}` })),
  };
  const manager = {
    get: (id) => threadRows.find((row) => row.id === id) || null,
    runtime: () => ({ listSessions: () => ({ sessions: [] }) }),
  };
  const openings = createWindowOpening({
    manager, rosterStore, sides, homeBridge: null, validateConfig: () => null,
  });
  const sideQueue = createSideQueue({ sides, openings, threads: sideThreads, rosterStore });
  openings.setQueue(sideQueue);
  const dispatch = createSideDispatch({
    openings, rosterStore, homeBridge: null,
    threads: sideThreads, queue: sideQueue,
    say: say || ((t) => logs.push(t)),
  });
  return { dispatch, sides, store, opened, resumed, logs, threadRows, sideQueue, dir };
}

const MAIN = { id: 'w-main', displayName: '甲', workspace: 'ws' };
const MAIN_B = { id: 'w-b', displayName: '乙', workspace: 'ws' };

test('§2 awake side on the order thread: message goes straight to it', async () => {
  const { dispatch } = makeRig({
    roster: [MAIN,
      { id: 'w-s1', workspace: 'ws', side: { parent: 'w-main', branch: '甲 · 主线程', parentThread: '主线程', collected: false } }],
    threads: [{ name: '主线程', owner: 'human' }, { name: '甲 · 主线程', owner: 'ws', kind: 'branch', parent: '主线程' }],
    orders: [{ id: 'APP-1', thread: '主线程' }],
  });
  const dest = [];
  const r = await dispatch.routeOrder('w-main', 'APP-1', (id) => dest.push(id));
  assert.deepEqual(r, { id: 'w-s1' });
});

test('§2 collected side on the order thread: resumed, then delivered', async () => {
  const { dispatch, resumed } = makeRig({
    roster: [MAIN,
      { id: 'w-s1', workspace: 'ws', side: { parent: 'w-main', branch: '甲 · 主线程', parentThread: '主线程', collected: true } }],
    threads: [{ name: '主线程', owner: 'human' }, { name: '甲 · 主线程', owner: 'ws', kind: 'branch', parent: '主线程' }],
    orders: [{ id: 'APP-1', thread: '主线程' }],
  });
  const r = await dispatch.routeOrder('w-main', 'APP-1', () => {});
  assert.deepEqual(r, { id: 'w-s1', opening: '开场给 w-s1' });
  assert.deepEqual(resumed, ['w-s1']);
});

test('§2 no branch yet: branch is created, then the side opens', async () => {
  const { dispatch, opened, store } = makeRig({
    roster: [MAIN],
    threads: [{ name: '主线程', owner: 'human', project: 'proj-a' }],
    orders: [{ id: 'APP-1', thread: '主线程' }],
  });
  const r = await dispatch.routeOrder('w-main', 'APP-1', () => {});
  assert.equal(r.id, 'side-1');
  assert.equal(opened.length, 1);
  assert.equal(opened[0].parentThread, '主线程');
  const branch = store.thread.get.get(opened[0].branch);
  assert.equal(branch?.kind, 'branch');
  assert.equal(branch?.owner, 'ws');
});

test('§2 order without a thread → main window; lookup failure → main + one log line, no body', async () => {
  const { dispatch, logs } = makeRig({
    roster: [MAIN],
    orders: [{ id: 'APP-9', thread: null }, { id: 'APP-8', thread: '没这条线' }],
  });
  assert.deepEqual(await dispatch.routeOrder('w-main', 'APP-9', () => {}), { id: 'w-main' });
  assert.deepEqual(await dispatch.routeOrder('w-main', 'GHOST-1', () => {}), { id: 'w-main' });
  const missingMain = await dispatch.routeOrder('w-main', 'APP-8', () => {});
  assert.deepEqual(missingMain, { id: 'w-main' });
  assert.ok(logs.length >= 2, `expected log lines, got ${logs.length}`);
  for (const l of logs) assert.ok(!l.includes('缓存要不要'), 'log never carries the body');
});

test('§2 full workspace: parks in the queue; collecting a seat drains and delivers', async () => {
  const sideOpen = { next: () => ({ ok: false, status: 409, error: '满了', code: 'side_limit' }) };
  const rigRef = makeRig({
    roster: [MAIN, MAIN_B,
      { id: 'w-s1', workspace: 'ws', side: { parent: 'w-b', branch: '乙 · 主线一', parentThread: '主线一', collected: false } }],
    threads: [{ name: '主线一', owner: 'human' }, { name: '主线二', owner: 'human' },
      { name: '乙 · 主线一', owner: 'ws', kind: 'branch', parent: '主线一' },
      { name: '甲 · 主线二', owner: 'ws', kind: 'branch', parent: '主线二' }],
    orders: [{ id: 'APP-1', thread: '主线二' }],
    sideOpen,
  });
  const { dispatch, sideQueue } = rigRef;
  const parked = [];
  const r = await dispatch.routeOrder('w-main', 'APP-1', (dest) => parked.push(dest));
  assert.deepEqual(r, { queued: true });
  assert.equal(sideQueue.queued().length, 1);
  // seat frees: open now succeeds — drain delivers the parked message to the new side
  sideOpen.next = null;
  const { opened } = rigRef;
  await sideQueue.onCollected('w-s1', 'ws');
  await flush(); await flush();
  assert.equal(parked.length, 1);
  assert.equal(opened.length, 2, 'the queued message re-opened once the seat freed');
});

test('§2 another thread waiting for a seat does not hold a message for an awake side', async () => {
  const sideOpen = { next: () => ({ ok: false, status: 409, error: '满了', code: 'side_limit' }) };
  const { dispatch, sideQueue, opened } = makeRig({
    roster: [MAIN,
      { id: 'w-s1', workspace: 'ws', side: { parent: 'w-main', branch: '甲 · 主线一', parentThread: '主线一', collected: false } }],
    threads: [{ name: '主线一', owner: 'human' }, { name: '主线二', owner: 'human' },
      { name: '甲 · 主线一', owner: 'ws', kind: 'branch', parent: '主线一' }],
    orders: [{ id: 'APP-1', thread: '主线二' }, { id: 'APP-2', thread: '主线一' }],
    sideOpen,
  });
  assert.deepEqual(await dispatch.routeOrder('w-main', 'APP-1', () => {}), { queued: true });
  assert.deepEqual(sideQueue.queued().map(({ thread }) => thread), ['主线二']);
  assert.deepEqual(await dispatch.routeOrder('w-main', 'APP-2', () => {}), { id: 'w-s1' });
  assert.deepEqual(sideQueue.queued().map(({ thread }) => thread), ['主线二']);
  assert.equal(opened.length, 1, 'only the queued thread ever asked for a seat');
});

for (const [name, change] of [
  ['collected', (rows) => { rows.find((row) => row.id === 'w-s1').side.collected = true; }],
  ['removed', (rows) => { rows.splice(rows.findIndex((row) => row.id === 'w-s1'), 1); }],
]) {
  test(`§2 a side ${name} while its message is admitted goes back in line instead of taking the seat`, async () => {
    const { dispatch, sides, sideQueue, threadRows, resumed, opened } = makeRig({
      roster: [MAIN,
        { id: 'w-s1', workspace: 'ws', side: { parent: 'w-main', branch: '甲 · 主线一', parentThread: '主线一', collected: false } }],
      threads: [{ name: '主线一', owner: 'human' }, { name: '主线二', owner: 'human' },
        { name: '甲 · 主线一', owner: 'ws', kind: 'branch', parent: '主线一' }],
      orders: [{ id: 'APP-1', thread: '主线二' }, { id: 'APP-2', thread: '主线一' }],
      sideOpen: { next: () => ({ ok: false, status: 409, error: '满了', code: 'side_limit' }) },
    });
    assert.deepEqual(await dispatch.routeOrder('w-main', 'APP-1', () => {}), { queued: true });
    const askedForSeat = opened.length;
    const { branchFor } = sides.threads;
    let reached;
    let release;
    const atRead = new Promise((resolve) => { reached = resolve; });
    const gate = new Promise((resolve) => { release = resolve; });
    sides.threads.branchFor = async (...args) => { reached(); await gate; return branchFor(...args); };
    const pending = dispatch.routeOrder('w-main', 'APP-2', () => {});
    await atRead;
    change(threadRows);
    release();
    assert.deepEqual(await pending, { queued: true });
    assert.deepEqual(resumed, [], 'it never resumes ahead of the older thread');
    assert.equal(opened.length, askedForSeat, 'it never opens ahead of the older thread');
    assert.deepEqual(sideQueue.queued().map(({ thread }) => thread), ['主线二', '主线一']);
  });
}

test('§2 same mouse, three messages: receive order survives a slow first lookup', async () => {
  const { dispatch, opened } = makeRig({
    roster: [MAIN],
    threads: [{ name: '主线一', owner: 'human' }, { name: '主线二', owner: 'human' }, { name: '主线三', owner: 'human' }],
    orders: [{ id: 'APP-1', thread: '主线一' }, { id: 'APP-2', thread: '主线二' }, { id: 'APP-3', thread: '主线三' }],
  });
  const p1 = dispatch.routeOrder('w-main', 'APP-1', () => {});
  const p2 = dispatch.routeOrder('w-main', 'APP-2', () => {});
  const p3 = dispatch.routeOrder('w-main', 'APP-3', () => {});
  const [r1, r2, r3] = await Promise.all([p1, p2, p3]);
  // the per-mouse chain serializes lookups — opens land in receive order
  assert.deepEqual(opened.map((o) => o.parentThread), ['主线一', '主线二', '主线三']);
  assert.deepEqual([r1.id, r2.id, r3.id], ['side-1', 'side-2', 'side-3']);
});

test('§2 two messages on the same branch open exactly one side', async () => {
  const { dispatch, opened } = makeRig({
    roster: [MAIN],
    threads: [{ name: '主线程', owner: 'human' }],
    orders: [{ id: 'APP-1', thread: '主线程' }, { id: 'APP-2', thread: '主线程' }],
  });
  const [r1, r2] = await Promise.all([
    dispatch.routeOrder('w-main', 'APP-1', () => {}),
    dispatch.routeOrder('w-main', 'APP-2', () => {}),
  ]);
  assert.equal(opened.length, 1, 'the second message found the side the first opened');
  assert.equal(r1.id, r2.id);
});



test('§4 @ a collected side: dispatch resumes it before delivering', async () => {
  // covered end-to-end in routes-*.test.js via dispatchTo; here the resolver half:
  // routeSide walks the same chained routeToSide that routeOrder rides (C-002:
  // a collected-side @ goes through the shared lookup, not a side channel).
  const { dispatch, resumed } = makeRig({
    roster: [MAIN,
      { id: 'w-s1', workspace: 'ws', side: { parent: 'w-main', branch: 'b', parentThread: 't', collected: true } }],
    threads: [{ name: 't', owner: 'human' }, { name: 'b', owner: 'ws', kind: 'branch', parent: 't' }],
  });
  const r = await dispatch.routeSide('w-main', 'w-s1', () => {});
  assert.deepEqual(r, { id: 'w-s1', opening: '开场给 w-s1' });
  assert.deepEqual(resumed, ['w-s1']);
});

test('§4/C-002 a resume that fails for a non-capacity reason returns the main window', async () => {
  const { dispatch, logs } = makeRig({
    roster: [MAIN,
      { id: 'w-s1', workspace: 'ws', side: { parent: 'w-main', branch: 'b', parentThread: 't', collected: true } }],
    threads: [{ name: 't', owner: 'human' }, { name: 'b', owner: 'ws', kind: 'branch', parent: 't' }],
    resume: { next: () => ({ ok: false, status: 409, error: 'collect in flight', code: 'collect_in_flight' }) },
  });
  const r = await dispatch.routeSide('w-main', 'w-s1', () => {});
  assert.deepEqual(r, { id: 'w-main' }, 'a failed resume names the main window, not the side');
  assert.ok(logs.length === 1, 'one log line');
});

test('§4/C-002 a second @ on the same parked side joins the existing queue, does not double-resume', async () => {
  const { dispatch, resumed, sideQueue } = makeRig({
    roster: [MAIN,
      { id: 'w-s1', workspace: 'ws', side: { parent: 'w-main', branch: 'b', parentThread: 't', collected: true } }],
    threads: [{ name: 't', owner: 'human' }, { name: 'b', owner: 'ws', kind: 'branch', parent: 't' }],
    resume: { next: () => ({ ok: false, status: 409, error: 'full', code: 'side_limit' }) },
  });
  const r1 = await dispatch.routeSide('w-main', 'w-s1', () => {});
  assert.deepEqual(r1, { queued: true });
  // second @ while the seat is still parked: the queue coalesces, no new resume
  const parked = resumed.length;
  const r2 = await dispatch.routeSide('w-main', 'w-s1', () => {});
  assert.deepEqual(r2, { queued: true });
  assert.equal(resumed.length, parked, 'no second resume attempt');
  assert.equal(sideQueue.queued().length, 1, 'one queue entry holds both messages');
});

// §C-005 — the atomic place() handoff is pinned to a real mid-drain window:
// a workspace drain is inside open/resume when the generic entry parks the
// next message through place()'s fast path. The message must ride the row it
// joined — a caller that attaches it after 'queued' resolves drops it into an
// orphaned row (the drain has already removed the original).
async function midDrainRig({ sideRow }) {
  const roster = [{ id: 'main', displayName: '甲', workspace: 'ws', transport: 'local', runner: 'pi' },
    ...(sideRow ? [{ id: 'side-old', displayName: '甲 · topic', workspace: 'ws', transport: 'local', runner: 'pi',
      side: { parent: 'main', parentThread: 'topic', branch: 'b', collected: true } }] : [])];
  const rosterStore = { roster, workspaces: [{ id: 'ws', displayName: '甲', workDir: '/tmp/ws' }] };
  let calls = 0, releaseGate, drainStarted;
  const gate = new Promise((r) => { releaseGate = r; });
  const started = new Promise((r) => { drainStarted = r; });
  const sides = {
    async open() {
      calls += 1;
      if (calls === 1) return { ok: false, status: 409, code: 'side_limit' };
      drainStarted(); await gate; return { ok: true, status: 201, id: 'side-new' };
    },
    async resume() {
      calls += 1;
      if (calls === 1) return { ok: false, status: 409, code: 'side_limit' };
      drainStarted(); await gate; return { ok: true, status: 200, id: 'side-old' };
    },
    async prepare() {
      calls += 1;
      if (calls === 1) return { ok: false, status: 409, code: 'side_limit' };
      drainStarted(); await gate; return { ok: true, status: 200, id: 'side-old', opening: '开场给 side-old' };
    },
  };
  const threads = {
    async orderRow() { return { thread: 'topic' }; },
    async getThread(t) { return { name: t, kind: 'main', project: 'proj-a' }; },
    async mainThread(t) { return { name: t, kind: 'main', project: 'proj-a' }; },
    async branchFor() { return { name: 'b' }; },
    async openBranch() { throw new Error('unexpected branch create'); },
  };
  sides.threads = threads;
  const manager = {
    get: (id) => roster.find((row) => row.id === id) || null,
    runtime: () => ({ listSessions: () => ({ sessions: [] }) }),
  };
  const openings = createWindowOpening({ manager, rosterStore, sides, homeBridge: null, validateConfig: () => null });
  const real = createSideQueue({ sides, openings, threads, rosterStore });
  let armed = false;
  const queue = { ...real,
    place(...args) { const p = real.place(...args); if (armed) releaseGate(); return p; } };
  openings.setQueue(queue);
  const dispatch = createSideDispatch({ openings, threads, queue, rosterStore, homeBridge: null });
  return { dispatch, real, setArmed: () => { armed = true; }, started };
}

test('§C-005 routeOrder: a message parked while its row is mid-drain still reaches the side', async () => {
  const { dispatch, real, setArmed, started } = await midDrainRig({ sideRow: false });
  const delivered = [];
  const r1 = await dispatch.routeOrder('main', 'APP-1', (id) => delivered.push(['APP-1', id]));
  assert.deepEqual(r1, { queued: true });
  const drain = real.onCollected('other', 'ws');
  await started;                                    // the drain is inside open, waiting
  setArmed();                                       // next place() releases the drain
  const r2 = await dispatch.routeOrder('main', 'APP-2', (id) => delivered.push(['APP-2', id]));
  assert.deepEqual(r2, { queued: true });
  await drain;
  await flush();
  assert.deepEqual(delivered, [['APP-1', 'side-new'], ['APP-2', 'side-new']],
    'both messages ride the draining row into the new side window');
  assert.deepEqual(real.queued(), [], 'no orphaned queue row is left behind');
});

test('§C-005 routeSide: a second @ parked while its row is mid-drain still reaches the side', async () => {
  const { dispatch, real, setArmed, started } = await midDrainRig({ sideRow: true });
  const delivered = [];
  const r1 = await dispatch.routeSide('main', 'side-old', (id) => delivered.push(['m1', id]));
  assert.deepEqual(r1, { queued: true });
  const drain = real.onCollected('other', 'ws');
  await started;                                    // the drain is inside resume, waiting
  setArmed();
  const r2 = await dispatch.routeSide('main', 'side-old', (id) => delivered.push(['m2', id]));
  assert.deepEqual(r2, { queued: true });
  await drain;
  await flush();
  assert.deepEqual(delivered, [['m1', 'side-old'], ['m2', 'side-old']],
    'both messages ride the draining row into the resumed side window');
  assert.deepEqual(real.queued(), [], 'no orphaned queue row is left behind');
});
