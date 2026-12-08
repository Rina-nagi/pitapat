'use strict';

// home-roster-push-select.test.js — the row pick is a pure function, tested
// without any bridge or server: which roster rows go to home given the thread
// rows home returned, and how the pick is fitted under home's entry cap.
// Shapes are asserted verbatim — a pushed collected row still carries
// `collected: true` so home can wake it back up.

const test = require('node:test');
const assert = require('node:assert/strict');
const { selectPushRows, fitRosterCap, openThreadNames, RosterPusher, HOME_ROSTER_CAP } = require('../src/lib/home-roster-push');

const MAIN = { id: 'fixture-mouse', name: '梅', kind: 'main', mouse: 'fixture-mouse', thread: null, collected: false };
const SIDE_LIVE = { id: 'fixture-mouse-s11111111', name: '梅 · 线一', kind: 'side', mouse: 'fixture-mouse',
  thread: '线一', collected: false };
const SIDE_COLLECTED = { id: 'fixture-mouse-s22222222', name: '梅 · 线一', kind: 'side', mouse: 'fixture-mouse',
  thread: '线一', collected: true };
const SIDE_NO_THREAD = { id: 'fixture-mouse-s33333333', name: '梅 · 孤', kind: 'side', mouse: 'fixture-mouse',
  thread: null, collected: true };

const OPEN = new Set(['线一']);

test('main windows always push', () => {
  assert.deepEqual(selectPushRows([MAIN], new Set()), [MAIN]);
});

test('an uncollected side pushes even with no open threads', () => {
  assert.deepEqual(selectPushRows([SIDE_LIVE], new Set()), [SIDE_LIVE]);
});

test('a collected side pushes while its parent thread is open — row shape unchanged', () => {
  const pushed = selectPushRows([MAIN, SIDE_COLLECTED], OPEN);
  assert.equal(pushed.length, 2);
  assert.deepEqual(pushed[1], SIDE_COLLECTED, 'the pushed row is the same row: collected stays true');
});

test('a collected side drops when its thread finished (both vocabularies)', () => {
  for (const payload of [{ threads: [{ thread: '线一', status: '完成' }] },
                         [{ name: '线一', status: 'done' }]]) {
    const open = openThreadNames(payload);
    assert.deepEqual(selectPushRows([MAIN, SIDE_COLLECTED], open), [MAIN]);
  }
});

test('a collected side drops when its thread is archived (status/archived_at words)', () => {
  for (const payload of [{ threads: [{ thread: '线一', status: '已归档' }] },
                         [{ name: '线一', status: 'building', archived_at: 'x' }]]) {
    const open = openThreadNames(payload);
    assert.deepEqual(selectPushRows([MAIN, SIDE_COLLECTED], open), [MAIN]);
  }
});

test('a collected side drops when its thread is missing from the list', () => {
  const open = openThreadNames({ threads: [{ thread: '别的线', status: '进行中' }] });
  assert.deepEqual(selectPushRows([MAIN, SIDE_COLLECTED], open), [MAIN]);
});

test('a collected side with no parentThread is treated as finished and dropped', () => {
  assert.deepEqual(selectPushRows([MAIN, SIDE_NO_THREAD], OPEN), [MAIN]);
});

test('an unreadable thread list drops every collected side, keeps the rest', () => {
  for (const payload of [null, { error: 'down' }, 'nope']) {
    const open = openThreadNames(payload);
    assert.equal(open, null);
    assert.deepEqual(selectPushRows([MAIN, SIDE_LIVE, SIDE_COLLECTED], open), [MAIN, SIDE_LIVE]);
  }
});

test('openThreadNames normalizes both home shapes into the same name set', () => {
  const externalHome = { threads: [
    { thread: '线一', status: '进行中' },
    { thread: '线二', status: '完成' },
    { thread: '线三', status: '已归档' },
  ] };
  const mousecrew = [
    { name: '线一', status: 'building' },
    { name: '线二', status: 'done' },
    { name: '线三', status: 'building', archived_at: 'x' },
  ];
  for (const payload of [externalHome, mousecrew]) {
    assert.deepEqual(openThreadNames(payload), new Set(['线一']));
  }
});

function sides(count, { collected, from = 0 }) {
  return Array.from({ length: count }, (_, index) => ({ id: `fixture-mouse-s${from + index}`, name: '梅 · 线一',
    kind: 'side', mouse: 'fixture-mouse', thread: '线一', collected }));
}

const LIVE = [MAIN, ...sides(9, { collected: false })];

test('home refuses a push over 200 entries — the cap the fit uses', () => {
  assert.equal(HOME_ROSTER_CAP, 200);
});

test('over the cap: every live row stays, the oldest collected sides are left out', () => {
  const collected = sides(196, { collected: true, from: 100 });
  const { rows, dropped } = fitRosterCap([...LIVE, ...collected]);
  assert.equal(rows.length, 200);
  assert.equal(dropped, 6);
  assert.deepEqual(rows, [...LIVE, ...collected.slice(6)]);
});

test('collected sides are dropped by position even when live rows come after them', () => {
  const [first, second, third] = sides(3, { collected: true, from: 100 });
  const { rows, dropped } = fitRosterCap([first, MAIN, second, SIDE_LIVE, third], 3);
  assert.equal(dropped, 2);
  assert.deepEqual(rows, [MAIN, SIDE_LIVE, third]);
});

test('under the cap the pick goes out untouched', () => {
  const picked = [...LIVE, ...sides(5, { collected: true, from: 100 })];
  const fitted = fitRosterCap(picked);
  assert.equal(fitted.rows, picked);
  assert.equal(fitted.dropped, 0);
});

test('live rows alone over the cap still all go — only collected sides are ever cut', () => {
  const { rows, dropped } = fitRosterCap([...LIVE, SIDE_COLLECTED], 4);
  assert.deepEqual(rows, LIVE);
  assert.equal(dropped, 1);
});

test('the pusher sends 200 and warns once per dropped count, again after a reconnect', async () => {
  const bodies = [];
  const says = [];
  const pusher = new RosterPusher({
    get: async () => [{ name: '线一', status: 'building' }],
    request: async (_method, _path, body) => { bodies.push(body); return {}; },
    say: (level, text) => says.push([level, text]),
    isCurrent: () => true,
    authError: () => false,
    onFatal: () => assert.fail('no fatal path here'),
  });
  const withWindow = rows => rows.map(row => ({ ...row, window: {} }));
  const roster = [...LIVE, ...sides(196, { collected: true, from: 100 })];
  await pusher.push('controller', roster, withWindow);
  await pusher.push('controller', roster, withWindow);
  assert.equal(bodies.length, 1);
  assert.equal(bodies[0].entries.length, 200);
  assert.equal(says.length, 1);
  assert.equal(says[0][0], 'warn');
  assert.match(says[0][1], /少推 6 扇/);
  await pusher.push('controller', [...roster, ...sides(1, { collected: true, from: 400 })], withWindow);
  assert.match(says[1][1], /少推 7 扇/);
  pusher.reset();
  await pusher.push('controller', roster, withWindow);
  assert.equal(says.length, 3);
  assert.match(says[2][1], /少推 6 扇/);
});
