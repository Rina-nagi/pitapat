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
  mapValue,
  toHomeThreadCreate,
  toHomeThreadPatch,
  toLocalError,
  toLocalMap,
  toLocalRecipients,
  toLocalThread,
} = require('../src/lib/home-data-shape');

const LOCAL_TOKEN = 'home-data-local-test-token';
const HOME_TOKEN = 'home-data-upstream-test-token';
const PROJECTS = [{ id: 'app', name: 'Application', prefix: 'APP' }];
const HUMAN_FIELD = 'pending_owner';

function threadRow(name = '主线 · 一') {
  return {
    thread: name,
    owner: 'fixture-mouse',
    status: '进行中',
    goal: 'goal',
    next: 'next',
    blocked: '依赖',
    [HUMAN_FIELD]: '要拍板',
    kind: '主线',
    parent: '',
    map_item: 7,
    holder: 'fixture-holder',
    updated: '2026-10-21',
    settled: '定稿A',
    design_doc: 'docs/a.md',
    discussion_log: [{ date: '2026-10-01', who: 'a', what: 'd1', phase: '讨论中' }],
    archived_at: null,
    source: 'fixture',
    plan: [{ idx: 1, done: false, text: 'one', order: 'APP-001' }],
    branches: [{ thread: '分支一', status: '待办', holder: '', progress: { done: 0, total: 1 } }],
  };
}

function mapTree() {
  return {
    project: 'app',
    generated_at: 'now',
    progress: { done: 0, total: 1 },
    items: [{
      id: 7, project: 'app', parent_id: '', idx: 1, text: 'root', legacy_done: false, done: false,
      threads: [{ thread: '主线 · 一', status: '进行中', holder: 'fixture-holder', progress: { done: 0, total: 1 } }],
      children: [],
    }],
  };
}

function askRow(overrides = {}) {
  return {
    id: 'ask-1', thread: '主线 · 一', project: 'app', text: '怎么定',
    asked_by: 'fixture-mouse', asked_at: '2026-10-22T00:00:00Z', asked_at_estimated: false,
    order_id: 'APP-001', state: 'open', reply: null, closed: null, ...overrides,
  };
}

async function fakeHome(t) {
  const state = { requests: [], hang: null, status: new Map() };
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', chunk => chunks.push(chunk));
    req.on('end', () => {
      let body;
      try { body = chunks.length ? JSON.parse(Buffer.concat(chunks)) : undefined; } catch { body = null; }
      state.requests.push({ method: req.method, path: req.url, body,
        authorized: req.headers.authorization === `Bearer ${HOME_TOKEN}` });
      if (state.hang === req.url) return;
      const forced = state.status.get(req.url);
      if (forced) {
        res.writeHead(forced.status, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(forced.body));
        return;
      }
      const url = new URL(req.url, 'http://fixture');
      let payload;
      if (req.method === 'GET' && url.pathname === '/api/threads') {
        payload = { threads: [threadRow(), { ...threadRow('字面 owner'), owner: 'fixture-literal' }], generated_at: 'now' };
      } else if (req.method === 'GET' && url.pathname.startsWith('/api/threads/')) {
        payload = threadRow(decodeURIComponent(url.pathname.slice('/api/threads/'.length)));
      } else if (req.method === 'POST' && /^\/api\/threads\/[^/]+\/asks$/.test(url.pathname)) {
        payload = { ask: askRow({
          thread: decodeURIComponent(url.pathname.split('/')[3]), text: body.text,
          asked_by: body.who, order_id: body.order || null,
        }) };
      } else if (req.method === 'GET' && url.pathname === '/api/asks/recipients') {
        payload = { recipients: [
          { id: 'fixture-mouse', name: '潮' },
          { id: 'side-identity', name: '副窗身份' },
          { id: 'server-only', name: '服务器鼠' },
        ] };
      } else if (req.method === 'GET' && url.pathname === '/api/asks') {
        payload = { asks: [askRow()] };
      } else if (req.method === 'POST' && /^\/api\/asks\/[^/]+\/reply$/.test(url.pathname)) {
        payload = {
          ask: askRow({ state: 'replied', reply: { ...body, at: '2026-10-22T00:01:00Z' } }),
          undelivered: ['offline-window'],
        };
      } else if (req.method === 'POST' && /^\/api\/asks\/[^/]+\/close$/.test(url.pathname)) {
        payload = {
          ask: askRow({ state: 'closed', closed: { by: body.who, decision: body.decision, at: '2026-10-22T00:02:00Z' } }),
          order: { id: 'APP-001', resumed: true },
        };
      } else if (req.method === 'POST' && url.pathname === '/api/threads') {
        payload = { ok: true, data: { ...threadRow(body.thread), ...body, status: '新想法', updated: 'today' } };
      } else if (['PATCH', 'PUT', 'POST'].includes(req.method) && url.pathname.startsWith('/api/threads/')) {
        payload = { ok: true, data: threadRow() };
      } else if (req.method === 'GET' && url.pathname === '/api/map-items') {
        payload = mapTree();
      } else if (url.pathname === '/api/map-items' || url.pathname.startsWith('/api/map-items/')) {
        payload = { ok: true, data: mapTree().items[0] };
      } else if (req.method === 'GET' && url.pathname === '/api/projects') {
        payload = [
          { id: 'server-app', name: 'ServerApp', description: 'd', color: 'c', icon: 'i', sort_order: 1, repo_url: 'u' },
          { id: '77cf0ca6', name: '壳子', description: null, color: null, icon: null, sort_order: 2, repo_url: null },
        ];
      } else if (req.method === 'GET' && url.pathname === '/api/orders') {
        payload = [
          { id: 'APP-001', project_id: 'app', status: 'in_progress', assignee: 'one', title: 'one' },
          { id: 'APP-002', project_id: 'app', status: 'closed', assignee: 'other', title: 'two' },
        ];
      } else if (req.method === 'GET' && url.pathname === '/api/orders/APP-001') {
        payload = { id: 'APP-001', status: 'in_progress', timeline: '[{"status":"in_progress"}]', logs: [] };
      } else {
        res.writeHead(404, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'not_found' }));
        return;
      }
      res.writeHead(req.method === 'POST' && (url.pathname === '/api/threads' || url.pathname.endsWith('/asks')) ? 201 : 200,
        { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(payload));
    });
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  state.url = `http://127.0.0.1:${server.address().port}`;
  state.stop = async () => {
    server.closeAllConnections?.();
    if (server.listening) await new Promise(resolve => server.close(resolve));
  };
  t.after(state.stop);
  return state;
}

async function boot(t, { home = null, humanField = HUMAN_FIELD } = {}) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'home-data-'));
  const tokenFile = path.join(directory, 'auth.json');
  fs.writeFileSync(tokenFile, JSON.stringify({ token: LOCAL_TOKEN }), { mode: 0o600 });
  let homeBridge = null;
  if (home) {
    const homeTokenFile = path.join(directory, 'home-token.json');
    fs.writeFileSync(homeTokenFile, JSON.stringify({ token: HOME_TOKEN }), { mode: 0o600 });
    homeBridge = { privateUrl: home.url, publicUrl: home.url, tokenFile: homeTokenFile,
      ...(humanField ? { humanField } : {}) };
  }
  const workspaces = [
    { id: 'seat', displayName: '潮', workDir: directory,
      homeIdentity: { id: 'fixture-mouse', aliases: ['潮'] } },
    { id: 'plain-seat', displayName: 'Plain', workDir: path.join(directory, 'plain') },
  ];
  const raw = [
    { id: 'one', workspace: 'seat', transport: 'terminal', terminal: { adapter: 'none' }, repos: ['app'],
      homeIdentity: { id: 'fixture-mouse', aliases: ['潮'] } },
    { id: 'plain', workspace: 'plain-seat', transport: 'terminal', terminal: { adapter: 'none' }, repos: ['app'] },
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
    notify: { type: 'none' }, remoteBridge: { enabled: false },
    homeBridge, workspaces,
  };
  let ctx = null;
  let server = null;
  t.after(async () => {
    try { ctx?.homeBridge?.destroy(); } catch {}
    try { ctx?.meetings.detach(); ctx?.projectDocuments.detach(); ctx?.hub.detach(); ctx?.dispatcher.detach(); } catch {}
    try { ctx?.lifetick.stop(); } catch {}
    try { ctx?.manager.destroyAll(); ctx?.logbook.close(); await ctx?.store.close(); } catch {}
    try { server?.closeAllConnections?.(); if (server?.listening) await new Promise(resolve => server.close(resolve)); } catch {}
    for (const h of process._getActiveHandles()) {
      try { if (h.constructor.name === 'FSWatcher') h.close(); } catch {}
    }
    try { fs.rmSync(directory, { recursive: true, force: true }); } catch {}
  });
  ctx = build({ config, agents, roster: raw });
  server = http.createServer(ctx.app);
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  const call = async (method, route, body, agent = 'one', token = LOCAL_TOKEN) => {
    const response = await fetch(base + route, {
      method,
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json',
        ...(agent ? { 'X-Mousecrew-Agent': agent } : {}),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    let json = null;
    try { json = await response.json(); } catch {}
    return { status: response.status, body: json };
  };
  return { call, ctx };
}

function counts(db) {
  return Object.fromEntries(['threads', 'thread_plan', 'thread_log', 'work_orders', 'map_items']
    .map(table => [table, db.prepare(`SELECT COUNT(*) n FROM ${table}`).get().n]));
}


const thread = (over = {}) => ({ ...threadRow('线X'), status: '施工中', space: '公共', settled: '定到A', design_doc: 'd.md', discussion_log_count: 2, ...over });

test('五条动作：method、路径、body、回话', async t => {
  const home = await fakeHome(t);
  const { call, ctx } = await boot(t, { home });
  const cases = [
    ['promote', { who: 'liar', design_doc: 'd.md', plan_items: ['a', 'b'], project: 'app', map_item: 7, next: 'go' }, { who: 'fixture-mouse', design_doc: 'd.md', plan_items: ['a', 'b'], project: 'app', map_item: 7, next: 'go' }, thread(), 'building', 'public'],
    ['demote', { who: 'liar', why: 'w' }, { who: 'fixture-mouse', why: 'w' }, thread({ status: '讨论中' }), 'discussing', 'public'],
    ['start', { who: 'liar' }, { who: 'fixture-mouse' }, thread({ status: '进行中', space: '私有', kind: '' }), 'doing', 'private'],
    ['tick', { who: 'liar', note: 'n' }, { who: 'fixture-mouse', note: 'n' }, thread({ status: '进行中', space: '私有', kind: '' }), 'doing', 'private'],
    ['close', { who: 'liar', note: 'n' }, { who: 'fixture-mouse', note: 'n' }, thread({ status: '完成', space: '私有', kind: '' }), 'done', 'private'],
  ];
  for (const [action, send, want, reply, st, sp] of cases) {
    const url = `/api/threads/${encodeURIComponent('线X')}/${action}`;
    home.status.set(url, { status: 200, body: { ok: true, data: reply, hint: `HINT-${action}` } });
    const r = await call('POST', url, send);
    const up = home.requests.at(-1);
    assert.equal(up.method, 'POST', action);
    assert.equal(up.path, url, action);
    assert.deepEqual(up.body, want, action);
    assert.equal(r.status, 200, action);
    assert.equal(r.body.ok, true);
    assert.equal(r.body.hint, `HINT-${action}`);
    assert.equal(r.body.data.status, st, action);
    assert.equal(r.body.data.space, sp, action);
    assert.equal(r.body.data.settled, '定到A');
    assert.equal(r.body.data.design_doc, 'd.md');
    assert.equal(r.body.data.discussion_log_count, 2);
    assert.equal(r.body.data.name, '线X');
  }
  // 主窗、副窗令牌：过得了 require-token；who 写别人
  const scoped = ctx.scopedTokens.create('one');
  const url = `/api/threads/${encodeURIComponent('线X')}/start`;
  const asOther = await call('POST', url, { who: 'somebody-else' }, 'one', scoped);
  console.log('自用版 鼠令牌 who 写别人', asOther.status, JSON.stringify(asOther.body).slice(0, 120), '上游 who', home.requests.at(-1).body?.who);
  const asSelf = await call('POST', url, {}, 'one', scoped);
  assert.equal(asSelf.status, 200);
  assert.equal(home.requests.at(-1).body.who, 'fixture-mouse');
});

test('裸 check 不转发', async t => {
  const home = await fakeHome(t);
  const { call, ctx } = await boot(t, { home });
  const n = home.requests.length;
  const r = await call('POST', '/api/threads/x/plan/1/check', {});
  assert.deepEqual([r.status, r.body.error], [400, 'use_log_check']);
  assert.equal(home.requests.length, n);
  const scoped = ctx.scopedTokens.create('one');
  const r2 = await call('POST', '/api/threads/x/plan/1/check', {}, 'one', scoped);
  assert.equal(r2.status, 403);
  const unt = await call('POST', '/api/threads/x/plan/1/uncheck', {});
  assert.equal(home.requests.at(-1).path, '/api/threads/x/plan/1/uncheck');
  assert.equal(unt.status, 200);
});

test('详情 discussion、列表 space、asks space', async t => {
  const home = await fakeHome(t);
  const { call } = await boot(t, { home });
  const url = `/api/threads/${encodeURIComponent('线X')}`;
  home.status.set(`${url}?discussion=1&paged=1`, { status: 200, body: thread({ discussion_log: [{ date: '2026-10-01', who: 'a', what: 'd1', phase: '讨论中' }], log: [{ date: '2026-10-02', who: 'a', what: 'b1', phase: '施工中' }] }) });
  const d = await call('GET', `${url}?discussion=1`);
  assert.equal(home.requests.at(-1).path, `${url}?discussion=1&paged=1`);
  assert.equal(d.status, 200);
  assert.equal(d.body.discussion_log[0].what, 'd1');
  console.log('discussion_log 行回本机', JSON.stringify(d.body.discussion_log[0]), 'log 行回本机', JSON.stringify(d.body.log?.[0]));
  const plain = await call('GET', url);
  assert.equal(home.requests.at(-1).path, `${url}?paged=1`);
  await call('GET', `${url}?discussion=0`);
  assert.equal(home.requests.at(-1).path, `${url}?paged=1`, '只有 =1 才转');
  for (const [q, up] of [['private', '私有'], ['public', '公共'], ['all', 'all'], ['特殊的', '特殊的'], ['工作', '工作']]) {
    await call('GET', `/api/threads?space=${encodeURIComponent(q)}&limit=50`);
    assert.equal(new URL(home.requests.at(-1).path, 'http://x').searchParams.get('space'), up, `列表 ${q}`);
    await call('GET', `/api/asks?space=${encodeURIComponent(q)}`);
    assert.equal(new URL(home.requests.at(-1).path, 'http://x').searchParams.get('space'), up, `asks ${q}`);
  }
  assert.equal((await call('GET', '/api/threads')).status, 400);
  await call('GET', '/api/threads?limit=50');
  assert.equal(new URL(home.requests.at(-1).path, 'http://x').searchParams.has('space'), false);
});

test('建线、PATCH、日志翻字', async t => {
  const home = await fakeHome(t);
  const { call, ctx } = await boot(t, { home });
  const scoped = ctx.scopedTokens.create('one');
  await call('POST', '/api/threads', { name: 'n1', goal: 'g', next: 'n', space: 'private' });
  assert.equal(home.requests.at(-1).body.space, '私有');
  await call('POST', '/api/threads', { name: 'n2' });
  assert.equal(home.requests.at(-1).body.space, '公共');
  // 词表没有的字原样过（合同：不在表里的 space 不改写）
  await call('POST', '/api/threads', { name: 'n3', space: '特殊的' });
  assert.equal(home.requests.at(-1).body.space, '特殊的');
  for (const v of ['building', 'discussing', 'doing', 'done']) {
    const n0 = home.requests.length;
    const r = await call('PATCH', '/api/threads/x', { field: 'status', value: v });
    console.log(`自用版 PATCH status=${v}`, r.status, r.body?.error, '上游多收到', home.requests.length - n0, '个请求', home.requests.length > n0 ? JSON.stringify(home.requests.at(-1).body) : '');
  }
  const nb = home.requests.length;
  { const before = home.requests.length;
    const nope = await call('PATCH', '/api/threads/x', { field: 'snapshot', value: 'x' });
    console.log('自用版 PATCH snapshot', nope.status, nope.body?.error, '上游多收到', home.requests.length - before);
    assert.equal(nope.body?.error, 'snapshot_not_settable'); assert.equal(home.requests.length, before); }
  const kb = await call('PATCH', '/api/threads/x', { field: 'space', value: '特殊的' }, 'one', scoped);
  console.log('自用版 PATCH space=特殊的', kb.status, kb.body?.error, '上游多收到', home.requests.length - nb);
  await call('PATCH', '/api/threads/x', { field: 'space', value: 'private' }, 'one', scoped);
  assert.deepEqual(home.requests.at(-1).body, { space: '私有' });
  await call('PATCH', '/api/threads/x', { field: 'space', value: 'public' }, 'one', scoped);
  assert.deepEqual(home.requests.at(-1).body, { space: '公共' });
  await call('POST', '/api/threads/x/log', { who: 'liar', what: 'w', check: 1, evidence: 'ev' });
  assert.deepEqual(home.requests.at(-1).body, { who: 'fixture-mouse', what: 'w', evidence: 'ev', check: 1 });
});

test('错误码翻译、连不上', async t => {
  const home = await fakeHome(t);
  const { call } = await boot(t, { home });
  for (const code of ['bad_state', 'need_design', 'need_plan', 'need_why', 'no_next_step', 'status_has_own_door', 'private_no_plan', 'private_no_asks', 'need_evidence', 'step_follows_order', 'use_log_check', 'need_field']) {
    home.status.set('/api/threads/x/promote', { status: 400, body: { error: { code, message: 'x' } } });
    const r = await call('POST', '/api/threads/x/promote', {});
    assert.deepEqual([r.status, r.body.error, r.body.detail], [400, code, 'x'], code);
  }
  home.status.set('/api/threads/x/promote', { status: 404, body: { error: { code: 'not_found', message: 'm' } } });
  const nf = await call('POST', '/api/threads/x/promote', {});
  assert.equal(nf.status, 404);
  await home.stop();
  const gone = await call('POST', '/api/threads/x/promote', {});
  assert.equal(gone.status, 502);
  const before = gone.body.error;
  console.log('连不上', gone.status, before);
});

test('a home row that omits fields the local surface expects comes back as empty strings, not undefined', () => {
  // Upstream rows may lack settled/design_doc/discussion_log — the local
  // surface must still answer the fields it promises (mutation A29/R36/R37
  // cell: dropping the `?? ''` / spread default leaks `undefined` into JSON).
  const sparse = { thread: 'x', status: '新想法', kind: '主线', space: '公共', owner: '潮' };
  const local = toLocalThread(sparse, HUMAN_FIELD);
  assert.equal(local.settled, '', 'missing settled folds to empty string');
  assert.equal(local.design_doc, '', 'missing design_doc folds to empty string');
  assert.equal(local.discussion_log, undefined, 'missing discussion_log stays absent');
  const full = toLocalThread({ ...sparse, discussion_log: [{ at: 'a', who: 'w', what: 'line' }] }, HUMAN_FIELD);
  assert.deepEqual(full.discussion_log, [{ at: 'a', who: 'w', what: 'line' }], 'a present discussion_log rides through');
});

test('字表', () => {
  const m = (s) => toLocalThread({ thread: 't', status: s, kind: '主线', space: '公共' }, HUMAN_FIELD).status;
  assert.deepEqual(['讨论中', '施工中', '新想法', '进行中', '完成', '待办'].map(m), ['discussing', 'building', 'idea', 'doing', 'done', 'todo']);
  const s = (x) => toLocalThread({ thread: 't', status: '新想法', space: x }, HUMAN_FIELD).space;
  assert.deepEqual(['公共', '私有', '特殊的'].map(s), ['public', 'private', '特殊的']);
  // The local vocabulary has no 'blocked'. An unknown word passes
  // through untouched rather than mapping to a made-up pair (mutation X11).
  assert.equal(VALUE_MAPS.status.some((p) => p.includes('blocked') || p.includes('卡住')), false,
    'VALUE_MAPS.status does not reintroduce blocked');
  assert.equal(m('卡住'), '卡住', 'unknown words pass through');
  assert.deepEqual(toHomeThreadPatch({ field: 'status', value: 'blocked' }, 'o'), { status: 'blocked' });
});
