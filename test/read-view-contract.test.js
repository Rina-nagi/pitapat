'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { boot, CREW } = require('./routes-helpers.cjs');
const { fakeHome, boot: bootHome } = require('./home-data-fixture.cjs');

const refused = [
  ['/api/threads', 'list_needs_page'],
  ['/api/threads?unassigned=1', 'list_needs_page'],
  ['/api/asks?state=closed', 'list_needs_page'],
  ['/api/asks?state=open,%20closed', 'list_needs_page'],
  ['/api/maps/app', 'map_needs_view'],
  ['/api/thread-watches', 'watches_needs_view'],
  ['/API/THREADS/', 'list_needs_page'],
  ['/API/ASKS/?state=closed', 'list_needs_page'],
  ['/API/MAPS/app/', 'map_needs_view'],
  ['/API/THREAD-WATCHES/', 'watches_needs_view'],
];

function line(store, name, project = '') {
  store.thread.create.run(name, 'backend', 'building', 'public', 'main', '', '', null, project, '', null, '');
}

test('local read doors refuse whole reads and retain each supported view', async t => {
  const { call, ctx } = await boot(t, CREW);
  ctx.store.db.prepare('INSERT INTO projects (id, name) VALUES (?, ?)').run('app', 'App');
  line(ctx.store, 'a', 'app');
  const made = await call('POST', '/api/maps', { project: 'app', text: 'root' });
  assert.equal(made.status, 200);
  const id = made.body.data.id;
  const scoped = ctx.scopedTokens.create('backend');
  const ask = await call('POST', '/api/threads/a/asks', { text: 'question', who: 'backend' }, { token: scoped });
  assert.equal(ask.status, 201);
  assert.equal((await call('POST', `/api/asks/${ask.body.ask.id}/close`, { who: 'backend', decision: 'done' }, { token: scoped })).status, 200);
  for (const [url, code] of refused) {
    const answer = await call('GET', url);
    assert.equal(answer.status, 400, url);
    assert.equal(answer.body.code, code, url);
    assert.equal(typeof answer.body.error, 'string');
  }
  for (const url of [
    '/api/threads?limit=2', '/api/threads?thread=a', '/api/threads?counts=project',
    '/api/threads?unassigned=1&limit=2', '/api/asks', '/api/asks?state=closed&limit=2',
    `/api/asks?state=closed&id=${ask.body.ask.id}`, '/api/maps/app?root=1',
    '/api/maps/app?parent=', `/api/maps/app?item=${id}`, '/api/thread-watches?open=1',
    '/api/thread-watches?ended=1&limit=2', '/API/THREADS/?limit=2', '/API/ASKS/?state=closed&limit=2',
    '/API/MAPS/app/?root=1', '/API/THREAD-WATCHES/?open=1',
  ]) assert.equal((await call('GET', url)).status, 200, url);
  assert.equal((await call('GET', `/api/asks?state=closed&id=${ask.body.ask.id}`)).body.asks[0].id, ask.body.ask.id);
  for (const url of ['/api/threads/', '/api/asks/?state=closed', '/api/maps/app/', '/api/thread-watches/']) {
    assert.equal((await call('GET', url)).status, 400, `trailing slash: ${url}`);
  }
});

test('unassigned pages and names exclude both registered and unknown projects, cursor stays filter-bound', async t => {
  const { call, ctx } = await boot(t, CREW);
  ctx.store.db.prepare('INSERT INTO projects (id, name) VALUES (?, ?)').run('app', 'App');
  for (let i = 0; i < 65; i++) line(ctx.store, `blank-${String(i).padStart(3, '0')}`);
  line(ctx.store, 'registered', 'app');
  line(ctx.store, 'unknown', 'ghost');
  const names = [], first = await call('GET', '/api/threads?unassigned=1&limit=50');
  assert.equal(first.status, 200);
  assert.equal(first.body.threads.length, 50);
  assert.ok(first.body.nextCursor);
  names.push(...first.body.threads.map(row => row.name));
  const next = await call('GET', `/api/threads?unassigned=1&cursor=${encodeURIComponent(first.body.nextCursor)}`);
  assert.equal(next.status, 200);
  names.push(...next.body.threads.map(row => row.name));
  assert.equal(next.body.nextCursor, null);
  assert.equal(new Set(names).size, 65);
  assert.ok(names.every(name => name.startsWith('blank-')));
  const named = await call('GET', '/api/threads?unassigned=1&thread=registered&thread=unknown&thread=blank-000');
  assert.deepEqual(named.body.threads.map(row => row.name), ['blank-000']);
  for (const query of ['unassigned=0&limit=2', 'unassigned=&limit=2', 'unassigned=1&project=&limit=2',
    'unassigned=1&project=app&thread=registered', 'unassigned=1&counts=project']) {
    assert.equal((await call('GET', `/api/threads?${query}`)).status, 400, query);
  }
  const foreign = await call('GET', `/api/threads?cursor=${encodeURIComponent(first.body.nextCursor)}`);
  assert.equal(foreign.status, 400);
  assert.equal(foreign.body.code, 'invalid_cursor');
});

test('thread UNION boundary returns a page for 27 owners and actionable 400 for the 28th', async t => {
  const { call, ctx } = await boot(t, CREW);
  line(ctx.store, 'owned');
  const owners = ['backend', ...Array.from({ length: 27 }, (_, i) => `owner-${i}`)];
  const url = size => `/api/threads?space=all&archived=all&limit=2&${owners.slice(0, size).map(owner => `owner=${owner}`).join('&')}`;
  const max = await call('GET', url(27));
  assert.equal(max.status, 200, JSON.stringify(max.body));
  assert.deepEqual(max.body.threads.map(row => row.name), ['owned']);
  const over = await call('GET', url(28));
  assert.equal(over.status, 400, JSON.stringify(over.body));
  assert.equal(over.body.error, 'bad_request');
  assert.match(over.body.detail, /504.*space.*kind.*status.*owner=28.*archived=2.*500/);
});

for (const kind of ['external', 'mousecrew']) test(`${kind} home: whole reads are refused before transport; valid views still reach home`, async t => {
  const home = await fakeHome(t);
  home.kind = kind;
  home.read = url => {
    if (url.pathname === '/api/threads') return url.searchParams.has('counts') ? { counts: [] } : { threads: [], nextCursor: null };
    if (url.pathname === '/api/maps/app' || url.pathname === '/api/map-items') return { project: 'app', progress: { done: 0, total: 0 }, has_items: false, items: [] };
    if (url.pathname === '/api/asks') return { asks: [], nextCursor: null };
    return undefined;
  };
  const { call } = await bootHome(t, { home });
  assert.equal((await call('GET', '/api/threads?limit=2')).status, 200);
  assert.ok(home.requests.some(request => request.path.includes('/api/threads?limit=2')), 'transport recorder has a positive control');
  for (const [url, code] of refused) {
    const before = home.requests.length;
    const answer = await call('GET', url);
    assert.equal(answer.status, 400, url);
    assert.equal(answer.body.code, code, url);
    assert.equal(home.requests.length, before, `nothing forwarded for ${url}`);
  }
  for (const url of ['/api/threads?thread=a', '/api/threads?counts=project', '/api/threads?unassigned=1&limit=50',
    '/api/asks', '/api/asks?state=closed&limit=2', '/api/asks?id=1', '/api/maps/app?root=1', '/api/maps/app?parent=', '/api/maps/app?item=1']) {
    assert.equal((await call('GET', url)).status, 200, url);
  }
  const query = home.requests.map(request => new URL(request.path, home.url).searchParams).find(params => params.has('unassigned'));
  assert.equal(query.get('unassigned'), '1');
  assert.equal(query.get('limit'), '50');
  for (const url of ['/api/thread-watches?open=1', '/api/thread-watches?ended=1&limit=2']) assert.equal((await call('GET', url)).status, 200, url);
});
