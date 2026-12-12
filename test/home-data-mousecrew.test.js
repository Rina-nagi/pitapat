const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const { Client } = require('@modelcontextprotocol/sdk/client/index.js');
const { StreamableHTTPClientTransport } = require('@modelcontextprotocol/sdk/client/streamableHttp.js');
const { build } = require('../src/server');
const { normalizeAgent } = require('../src/config');

const TOKEN = 'member-board-fixture-token';
const HOME_TOKEN = 'member-board-home-fixture-token';
const LINE = { name: 'delivery', owner: 'home-mouse', space: 'public', status: 'building', project: 'app',
  kind: 'main', plan: [], log: [], extra: { preserved: true } };

async function fixture(t, kind = 'mousecrew') {
  const requests = [], refusals = new Map();
  const order = { id: 'APP-1', thread: 'delivery', status: 'assigned', assignee: 'home-mouse' };
  const rows = [LINE, { ...LINE, name: 'private', space: 'private', owner: 'other' },
    { ...LINE, name: 'literal', owner: 'literal-owner' }];
  const home = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', chunk => chunks.push(chunk));
    req.on('end', () => {
      const body = chunks.length ? JSON.parse(Buffer.concat(chunks)) : undefined;
      requests.push({ method: req.method, path: req.url, body, origin: req.headers['x-mousecrew-agent'] });
      assert.equal(req.headers.authorization, `Bearer ${HOME_TOKEN}`);
      res.setHeader('Content-Type', 'application/json');
      const forced = refusals.get(req.url);
      if (forced) { res.statusCode = forced.status; return res.end(JSON.stringify(forced.body)); }
      const url = new URL(req.url, 'http://fixture');
      let result;
      if (req.method === 'GET' && url.pathname === '/api/threads') {
        const owners = url.searchParams.getAll('owner');
        const selected = rows.filter(row => (!owners.length || owners.includes(row.owner))
          && (url.searchParams.get('space') === 'all' || row.space === (url.searchParams.get('space') || 'public')));
        result = kind === 'mousecrew' ? { threads: selected, nextCursor: null } : selected;
      }
      else if (req.method === 'GET' && url.pathname.startsWith('/api/threads/')) {
        result = url.pathname.endsWith('/private') ? rows[1] : LINE;
      } else if (req.method === 'GET' && url.pathname === '/api/orders' && url.searchParams.has('limit')) result = { orders: [order], nextCursor: null };
      else if (req.method === 'GET' && url.pathname === '/api/orders/APP-1') result = order;
      else if (req.method === 'GET') result = { path: req.url, original: ['raw'], owner: 'home-mouse' };
      else if (url.pathname.endsWith('/asks')) {
        res.statusCode = 201;
        result = { ask: { id: 'ask-1', asked_by: body.who, text: body.text }, undelivered: [] };
      } else result = { ok: true, original: body };
      res.end(JSON.stringify(result));
    });
  });
  await new Promise(resolve => home.listen(0, '127.0.0.1', resolve));
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'member-board-'));
  const tokenFile = path.join(directory, 'auth.json'), homeTokenFile = path.join(directory, 'home.json');
  fs.writeFileSync(tokenFile, JSON.stringify({ token: TOKEN }), { mode: 0o600 });
  fs.writeFileSync(homeTokenFile, JSON.stringify({ token: HOME_TOKEN }), { mode: 0o600 });
  const workspaces = [{ id: 'seat', displayName: 'Fixture mouse', workDir: directory,
    homeIdentity: { id: 'home-mouse', aliases: ['Home mouse'] } }];
  const raw = [
    { id: 'main', workspace: 'seat' },
    { id: 'side', workspace: 'seat', side: { parent: 'main', parentThread: 'delivery', branch: 'implementation' } },
    { id: 'wrong', workspace: 'seat', side: { parent: 'main', parentThread: 'elsewhere', branch: 'other' } },
    { id: 'plain', workspace: null },
  ].map(row => ({ ...row, transport: 'local', runner: 'exec', workDir: directory,
    exec: { command: '/usr/bin/false', args: [] }, repos: ['app'],
    ...(row.workspace ? { homeIdentity: { id: row.id === 'main' ? 'home-mouse' : `home-mouse-${row.id}`, aliases: [] } } : {}),
  }));
  const url = `http://127.0.0.1:${home.address().port}`;
  const ctx = build({ config: {
    host: '127.0.0.1', port: 0, tokenFile, dbPath: path.join(directory, 'store.db'),
    archivePath: path.join(directory, 'archive.jsonl'), projectsDir: path.join(directory, 'projects'),
    projectDiscoveryFile: path.join(directory, 'discovery.json'), projects: [{ id: 'app', name: 'App', prefix: 'APP' }],
    notify: { type: 'none' }, delivery: {}, nudge: { enabled: false }, contextWatch: { enabled: false },
    crewMcp: true, workspaces,
    homeBridge: { ...(kind ? { kind } : {}), privateUrl: url, publicUrl: url, tokenFile: homeTokenFile },
  }, agents: raw.map(row => normalizeAgent(row, workspaces)), roster: raw });
  const server = http.createServer(ctx.app);
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  t.after(async () => {
    ctx.homeBridge.destroy(); ctx.login.destroy(); ctx.projectDocuments.detach(); ctx.meetings.detach();
    ctx.hub.detach(); ctx.dispatcher.detach(); ctx.threadWatcher.stop(); ctx.lifetick.stop();
    ctx.watchdogFollowup.stop(); ctx.manager.destroyAll(); ctx.logbook.close(); await ctx.store.close();
    server.closeAllConnections(); home.closeAllConnections();
    await Promise.all([new Promise(resolve => server.close(resolve)), new Promise(resolve => home.close(resolve))]);
    fs.rmSync(directory, { recursive: true, force: true });
  });
  const call = async (method, route, body, agent = 'main', token = TOKEN) => {
    const result = await fetch(base + route, { method,
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json', 'X-Mousecrew-Agent': agent },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    return { status: result.status, body: await result.json() };
  };
  return { ctx, base, call, requests, refusals, order, rows, home };
}

test('mousecrew board refuses retired arrays and preserves native paged query and reply shapes', async t => {
  const h = await fixture(t);
  assert.equal((await h.call('GET', '/api/threads')).status, 400);
  const query = '?archived=all&space=all&project=app&kind=main&parent=root&limit=50';
  const listed = await h.call('GET', '/api/threads' + query);
  assert.equal(listed.status, 200);
  assert.deepEqual(listed.body, { threads: h.rows, nextCursor: null });
  const forwarded = new URL(h.requests.at(-1).path, 'http://fixture');
  assert.equal(forwarded.pathname, '/api/threads');
  assert.deepEqual([...forwarded.searchParams].sort(), [...new URLSearchParams(query)].sort());
  assert.deepEqual((await h.call('GET', '/api/threads?owner=main&limit=50')).body.threads, [LINE]);
  assert.deepEqual((await h.call('GET', '/api/threads?owner=literal-owner&limit=50')).body.threads, [h.rows[2]]);
  assert.deepEqual((await h.call('GET', '/api/threads/delivery?discussion=1')).body, LINE);
  for (const route of ['/api/maps/app?root=1', '/api/orders?status=assigned&project_id=app&assignee=home-mouse',
    '/api/orders/APP-1?since=2&full=true', '/api/asks?state=open&space=public', '/api/asks/recipients', '/api/projects']) {
    const got = await h.call('GET', route);
    assert.equal(got.status, 200, route);
    assert.deepEqual(got.body, route.startsWith('/api/orders/APP-1') ? h.order : { path: route, original: ['raw'], owner: 'home-mouse' });
    assert.equal(h.requests.at(-1).path, route);
  }
  const paged = await h.call('GET', '/api/orders?limit=50&q=app');
  assert.equal(paged.status, 200, JSON.stringify(paged.body));
  assert.deepEqual(paged.body, { orders: [h.order], nextCursor: null }, 'the page comes back exactly as the home sent it');
  assert.equal(h.requests.at(-1).path, '/api/orders?limit=50&q=app');
  const detail = await h.call('GET', '/api/orders/APP-1?logs_cursor=abc');
  assert.equal(detail.status, 200);
  assert.equal(h.requests.at(-1).path, '/api/orders/APP-1?logs_cursor=abc');

  // 「能不能建项目」看 ?archived=all：成员机的项目在家那台，这一格跟它别的项目口子一样拒。
  const beforeAll = h.requests.length;
  const refusedAll = await h.call('GET', '/api/projects?archived=all');
  assert.equal(refusedAll.status, 409);
  assert.equal(refusedAll.body.error, '项目在家那台上建');
  assert.equal(h.requests.length, beforeAll, '拒的那一格不许打到家里');
  const before = h.requests.length;
  assert.equal((await h.call('GET', '/api/orders/meta/states')).status, 200);
  assert.equal(h.requests.length, before);
});

test('mousecrew file panel builds a local project row and never asks the other home to build one', async t => {
  const h = await fixture(t);
  const before = h.requests.length;
  const created = await h.call('POST', '/api/project-tree/projects', { name: '成员机面板' });
  assert.equal(created.status, 201);
  assert.equal(created.body.project.name, '成员机面板');
  assert.equal(h.requests.length, before, '成员机的项目在家那台上，这一发不许打过去');
  assert.ok((await h.call('GET', '/api/project-tree/projects')).body.projects
    .some(project => project.name === '成员机面板'), '本机名册要留下这一行');
});

test('mousecrew native identity filters use the real home thread and order routes', async t => {
  const h = await fixture(t);
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'native-board-home-'));
  const tokenFile = path.join(directory, 'auth.json');
  fs.writeFileSync(tokenFile, JSON.stringify({ token: HOME_TOKEN }), { mode: 0o600 });
  const workspaces = [{ id: 'home-seat', displayName: 'Home', workDir: directory,
    homeIdentity: { id: 'local-mouse', aliases: [] } }];
  const home = build({ config: { host: '127.0.0.1', port: 0, tokenFile,
    dbPath: path.join(directory, 'store.db'), archivePath: path.join(directory, 'archive.jsonl'),
    projectsDir: path.join(directory, 'projects'), projectDiscoveryFile: path.join(directory, 'discovery.json'),
    notify: { type: 'none' }, delivery: {}, nudge: { enabled: false }, contextWatch: { enabled: false }, workspaces,
  }, agents: [normalizeAgent({ id: 'home-local', workspace: 'home-seat', transport: 'terminal',
    terminal: { adapter: 'none' } }, workspaces)] });
  const received = [];
  h.home.removeAllListeners('request');
  h.home.on('request', (req, res) => { received.push(req.url); home.app(req, res); });
  t.after(() => {
    home.login.destroy(); home.projectDocuments.detach(); home.meetings.detach();
    home.hub.detach(); home.dispatcher.detach(); home.threadWatcher.stop(); home.lifetick.stop();
    home.watchdogFollowup.stop(); home.manager.destroyAll(); home.logbook.close(); home.store.close();
    fs.rmSync(directory, { recursive: true, force: true });
  });
  const post = async (route, body, token, status) => {
    const result = await fetch(h.ctx.homeBridge.config.privateUrl + route, { method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
    assert.equal(result.status, status, route);
    return result.json();
  };
  const issued = await post('/api/device-keys', { name: 'Native board member', issueId: require('node:crypto').randomUUID() }, HOME_TOKEN, 200);
  fs.writeFileSync(h.ctx.homeBridge.config.tokenFile, JSON.stringify({ token: issued.key }), { mode: 0o600 });
  await post('/api/group/roster', { device: 'native-member', entries: [
    { id: 'home-mouse', name: 'Member main', mouse: 'home-mouse', kind: 'main' },
    { id: 'home-mouse-side', name: 'Member side', mouse: 'home-mouse', kind: 'side', thread: 'Native member' },
  ] }, issued.key, 200);
  const project = await post('/api/projects', { name: 'Native board', prefix: 'NAT' }, HOME_TOKEN, 201);
  for (const [name, owner] of [['Native member', 'home-mouse'], ['Native alias', 'Home mouse'], ['Native other', 'local-mouse']]) {
    await post('/api/threads', { name, owner, project: project.id }, HOME_TOKEN, 200);
  }
  const order = await post('/api/orders', { title: 'Assigned to the home side address',
    project_id: project.id, assignee: 'home-mouse-side', actor: 'home-local' }, HOME_TOKEN, 200);
  assert.equal(h.ctx.identity.sameMouse('main', 'home-mouse-side'), false);
  assert.equal(home.identity.sameMouse('home-mouse', 'home-mouse-side'), true);
  await t.test('owner expands upstream to member home identity', async () => {
    const query = `?owner=main&project=${project.id}&kind=main&limit=50`;
    const listed = await h.call('GET', '/api/threads' + query);
    assert.equal(listed.status, 200);
    assert.deepEqual(listed.body.threads.map(row => row.name).sort(), ['Native alias', 'Native member']);
    const forwarded = new URL(received.at(-1), 'http://fixture');
    assert.ok(forwarded.searchParams.getAll('owner').includes('home-mouse'));
    assert.ok(forwarded.searchParams.getAll('owner').includes('Home mouse'));
    assert.equal(forwarded.searchParams.get('project'), project.id);
    assert.equal(forwarded.searchParams.get('kind'), 'main');
    const other = await h.call('GET', '/api/threads?owner=local-mouse&limit=50');
    assert.deepEqual(other.body.threads.map(row => row.name), ['Native other']);
  });
  await t.test('assignee maps local window to home mouse and preserves unknown names', async () => {
    const route = `/api/orders?limit=50&assignee=main&project_id=${project.id}&status=${order.status}`;
    const listed = await h.call('GET', route);
    assert.equal(listed.status, 200);
    assert.deepEqual(listed.body.orders.map(row => row.id), [order.id]);
    const forwarded = new URL(received.at(-1), 'http://fixture');
    assert.equal(forwarded.searchParams.get('assignee'), 'home-mouse');
    assert.equal(forwarded.searchParams.get('project_id'), project.id);
    assert.equal(forwarded.searchParams.get('status'), order.status);
    assert.deepEqual((await h.call('GET', '/api/orders?limit=50&assignee=home-local')).body.orders, []);
    assert.deepEqual((await h.call('GET', '/api/orders?limit=50&assignee=home-mouse-side')).body.orders.map(row => row.id), [order.id]);
    assert.equal(received.at(-1), '/api/orders?limit=50&assignee=home-mouse-side');
    assert.deepEqual((await h.call('GET', '/api/orders?limit=50&assignee=unregistered')).body.orders, []);
    assert.equal(received.at(-1), '/api/orders?limit=50&assignee=unregistered');
  });
  await t.test('member desktop dismiss closes the ask in the real home database', async () => {
    const asked = await h.call('POST', '/api/threads/Native%20member/asks', { text: 'Choose at home' }, 'side', h.ctx.scopedTokens.create('side'));
    assert.equal(asked.status, 201, JSON.stringify(asked.body));
    const id = asked.body.ask.id;
    const closed = await h.call('POST', `/api/asks/${id}/dismiss`);
    assert.equal(closed.status, 200, JSON.stringify(closed.body));
    assert.equal(closed.body.ask.closed.by, 'human');
    assert.equal(home.store.db.prepare('SELECT state FROM thread_asks WHERE id = ?').get(id).state, 'closed');
    assert.deepEqual((await h.call('GET', '/api/asks')).body.asks, []);
  });
});

test('mousecrew board write signatures reuse scoped metadata without translating native bodies', async t => {
  const h = await fixture(t);
  const cases = [
    ['POST', '/api/threads', { name: 'new', owner: 'main', project: 'app' }, 'owner'],
    ['PATCH', '/api/threads/delivery', { field: 'owner', value: 'main' }, null],
    ['PATCH', '/api/threads/delivery', { field: 'needs_human', value: 'question' }, null],
    ['POST', '/api/threads/delivery/plan', { items: ['one'] }, null],
    ['POST', '/api/threads/delivery/log', { who: 'main', what: 'note', no_plan_change: true }, 'who'],
    ['POST', '/api/threads/delivery/promote', { plan_items: ['one'], design_doc: 'a.md' }, 'who'],
    ['POST', '/api/threads/delivery/demote', { why: 'revise' }, 'who'],
    ['POST', '/api/threads/delivery/start', {}, 'who'],
    ['POST', '/api/threads/delivery/tick', {}, 'who'],
    ['POST', '/api/threads/delivery/close', {}, 'who'],
    ['POST', '/api/threads/delivery/finish', { snapshot: 'done' }, null],
    ['POST', '/api/threads/delivery/archive', { undo: true }, null],
    ['POST', '/api/threads/delivery/plan/1/uncheck', {}, null],
    ['POST', '/api/maps', { project: 'app', text: 'item' }, null],
    ['PATCH', '/api/maps/1', { text: 'changed' }, null],
    ['DELETE', '/api/maps/1', undefined, null],
  ];
  for (const [method, route, body, field] of cases) {
    const got = await h.call(method, route, body);
    assert.equal(got.status, 200, route);
    const expected = { ...body, ...(field ? { [field]: 'home-mouse' } : {}) };
    if (body?.field === 'owner') expected.value = 'home-mouse';
    assert.deepEqual(h.requests.at(-1), { method, path: route, body: expected, origin: undefined });
    assert.deepEqual(got.body, { ok: true, original: expected });
  }
  const count = h.requests.length;
  assert.equal((await h.call('POST', '/api/threads/delivery/plan/1/check', {})).body.error, 'use_log_check');
  assert.equal(h.requests.length, count);
  for (const [method, route, body] of cases.filter(([method]) => method !== 'GET')) {
    assert.equal((await h.call(method, route, body, 'plain')).status, 403, route);
  }
  assert.equal(h.requests.length, count);
});

test('mousecrew native asks preserve origin only for ask and close, and do not locally duplicate a notice', async t => {
  const h = await fixture(t);
  const sent = [];
  h.ctx.dispatcher.deliverDirect = async (...args) => { sent.push(args); return { ok: true }; };
  const token = h.ctx.scopedTokens.create('side');
  const asked = await h.call('POST', '/api/threads/delivery/asks', { text: 'decide' }, 'side', token);
  assert.equal(asked.status, 201);
  assert.equal(h.requests.at(-1).origin, 'home-mouse-side');
  assert.equal(h.requests.at(-1).body.who, 'home-mouse');
  assert.equal(sent.length, 0);
  assert.equal((await h.call('POST', '/api/asks/ask-1/close', { decision: 'yes' }, 'side', token)).status, 200);
  assert.equal(h.requests.at(-1).origin, 'home-mouse-side');
  assert.equal(h.requests.at(-1).body.who, 'home-mouse');
  const count = h.requests.length;
  assert.equal((await h.call('POST', '/api/asks/ask-1/reply', { text: 'no' }, 'side', token)).status, 403);
  assert.equal(h.requests.length, count);
  assert.equal((await h.call('POST', '/api/asks/ask-1/reply', { to: 'home-mouse', text: 'yes' })).status, 200);
  assert.equal(h.requests.at(-1).origin, undefined);
  const phone = h.ctx.phoneKeys.pair(h.ctx.phoneKeys.createCode().code, 'Member phone').token;
  const device = await h.call('POST', '/api/device-keys', { name: 'Member local device', issueId: require('node:crypto').randomUUID() });
  assert.equal(device.status, 200);
  const beforeUntrusted = h.requests.length;
  for (const key of [phone, device.body.key]) {
    assert.equal((await h.call('POST', '/api/asks/ask-1/reply', { text: 'not the desktop caller' }, 'main', key)).status, 403);
    assert.equal(h.requests.length, beforeUntrusted);
  }
});

test('member desktop dismiss reaches the native home without a body; scoped caller is refused', async t => {
  const h = await fixture(t);
  const allowed = await h.call('POST', '/api/asks/ask-1/dismiss');
  assert.equal(allowed.status, 200);
  assert.deepEqual(h.requests.at(-1), { method: 'POST', path: '/api/asks/ask-1/dismiss', body: undefined, origin: undefined });
  const before = h.requests.length;
  const refused = await h.call('POST', '/api/asks/ask-1/dismiss', undefined, 'side', h.ctx.scopedTokens.create('side'));
  assert.equal(refused.status, 403);
  assert.equal(h.requests.length, before);
  h.refusals.set('/api/asks/ask-1/dismiss', { status: 409, body: { error: '这件已经收了' } });
  const closed = await h.call('POST', '/api/asks/ask-1/dismiss');
  assert.equal(closed.status, 409);
  assert.equal(closed.body.error, '这件已经收了');
});

test('mousecrew scoped windows and real crew delegation share the same native order gate', async t => {
  const h = await fixture(t);
  const token = h.ctx.scopedTokens.create('side');
  const client = new Client({ name: 'member-board-fixture', version: '1.0.0' });
  await client.connect(new StreamableHTTPClientTransport(new URL(h.base + '/mcp/crew'), {
    requestInit: { headers: { Authorization: `Bearer ${token}`, 'X-Mousecrew-Agent': 'side' } },
  }));
  t.after(() => client.close());
  const accepted = await client.callTool({ name: 'order_accept', arguments: { id: 'APP-1' } });
  assert.equal(accepted.isError, undefined);
  assert.deepEqual(h.requests.slice(-2).map(row => [row.method, row.path]), [
    ['GET', '/api/orders/APP-1'], ['POST', '/api/orders/APP-1/accept'],
  ]);
  assert.equal(h.requests.at(-1).body.actor, 'home-mouse');
  for (const agent of ['main', 'wrong']) {
    const before = h.requests.length;
    const refused = await h.call('POST', '/api/orders/APP-1/accept', {}, agent, h.ctx.scopedTokens.create(agent));
    assert.equal(refused.status, 409);
    assert.equal(refused.body.error, 'order_held_by_side');
    assert.deepEqual(h.requests.slice(before).map(row => [row.method, row.path]), [['GET', '/api/orders/APP-1']]);
  }
  for (const operation of ['transition', 'delivery', 'logs', 'dispatch', 'assign', 'unfreeze', 'pause', 'resume']) {
    const body = operation === 'logs' ? { detail: 'note' } : { to_status: 'submitted' };
    assert.equal((await h.call('POST', `/api/orders/APP-1/${operation}`, body, 'side', token)).status, 200, operation);
    assert.equal(h.requests.at(-1).body[operation === 'logs' ? 'agent_name' : 'actor'], 'home-mouse');
  }
  for (const route of ['/api/orders', '/api/orders/restart-done']) {
    assert.equal((await h.call('POST', route, { title: 'new' }, 'side', token)).status, 200);
    assert.equal(h.requests.at(-1).body.actor, 'home-mouse');
  }
  h.order.thread = null;
  assert.equal((await h.call('POST', '/api/orders/APP-1/accept', {}, 'main', h.ctx.scopedTokens.create('main'))).status, 200);
});

test('mousecrew visibility remains local and raw 4xx and unavailable order reads do not mutate', async t => {
  const h = await fixture(t), token = h.ctx.scopedTokens.create('side');
  assert.deepEqual((await h.call('GET', '/api/threads?space=public&limit=50', undefined, 'side', token)).body.threads, [LINE, h.rows[2]]);
  assert.equal((await h.call('GET', '/api/threads/private', undefined, 'side', token)).status, 404);
  h.refusals.set('/api/orders/APP-1', { status: 404, body: { error: { nested: 'missing' }, extra: true } });
  const count = h.requests.length;
  assert.deepEqual(await h.call('POST', '/api/orders/APP-1/accept', {}, 'side', token),
    { status: 404, body: { error: { nested: 'missing' }, extra: true } });
  assert.equal(h.requests.length, count + 1);
  const keyRejected = { status: 403, body: { error: '家不再认这台设备的钥匙（可能已被收回），暂时读写不了家里的东西。', code: 'home_key_rejected' } };
  h.refusals.set('/api/orders/APP-1', { status: 401, body: { error: 'unauthorized' } });
  h.refusals.set('/api/threads/delivery', { status: 401, body: { error: 'unauthorized' } });
  assert.deepEqual(await h.call('POST', '/api/orders/APP-1/accept', {}, 'side', token), keyRejected);
  assert.deepEqual(await h.call('GET', '/api/threads/delivery', undefined, 'side', token), keyRejected);
  h.refusals.delete('/api/orders/APP-1');
  h.refusals.delete('/api/threads/delivery');
  for (const [method, route] of [['POST', '/api/projects'], ['PATCH', '/api/projects/app'], ['POST', '/api/projects/app/archive']]) {
    assert.deepEqual(await h.call(method, route, {}), { status: 409, body: { error: '项目在家那台上建' } });
  }
  const beforeStop = h.requests.length;
  h.home.closeAllConnections();
  await new Promise(resolve => h.home.close(resolve));
  assert.deepEqual(await h.call('POST', '/api/orders/APP-1/accept', {}, 'side', token),
    { status: 502, body: { error: '家里连不上，线程和单子暂时读不到' } });
  assert.equal(h.requests.length, beforeStop);
});

test('the same native home with kind omitted still uses external translation and refuses orders', async t => {
  const h = await fixture(t, null);
  assert.equal((await h.call('GET', '/api/threads')).status, 400);
  assert.equal((await h.call('GET', '/api/threads?limit=50')).status, 502, 'native arrays are not an external paged payload');
  const before = h.requests.length;
  assert.deepEqual(await h.call('POST', '/api/orders/APP-1/accept', {}),
    { status: 409, body: { error: '自用版的单走 ~/task.sh（开单权和门都在那）：改用 ~/task.sh <动词> <单号> -s <你的名字>，动词是工具名去掉 order_、下划线换短横（order_comment → comment，order_audit_pass → audit-pass）。order_merged 没有对应：自用版过审和合并照旧是 audit-pass 一步。照这句换过去就是照报错改，不算绕过' } });
  assert.equal(h.requests.length, before);
});
