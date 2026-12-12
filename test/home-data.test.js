'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const { build } = require('../src/server');
const { normalizeAgent } = require('../src/config');
const {
  VALUE_MAPS,
  homeWriteUnclear,
  mapValue,
  toHomeThreadCreate,
  toHomeThreadPatch,
  toLocalError,
  toLocalMap,
  toLocalRecipients,
  toLocalThread,
} = require('../src/lib/home-data-shape');
const {
  LOCAL_TOKEN, HOME_TOKEN, PROJECTS, HUMAN_FIELD, threadRow, mapTree, askRow, fakeHome, boot,
} = require('./home-data-fixture.cjs');

function counts(db) {
  return Object.fromEntries(['threads', 'thread_plan', 'thread_log', 'work_orders', 'map_items']
    .map(table => [table, db.prepare(`SELECT COUNT(*) n FROM ${table}`).get().n]));
}

test('home data shape uses one bidirectional table and preserves server-only fields', () => {
  for (const [field, pairs] of Object.entries(VALUE_MAPS)) {
    for (const [local, home] of pairs) {
      assert.equal(mapValue(field, local, 'home'), home);
      assert.equal(mapValue(field, home, 'local'), local);
    }
  }
  const local = toLocalThread(threadRow(), HUMAN_FIELD);
  assert.equal(local.name, '主线 · 一');
  assert.equal(local.status, 'doing');
  assert.equal(local.settled, '定稿A');
  assert.equal(local.design_doc, 'docs/a.md');
  assert.equal(local.discussion_log[0].what, 'd1');
  assert.equal(local.kind, 'main');
  assert.equal(local.blocked_by, '依赖');
  assert.equal(local.needs_human, '要拍板');
  assert.equal(local.source, 'fixture');
  assert.equal(local.branches[0].name, '分支一');
  assert.equal(local.branches[0].status, 'todo');
  assert.equal(local.plan[0].order_id, 'APP-001');
  assert.equal(local.archived, false);
  assert.equal(toLocalThread({ ...threadRow(), archived_at: '2026-10-22' }, HUMAN_FIELD).archived, true);
  assert.deepEqual(toHomeThreadPatch({ field: 'blocked_by', value: 'x' }, 'mouse'), { blocked: 'x' });
  assert.deepEqual(toHomeThreadPatch({ field: 'needs_human', value: 'x' }, 'mouse', HUMAN_FIELD), { [HUMAN_FIELD]: 'x' });
  assert.equal(toHomeThreadCreate({ name: 'n', kind: 'branch' }, 'mouse').kind, '分支');
  const mapped = toLocalMap(mapTree());
  assert.equal(mapped.generated_at, 'now');
  assert.equal(mapped.items[0].threads[0].name, '主线 · 一');
  assert.equal(mapped.items[0].threads[0].status, 'doing');
  const summary = { id: 7, text: 'root', done: false, has_children: true };
  const layer = toLocalMap({ project: 'app', item: summary, items: [summary],
    threads: [{ thread: 'line', status: '施工中', kind: '主线', blocked: 'wait' }] });
  assert.deepEqual(layer.item, summary);
  assert.deepEqual(layer.items, [summary]);
  assert.deepEqual(layer.threads, [{ name: 'line', status: 'building', kind: 'main', blocked_by: 'wait' }]);
  const root = { project: 'app', progress: { done: 0, total: 1 }, has_items: true };
  assert.deepEqual(toLocalMap(root), root);
  assert.deepEqual(toLocalError({ error: { code: 'bad_request', message: 'bad', fields: ['x'] } }),
    { error: 'bad_request', detail: 'bad', fields: ['x'] });
  assert.deepEqual(toLocalError({ error: 'not_found', detail: 'gone' }),
    { error: 'not_found', detail: 'gone' });
});

test('legacy thread lists are refused locally; paged filters preserve owner expansion and value mapping', async t => {
  const home = await fakeHome(t);
  const { call } = await boot(t, { home });
  const legacy = await call('GET', '/api/threads?ui=board&owner=one&project=app&kind=main&archived=all');
  assert.equal(legacy.status, 400);
  assert.equal(legacy.body.code, 'list_needs_page');
  assert.equal(home.requests.length, 0);
  const result = await call('GET', '/api/threads?owner=one&project=app&kind=main&archived=all&limit=50');
  assert.equal(result.status, 200, JSON.stringify(result.body));
  assert.deepEqual(result.body.threads.map(row => row.name), ['主线 · 一']);
  assert.equal(home.requests.length, 1);
  const query = new URL(home.requests[0].path, 'http://fixture').searchParams;
  assert.equal(query.get('include_archived'), '1');
  assert.equal(query.get('project'), 'app');
  assert.equal(query.get('kind'), '主线');
  assert.equal(query.get('limit'), '50');
  assert.ok(query.getAll('owner').includes('fixture-mouse'));
});

for (const kind of ['external', 'mousecrew']) {
  test(`${kind} open options keep the workspace project beyond other owners and fall back to held names`, async t => {
    const home = await fakeHome(t);
    home.kind = kind;
    const own = { name: 'own', thread: 'own', owner: 'fixture-mouse', kind: '分支',
      project: 'app', updated_at: '2025-01-01' };
    const held = { name: 'held', thread: 'held', owner: 'other', kind: 'main',
      project: 'app', updated_at: '2024-01-01' };
    const rows = Array.from({ length: 210 }, (_, index) => ({ name: `other-${index}`, thread: `other-${index}`,
      owner: 'other', kind: 'branch', project: 'other-project', updated_at: '2026-01-01' }));
    rows.push(own, held);
    home.read = url => {
      if (url.pathname !== '/api/threads') return undefined;
      const query = url.searchParams;
      let selected = rows;
      if (query.has('owner')) selected = selected.filter(row => row.owner === query.get('owner'));
      if (query.has('kind')) selected = selected.filter(row => ['main', '主线'].includes(row.kind));
      if (query.has('thread')) selected = selected.filter(row => query.getAll('thread').includes(row.name));
      const limit = Number(query.get('limit') || 200);
      return { threads: selected.slice(0, limit), nextCursor: selected.length > limit ? 'more' : null };
    };
    const { call } = await boot(t, { home,
      workspaceList: [{ id: 'seat', displayName: '潮', workDir: os.tmpdir(),
        homeIdentity: { id: 'fixture-mouse', aliases: [] } }],
      windows: [{ id: 'one', workspace: 'seat', transport: 'terminal', terminal: { adapter: 'none' }, repos: ['app'],
        side: { parentThread: 'held', branch: 'held-branch', collected: true } }],
    });
    let result = await call('GET', '/api/window-open-options');
    assert.equal(result.status, 200, JSON.stringify(result.body));
    assert.equal(result.body.workspaces[0].recentProject, 'app', 'the workspace project remains app beyond 200 other owners');
    let queries = home.requests.map(request => new URL(request.path, 'http://fixture').searchParams);
    const owner = queries.find(query => query.has('owner'));
    assert.equal(owner.get('owner'), 'fixture-mouse');
    assert.equal(owner.get('limit'), '200');
    assert.equal(owner.has('kind'), false, 'both branch spellings remain eligible');
    assert.equal(owner.get('space'), kind === 'mousecrew' ? 'public' : '公共');
    assert.equal(queries.some(query => query.has('thread')), false, 'the owner project needs no held-name read');
    home.requests.length = 0;
    own.project = null;
    result = await call('GET', '/api/window-open-options');
    assert.equal(result.status, 200, JSON.stringify(result.body));
    assert.equal(result.body.workspaces[0].recentProject, 'app', 'a held thread supplies the project when no owned branch does');
    queries = home.requests.map(request => new URL(request.path, 'http://fixture').searchParams);
    assert.deepEqual(queries.find(query => query.has('thread')).getAll('thread'), ['held']);
    assert.ok(queries.every(query => query.size > 0), 'no unbounded thread-list request is sent');
  });
}

test('forwarding covers every local data route without writing local tables', async t => {
  const home = await fakeHome(t);
  const { call, ctx } = await boot(t, { home });
  const before = counts(ctx.store.db);

  assert.equal((await call('GET', '/api/threads?owner=one')).status, 400);
  let result = await call('GET', '/api/threads?owner=one&project=app&kind=main&parent=root&archived=all&limit=50');
  assert.equal(result.status, 200);
  assert.equal(result.body.threads.length, 1);
  assert.equal(result.body.threads[0].name, '主线 · 一');
  assert.equal(result.body.threads[0].needs_human, '要拍板');
  assert.equal(Object.hasOwn(result.body.threads[0], HUMAN_FIELD), false);
  assert.equal((await call('GET', '/api/threads?owner=fixture-literal&limit=50')).body.threads[0].owner, 'fixture-literal');
  assert.equal((await call('GET', '/api/threads/主线%20·%20一')).body.name, '主线 · 一');

  result = await call('POST', '/api/threads', {
    name: '新线', owner: 'one', goal: 'g', next: 'n', prev: '旧线', project: 'app',
    kind: 'branch', parent: '主线 · 一', map_item: 7, holder: 'fixture-holder',
  });
  assert.equal(result.status, 200);
  assert.equal(result.body.data.name, '新线');
  const create = home.requests.find(request => request.method === 'POST' && request.path === '/api/threads');
  assert.deepEqual({ owner: create.body.owner, next: create.body.next, prev: create.body.prev, kind: create.body.kind },
    { owner: 'fixture-mouse', next: 'n', prev: '旧线', kind: '分支' });
  assert.equal(home.requests.filter(request => request.path.includes('/api/threads/新线')).length, 0);

  await call('PATCH', '/api/threads/主线%20·%20一', { field: 'status', value: 'doing' });
  await call('PATCH', '/api/threads/主线%20·%20一', { field: 'project', value: 'server-app' });
  await call('PATCH', '/api/threads/主线%20·%20一', { field: 'needs_human', value: '请拍板' });
  await call('POST', '/api/threads/主线%20·%20一/plan', { items: ['one', 'two'] });
  await call('POST', '/api/threads/主线%20·%20一/plan/1/check', {});
  await call('POST', '/api/threads/主线%20·%20一/plan/1/uncheck', {});
  await call('POST', '/api/threads/主线%20·%20一/log', { who: 'one', what: 'changed', plan: ['one', 'two'] });
  await call('POST', '/api/threads/主线%20·%20一/finish', { snapshot: 'done' });
  await call('POST', '/api/threads/主线%20·%20一/archive', { undo: true });
  const plan = home.requests.find(request => request.method === 'PUT' && request.path.includes('/plan'));
  assert.deepEqual(plan.body, { items: ['one', 'two'] });
  const log = home.requests.find(request => request.method === 'POST' && request.path.endsWith('/log'));
  assert.deepEqual(log.body, { who: 'fixture-mouse', what: 'changed', plan_items: ['one', 'two'] });
  assert.equal(home.requests.filter(request => request.path.endsWith('/log')).length, 1);
  const nullPlaceholders = [
    [{ check: 1, plan: null, no_plan_change: null }, { check: 1 }],
    [{ check: null, plan: ['replacement'], no_plan_change: null }, { plan_items: ['replacement'] }],
    [{ check: null, plan: null, no_plan_change: true }, { no_plan_change: true }],
  ];
  for (const [intent, expected] of nullPlaceholders) {
    const what = `null placeholder ${Object.keys(expected)[0]}`;
    assert.equal((await call('POST', '/api/threads/主线%20·%20一/log', { what, ...intent })).status, 200);
    assert.deepEqual(home.requests.at(-1).body, { who: 'fixture-mouse', what, ...expected });
  }
  assert.deepEqual(home.requests.find(request => request.body?.project === 'server-app').body,
    { project: 'server-app' });
  assert.deepEqual(home.requests.find(request => request.body?.[HUMAN_FIELD] === '请拍板').body,
    { [HUMAN_FIELD]: '请拍板' });

  const beforeSpace = home.requests.length;
  result = await call('PATCH', '/api/threads/主线%20·%20一', { field: 'space', value: 'private' });
  assert.equal(result.status, 403, 'only the owner mouse may change space');
  assert.deepEqual(home.requests.slice(beforeSpace).map(request => request.method), ['GET']);
  const remoteBeforeRefusal = home.requests.length;
  result = await call('POST', '/api/threads/主线%20·%20一/log', {
    who: 'one', what: 'conflict', check: 1, plan: ['replacement'],
  });
  assert.equal(result.status, 400);
  assert.equal(result.body.error, 'log_intent_ambiguous');
  assert.equal(home.requests.length, remoteBeforeRefusal, 'ambiguous log intent is refused before the detail read');
  const remoteBeforeSetRefusals = home.requests.length;
  // A field the set door does not own is judged locally — the refusal never
  // reaches the upstream (Y9: field_not_settable must not forward).
  result = await call('PATCH', '/api/threads/主线%20·%20一', { field: 'vibes', value: 'good' });
  assert.equal(result.status, 400);
  assert.equal(result.body.error, 'field_not_settable');
  result = await call('PATCH', '/api/threads/主线%20·%20一', { field: 'snapshot', value: 'done-ish' });
  assert.equal(result.status, 400);
  assert.equal(result.body.error, 'snapshot_not_settable');
  assert.equal(home.requests.length, remoteBeforeSetRefusals, 'set-door refusals are answered locally');

  assert.equal((await call('GET', '/api/maps/app')).body.code, 'map_needs_view');
  result = await call('GET', '/api/maps/app?parent=7');
  assert.equal(result.body.threads[0].name, '主线 · 一');
  await call('POST', '/api/maps', { project: 'app', text: 'new' });
  await call('PATCH', '/api/maps/7', { text: 'renamed' });
  await call('DELETE', '/api/maps/7');

  const unbounded = await call('GET', '/api/orders?project_id=app&status=in_progress&assignee=one');
  assert.equal(unbounded.status, 400);
  assert.equal(unbounded.body.code, 'list_needs_page');
  result = await call('GET', '/api/orders?limit=5&project_id=app&status=in_progress&assignee=one');
  assert.equal(result.status, 200, JSON.stringify(result.body));
  assert.deepEqual(result.body.orders.map(order => order.id), ['APP-001']);
  const pagedRequest = home.requests.filter(request => request.path.startsWith('/api/orders?brief=1')).at(-1);
  const pagedUrl = new URL(pagedRequest.path, 'http://fixture');
  assert.equal(pagedUrl.searchParams.get('limit'), '5');
  assert.equal(pagedUrl.searchParams.get('project_id'), 'app');
  assert.equal(pagedUrl.searchParams.get('status'), 'in_progress');
  assert.equal(pagedUrl.searchParams.get('assignee'), 'one', 'the paged read carries assignee upstream');
  result = await call('GET', '/api/orders?open=1&brief=1');
  assert.deepEqual(result.body.map(order => order.id), ['APP-001'], 'a home that answers everything still loses the closed order locally');
  assert.equal(home.requests.at(-1).path, '/api/orders?brief=1&open=1', 'and the resident copy asks the home for open orders only');
  result = await call('GET', '/api/orders/APP-001');
  assert.equal(Array.isArray(result.body.timeline), true);
  assert.equal(home.requests.at(-1).path, '/api/orders/APP-001?paged=1', 'a server home reads the newest page and its cursors');
  result = await call('GET', '/api/orders/APP-001?since=2&full=1');
  assert.equal(home.requests.at(-1).path, '/api/orders/APP-001?since=2&full=1&paged=1');
  assert.match(result.body.timeline[0].comment, /全文正文/);
  assert.deepEqual(result.body.logs.map(entry => entry.id), [3]);
  await call('GET', '/api/orders/APP-001?full=true');
  assert.equal(home.requests.at(-1).path, '/api/orders/APP-001?full=1&paged=1', 'only full=1 goes out');
  assert.equal((await call('GET', '/api/orders/meta/states')).status, 200);

  const writes = [
    ['/api/orders', { title: 'local mutation', project_id: 'app' }],
    ['/api/orders/APP-001/dispatch', {}],
    ['/api/orders/APP-001/accept', {}],
    ['/api/orders/APP-001/transition', {}],
    ['/api/orders/APP-001/delivery', {}],
    ['/api/orders/APP-001/pause', {}],
    ['/api/orders/APP-001/resume', {}],
    ['/api/orders/APP-001/unfreeze', {}],
    ['/api/orders/APP-001/assign', {}],
    ['/api/orders/restart-done', {}],
    ['/api/orders/APP-001/logs', {}],
  ];
  const remoteBeforeWrites = home.requests.length;
  const refusals = [];
  for (const [route, body] of writes) {
    refusals.push([route, await call('POST', route, body)]);
  }
  assert.deepEqual(counts(ctx.store.db), before);
  assert.equal(home.requests.length, remoteBeforeWrites);
  for (const [route, refusal] of refusals) {
    assert.equal(refusal.status, 409, route);
    assert.equal(refusal.body.error, '自用版的单走 ~/task.sh（开单权和门都在那）：改用 ~/task.sh <动词> <单号> -s <你的名字>，动词是工具名去掉 order_、下划线换短横（order_comment → comment，order_audit_pass → audit-pass）。order_merged 没有对应：自用版过审和合并照旧是 audit-pass 一步。照这句换过去就是照报错改，不算绕过');
  }
  assert.ok(home.requests.every(request => request.authorized));

  const remoteBeforePlain = home.requests.length;
  assert.equal((await call('POST', '/api/threads', { name: 'no identity' }, 'plain')).status, 403);
  assert.equal((await call('GET', '/api/threads?limit=50', undefined, 'plain')).status, 200);
  assert.equal(home.requests.length, remoteBeforePlain + 1);
});

test('order reads by ids go home as ids and brief, come back cut to those ids, and a 400 stays a 400', async t => {
  const home = await fakeHome(t);
  const { call } = await boot(t, { home });
  // The fake home ignores ?ids and answers every order, like a server from before ids.
  let result = await call('GET', '/api/orders?ids=APP-002,APP-404&brief=title');
  assert.equal(result.status, 200, JSON.stringify(result.body));
  assert.deepEqual(result.body.map(order => order.id), ['APP-002']);
  assert.equal(home.requests.at(-1).path, '/api/orders?ids=APP-002%2CAPP-404&brief=title');
  result = await call('GET', '/api/orders?ids=APP-001');
  assert.deepEqual(result.body.map(order => order.id), ['APP-001']);
  assert.equal(home.requests.at(-1).path, '/api/orders?ids=APP-001&brief=1');
  home.status.set('/api/orders?ids=APP-002&brief=title', { status: 400, body: { error: 'brief 只认 1' } });
  const asked = home.requests.length;
  result = await call('GET', '/api/orders?ids=APP-002&brief=title');
  assert.equal(result.status, 400);
  assert.equal(home.requests.length, asked + 1, 'one read, no fallback here: the asking device falls back');
});

test('order reads by ids ask home every time: an earlier answer is never served again', async t => {
  const home = await fakeHome(t);
  const { call } = await boot(t, { home });
  const path = '/api/orders?ids=APP-002&brief=title';
  assert.equal((await call('GET', path)).status, 200);
  home.status.set(path, { status: 400, body: { error: 'brief 只认 1' } });
  const asked = home.requests.length;
  const result = await call('GET', path);
  assert.equal(result.status, 400, JSON.stringify(result.body));
  assert.equal(home.requests.length, asked + 1);
});

test('repeated ids parameters go home as they came, for home to judge', async t => {
  const home = await fakeHome(t);
  const { call } = await boot(t, { home });
  const result = await call('GET', '/api/orders?ids=APP-001&ids=APP-002&brief=title');
  assert.equal(result.status, 200, JSON.stringify(result.body));
  assert.equal(home.requests.at(-1).path, '/api/orders?ids=APP-001&ids=APP-002&brief=title');
  assert.deepEqual(result.body.map(order => order.id).sort(), ['APP-001', 'APP-002']);
});

test('a list page and the detail cursors go through the home as they came', async t => {
  const home = await fakeHome(t);
  const { call } = await boot(t, { home });

  home.status.set('/api/orders?brief=1&limit=1&q=one', {
    status: 200, body: [{ id: 'APP-001', project_id: 'app', status: 'in_progress', assignee: 'one', title: 'one' }],
  });
  let result = await call('GET', '/api/orders?limit=1&q=one');
  assert.equal(result.status, 200, JSON.stringify(result.body));
  assert.deepEqual(result.body.orders.map(row => row.id), ['APP-001']);
  assert.equal(result.body.nextCursor, null);
  assert.equal(home.requests.at(-1).path, '/api/orders?brief=1&limit=1&q=one');

  const cursor = 'eyJiZWZvcmUiOiB7ImNyZWF0ZWRfYXQiOiAiMjAyNi0wMS0wMSAwMDowMDowMCIsICJpZCI6ICJBUFAtMDAxIn19';
  result = await call('GET', `/api/orders?status=closed&open=1&cursor=${cursor}`);
  assert.equal(result.status, 200);
  assert.equal(home.requests.at(-1).path, `/api/orders?brief=1&cursor=${cursor}&status=closed&open=1`);
  assert.deepEqual(result.body.orders, [], 'a closed order is not open, even when an old home answers anyway');

  home.orders.push({ id: 'APP-003', project_id: 'app', status: 'in_progress', assignee: 'one', title: 'three' });
  result = await call('GET', '/api/orders?limit=2');
  assert.equal(result.status, 200);
  assert.equal(home.requests.at(-1).path, '/api/orders?brief=1&limit=2');
  assert.equal(result.body.orders.length, 2, 'a home that pages passes its page through');
  assert.equal(result.body.nextCursor, 'older', 'and its cursor too');

  result = await call('GET', '/api/orders/APP-001?logs_cursor=abc&timeline_cursor=def');
  assert.equal(result.status, 200);
  assert.equal(home.requests.at(-1).path, '/api/orders/APP-001?logs_cursor=abc&timeline_cursor=def&paged=1',
    'a server home is asked for the newest page');
  assert.ok(Array.isArray(result.body.logs), 'the detail comes back as one object either way');

  home.status.set('/api/orders/APP-001?logs_cursor=bad&paged=1', { status: 400, body: { error: { code: 'invalid_cursor' } } });
  result = await call('GET', '/api/orders/APP-001?logs_cursor=bad');
  assert.equal(result.status, 400);
  assert.equal(result.body.error, 'invalid_cursor', 'a refused cursor is still told apart from a plain bad request');
});

test('upstream refusals keep 4xx meaning; failures never fall back or retry', async t => {
  const home = await fakeHome(t);
  home.status.set('/api/threads/object-error?paged=1', {
    status: 400, body: { error: { code: 'bad_request', message: 'bad field', fields: ['next'] } },
  });
  home.status.set('/api/orders/APP-400?paged=1', { status: 400, body: { error: 'bad_order', detail: 'bad order' } });
  home.status.set('/api/orders/APP-401?paged=1', { status: 401 });
  home.status.set('/api/threads/server-error?paged=1', { status: 503, body: { error: 'private' } });
  home.status.set('PATCH /api/threads/%E4%B8%BB%E7%BA%BF%20%C2%B7%20%E4%B8%80', {
    status: 400, body: { error: 'need_project', detail: '公共主线要挂项目' },
  });
  const { call, ctx } = await boot(t, { home });
  const before = counts(ctx.store.db);
  assert.deepEqual(await call('GET', '/api/threads/object-error'), {
    status: 400, body: { error: 'bad_request', detail: 'bad field', fields: ['next'] },
  });
  assert.deepEqual(await call('GET', '/api/orders/APP-400'), {
    status: 400, body: { error: 'bad_order', detail: 'bad order' },
  });
  assert.deepEqual(await call('GET', '/api/orders/APP-401'), {
    status: 403, body: { error: '家不再认这台设备的钥匙（可能已被收回），暂时读写不了家里的东西。', code: 'home_key_rejected' },
  }, '家不认这台设备：不原样回 401，也不带家的英文码');
  assert.deepEqual(await call('GET', '/api/threads/server-error'), {
    status: 502, body: { error: '家里连不上，线程和单子暂时读不到' },
  });
  assert.deepEqual(await call('PATCH', '/api/threads/主线%20·%20一', {
    field: 'project', value: '',
  }), {
    status: 400, body: { error: 'need_project', detail: '公共主线要挂项目' },
  });
  home.status.delete('PATCH /api/threads/%E4%B8%BB%E7%BA%BF%20%C2%B7%20%E4%B8%80');

  ctx.homeBridge.timing.data = 40;
  // 挂住的是写之前那次预读 GET：写根本没发出去，照旧「读不到」，家里只收那一次。
  home.hang = 'GET /api/threads/%E4%B8%BB%E7%BA%BF%20%C2%B7%20%E4%B8%80?paged=1';
  const seen = home.requests.length;
  const timedOut = await call('PATCH', '/api/threads/主线%20·%20一', { field: 'next', value: 'x' });
  assert.deepEqual(timedOut, { status: 502, body: { error: '家里连不上，线程和单子暂时读不到' } });
  assert.equal(home.requests.length, seen + 1);
  assert.deepEqual(counts(ctx.store.db), before);
});

test('a write the home received but never answered clearly says it may already be in', async t => {
  const home = await fakeHome(t);
  const { call, ctx } = await boot(t, { home });
  // 写之前那次预读也吃这个期限、它得照常回来：期限只用来让挂住的那笔写到点，别压得比预读本身还短。
  ctx.homeBridge.timing.data = 1000;
  const unclear = { status: 502, body: { error: '家里没回明白，这一笔可能已经写进去了：先读一次刚才写的东西，再决定补不补' } };
  const before = counts(ctx.store.db);
  // 夹具认「METHOD 路径」：只对写那一笔动手脚，预读的 GET 照常过。
  const writeUrl = '/api/threads/%E4%B8%BB%E7%BA%BF%20%C2%B7%20%E4%B8%80';
  const patch = () => call('PATCH', '/api/threads/主线%20·%20一', { field: 'next', value: 'x' });

  // 家里收下了这一笔、回话之前没有回：等回话超时（客户端拿到 network + connected）。
  {
    home.hang = `PATCH ${writeUrl}`;
    const seen = home.requests.length;
    assert.deepEqual(await patch(), unclear);
    assert.equal(home.requests.length, seen + 2, '预读加写各一次，不自动重试、不多读一发');
    home.hang = null;
  }

  // 收下了、办完了，回话之前把连接掐掉。
  {
    home.drop = `PATCH ${writeUrl}`;
    const seen = home.requests.length;
    assert.deepEqual(await patch(), unclear);
    assert.equal(home.requests.length, seen + 2);
    home.drop = null;
  }

  // 家里回 5xx：也可能是写进去了才出的错。
  {
    home.status.set(`PATCH ${writeUrl}`, { status: 500, body: { error: 'boom' } });
    const seen = home.requests.length;
    assert.deepEqual(await patch(), unclear);
    assert.equal(home.requests.length, seen + 2);
    home.status.delete(`PATCH ${writeUrl}`);
  }

  // 地图写同一个病根：它不预读，家里收到那一笔就走了。
  {
    home.hang = 'POST /api/map-items';
    const seen = home.requests.length;
    assert.deepEqual(await call('POST', '/api/maps', { project: 'app', text: 'new' }), unclear);
    assert.equal(home.requests.length, seen + 1);
    home.hang = null;
  }

  assert.deepEqual(counts(ctx.store.db), before, '家里那一笔没落到本机');
});

test('homeWriteUnclear tells writes that may have landed apart from ones that never left', () => {
  for (const code of ['disconnected', 'receive_failed', 'invalid_json', 'response_too_large', 'incomplete_response']) {
    assert.equal(homeWriteUnclear({ code }), true, code);
  }
  assert.equal(homeWriteUnclear({ code: 'network', connected: true }), true);
  assert.equal(homeWriteUnclear({ code: 'timeout', connected: true }), true);
  assert.equal(homeWriteUnclear({ code: 'network', connected: false }), false);
  assert.equal(homeWriteUnclear({ code: 'timeout', connected: false }), false);
  assert.equal(homeWriteUnclear({ code: 'network' }), false, '没带 connected 的当没连上');
  assert.equal(homeWriteUnclear({ code: 'http_500' }), true);
  assert.equal(homeWriteUnclear({ code: 'http_503' }), true);
  assert.equal(homeWriteUnclear({ code: 'http_400' }), false);
  assert.equal(homeWriteUnclear({ code: 'unauthorized' }), false);
  assert.equal(homeWriteUnclear({ unclear: true, code: 'http_409' }), true, '建项目那条自己判成说不清的照旧');
  assert.equal(homeWriteUnclear(undefined), false);
});

test('a disconnected home source never falls back to local thread data', async t => {
  const home = await fakeHome(t);
  const { call, ctx } = await boot(t, { home });
  const scoped = ctx.scopedTokens.create('one');
  ctx.store.thread.create.run('local-shadow', 'one', 'idea', 'private', '', '', '', null, '', '', null, '');
  const before = counts(ctx.store.db);
  await home.stop();
  assert.equal((await call('GET', '/api/threads')).status, 400);
  assert.deepEqual(await call('GET', '/api/threads?limit=50'), {
    status: 502, body: { error: '家里连不上，线程和单子暂时读不到' },
  });
  for (const [method, route, body, agent, token] of [
    ['POST', '/api/threads/main/asks', { who: 'one', text: 'ask' }, 'one', scoped],
    ['GET', '/api/asks', undefined, 'one', LOCAL_TOKEN],
    ['POST', '/api/asks/ask-1/reply', { to: 'one', cc: [], text: 'reply' }, 'one', LOCAL_TOKEN],
    ['POST', '/api/asks/ask-1/close', { who: 'one', decision: 'close' }, 'one', scoped],
  ]) {
    assert.deepEqual(await call(method, route, body, agent, token), {
      status: 502, body: { error: '家里连不上，线程和单子暂时读不到' },
    }, `${method} ${route}`);
  }
  assert.deepEqual(counts(ctx.store.db), before);
});

test('decision routes preserve shapes, bind home identity, and enforce the caller matrix', async t => {
  const home = await fakeHome(t);
  const { call, ctx } = await boot(t, { home });
  const scoped = ctx.scopedTokens.create('one');
  const phone = ctx.phoneKeys.pair(ctx.phoneKeys.createCode().code, 'Fixture Phone').token;

  const asked = await call('POST', '/api/threads/主线%20·%20一/asks', {
    who: 'one', text: '怎么定', order: 'APP-001',
  }, 'one', scoped);
  assert.equal(asked.status, 201);
  assert.equal(asked.body.ask.asked_by, 'fixture-mouse');
  assert.equal(asked.body.ask.order_id, 'APP-001');
  assert.deepEqual(home.requests.at(-1).body, {
    who: 'fixture-mouse', text: '怎么定', order: 'APP-001',
  });

  const listed = await call('GET', '/api/asks?state=open%2Creplied&project=app&thread=%E4%B8%BB%E7%BA%BF&space=%E5%B7%A5%E4%BD%9C&include_archived=1');
  assert.deepEqual(listed.body, { asks: [askRow()] });
  assert.equal(home.requests.at(-1).path,
    '/api/asks?state=open%2Creplied&project=app&thread=%E4%B8%BB%E7%BA%BF&space=%E5%B7%A5%E4%BD%9C&include_archived=1');

  const replied = await call('POST', '/api/asks/ask-1/reply', {
    to: 'fixture-mouse', cc: ['other'], text: '这样定',
  });
  assert.deepEqual(replied.body.undelivered, ['offline-window']);
  assert.deepEqual(replied.body.ask.reply, {
    to: 'fixture-mouse', cc: ['other'], text: '这样定', at: '2026-10-22T00:01:00Z',
  });
  assert.equal((await call('POST', '/api/asks/ask-1/reply', {
    to: 'fixture-mouse', cc: [], text: 'blocked',
  }, 'one', scoped)).status, 403);
  assert.equal((await call('POST', '/api/v1/asks/ask-1/reply', {
    to: 'fixture-mouse', cc: [], text: 'phone answer',
  }, null, phone)).status, 200);

  const closed = await call('POST', '/api/asks/ask-1/close', {
    who: 'one', decision: '这样做',
  }, 'one', scoped);
  assert.deepEqual(closed.body.order, { id: 'APP-001', resumed: true });
  assert.equal(closed.body.ask.closed.by, 'fixture-mouse');
  assert.equal((await call('POST', '/api/threads/main/asks', { who: 'one', text: 'no' })).status, 403);
  assert.equal((await call('POST', '/api/asks/ask-1/close', { who: 'one', decision: 'no' })).status, 403);
  assert.equal((await call('POST', '/api/threads/main/asks', { text: 'no' }, null, phone)).status, 403);
  assert.equal((await call('POST', '/api/asks/ask-1/close', { decision: 'no' }, null, phone)).status, 403);
});

test('missing human field keeps the server field on reads and refuses needs_human writes', async t => {
  const home = await fakeHome(t);
  const { call } = await boot(t, { home, humanField: null });
  const row = (await call('GET', '/api/threads?limit=50')).body.threads[0];
  assert.equal(row.needs_human, '');
  assert.equal(row[HUMAN_FIELD], '要拍板');
  const before = home.requests.length;
  assert.deepEqual(await call('PATCH', '/api/threads/主线%20·%20一', {
    field: 'needs_human', value: '请拍板',
  }), { status: 400, body: { error: 'home-bridge.json 没配等人拍板的那一栏' } });
  assert.equal(home.requests.length, before);
});

test('without homeBridge the original local routes still own writes', async t => {
  const { call, ctx } = await boot(t);
  const before = counts(ctx.store.db);
  assert.equal((await call('POST', '/api/threads', {
    name: 'local', owner: 'one', project: 'app',
  })).status, 200);
  assert.equal((await call('POST', '/api/threads/local/plan', { items: ['one'] })).status, 200);
  assert.equal((await call('POST', '/api/threads/local/log', {
    who: 'one', what: 'local', no_plan_change: true,
  })).status, 200);
  assert.equal((await call('POST', '/api/maps', { project: 'app', text: 'local' })).status, 200);
  // Without a bridge the asks board is served locally (generic build): ask/close
  // admit only scoped small-machine tokens (server token → 403), list is open to
  // every authenticated caller, reply is server/phone only and misses → 404.
  assert.equal((await call('POST', '/api/threads/local/asks', { text: 'no local fallback' })).status, 403);
  const list = await call('GET', '/api/asks');
  assert.equal(list.status, 200);
  assert.deepEqual(list.body, { asks: [] });
  assert.equal((await call('POST', '/api/asks/ask-1/reply', { text: 'no local fallback' })).status, 404);
  assert.equal((await call('POST', '/api/asks/ask-1/close', { decision: 'no local fallback' })).status, 403);
  const after = counts(ctx.store.db);
  assert.equal(after.threads, before.threads + 1);
  assert.equal(after.thread_plan, before.thread_plan + 1);
  assert.equal(after.thread_log, before.thread_log + 1);
  assert.equal(after.map_items, before.map_items + 1);
});

test('a side window signs upstream thread writes with the workspace home identity', async t => {
  const home = await fakeHome(t);
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'home-data-'));
  const tokenFile = path.join(directory, 'auth.json');
  fs.writeFileSync(tokenFile, JSON.stringify({ token: LOCAL_TOKEN }), { mode: 0o600 });
  const homeTokenFile = path.join(directory, 'home-token.json');
  fs.writeFileSync(homeTokenFile, JSON.stringify({ token: HOME_TOKEN }), { mode: 0o600 });
  const workspaces = [{ id: 'seat', displayName: '潮', workDir: directory,
    homeIdentity: { id: 'fixture-mouse', aliases: ['潮'] } }];
  const raw = [
    { id: 'one', workspace: 'seat', transport: 'terminal', terminal: { adapter: 'none' }, repos: ['app'],
      homeIdentity: { id: 'fixture-mouse-old', aliases: ['旧名'] } },
    { id: 'side-1', workspace: 'seat', transport: 'terminal', terminal: { adapter: 'none' }, repos: ['app'],
      homeIdentity: { id: 'fixture-mouse-s000', aliases: ['副窗'] },
      side: { parent: 'one', branch: 'b', parentThread: 'm' } },
  ];
  const agents = raw.map(agent => normalizeAgent(agent, workspaces));
  const config = {
    host: '127.0.0.1', port: 0,
    dbPath: path.join(directory, 'test.db'),
    archivePath: path.join(directory, 'archive.jsonl'),
    projectsDir: path.join(directory, 'projects'),
    projectDiscoveryFile: path.join(directory, 'project-discovery.json'),
    claudeAccountsDir: path.join(directory, 'accounts'),
    tokenFile,
    projects: PROJECTS,
    nudge: { enabled: false }, delivery: {}, contextWatch: { enabled: false },
    notify: { type: 'none' }, remoteBridge: { enabled: false }, workspaces,
    homeBridge: { privateUrl: home.url, publicUrl: home.url, tokenFile: homeTokenFile, humanField: HUMAN_FIELD },
  };
  const ctx = build({ config, agents, roster: raw });
  const server = http.createServer(ctx.app);
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  t.after(async () => {
    ctx.homeBridge?.destroy();
    ctx.meetings.detach();
    ctx.projectDocuments.detach();
    ctx.hub.detach();
    ctx.dispatcher.detach();
    ctx.lifetick.stop();
    ctx.manager.destroyAll();
    ctx.logbook.close();
    await ctx.store.close();
    server.closeAllConnections?.();
    await new Promise(resolve => server.close(resolve));
  });

  const response = await fetch(`${base}/api/threads`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${LOCAL_TOKEN}`, 'Content-Type': 'application/json', 'X-Mousecrew-Agent': 'side-1' },
    body: JSON.stringify({ name: 'Side thread', owner: 'side-1', goal: 'g' }),
  });
  assert.equal(response.status, 200);
  const create = home.requests.find(request => request.method === 'POST' && request.path === '/api/threads');
  assert.equal(create.body.owner, 'fixture-mouse',
    'the side window signs the workspace mouse, not its own or the old main identity');
});

test('self-use side-window ask: after the home 201 the App locally dms the main window', async t => {
  const home = await fakeHome(t);
  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'home-data-side-'));
  const { call, ctx } = await boot(t, {
    home,
    mainAgent: 'seat',
    workspaceList: [
      { id: 'seat', displayName: '潮', workDir,
        homeIdentity: { id: 'fixture-mouse', aliases: ['潮'] } },
      { id: 'other-seat', displayName: '别处', workDir,
        homeIdentity: { id: 'fixture-other', aliases: [] } },
    ],
    windows: [
      { id: 'one', displayName: '主窗', workspace: 'seat', transport: 'terminal', terminal: { adapter: 'none' }, repos: ['app'] },
      { id: 'side-1', displayName: '侧一', workspace: 'seat', transport: 'terminal', terminal: { adapter: 'none' }, repos: ['app'],
        side: { parent: 'one', branch: 'b', parentThread: 'm' } },
      { id: 'other', displayName: '别窗', workspace: 'other-seat', transport: 'terminal', terminal: { adapter: 'none' }, repos: ['app'] },
    ],
  });
  const delivered = [];
  ctx.dispatcher.deliverDirect = async (id, msg, opts) => { delivered.push({ id, msg, opts }); return { ok: true }; };
  const asksPath = `/api/threads/${encodeURIComponent('主线 · 一')}/asks`;
  const sideToken = ctx.scopedTokens.create('side-1');

  // 副窗令牌问 ⇒ 假家里服务器收到一次问（who 是工作区家里身份）、本机主窗收到一条
  const asked = await call('POST', asksPath, { text: '怎么定', order: 'APP-001' }, 'side-1', sideToken);
  assert.equal(asked.status, 201);
  const forwarded = home.requests.filter(request => request.method === 'POST' && /\/asks$/.test(request.path));
  assert.equal(forwarded.length, 1, '假家里服务器正好收到一次问');
  assert.equal(forwarded[0].body.who, 'fixture-mouse');
  assert.equal(delivered.length, 1);
  assert.equal(delivered[0].id, 'one');
  assert.equal(delivered[0].msg, '【待拍板 #ask-1】app · 主线 · 一：侧一 问：怎么定（挂起了 APP-001）');
  assert.equal(delivered[0].opts.showReply, false);
  assert.equal(delivered[0].opts.source, 'dm');
  assert.deepEqual(asked.body.undelivered, []);

  // 主窗令牌问 ⇒ 本机不递（不叫自己）
  delivered.length = 0;
  const byMain = await call('POST', asksPath, { text: '主窗自己问' }, 'one', ctx.scopedTokens.create('one'));
  assert.equal(byMain.status, 201);
  assert.equal(delivered.length, 0);

  // 别的工作区窗口令牌问 ⇒ 本机不递（服务器照旧私聊主 agent，App 再递就是两条）
  delivered.length = 0;
  const byOther = await call('POST', asksPath, { text: '别的工作区问' }, 'other', ctx.scopedTokens.create('other'));
  assert.equal(byOther.status, 201);
  assert.equal(delivered.length, 0);
  assert.equal(home.requests.at(-1).body.who, 'fixture-other');

  // 假服务器没回 201 ⇒ 本机不递、回包是失败
  home.status.set(`POST ${asksPath}`, { status: 500, body: { error: { code: 'boom', message: 'boom' } } });
  delivered.length = 0;
  const failed = await call('POST', asksPath, { text: '会失败' }, 'side-1', sideToken);
  assert.equal(failed.status, 502);
  assert.equal(delivered.length, 0);
  home.status.delete(`POST ${asksPath}`);

  // 主窗递不进 ⇒ 问照样 201，目标进回包 undelivered
  ctx.dispatcher.deliverDirect = async () => { throw new Error('no runtime'); };
  const stuck = await call('POST', asksPath, { text: '递不进' }, 'side-1', sideToken);
  assert.equal(stuck.status, 201);
  assert.deepEqual(stuck.body.undelivered, ['one']);
});

// 自用版那半：假的家里服务器回 201 以后，本机补递给主窗的那一条也不等
// 主窗那一圈跑完——话进了它的队就回 201。真的：manager / runtime / dispatcher；
// 假的只有脑子（node 小脚本，「LONG-TURN」那一圈先睡 9 秒，别的一圈立刻结束）
// 和家里服务器（回 201，带一个待拍板件）。
function slowBrain(workDir) {
  const turnsFile = path.join(workDir, 'turns.json');
  const script = path.join(workDir, 'brain.cjs');
  fs.writeFileSync(script, `
    const fs = require('node:fs');
    let input = '';
    process.stdin.on('data', (chunk) => { input += chunk; });
    process.stdin.on('end', () => {
      const file = process.argv[2];
      const all = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : [];
      all.push(input);
      const temporary = file + '.tmp';
      fs.writeFileSync(temporary, JSON.stringify(all));
      fs.renameSync(temporary, file);
      if (input.includes('LONG-TURN')) setTimeout(() => process.exit(0), 9000);
      else process.exit(0);
    });
  `);
  const turns = () => (fs.existsSync(turnsFile) ? JSON.parse(fs.readFileSync(turnsFile, 'utf8')) : []);
  return { script, turns };
}

test('self-use side ask answers 201 once the tell is queued behind the busy main window', { timeout: 60000 }, async t => {
  const home = await fakeHome(t);
  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'home-data-queue-'));
  const brain = slowBrain(workDir);
  const window = (id, extra) => ({ id, displayName: id, workspace: 'seat', transport: 'local', runner: 'exec',
    exec: { command: process.execPath, args: [brain.script, path.join(workDir, 'turns.json')] }, workDir, repos: ['app'], ...extra });
  let manager = null;
  t.after(async () => {
    for (let i = 0; i < 600 && manager && !manager.canReplace('one'); i += 1) await new Promise((resolve) => setTimeout(resolve, 25));
    assert.ok(!manager || manager.canReplace('one'), '主窗那一圈该在后台关掉之前自己收住');
  });
  const { call, ctx } = await boot(t, {
    home, mainAgent: 'seat',
    workspaceList: [{ id: 'seat', displayName: '潮', workDir, homeIdentity: { id: 'fixture-mouse', aliases: ['潮'] } }],
    windows: [
      window('one'),
      window('side-1', { side: { parent: 'one', branch: 'b', parentThread: 'm' } }),
    ],
  });
  manager = ctx.manager;
  t.after(() => fs.rmSync(workDir, { recursive: true, force: true }));
  const runtime = ctx.manager.runtime('one');
  const until = async (pred, what) => {
    for (let i = 0; i < 600; i++) {
      if (await pred()) return;
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    assert.fail(`${what} did not happen`);
  };

  // 主窗正在一圈里：这一圈是慢的
  void ctx.manager.sendBackgroundMessage('one', 'LONG-TURN 长活', { showReply: false });
  await until(() => runtime.currentJob, 'the main window started its long turn');

  // 副窗问 ⇒ 家里回 201，本机那条也不等主窗那一圈跑完
  const asksPath = `/api/threads/${encodeURIComponent('主线 · 一')}/asks`;
  const started = Date.now();
  const asked = await call('POST', asksPath, { text: '怎么定' }, 'side-1', ctx.scopedTokens.create('side-1'));
  const elapsed = Date.now() - started;
  assert.equal(asked.status, 201, JSON.stringify(asked.body));
  assert.deepEqual(asked.body.undelivered, [], '进了主窗的队就不算没送到');
  assert.ok(elapsed < 4000, `回包不等那一圈跑完（等了 ${elapsed}ms）`);
  assert.ok(runtime.currentJob, '主窗那一圈这时还在跑');

  // 放行以后，主窗接着跑出【待拍板 #ask-1】那一圈
  await until(() => brain.turns().length >= 2, 'the main window ran the queued ask turn');
  assert.match(brain.turns()[1], /【待拍板 #ask-1】/);
});

function sideWorkspaceBoot(t, home, { mainAgent = null, sideOnly = false } = {}) {
  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'home-data-side-'));
  const windows = sideOnly
    ? [
      { id: 'side-1', displayName: '侧一', workspace: 'seat', transport: 'terminal', terminal: { adapter: 'none' }, repos: ['app'],
        side: { parent: 'one', branch: 'b', parentThread: 'm' } },
      { id: 'side-2', displayName: '侧二', workspace: 'seat', transport: 'terminal', terminal: { adapter: 'none' }, repos: ['app'],
        side: { parent: 'one', branch: 'b', parentThread: 'm' } },
    ]
    : [
      { id: 'one', displayName: '主窗', workspace: 'seat', transport: 'terminal', terminal: { adapter: 'none' }, repos: ['app'] },
      { id: 'side-1', displayName: '侧一', workspace: 'seat', transport: 'terminal', terminal: { adapter: 'none' }, repos: ['app'],
        side: { parent: 'one', branch: 'b', parentThread: 'm' } },
    ];
  return boot(t, {
    home,
    ...(mainAgent ? { mainAgent } : {}),
    workspaceList: [
      { id: 'seat', displayName: '潮', workDir, homeIdentity: { id: 'fixture-mouse', aliases: ['潮'] } },
    ],
    windows,
  });
}

test('self-use ask with no main agent set: only a side ask reports undelivered main', async t => {
  const home = await fakeHome(t);
  const { call, ctx } = await sideWorkspaceBoot(t, home);
  const delivered = [];
  ctx.dispatcher.deliverDirect = async (id, msg) => { delivered.push({ id, msg }); return { ok: true }; };
  const asksPath = `/api/threads/${encodeURIComponent('主线 · 一')}/asks`;

  // 副窗令牌问 ⇒ 201、本机 0 条、回包 undelivered 有 main
  const asked = await call('POST', asksPath, { text: '副窗问' }, 'side-1', ctx.scopedTokens.create('side-1'));
  assert.equal(asked.status, 201);
  assert.equal(delivered.length, 0);
  assert.deepEqual(asked.body.undelivered, ['main']);

  // 主窗令牌问 ⇒ 201、回包里不加 main
  const byMain = await call('POST', asksPath, { text: '主窗问' }, 'one', ctx.scopedTokens.create('one'));
  assert.equal(byMain.status, 201);
  assert.deepEqual(byMain.body.undelivered ?? [], [], '主窗问不进 undelivered');
  assert.equal(delivered.length, 0);
});

test('self-use ask with only side windows in the main workspace: never deliver to the crowned side', async t => {
  const home = await fakeHome(t);
  const { call, ctx } = await sideWorkspaceBoot(t, home, { mainAgent: 'seat', sideOnly: true });
  const delivered = [];
  ctx.dispatcher.deliverDirect = async (id, msg) => { delivered.push({ id, msg }); return { ok: true }; };
  const asksPath = `/api/threads/${encodeURIComponent('主线 · 一')}/asks`;

  // seat 工作区没有主窗：resolver 顶上一个副窗（名册两行里挑后一个 side-2）——
  // 它不是主窗，⛔ 递给它；side-1 问 ⇒ 201、本机 0 条、undelivered 带上它
  const asked = await call('POST', asksPath, { text: '只剩副窗' }, 'side-1', ctx.scopedTokens.create('side-1'));
  assert.equal(asked.status, 201);
  assert.equal(delivered.length, 0, '没把消息递给顶上的副窗');
  assert.deepEqual(asked.body.undelivered, ['side-2']);
});

test('self-use ask with the main agent set to a workspace that no longer exists: side ask ⇒ undelivered main', async t => {
  const home = await fakeHome(t);
  const { call, ctx } = await sideWorkspaceBoot(t, home, { mainAgent: 'gone-workspace' });
  const delivered = [];
  ctx.dispatcher.deliverDirect = async (id, msg) => { delivered.push({ id, msg }); return { ok: true }; };
  const asksPath = `/api/threads/${encodeURIComponent('主线 · 一')}/asks`;

  // 配置指向已不存在的工作区：resolver 回 unknown_workspace，按没设处理——
  // 副窗问 ⇒ 201、本机 0 条、回包 undelivered 有 main
  const asked = await call('POST', asksPath, { text: '配置没了' }, 'side-1', ctx.scopedTokens.create('side-1'));
  assert.equal(asked.status, 201);
  assert.equal(delivered.length, 0);
  assert.deepEqual(asked.body.undelivered, ['main']);

  // 主窗问 ⇒ 不加
  const byMain = await call('POST', asksPath, { text: '主窗问' }, 'one', ctx.scopedTokens.create('one'));
  assert.equal(byMain.status, 201);
  assert.deepEqual(byMain.body.undelivered ?? [], []);
  assert.equal(delivered.length, 0);
});

test('self-use order comments remain behind the existing ORDER_WRITE refusal', async t => {
  const home = await fakeHome(t);
  const h = await boot(t, { home });
  const result = await h.call('POST', '/api/orders/APP-001/logs', { text: 'must stay closed' });
  assert.equal(result.status, 409);
  assert.match(result.body.error, /~\/task\.sh/);
  assert.equal(home.requests.some(request => request.path === '/api/orders/APP-001/logs'), false);
});
test('home data: GET /api/asks/recipients forwards and swaps names by local roster', async t => {
  const home = await fakeHome(t);
  const h = await boot(t, { home });
  const got = await h.call('GET', '/api/asks/recipients');
  assert.equal(got.status, 200);
  assert.deepEqual(got.body, { recipients: [
    { id: 'fixture-mouse', name: '潮' },
    { id: 'side-identity', name: '副窗身份' },
    { id: 'server-only', name: '服务器鼠' },
  ] });
  assert.deepEqual(home.requests.at(-1), { method: 'GET', path: '/api/asks/recipients', body: undefined, authorized: true });

  await home.stop();
  // 手上这一份刚取回来、还在 5 分钟窗口里：照旧回它，不让界面干等（冷读的 502 在
  // 「a disconnected home source never falls back to local thread data」那条）。
  const offline = await h.call('GET', '/api/asks/recipients');
  assert.equal(offline.status, 200);
  assert.deepEqual(offline.body, got.body);
});

test('thread action routes, evidence log, status/space patch and discussion all reach the fake upstream', async t => {
  const home = await fakeHome(t);
  const { call } = await boot(t, { home });
  const enc = encodeURIComponent('主线 · 一');

  // The five action routes forward on the same path, who stamped as home.id.
  const sent = [
    ['promote', { design_doc: 'd.md', plan_items: ['a'] }],
    ['demote', { why: '方向错了' }],
    ['start', {}],
    ['tick', {}],
    ['close', {}],
  ];
  for (const [action, body] of sent) {
    const res = await call('POST', `/api/threads/主线%20·%20一/${action}`, body);
    assert.equal(res.status, 200, `${action}: ${JSON.stringify(res.body)}`);
    const req = home.requests.at(-1);
    assert.equal(req.method, 'POST');
    assert.equal(req.path, `/api/threads/${enc}/${action}`);
    assert.equal(req.body.who, 'fixture-mouse', `${action} who is the home identity`);
  }

  // PATCH status is judged upstream — the local checkSet must not eat the
  // public done → building reopen the contract keeps.
  const reopened = await call('PATCH', '/api/threads/主线%20·%20一',
    { field: 'status', value: 'building' });
  assert.equal(reopened.status, 200);
  assert.deepEqual(home.requests.at(-1).body, { status: '施工中' });
  const beforeFlip = home.requests.length;
  const flipped = await call('PATCH', '/api/threads/主线%20·%20一',
    { field: 'space', value: 'private' });
  assert.equal(flipped.status, 403);
  assert.deepEqual(home.requests.slice(beforeFlip).map(request => request.method), ['GET']);

  // A tick carries evidence upstream; a bare check stays local and upstream
  // never sees the request.
  const logged = await call('POST', '/api/threads/主线%20·%20一/log',
    { who: 'one', what: 'item done', check: 1, evidence: 'commit abc123' });
  assert.equal(logged.status, 200);
  const logReq = home.requests.at(-1);
  assert.equal(logReq.body.check, 1);
  assert.equal(logReq.body.evidence, 'commit abc123');
  assert.equal(logReq.body.who, 'fixture-mouse');
  const countBefore = home.requests.length;
  const bare = await call('POST', '/api/threads/主线%20·%20一/plan/1/check', {});
  assert.equal(bare.status, 400);
  assert.equal(bare.body.error, 'use_log_check');
  assert.equal(home.requests.length, countBefore, 'bare check must not reach upstream');

  // ?discussion=1 translates through to the upstream detail.
  home.requests.length = 0;
  await call('GET', '/api/threads/主线%20·%20一?discussion=1');
  assert.equal(home.requests.at(-1).path, `/api/threads/${enc}?discussion=1&paged=1`);

  // Upstream 4xx shape {error:{code,message}} surfaces locally as {error: code}.
  home.status.set(`/api/threads/${enc}/promote`,
    { status: 400, body: { error: { code: 'need_plan', message: '先写计划' } } });
  const refused = await call('POST', '/api/threads/主线%20·%20一/promote', { design_doc: 'd' });
  assert.equal(refused.status, 400);
  assert.equal(refused.body.error, 'need_plan');
});

test('toLocalRecipients uses workspace mouse names, falls back to a window id, and leaves remote names alone', () => {
  const roster = [
    { id: 'w1', displayName: '旧主窗名', mouseName: '甲鼠', workspaceIdentity: { id: 'codex', aliases: [] } },
    { id: 'w2', displayName: '副甲', mouseName: '甲鼠', side: { parent: 'w1' },
      workspaceIdentity: { id: 'codex', aliases: [] } },
    { id: 'w3', workspaceIdentity: { id: 'mouse-b', aliases: [] } },
  ];
  assert.deepEqual(toLocalRecipients({ recipients: [
    { id: 'codex', name: 'codex' },
    { id: 'kimi', name: 'kimi' },
    { id: 'mouse-b', name: '乙鼠' },
    { id: 'ghost', name: '服务器给的' },
  ] }, roster), { recipients: [
    { id: 'codex', name: '甲鼠' },
    { id: 'kimi', name: 'kimi' },
    { id: 'mouse-b', name: 'w3' },
    { id: 'ghost', name: '服务器给的' },
  ] });
});

// ── 家里慢的时候读别干等（home-read-cache）──────────────────────────
// Windows 测试机实测：服务器到家里每条连接约 25 KB/秒，一份工单列表 36 秒；界面到本机后台
// 只有 6 条连接，慢读占满以后状态轮询、事件流、她发的话全排队。

const sleep = (ms) => new Promise(resolve => setTimeout(resolve, ms));

test('家里很慢时，第二次读立刻拿到上一份，家里只被问一次', async t => {
  const home = await fakeHome(t);
  const { call } = await boot(t, { home });
  const reads = () => home.requests.filter(request => request.path.startsWith('/api/threads')).length;

  assert.equal((await call('GET', '/api/threads?limit=50')).status, 200);   // 手上先有一份
  const warmed = reads();
  home.delay.set('GET /api/threads', 1500);                        // 家里这次很慢
  await sleep(2100);                                             // 过了「刚取回来别再问」那两秒

  const startedAt = Date.now();
  const replies = await Promise.all([
    call('GET', '/api/threads?limit=50'), call('GET', '/api/threads?limit=50'), call('GET', '/api/threads?limit=50'),
  ]);
  const spent = Date.now() - startedAt;
  assert.deepEqual(replies.map(reply => reply.status), [200, 200, 200]);
  assert.ok(spent < 800, `三个读都要立刻回，实际 ${spent} ms 才回`);
  assert.ok(replies[0].body.threads.length > 0, '回的是上一份，不是空');

  await sleep(50);
  assert.equal(reads(), warmed + 1, '同一样同时来三个，家里只被问一次');
});

test('写成功以后，下一次读拿到写之后的结果（不吃手上那份）', async t => {
  const home = await fakeHome(t);
  const { call } = await boot(t, { home });

  const before = await call('GET', '/api/orders?open=1');
  assert.equal(before.body.length, 1);
  home.orders.push({ id: 'APP-003', project_id: 'app', status: 'in_progress', assignee: 'one', title: 'three' });
  home.delay.set('GET /api/orders', 300);

  assert.equal((await call('POST', '/api/maps', { project: 'app', text: '写了' })).status, 200);
  const after = await call('GET', '/api/orders?open=1');
  assert.equal(after.body.length, 2, '写之后的那次读要等家里的新结果');
});

test('写之前那一次读不吃缓存：这一刻不能写了就拒', async t => {
  const home = await fakeHome(t);
  const { call } = await boot(t, { home });
  const enc = encodeURIComponent('主线 · 一');

  assert.equal((await call('GET', `/api/threads/${enc}`)).status, 200);   // 手上先有这条线
  home.status.set(`GET /api/threads/${enc}?paged=1`, { status: 403, body: { error: 'forbidden' } });
  const refused = await call('PATCH', `/api/threads/${enc}`, { field: 'blocked_by', value: 'x' });
  assert.equal(refused.status, 403, '权限判定要看此刻，不能拿手上那份旧的放行');
});
