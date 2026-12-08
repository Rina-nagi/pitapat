'use strict';
// Generic build: a side window's ask through the REAL crew MCP entry
// (MCP client → crew tool → the asks route) must notify the main window.
// The crew tools sign thread_* with the workspace identity, so the notify
// verdict reads the origin window the token layer keeps (req.mousecrewOriginatingAgent)
// — these tests walk the whole chain instead of feeding `who` at function level.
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
const { createAsksRouter } = require('../src/routes/asks');
const express = require('express');
const { createRequireToken, ScopedTokenRegistry } = require('../src/lib/require-token');

async function boot(t, deps = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'crew-ask-entry-'));
  const tokenFile = path.join(dir, 'auth.json');
  const agentsFile = path.join(dir, 'agents.json');
  const token = 'fixture-server-token';
  fs.writeFileSync(tokenFile, JSON.stringify({ token }), { mode: 0o600 });
  fs.writeFileSync(path.join(dir, 'main-agent.json'), JSON.stringify({ workspace: 'seat' }));
  fs.writeFileSync(path.join(dir, 'delivery-flow.json'), JSON.stringify({ default: { review: 'user', merge: 'main', after_merge: 'none' }, projects: {} }));
  const workspaces = [{ id: 'seat', displayName: 'Seat', workDir: dir }];
  const roster = [
    { id: 'main', workspace: 'seat', displayName: 'Seat Mouse', transport: 'terminal', terminal: { adapter: 'none' }, repos: ['app'] },
    { id: 'side', workspace: 'seat', displayName: 'Side', transport: 'terminal', terminal: { adapter: 'none' }, repos: ['app'],
      side: { parent: 'main', parentThread: 'Thread', branch: 'Thread', collected: false } },
  ];
  fs.writeFileSync(agentsFile, JSON.stringify({ workspaces, agents: roster }));
  const config = {
    host: '127.0.0.1', port: 0, dbPath: path.join(dir, 'test.db'),
    archivePath: path.join(dir, 'archive.jsonl'), projectsDir: path.join(dir, 'projects'),
    projectDiscoveryFile: path.join(dir, 'discovery.json'), claudeAccountsDir: path.join(dir, 'accounts'),
    tokenFile, crewMcp: { url: 'unused-in-fixture', tokenFile },
    projects: [{ id: 'app', name: 'App', prefix: 'APP' }], workspaces,
    nudge: { enabled: false }, delivery: {}, contextWatch: { enabled: false },
    notify: { type: 'none' }, remoteBridge: { enabled: false },
  };
  const ctx = build({ config, agents: roster.map((row) => normalizeAgent(row, workspaces)), roster, agentsFile }, deps);
  const sent = [];
  ctx.dispatcher.deliverDirect = async (id, msg) => { sent.push({ id, msg }); };
  const server = http.createServer(ctx.app);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  const clients = [];
  t.after(async () => {
    for (const c of clients) await c.close().catch(() => {});
    server.closeAllConnections?.();
    await new Promise((resolve) => server.close(resolve));
    ctx.meetings.detach(); ctx.projectDocuments.detach(); ctx.hub.detach(); ctx.dispatcher.detach();
    ctx.lifetick.stop(); ctx.manager.destroyAll(); ctx.logbook.close(); await ctx.store.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const crew = async (agent) => {
    const client = new Client({ name: `fixture-${agent}`, version: '1.0.0' });
    await client.connect(new StreamableHTTPClientTransport(new URL(`${base}/mcp/crew`), {
      requestInit: { headers: { Authorization: `Bearer ${ctx.scopedTokens.create(agent)}`, 'X-Mousecrew-Agent': agent } },
    }));
    clients.push(client);
    return client;
  };
  const call = (method, route, body, credential = token) => fetch(base + route, {
    method,
    headers: { Authorization: `Bearer ${credential}`, 'Content-Type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  }).then(async (r) => ({ status: r.status, body: await r.json().catch(() => null) }));
  const made = await call('POST', '/api/threads', {
    name: 'Thread', owner: 'seat', status: 'discussing', kind: 'main', project: 'app',
  });
  assert.equal(made.status, 200, JSON.stringify(made.body));
  return { ctx, sent, crew, call };
}

test('side thread_ask through the real crew MCP entry notifies the main window', async t => {
  const { ctx, sent, crew } = await boot(t);
  const side = await crew('side');
  const asked = await side.callTool({ name: 'thread_ask', arguments: { name: 'Thread', text: 'Question' } });
  assert.equal(asked.isError, undefined, JSON.stringify(asked).slice(0, 200));
  const rows = ctx.store.db.prepare('SELECT asked_by FROM thread_asks').all();
  assert.deepEqual(rows.map((r) => r.asked_by), ['seat'], '落库照旧是签名身份');
  assert.equal(sent.length, 1);
  assert.equal(sent[0].id, 'main');
  assert.match(sent[0].msg, /【待拍板 #\d+】app · Thread：Side 问：Question（没挂单）/);
});

test('main thread_ask through the real crew MCP entry sends no dm', async t => {
  const { sent, crew } = await boot(t);
  const main = await crew('main');
  const asked = await main.callTool({ name: 'thread_ask', arguments: { name: 'Thread', text: 'Own' } });
  assert.equal(asked.isError, undefined, JSON.stringify(asked).slice(0, 200));
  assert.equal(sent.length, 0);
});

test('side thread_set needs_human through the real crew MCP entry notifies the main window', async t => {
  const { sent, crew } = await boot(t);
  const side = await crew('side');
  const set = await side.callTool({ name: 'thread_set', arguments: { name: 'Thread', field: 'needs_human', value: '等她拍板' } });
  assert.equal(set.isError, undefined, JSON.stringify(set).slice(0, 200));
  assert.equal(sent.length, 1);
  assert.equal(sent[0].id, 'main');
  assert.match(sent[0].msg, /【待拍板 #\d+】app · Thread：Side 问：等她拍板（没挂单）/);
});

test('side ask resolves its thread window and human dismiss resumes only its own hold through real HTTP', async t => {
  const { ctx, sent, crew, call } = await boot(t);
  ctx.store.order.create.run({ id: 'APP-1', project_id: 'app', title: 'Fixture', description: '',
    status: 'in_progress', assignee: 'seat', repo: null, created_by: 'seat', timeline: '[]' });
  const side = await crew('side');
  const asked = await side.callTool({ name: 'thread_ask', arguments: { name: 'Thread', text: 'Choose', order: 'APP-1' } });
  assert.equal(asked.isError, undefined, JSON.stringify(asked).slice(0, 200));
  const list = await call('GET', '/api/asks');
  assert.equal(list.status, 200);
  const ask = list.body.asks[0];
  assert.equal(ask.asker?.window, 'side', 'asker.window is the side window holding this thread');
  assert.equal(ask.asker.name, 'Seat Mouse');
  assert.equal(ask.can_dismiss, true);
  assert.deepEqual((await call('GET', '/api/threads/Thread')).body.asks[0], ask);
  assert.equal((await call('GET', '/api/orders/APP-1')).body.status, 'paused');
  const route = `/api/asks/${ask.id}/dismiss`;
  assert.equal((await call('POST', route, undefined, ctx.scopedTokens.create('side'))).status, 403, 'small-machine token is refused');
  assert.equal((await call('GET', '/api/asks')).body.asks[0].state, 'open');
  const replied = await call('POST', `/api/asks/${ask.id}/reply`, { to: 'side', cc: [], text: '先看看' });
  assert.equal(replied.status, 200);
  assert.ok(sent.some(row => row.id === 'side' && /有回复了/.test(row.msg)), 'reply control produces the DM that dismiss must not send');
  const before = sent.length;
  const closed = await call('POST', route);
  assert.equal(closed.status, 200, JSON.stringify(closed.body));
  assert.equal(closed.body.ask.closed.by, 'human');
  assert.equal(closed.body.ask.closed.decision, '收起了，没有回话');
  assert.equal(closed.body.order.resumed, true);
  assert.equal((await call('GET', '/api/orders/APP-1')).body.status, 'in_progress');
  assert.deepEqual((await call('GET', '/api/asks')).body.asks, []);
  assert.ok(!sent.slice(before).some(row => /有回复了/.test(row.msg)), 'dismiss sends no reply DM');
  const repeated = await call('POST', route);
  assert.equal(repeated.status, 409);
  assert.match(repeated.body.error, /已经收了/);

  await call('POST', '/api/threads', { name: 'Other', owner: 'seat', status: 'discussing', kind: 'main', project: 'app' });
  await side.callTool({ name: 'thread_ask', arguments: { name: 'Other', text: 'Phone decision' } });
  const phoneAsk = (await call('GET', '/api/asks')).body.asks[0];
  assert.equal(phoneAsk.asker.window, 'main', 'no side holding this thread selects the main window');
  const phone = ctx.phoneKeys.pair(ctx.phoneKeys.createCode().code, 'Fixture phone').token;
  assert.equal((await call('POST', `/api/v1/asks/${phoneAsk.id}/dismiss`, undefined, phone)).status, 200);

  await side.callTool({ name: 'thread_ask', arguments: { name: 'Thread', text: 'Different hold', order: 'APP-1' } });
  const held = (await call('GET', '/api/asks')).body.asks[0];
  ctx.store.db.prepare('UPDATE work_orders SET pause_reason = ? WHERE id = ?').run('Other reason', 'APP-1');
  const device = await call('POST', '/api/device-keys', { name: 'Fixture device', issueId: require('node:crypto').randomUUID() });
  assert.equal(device.status, 200, JSON.stringify(device.body));
  const kept = await call('POST', `/api/asks/${held.id}/dismiss`, undefined, device.body.key);
  assert.equal(kept.status, 200, JSON.stringify(kept.body));
  assert.equal(kept.body.order.resumed, false);
  assert.match(kept.body.order.reason, /Other reason/);
  assert.equal((await call('GET', '/api/orders/APP-1')).body.status, 'paused');
});

test('real token gate refuses dismiss with scoped credentials and 403', async t => {
  const scopedTokens = new ScopedTokenRegistry();
  const gate = createRequireToken({ loadToken: () => 'fixture-server', scopedTokens });
  const app = express();
  app.post('/api/asks/:id/dismiss', (req, res) => { if (gate(req, res)) res.json({ ok: true }); });
  const server = http.createServer(app);
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(async () => { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); });
  const send = token => fetch(`http://127.0.0.1:${server.address().port}/api/asks/1/dismiss`, { method: 'POST', headers: { Authorization: `Bearer ${token}` } });
  assert.equal((await send('fixture-server')).status, 200, 'server control passes the real token gate');
  assert.equal((await send(scopedTokens.create('side'))).status, 403, 'the token gate itself refuses scoped dismiss');
});

test('dismiss route itself refuses injected scoped identity with 403', async t => {
  let kind = 'server', closes = 0;
  const app = express();
  app.use(createAsksRouter({
    requireToken(req, res, next) { req.mousecrewAuth = { kind }; next(); },
    store: {}, askFlow: {
      closeAsk() { closes++; return { ask: { id: 1, state: 'closed' }, order: null, effects: [] }; },
      runEffects: async () => [],
    },
  }));
  const server = http.createServer(app);
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(async () => { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); });
  const send = () => fetch(`http://127.0.0.1:${server.address().port}/api/asks/1/dismiss`, { method: 'POST' });
  assert.equal((await send()).status, 200, 'server control reaches the dismiss handler');
  kind = 'scoped';
  assert.equal((await send()).status, 403, 'scoped identity is refused inside the route');
  assert.equal(closes, 1);
});

test('legacy needs_human PATCH with a non-scoped token (thread owner = main workspace) sends no dm', async t => {
  const { sent, call } = await boot(t);
  const patched = await call('PATCH', '/api/threads/Thread', { field: 'needs_human', value: '等她拍板' });
  assert.equal(patched.status, 200, JSON.stringify(patched.body));
  assert.equal(sent.length, 0);
});

// —— 待拍板推手机：走真 crew 入口 / 老 PATCH 两条都推 ——
function phonePushStub(impl = async () => ({ targets: 1 })) {
  const calls = [];
  return { calls, notify(...args) { calls.push(args); return impl(...args); } };
}

test('side thread_ask through the real crew entry pushes once with the ask id and the thread name', async t => {
  const push = phonePushStub();
  const { ctx, crew } = await boot(t, { phonePush: push });
  const side = await crew('side');
  const asked = await side.callTool({ name: 'thread_ask', arguments: { name: 'Thread', text: 'Question' } });
  assert.equal(asked.isError, undefined, JSON.stringify(asked).slice(0, 200));
  const id = ctx.store.db.prepare('SELECT id FROM thread_asks').get().id;
  assert.equal(push.calls.length, 1, '同一件只推一次');
  const [kind, pushed, title, body, attachments, notificationId] = push.calls[0];
  assert.equal(kind, 'ask');
  assert.equal(String(pushed), String(id));
  assert.equal(title, '待拍板 · Thread');
  assert.equal(body, 'Question');
  assert.deepEqual(attachments, []);
  assert.equal(notificationId, `ask-${id}`);
  assert.deepEqual(JSON.parse(asked.content[0].text).undelivered, []);
});

test('main thread_ask through the real crew entry keeps the private dm off but still pushes', async t => {
  const push = phonePushStub();
  const { sent, crew } = await boot(t, { phonePush: push });
  const main = await crew('main');
  const asked = await main.callTool({ name: 'thread_ask', arguments: { name: 'Thread', text: 'Own' } });
  assert.equal(asked.isError, undefined, JSON.stringify(asked).slice(0, 200));
  assert.equal(sent.length, 0);
  assert.deepEqual(push.calls.map((call) => [call[0], call[3]]), [['ask', 'Own']]);
});

test('legacy needs_human PATCH pushes once for the added line', async t => {
  const push = phonePushStub();
  const { call } = await boot(t, { phonePush: push });
  const patched = await call('PATCH', '/api/threads/Thread', { field: 'needs_human', value: '等她拍板' });
  assert.equal(patched.status, 200, JSON.stringify(patched.body));
  assert.deepEqual(push.calls.map((call) => [call[0], call[2], call[3]]), [['ask', '待拍板 · Thread', '等她拍板']]);
});

test('push throwing or having nowhere to go leaves the ask reply and undelivered as they were', async t => {
  const raised = async (deps) => {
    const { crew } = await boot(t, deps);
    const asked = await (await crew('side')).callTool({ name: 'thread_ask', arguments: { name: 'Thread', text: 'Q' } });
    assert.equal(asked.isError, undefined, JSON.stringify(asked).slice(0, 200));
    return JSON.parse(asked.content[0].text);
  };
  const baseline = await raised({});
  for (const impl of [() => { throw new Error('web-push down'); }, async () => ({ targets: 0 }), async () => { throw new Error('send failed'); }]) {
    const push = phonePushStub(impl);
    const body = await raised({ phonePush: push });
    assert.deepEqual(body.undelivered, baseline.undelivered);
    assert.equal(body.ask.text, 'Q');
    assert.equal(push.calls.length, 1);
  }
});
