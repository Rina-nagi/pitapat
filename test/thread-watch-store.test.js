'use strict';

const test = require('node:test');
const cleanupDirs = [];
test.after(() => {
  for (const dir of cleanupDirs) fs.rmSync(dir, { recursive: true, force: true });
});

const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { open } = require('../src/db');
const { createThreadWatchStore } = require('../src/lib/thread-watch-store');

function harness(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'thread-watch-store-'));
  cleanupDirs.push(dir);
  const store = open(path.join(dir, 'watch.db'));
  t.after(() => { try { store.close(); } catch {} });
  let current = new Date('2026-11-01T00:00:00Z');
  const watches = createThreadWatchStore({ store, now: () => current });
  return { store, watches, setNow: (value) => { current = new Date(value); } };
}

function timeWatch(watches, thread, owner = 'mouse') {
  return watches.create({
    thread, owner, waiting_for: `等 ${thread}`,
    fire_at: '2026-11-02T00:00:00.000Z',
  });
}

test('thread watch store creates the fixed schema once and returns every column', (t) => {
  const { store, watches } = harness(t);
  const row = timeWatch(watches, '线一');
  assert.deepEqual(Object.keys(row), [
    'id', 'thread', 'owner', 'waiting_for', 'fire_at',
    'state', 'pending_text', 'created_at', 'ended_at', 'ended_why',
  ]);
  assert.deepEqual({
    thread: row.thread, owner: row.owner, state: row.state,
    pending: row.pending_text, endedAt: row.ended_at, endedWhy: row.ended_why,
  }, {
    thread: '线一', owner: 'mouse', state: 'active',
    pending: null, endedAt: null, endedWhy: null,
  });
  assert.throws(() => store.db.prepare(`INSERT INTO thread_watches
    (thread, owner, waiting_for, fire_at, state, created_at)
    VALUES (?, ?, ?, ?, 'expired', ?)`)
    .run('终态行', 'mouse', 'x', '2026-11-02T00:00:00.000Z',
      '2026-11-01T00:00:00.000Z'),
  /CHECK constraint failed/,
  'state 不再认 expired');
  assert.throws(() => store.db.prepare(`INSERT INTO thread_watches
    (thread, owner, waiting_for, fire_at, state, created_at)
    VALUES (?, ?, ?, NULL, 'active', ?)`)
    .run('没有到点', 'mouse', 'x', '2026-11-01T00:00:00.000Z'),
  /NOT NULL constraint failed: thread_watches\.fire_at/,
  'fire_at 写空被拒');
  assert.doesNotThrow(() => createThreadWatchStore({ store }));
});

test('open watch uniqueness, owner limit, and compare-and-write transitions are atomic', (t) => {
  const { store, watches, setNow } = harness(t);
  const first = timeWatch(watches, '同一条线');
  assert.throws(() => timeWatch(watches, '同一条线'), (error) => error.code === 'watch_exists' && error.watchId === first.id);
  for (let i = 1; i < watches.OWNER_LIMIT; i += 1) timeWatch(watches, `线-${i}`);
  assert.throws(() => timeWatch(watches, '同一条线'), (error) => error.code === 'watch_exists');
  assert.throws(() => timeWatch(watches, '超限'), (error) => error.code === 'watch_limit');

  const text = '【App 的提醒，不是她说的话】';
  const firing = watches.fire(first.id, text);
  assert.equal(firing.state, 'firing');
  assert.equal(firing.pending_text, text);
  assert.throws(() => store.db.prepare(`INSERT INTO thread_watches
    (thread, owner, waiting_for, fire_at, state, created_at)
    VALUES (?, ?, ?, ?, 'active', ?)`)
    .run('同一条线', 'other-mouse', '绕过 store 前查', '2026-11-03T00:00:00.000Z',
      '2026-11-01T00:00:00.000Z'),
  /UNIQUE constraint failed: thread_watches.thread/,
  'the database index itself keeps a firing row exclusive');
  assert.throws(() => timeWatch(watches, '同一条线'), (error) => error.code === 'watch_exists' && error.watchId === first.id,
    'a firing reminder still holds the thread, and the error names it');
  assert.throws(() => timeWatch(watches, '同一条线', 'other-mouse'),
    (error) => error.code === 'watch_exists' && error.watchId === first.id && error.watchOwner === 'mouse',
    'the error carries whose reminder holds the thread, not who is asking');
  assert.equal(watches.fire(first.id, '改写'), null, 'the active comparison prevents a second writer');
  setNow('2026-11-01T00:01:00Z');
  const done = watches.complete(first.id, text);
  assert.deepEqual({ state: done.state, pending: done.pending_text, why: done.ended_why }, {
    state: 'done', pending: null, why: 'fired',
  });
  assert.equal(watches.complete(first.id, text), null);
  assert.equal(timeWatch(watches, '同一条线').state, 'active', 'a completed row no longer occupies the thread');
});

test('unwatch clears pending text and a late firing write cannot revive the row', (t) => {
  const { watches } = harness(t);
  const active = timeWatch(watches, '撤和到点抢');
  const stopped = watches.unwatch(active.thread, active.owner);
  assert.deepEqual({ state: stopped.state, why: stopped.ended_why, pending: stopped.pending_text }, {
    state: 'stopped', why: 'unwatched', pending: null,
  });
  assert.equal(watches.fire(active.id, 'late'), null);
  assert.equal(watches.unwatch(active.thread, active.owner), null);

  const firing = timeWatch(watches, '已排队再撤');
  watches.fire(firing.id, 'pending');
  const stoppedFiring = watches.unwatch(firing.thread, firing.owner);
  assert.equal(stoppedFiring.state, 'stopped');
  assert.equal(watches.pendingMatches(firing.id, 'pending'), false);
  assert.equal(watches.complete(firing.id, 'pending'), null);
});
