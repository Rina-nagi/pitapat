'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { createSideQueue } = require('../src/lib/side-queue');
const { createSideDispatch } = require('../src/lib/side-dispatch');

function rig({ open, roster = [
    { id: 'parent-a', workspace: 'ws' },
    { id: 'parent-b', workspace: 'ws' },
  ] } = {}) {
  const opened = [];
  const delivered = [];
  const logs = [];
  const sides = {
    async resume({ id }) { return { ok: true, status: 200, id }; },
  };
  const openings = {
    fallbackWindow: workspace => roster.find(row => row.workspace === workspace && !row.side)?.id || null,
    async openSide(entry) {
      const args = {
        workspaceId: entry.workspace || roster.find((row) => row.id === entry.parentId)?.workspace,
        parentId: entry.parentId,
        parentThread: entry.thread,
        branch: entry.branch,
        withMessage: entry.withMessage,
      };
      opened.push(args);
      return open ? open(args) : { ok: true, status: 201, id: `side-${opened.length}` };
    },
  };
  const queue = createSideQueue({
    sides, openings, rosterStore: { roster }, say: (text) => logs.push(text),
  });
  const message = (order) => ({
    record: { message: { orderRef: { id: order } } },
    enqueue: (id, _failure, opening) => delivered.push({ order, id, opening }),
  });
  return { queue, opened, delivered, logs, message };
}

test('request-only queue rows have count zero, deduplicate, and open without delivery', async () => {
  const { queue, opened, delivered } = rig();
  const entry = { parentId: 'parent-a', thread: '线一', branch: '支一' };
  assert.equal(queue.enqueueRequest(entry), true);
  assert.equal(queue.enqueueRequest(entry), false, 'same parent and thread do not queue twice');
  assert.deepEqual(queue.queued().map(({ parent, thread, count }) => ({ parent, thread, count })), [
    { parent: 'parent-a', thread: '线一', count: 0 },
  ]);
  await queue.drain('ws');
  assert.equal(opened.length, 1);
  assert.equal(delivered.length, 0, 'opening the window completes a request without sending a message');
  assert.equal(queue.queued().length, 0);
});

test('a request-only queue row reopens the side through the plain door (C-002、R2-5)', async () => {
  const seen = [];
  const { queue, delivered } = rig({
    open: (args) => { seen.push(args); return { ok: true, status: 200, id: 'side-1', opening: '你回来了。' }; },
  });
  queue.enqueueRequest({ parentId: 'parent-a', thread: '线一', branch: '支一' });
  await queue.drain('ws');
  assert.equal(seen.length, 1);
  assert.equal(seen[0].withMessage, false, '一条消息都没有：走不带话的重开，开场由重开自己发');
  assert.deepEqual(delivered, [], '没有消息可递');
});

test('an archived request is removed and logged without foreground delivery', async () => {
  const { queue, opened, delivered, logs } = rig({
    open: async () => ({ ok: false, status: 409, code: 'thread_unavailable' }),
  });
  queue.enqueueRequest({ parentId: 'parent-a', thread: '旧线', branch: '旧支' });
  await queue.drain('ws');
  assert.equal(queue.queued().length, 0);
  assert.equal(opened.length, 1, 'the shared opener performs the archived-thread admission');
  assert.equal(delivered.length, 0);
  assert.equal(logs.length, 1);
  assert.match(logs[0], /取消开窗/);
});

test('message and request rows share one FIFO across a workspace', async () => {
  const { queue, opened, delivered, message } = rig();
  queue.enqueueRequest({ parentId: 'parent-a', thread: '先来', branch: '先支' });
  queue.enqueueMessage(
    { parentId: 'parent-b', thread: '后来', branch: '后支' },
    message('APP-2'),
  );
  await queue.drain('ws');
  assert.deepEqual(opened.map((entry) => entry.parentThread), ['先来', '后来']);
  assert.deepEqual(delivered, [{ order: 'APP-2', id: 'side-2', opening: undefined }]);
});

test('a queued message carries the resume opening into that same turn (C-001)', async () => {
  const { queue, delivered, message } = rig({
    open: async () => ({ ok: true, status: 200, id: 'side-1', opening: '你回来了。' }),
  });
  queue.enqueueMessage({ parentId: 'parent-a', thread: '线一', branch: '支一' }, message('APP-7'));
  await queue.drain('ws');
  assert.equal(delivered.length, 1);
  assert.equal(delivered[0].opening, '你回来了。', '排队等到位子以后，开场跟着那条消息进同一轮');
});

test('several rows queued on one side carry the opening on the first one only (C-001、R2-B1)', async () => {
  const { queue, delivered, opened, message } = rig({
    open: async (args) => ({ ok: true, status: 200, id: 'side-1', opening: `你回来了（${args.parentThread}）。` }),
  });
  queue.enqueueMessage({ parentId: 'parent-a', thread: '线一', branch: '支一' }, message('APP-1'));
  queue.enqueueMessage({ parentId: 'parent-a', thread: '线一', branch: '支一' }, message('APP-2'));
  await queue.drain('ws');
  assert.equal(opened.length, 1, '一次接回只准备一次');
  assert.deepEqual(delivered.map(item => item.order), ['APP-1', 'APP-2']);
  assert.equal(delivered[0].opening, '你回来了（线一）。', '开场只跟第一条');
  assert.equal(delivered[1].opening, null, '后面那条不再带开场');
});

function holdRig() {
  const seen = [];
  const roster = [{ id: 'parent-a', workspace: 'ws' }];
  const openings = {
    fallbackWindow: () => 'parent-a',
    async openSide(entry) {
      seen.push({ thread: entry.thread, hold: entry.holdOpening ? entry.holdOpening() : null,
        handBack: entry.handBack === true, cancel: entry.cancelResume === true });
      return { ok: true, status: 200, id: 'side-1', opening: null };
    },
  };
  const queue = createSideQueue({ sides: {}, openings, rosterStore: { roster }, say: () => {} });
  const row = (extra) => ({ record: { message: {} }, enqueue: () => {}, ...extra });
  const entry = (thread) => ({ parentId: 'parent-a', thread, branch: `支${thread}` });
  return { queue, seen, row, entry };
}

test('家桥递的那句和心跳一样先把开场挂在窗口上，叫它的那一处还在等就收回交给它；只有心跳那路过期了才取消接回；App 那几路照旧交回', async () => {
  const { queue, seen, row, entry } = holdRig();
  const signal = { keep: () => true, discard() {} };
  await queue.place(entry('家桥'), { message: row({ homeDelivery: true }) });
  await queue.place(entry('心跳'), { message: row({ signal }) });
  await queue.place(entry('App'), { message: row({}) });
  assert.deepEqual(seen, [
    { thread: '家桥', hold: true, handBack: true, cancel: false },
    { thread: '心跳', hold: true, handBack: false, cancel: true },
    { thread: 'App', hold: null, handBack: false, cancel: false },
  ]);
});

test('排队等到位子放行：开场挂不挂、交不交回看排在第一的那句', async () => {
  const { queue, seen, row, entry } = holdRig();
  queue.enqueueMessage(entry('家桥在前'), row({ homeDelivery: true }));
  queue.enqueueMessage(entry('家桥在前'), row({}));
  queue.enqueueMessage(entry('App在前'), row({}));
  queue.enqueueMessage(entry('App在前'), row({ homeDelivery: true }));
  await queue.drain('ws');
  assert.deepEqual(seen, [
    { thread: '家桥在前', hold: true, handBack: true, cancel: false },
    { thread: 'App在前', hold: false, handBack: false, cancel: false },
  ]);
});

test('an older queued thread keeps a newly freed workspace seat ahead of a later thread', async () => {
  let seatAvailable = false;
  const { queue, opened } = rig({ open: async (args) => {
    if (!seatAvailable) return { ok: false, status: 409, code: 'side_limit' };
    seatAvailable = false;
    return { ok: true, status: 201, id: `side-${args.parentThread}` };
  } });
  const older = { parentId: 'parent-a', thread: '先来', branch: '先支' };
  const later = { parentId: 'parent-b', thread: '后来', branch: '后支' };

  assert.equal((await queue.place(older)).queued, true);
  seatAvailable = true;
  assert.equal((await queue.place(later)).queued, true);
  assert.deepEqual(opened.map((entry) => entry.parentThread), ['先来']);
  assert.deepEqual(queue.queued().map(({ thread }) => thread), ['先来', '后来']);

  await queue.drain('ws');
  assert.deepEqual(opened.map((entry) => entry.parentThread), ['先来', '先来', '后来']);
  assert.deepEqual(queue.queued().map(({ thread }) => thread), ['后来']);
});

test('overlapping workspace drains serialize and never open the same group twice', async () => {
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  let reads = 0;
  const { queue, opened } = rig({ open: async (args) => {
    reads += 1;
    await gate;
    return { ok: true, status: 201, id: `side-${args.parentThread}` };
  } });
  queue.enqueueRequest({ parentId: 'parent-a', thread: '同一线', branch: '支' });
  const first = queue.drain('ws');
  const second = queue.drain('ws');
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(reads, 1);
  release();
  await Promise.all([first, second]);
  assert.equal(opened.length, 1);
});

test('workspaceBusy covers an in-flight open without changing same-workspace opening order', async () => {
  let release;
  let markEntered;
  const gate = new Promise((resolve) => { release = resolve; });
  const entered = new Promise((resolve) => { markEntered = resolve; });
  let opens = 0;
  const { queue, opened } = rig({ open: async (args) => {
    opens += 1;
    if (opens === 1) {
      markEntered();
      await gate;
    }
    return { ok: true, status: 201, id: `side-${args.parentThread}` };
  } });
  const first = queue.place({ workspace: 'ws', parentId: 'parent-a', thread: '先来' });
  await entered;
  assert.equal(queue.hasWorkspace('ws'), false, 'the active open is not a waiting row');
  assert.equal(queue.workspaceBusy('ws'), true);
  const second = queue.place({ workspace: 'ws', parentId: 'parent-b', thread: '后来' });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(opens, 1, 'the second open remains serialized behind the first');
  release();
  assert.equal((await first).ok, true);
  assert.equal((await second).ok, true);
  assert.deepEqual(opened.map((entry) => entry.parentThread), ['先来', '后来']);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(queue.workspaceBusy('ws'), false);
});

test('a group arriving during a drain takes the next free seat in FIFO order', async () => {
  let release;
  let markEntered;
  const gate = new Promise((resolve) => { release = resolve; });
  const entered = new Promise((resolve) => { markEntered = resolve; });
  const { queue, opened } = rig({ open: async (args) => {
    if (args.parentThread === '先来') {
      markEntered();
      await gate;
    }
    return { ok: true, status: 201, id: `side-${args.parentThread}` };
  } });
  queue.enqueueRequest({ parentId: 'parent-a', thread: '先来', branch: '先支' });
  const draining = queue.drain('ws');
  await entered;
  queue.enqueueRequest({ parentId: 'parent-b', thread: '后来', branch: '后支' });
  release();
  await draining;
  assert.deepEqual(opened.map((entry) => entry.parentThread), ['先来', '后来']);
  assert.equal(queue.queued().length, 0);
});

test('concurrent workspace drains do not skip a group when another workspace removes an earlier row', async () => {
  let release;
  let markEntered;
  const gate = new Promise((resolve) => { release = resolve; });
  const entered = new Promise((resolve) => { markEntered = resolve; });
  const roster = [
    { id: 'parent-a', workspace: 'A' },
    { id: 'parent-b', workspace: 'B' },
  ];
  const { queue, opened } = rig({
    roster,
    open: async (args) => {
      if (args.parentThread === 'A-first') {
        markEntered();
        await gate;
      }
      return { ok: true, status: 201, id: `side-${args.parentThread}` };
    },
  });
  queue.enqueueRequest({ parentId: 'parent-b', thread: 'B-first', branch: 'B-branch' });
  queue.enqueueRequest({ parentId: 'parent-a', thread: 'A-first', branch: 'A-first-branch' });
  queue.enqueueRequest({ parentId: 'parent-a', thread: 'A-second', branch: 'A-second-branch' });
  const drainA = queue.drain('A');
  await entered;
  await queue.drain('B');
  release();
  await drainA;
  assert.deepEqual(
    opened.filter((entry) => entry.workspaceId === 'A').map((entry) => entry.parentThread),
    ['A-first', 'A-second'],
  );
  assert.equal(queue.queued().length, 0);
});

test('message failure foregrounds the whole group in arrival order', async () => {
  const { queue, delivered, logs, message } = rig({
    open: async () => ({ ok: false, status: 500, code: 'open_failed' }),
  });
  const entry = { parentId: 'parent-a', thread: '线', branch: '支' };
  queue.enqueueMessage(entry, message('APP-1'));
  queue.enqueueMessage(entry, message('APP-2'));
  await queue.drain('ws');
  assert.deepEqual(delivered, [
    { order: 'APP-1', id: 'parent-a', opening: undefined },
    { order: 'APP-2', id: 'parent-a', opening: undefined },
  ]);
  assert.equal(logs.length, 1);
});

test('a failed queued retarget is removed once and keeps its original diagnostic', async () => {
  const logs = [], reports = [];
  const main = { id: 'main', workspace: 'seat', homeIdentity: { id: 'mouse-a' },
    workspaceIdentity: { id: 'mouse-a' } };
  const rosterStore = { roster: [main], workspaces: [{ id: 'seat', displayName: 'Fixture',
    homeIdentity: { id: 'mouse-a' } }] };
  const openings = { fallbackWindow: () => 'main',
    openSide: async () => ({ ok: false, status: 409, code: 'thread_archived' }) };
  let dispatch;
  const queue = createSideQueue({ rosterStore, openings, sides: {}, say: text => logs.push(text),
    failMessage: (...args) => dispatch.failMessage(...args) });
  dispatch = createSideDispatch({ rosterStore, openings, queue, homeBridge: {}, threads: {},
    say: text => logs.push(text), reportGroup: async (...args) => reports.push(args) });
  let writes = 0;
  queue.enqueueMessage({ workspace: 'seat', parentId: 'main', thread: 'topic', fallbackId: 'main' }, {
    homeDelivery: true, record: { kind: 'group', message: {
      content: 'queued row', orderRef: { id: 'APP-1' } } },
    enqueue() { writes += 1; throw new Error('home_queue_write_failed'); },
  });
  await assert.doesNotReject(queue.drain('seat'));
  assert.equal(writes, 1);
  assert.deepEqual(queue.queued(), []);
  assert.deepEqual(reports, []);
  assert.equal(logs.length, 1);
  assert.match(logs[0], /APP-1/);
  assert.match(logs[0], /home_queue_write_failed/);
  assert.doesNotMatch(logs[0], /TypeError/);
});

test('place is the shared open/resume gate and a full result becomes one request row', async () => {
  let full = true;
  const { queue, opened } = rig({ open: async (args) => {
    if (full) return { ok: false, status: 409, code: 'side_limit' };
    return { ok: true, status: 201, id: `side-${args.parentThread}` };
  } });
  const entry = { parentId: 'parent-a', thread: '线', branch: '支' };
  assert.equal((await queue.place(entry)).queued, true);
  assert.equal((await queue.place(entry)).queued, true);
  assert.equal(queue.queued().length, 1, 'repeated requests share one queue row');
  full = false;
  await queue.drain('ws');
  assert.equal(opened.length, 2, 'one failed direct open, then one queued retry');
  assert.equal(queue.queued().length, 0);
});

test('only a side already awake skips the seat FIFO; same-thread messages keep their order', async () => {
  const roster = [
    { id: 'parent-a', workspace: 'ws' },
    { id: 'side-asleep', workspace: 'ws', side: { parentThread: '收起的线', collected: true } },
    { id: 'side-awake', workspace: 'ws', side: { parentThread: '醒着的线', collected: false } },
  ];
  const { queue, opened, message } = rig({ roster });
  queue.enqueueRequest({ parentId: 'parent-a', thread: '先来', branch: '先支' });

  const asleep = await queue.place({ workspace: 'ws', parentId: 'parent-a', thread: '收起的线', sideId: 'side-asleep' },
    { message: message('APP-1') });
  assert.equal(asleep.queued, true, 'a collected side needs a seat, so it waits behind the older thread');
  const unopened = await queue.place({ workspace: 'ws', parentId: 'parent-a', thread: '没开的线' },
    { message: message('APP-2') });
  assert.equal(unopened.queued, true, 'a thread with no side needs a seat too');
  assert.deepEqual(queue.queued().map(({ thread }) => thread), ['先来', '收起的线', '没开的线']);
  assert.equal(opened.length, 0);

  const awake = await queue.place({ workspace: 'ws', parentId: 'parent-a', thread: '醒着的线', sideId: 'side-awake' },
    { message: message('APP-3') });
  assert.equal(awake.ok, true);
  assert.notEqual(awake.queued, true, 'an awake side takes no seat');
  assert.deepEqual(opened.map(({ parentThread }) => parentThread), ['醒着的线']);
  assert.deepEqual(queue.queued().map(({ thread }) => thread), ['先来', '收起的线', '没开的线']);

  queue.enqueueRequest({ parentId: 'parent-a', thread: '醒着又排着', branch: '支' });
  const sameThread = await queue.place({ workspace: 'ws', parentId: 'parent-a', thread: '醒着又排着', sideId: 'side-awake' },
    { message: message('APP-4') });
  assert.equal(sameThread.queued, true, 'a message behind its own queued thread stays behind it');
});

test('a new waiting row tells its listeners the workspace once, and waitingIn counts per workspace', async () => {
  const { queue } = rig({ roster: [
    { id: 'parent-a', workspace: 'ws' },
    { id: 'parent-c', workspace: 'other' },
  ] });
  const heard = [];
  queue.onWaiting((workspace) => heard.push(workspace));
  queue.enqueueRequest({ parentId: 'parent-a', thread: '线一', branch: '支一' });
  queue.enqueueRequest({ parentId: 'parent-a', thread: '线一', branch: '支一' });
  queue.enqueueRequest({ parentId: 'parent-a', thread: '线二', branch: '支二' });
  queue.enqueueRequest({ parentId: 'parent-c', thread: '线三', branch: '支三' });
  assert.deepEqual(heard, ['ws', 'ws', 'other'], 'a row joining an existing line is not a new wait');
  assert.equal(queue.waitingIn('ws'), 2);
  assert.equal(queue.waitingIn('other'), 1);
  await queue.drain('ws');
  assert.equal(queue.waitingIn('ws'), 0);
  assert.equal(queue.waitingIn('other'), 1);
});

test('a waiting row being opened right now no longer counts as waiting', async () => {
  let release;
  const { queue } = rig({ open: () => new Promise((resolve) => { release = () => resolve({ ok: true, status: 201, id: 'side-1' }); }) });
  queue.enqueueRequest({ parentId: 'parent-a', thread: '线一', branch: '支一' });
  assert.equal(queue.waitingIn('ws'), 1);
  const drained = queue.drain('ws');
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(queue.waitingIn('ws'), 0, 'its seat is being taken; a reclaim must not free another one for it');
  assert.deepEqual(queue.openingIn('ws'), ['线一'], 'the reclaim reads it as the one being opened');
  release();
  await drained;
  assert.equal(queue.waitingIn('ws'), 0);
  assert.deepEqual(queue.openingIn('ws'), []);
});

test('a try that bounces on a full workspace tells the listeners again; one that opens or fails does not', async () => {
  const { queue } = rig({ open: (args) => ({
    线一: { ok: false, status: 409, code: 'side_limit' },
    线二: { ok: true, status: 201, id: 'side-2' },
    线三: { ok: false, status: 500, code: 'boom' },
  })[args.parentThread] });
  for (const [thread, branch] of [['线一', '支一'], ['线二', '支二'], ['线三', '支三']]) {
    queue.enqueueRequest({ parentId: 'parent-a', thread, branch });
  }
  const heard = [];
  queue.onWaiting((workspace) => heard.push([workspace, queue.waitingIn(workspace), queue.openingIn(workspace)]));
  await queue.drain('ws');
  assert.deepEqual(heard, [['ws', 3, []]], 'only 线一 is back in line, already counted as waiting when heard');
  assert.deepEqual(queue.queued().map((row) => row.thread), ['线一']);
});
