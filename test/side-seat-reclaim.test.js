'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { createSideSeatReclaim } = require('../src/lib/side-seat-reclaim');
const { createSideQueue } = require('../src/lib/side-queue');

const tick = () => new Promise((resolve) => setImmediate(resolve));
async function settle() {
  for (let i = 0; i < 6; i += 1) await tick();
}

function rig({ rows, lines = {}, waiting = {}, held = [], limits = {}, keep = [], stayIdle = [], holds = {}, bail = [],
  opening = {}, resuming = [] }) {
  const manager = Object.assign(new EventEmitter(), {
    runtime: (id) => ({ humanReviewHeld: () => held.includes(id) }),
  });
  const idle = new Map(rows.map((row) => [row.id, row.idle !== false]));
  const seats = new Map();
  for (const row of rows) seats.set(row.workspace, (seats.get(row.workspace) || 0) + 1);
  for (const [workspace, limit] of Object.entries(limits)) seats.set(workspace, limit);
  const collects = [];
  const logs = [];
  const counts = new Map(Object.entries(waiting));
  const awakeIn = (workspace) => new Set([
    ...rows.filter((row) => row.workspace === workspace && row.side.collected !== true).map((row) => row.id),
    ...resuming.filter((id) => rows.find((row) => row.id === id)?.workspace === workspace),
  ]).size;
  const sides = {
    list: () => rows.map((row) => ({ id: row.id, workspace: row.workspace, side: row.side })),
    isIdleNow: (id) => idle.get(id) === true,
    workspaceState: (workspace) => ({ workspace, limit: seats.get(workspace) || 0, awake: awakeIn(workspace) }),
    async collect(id) {
      if (bail.includes(id)) {
        collects.push(id);
        idle.set(id, false);
        return;
      }
      manager.emit('side:collect', { agent: id, phase: 'start' });
      collects.push(id);
      const row = rows.find((item) => item.id === id);
      try {
        if (keep.includes(id)) {
          if (!stayIdle.includes(id)) idle.set(id, false);
          return;
        }
        row.side = { ...row.side, collected: true };
        if (holds[id]) await holds[id];
        if ((counts.get(row.workspace) || 0) > 0) {
          counts.set(row.workspace, counts.get(row.workspace) - 1);
          rows.push({ id: `opened-${rows.length}`, workspace: row.workspace, side: { parentThread: 'opened', collected: false } });
        }
      } finally {
        manager.emit('side:collect', { agent: id, phase: 'end' });
      }
    },
  };
  const listeners = [];
  const queue = {
    waitingIn: (workspace) => counts.get(workspace) || 0,
    openingIn: (workspace) => opening[workspace] || [],
    onWaiting: (listener) => listeners.push(listener),
  };
  async function lineLanded(thread) {
    const orders = typeof lines[thread] === 'function' ? await lines[thread]() : lines[thread];
    if (orders instanceof Error) throw orders;
    return Boolean(orders?.length) && orders.every((status) => status === 'closed' || status === 'pending_restart');
  }
  createSideSeatReclaim({ manager, sides, queue, lineLanded, say: (text) => logs.push(text) });
  return {
    manager, collects, logs,
    async wait(workspace, count = 1) {
      counts.set(workspace, (counts.get(workspace) || 0) + count);
      for (const listener of listeners) listener(workspace);
      await settle();
    },
    async goIdle(id) {
      idle.set(id, true);
      manager.emit('state', { agent: id, state: 'idle' });
      await settle();
    },
    async goBusy(id) {
      idle.set(id, false);
      manager.emit('state', { agent: id, state: 'running' });
      await settle();
    },
  };
}

const side = (id, thread, extra = {}) => ({ id, workspace: 'ws', side: { parentThread: thread, collected: false }, ...extra });

test('a window joining the line collects an idle side whose line has landed', async () => {
  const h = rig({ rows: [side('done', 'line-done'), side('open', 'line-open')],
    lines: { 'line-done': ['closed', 'pending_restart'], 'line-open': ['closed', 'in_progress'] } });
  await h.wait('ws');
  assert.deepEqual(h.collects, ['done']);
});

test('nobody waiting, nobody collected: idle landed sides keep their seats', async () => {
  const h = rig({ rows: [side('done', 'line-done')], lines: { 'line-done': ['closed'] } });
  await h.goBusy('done');
  await h.goIdle('done');
  assert.deepEqual(h.collects, []);
});

test('a side busy when the line formed is collected at its next idle while someone still waits', async () => {
  const h = rig({ rows: [side('done', 'line-done', { idle: false })], lines: { 'line-done': ['closed'] } });
  await h.wait('ws');
  assert.deepEqual(h.collects, [], 'a busy side is not collected');
  await h.goIdle('done');
  assert.deepEqual(h.collects, ['done']);
});

test('the longest idle goes first and the reclaim stops once the waiting count is covered', async () => {
  const h = rig({ rows: [side('a', 'line-a'), side('b', 'line-b'), side('c', 'line-c')],
    lines: { 'line-a': ['closed'], 'line-b': ['closed'], 'line-c': ['closed'] } });
  for (const id of ['c', 'a', 'b']) {
    await h.goBusy(id);
    await h.goIdle(id);
  }
  await h.wait('ws');
  assert.deepEqual(h.collects, ['c'], 'one waiting window frees one seat, the side idle the longest');
  await h.wait('ws');
  assert.deepEqual(h.collects, ['c', 'a']);
});

test('a line with no orders, an unlanded order, an unreadable line, or a safety hold is never collected', async () => {
  const h = rig({
    rows: [side('talk', 'line-talk'), side('work', 'line-work'), side('broken', 'line-broken'), side('held', 'line-held')],
    lines: { 'line-talk': [], 'line-work': ['pending_restart', 'auditing'], 'line-broken': new Error('offline'),
      'line-held': ['closed'] },
    held: ['held'],
  });
  await h.wait('ws', 4);
  assert.deepEqual(h.collects, []);
  assert.match(h.logs.join('\n'), /读线「line-broken」失败（offline），不收 broken/);
});

test('idle landed sides in another workspace are left alone', async () => {
  const h = rig({ rows: [side('mine', 'line-mine'), { ...side('theirs', 'line-theirs'), workspace: 'other' }],
    lines: { 'line-mine': ['in_progress'], 'line-theirs': ['closed'] } });
  await h.wait('ws');
  assert.deepEqual(h.collects, []);
});

test('a collect already running on another path, or a seat already free, covers a waiting window', async () => {
  const running = rig({ rows: [side('idle', 'line-idle'), side('merging', 'line-merging')],
    lines: { 'line-idle': ['closed'], 'line-merging': ['closed'] } });
  running.manager.emit('side:collect', { agent: 'merging', phase: 'start' });
  await running.wait('ws');
  assert.deepEqual(running.collects, [], 'the order landing is already freeing a seat for the waiting window');
  await running.goBusy('merging');
  assert.deepEqual(running.collects, []);
  running.manager.emit('side:collect', { agent: 'merging', phase: 'end' });
  await settle();
  assert.deepEqual(running.collects, ['idle'], 'a collect that ended without freeing the seat hands the wait on at once');

  const spare = rig({ rows: [side('idle', 'line-idle')], lines: { 'line-idle': ['closed'] }, limits: { ws: 2 } });
  await spare.wait('ws');
  assert.deepEqual(spare.collects, [], 'a free seat already covers the waiting window');
  await spare.wait('ws');
  assert.deepEqual(spare.collects, ['idle']);
});

test('a collect that starts while a line is being read still covers the waiting window', async () => {
  let answer;
  const h = rig({ rows: [side('idle', 'line-idle'), side('merging', 'line-merging', { idle: false })],
    lines: { 'line-idle': () => new Promise((resolve) => { answer = resolve; }), 'line-merging': ['closed'] } });
  await h.wait('ws');
  h.manager.emit('side:collect', { agent: 'merging', phase: 'start' });
  answer(['closed']);
  await settle();
  assert.deepEqual(h.collects, [], 'the seat the order landing frees is the one the waiting window gets');
});

test('a side its own collect kept awake hands the wait to the next idle landed side at once', async () => {
  const h = rig({ rows: [side('a', 'line-a'), side('b', 'line-b')], lines: { 'line-a': ['closed'], 'line-b': ['closed'] },
    keep: ['a'] });
  await h.goBusy('a');
  await h.goIdle('a');
  await h.goBusy('b');
  await h.goIdle('b');
  await h.wait('ws');
  assert.deepEqual(h.collects, ['a', 'b']);
});

test('a side kept awake while it still looks idle is tried once, not over and over', async () => {
  const nextTurn = () => new Promise((resolve) => setImmediate(() => resolve(['closed'])));
  const h = rig({ rows: [side('a', 'line-a')], lines: { 'line-a': nextTurn }, keep: ['a'], stayIdle: ['a'] });
  await h.wait('ws');
  assert.deepEqual(h.collects, ['a']);
  await h.goIdle('a');
  assert.deepEqual(h.collects, ['a', 'a'], 'its next state change makes it a candidate again');
});

test('a side already marked collected but still finishing counts once, so a second waiting window gets a seat', async () => {
  let release;
  const h = rig({ rows: [side('a', 'line-a'), side('b', 'line-b')], lines: { 'line-a': ['closed'], 'line-b': ['closed'] },
    holds: { a: new Promise((resolve) => { release = resolve; }) } });
  await h.wait('ws', 2);
  assert.deepEqual(h.collects, ['a', 'b']);
  release();
  await settle();
  assert.deepEqual(h.collects, ['a', 'b']);
});

test('a side that turns busy before its collect even starts hands the wait to the next idle landed side', async () => {
  const h = rig({ rows: [side('a', 'line-a'), side('b', 'line-b')], lines: { 'line-a': ['closed'], 'line-b': ['closed'] },
    bail: ['a'] });
  await h.wait('ws');
  assert.deepEqual(h.collects, ['a', 'b']);
});

test('a free seat promised to a window being opened right now does not also cover the next one in line', async () => {
  const h = rig({ rows: [side('a', 'line-a'), side('b', 'line-b')], lines: { 'line-a': ['closed'], 'line-b': ['closed'] },
    limits: { ws: 3 }, opening: { ws: ['first'] } });
  await h.wait('ws');
  assert.deepEqual(h.collects, ['a']);
});

test('a window being opened that already holds its seat is not counted a second time', async () => {
  const h = rig({ rows: [side('a', 'line-a'), side('b', 'line-b'), side('first', 'first', { idle: false })],
    lines: { 'line-a': ['closed'], 'line-b': ['closed'] }, limits: { ws: 3 }, opening: { ws: ['first'] } });
  await h.wait('ws');
  assert.deepEqual(h.collects, ['a']);
});

test('a window being resumed needs a seat until its resume takes one, and is counted once after', async () => {
  const rows = () => [side('a', 'line-a'), side('b', 'line-b'),
    side('first', 'first', { idle: false, side: { parentThread: 'first', collected: true } })];
  const lines = { 'line-a': ['closed'], 'line-b': ['closed'] };
  const before = rig({ rows: rows(), lines, limits: { ws: 3 }, opening: { ws: ['first'] } });
  await before.wait('ws');
  assert.deepEqual(before.collects, ['a'], 'its resume has not started: the free seat is its, the next one in line needs another');
  const underway = rig({ rows: rows(), lines, limits: { ws: 3 }, opening: { ws: ['first'] }, resuming: ['first'] });
  await underway.wait('ws');
  assert.deepEqual(underway.collects, ['a'], 'its resume already holds the seat it is counted in');
});

test('with the real queue, the seat promised to the head of the line frees an idle landed side for the one behind it', async () => {
  const manager = Object.assign(new EventEmitter(), { runtime: () => null });
  const rows = [side('x', 'line-x'), side('b', 'line-b')];
  const idle = new Set();
  const awake = () => rows.filter((row) => row.side.collected !== true).length;
  let queue;
  const sides = {
    list: () => rows,
    isIdleNow: (id) => idle.has(id),
    workspaceState: (workspace) => ({ workspace, limit: 2, awake: awake() }),
    async collect(id) {
      manager.emit('side:collect', { agent: id, phase: 'start' });
      rows.find((row) => row.id === id).side.collected = true;
      manager.emit('side:collect', { agent: id, phase: 'end' });
      void queue.onCollected(id, 'ws');
    },
  };
  let holdFirst = false;
  let releaseFirst;
  const firstHeld = new Promise((resolve) => { releaseFirst = resolve; });
  const opened = [];
  const openings = {
    async openSide(entry) {
      if (holdFirst && entry.thread === 'first') await firstHeld;
      if (awake() >= 2) return { ok: false, status: 409, code: 'side_limit' };
      rows.push(side(entry.thread, entry.thread));
      opened.push(entry.thread);
      return { ok: true, status: 201, id: entry.thread };
    },
  };
  queue = createSideQueue({ sides, openings, rosterStore: { roster: [{ id: 'main', workspace: 'ws' }] } });
  createSideSeatReclaim({ manager, sides, queue, lineLanded: async (thread) => thread === 'line-b', say: () => {} });
  for (const thread of ['first', 'second']) {
    assert.equal((await queue.place({ workspace: 'ws', parentId: 'main', thread, branch: thread })).queued, true);
  }
  holdFirst = true;
  await sides.collect('x');
  await settle();
  assert.deepEqual(queue.openingIn('ws'), ['first'], 'the head of the line is being opened into the seat x freed');
  idle.add('b');
  manager.emit('state', { agent: 'b', state: 'idle' });
  await settle();
  assert.equal(rows.find((row) => row.id === 'b').side.collected, true, 'b is freed for second while first is still opening');
  releaseFirst();
  await settle();
  assert.deepEqual({ opened, queued: queue.queued().map((row) => row.thread) }, { opened: ['first', 'second'], queued: [] });
});
