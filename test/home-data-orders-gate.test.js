'use strict';

// The server-kind home answers the same list gate: unbounded reads are 400
// locally before they ever leave the machine, assignee and thread go upstream
// on a paged read, and a paged walk through the forwarder equals what the
// upstream filters — never an empty page carrying a cursor.

const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const { encodeCursor, decodeCursor } = require('../src/lib/list-page');
const { bootMember } = require('./routes-helpers.cjs');

const HOME_TOKEN = 'server-home-fixture-token';

function fakeServerHome(t, rows) {
  const state = { requests: [] };
  const server = http.createServer((req, res) => {
    state.requests.push(req.url);
    const url = new URL(req.url, 'http://fixture');
    res.setHeader('Content-Type', 'application/json');
    if (req.method === 'GET' && url.pathname === '/api/orders') {
      const match = (row) => {
        if (url.searchParams.get('status') && row.status !== url.searchParams.get('status')) return false;
        if (url.searchParams.get('project_id') && row.project_id !== url.searchParams.get('project_id')) return false;
        if (url.searchParams.get('assignee') && row.assignee !== url.searchParams.get('assignee')) return false;
        if (url.searchParams.get('thread') && row.thread !== url.searchParams.get('thread')) return false;
        if (url.searchParams.get('open') === '1' && row.status === 'closed') return false;
        return true;
      };
      const filtered = rows.filter(match)
        .sort((a, b) => (a.created_at === b.created_at ? (a.id < b.id ? 1 : -1) : (a.created_at < b.created_at ? 1 : -1)));
      if (!url.searchParams.has('limit')) {
        res.end(JSON.stringify(filtered));
        return;
      }
      const limit = Number(url.searchParams.get('limit'));
      const cursor = url.searchParams.get('cursor');
      const before = cursor ? decodeCursor(cursor)?.before : null;
      const rest = before
        ? filtered.filter(row => row.created_at < before.created_at
          || (row.created_at === before.created_at && row.id < before.id))
        : filtered;
      const page = rest.slice(0, limit);
      const last = page[page.length - 1];
      res.end(JSON.stringify({
        orders: page,
        nextCursor: rest.length > limit ? encodeCursor({ before: last }) : null,
      }));
      return;
    }
    res.end(JSON.stringify({}));
  });
  return new Promise(resolve => server.listen(0, '127.0.0.1', () => {
    t.after(() => new Promise(done => { server.closeAllConnections(); server.close(done); }));
    state.url = `http://127.0.0.1:${server.address().port}`;
    resolve(state);
  }));
}

function seedRows(count) {
  return Array.from({ length: count }, (_, index) => ({
    id: `APP-${String(index + 1).padStart(4, '0')}`,
    title: `单 ${index}`,
    status: ['draft', 'in_progress', 'submitted', 'closed'][index % 4],
    assignee: ['one', 'two'][index % 2],
    thread: index % 2 === 0 ? '主线 · 甲' : '主线 · 乙',
    project_id: index % 3 === 0 ? 'app' : 'other',
    created_at: `2026-01-01 00:${String(Math.floor(index / 60)).padStart(2, '0')}:${String(index % 60).padStart(2, '0')}`,
  }));
}

async function memberBoot(t, home) {
  return bootMember(t, { homeUrl: home.url, kind: null, homeKey: HOME_TOKEN });
}

test('the member-side gate answers 400 list_needs_page for unbounded reads before asking home', async (t) => {
  const home = await fakeServerHome(t, seedRows(10));
  const { call } = await memberBoot(t, home);
  const before = home.requests.length;
  for (const query of ['', 'assignee=one', 'brief=1', 'project_id=app', 'status=draft']) {
    const answer = await call('GET', `/api/orders${query ? `?${query}` : ''}`);
    assert.equal(answer.status, 400, query || '(裸)');
    assert.equal(answer.body.code, 'list_needs_page', query);
  }
  assert.equal(home.requests.length, before, '被门拒掉的读一个都没问家里');
  for (const query of ['ids=APP-0001', 'open=1', `thread=${encodeURIComponent('主线 · 甲')}`]) {
    const answer = await call('GET', `/api/orders?${query}`);
    assert.equal(answer.status, 200, query);
    assert.ok(Array.isArray(answer.body), query);
  }
});

test('an empty or repeated thread is a 400 before any upstream request, paged or not', async (t) => {
  const home = await fakeServerHome(t, seedRows(10));
  const { call } = await memberBoot(t, home);
  const before = home.requests.length;
  // 空 / 重复 thread × 不带页 / 带页 四格：放过去就是丢掉筛子整读（C-007）
  for (const query of ['thread=', 'thread=&thread=x', 'thread=&limit=5', 'thread=&thread=x&limit=5']) {
    const answer = await call('GET', `/api/orders?${query}`);
    assert.equal(answer.status, 400, `空/重复 thread 要拒：${query} 回了 ${answer.status}`);
  }
  assert.equal(home.requests.length, before, '一个请求都不往服务器发');
  // 对照：正常 thread 不带页照样转发上去（门没把好筛子也卡死）
  const control = await call('GET', `/api/orders?thread=${encodeURIComponent('主线 · 甲')}`);
  assert.equal(control.status, 200, '对照：正常 thread 照常');
  assert.equal(home.requests.length, before + 1, '对照真往服务器发了');
});

test('a paged walk through the member forwarder equals the upstream filtered set, never an empty page with a cursor', async (t) => {
  const rows = seedRows(150);
  const home = await fakeServerHome(t, rows);
  const { call } = await memberBoot(t, home);
  for (const [name, query, upstreamFilter] of [
    ['assignee', 'assignee=one', row => row.assignee === 'one'],
    ['thread', `thread=${encodeURIComponent('主线 · 甲')}`, row => row.thread === '主线 · 甲'],
    ['status', 'status=draft', row => row.status === 'draft'],
    ['project', 'project_id=app', row => row.project_id === 'app'],
  ]) {
    const seen = [];
    let cursor = null;
    for (let guard = 0; guard < 200; guard += 1) {
      const url = `/api/orders?limit=7&${query}${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''}`;
      const answer = await call('GET', url);
      assert.equal(answer.status, 200, `${name}: ${JSON.stringify(answer.body)}`);
      if (!answer.body.orders.length && answer.body.nextCursor) throw new Error(`${name}：空页带着 nextCursor`);
      seen.push(...answer.body.orders);
      cursor = answer.body.nextCursor;
      if (!cursor) break;
    }
    const expected = rows.filter(upstreamFilter).map(row => row.id);
    assert.deepEqual(seen.map(row => row.id).sort(), expected.sort(), name);
  }
});

test('the paged forward carries assignee and thread upstream as given', async (t) => {
  const home = await fakeServerHome(t, seedRows(5));
  const { call } = await memberBoot(t, home);
  const answer = await call('GET', `/api/orders?limit=5&assignee=one&thread=${encodeURIComponent('主线 · 甲')}`);
  assert.equal(answer.status, 200, JSON.stringify(answer.body));
  const upstream = home.requests.filter(path => path.startsWith('/api/orders?')).at(-1);
  const url = new URL(upstream, 'http://fixture');
  assert.equal(url.searchParams.get('assignee'), 'one');
  assert.equal(url.searchParams.get('thread'), '主线 · 甲');
  assert.equal(url.searchParams.get('limit'), '5');
});
