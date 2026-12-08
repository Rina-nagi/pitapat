'use strict';

const { EventEmitter } = require('node:events');
const { assert, boot, fs, normalizeAgent, path, test } = require('./routes-helpers.cjs');
const { open } = require('../src/db');
const { ensure } = require('../src/lib/schema-metadata');
const { createRosterStore } = require('../src/lib/roster-store');
const { createSideWindows } = require('../src/lib/side-window');
const { collectedClock, collectedPage, pickSides, sideRead } = require('../src/lib/side-window-page');
const { decodeCursor, encodeCursor } = require('../src/lib/list-page');
const { temporaryRoot } = require('./server-cli-fixture.cjs');

function windowRow(id, workspace, side = null) {
  return { id, displayName: id, workspace, transport: 'terminal', terminal: { adapter: 'none' }, ...(side ? { side } : {}) };
}

function sideRow(id, workspace, { collectedAt, collected = true, parentThread = '主线' } = {}) {
  return windowRow(id, workspace, {
    parent: 'main', parentThread, branch: `分支-${id}`, collected,
    ...(collectedAt === undefined ? {} : { collectedAt }),
  });
}

const T0 = 1_700_000_000_000;

function rosterRows() {
  return [
    windowRow('main', 'desk'),
    sideRow('c-old-1', 'desk'),
    sideRow('c-mid', 'desk', { collectedAt: T0 + 2 }),
    sideRow('awake-1', 'desk', { collected: false, parentThread: '另一条' }),
    sideRow('c-old-2', 'desk'),
    sideRow('c-tie-a', 'desk', { collectedAt: T0 + 5 }),
    sideRow('other-ws', 'idle', { collectedAt: T0 + 9 }),
    sideRow('c-tie-b', 'desk', { collectedAt: T0 + 5 }),
    sideRow('c-new', 'desk', { collectedAt: T0 + 7 }),
    sideRow('c-old-3', 'desk'),
  ];
}

const EXPECTED_ORDER = ['c-new', 'c-tie-b', 'c-tie-a', 'c-mid', 'c-old-3', 'c-old-2', 'c-old-1'];

async function fixture(t, raw = rosterRows()) {
  const workDir = temporaryRoot(t).root;
  const workspaces = [
    { id: 'desk', displayName: 'Desk', workDir },
    { id: 'idle', displayName: 'Idle', workDir },
  ];
  return boot(t, raw.map(row => normalizeAgent(row, workspaces)), {}, { workspaces, agents: raw });
}

async function pageThrough(call, limit) {
  const seen = [];
  let cursor = null;
  for (let round = 0; round < 50; round += 1) {
    const query = `collected=1&workspace=desk&limit=${limit}${cursor ? `&cursor=${cursor}` : ''}`;
    const page = await call('GET', `/api/side-windows?${query}`);
    assert.equal(page.status, 200);
    assert.ok(page.body.sides.length <= limit);
    seen.push(...page.body.sides.map(item => item.id));
    if (page.body.nextCursor === null) return seen;
    assert.ok(page.body.sides.length > 0, 'a page with a next cursor is never empty');
    cursor = page.body.nextCursor;
  }
  throw new Error(`paging did not finish; last cursor ${cursor}, seen ${seen.join(',')}`);
}

test('不带新参数只回醒着的副窗，工作区那行带收起的个数', async t => {
  const { call } = await fixture(t);
  const full = await call('GET', '/api/side-windows');
  assert.equal(full.status, 200);
  assert.deepEqual(Object.keys(full.body).sort(), ['queued', 'sides', 'workspaces']);
  assert.deepEqual(full.body.sides.map(item => item.id), ['awake-1']);
  assert.equal(full.body.workspaces.find(row => row.workspace === 'desk').collectedCount, 7);
  assert.equal(full.body.workspaces.find(row => row.workspace === 'idle').collectedCount, 1);
});

test('按工作区分页翻到底：等于名册里这个工作区收起的那几扇，时刻倒序、没时刻的按名册倒序、每扇一次', async t => {
  const { call } = await fixture(t);
  const collected = rosterRows().filter(row => row.workspace === 'desk' && row.side?.collected).map(row => row.id);
  const seen = await pageThrough(call, 2);
  assert.deepEqual(seen, EXPECTED_ORDER);
  assert.deepEqual([...seen].sort(), [...collected].sort());
  const page = await call('GET', '/api/side-windows?collected=1&workspace=desk&limit=2');
  assert.deepEqual(page.body.sides[0], (await call('GET', '/api/side-windows?ids=c-new')).body.sides[0], 'same row shape as the read by id');
  assert.deepEqual((await call('GET', '/api/side-windows?collected=1&workspace=nobody')).body, { sides: [], nextCursor: null });
});

test('按 id 读：只回给了的那几扇副窗，主窗、不认识的不回，收起的照样回', async t => {
  const { call } = await fixture(t);
  const read = await call('GET', '/api/side-windows?ids=c-old-2,awake-1,main,nobody');
  assert.equal(read.status, 200);
  assert.deepEqual(Object.keys(read.body), ['sides']);
  assert.deepEqual(read.body.sides.map(item => item.id).sort(), ['awake-1', 'c-old-2']);
  const tooMany = Array.from({ length: 201 }, (_, at) => `w${at}`).join(',');
  const rejected = await call('GET', `/api/side-windows?ids=${tooMany}`);
  assert.equal(rejected.status, 400);
  assert.equal(rejected.body.code, 'bad_request');
  assert.equal((await call('GET', `/api/side-windows?ids=${tooMany.split(',').slice(0, 200).join(',')}`)).status, 200);
  assert.equal((await call('GET', '/api/side-windows?ids=')).status, 400);
});

test('按线读：主线名或分支名对上的才回，空线名 400', async t => {
  const { call } = await fixture(t);
  const main = await call('GET', `/api/side-windows?thread=${encodeURIComponent('另一条')}`);
  assert.deepEqual(main.body.sides.map(item => item.id), ['awake-1']);
  const branch = await call('GET', `/api/side-windows?thread=${encodeURIComponent('分支-c-mid')}`);
  assert.deepEqual(branch.body.sides.map(item => item.id), ['c-mid']);
  const empty = await call('GET', '/api/side-windows?thread=');
  assert.equal(empty.status, 400);
  assert.equal(empty.body.code, 'bad_request');
});

test('按线读多条：同名参数重复带，1～200 条；有空名、超过 200 条 400', async t => {
  const { call } = await fixture(t);
  const threads = names => `/api/side-windows?${names.map(name => `thread=${encodeURIComponent(name)}`).join('&')}`;
  const two = await call('GET', threads(['另一条', '分支-c-mid']));
  assert.deepEqual(two.body.sides.map(item => item.id).sort(), ['awake-1', 'c-mid']);
  const filler = count => Array.from({ length: count }, (_, at) => `没有的线-${at}`);
  const many = await call('GET', threads([...filler(198), '另一条', '分支-c-mid']));
  assert.equal(many.status, 200, 'more than 20 repeats still read as a list');
  assert.deepEqual(many.body.sides.map(item => item.id).sort(), ['awake-1', 'c-mid']);
  for (const names of [[...filler(199), '另一条', '分支-c-mid'], ['另一条', ''], [...filler(30), '']]) {
    const rejected = await call('GET', threads(names));
    assert.equal(rejected.status, 400, `${names.length}`);
    assert.equal(rejected.body.code, 'bad_request');
    assert.equal(typeof rejected.body.error, 'string');
  }
  assert.equal((await call('GET', `/api/side-windows?thread[x]=${encodeURIComponent('另一条')}`)).status, 400);
});

test('游标：乱串、别的工作区的、时刻或位置不是整数的都 400 invalid_cursor', async t => {
  const { call } = await fixture(t);
  const first = await call('GET', '/api/side-windows?collected=1&workspace=desk&limit=2');
  const good = decodeCursor(first.body.nextCursor);
  const bad = [
    'not*base64',
    encodeCursor({ ...good, workspace: 'idle' }),
    encodeCursor({ ...good, at: 'x' }),
    encodeCursor({ ...good, pos: 1.5 }),
    encodeCursor({ ...good, v: 2 }),
  ];
  for (const cursor of bad) {
    const read = await call('GET', `/api/side-windows?collected=1&workspace=desk&cursor=${encodeURIComponent(cursor)}`);
    assert.equal(read.status, 400, cursor);
    assert.deepEqual(read.body, { code: 'invalid_cursor' }, cursor);
  }
  const other = await call('GET', `/api/side-windows?collected=1&workspace=idle&cursor=${first.body.nextCursor}`);
  assert.equal(other.status, 400);
  assert.equal((await call('GET', '/api/side-windows?collected=yes&workspace=desk')).status, 400);
  assert.equal((await call('GET', '/api/side-windows?collected=1')).status, 400);
});

test('三种读法同时带只认第一个：ids 在 thread 前，thread 在 collected 前', async t => {
  const { call } = await fixture(t);
  const both = await call('GET', `/api/side-windows?thread=${encodeURIComponent('另一条')}&ids=c-mid&collected=1&workspace=desk`);
  assert.deepEqual(both.body, { sides: [(await call('GET', '/api/side-windows?ids=c-mid')).body.sides[0]] });
  const threadFirst = await call('GET', `/api/side-windows?collected=1&workspace=desk&thread=${encodeURIComponent('另一条')}`);
  assert.deepEqual(threadFirst.body.sides.map(item => item.id), ['awake-1']);
});

function sideOnly(agent) {
  return Boolean(agent.side);
}

function collectedRoster(count, { stamped = true } = {}) {
  return Array.from({ length: count }, (_, at) => sideRow(`s${at}`, 'desk', stamped && at % 3 ? { collectedAt: T0 + (at % 5) } : {}));
}

test('翻页途中接回游标那扇、删掉排在前面的一扇、新收起一扇：后面几页不漏、不出现新收起那扇', () => {
  const roster = collectedRoster(12);
  const order = collectedPage(roster, 'desk', { cursor: null, limit: 100 }, sideOnly).agents.map(agent => agent.id);
  const first = collectedPage(roster, 'desk', { cursor: null, limit: 4 }, sideOnly);
  const cursor = decodeCursor(first.nextCursor);
  const shownFirst = first.agents.map(agent => agent.id);

  const after = roster.map(agent => ({ ...agent, side: { ...agent.side } }));
  after.find(agent => agent.id === cursor.id).side.collected = false;
  after.splice(after.findIndex(agent => agent.id === shownFirst[0]), 1);
  after.find(agent => agent.id === order.at(-1)).side.collectedAt = T0 + 100;

  const rest = [];
  let next = cursor;
  for (let round = 0; round < 20 && next; round += 1) {
    const page = collectedPage(after, 'desk', { cursor: next, limit: 4 }, sideOnly);
    rest.push(...page.agents.map(agent => agent.id));
    next = page.nextCursor && decodeCursor(page.nextCursor);
  }
  const expected = order.slice(4).filter(id => id !== order.at(-1));
  assert.deepEqual(rest, expected);
});

test('游标那扇还在：删掉排在它前面的一扇以后照它现在的位置接，不重显它', () => {
  const roster = collectedRoster(9, { stamped: false });
  const first = collectedPage(roster, 'desk', { cursor: null, limit: 3 }, sideOnly);
  const cursor = decodeCursor(first.nextCursor);
  const after = roster.filter(agent => agent.id !== 's0');
  const second = collectedPage(after, 'desk', { cursor, limit: 3 }, sideOnly);
  assert.deepEqual(first.agents.map(agent => agent.id), ['s8', 's7', 's6']);
  assert.deepEqual(second.agents.map(agent => agent.id), ['s5', 's4', 's3']);
});

test('每次回的条数只跟页大小有关：收起 10 / 100 / 1,000 扇三档', () => {
  for (const count of [10, 100, 1000]) {
    const roster = collectedRoster(count);
    const read = sideRead({ collected: '1', workspace: 'desk' });
    const page = collectedPage(roster, 'desk', read, sideOnly);
    assert.equal(page.agents.length, Math.min(count, 50), `${count}`);
    assert.equal(page.nextCursor === null, count <= 50, `${count}`);
    assert.deepEqual(pickSides(roster, { ids: ['s1', 's2', 'nobody'] }, sideOnly).map(agent => agent.id), ['s1', 's2']);
    assert.deepEqual(pickSides(roster, { threads: ['分支-s3'] }, sideOnly).map(agent => agent.id), ['s3']);
  }
  assert.equal(sideRead({ collected: '1', workspace: 'desk', limit: '999' }).limit, 200);
});

function collectRig(t, clock, heldNotes) {
  const dir = temporaryRoot(t).root;
  const agentsFile = path.join(dir, 'agents.json');
  const workspaces = [{ id: 'desk', displayName: 'Desk', workDir: dir }];
  const placed = row => ({ ...row, workDir: dir, ...(row.side ? { side: { ...row.side, resume: 'session' } } : {}) });
  const roster = [
    windowRow('main', 'desk'),
    sideRow('old-1', 'desk', { collectedAt: T0 + 1 }),
    sideRow('old-2', 'desk', { collectedAt: T0 + 2 }),
    sideRow('slow', 'desk', { collected: false }),
    sideRow('fast', 'desk', { collected: false }),
  ].map(placed);
  fs.writeFileSync(agentsFile, JSON.stringify({ workspaces, agents: roster }, null, 2));
  const store = open(path.join(dir, 'test.db'));
  t.after(() => store.close());
  ensure(store.db);
  const thread = store.db.prepare(`INSERT INTO threads (name, owner, status, goal, next, prev, project, kind, parent, holder)
    VALUES (?, 'tester', 'building', '目标', '下一步', NULL, 'mousecrew', ?, ?, '')`);
  thread.run('主线', 'main', '');
  for (const row of roster.filter(item => item.side)) thread.run(row.side.branch, 'branch', '主线');
  const registry = new Map(roster.map(row => [row.id, row]));
  for (const id of ['slow', 'fast']) {
    registry.get(id)._rt = { state: 'idle', proc: {}, currentJob: null, backgroundTaskCount: () => 0,
      _backgroundWakePending: false, _backgroundTurn: null, _claudeFollowupsPending: [], status: () => ({}), stop() {} };
  }
  const manager = Object.assign(new EventEmitter(), {
    get: id => registry.get(id) || null,
    list: () => [...registry.values()],
    add: () => true,
    rename(id, cfg) { const old = registry.get(id); if (old?._rt) cfg._rt = old._rt; registry.set(id, cfg); return true; },
    runtime: id => registry.get(id)?._rt || null,
    prepareOrderResume() {}, recordOrder() {},
    sendBackgroundMessage: id => heldNotes[id] || Promise.resolve({ text: '' }),
  });
  const rosterStore = createRosterStore({ manager, identity: { replace() {} }, workspace: { refresh() {} },
    config: { workspaces }, roster, agentsFile });
  const sides = createSideWindows({ manager, rosterStore, store, homeBridge: null,
    logbook: { append() {} }, now: () => clock.now, collectTimeoutMs: 5000 });
  const commit = next => rosterStore.commitRoster(next, rosterStore.workspaces, () => {});
  return {
    sides,
    add: row => { registry.set(row.id, placed(row)); commit([...rosterStore.roster, placed(row)]); },
    drop: id => commit(rosterStore.roster.filter(row => row.id !== id)),
  };
}

for (const [label, step] of [['钟在走', 10], ['钟没动', 0]]) {
  test(`慢窗先开始收、快窗先落盘：第一页之后才落盘的慢窗这一轮翻不到（${label}）`, async t => {
    const clock = { now: T0 + 100 };
    let release;
    const { sides } = collectRig(t, clock, { slow: new Promise(resolve => { release = resolve; }) });
    const slow = sides.collect('slow');
    clock.now += step;
    await sides.collect('fast');
    const first = sides.collectedSides('desk', { cursor: null, limit: 1 });
    assert.deepEqual(first.sides.map(item => item.id), ['fast']);
    clock.now += step;
    release({ text: '' });
    await slow;
    const rest = sides.collectedSides('desk', { cursor: decodeCursor(first.nextCursor), limit: 10 });
    assert.deepEqual(rest.sides.map(item => item.id), ['old-2', 'old-1']);
    const fresh = sides.collectedSides('desk', { cursor: null, limit: 10 });
    assert.deepEqual(fresh.sides.map(item => item.id), ['slow', 'fast', 'old-2', 'old-1']);
  });
}

test('游标那扇第一页之后被移出名册、钟又往回拨，后收完的慢窗照样翻不到', async t => {
  const clock = { now: T0 + 100 };
  let release;
  const { sides, drop } = collectRig(t, clock, { slow: new Promise(resolve => { release = resolve; }) });
  const slow = sides.collect('slow');
  clock.now += 10;
  await sides.collect('fast');
  const first = sides.collectedSides('desk', { cursor: null, limit: 1 });
  assert.deepEqual(first.sides.map(item => item.id), ['fast']);
  drop('fast');
  clock.now = T0 + 50;
  release({ text: '' });
  await slow;
  const rest = sides.collectedSides('desk', { cursor: decodeCursor(first.nextCursor), limit: 10 });
  assert.deepEqual(rest.sides.map(item => item.id), ['old-2', 'old-1']);
  const fresh = sides.collectedSides('desk', { cursor: null, limit: 10 });
  assert.deepEqual(fresh.sides.map(item => item.id), ['slow', 'old-2', 'old-1']);
});

test('不是收窗进名册的那扇被翻成游标、又移出名册，之后收起的照样翻不到', async t => {
  const clock = { now: T0 + 100 };
  const { sides, add, drop } = collectRig(t, clock, {});
  add(sideRow('back', 'desk', { collectedAt: T0 + 90 }));
  const first = sides.collectedSides('desk', { cursor: null, limit: 1 });
  assert.deepEqual(first.sides.map(item => item.id), ['back']);
  drop('back');
  clock.now = T0 + 50;
  await sides.collect('fast');
  const rest = sides.collectedSides('desk', { cursor: decodeCursor(first.nextCursor), limit: 10 });
  assert.deepEqual(rest.sides.map(item => item.id), ['old-2', 'old-1']);
});

test('收起时刻钟：比启动时名册里的、盖过的、翻页时见过的、现在名册里的都晚', () => {
  const clock = collectedClock([sideRow('a', 'desk', { collectedAt: T0 + 5 }), sideRow('b', 'desk'), windowRow('main', 'desk')]);
  assert.equal(clock.stamp([], T0 + 1), T0 + 6, '启动时在名册里、后来移走了');
  assert.equal(clock.stamp([], T0 + 9), T0 + 9, '钟比见过的都晚就用钟');
  assert.equal(clock.stamp([], T0 + 9), T0 + 10, '同一毫秒');
  assert.equal(clock.stamp([sideRow('c', 'desk', { collectedAt: T0 + 40 })], T0), T0 + 41, '现在名册里的');
  clock.see([sideRow('d', 'desk', { collectedAt: T0 + 70 })]);
  assert.equal(clock.stamp([], T0), T0 + 71, '翻页时见过、后来移走了');
  assert.equal(collectedClock([windowRow('main', 'desk')]).stamp([], T0), T0, '什么都没见过');
});
