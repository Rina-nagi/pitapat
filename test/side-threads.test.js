'use strict';

const test = require('node:test');
const cleanupDirs = [];
test.after(() => {
  for (const dir of cleanupDirs) fs.rmSync(dir, { recursive: true, force: true });
});

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { open } = require('../src/db');
const { ensure } = require('../src/lib/schema-metadata');
const { createThread } = require('../src/lib/thread-create');
const { createSideThreads } = require('../src/lib/side-threads');
const { createThreadReads } = require('../src/lib/thread-reads');
const { DatabaseSync } = require('node:sqlite');
const { makeOldDb } = require('./old-threads-fixture');

test('allOrders reads the same brief fields in both builds by ids in batches of 200 and rejects unreadable home replies', async t => {
  const { store, threads } = localRig(t);
  store.order.create.run({ id: 'APP-001', project_id: null, title: 'brief', description: null,
    status: 'closed', assignee: 'shu', repo: null, created_by: 'shu', timeline: '[]' });
  store.order.create.run({ id: 'APP-002', project_id: null, title: 'other', description: null,
    status: 'closed', assignee: 'shu', repo: null, created_by: 'shu', timeline: '[]' });
  store.db.prepare('UPDATE work_orders SET thread=?, git_branch=? WHERE id=?').run('main', 'branch', 'APP-001');
  const local = await threads.allOrders(['APP-001']);
  assert.equal(local.length, 1, 'only the asked ids come back');
  assert.deepEqual(Object.keys(local[0]), ['id', 'status', 'thread', 'updated_at', 'completed_at', 'git_branch']);
  assert.deepEqual(await threads.allOrders([]), [], 'no ids means no read at all');
  const endpoints = [];
  const homeBridge = { async requestData(method, endpoint) {
    endpoints.push(endpoint); assert.equal(method, 'get');
    return [{ id: 'APP-001', status: 'closed', thread: 'main', updated_at: null, completed_at: null, git_branch: 'branch' }];
  } };
  const home = createSideThreads({ store: null, homeBridge });
  const read = await home.allOrders(['APP-001']);
  assert.deepEqual(read.map(row => row.id), ['APP-001']);
  assert.deepEqual(endpoints, ['/api/orders?ids=APP-001&brief=1']);
  const many = Array.from({ length: 450 }, (_, index) => `APP-${index + 1}`);
  endpoints.length = 0;
  await home.allOrders(many);
  assert.equal(endpoints.length, 3, '450 ids read in batches of at most 200');
  assert.ok(endpoints.every(endpoint => decodeURIComponent(endpoint.split('ids=')[1].split('&')[0]).split(',').length <= 200));
  for (const value of [{ nope: [] }, { orders: [null] }, { orders: [{ id: 'APP-001' }] }]) {
    homeBridge.requestData = async () => value;
    await assert.rejects(home.allOrders(['APP-001']), /unreadable/);
  }
});

function localRig(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'side-threads-'));
  cleanupDirs.push(dir);
  const store = open(path.join(dir, 'test.db'));
  t.after(() => store.close());
  ensure(store.db);
  const project = { id: 'app', name: 'App', prefix: 'APP', archived_at: null };
  const registry = { find: id => id === project.id ? project : null, records: () => [project] };
  const make = (input) => createThread({ store, config: registry, input });
  const threads = createSideThreads({ store, homeBridge: null, threadReads: createThreadReads({ store }), createThread: make });
  return { store, make, threads };
}

function main(make, name) {
  const result = make({ name, owner: 'shu', project: 'app', kind: 'main' });
  assert.equal(result.ok, true, JSON.stringify(result));
}

test('generic branch lookup uses the workspace owner so a later main finds the same branch', async (t) => {
  const { make, threads } = localRig(t);
  const parent = { id: 'window-a', workspace: 'workspace-a', displayName: '阿福' };
  for (const name of ['主线一', '主线二', '主线三']) main(make, name);
  assert.equal(make({
    name: '阿福 · 主线一', owner: 'workspace-a', project: 'app', kind: 'branch', parent: '主线一',
  }).ok, true);
  assert.equal(make({
    name: '别鼠 · 主线二', owner: 'window-b', project: 'app', kind: 'branch', parent: '主线二',
  }).ok, true);

  assert.equal((await threads.branchFor(parent, '主线一')).name, '阿福 · 主线一');
  assert.equal(await threads.branchFor(parent, '主线二'), null, 'another window owner is not reused');
  assert.equal(await threads.openBranch(parent, '主线二', 'app'), '阿福 · 主线二');
  assert.equal((await threads.branchFor(parent, '主线二')).owner, 'workspace-a');
  assert.equal((await threads.branchFor({ ...parent, id: 'later-main' }, '主线二')).name, '阿福 · 主线二');
  assert.equal(await threads.branchFor(parent, '主线三'), null);
  assert.equal(await threads.openBranch(parent, '主线三', 'app'), '阿福 · 主线三');
});

test('generic open rows exclude private threads from side-window and handoff choices', async (t) => {
  const { make, threads } = localRig(t);
  assert.equal(make({ name: 'public', owner: 'shu', project: 'app' }).ok, true);
  assert.equal(make({ name: 'private', owner: 'shu', space: 'private', goal: 'g', next: 'n' }).ok, true);
  assert.deepEqual((await threads.openRows()).map(row => row.name), ['public']);
});

test('generic branch create returns the shared thread-create collision and rejects archived mains', async (t) => {
  const { store, make, threads } = localRig(t);
  const parent = { id: 'window-a', displayName: '阿福' };
  main(make, '撞名线');
  assert.equal(make({ name: '阿福 · 撞名线', owner: 'other', project: 'app' }).ok, true);
  await assert.rejects(
    threads.openBranch(parent, '撞名线', 'app'),
    (error) => error.code === 'thread_exists' && error.status === 409,
  );
  store.thread.archive.run('撞名线');
  await assert.rejects(threads.mainThread('撞名线'), (error) => error.code === 'thread_unavailable');
});

test('orderRow is the one generic order reader for status, timeline and thread', async (t) => {
  const { store, threads } = localRig(t);
  store.order.create.run({
    id: 'APP-1', project_id: null, title: 'landed', description: null,
    status: 'pending_restart', assignee: 'shu', repo: null, created_by: 'shu', timeline: '[]',
  });
  store.db.prepare('UPDATE work_orders SET thread=? WHERE id=?').run('主线一', 'APP-1');
  assert.equal((await threads.orderRow('APP-1')).status, 'pending_restart');
  assert.equal((await threads.orderRow('APP-1')).timeline, '[]');
  assert.equal((await threads.orderRow('APP-1')).thread, '主线一');
  await assert.rejects(threads.orderRow('APP-404'), (error) => error.code === 'order_lookup');
});

test('generic getThreadWithDiscussion delegates to the same local reader', async (t) => {
  const { make, threads } = localRig(t);
  main(make, '主线一');
  const direct = await threads.getThread('主线一');
  const withDiscussion = await threads.getThreadWithDiscussion('主线一');
  assert.deepEqual(withDiscussion, direct, 'local byThread already carries discussing-phase lines');
  assert.equal(await threads.getThreadWithDiscussion(''), null);
});

test('home getThreadWithDiscussion asks exactly ?discussion=1 and keeps folded lines', async () => {
  const calls = [];
  const homeBridge = { async requestData(method, endpoint) {
    calls.push({ method, endpoint });
    if (endpoint === '/api/threads/%E6%94%AF%E7%BA%BF?discussion=1') {
      return { name: '支线', status: 'building',
        log: [{ who: 'a', date: '2026-11-06', what: '升格后的行' }],
        discussion_log: [{ who: 'a', date: '2026-11-05', what: '讨论期的行' }] };
    }
    if (endpoint.startsWith('/api/threads/')) return { name: '支线', status: 'building', log: [] };
    return { error: 'missing' };
  } };
  const threads = createSideThreads({ store: null, homeBridge });

  const row = await threads.getThreadWithDiscussion('支线');
  assert.equal(row.log[0].what, '升格后的行');
  assert.equal(row.discussion_log[0].what, '讨论期的行',
    'the server only folds discussion lines back out when asked');
  assert.deepEqual(calls, [{ method: 'get', endpoint: '/api/threads/%E6%94%AF%E7%BA%BF?discussion=1' }],
    'a bare GET would come back without the folded lines');
});

test('home orderRow keeps one whole-row request and unreadable order lists fail closed', async () => {
  const calls = [];
  const homeBridge = { async requestData(method, endpoint) {
    calls.push({ method, endpoint });
    if (endpoint === '/api/orders/APP-1') {
      return { id: 'APP-1', thread: '主线一', status: 'closed', timeline: '[]' };
    }
    if (endpoint === '/api/orders?brief=1&thread=%E4%B8%BB%E7%BA%BF%E4%B8%80') return { unexpected: true };
    return { error: 'missing' };
  } };
  const threads = createSideThreads({ store: null, homeBridge });
  assert.equal((await threads.orderRow('APP-1')).status, 'closed');
  assert.equal((await threads.orderRow('APP-1')).thread, '主线一');
  await assert.rejects(threads.threadOrders('主线一'), /unreadable reply/);
  assert.deepEqual(calls, [
    { method: 'get', endpoint: '/api/orders/APP-1' },
    { method: 'get', endpoint: '/api/orders/APP-1' },
    { method: 'get', endpoint: '/api/orders?brief=1&thread=%E4%B8%BB%E7%BA%BF%E4%B8%80' },
  ]);
});

test('home threadOrders asks for this thread only; a home that ignores the thread filter still yields only this thread', async () => {
  const rows = [
    { id: 'APP-1', thread: '甲 · 主线', status: 'closed', title: '一', assignee: 'a', timeline: '[]' },
    { id: 'APP-2', thread: '乙', status: 'in_progress', title: '二', assignee: 'b' },
  ];
  for (const honours of [true, false]) {
    const endpoints = [];
    const homeBridge = { async requestData(method, endpoint) {
      endpoints.push(`${method} ${endpoint}`);
      const thread = new URL(endpoint, 'http://home').searchParams.get('thread');
      return honours ? rows.filter(row => row.thread === thread) : rows;
    } };
    const orders = await createSideThreads({ store: null, homeBridge }).threadOrders('甲 · 主线');
    assert.deepEqual(orders, [{ id: 'APP-1', status: 'closed', title: '一', assignee: 'a' }], String(honours));
    assert.deepEqual(endpoints, ['get /api/orders?brief=1&thread=%E7%94%B2+%C2%B7+%E4%B8%BB%E7%BA%BF'], String(honours));
  }
});

test('home branch lookup pages by parent and owner in all three cases', async () => {
  const rows = [
    { thread: '梅鼠 · 主线一', owner: 'mouse-a', kind: '分支', parent: '主线一' },
    { thread: '别鼠 · 主线二', owner: 'mouse-b', kind: '分支', parent: '主线二' },
  ];
  const calls = [];
  const homeBridge = { threadProtocol: new (require('../src/lib/HomeThreadProtocol'))('external'),
    async requestData(method, endpoint, body) {
    calls.push({ method, endpoint, body });
    if (endpoint.startsWith('/api/threads?')) {
      const url = new URL(endpoint, 'http://local');
      assert.equal(url.searchParams.get('limit'), '1');
      return { threads: rows.filter(row => row.parent === url.searchParams.get('parent')
        && row.owner === url.searchParams.get('owner')).slice(0, 1), nextCursor: null };
    }
    if (method === 'post' && endpoint === '/api/threads') {
      rows.push({ thread: body.thread, owner: body.owner, kind: body.kind, parent: body.parent });
      return { ok: true };
    }
    if (endpoint.startsWith('/api/threads/')) return { thread: 'x', status: '已归档' };
    return {};
  } };
  const threads = createSideThreads({ store: null, homeBridge });
  const parent = { id: 'window-a', displayName: '旧窗名', mouseName: '梅鼠',
    homeIdentity: { id: 'old-window-address' }, workspaceIdentity: { id: 'mouse-a', aliases: ['梅鼠'] } };

  assert.equal((await threads.branchFor(parent, '主线一')).thread, '梅鼠 · 主线一');
  assert.equal(await threads.branchFor(parent, '主线二'), null);
  assert.equal(await threads.openBranch(parent, '主线二', 'project-a'), '梅鼠 · 主线二');
  assert.equal(await threads.branchFor(parent, '主线三'), null);
  assert.equal(await threads.openBranch(parent, '主线三', 'project-a'), '梅鼠 · 主线三');

  const posts = calls.filter((call) => call.method === 'post');
  assert.deepEqual(posts.map((call) => call.body), [
    { thread: '梅鼠 · 主线二', owner: 'mouse-a', goal: '', next: '', prev: '',
      project: 'project-a', kind: '分支', parent: '主线二', map_item: '', holder: '' },
    { thread: '梅鼠 · 主线三', owner: 'mouse-a', goal: '', next: '', prev: '',
      project: 'project-a', kind: '分支', parent: '主线三', map_item: '', holder: '' },
  ]);
  await assert.rejects(threads.mainThread('归档线'), (error) => error.code === 'thread_unavailable');
});

test('the threads facade carries store and homeBridge for upper-block readers', async (t) => {
  const { store, threads } = localRig(t);
  assert.equal(threads.store, store);
  assert.equal(threads.homeBridge, null);
  const homeBridge = { requestData: async () => ({}) };
  const bridged = createSideThreads({ store, homeBridge });
  assert.equal(bridged.homeBridge, homeBridge);
});

test('home array timelines become local strings before dispatcher and close readers consume them', async () => {
  const { dispatcherOf, isCancelClose } = require('../src/lib/order-state-machine');
  const { closeKind, orderLanded } = require('../src/lib/thread-metadata');
  const timeline = [{ from: 'draft', status: 'assigned', actor: 'dispatcher' },
    { from: 'auditing', status: 'closed' }];
  const response = { id: 'APP-1', thread: 'line', status: 'closed', timeline };
  const threads = createSideThreads({ store: null, homeBridge: { requestData: async () => response } });
  const row = await threads.orderRow('APP-1');
  assert.equal(row.timeline, JSON.stringify(timeline));
  assert.equal(dispatcherOf(row), 'dispatcher');
  assert.equal(closeKind(row, isCancelClose), 'closed_done');
  assert.equal(orderLanded(row, isCancelClose), true);
  assert.equal((await threads.orderRow('APP-1')).thread, 'line');
  assert.equal(response.timeline, timeline);
  timeline.at(-1).cancelled = true;
  assert.equal(closeKind(await threads.orderRow('APP-1'), isCancelClose), 'cancelled');
  assert.equal(orderLanded(await threads.orderRow('APP-1'), isCancelClose), false);
});

for (const kind of ['external', 'mousecrew']) {
  test(`home ${kind} thread protocol sends all four requests through the side threads entry`, async () => {
    const HomeThreadProtocol = require('../src/lib/HomeThreadProtocol');
    const calls = [];
    const homeBridge = { threadProtocol: new HomeThreadProtocol(kind),
      async requestData(method, endpoint, body) {
        calls.push({ method, endpoint, body });
        return method === 'get' ? [] : { ok: true };
      } };
    const threads = createSideThreads({ store: null, homeBridge });
    const mouse = { id: 'local', displayName: 'Fixture', workspaceIdentity: { id: 'remote' } };
    assert.equal(await threads.branchFor(mouse, 'Topic'), null);
    assert.equal(await threads.openBranch(mouse, 'Topic', 'project'), 'Fixture · Topic');
    assert.equal((await threads.openMain(mouse, 'Topic', 'project')).name, 'Topic');
    assert.equal(await threads.writeHolder('Fixture · Topic', 'window'), true);
    const shell = kind === 'mousecrew';
    assert.deepEqual(calls, [
      { method: 'get', endpoint: `/api/threads?parent=Topic&kind=${encodeURIComponent(shell ? 'branch' : '分支')}&owner=remote&limit=1`, body: undefined },
      { method: 'post', endpoint: '/api/threads', body: {
        ...(shell ? { name: 'Fixture · Topic' } : { thread: 'Fixture · Topic' }), owner: 'remote',
        goal: '', next: '', prev: '', project: 'project', kind: shell ? 'branch' : '分支', parent: 'Topic', map_item: '', holder: '',
      } },
      { method: 'post', endpoint: '/api/threads', body: {
        ...(shell ? { name: 'Topic' } : { thread: 'Topic' }), owner: 'remote',
        goal: '', next: '', prev: '', project: 'project', kind: shell ? 'main' : '主线', parent: '', map_item: '', holder: '',
      } },
      { method: 'patch', endpoint: `/api/threads/${encodeURIComponent('Fixture · Topic')}`,
        body: shell ? { field: 'holder', value: 'window' } : { holder: 'window' } },
    ]);
  });
}

test('writeLog posts to the home bridge with no_plan_change like thread_log', async t => {
  const sent = [];
  const homeBridge = { async requestData(method, endpoint, body) {
    sent.push({ method, endpoint, body });
    return { ok: true };
  } };
  const threads = createSideThreads({ store: null, homeBridge });
  await threads.writeLog('记忆库整理', '示例甲', '压缩归线：这一段落了索引');
  assert.deepEqual(sent, [{
    method: 'post',
    endpoint: `/api/threads/${encodeURIComponent('记忆库整理')}/log`,
    body: { who: '示例甲', what: '压缩归线：这一段落了索引', no_plan_change: true },
  }]);
  homeBridge.requestData = async () => ({ error: 'thread_unavailable', status: 404 });
  await assert.rejects(threads.writeLog('没影', '示例甲', 'x'), /thread_unavailable/);
});

test('writeLog without a home bridge writes the local thread_log table', async t => {
  const { store, make, threads } = localRig(t);
  await make({ name: '本地线', owner: 'shu', project: 'app' });
  await threads.writeLog('本地线', '示例甲', '压缩归线：本机库这一条');
  const row = store.db.prepare('SELECT thread_name, who, what FROM thread_log').get();
  assert.equal(row.thread_name, '本地线');
  assert.equal(row.who, '示例甲');
  assert.equal(row.what, '压缩归线：本机库这一条');
  await assert.rejects(threads.writeLog('不存在的线', '示例甲', 'x'), /thread_unavailable|missing|archived/);
});

test('home orderTitles asks once per 200 ids with brief=title and keeps only the asked rows', async () => {
  const ids = Array.from({ length: 201 }, (_, index) => `APP-${index + 1}`);
  const calls = [];
  const homeBridge = { async requestData(method, endpoint) {
    calls.push({ method, endpoint });
    const asked = new URL(endpoint, 'http://home').searchParams.get('ids').split(',');
    // A home that ignores ?ids answers with orders nobody asked for; APP-2 is gone.
    return [...asked, 'APP-999'].filter(id => id !== 'APP-2').map(id => ({ id, title: `单名 ${id}`, status: 'closed' }));
  } };
  const titles = await createSideThreads({ store: null, homeBridge }).orderTitles([...ids, 'APP-1', 'APP-1']);
  assert.deepEqual(calls, [
    { method: 'get', endpoint: `/api/orders?ids=${encodeURIComponent(ids.slice(0, 200).join(','))}&brief=title` },
    { method: 'get', endpoint: '/api/orders?ids=APP-201&brief=title' },
  ]);
  assert.deepEqual([...titles.keys()], ids);
  assert.equal(titles.get('APP-1'), '单名 APP-1');
  assert.equal(titles.get('APP-201'), '单名 APP-201');
  assert.equal(titles.get('APP-2'), null);
});

test('home orderTitles keeps only each batch’s own rows: a later batch that cannot be read stays null', async () => {
  const ids = Array.from({ length: 201 }, (_, index) => `APP-${index + 1}`);
  let batch = 0;
  const homeBridge = { async requestData() {
    batch += 1;
    // The first batch comes back as every order, the second batch's one included.
    return batch === 1 ? ids.map(id => ({ id, title: `单名 ${id}` })) : { error: 'not a list' };
  } };
  const titles = await createSideThreads({ store: null, homeBridge }).orderTitles(ids);
  assert.equal(batch, 2);
  assert.equal(titles.get('APP-200'), '单名 APP-200');
  assert.equal(titles.get('APP-201'), null);
});

test('home orderTitles reads one order at a time when the home refuses brief=title with 400', async () => {
  const ids = Array.from({ length: 12 }, (_, index) => `APP-${index + 1}`);
  const reads = new Map();
  let inFlight = 0;
  let peak = 0;
  const homeBridge = { async requestData(method, endpoint) {
    if (endpoint.startsWith('/api/orders?')) throw Object.assign(new Error('http_400'), { code: 'http_400' });
    const id = decodeURIComponent(endpoint.slice('/api/orders/'.length));
    reads.set(id, (reads.get(id) || 0) + 1);
    inFlight += 1;
    peak = Math.max(peak, inFlight);
    await new Promise(resolve => setTimeout(resolve, 5));
    inFlight -= 1;
    return id === 'APP-3' ? { error: 'order not found' } : { id, title: `单名 ${id}` };
  } };
  const titles = await createSideThreads({ store: null, homeBridge }).orderTitles([...ids, ...ids]);
  assert.deepEqual([...reads.keys()].sort(), [...ids].sort());
  assert.deepEqual([...reads.values()], ids.map(() => 1));
  assert.ok(peak > 1, `reads ran one at a time (peak ${peak})`);
  assert.ok(peak <= 8, `more than eight reads at once (peak ${peak})`);
  assert.equal(titles.get('APP-3'), null);
  assert.equal(titles.get('APP-4'), '单名 APP-4');
});

test('home orderTitles leaves every title null without per-order reads when the batch cannot be read', async () => {
  const ids = ['APP-1', 'APP-2'];
  for (const answer of [
    async () => { throw Object.assign(new Error('network'), { code: 'network' }); },
    async () => { throw Object.assign(new Error('http_404'), { code: 'http_404' }); },
    async () => ({ orders: [{ id: 'APP-1', title: '不是数组' }] }),
  ]) {
    const endpoints = [];
    const homeBridge = { async requestData(method, endpoint) { endpoints.push(endpoint); return answer(); } };
    const titles = await createSideThreads({ store: null, homeBridge }).orderTitles(ids);
    assert.deepEqual(endpoints, ['/api/orders?ids=APP-1%2CAPP-2&brief=title']);
    assert.deepEqual([...titles.entries()], [['APP-1', null], ['APP-2', null]]);
  }
});

test('local thread readers bound active, owner and main lists to one page', async t => {
  const { store, make, threads } = localRig(t);
  for (let index = 0; index < 260; index += 1) main(make, `main-${index}`);
  store.db.prepare("UPDATE threads SET updated_at=printf('2026-11-01 00:%02d:%02d', CAST(substr(name, 6) AS INTEGER) / 60, CAST(substr(name, 6) AS INTEGER) % 60) WHERE name LIKE 'main-%'").run();
  store.db.prepare("UPDATE threads SET status='done', updated_at='2026-11-02 00:00:00' WHERE name IN ('main-1','main-2')").run();
  store.db.prepare("UPDATE threads SET archived_at='2026-01-01', updated_at='2026-11-03 00:00:00' WHERE name='main-3'").run();
  assert.equal(make({ name: 'private', owner: 'shu', space: 'private', goal: 'g', next: 'n' }).ok, true);
  const mains = await threads.mainRows(50);
  assert.equal(mains.length, 50);
  assert.ok(mains.every(row => row.kind === 'main' && row.space === 'public'));
  assert.deepEqual(mains.slice(0, 4).map(row => row.name), ['main-2', 'main-1', 'main-259', 'main-258'],
    'newest first; finished mains stay, archived ones do not');
  const active = await threads.openRows();
  assert.equal(active.length, 200);
  assert.ok(active.every(row => ['discussing', 'building'].includes(row.status)));
  for (let index = 0; index < 210; index += 1) {
    assert.equal(make({ name: `other-${index}`, owner: 'other', kind: 'main', project: 'app' }).ok, true);
  }
  const owned = await threads.ownerRows('shu');
  assert.equal(owned.length, 200);
  assert.ok(owned.every(row => row.owner === 'shu'));
  assert.deepEqual((await threads.namedRows(['main-0', 'main-1', 'main-3', 'private', 'main-0']))
    .map(row => row.name).sort(), ['main-0', 'main-1']);
});

test('local mainRows, openRows and ownerRows run the paged-read statements the scale test measures, through an index', async t => {
  const { store, make, threads } = localRig(t);
  for (let index = 0; index < 30; index += 1) main(make, `main-${index}`);
  const reads = createThreadReads({ store });
  const expected = [{ kind: 'main', limit: '50' }, { status: 'discussing,building', limit: '200' }, { owner: 'shu', limit: '200' }]
    .map(words => reads.sqlForPage(words));
  const prepared = [];
  const prepare = store.db.prepare.bind(store.db);
  store.db.prepare = sql => { prepared.push(sql); return prepare(sql); };
  t.after(() => { delete store.db.prepare; });
  await threads.mainRows(50);
  await threads.openRows();
  await threads.ownerRows('shu');
  assert.deepEqual(prepared, expected.map(query => query.sql));
  for (const query of expected) {
    const plan = prepare(`EXPLAIN QUERY PLAN ${query.sql}`).all(...query.params).map(row => row.detail).join(' | ');
    assert.match(plan, /USING (COVERING )?INDEX/, plan);
    assert.doesNotMatch(plan, /^SCAN threads/m, plan);
  }
});

for (const total of [300, 3000]) {
  test(`migration-failed database with ${total} threads: mainRows and ownerRows take one page of rows from the query`, async t => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'side-threads-old-'));
    cleanupDirs.push(dir);
    const dbPath = makeOldDb(dir, { asks: false });
    const db = new DatabaseSync(dbPath);
    db.exec(`WITH RECURSIVE n(i) AS (SELECT 0 UNION ALL SELECT i + 1 FROM n WHERE i < ${total - 1})
      INSERT INTO threads (name, owner, status, kind, updated_at)
      SELECT printf('old-%05d', i), CASE WHEN i % 2 THEN 'shu' ELSE 'other' END, CASE WHEN i % 7 THEN 'doing' ELSE 'done' END,
        CASE WHEN i % 3 THEN 'main' ELSE 'branch' END, printf('2026-11-01 %02d:%02d:%02d', i / 3600, i / 60 % 60, i % 60) FROM n`);
    db.prepare("UPDATE threads SET archived_at='2026-01-01' WHERE name=?").run(`old-${String(total - 1).padStart(5, '0')}`);
    db.exec('ALTER TABLE thread_plan RENAME TO thread_plan_gone');
    db.close();
    const store = open(dbPath);
    t.after(() => store.close());
    assert.equal(store.threadsMigrationFailed, true, 'the migration must have failed for this fixture');
    const threads = createSideThreads({ store, homeBridge: null, threadReads: createThreadReads({ store }) });
    const expected = store.db.prepare('SELECT name, owner, kind FROM threads WHERE archived_at IS NULL ORDER BY updated_at DESC, name DESC').all();
    let taken = 0;
    const prepare = store.db.prepare.bind(store.db);
    store.db.prepare = sql => {
      const statement = prepare(sql);
      const all = statement.all.bind(statement);
      statement.all = (...params) => { const rows = all(...params); taken += rows.length; return rows; };
      return statement;
    };
    t.after(() => { delete store.db.prepare; });
    assert.deepEqual((await threads.mainRows(50)).map(row => row.name),
      expected.filter(row => row.kind === 'main').slice(0, 50).map(row => row.name), 'newest mains first, finished ones in, archived out');
    assert.equal(taken, 50);
    taken = 0;
    assert.deepEqual((await threads.ownerRows('shu')).map(row => row.name),
      expected.filter(row => row.owner === 'shu').slice(0, 200).map(row => row.name));
    assert.equal(taken, Math.min(200, expected.filter(row => row.owner === 'shu').length));
  });
}

for (const kind of ['external', 'mousecrew']) {
  test(`${kind} mainRows, openRows and ownerRows each read one page and never follow the cursor`, async () => {
    const HomeThreadProtocol = require('../src/lib/HomeThreadProtocol');
    const calls = [];
    const protocol = new HomeThreadProtocol(kind);
    const rows = Array.from({ length: 450 }, (_, index) => ({ name: `main-${index}`, kind: 'main' }));
    const homeBridge = { threadProtocol: protocol, requestData: async (_method, endpoint) => {
      calls.push(endpoint);
      const query = new URL(endpoint, 'http://fixture').searchParams;
      const start = Number(query.get('cursor') || 0);
      const size = Number(query.get('limit'));
      return { threads: rows.slice(start, start + size), nextCursor: start + size < rows.length ? String(start + size) : null };
    } };
    const threads = createSideThreads({ homeBridge });
    assert.deepEqual((await threads.mainRows(50)).map(row => row.name), rows.slice(0, 50).map(row => row.name));
    assert.equal(calls.length, 1);
    const sent = new URL(calls[0], 'http://fixture').searchParams;
    assert.equal(sent.get('kind'), kind === 'mousecrew' ? 'main' : '主线');
    assert.equal(sent.get('limit'), '50');
    assert.equal(sent.has('cursor'), false);
    calls.length = 0;
    assert.equal((await threads.openRows()).length, 200);
    assert.deepEqual(calls, [protocol.listQuery('open')]);
    calls.length = 0;
    assert.equal((await threads.ownerRows('shu')).length, 200);
    assert.deepEqual(calls, [protocol.listQuery('owner', 'shu')]);
  });
}

test('generic orderTitles reads the local store in one query, never one getById per order', async (t) => {
  const { store, threads } = localRig(t);
  for (const id of ['APP-001', 'APP-002']) {
    store.order.create.run({ id, project_id: null, title: `单名 ${id}`, description: null,
      status: 'assigned', assignee: 'shu', repo: null, created_by: 'shu', timeline: '[]' });
  }
  const byIds = store.order.getByIds;
  let queries = 0;
  store.order.getByIds = { all: (...args) => { queries += 1; return byIds.all(...args); } };
  store.order.getById = { get: () => { throw new Error('read one order at a time'); } };
  const titles = await threads.orderTitles(['APP-002', 'APP-001', 'APP-404', 'APP-001']);
  assert.equal(queries, 1);
  assert.deepEqual([...titles.entries()], [['APP-002', '单名 APP-002'], ['APP-001', '单名 APP-001'], ['APP-404', null]]);
});
