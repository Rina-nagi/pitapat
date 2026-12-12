const test = require('node:test');
const cleanupDirs = [];
test.after(() => {
  for (const dir of cleanupDirs) fs.rmSync(dir, { recursive: true, force: true });
});
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const express = require('express');
const { execFile } = require('node:child_process');
const { promisify } = require('node:util');
const { Client } = require('@modelcontextprotocol/sdk/client/index.js');
const { StreamableHTTPClientTransport } = require('@modelcontextprotocol/sdk/client/streamableHttp.js');
const { createCrewMcpRouter } = require('../src/routes/crew-mcp');
const { createSideWindowsRouter } = require('../src/routes/side-windows');
const { createWorkspaceBrain } = require('../src/lib/workspace-brain');
// 工具结果只往模型送一份：模型看到的就是 content[0].text 里那份文字。
function payload(result) {
  return JSON.parse(result.content[0].text);
}

const { createDeliveryFlowStub, serveDeliveryFlow } = require('./delivery-flow-stub.cjs');

require('./clean-caller-env');
const { setTimeout: delay } = require('node:timers/promises');
const { createFakeProcess } = require('./fixtures/pi-fixture');
const { CREW_TOOL_NAMES } = require('../src/lib/McpConfig');
const { createCrewToolDefinitions } = require('../src/lib/crew-tool-definitions');
const crewSearchKeywords = require('../src/lib/crew-search-keywords.json');
const { ScopedTokenRegistry, createRequireToken } = require('../src/lib/require-token');
const { build } = require('../src/server');
const { normalizeAgent } = require('../src/config');
const { HINTS } = require('../src/lib/thread-rules');
const bus = require('../src/lib/event-bus');

const run = promisify(execFile);
const TOKEN = 'crew-mcp-test-token';

async function listen(t, app) {
  const server = http.createServer(app);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => {
    if (server.closeAllConnections) server.closeAllConnections();
    server.close(resolve);
  }));
  return `http://127.0.0.1:${server.address().port}`;
}

async function clientFor(t, base, agent, token = TOKEN) {
  const client = new Client({ name: 'crew-mcp-test', version: '1.0.0' });
  const transport = new StreamableHTTPClientTransport(new URL(`${base}/mcp/crew`), {
    requestInit: { headers: { Authorization: `Bearer ${token}`, 'X-Mousecrew-Agent': agent } },
  });
  await client.connect(transport);
  t.after(() => client.close());
  return client;
}

function requireToken(req, res, next) {
  if (req.get('Authorization') !== `Bearer ${TOKEN}`) return res.status(401).json({ error: 'unauthorized' });
  return next();
}

test('Pi adapter lexical search ranks Chinese crew queries with the configured keywords', () => {
  const { createJiti } = require('../desktop/node_modules/jiti');
  const jiti = createJiti(__filename);
  const adapterRoot = path.dirname(require.resolve('pi-mcp-adapter'));
  const { rankToolMatches } = jiti(path.join(adapterRoot, 'search-ranking.ts'));
  const server = 'mousecrew_crew';
  const { TOOLS } = createCrewToolDefinitions(CREW_TOOL_NAMES);
  const state = {
    config: { mcpServers: { [server]: { searchKeywords: crewSearchKeywords } } },
    toolMetadata: new Map([[server, TOOLS.map(tool => ({ ...tool, originalName: tool.name, name: `${server}_${tool.name}` }))]]),
    manager: { getConnection: () => undefined },
    failureTracker: new Map(),
  };
  for (const [query, expected] of [['工单', ['order_show', 'order_list']], ['线程', ['thread_show']], ['名册', ['roster_list']],
    ['MiniMax', ['workspace_voice_set']], ['ElevenLabs', ['workspace_voice_set']]]) {
    const top = rankToolMatches(state, query).slice(0, 3).map(result => result.tool.originalName);
    for (const tool of expected) assert.ok(top.includes(tool), `${query} top matches: ${top.join(', ')}`);
  }
});

async function cliParity(t) {
  const calls = [];
  const app = express();
  app.use(express.json());
  app.use('/api', (req, _res, next) => {
    calls.push({
      method: req.method, path: req.path, query: { ...req.query }, body: req.body,
      authorization: req.get('Authorization'), agent: req.get('X-Mousecrew-Agent') || null,
    });
    next();
  });
  app.post('/api/orders/:id/accept', (req, res) => res.json({
    ok: true, from: 'assigned', to: 'in_progress', actor: req.body.actor,
  }));
  app.get('/api/orders/:id', (req, res) => res.json({ id: req.params.id, status: 'in_progress' }));
  app.post('/api/orders/:id/transition', (req, res) => res.json({
    id: req.params.id, status: req.body.to_status,
  }));
  app.post('/api/orders/:id/delivery', (req, res) => res.json({
    ok: true, order: { id: req.params.id, commit_hash: req.body.commit_hash },
  }));
  app.post('/api/orders/restart-done', (req, res) => res.json({
    ok: true, closed: req.body.ids || [], skipped: [], unchecked: [], no_commit: [],
  }));
  app.post('/api/threads/:name/log', (req, res) => res.json({
    ok: true, data: { name: req.params.name, log: [{ who: req.body.who, what: req.body.what }] },
  }));
  app.post('/api/threads/:name/promote', (req, res) => res.json({
    ok: true, data: { name: req.params.name, status: 'building' },
  }));
  app.post('/api/threads/:name/demote', (req, res) => res.json({
    ok: true, data: { name: req.params.name, status: 'discussing' },
  }));
  app.post('/api/threads/:name/tick', (req, res) => res.json({
    ok: true, data: { name: req.params.name, status: 'doing' },
  }));
  app.post('/api/threads/:name/close', (req, res) => res.json({
    ok: true, data: { name: req.params.name, status: 'done' },
  }));
  app.get('/api/threads', (_req, res) => res.json({ threads: [
    { name: 'Delivery', status: 'idea', owner: 'window-a', plan: [], next: '' },
  ], nextCursor: null }));
  app.get('/api/threads/:name', (req, res) => res.json({
    name: req.params.name, status: 'idea', owner: 'window-a', space: 'private', next: '',
  }));
  app.post('/api/threads', (req, res) => res.json({
    ok: true, data: { ...req.body, status: 'doing' }, hint: null,
  }));
  app.patch('/api/threads/:name', (req, res) => res.json({
    ok: true, data: { name: req.params.name, [req.body.field]: req.body.value }, hint: null,
  }));
  app.post('/api/meeting-requests', (req, res) => res.status(201).json({
    request: { id: 'request-1', status: 'pending', ...req.body },
  }));
  app.use(createCrewMcpRouter({ requireToken }));
  const base = await listen(t, app);
  const client = await clientFor(t, base, 'window-a');
  const cli = path.resolve(__dirname, '../bin/mousecrew.js');
  const env = { ...process.env, MOUSECREW_URL: base, MOUSECREW_TOKEN: TOKEN };

  async function sameRequest(cliArgs, toolName, args, { bodyKeys = null } = {}) {
    calls.length = 0;
    const cliResult = await run(process.execPath, [cli, ...cliArgs], { env });
    const cliCall = calls.at(-1);
    const result = await client.callTool({ name: toolName, arguments: args });
    assert.equal(result.isError, undefined);
    const toolCall = calls.at(-1);
    const body = (value) => bodyKeys
      ? Object.fromEntries(bodyKeys.map(key => [key, value?.[key]]))
      : value;
    assert.deepEqual(
      { method: toolCall.method, path: toolCall.path, query: toolCall.query, body: body(toolCall.body) },
      { method: cliCall.method, path: cliCall.path, query: cliCall.query, body: body(cliCall.body) },
    );
    assert.equal(toolCall.authorization, `Bearer ${TOKEN}`);
    assert.equal(toolCall.agent, 'window-a');
    return { cliResult, result };
  }
  return { calls, sameRequest };
}

test('crew tools translate representative CLI verbs to the same HTTP requests: orders', async (t) => {
  const { sameRequest } = await cliParity(t);
  await sameRequest(['accept', 'WO-1', '-s', 'window-a'], 'order_accept', { id: 'WO-1' });
  await sameRequest(
    ['advance', 'WO-1', '-s', 'window-a', '--commit', 'abcdef1', '--branch', 'work', '--force', 'remote clone', 'delivery'],
    'order_advance', {
      id: 'WO-1', commit: 'abcdef1', branch: 'work', force_reason: 'remote clone', note: 'delivery',
    },
  );
  await sameRequest(
    ['advance', 'WO-1', '-s', 'window-a', '--commit', 'abcdef1', '--tier', '中', '--type', '修bug', '--type', '界面',
      '--handled-to', 'C-003；退回 B2', '--repo', 'mousecrew:1234567:abcdef1', '--repo', 'other:无:bbbbbbb:/tmp/tree',
      '--bug', '输入 → 边界 → 输出', '--samples', '/tmp/sample.png', 'note body'],
    'order_advance', {
      id: 'WO-1', commit: 'abcdef1', note: 'note body',
      tier: '中', types: ['修bug', '界面'], handled_to: 'C-003；退回 B2',
      repos: [
        { name: 'mousecrew', base: '1234567', head: 'abcdef1' },
        { name: 'other', base: '无', head: 'bbbbbbb', tree: '/tmp/tree' },
      ],
      bug: '输入 → 边界 → 输出', samples: '/tmp/sample.png',
    },
  );
  await sameRequest(
    ['delivery', 'WO-1', '-s', 'window-a', '--commit', 'abcdef2', '--branch', 'work-2', '--force', 'remote clone', 'new candidate'],
    'order_delivery', {
      id: 'WO-1', commit: 'abcdef2', branch: 'work-2', force_reason: 'remote clone', note: 'new candidate',
    },
  );
  await sameRequest(
    ['restart-done', 'WO-1', 'WO-2', '-s', 'window-a'],
    'order_restart_done', { ids: ['WO-1', 'WO-2'] },
  );
});

test('crew tools translate representative CLI verbs to the same HTTP requests: thread progress', async (t) => {
  const { calls, sameRequest } = await cliParity(t);
  await sameRequest(
    ['thread', 'log', 'Delivery', '--who', 'window-a', '--what', 'wired', '--no-plan-change'],
    'thread_log', { name: 'Delivery', what: 'wired', no_plan_change: true },
  );
  await sameRequest(
    ['thread', 'log', 'Delivery', '--who', 'window-a', '--what', 'checked', '--check', '2', '--evidence', 'real entry'],
    'thread_log', { name: 'Delivery', what: 'checked', check: 2, evidence: 'real entry' },
  );
  await sameRequest(
    ['thread', 'promote', 'Delivery', '--design-doc', 'docs/d.md', '--plan-items', 'one\ntwo', '--next', 'ship'],
    'thread_promote', { name: 'Delivery', design_doc: 'docs/d.md', plan_items: ['one', 'two'], next: 'ship' },
  );
  await sameRequest(
    ['thread', 'demote', 'Delivery', '--why', 'plan was wrong'],
    'thread_demote', { name: 'Delivery', why: 'plan was wrong' },
  );
  assert.equal(calls.at(-1).body.why, 'plan was wrong');
  await sameRequest(
    ['thread', 'tick', 'Delivery', '--note', 'done'],
    'thread_tick', { name: 'Delivery', note: 'done' },
  );
  await sameRequest(
    ['thread', 'done', 'Delivery', '--note', 'finished'],
    'thread_done', { name: 'Delivery', note: 'finished' },
  );
});

test('crew tools translate representative CLI verbs to the same HTTP requests: thread reads, fields and meetings', async (t) => {
  const { sameRequest } = await cliParity(t);
  await sameRequest(
    ['thread', 'list', '--space', 'private', '--status', 'idea,doing'],
    'thread_list', { space: 'private' },
  );
  await sameRequest(
    ['thread', 'show', 'Delivery', '--discussion'],
    'thread_show', { name: 'Delivery', discussion: true },
  );
  const created = await sameRequest(
    ['thread', 'new', 'New private', '--owner', 'window-a', '--space', 'private'],
    'thread_new', { name: 'New private', space: 'private' },
    { bodyKeys: ['name', 'owner', 'space', 'goal', 'next', 'prev'] },
  );
  assert.equal(created.cliResult.stdout.trim(), 'New private (doing / window-a)');
  assert.equal(created.result.structuredContent, undefined);
  assert.equal(payload(created.result).data.status, 'doing');
  await sameRequest(
    ['thread', 'new', 'Public work', '--owner', 'window-a', '--project', 'proj', '--map-item', '7'],
    'thread_new', { name: 'Public work', project: 'proj', map_item: 7 },
    { bodyKeys: ['name', 'owner', 'space', 'goal', 'next', 'prev', 'project', 'map_item'] },
  );
  await sameRequest(
    ['thread', 'set', 'Delivery', 'project', 'proj'],
    'thread_set', { name: 'Delivery', field: 'project', value: 'proj' },
  );
  await sameRequest(
    ['thread', 'set', 'Delivery', 'space', 'private'],
    'thread_set', { name: 'Delivery', field: 'space', value: 'private' },
  );
  await sameRequest(
    ['meeting', 'request', '--topic', 'Review', '--members', 'window-a,window-b', '--as', 'window-a'],
    'meeting_request', { topic: 'Review', members: ['window-a', 'window-b'] },
  );
});

test('order_show carries since, full and both cursors to the same detail door', async (t) => {
  const calls = [];
  const app = express();
  app.use(express.json());
  app.get('/api/orders/:id', (req, res) => {
    calls.push({ path: req.path, query: req.query });
    res.json({ id: req.params.id, timeline: [], logs: [] });
  });
  app.use(createCrewMcpRouter({ requireToken }));
  const base = await listen(t, app);
  const client = await clientFor(t, base, 'window-a');

  assert.equal((await client.callTool({ name: 'order_show', arguments: { id: 'WO-1' } })).isError, undefined);
  assert.deepEqual(calls.at(-1), { path: '/api/orders/WO-1', query: {} });

  assert.equal((await client.callTool({
    name: 'order_show', arguments: { id: 'WO-1', since: 7, full: true },
  })).isError, undefined);
  assert.deepEqual(calls.at(-1), { path: '/api/orders/WO-1', query: { since: '7', full: '1' } });

  assert.equal((await client.callTool({
    name: 'order_show', arguments: { id: 'WO-1', logs_cursor: 'a-b', timeline_cursor: 'c_d' },
  })).isError, undefined);
  assert.deepEqual(calls.at(-1), { path: '/api/orders/WO-1', query: { logs_cursor: 'a-b', timeline_cursor: 'c_d' } },
    'both cursors reach the detail door as they came');
});

test('delivery_flow_show passes the flow door through, project optional, for any window', async (t) => {
  const queries = [];
  const app = express();
  app.use(express.json());
  app.get('/api/delivery-flow', (req, res) => {
    queries.push({ ...req.query });
    res.json(req.query.project
      ? { default: null, projects: { proj: { review: 'user' } }, effective: { review: 'user', source: 'project' }, ready: { ok: true } }
      : { default: null, projects: {}, effective: null, ready: { error: 'delivery_flow_unset' } });
  });
  app.use(createCrewMcpRouter({ requireToken }));
  const base = await listen(t, app);
  const mainClient = await clientFor(t, base, 'main-a');
  const sideClient = await clientFor(t, base, 'side-1');

  const unset = await mainClient.callTool({ name: 'delivery_flow_show', arguments: {} });
  assert.equal(unset.isError, undefined);
  assert.equal(payload(unset).effective, null, '没定就是 effective null');

  const projectView = await sideClient.callTool({ name: 'delivery_flow_show', arguments: { project: 'proj' } });
  assert.equal(projectView.isError, undefined, '副窗也读得到');
  assert.equal(payload(projectView).effective.source, 'project');
  assert.deepEqual(queries, [{}, { project: 'proj' }]);
});

test('the five main-agent tools forward only their contracted fields', async (t) => {
  const calls = [];
  const app = express();
  app.use(express.json());
  app.use('/api/main-agent', (req, res) => {
    calls.push({ method: req.method, path: req.path, body: req.body });
    res.json({ ok: true });
  });
  app.use(createCrewMcpRouter({ requireToken }));
  const base = await listen(t, app);
  const client = await clientFor(t, base, 'window-a');
  const brain = { runner: 'pi', provider: 'kimi-coding', model: 'k3', permissions: 'ask' };
  await client.callTool({ name: 'brain_list', arguments: {} });
  await client.callTool({ name: 'workspace_brain_set', arguments: {
    workspace: '前端', brain, allow_metered: true,
  } });
  await client.callTool({ name: 'side_window_open', arguments: {
    workspace: '前端', thread: '主线', project: 'app', brain, allow_metered: true,
  } });
  await client.callTool({ name: 'main_window_open', arguments: {
    workspace: '前端', displayName: '前端主窗', brain, allow_metered: true,
  } });
  await client.callTool({ name: 'report_done', arguments: {
    id: 'report-one', resolution: '处理好了', need_user: true,
  } });
  assert.deepEqual(calls, [
    { method: 'GET', path: '/brains', body: {} },
    { method: 'PUT', path: `/workspaces/${encodeURIComponent('前端')}/brain`, body: { brain, allow_metered: true } },
    { method: 'POST', path: '/side-windows', body: { workspace: '前端', thread: '主线', project: 'app', brain, allow_metered: true } },
    { method: 'POST', path: '/main-windows', body: { workspace: '前端', displayName: '前端主窗', brain, allow_metered: true } },
    { method: 'POST', path: '/reports/report-one/done', body: { resolution: '处理好了', need_user: true } },
  ]);
});

test('brain_list MCP output preserves the HTTP safety boundary', async (t) => {
  const scopedTokens = new ScopedTokenRegistry();
  const scoped = scopedTokens.create('main-window');
  const guard = createRequireToken({
    loadToken: () => TOKEN, scopedTokens, logbook: { append() {} },
  });
  const gate = (req, res, next) => { if (guard(req, res, req.path)) next(); };
  const manager = {
    get: id => id === 'main-window' ? { id, workspace: 'main-ws' } : null,
    list: () => [{ id: 'main-window', workspace: 'main-ws' }],
  };
  const rosterStore = {
    roster: manager.list(), workspaces: [{ id: 'main-ws', displayName: 'Main', workDir: '/tmp/main' }],
    commitRoster() {},
  };
  const workspaceBrain = createWorkspaceBrain({
    rosterStore, claudeAccountsDir: '/tmp/claude-accounts', validateConfig: () => null,
    login: {
      piWindowStartup() { return null; },
      async listProviders() {
        return { providers: [{
          id: 'kimi-coding', name: 'Kimi', loggedIn: true, credential: 'key',
          baseUrl: 'https://relay-7Q3.invalid', authLabel: 'LABEL-7Q3', email: '7q3@invalid', orgName: 'ORG-7Q3',
        }] };
      },
      async listModels() {
        return [{ id: 'safe-model', name: 'Safe Model', baseUrl: 'model-base-7Q3', token: 'model-token-7Q3' }];
      },
    },
  });
  const mainAgent = {
    read: () => ({ workspace: 'main-ws', window: 'main-window', problem: null }),
    resolve: () => ({ workspace: 'main-ws', window: 'main-window', problem: null }),
  };
  const app = express();
  app.use(express.json());
  app.use(gate);
  app.use(createSideWindowsRouter({
    sides: { list: () => [], workspaceStates: () => [] }, queue: { queued: () => [] },
    mainAgent, openings: {}, manager, identity: {}, workspaceBrain,
  }));
  app.use(createCrewMcpRouter({ requireToken: gate, scopedTokens, manager }));
  const base = await listen(t, app);
  const client = await clientFor(t, base, 'main-window', scoped);
  const result = await client.callTool({ name: 'brain_list', arguments: {} });
  assert.equal(result.isError, undefined);
  const text = result.content[0].text;
  for (const secret of ['relay-7Q3', 'LABEL-7Q3', '7q3@invalid', 'ORG-7Q3', 'model-base-7Q3', 'model-token-7Q3']) {
    assert.equal(text.includes(secret), false, `MCP brain_list leaked ${secret}`);
  }
});

test('a scoped crew token reaches the MCP 405 handlers for GET and DELETE', async (t) => {
  const authLogs = [];
  const scopedTokens = new ScopedTokenRegistry();
  const scoped = scopedTokens.create('window-a');
  const guard = createRequireToken({
    loadToken: () => TOKEN, scopedTokens,
    logbook: { append(entry) { authLogs.push(entry); } },
  });
  const gate = (req, res, next) => {
    if (guard(req, res, req.path)) next();
  };
  const app = express();
  app.use(createCrewMcpRouter({ requireToken: gate }));
  const base = await listen(t, app);
  const headers = {
    Authorization: `Bearer ${scoped}`,
    'X-Mousecrew-Agent': 'window-a',
  };

  for (const method of ['GET', 'DELETE']) {
    const response = await fetch(`${base}/mcp/crew`, { method, headers });
    assert.equal(response.status, 405, method);
    assert.equal((await response.json()).error.message, 'Method not allowed.', method);
  }
  assert.deepEqual(authLogs, [], 'MCP method probes are not false auth warnings');
});

test('crew loopback replaces the caller credential and self-reported header', async (t) => {
  const calls = [];
  const delegated = 'delegated-loopback-token';
  const scopedTokens = {
    create(agent, options) {
      assert.equal(agent, 'window-a');
      assert.deepEqual(options, { scope: 'crew-delegation' });
      return delegated;
    },
    revoke(token) { assert.equal(token, delegated); },
  };
  const app = express();
  app.use(express.json());
  const boundGate = (req, res, next) => {
    if (req.originalUrl === '/mcp/crew' && req.get('Authorization') === `Bearer ${TOKEN}`) {
      req.mousecrewAgent = 'window-a';
      return next();
    }
    if (req.path.startsWith('/api/') && req.get('Authorization') === `Bearer ${delegated}`
        && req.get('X-Mousecrew-Agent') === 'window-a') return next();
    return res.status(401).json({ error: 'unauthorized' });
  };
  app.post('/api/orders/:id/accept', boundGate, (req, res) => {
    calls.push({ authorization: req.get('Authorization'), agent: req.get('X-Mousecrew-Agent') });
    res.json({ ok: true, actor: req.body.actor });
  });
  app.use(createCrewMcpRouter({ requireToken: boundGate, scopedTokens }));
  const base = await listen(t, app);
  const client = await clientFor(t, base, 'window-b');
  const result = await client.callTool({ name: 'order_accept', arguments: { id: 'order-one' } });
  assert.equal(result.isError, undefined);
  assert.deepEqual(calls, [{ authorization: `Bearer ${delegated}`, agent: 'window-a' }]);
});

test('a side window delegates the order API as its workspace mouse, through the real gate', async (t) => {
  const roster = new Map([
    ['w-main', { id: 'w-main', workspace: 'seat', workspaceIdentity: { id: 'mouse-a' } }],
    ['side-1', { id: 'side-1', workspace: 'seat', workspaceIdentity: { id: 'mouse-a' }, side: {} }],
  ]);
  const scopedTokens = new ScopedTokenRegistry({ parentOf: (id) => roster.get(id)?.workspaceIdentity?.id || null });
  const sideProc = scopedTokens.create('side-1');
  const guard = createRequireToken({ loadToken: () => TOKEN, scopedTokens });
  const gate = (req, res, next) => { if (guard(req, res, req.path)) next(); };
  const calls = [];
  const app = express();
  app.use(express.json());
  app.post('/api/orders/:id/accept', gate, (req, res) => {
    calls.push({ auth: req.mousecrewAuth, agent: req.get('X-Mousecrew-Agent'), actor: req.body.actor });
    res.json({ ok: true, actor: req.body.actor });
  });
  const manager = { get: (id) => roster.get(id) };
  app.use(createCrewMcpRouter({ requireToken: gate, scopedTokens, manager }));
  const base = await listen(t, app);
  const client = await clientFor(t, base, 'side-1', sideProc);
  const result = await client.callTool({ name: 'order_accept', arguments: { id: 'order-one' } });
  assert.equal(result.isError, undefined, JSON.stringify(result.content));
  assert.equal(calls.length, 1);
  assert.equal(calls[0].agent, 'mouse-a', 'the delegation signed as the live workspace mouse');
  assert.equal(calls[0].actor, 'mouse-a', 'the order body names the workspace mouse');
  assert.equal(calls[0].auth?.kind, 'scoped', 'the loopback went through the real scoped gate');
});

test('delegation can only take the live workspace owner, never a caller-supplied third name', async () => {
  const roster = new Map([
    ['w-main', { id: 'w-main', workspaceIdentity: { id: 'mouse-a' } }],
    ['other', { id: 'other' }],
  ]);
  const scopedTokens = new ScopedTokenRegistry({ parentOf: (id) => roster.get(id)?.workspaceIdentity?.id || null });
  const proc = scopedTokens.create('w-main');
  const delegated = scopedTokens.delegateToParent(proc);
  assert.equal(scopedTokens.authenticate(delegated).agent, 'mouse-a');
  const plain = new ScopedTokenRegistry();
  assert.equal(plain.delegateToParent(plain.create('w-main')), null);
});

test('C-003: tool arguments cannot smuggle a different signature', async (t) => {
  const roster = new Map([
    ['w-main', { id: 'w-main', workspaceIdentity: { id: 'mouse-a' } }],
    ['side-1', { id: 'side-1', workspaceIdentity: { id: 'mouse-a' }, side: {} }],
    ['stranger', { id: 'stranger' }],
  ]);
  const scopedTokens = new ScopedTokenRegistry({ parentOf: (id) => roster.get(id)?.workspaceIdentity?.id || null });
  const sideProc = scopedTokens.create('side-1');
  const guard = createRequireToken({ loadToken: () => TOKEN, scopedTokens });
  const gate = (req, res, next) => { if (guard(req, res, req.path)) next(); };
  const calls = [];
  const app = express();
  app.use(express.json());
  app.post('/api/orders/:id/accept', gate, (req, res) => {
    calls.push(req.body.actor);
    res.json({ ok: true, actor: req.body.actor });
  });
  app.post('/api/orders', gate, (req, res) => {
    calls.push({ actor: req.body.actor, assignee: req.body.assignee });
    res.json({ id: 'order-x', data: { id: 'order-x' } });
  });
  app.post('/api/orders/order-x/dispatch', gate, (req, res) => {
    calls.push({ dispatchActor: req.body.actor });
    res.json({ ok: true });
  });
  const manager = { get: (id) => roster.get(id) };
  serveDeliveryFlow(app);
  app.use(createCrewMcpRouter({ requireToken: gate, scopedTokens, manager }));
  const base = await listen(t, app);
  const client = await clientFor(t, base, 'side-1', sideProc);
  // assignee is a schema-legal field — it moves the assignment, never the signature
  const result = await client.callTool({ name: 'order_create', arguments: { title: 'x', assignee: 'stranger', desc: 'contract body' } });
  assert.equal(result.isError, undefined);
  assert.deepEqual(calls[0], { actor: 'mouse-a', assignee: 'stranger' },
    'the caller chose the assignee, but the actor is still the workspace mouse');
  assert.equal(calls.at(-1).dispatchActor, 'mouse-a');
});

test('order_create answers with the next step: started here, dispatched, or failed to dispatch', async (t) => {
  let dispatchOk = true;
  const app = express();
  app.use(express.json());
  app.post('/api/orders', (_req, res) => res.json({ id: 'WO-9' }));
  app.post('/api/orders/:id/transition', (_req, res) => res.json({ id: 'WO-9', status: 'in_progress' }));
  app.post('/api/orders/:id/dispatch', (_req, res) => (dispatchOk
    ? res.json({ id: 'WO-9', status: 'assigned' })
    : res.status(409).json({ error: 'no_window' })));
  serveDeliveryFlow(app);
  app.use(createCrewMcpRouter({ requireToken: (_req, _res, next) => next() }));
  const base = await listen(t, app);
  const client = await clientFor(t, base, 'window-a');

  const started = await client.callTool({ name: 'order_create', arguments: { title: 'mine' } });
  assert.equal(payload(started).hint, HINTS.order_started);
  assert.equal(payload(started).status, 'in_progress');

  const sent = await client.callTool({ name: 'order_create', arguments: { title: 'theirs', assignee: 'other', desc: 'contract' } });
  assert.equal(payload(sent).hint, HINTS.order_dispatched);
  assert.equal(payload(sent).status, 'assigned');

  dispatchOk = false;
  const failed = await client.callTool({ name: 'order_create', arguments: { title: 'stuck', assignee: 'other', desc: 'contract' } });
  assert.equal(failed.isError, true);
  assert.equal(payload(failed).hint, undefined);
  assert.equal(payload(failed).id, 'WO-9');
});

test('a side window signs order tools as its workspace mouse', async (t) => {
  const calls = [];
  const app = express();
  app.use(express.json());
  app.post('/api/orders/:id/accept', (req, res) => {
    calls.push(req.body);
    res.json({ ok: true, actor: req.body.actor });
  });
  const manager = {
    get: (id) => (id === 'side-1'
      ? { id: 'side-1', workspace: 'seat', workspaceIdentity: { id: 'mouse-a' }, side: {} }
      : { id }),
  };
  app.use(createCrewMcpRouter({ requireToken, manager }));
  const base = await listen(t, app);
  const client = await clientFor(t, base, 'side-1');
  const result = await client.callTool({ name: 'order_accept', arguments: { id: 'order-one' } });
  assert.equal(result.isError, undefined);
  assert.deepEqual(calls, [{ actor: 'mouse-a' }], 'the order signs the workspace mouse, not the side');
});

test('order_create defaults to the main window, or the most recently speaking side when no main exists', async t => {
  const rows = {
    main: { id: 'main', workspace: 'seat', workspaceIdentity: { id: 'mouse-a' } },
    old: { id: 'old', workspace: 'seat', workspaceIdentity: { id: 'mouse-a' }, side: {} },
    recent: { id: 'recent', workspace: 'seat', workspaceIdentity: { id: 'mouse-a' }, side: {} },
  };
  let active = [rows.main, rows.old, rows.recent];
  const manager = {
    get: id => active.find(row => row.id === id) || null,
    list: () => active,
    runtime: id => ({ listSessions: () => ({ sessions: [{ lastActiveAt: id === 'recent'
      ? '2026-10-27T00:00:00Z' : '2026-10-26T00:00:00Z' }] }) }),
  };
  const calls = [];
  const app = express();
  app.use(express.json());
  app.post('/api/orders', (req, res) => {
    calls.push({ route: 'create', body: req.body });
    res.json({ id: `order-${calls.length}` });
  });
  app.post('/api/orders/:id/transition', (req, res) => {
    calls.push({ route: 'transition', body: req.body });
    res.json({ ok: true });
  });
  serveDeliveryFlow(app);
  app.use(createCrewMcpRouter({ requireToken, manager }));
  const base = await listen(t, app);

  await (await clientFor(t, base, 'old')).callTool({ name: 'order_create', arguments: { title: 'with main' } });
  assert.equal(calls[0].body.assignee, 'main');
  assert.equal(calls[0].body.actor, 'mouse-a');
  assert.equal(calls[1].body.actor, 'mouse-a');

  active = [rows.old, rows.recent];
  await (await clientFor(t, base, 'old')).callTool({ name: 'order_create', arguments: { title: 'without main' } });
  assert.equal(calls[2].body.assignee, 'recent');
  assert.equal(calls[2].body.actor, 'mouse-a');
});

test('order_create from a no-main workspace stores the recent side and starts under the mouse identity', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mousecrew-crew-no-main-'));
  cleanupDirs.push(dir);
  const tokenFile = path.join(dir, 'auth.json');
  const agentsFile = path.join(dir, 'agents.json');
  fs.writeFileSync(tokenFile, JSON.stringify({ token: TOKEN }), { mode: 0o600 });
  const workspaces = [{ id: 'seat', displayName: 'Mouse', workDir: path.join(dir, 'seat') }];
  const roster = ['old', 'recent'].map(id => ({ id, workspace: 'seat', displayName: id,
    transport: 'terminal', terminal: { adapter: 'none' }, repos: ['server'],
    side: { parentThread: 'Topic', branch: `Branch-${id}`, collected: false } }));
  fs.writeFileSync(agentsFile, JSON.stringify({ workspaces, agents: roster }));
  const config = {
    host: '127.0.0.1', port: 0, dbPath: path.join(dir, 'test.db'),
    archivePath: path.join(dir, 'archive.jsonl'), projectsDir: path.join(dir, 'projects'),
    projectDiscoveryFile: path.join(dir, 'project-discovery.json'), tokenFile,
    crewMcp: { url: 'unused-in-server-test', tokenFile }, projects: [], workspaces,
    nudge: { enabled: false }, delivery: {}, contextWatch: { enabled: false },
    notify: { type: 'none' }, remoteBridge: { enabled: false },
  };
  const ctx = build({ config, agents: roster.map(row => normalizeAgent(row, workspaces)), roster, agentsFile }, { deliveryFlow: createDeliveryFlowStub() });
  t.after(() => {
    ctx.meetings.detach();
    ctx.projectDocuments.detach();
    ctx.hub.detach();
    ctx.dispatcher.detach();
    ctx.manager.destroyAll();
    return ctx.store.close();
  });
  const base = await listen(t, ctx.app);
  const client = await clientFor(t, base, 'recent', ctx.scopedTokens.create('recent'));
  const result = await client.callTool({
    name: 'order_create', arguments: { title: 'no main self creation', repo: 'server' },
  });
  assert.equal(result.isError, undefined);
  const orders = ctx.store.order.all.all();
  assert.equal(orders.length, 1);
  assert.equal(orders[0].assignee, 'recent');
  assert.equal(orders[0].created_by, 'seat');
  assert.equal(orders[0].status, 'in_progress');

  // The 600-char ceiling is the后台's, and the tool just relays what it got back.
  const tooLong = await client.callTool({
    name: 'order_comment', arguments: { id: orders[0].id, text: '甲'.repeat(601) },
  });
  assert.equal(tooLong.isError, true);
  assert.match(tooLong.content[0].text, /601 字/);
  assert.match(tooLong.content[0].text, /~\/order-archive\//);
  const exact = await client.callTool({
    name: 'order_comment', arguments: { id: orders[0].id, text: '甲'.repeat(600) },
  });
  assert.equal(exact.isError, undefined, exact.content[0].text);
});

test('crew stops a multi-step tool when its parent process token is revoked', async (t) => {
  const scopedTokens = new ScopedTokenRegistry();
  const parent = scopedTokens.create('window-a');
  const guard = createRequireToken({ loadToken: () => TOKEN, scopedTokens });
  const gate = (req, res, next) => {
    if (guard(req, res, req.path)) next();
  };
  let created = 0;
  let laterCalls = 0;
  const app = express();
  app.use(express.json());
  app.post('/api/orders', gate, (_req, res) => {
    created++;
    scopedTokens.revoke(parent);
    res.json({ id: 'WO-1' });
  });
  app.post('/api/orders/:id/transition', gate, (_req, res) => {
    laterCalls++;
    res.json({ status: 'in_progress' });
  });
  app.get('/api/orders', gate, (_req, res) => res.json([]));
  serveDeliveryFlow(app);
  app.use(createCrewMcpRouter({ requireToken: gate, scopedTokens }));
  const base = await listen(t, app);
  const client = await clientFor(t, base, 'window-a', parent);

  const result = await client.callTool({
    name: 'order_create', arguments: { title: 'lifecycle proof' },
  });
  assert.equal(result.isError, true);
  assert.equal(JSON.parse(result.content[0].text).error, 'crew authorization expired');
  assert.equal(created, 1);
  assert.equal(laterCalls, 0);
  assert.equal(scopedTokens.tokens.size, 0);

  const direct = await fetch(`${base}/api/orders`, {
    headers: { Authorization: `Bearer ${parent}` },
  });
  assert.equal(direct.status, 401);
});

test('crew forwards thread filters and stops order creation before lifecycle calls on link refusal', async (t) => {
  const calls = [];
  const app = express();
  app.use(express.json());
  app.get('/api/threads', (req, res) => {
    calls.push({ method: req.method, path: req.path, query: req.query });
    res.json({ threads: [], nextCursor: null });
  });
  app.post('/api/orders', (req, res) => {
    calls.push({ method: req.method, path: req.path, body: req.body });
    res.status(400).json({ error: 'step already has active order APP-001' });
  });
  app.post('/api/orders/:id/transition', (req, res) => {
    calls.push({ method: req.method, path: req.path, body: req.body });
    res.json({ ok: true });
  });
  app.post('/api/orders/:id/dispatch', (req, res) => {
    calls.push({ method: req.method, path: req.path, body: req.body });
    res.json({ ok: true });
  });
  serveDeliveryFlow(app);
  app.use(createCrewMcpRouter({ requireToken }));
  const base = await listen(t, app);
  const client = await clientFor(t, base, 'window-a');

  const listed = await client.callTool({
    name: 'thread_list', arguments: { project: 'app', kind: 'branch', parent: 'main-a' },
  });
  assert.equal(listed.isError, undefined);
  assert.deepEqual(calls[0], {
    method: 'GET', path: '/api/threads',
    query: { limit: '50', project: 'app', kind: 'branch', parent: 'main-a', status: 'discussing,building' },
  });

  const rejected = await client.callTool({
    name: 'order_create',
    arguments: { title: 'linked', project: 'app', thread: 'main-a', step: 2, desc: 'linked contract' },
  });
  assert.equal(rejected.isError, true);
  assert.deepEqual(calls[1].body, {
    title: 'linked', description: 'linked contract', assignee: 'window-a', repo: null,
    project_id: 'app', actor: 'window-a', thread: 'main-a', step: 2,
  });
  assert.equal(calls.length, 2, 'a failed create is not transitioned or dispatched');
});

test('order_create refuses a dispatched order without a description before anything is created', async (t) => {
  const calls = [];
  const app = express();
  app.use(express.json());
  app.post('/api/orders', (req, res) => {
    calls.push({ path: req.path, body: req.body });
    res.json({ id: 'order-d', data: { id: 'order-d' } });
  });
  app.post('/api/orders/:id/transition', (req, res) => {
    calls.push({ path: req.path, body: req.body });
    res.json({ ok: true });
  });
  app.post('/api/orders/:id/dispatch', (req, res) => {
    calls.push({ path: req.path, body: req.body });
    res.json({ ok: true });
  });
  serveDeliveryFlow(app);
  app.use(createCrewMcpRouter({ requireToken }));
  const base = await listen(t, app);
  const client = await clientFor(t, base, 'window-a');
  const refused = async (args) => {
    const result = await client.callTool({ name: 'order_create', arguments: args });
    assert.equal(result.isError, true, JSON.stringify(args));
    assert.match(result.content[0].text, /desc/);
    assert.match(result.content[0].text, /skill mousecrew-workflow 的 合同\.md/);
  };

  await refused({ title: 'to another window', assignee: 'window-b' });
  await refused({ title: 'blank description', assignee: 'window-b', desc: ' \n\t ' });
  await refused({ title: 'self but threaded', thread: 'main-a', step: 1 });
  assert.equal(calls.length, 0, 'nothing is created when a dispatched order has no description');

  const sent = await client.callTool({
    name: 'order_create', arguments: { title: 'with contract', assignee: 'window-b', desc: 'contract body' },
  });
  assert.equal(sent.isError, undefined, sent.content?.[0]?.text);
  assert.equal(calls[0].path, '/api/orders');
  assert.equal(calls[0].body.description, 'contract body');
  assert.equal(calls[0].body.assignee, 'window-b');
  assert.equal(calls.at(-1).path, '/api/orders/order-d/dispatch');

  const self = await client.callTool({ name: 'order_create', arguments: { title: 'self start' } });
  assert.equal(self.isError, undefined, self.content?.[0]?.text);
  assert.equal(calls.at(-2).body.description, null);
  assert.equal(calls.at(-1).path, '/api/orders/order-d/transition');
});

test('crew decision tools require their inputs and preserve complete upstream responses', async (t) => {
  const calls = [];
  const app = express();
  app.use(express.json());
  app.post('/api/threads/:name/asks', (req, res) => {
    calls.push({ method: req.method, path: req.path, body: req.body });
    res.status(201).json({ ask: { id: 'ask-1', thread: req.params.name, text: req.body.text, state: 'open' } });
  });
  app.post('/api/asks/:id/close', (req, res) => {
    calls.push({ method: req.method, path: req.path, body: req.body });
    res.json({
      ask: { id: req.params.id, state: 'closed', closed: { decision: req.body.decision } },
      order: { id: 'APP-1', resumed: true },
    });
  });
  app.use(createCrewMcpRouter({ requireToken }));
  const base = await listen(t, app);
  const client = await clientFor(t, base, 'window-a');

  const missingThread = await client.callTool({ name: 'thread_ask', arguments: { text: 'choose' } });
  assert.equal(missingThread.isError, true);
  assert.match(JSON.parse(missingThread.content[0].text).error, /Invalid arguments for thread_ask/);

  const asked = await client.callTool({
    name: 'thread_ask', arguments: { name: 'Main / One', text: 'choose', order: 'APP-1' },
  });
  assert.equal(asked.isError, undefined);
  assert.deepEqual(payload(asked), {
    ask: { id: 'ask-1', thread: 'Main / One', text: 'choose', state: 'open' },
  });
  assert.deepEqual(calls[0], {
    method: 'POST', path: '/api/threads/Main%20%2F%20One/asks',
    body: { text: 'choose', order: 'APP-1' },
  });

  const closed = await client.callTool({
    name: 'thread_close', arguments: { id: 'ask/1', decision: 'ship it' },
  });
  assert.equal(closed.isError, undefined);
  assert.deepEqual(payload(closed).order, { id: 'APP-1', resumed: true });
  assert.deepEqual(calls[1], {
    method: 'POST', path: '/api/asks/ask%2F1/close', body: { decision: 'ship it' },
  });
});

test('crew tool schemas expose every contracted verb and no caller identity field', async (t) => {
  const app = express();
  app.use(express.json());
  app.use(createCrewMcpRouter({ requireToken }));
  const base = await listen(t, app);
  const client = await clientFor(t, base, 'window-a');
  const listed = await client.listTools();
  assert.deepEqual(listed.tools.map(({ name }) => name), [...CREW_TOOL_NAMES]);
  const forbidden = new Set(['actor', 'as', 'who', 'sender', 'requester']);
  for (const tool of listed.tools) {
    assert.deepEqual(
      Object.keys(tool.inputSchema.properties || {}).filter((name) => forbidden.has(name)),
      [],
      tool.name,
    );
  }
  const byName = new Map(listed.tools.map(tool => [tool.name, tool]));
  assert.equal(byName.has('thread_check'), false);
  assert.deepEqual(Object.keys(byName.get('thread_close').inputSchema.properties).sort(), ['decision', 'id']);
  assert.deepEqual(Object.keys(byName.get('thread_log').inputSchema.properties).sort(),
    ['check', 'evidence', 'name', 'no_plan_change', 'plan', 'what']);
  assert.deepEqual(Object.keys(byName.get('thread_promote').inputSchema.properties).sort(),
    ['design_doc', 'map_item', 'name', 'next', 'plan_items', 'project']);
  assert.deepEqual(Object.keys(byName.get('thread_demote').inputSchema.properties).sort(), ['name', 'why']);
  assert.deepEqual(Object.keys(byName.get('thread_tick').inputSchema.properties).sort(), ['name', 'note']);
  assert.deepEqual(Object.keys(byName.get('thread_done').inputSchema.properties).sort(), ['name', 'note']);
  assert.deepEqual(Object.keys(byName.get('order_delivery').inputSchema.properties).sort(),
    ['branch', 'commit', 'force_reason', 'id', 'note']);
  assert.deepEqual(byName.get('order_delivery').inputSchema.required, ['id', 'commit', 'note']);
  assert.deepEqual(Object.keys(byName.get('project_add_repo').inputSchema.properties).sort(), ['project', 'repo']);
  assert.deepEqual(byName.get('project_add_repo').inputSchema.required, ['project', 'repo']);
  assert.equal(byName.get('project_add_repo').inputSchema.properties.project.minLength, 1);
  assert.equal(byName.get('project_add_repo').inputSchema.properties.repo.minLength, 1);
  assert.match(byName.get('project_add_repo').description, /absolute repository path/);
  assert.match(byName.get('project_add_repo').description, /cannot detach/);
  assert.deepEqual(Object.keys(byName.get('order_restart_done').inputSchema.properties), ['ids']);
  assert.equal(byName.get('order_restart_done').inputSchema.properties.ids.minItems, 1);
  assert.match(byName.get('order_restart_done').description, /pending_restart/);
  assert.match(byName.get('order_restart_done').description, /不执行或验证重启/);
  assert.match(byName.get('thread_ask').description, /direction, spending, or an irreversible choice/);
  assert.match(byName.get('thread_ask').description, /order_comment/);
  assert.equal(Object.hasOwn(byName.get('order_advance').inputSchema.properties, 'force_reason'), true);
  assert.deepEqual(Object.keys(byName.get('thread_watch').inputSchema.properties).sort(), ['fire_at', 'name', 'waiting_for']);
  assert.deepEqual(Object.keys(byName.get('thread_unwatch').inputSchema.properties), ['name']);
  assert.match(byName.get('thread_watch').description, /fires once/);
  assert.match(byName.get('thread_watch').description, /App is closed/);

  const missing = await fetch(`${base}/mcp/crew`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${TOKEN}`, 'Content-Type': 'application/json',
      Accept: 'application/json, text/event-stream',
    },
    body: JSON.stringify({
      jsonrpc: '2.0', id: 1, method: 'initialize',
      params: { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'test', version: '1' } },
    }),
  });
  assert.equal(missing.status, 400);
  assert.match((await missing.json()).error.message, /X-Mousecrew-Agent header is required/);
});

test('thread_show adds a hint only for the calling mouse own private thread', async (t) => {
  const manager = {
    get(id) {
      return {
        'main-a': { id: 'main-a', workspace: 'desk-a', workspaceIdentity: { id: 'mouse-a' } },
        'side-a': { id: 'side-a', workspace: 'desk-a', workspaceIdentity: { id: 'mouse-a' } },
        'main-b': { id: 'main-b', workspace: 'desk-b', workspaceIdentity: { id: 'mouse-b' } },
      }[id] || null;
    },
    list() { return ['main-a', 'side-a', 'main-b'].map(id => this.get(id)); },
  };
  const app = express();
  app.use(express.json());
  app.get('/api/threads', (_req, res) => res.json({ threads: [{ name: 'own', space: 'private', owner: 'mouse-a' }], nextCursor: null }));
  app.get('/api/threads/:name', (req, res) => res.json({
    name: req.params.name, space: req.params.name === 'public' ? 'public' : 'private',
    owner: 'mouse-a', status: req.params.name.startsWith('done') ? 'done' : 'idea',
    next: req.params.name.endsWith('empty') ? '' : 'next',
  }));
  app.use(createCrewMcpRouter({ requireToken, manager }));
  const base = await listen(t, app);
  for (const window of ['main-a', 'side-a']) {
    const client = await clientFor(t, base, window);
    assert.equal(payload(await client.callTool({ name: 'thread_show', arguments: { name: 'own' } })).hint,
    '要开始做下一步了吗？开始了说一声（thread_start）；做完回来打勾（thread_tick）。');
  }
  const a = await clientFor(t, base, 'main-a');
  assert.equal(payload((await a.callTool({ name: 'thread_show', arguments: { name: 'empty' } }))).hint,
    '还有下一步吗？有就写（thread_set next）；没有就标完成（thread_done）。');
  assert.equal(payload((await a.callTool({ name: 'thread_show', arguments: { name: 'done-empty' } }))).hint, null);
  assert.equal(payload((await a.callTool({ name: 'thread_show', arguments: { name: 'done' } }))).hint, null);
  assert.equal(payload((await a.callTool({ name: 'thread_show', arguments: { name: 'public' } }))).hint, null);
  const b = await clientFor(t, base, 'main-b');
  assert.equal(payload((await b.callTool({ name: 'thread_show', arguments: { name: 'own' } }))).hint, null);
  const listed = await a.callTool({ name: 'thread_list', arguments: { space: 'private' } });
  assert.equal(Object.hasOwn(JSON.parse(listed.content[0].text).threads[0], 'hint'), false);
});

test('crew order_accept preserves the existing assignee refusal', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mousecrew-crew-route-'));
  cleanupDirs.push(dir);
  const tokenFile = path.join(dir, 'auth.json');
  const agentsFile = path.join(dir, 'agents.json');
  fs.writeFileSync(tokenFile, JSON.stringify({ token: TOKEN }), { mode: 0o600 });
  const roster = [
    { id: 'window-a', transport: 'terminal', terminal: { adapter: 'none' }, repos: ['server'] },
    { id: 'window-b', transport: 'terminal', terminal: { adapter: 'none' }, repos: ['server'] },
  ];
  fs.writeFileSync(agentsFile, JSON.stringify({ agents: roster }));
  const agents = roster.map(normalizeAgent);
  const crewMcp = { url: 'unused-in-server-test', tokenFile };
  const config = {
    host: '127.0.0.1', port: 0, dbPath: path.join(dir, 'test.db'),
    archivePath: path.join(dir, 'archive.jsonl'), projectsDir: path.join(dir, 'projects'),
    projectDiscoveryFile: path.join(dir, 'project-discovery.json'),
    tokenFile, crewMcp, projects: [], nudge: { enabled: false }, delivery: {},
    contextWatch: { enabled: false }, notify: { type: 'none' }, remoteBridge: { enabled: false },
  };
  const ctx = build({ config, agents, roster, agentsFile }, { deliveryFlow: createDeliveryFlowStub() });
  t.after(() => {
    ctx.meetings.detach();
    ctx.projectDocuments.detach();
    ctx.hub.detach();
    ctx.dispatcher.detach();
    ctx.manager.destroyAll();
    return ctx.store.close();
  });
  const base = await listen(t, ctx.app);
  const headers = { 'Content-Type': 'application/json', Authorization: `Bearer ${TOKEN}` };
  const created = await fetch(`${base}/api/orders`, {
    method: 'POST', headers,
    body: JSON.stringify({ title: 'owned by B', assignee: 'window-b', repo: 'server', actor: 'human' }),
  }).then((response) => response.json());
  await fetch(`${base}/api/orders/${created.id}/dispatch`, {
    method: 'POST', headers, body: JSON.stringify({ actor: 'human' }),
  });

  const client = await clientFor(t, base, 'window-a');
  const result = await client.callTool({ name: 'order_accept', arguments: { id: created.id } });
  assert.equal(result.isError, true);
  assert.equal(
    JSON.parse(result.content[0].text).error,
    `only the assignee (window-b) may accept ${created.id}; actor is required`,
  );
  const current = await fetch(`${base}/api/orders/${created.id}`, { headers }).then((response) => response.json());
  assert.equal(current.status, 'assigned');
});

test('a scoped token drives crew loopback and CLI only as its bound window', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mousecrew-crew-scoped-'));
  cleanupDirs.push(dir);
  const tokenFile = path.join(dir, 'auth.json');
  const agentsFile = path.join(dir, 'agents.json');
  fs.writeFileSync(tokenFile, JSON.stringify({ token: TOKEN }), { mode: 0o600 });
  const workspaces = [
    { id: 'seat', displayName: 'Caller', workDir: path.join(dir, 'seat') },
    { id: 'other-seat', displayName: 'Other', workDir: path.join(dir, 'other-seat'),
      homeIdentity: { id: 'other-mouse', aliases: ['seat'] } },
  ];
  const roster = [
    { id: 'window-a', workspace: 'seat', transport: 'terminal', terminal: { adapter: 'none' }, repos: ['server'] },
    { id: 'window-b', workspace: 'other-seat', transport: 'terminal', terminal: { adapter: 'none' }, repos: ['server'] },
  ];
  fs.writeFileSync(agentsFile, JSON.stringify({ workspaces, agents: roster }));
  const agents = roster.map(row => normalizeAgent(row, workspaces));
  const config = {
    host: '127.0.0.1', port: 0, dbPath: path.join(dir, 'test.db'),
    archivePath: path.join(dir, 'archive.jsonl'), projectsDir: path.join(dir, 'projects'),
    projectDiscoveryFile: path.join(dir, 'project-discovery.json'),
    tokenFile, crewMcp: { url: 'unused-in-server-test', tokenFile }, projects: [], workspaces,
    nudge: { enabled: false }, delivery: {}, contextWatch: { enabled: false },
    notify: { type: 'none' }, remoteBridge: { enabled: false },
  };
  const ctx = build({ config, agents, roster, agentsFile }, { deliveryFlow: createDeliveryFlowStub() });
  t.after(() => {
    ctx.meetings.detach();
    ctx.projectDocuments.detach();
    ctx.hub.detach();
    ctx.dispatcher.detach();
    ctx.manager.destroyAll();
    return ctx.store.close();
  });
  const base = await listen(t, ctx.app);
  const serverHeaders = { 'Content-Type': 'application/json', Authorization: `Bearer ${TOKEN}` };
  const createAssigned = async (assignee) => {
    const created = await fetch(`${base}/api/orders`, {
      method: 'POST', headers: serverHeaders,
      body: JSON.stringify({ title: `owned by ${assignee}`, assignee, repo: 'server', actor: 'human' }),
    }).then(response => response.json());
    await fetch(`${base}/api/orders/${created.id}/dispatch`, {
      method: 'POST', headers: serverHeaders, body: JSON.stringify({ actor: 'human' }),
    });
    return created;
  };

  const scoped = ctx.scopedTokens.create('window-a');
  const client = await clientFor(t, base, 'window-a', scoped);
  for (let index = 0; index < 56; index += 1) {
    ctx.store.thread.create.run(`paged-${index}`, 'seat', index < 54 ? 'discussing' : 'done', 'public', 'main', '', '', null, '', '', null, '');
  }
  ctx.store.thread.create.run('own-private-page', 'seat', 'idea', 'private', '', '', '', null, '', '', null, '');
  ctx.store.thread.create.run('other-private-page', 'other-seat', 'idea', 'private', '', '', '', null, '', '', null, '');
  const firstPage = payload(await client.callTool({ name: 'thread_list', arguments: { limit: 2 } }));
  assert.equal(firstPage.threads.length, 2);
  assert.ok(firstPage.nextCursor);
  const secondPage = payload(await client.callTool({ name: 'thread_list', arguments: { limit: 2, cursor: firstPage.nextCursor } }));
  assert.equal(secondPage.threads.length, 2);
  assert.equal(new Set([...firstPage.threads, ...secondPage.threads].map(row => row.name)).size, 4);
  const defaultPage = payload(await client.callTool({ name: 'thread_list', arguments: {} }));
  assert.equal(defaultPage.threads.length, 50);
  assert.ok(defaultPage.threads.every(row => row.status !== 'done'));
  assert.deepEqual(payload(await client.callTool({ name: 'thread_list', arguments: { space: 'private' } })).threads.map(row => row.name), ['own-private-page']);
  const projectResponse = await fetch(`${base}/api/projects`, { method: 'POST', headers: serverHeaders,
    body: JSON.stringify({ name: 'Map demand fixture', prefix: 'MAP' }) });
  const mapProject = await projectResponse.json();
  assert.equal(projectResponse.status, 201, JSON.stringify(mapProject));
  const root = payload(await client.callTool({ name: 'map_add', arguments: { project: mapProject.id, text: 'root' } })).data;
  const child = payload(await client.callTool({ name: 'map_add', arguments: { project: mapProject.id, text: 'child', parent_id: root.id } })).data;
  const rootLayer = payload(await client.callTool({ name: 'map_show', arguments: { project: mapProject.id } }));
  assert.deepEqual(rootLayer.items.map(row => row.id), [root.id]);
  const children = payload(await client.callTool({ name: 'map_show', arguments: { project: mapProject.id, parent: String(root.id) } }));
  assert.deepEqual(children.items.map(row => row.id), [child.id]);
  assert.equal(payload(await client.callTool({ name: 'map_show', arguments: { project: mapProject.id, item: child.id } })).item.id, child.id);
  const aliasCollision = await createAssigned('window-b');
  const deniedCollision = await client.callTool({ name: 'order_accept', arguments: { id: aliasCollision.id } });
  assert.equal(deniedCollision.isError, true, 'another mouse alias cannot claim the caller workspace id');
  assert.equal(
    (await fetch(`${base}/api/orders/${aliasCollision.id}`, { headers: serverHeaders })
      .then(response => response.json())).status,
    'assigned',
  );

  const throughCrew = await createAssigned('window-a');
  const accepted = await client.callTool({ name: 'order_accept', arguments: { id: throughCrew.id } });
  assert.equal(accepted.isError, undefined, 'crew loopback uses a server-issued delegated credential');

  const cliOrder = await createAssigned('window-a');
  const otherOrder = await createAssigned('window-b');
  const cli = path.resolve(__dirname, '../bin/mousecrew.js');
  const env = { ...process.env, MOUSECREW_URL: base, MOUSECREW_TOKEN: scoped };
  await run(process.execPath, [cli, 'accept', cliOrder.id, '-s', 'window-a'], { env });
  await assert.rejects(
    run(process.execPath, [cli, 'accept', otherOrder.id, '-s', 'window-a'], { env }),
    error => /only the assignee \(window-b\)/.test(error.stderr),
  );

  const impersonated = await fetch(`${base}/mcp/crew`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${scoped}`, 'X-Mousecrew-Agent': 'window-b',
      'Content-Type': 'application/json', Accept: 'application/json, text/event-stream',
    },
    body: JSON.stringify({
      jsonrpc: '2.0', id: 1, method: 'initialize',
      params: { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'test', version: '1' } },
    }),
  });
  assert.equal(impersonated.status, 403);

  ctx.scopedTokens.revoke(scoped);
  const revoked = await fetch(`${base}/api/orders`, {
    headers: { Authorization: `Bearer ${scoped}` },
  });
  assert.equal(revoked.status, 401);
});

async function crewOrderNoticeFixture(t, companion = false) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'crew-notice-windows-'));
  cleanupDirs.push(dir);
  const tokenFile = path.join(dir, 'auth.json');
  fs.writeFileSync(tokenFile, JSON.stringify({ token: TOKEN }), { mode: 0o600 });
  const agentsFile = path.join(dir, 'agents.json');
  const workspaces = [{ id: 'mouse', displayName: '橘主窗', mouseName: '橘鼠', workDir: dir, companion }];
  const local = { workspace: 'mouse', workDir: dir, transport: 'local', runner: 'claude',
    claude: { binary: 'claude' }, permissions: 'never', localMcp: false, kimiCu: false };
  const shared = ['橘鼠', '跨区同名'];
  const roster = [
    { ...local, id: 'main', displayName: '橘主窗', ...(companion ? { aliases: shared } : {}) },
    { ...local, id: 'side', displayName: '橘主窗 · 施工线',
      side: { parent: 'main', parentThread: '施工线', branch: '施工线' } },
  ];
  if (companion) {
    workspaces.push({ id: 'other', displayName: '跨区同名', workDir: dir });
    roster.push({ ...local, id: 'companion-main', displayName: '橘主窗', aliases: shared },
      { ...local, id: 'other-main', workspace: 'other', displayName: '跨区同名' });
  }
  fs.writeFileSync(agentsFile, JSON.stringify({ workspaces, agents: roster }));
  const config = {
    host: '127.0.0.1', port: 0, dbPath: path.join(dir, 'test.db'),
    archivePath: path.join(dir, 'archive.jsonl'), projectsDir: path.join(dir, 'projects'),
    projectDiscoveryFile: path.join(dir, 'project-discovery.json'),
    tokenFile, crewMcp: { url: 'unused-in-server-test', tokenFile }, workspaces,
    projects: [{ id: 'proj', name: 'Project', prefix: 'PRJ' }],
    nudge: { enabled: false }, delivery: {}, contextWatch: { enabled: false },
    notify: { type: 'none' }, remoteBridge: { enabled: false },
  };
  const deliveryFlow = createDeliveryFlowStub({
    onStamp: (order, flow) => ctx.store.order.setDeliveryFlow.run(JSON.stringify(flow), order.id),
  });
  const ctx = build({ config, agents: roster.map(a => normalizeAgent(a, workspaces)), roster, agentsFile }, { deliveryFlow });
  t.after(() => {
    ctx.meetings.detach();
    ctx.projectDocuments.detach();
    ctx.hub.detach();
    ctx.dispatcher.detach();
    ctx.manager.destroyAll();
    return ctx.store.close();
  });
  const procs = new Map();
  for (const { id } of roster) {
    t.mock.method(ctx.manager.runtime(id), '_spawn', () => {
      const proc = createFakeProcess({ input: 'json' });
      procs.set(id, proc);
      proc.on('stdin-message', () => queueMicrotask(() => {
        if (proc.written.length === 1) proc.say({ type: 'system', subtype: 'init', session_id: `cli-${id}` });
        proc.say({ type: 'result', result: '' });
      }));
      return proc;
    });
  }
  const base = await listen(t, ctx.app);
  const thread = await fetch(`${base}/api/threads`, {
    method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${TOKEN}` },
    body: JSON.stringify({ name: '施工线', owner: 'mouse', goal: 'ship', next: 'work', project: 'proj', kind: 'main' }),
  });
  assert.equal(thread.status, 200);
  const main = await clientFor(t, base, 'main', ctx.scopedTokens.create('main'));
  const sideToken = ctx.scopedTokens.create('side');
  const side = await clientFor(t, base, 'side', sideToken);
  function order(threadName = '施工线') {
    const id = `PRJ-${ctx.store.order.all.all().length + 1}`;
    ctx.store.order.create.run({ id, project_id: 'proj', title: '测试通知', description: '',
      status: 'in_progress', assignee: 'mouse', repo: null, created_by: 'user', timeline: '[]' });
    ctx.store.db.prepare('UPDATE work_orders SET thread = ? WHERE id = ?').run(threadName, id);
    return id;
  }
  const comment = (client, id, text, to) => client.callTool({ name: 'order_comment', arguments: { id, text, to } });
  const blocker = order(null);
  const pause = (client, id, reason) => client.callTool({
    name: 'order_pause', arguments: { id, blocked_by: blocker, reason },
  });
  const got = (id, marker) => procs.get(id)?.written.some(row => row.type === 'user' && JSON.stringify(row).includes(marker));
  async function received(id, marker) {
    const deadline = Date.now() + 2000;
    while (!got(id, marker) && Date.now() < deadline) await delay(15);
    assert.ok(got(id, marker), `${id} 的假进程 stdin 没收到「${marker}」`);
  }
  return { base, main, side, sideToken, order, comment, pause, got, received };
}

test('real crew comments and pauses address windows, not mice', async (t) => {
  const { base, main, side, sideToken, order, comment, pause, got, received } = await crewOrderNoticeFixture(t);
  await t.test('1a 主窗明确点副窗 id，留言进副窗本轮 stdin', async () => {
    assert.deepEqual(payload(await comment(main, order(), '按窗叫', ['side'])), { ok: true });
    await received('side', '单上有新留言（橘主窗）：按窗叫');
  });
  await t.test('1b 主窗在挂线单点工作区名，留言进该线副窗 stdin', async () => {
    assert.deepEqual(payload(await comment(main, order(), '按线叫', ['橘主窗'])), { ok: true });
    await received('side', '单上有新留言（橘主窗）：按线叫');
  });
  await t.test('2 不点名也叫另一窗的负责人；副窗自己留言只写账', async () => {
    const id = order();
    assert.deepEqual(payload(await comment(main, id, '负责人补看')), { ok: true });
    await received('side', '负责人补看');
    const wakes = [];
    const onWake = event => wakes.push(event.content);
    bus.on('group:dispatch_mentions', onWake);
    try {
      assert.deepEqual(payload(await comment(side, id, '自己留档')), { ok: true });
      assert.equal(wakes.some(text => text.includes('自己留档')), false);
    } finally {
      bus.off('group:dispatch_mentions', onWake);
    }
  });
  await t.test('3 全落回自己回 400 不入账，混批只把话送到另一窗', async () => {
    const id = order();
    const result = await comment(side, id, '拒绝留档', ['橘鼠', 'side']);
    assert.equal(result.isError, true, '只点自己不能回 ok');
    assert.deepEqual(Object.keys(payload(result)), ['error']);
    assert.match(payload(result).error, /橘鼠.*side.*这扇窗口自己.*没人会被叫到/);
    const response = await fetch(`${base}/api/orders/${id}/logs`, {
      method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${sideToken}` },
      body: JSON.stringify({ detail: '拒绝留档', to: ['橘鼠', 'side'] }),
    });
    assert.equal(response.status, 400);
    assert.deepEqual(await response.json(), payload(result));
    const shown = payload(await side.callTool({ name: 'order_show', arguments: { id } }));
    assert.deepEqual(shown.logs, []);
    assert.deepEqual(payload(await comment(side, id, '混批只送主窗', ['橘鼠', 'side', 'main'])), { ok: true });
    await received('main', '混批只送主窗');
    assert.ok(!got('side', '混批只送主窗'));
  });
  await t.test('4 主窗挂起叫副窗停手；副窗挂自己的单不自叫', async () => {
    assert.equal(payload(await pause(main, order(), '主窗请停')).status, 'paused');
    await received('side', '主窗请停。这张单先停手');
    const wakes = [];
    const onWake = event => wakes.push(event.content);
    bus.on('group:dispatch_mentions', onWake);
    try {
      assert.equal(payload(await pause(side, order(), '自己停手')).status, 'paused');
      assert.equal(wakes.some(text => text.includes('自己停手')), false);
    } finally {
      bus.off('group:dispatch_mentions', onWake);
    }
  });
  await t.test('5 无挂线时工作区名落主窗，显式副窗 id 不改投', async () => {
    const id = order(null);
    assert.equal((await comment(main, id, '主窗自己', ['橘鼠'])).isError, true);
    assert.deepEqual(payload(await comment(side, id, '无挂线叫主窗', ['橘鼠'])), { ok: true });
    await received('main', '无挂线叫主窗');
    assert.deepEqual(payload(await comment(main, id, '无挂线叫副窗', ['side'])), { ok: true });
    await received('side', '无挂线叫副窗');
  });
});

test('companion order comments resolve a shared workspace name to the order window', async (t) => {
  const { main, side, order, comment, got, received } = await crewOrderNoticeFixture(t, true);
  const id = order();
  for (const recipient of ['橘鼠', '橘主窗', 'mouse', 'side']) {
    await t.test(`挂线单点 ${recipient}，只有同线副窗实收`, async () => {
      const marker = `投递给「${recipient}」`;
      assert.deepEqual(payload(await comment(main, id, marker, [recipient])), { ok: true });
      await received('side', `单上有新留言（橘鼠）：${marker}`);
      assert.ok(!got('main', marker) && !got('companion-main', marker));
    });
  }
  await t.test('共享名落回同线副窗自己，或撞到另一工作区，均不入账', async () => {
    const before = payload(await side.callTool({ name: 'order_show', arguments: { id } })).logs;
    const self = await comment(side, id, '不要留下这条', ['橘鼠']);
    assert.equal(self.isError, true);
    assert.match(payload(self).error, /这扇窗口自己/);
    const ambiguous = await comment(main, id, '也不要留下这条', ['跨区同名']);
    assert.equal(ambiguous.isError, true);
    assert.deepEqual(payload(ambiguous), { error: '认不出的收件人：跨区同名' });
    assert.deepEqual(payload(await side.callTool({ name: 'order_show', arguments: { id } })).logs, before);
  });
  await t.test('挂线单明确点第二主窗 id，不改投', async () => {
    const marker = '只叫第二主窗';
    assert.deepEqual(payload(await comment(main, id, marker, ['companion-main'])), { ok: true });
    await received('companion-main', marker);
    assert.ok(!got('main', marker) && !got('side', marker));
  });
});

test('real crew delegation lets only the side window on an order thread accept and submit it', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mousecrew-crew-side-order-'));
  cleanupDirs.push(dir);
  const tokenFile = path.join(dir, 'auth.json');
  const agentsFile = path.join(dir, 'agents.json');
  fs.writeFileSync(tokenFile, JSON.stringify({ token: TOKEN }), { mode: 0o600 });
  fs.mkdirSync(path.join(dir, 'target'), { recursive: true });
  const workspaces = [
    { id: 'mouse-a', displayName: '主窗', workDir: path.join(dir, 'mouse-a') },
    { id: 'target', displayName: '目标位', workDir: path.join(dir, 'target') },
    { id: 'audit', displayName: '审计主窗', workDir: path.join(dir, 'audit') },
    { id: 'dispatch', displayName: '派单窗', workDir: path.join(dir, 'dispatch') },
    { id: 'other', displayName: '别的派单窗', workDir: path.join(dir, 'other') },
  ];
  const roster = [
    { id: 'main-a', workspace: 'mouse-a', displayName: '主窗', transport: 'terminal',
      terminal: { adapter: 'none' }, repos: ['server'] },
    { id: 'side-right', workspace: 'mouse-a', displayName: '主窗 · 主线', transport: 'terminal',
      terminal: { adapter: 'none' }, repos: ['server'],
      side: { parent: 'main-a', parentThread: '主线', branch: '主线实现' } },
    { id: 'side-wrong', workspace: 'mouse-a', displayName: '主窗 · 别线', transport: 'terminal',
      terminal: { adapter: 'none' }, repos: ['server'],
      side: { parent: 'main-a', parentThread: '别线', branch: '别线实现' } },
    { id: 'target-right', workspace: 'target', displayName: '目标位 · 主线', transport: 'local',
      runner: 'exec', exec: { command: '/bin/true' }, repos: ['server'],
      side: { parentThread: '主线', branch: '目标位 · 主线' } },
    { id: 'target-wrong', workspace: 'target', displayName: '目标位 · 别线', transport: 'local',
      runner: 'exec', exec: { command: '/bin/true' }, repos: ['server'],
      side: { parentThread: '别线', branch: '目标别线实现' } },
    { id: 'audit-main', workspace: 'audit', displayName: '审计主窗', transport: 'terminal',
      terminal: { adapter: 'none' }, repos: ['server'] },
    { id: 'audit-side', workspace: 'audit', displayName: '审计主窗 · 主线', transport: 'terminal',
      terminal: { adapter: 'none' }, repos: ['server'],
      side: { parent: 'audit-main', parentThread: '主线', branch: '主线审计' } },
    { id: 'dispatcher-main', workspace: 'dispatch', displayName: '派单窗', transport: 'terminal',
      terminal: { adapter: 'none' }, repos: ['server'] },
    { id: 'dispatcher-backup', workspace: 'dispatch', displayName: '派单窗二号', transport: 'terminal',
      terminal: { adapter: 'none' }, repos: ['server'] },
    { id: 'other-main', workspace: 'other', displayName: '别的派单窗', transport: 'terminal',
      terminal: { adapter: 'none' }, repos: ['server'] },
  ];
  fs.writeFileSync(agentsFile, JSON.stringify({ workspaces, agents: roster }));
  const agents = roster.map(agent => normalizeAgent(agent, workspaces));
  const config = {
    host: '127.0.0.1', port: 0, dbPath: path.join(dir, 'test.db'),
    archivePath: path.join(dir, 'archive.jsonl'), projectsDir: path.join(dir, 'projects'),
    projectDiscoveryFile: path.join(dir, 'project-discovery.json'), tokenFile,
    crewMcp: { url: 'unused-in-server-test', tokenFile },
    projects: [{ id: 'proj', name: 'Project', prefix: 'PRJ' }], workspaces,
    nudge: { enabled: false }, delivery: {}, contextWatch: { enabled: false },
    notify: { type: 'none' }, remoteBridge: { enabled: false },
  };
  const deliveryFlow = createDeliveryFlowStub({ cells: { review: 'audit', merge: 'audit', after_merge: 'none' },
    onStamp: (order, flow) => ctx.store.order.setDeliveryFlow.run(JSON.stringify(flow), order.id) });
  const ctx = build({ config, agents, roster, agentsFile }, { deliveryFlow });
  t.after(() => {
    ctx.meetings.detach();
    ctx.projectDocuments.detach();
    ctx.hub.detach();
    ctx.dispatcher.detach();
    ctx.manager.destroyAll();
    return ctx.store.close();
  });
  const base = await listen(t, ctx.app);
  const headers = { 'Content-Type': 'application/json', Authorization: `Bearer ${TOKEN}` };
  const api = async (method, route, body, token = TOKEN) => {
    const response = await fetch(`${base}${route}`, {
      method, headers: { ...headers, Authorization: `Bearer ${token}` },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    return { status: response.status, body: await response.json() };
  };
  assert.equal((await api('POST', '/api/threads', {
    name: '主线', owner: 'mouse-a', goal: 'ship', next: 'work', project: 'proj', kind: 'main',
  })).status, 200);
  assert.equal((await api('POST', '/api/threads/主线/promote', {
    who: 'mouse-a', design_doc: 'docs/main.md', plan_items: ['实现'],
  })).status, 200);
  const createAssigned = async (title, thread = '主线', dispatchActor = 'human') => {
    const created = await api('POST', '/api/orders', {
      title, assignee: 'main-a', repo: 'server', project_id: 'proj', actor: 'human',
      ...(thread ? { thread } : {}),
    });
    assert.equal(created.status, 200, JSON.stringify(created.body));
    const dispatched = await api('POST', `/api/orders/${created.body.id}/dispatch`, { actor: dispatchActor });
    assert.equal(dispatched.status, 200, JSON.stringify(dispatched.body));
    return created.body.id;
  };
  const orderOf = async id => (await api('GET', `/api/orders/${id}`)).body;
  const statusOf = async id => (await orderOf(id)).status;
  const client = async agent => clientFor(t, base, agent, ctx.scopedTokens.create(agent));
  const delegated = agent => {
    const processToken = ctx.scopedTokens.create(agent);
    return ctx.scopedTokens.delegateToParent(processToken)
      || ctx.scopedTokens.delegate(processToken);
  };
  const exact = {
    error: 'order_held_by_side',
    detail: '这张单挂在「主线」线上，归那条线上的副窗；主窗不接不交不改。',
  };
  const wrongSideExact = {
    error: 'order_held_by_side',
    detail: '你这个副窗拿的是「别线」线；这张单挂在「主线」线上，归那条线上的副窗。',
  };
  const expectHeld = (result, expected = exact) => {
    assert.equal(result.isError, true);
    assert.deepEqual(JSON.parse(result.content[0].text), expected);
  };

  await t.test('a main window assigns by workspace name and a cross-line side assignee routes to the order line', async () => {
    const wakes = [];
    const turnStarts = [];
    const onWake = event => {
      if (event.caller === 'order:wake' && event.orderRef?.id) wakes.push(event);
    };
    const onLog = event => {
      if (event.kind === 'turn-start') turnStarts.push(event.agent);
    };
    bus.on('group:dispatch_mentions', onWake);
    ctx.manager.on('log', onLog);
    try {
      const main = await client('main-a');
      const byWorkspace = await main.callTool({
        name: 'order_create',
        arguments: { title: 'workspace target', assignee: '目标位', repo: 'server', project: 'proj', thread: '主线', desc: 'workspace contract' },
      });
      assert.equal(byWorkspace.isError, undefined, byWorkspace.content?.[0]?.text);
      const workspaceOrder = ctx.store.order.all.all().find(order => order.title === 'workspace target');
      await new Promise(resolve => setImmediate(resolve));
      assert.equal(workspaceOrder.assignee, 'target');
      assert.equal(workspaceOrder.status, 'assigned');
      assert.deepEqual(wakes.find(event => event.orderRef.id === workspaceOrder.id).to, ['target']);
      assert.equal(turnStarts.includes('target-right'), true, 'the matching side received the real wake');
      assert.equal(turnStarts.includes('target-wrong'), false, 'the cross-line side received nothing');
      const targetRight = await client('target-right');
      assert.equal((await targetRight.callTool({
        name: 'order_accept', arguments: { id: workspaceOrder.id },
      })).isError, undefined);

      const crossLine = await main.callTool({
        name: 'order_create',
        arguments: { title: 'cross-line target', assignee: 'target-wrong', repo: 'server', project: 'proj', thread: '主线', desc: 'cross-line contract' },
      });
      assert.equal(crossLine.isError, undefined, crossLine.content?.[0]?.text);
      const crossOrder = ctx.store.order.all.all().find(order => order.title === 'cross-line target');
      await new Promise(resolve => setImmediate(resolve));
      assert.equal(crossOrder.assignee, 'target-wrong');
      assert.deepEqual(wakes.find(event => event.orderRef.id === crossOrder.id).to, ['target']);
      assert.equal(turnStarts.filter(id => id === 'target-right').length >= 2, true);
      assert.equal(turnStarts.includes('target-wrong'), false);
      const targetWrong = await client('target-wrong');
      const wrongClaim = await targetWrong.callTool({ name: 'order_accept', arguments: { id: crossOrder.id } });
      assert.equal(wrongClaim.isError, true);
      assert.match(JSON.parse(wrongClaim.content[0].text).detail, /你这个副窗拿的是「别线」线/);
      assert.equal((await targetRight.callTool({
        name: 'order_accept', arguments: { id: crossOrder.id },
      })).isError, undefined);
    } finally {
      bus.off('group:dispatch_mentions', onWake);
      ctx.manager.off('log', onLog);
    }
  });

  const sideOrder = await createAssigned('right side works');
  const right = await client('side-right');
  assert.equal((await right.callTool({ name: 'order_accept', arguments: { id: sideOrder } })).isError,
    undefined);
  const deliveryParams = { tier: '重', types: ['普通'], handled_to: '无' };
  const submitOnRight = id => right.callTool({
    name: 'order_advance', arguments: { id, note: 'delivered', ...deliveryParams },
  });
  const missingHeader = await right.callTool({
    name: 'order_advance', arguments: { id: sideOrder, note: '没有抬头' },
  });
  assert.equal(missingHeader.isError, true);
  assert.equal(await statusOf(sideOrder), 'in_progress');
  assert.equal((await submitOnRight(sideOrder)).isError, undefined);
  assert.equal(await statusOf(sideOrder), 'submitted');

  expectHeld(await (await client('main-a')).callTool({
    name: 'order_delivery', arguments: {
      id: sideOrder, commit: 'abcdef1234567890', note: 'main cannot replace it',
    },
  }));
  assert.equal((await right.callTool({
    name: 'order_delivery', arguments: {
      id: sideOrder, commit: 'abcdef1234567890', note: 'side replaces it',
    },
  })).isError, undefined);
  assert.equal((await orderOf(sideOrder)).commit_hash, 'abcdef1234567890');
  const processToken = ctx.scopedTokens.create('side-right');
  const directProcess = await api('POST', `/api/orders/${sideOrder}/delivery`, {
    commit_hash: 'abcdef2234567890', note: '请求身份只从进程令牌写入',
  }, processToken);
  assert.equal(directProcess.status, 200, JSON.stringify(directProcess.body));
  assert.equal(directProcess.body.order.commit_hash, 'abcdef2234567890');
  assert.equal(ctx.store.log.byOrder.all(sideOrder).filter(row => row.action === 'delivery').at(-1).agent_name, 'mouse-a');

  const directToken = delegated('side-right');
  const directScoped = await api('POST', `/api/orders/${sideOrder}/delivery`, {
    commit_hash: 'abcdef3234567890', note: '请求身份从令牌写入',
  }, directToken);
  assert.equal(directScoped.status, 200, JSON.stringify(directScoped.body));
  assert.equal(directScoped.body.order.commit_hash, 'abcdef3234567890');
  assert.equal(JSON.stringify(directScoped.body).includes(directToken), false);
  const deliveryLog = ctx.store.log.byOrder.all(sideOrder).filter(row => row.action === 'delivery').at(-1);
  assert.equal(deliveryLog.agent_name, 'mouse-a');
  assert.equal(deliveryLog.detail.includes(directToken), false);
  assert.equal((await orderOf(sideOrder)).timeline.includes(directToken), false);

  await t.test('side order_comment names a window, unknown names fail, and own order_pause does not wake itself', async () => {
    const wakes = [];
    const onWake = event => wakes.push(event);
    bus.on('group:dispatch_mentions', onWake);
    try {
      const commented = await right.callTool({
        name: 'order_comment', arguments: { id: sideOrder, text: '请审计补看', to: ['audit-main'] },
      });
      assert.equal(commented.isError, undefined);
      const named = wakes.filter(event => /请审计补看/.test(event.content));
      assert.equal(named.length, 1);
      assert.deepEqual(named[0].to, ['audit-main']);
      assert.equal(Object.hasOwn(named[0], 'freshness'), false);
      assert.equal(ctx.store.log.byOrder.all(sideOrder).at(-1).agent_name, 'mouse-a');

      const unknown = await right.callTool({
        name: 'order_comment', arguments: { id: sideOrder, text: '不能落', to: ['ghost-window'] },
      });
      assert.equal(unknown.isError, true);
      assert.match(unknown.content[0].text, /ghost-window/);

      const held = await createAssigned('side pauses own order');
      assert.equal((await right.callTool({ name: 'order_accept', arguments: { id: held } })).isError, undefined);
      const blocker = await createAssigned('pause blocker');
      wakes.length = 0;
      const paused = await right.callTool({
        name: 'order_pause', arguments: { id: held, blocked_by: blocker, reason: '等依赖' },
      });
      assert.equal(paused.isError, undefined);
      assert.equal(wakes.filter(event => event.immediateInterjection).length, 0);
    } finally {
      bus.off('group:dispatch_mentions', onWake);
    }
  });

  for (const [agent, expected] of [['main-a', exact], ['side-wrong', wrongSideExact]]) {
    const id = await createAssigned(`${agent} blocked`);
    const result = await (await client(agent)).callTool({ name: 'order_accept', arguments: { id } });
    expectHeld(result, expected);
    assert.equal(await statusOf(id), 'assigned');
  }

  await t.test('direct transition claims stay on the matching side window', async () => {
    const id = await createAssigned('direct claim belongs to the side');
    const denied = await api('POST', `/api/orders/${id}/transition`, {
      to_status: 'in_progress', actor: 'mouse-a',
    }, delegated('main-a'));
    assert.equal(denied.status, 409);
    assert.deepEqual(denied.body, exact);
    assert.equal(await statusOf(id), 'assigned');
    assert.equal((await api('POST', `/api/orders/${id}/transition`, {
      to_status: 'in_progress', actor: 'mouse-a',
    }, delegated('side-right'))).status, 200);
    assert.equal(await statusOf(id), 'in_progress');
  });

  const auditSide = await client('audit-side');
  const createAuditing = async (title, dispatchActor = 'human') => {
    const id = await createAssigned(title, '主线', dispatchActor);
    assert.equal((await right.callTool({ name: 'order_accept', arguments: { id } })).isError,
      undefined);
    assert.equal((await submitOnRight(id)).isError, undefined);
    assert.equal((await auditSide.callTool({ name: 'order_accept', arguments: { id } })).isError,
      undefined);
    return { id, revision: (await orderOf(id)).audit_revision };
  };
  const createWaitingRestart = async (title, dispatchActor = 'human') => {
    const reviewed = await createAuditing(title, dispatchActor);
    const approved = await auditSide.callTool({
      name: 'order_audit_pass', arguments: { id: reviewed.id, rev: reviewed.revision, note: 'approved' },
    });
    assert.equal(approved.isError, undefined);
    assert.match(JSON.parse(approved.content[0].text).hint, /你也是合并的那只.*order_merged/);
    assert.equal(await statusOf(reviewed.id), 'accepted');
    assert.equal((await auditSide.callTool({
      name: 'order_merged', arguments: { id: reviewed.id, rev: reviewed.revision },
    })).isError, undefined);
    assert.equal(await statusOf(reviewed.id), 'pending_restart');
    return reviewed.id;
  };

  await t.test('order_restart_done uses real scoped identity for the gate, dispatcher, and assignee', async () => {
    const gateOrder = await createWaitingRestart('gate closes after restart');
    const gateResult = await auditSide.callTool({
      name: 'order_restart_done', arguments: { ids: [gateOrder] },
    });
    assert.equal(gateResult.isError, undefined);
    assert.equal(await statusOf(gateOrder), 'closed');

    const own = await createWaitingRestart('dispatcher own restart', 'dispatcher-main');
    const foreign = await createWaitingRestart('other dispatcher restart', 'other-main');
    assert.equal(CREW_TOOL_NAMES.includes('order_restart_done'), true);
    const dispatcher = await client('dispatcher-main');
    const advertised = await dispatcher.listTools();
    assert.equal(advertised.tools.some(tool => tool.name === 'order_restart_done'), true);
    const result = await dispatcher.callTool({
      name: 'order_restart_done', arguments: { ids: [own, foreign] },
    });
    assert.equal(result.isError, undefined);
    const data = JSON.parse(result.content[0].text);
    assert.deepEqual(data.closed, [own]);
    assert.deepEqual(data.skipped, [{ id: foreign, reason: 'not-delivery-owner' }]);
    assert.equal(await statusOf(own), 'closed');
    assert.equal(await statusOf(foreign), 'pending_restart');
    assert.equal(JSON.stringify(result).includes('Bearer '), false);

    const ownBatch = await createWaitingRestart('dispatcher batch own', 'dispatcher-main');
    const foreignBatch = await createWaitingRestart('dispatcher batch foreign', 'other-main');
    const batch = await dispatcher.callTool({ name: 'order_restart_done', arguments: {} });
    assert.equal(batch.isError, undefined);
    const batchData = JSON.parse(batch.content[0].text);
    assert.equal(batchData.closed.includes(ownBatch), true);
    assert.equal(batchData.closed.includes(foreignBatch), false);
    assert.ok(batchData.skipped.some(item => item.id === foreignBatch && item.reason === 'not-delivery-owner'));
    assert.equal(await statusOf(foreignBatch), 'pending_restart');

    const ownOutsideSelection = await createWaitingRestart('dispatcher own outside selection', 'dispatcher-main');
    const selectedForeign = await createWaitingRestart('selected foreign restart', 'other-main');
    const deniedForeign = await dispatcher.callTool({
      name: 'order_restart_done', arguments: { ids: [selectedForeign] },
    });
    assert.equal(deniedForeign.isError, true);
    assert.match(deniedForeign.content[0].text, /not-delivery-owner/);
    assert.equal(await statusOf(ownOutsideSelection), 'pending_restart');
    assert.equal(await statusOf(selectedForeign), 'pending_restart');
    const allowedOwn = await dispatcher.callTool({
      name: 'order_restart_done', arguments: { ids: [ownOutsideSelection] },
    });
    assert.equal(allowedOwn.isError, undefined);
    assert.equal(await statusOf(ownOutsideSelection), 'closed');

    const emptyProtected = await createWaitingRestart('empty ids never reaches the route', 'dispatcher-main');
    const emptyArgs = await dispatcher.callTool({ name: 'order_restart_done', arguments: { ids: [] } });
    assert.equal(emptyArgs.isError, true);
    assert.match(emptyArgs.content[0].text, /fewer than 1|at least 1/i);
    assert.equal(await statusOf(emptyProtected), 'pending_restart');
    assert.equal((await dispatcher.callTool({
      name: 'order_restart_done', arguments: { ids: [emptyProtected] },
    })).isError, undefined);

    const selfDispatched = await createWaitingRestart('assignee dispatched to itself', 'main-a');
    const byDispatcher = await right.callTool({
      name: 'order_restart_done', arguments: { ids: [selfDispatched] },
    });
    assert.equal(byDispatcher.isError, undefined);
    assert.equal(await statusOf(selfDispatched), 'closed');
  });

  await t.test('the main window cannot reclaim returned work through order_advance', async () => {
    const returned = await createAssigned('only the side reclaims returned work');
    assert.equal((await right.callTool({ name: 'order_accept', arguments: { id: returned } })).isError,
      undefined);
    assert.equal((await submitOnRight(returned)).isError, undefined);
    assert.equal((await auditSide.callTool({ name: 'order_accept', arguments: { id: returned } })).isError,
      undefined);
    const returnedRevision = (await orderOf(returned)).audit_revision;
    assert.equal((await auditSide.callTool({
      name: 'order_audit_fail', arguments: { id: returned, rev: returnedRevision, reason: 'changes' },
    })).isError, undefined);
    assert.equal(await statusOf(returned), 'rejected');
    expectHeld(await (await client('main-a')).callTool({
      name: 'order_advance', arguments: { id: returned },
    }));
    assert.equal(await statusOf(returned), 'rejected');
    assert.equal((await right.callTool({ name: 'order_advance', arguments: { id: returned } })).isError,
      undefined);
    assert.equal(await statusOf(returned), 'in_progress');
  });

  await t.test('only the audit side can claim submitted work through transition', async () => {
    const submitted = await createAssigned('audit claim belongs to the side');
    assert.equal((await right.callTool({ name: 'order_accept', arguments: { id: submitted } })).isError,
      undefined);
    assert.equal((await submitOnRight(submitted)).isError, undefined);
    const denied = await api('POST', `/api/orders/${submitted}/transition`, {
      to_status: 'auditing', actor: 'audit',
    }, delegated('audit-main'));
    assert.equal(denied.status, 409);
    assert.deepEqual(denied.body, exact);
    assert.equal(await statusOf(submitted), 'submitted');
    assert.equal((await api('POST', `/api/orders/${submitted}/transition`, {
      to_status: 'auditing', actor: 'audit',
    }, delegated('audit-side'))).status, 200);
    assert.equal(await statusOf(submitted), 'auditing');
  });

  await t.test('the audit main window cannot reject submitted work', async () => {
    const submitted = await createAssigned('only the audit side rejects submitted work');
    assert.equal((await right.callTool({ name: 'order_accept', arguments: { id: submitted } })).isError,
      undefined);
    assert.equal((await submitOnRight(submitted)).isError, undefined);
    expectHeld(await (await client('audit-main')).callTool({
      name: 'order_audit_fail', arguments: { id: submitted, rev: 0, reason: 'changes' },
    }));
    assert.equal(await statusOf(submitted), 'submitted');
    assert.equal((await auditSide.callTool({
      name: 'order_audit_fail', arguments: { id: submitted, rev: 0, reason: 'changes' },
    })).isError, undefined);
    assert.equal(await statusOf(submitted), 'rejected');
  });

  await t.test('audit cancellation stays open while review close and delivery changes stay protected', async () => {
    const auditMain = await client('audit-main');
    const voided = await createAuditing('audit main may void obsolete work');
    const cancelled = await auditMain.callTool({
      name: 'order_cancel', arguments: { id: voided.id, void: true, reason: 'contract removed' },
    });
    assert.equal(cancelled.isError, undefined);
    const closed = await orderOf(voided.id);
    assert.equal(closed.status, 'closed');
    assert.equal(closed.timeline.at(-1).cancelled, true);

    const reviewed = await createAuditing('audit close still belongs to the side');
    const approval = { id: reviewed.id, rev: reviewed.revision, note: 'approved' };
    expectHeld(await auditMain.callTool({ name: 'order_audit_pass', arguments: approval }));
    assert.equal(await statusOf(reviewed.id), 'auditing');
    assert.equal((await auditSide.callTool({ name: 'order_audit_pass', arguments: approval })).isError, undefined);
    assert.equal(await statusOf(reviewed.id), 'accepted');
    const merged = { id: reviewed.id, rev: reviewed.revision, no_restart: true };
    expectHeld(await auditMain.callTool({ name: 'order_merged', arguments: merged }));
    assert.equal((await auditSide.callTool({ name: 'order_merged', arguments: merged })).isError, undefined);
    assert.equal(await statusOf(reviewed.id), 'closed');

    const delivery = await createAuditing('void cannot overwrite delivery');
    ctx.store.order.setBranch.run('side-delivery', delivery.id);
    const before = await orderOf(delivery.id);
    const denied = await api('POST', `/api/orders/${delivery.id}/transition`, {
      to_status: 'closed', actor: 'audit', comment: 'contract removed', cancelled: true,
      git_branch: 'main-overwrite', audit_revision: delivery.revision,
    }, delegated('audit-main'));
    assert.equal(denied.status, 409);
    assert.deepEqual(denied.body, exact);
    const after = await orderOf(delivery.id);
    const deliveryState = ({ status, commit_hash, git_branch, files_changed }) => ({
      status, commit_hash, git_branch, files_changed,
    });
    assert.deepEqual(deliveryState(after), deliveryState(before));
  });

  await t.test('delivery changes stay on the side while state-only pause stays open', async () => {
    const held = await createAssigned('main cannot overwrite delivery');
    assert.equal((await right.callTool({ name: 'order_accept', arguments: { id: held } })).isError,
      undefined);
    ctx.store.order.setBranch.run('side-delivery', held);
    const before = await orderOf(held);
    const denied = await api('POST', `/api/orders/${held}/transition`, {
      to_status: 'paused', actor: 'mouse-a', git_branch: 'main-overwrite',
    }, delegated('main-a'));
    assert.equal(denied.status, 409);
    assert.deepEqual(denied.body, exact);
    const after = await orderOf(held);
    const deliveryState = ({ status, commit_hash, git_branch, files_changed }) => ({
      status, commit_hash, git_branch, files_changed,
    });
    assert.deepEqual(deliveryState(after), deliveryState(before));
    assert.equal((await api('POST', `/api/orders/${held}/transition`, {
      to_status: 'paused', actor: 'mouse-a',
    }, delegated('main-a'))).status, 200);

    const sideOwned = await createAssigned('side may update delivery');
    assert.equal((await right.callTool({ name: 'order_accept', arguments: { id: sideOwned } })).isError,
      undefined);
    assert.equal((await api('POST', `/api/orders/${sideOwned}/transition`, {
      to_status: 'paused', actor: 'mouse-a', git_branch: 'side-update',
    }, delegated('side-right'))).status, 200);
    assert.equal((await orderOf(sideOwned)).git_branch, 'side-update');
  });

  await t.test('threaded self-created orders dispatch before the side accepts them', async () => {
    const main = await client('main-a');
    const result = await main.callTool({
      name: 'order_create', arguments: {
        title: 'threaded self create', project: 'proj', repo: 'server', thread: '主线', desc: 'threaded contract',
      },
    });
    assert.equal(result.isError, undefined);
    const created = JSON.parse(result.content[0].text).order;
    assert.equal(created.status, 'assigned');
    assert.equal(await statusOf(created.id), 'assigned');
    assert.equal((await right.callTool({ name: 'order_accept', arguments: { id: created.id } })).isError,
      undefined);
    assert.equal(await statusOf(created.id), 'in_progress');

    const ordinary = await main.callTool({
      name: 'order_create', arguments: { title: 'unthreaded self create', project: 'proj', repo: 'server' },
    });
    assert.equal(ordinary.isError, undefined);
    assert.equal(JSON.parse(ordinary.content[0].text).status, 'in_progress');
  });

  const unthreaded = await createAssigned('main keeps ordinary work', null);
  assert.equal((await (await client('main-a')).callTool({
    name: 'order_accept', arguments: { id: unthreaded },
  })).isError, undefined);
  assert.equal(await statusOf(unthreaded), 'in_progress');

  const serverOrder = await createAssigned('server remains outside the window guard');
  assert.equal((await api('POST', `/api/orders/${serverOrder}/accept`, { actor: 'main-a' })).status, 200);
  assert.equal(await statusOf(serverOrder), 'in_progress');
});

test('the copied merger workspace shares restart permission across its main windows', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mousecrew-crew-multi-main-gate-'));
  cleanupDirs.push(dir);
  const tokenFile = path.join(dir, 'auth.json');
  const agentsFile = path.join(dir, 'agents.json');
  fs.writeFileSync(tokenFile, JSON.stringify({ token: TOKEN }), { mode: 0o600 });
  const workspaces = ['worker', 'gate', 'dispatcher'].map(id => ({
    id: `${id}-seat`, displayName: id, workDir: path.join(dir, id),
  }));
  const roster = [
    { id: 'worker', workspace: 'worker-seat' },
    { id: 'gate', workspace: 'gate-seat' },
    { id: 'gate-backup', workspace: 'gate-seat' },
    { id: 'dispatcher', workspace: 'dispatcher-seat' },
  ].map(agent => ({
    ...agent, displayName: agent.id, transport: 'terminal', terminal: { adapter: 'none' },
  }));
  fs.writeFileSync(agentsFile, JSON.stringify({ workspaces, agents: roster }));
  const config = {
    host: '127.0.0.1', port: 0, dbPath: path.join(dir, 'test.db'),
    archivePath: path.join(dir, 'archive.jsonl'), projectsDir: path.join(dir, 'projects'),
    projectDiscoveryFile: path.join(dir, 'project-discovery.json'), tokenFile,
    crewMcp: { url: 'unused-in-server-test', tokenFile }, workspaces,
    projects: [{ id: 'proj', name: 'Project', prefix: 'PRJ' }],
    nudge: { enabled: false }, delivery: {}, contextWatch: { enabled: false },
    notify: { type: 'none' }, remoteBridge: { enabled: false },
  };
  const deliveryFlow = createDeliveryFlowStub({ cells: { review: 'gate-seat', merge: 'gate-seat', after_merge: 'none' },
    onStamp: (order, flow) => ctx.store.order.setDeliveryFlow.run(JSON.stringify(flow), order.id) });
  const ctx = build({ config, agents: roster.map(agent => normalizeAgent(agent, workspaces)), roster, agentsFile }, { deliveryFlow });
  t.after(() => {
    ctx.meetings.detach();
    ctx.projectDocuments.detach();
    ctx.hub.detach();
    ctx.dispatcher.detach();
    ctx.manager.destroyAll();
    return ctx.store.close();
  });
  const base = await listen(t, ctx.app);
  const api = async (method, route, body) => {
    const response = await fetch(`${base}${route}`, {
      method,
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${TOKEN}` },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const data = await response.json();
    assert.equal(response.status, 200, JSON.stringify({ route, data }));
    return data;
  };
  const pending = async title => {
    const order = await api('POST', '/api/orders', {
      title, assignee: 'worker', actor: 'human', project_id: 'proj',
    });
    const route = `/api/orders/${order.id}`;
    await api('POST', `${route}/dispatch`, { actor: 'dispatcher' });
    await api('POST', `${route}/accept`, { actor: 'worker' });
    await api('POST', `${route}/transition`, {
      actor: 'worker', to_status: 'submitted',
      delivery: { tier: '中', types: ['普通'], handled_to: '无' }, comment: '交付',
    });
    await api('POST', `${route}/accept`, { actor: 'gate' });
    const review = await api('GET', route);
    await api('POST', `${route}/transition`, {
      actor: 'gate', to_status: 'accepted', audit_revision: review.audit_revision,
    });
    await api('POST', `${route}/transition`, {
      actor: 'gate', to_status: 'pending_restart', audit_revision: review.audit_revision,
    });
    return order.id;
  };
  const statusOf = async id => (await api('GET', `/api/orders/${id}`)).status;
  const gate = await clientFor(t, base, 'gate', ctx.scopedTokens.create('gate'));
  const backup = await clientFor(t, base, 'gate-backup', ctx.scopedTokens.create('gate-backup'));

  const named = await pending('configured gate named close');
  const batch = await pending('configured gate batch close');
  assert.equal((await backup.callTool({
    name: 'order_restart_done', arguments: { ids: [named] },
  })).isError, undefined);
  assert.equal(await statusOf(named), 'closed');
  assert.equal(await statusOf(batch), 'pending_restart');
  assert.equal((await gate.callTool({
    name: 'order_restart_done', arguments: {},
  })).isError, undefined);
  assert.equal(await statusOf(batch), 'closed');
});

test('crew thread plan indexes cannot escape their fixed API routes', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mousecrew-crew-index-'));
  cleanupDirs.push(dir);
  const tokenFile = path.join(dir, 'auth.json');
  const agentsFile = path.join(dir, 'agents.json');
  fs.writeFileSync(tokenFile, JSON.stringify({ token: TOKEN }), { mode: 0o600 });
  const roster = [
    { id: 'window-a', transport: 'terminal', terminal: { adapter: 'none' }, repos: ['server'] },
  ];
  fs.writeFileSync(agentsFile, JSON.stringify({ agents: roster }));
  const agents = roster.map(normalizeAgent);
  const crewMcp = { url: 'unused-in-server-test', tokenFile };
  const config = {
    host: '127.0.0.1', port: 0, dbPath: path.join(dir, 'test.db'),
    archivePath: path.join(dir, 'archive.jsonl'), projectsDir: path.join(dir, 'projects'),
    projectDiscoveryFile: path.join(dir, 'project-discovery.json'),
    tokenFile, crewMcp, projects: [{ id: 'proj', name: 'Project', prefix: 'PRJ' }], nudge: { enabled: false }, delivery: {},
    contextWatch: { enabled: false }, notify: { type: 'none' }, remoteBridge: { enabled: false },
  };
  const ctx = build({ config, agents, roster, agentsFile });
  t.after(() => {
    ctx.meetings.detach();
    ctx.projectDocuments.detach();
    ctx.hub.detach();
    ctx.dispatcher.detach();
    ctx.manager.destroyAll();
    return ctx.store.close();
  });
  const base = await listen(t, ctx.app);
  const headers = { 'Content-Type': 'application/json', Authorization: `Bearer ${TOKEN}` };
  const api = async (method, route, body) => {
    const response = await fetch(`${base}${route}`, {
      method, headers, body: body === undefined ? undefined : JSON.stringify(body),
    });
    return { status: response.status, body: await response.json() };
  };

  const created = await api('POST', '/api/orders', {
    title: 'restart queue sentinel', assignee: 'window-a', repo: 'server', actor: 'human',
  });
  assert.equal(created.status, 200);
  ctx.store.db.prepare('UPDATE work_orders SET status = ? WHERE id = ?')
    .run('pending_restart', created.body.id);
  assert.equal((await api('POST', '/api/threads', {
    name: 'crew-index-probe', owner: 'window-a', goal: 'probe', next: 'check', project: 'proj',
  })).status, 200);
  assert.equal((await api('POST', '/api/threads/crew-index-probe/plan', {
    items: ['first item'],
  })).status, 200);
  const beforeThread = (await api('GET', '/api/threads/crew-index-probe')).body;

  const client = await clientFor(t, base, 'window-a');
  const unknown = await client.callTool({ name: 'restart_done', arguments: {} });
  assert.equal(unknown.isError, true);
  assert.equal(JSON.parse(unknown.content[0].text).error, 'Unknown crew tool: restart_done');
  const removed = await client.callTool({
    name: 'thread_check', arguments: { name: 'crew-index-probe', n: 1, actor: 'system' },
  });
  assert.equal(removed.isError, true);
  assert.equal(JSON.parse(removed.content[0].text).error, 'Unknown crew tool: thread_check');
  for (const name of ['thread_uncheck']) {
    const result = await client.callTool({
      name,
      arguments: { name: 'unused', n: '../../../orders/restart-done?' },
    });
    assert.equal(result.isError, true);
    assert.match(JSON.parse(result.content[0].text).error, new RegExp(`Invalid arguments for ${name}`));
  }

  assert.equal((await api('GET', `/api/orders/${created.body.id}`)).body.status, 'pending_restart');
  assert.deepEqual((await api('GET', '/api/threads/crew-index-probe')).body, beforeThread);


  const checked = await api('POST', '/api/threads/crew-index-probe/log', {
    who: 'window-a', what: 'first item done', check: 1, evidence: 'commit abc123',
  });
  assert.equal(checked.status, 200, JSON.stringify(checked.body));
  assert.equal((await api('GET', '/api/threads/crew-index-probe')).body.plan[0].done, true);
  const unchecked = await client.callTool({
    name: 'thread_uncheck', arguments: { name: 'crew-index-probe', n: 1 },
  });
  assert.equal(unchecked.isError, undefined);
  assert.deepEqual(JSON.parse(unchecked.content[0].text).data.plan_item, { n: 1, done: false, text: 'first item' });
});

test('thread write tools answer with a receipt that does not grow with the thread', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mousecrew-crew-receipt-'));
  cleanupDirs.push(dir);
  const tokenFile = path.join(dir, 'auth.json');
  const agentsFile = path.join(dir, 'agents.json');
  fs.writeFileSync(tokenFile, JSON.stringify({ token: TOKEN }), { mode: 0o600 });
  const roster = [
    { id: 'window-a', transport: 'terminal', terminal: { adapter: 'none' }, repos: ['server'] },
  ];
  fs.writeFileSync(agentsFile, JSON.stringify({ agents: roster }));
  const agents = roster.map(normalizeAgent);
  const config = {
    host: '127.0.0.1', port: 0, dbPath: path.join(dir, 'test.db'),
    archivePath: path.join(dir, 'archive.jsonl'), projectsDir: path.join(dir, 'projects'),
    projectDiscoveryFile: path.join(dir, 'project-discovery.json'),
    tokenFile, crewMcp: { url: 'unused-in-server-test', tokenFile },
    projects: [{ id: 'proj', name: 'Project', prefix: 'PRJ' }], nudge: { enabled: false }, delivery: {},
    contextWatch: { enabled: false }, notify: { type: 'none' }, remoteBridge: { enabled: false },
  };
  const ctx = build({ config, agents, roster, agentsFile });
  t.after(() => {
    ctx.meetings.detach();
    ctx.projectDocuments.detach();
    ctx.hub.detach();
    ctx.dispatcher.detach();
    ctx.manager.destroyAll();
    return ctx.store.close();
  });
  const base = await listen(t, ctx.app);
  const headers = { 'Content-Type': 'application/json', Authorization: `Bearer ${TOKEN}` };
  const api = async (method, route, body) => {
    const response = await fetch(`${base}${route}`, {
      method, headers, body: body === undefined ? undefined : JSON.stringify(body),
    });
    return { status: response.status, body: await response.json() };
  };
  const makeThread = async (name, planSize, logSize) => {
    assert.equal((await api('POST', '/api/threads', {
      name, owner: 'window-a', goal: 'receipt', next: 'write one line', project: 'proj',
    })).status, 200);
    const items = Array.from({ length: planSize }, (_, i) => `step ${String(i + 1).padStart(2, '0')} of the plan`);
    assert.equal((await api('POST', `/api/threads/${name}/plan`, { items })).status, 200);
    for (let i = 0; i < logSize; i += 1) ctx.store.threadLog.insert.run(name, 'window-a', `old line ${i}`);
  };
  await makeThread('small-thread', 2, 3);
  await makeThread('large-thread', 40, 300);
  const client = await clientFor(t, base, 'window-a');
  const write = (name, args) => client.callTool({ name, arguments: args });

  const small = await write('thread_log', { name: 'small-thread', what: 'the line just written', no_plan_change: true });
  const large = await write('thread_log', { name: 'large-thread', what: 'the line just written', no_plan_change: true });
  assert.equal(large.isError, undefined);
  const receipt = payload(large);
  assert.equal(receipt.data.last_log.what, 'the line just written');
  assert.equal(receipt.data.last_log.who, 'window-a');
  assert.equal(receipt.data.log_count, 301);
  assert.deepEqual(receipt.data.progress, { done: 0, total: 40, current_idx: 1 });
  assert.equal(receipt.hint, HINTS.log_discussing, 'the discussing hint stays on the answer');
  assert.equal(receipt.data.plan, undefined);
  assert.equal(receipt.data.log, undefined);
  assert.ok(Math.abs(large.content[0].text.length - small.content[0].text.length) <= 10,
    `receipt grew with the thread: ${small.content[0].text.length} -> ${large.content[0].text.length}`);

  const checked = payload(await write('thread_log', {
    name: 'large-thread', what: 'step 3 landed', check: 3, evidence: 'commit abc123',
  }));
  assert.deepEqual(checked.data.plan_item, { n: 3, done: true, text: 'step 03 of the plan' });
  assert.equal(checked.data.plan, undefined);
  const unchecked = payload(await write('thread_uncheck', { name: 'large-thread', n: 3 }));
  assert.deepEqual(unchecked.data.plan_item, { n: 3, done: false, text: 'step 03 of the plan' });
  const replanned = payload(await write('thread_plan', { name: 'large-thread', text: 'first\nsecond' }));
  assert.deepEqual(replanned.data.plan, [
    { n: 1, done: false, text: 'first' }, { n: 2, done: false, text: 'second' },
  ]);

  const raw = await api('POST', '/api/threads/small-thread/log', { who: 'window-a', what: 'no evidence', check: 1 });
  assert.equal(raw.status, 400);
  const refused = await write('thread_log', { name: 'small-thread', what: 'no evidence', check: 1 });
  assert.equal(refused.isError, true);
  assert.deepEqual(payload(refused), raw.body, 'a refused write is answered as the API answered it');

  const shown = payload(await client.callTool({ name: 'thread_show', arguments: { name: 'large-thread' } }));
  assert.equal(shown.plan.length, 2);
  assert.equal(shown.log.length, 50, 'thread_show still answers with the whole thread page');
});

test('thread writes through the server home answer with the same receipt', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mousecrew-crew-home-receipt-'));
  cleanupDirs.push(dir);
  const tokenFile = path.join(dir, 'auth.json');
  const homeTokenFile = path.join(dir, 'home-token.json');
  fs.writeFileSync(tokenFile, JSON.stringify({ token: TOKEN }), { mode: 0o600 });
  fs.writeFileSync(homeTokenFile, JSON.stringify({ token: 'home-token' }), { mode: 0o600 });
  const threads = new Map();
  const seed = (name, planSize, logSize) => threads.set(name, {
    plan: Array.from({ length: planSize }, (_, i) => ({
      idx: i + 1, done: false, text: `step ${String(i + 1).padStart(2, '0')} of the plan`, order: '',
    })),
    log: Array.from({ length: logSize }, (_, i) => ({ date: '2026-11-29 22:00', who: 'fixture-mouse', what: `old line ${i}` })),
  });
  const serverThread = (name) => {
    const { plan, log } = threads.get(name);
    const open = plan.find((item) => !item.done);
    return {
      thread: name, status: '施工中', owner: 'fixture-mouse', updated: '2026-11-30', goal: 'receipt', next: 'write one line',
      blocked: '', pending_owner: '', space: '公共', category: '', snapshot: '', prev: '', design_doc: '', settled: '',
      archived_at: null, project: 'proj', kind: '主线', parent: '', map_item: '', holder: '',
      progress: { done: plan.filter((item) => item.done).length, total: plan.length, current_idx: open ? open.idx : null },
      plan, log, discussion_log_count: 0, asks: [], branches: [], orders: [],
    };
  };
  seed('small-thread', 2, 3);
  seed('large-thread', 40, 300);
  const home = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (chunk) => { raw += chunk; });
    req.on('end', () => {
      const [, , , encodedName, action] = new URL(req.url, 'http://fixture').pathname.split('/');
      const name = decodeURIComponent(encodedName || '');
      const reply = (status, body) => {
        res.writeHead(status, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(body));
      };
      if (!threads.has(name)) return reply(404, { error: 'not_found' });
      if (req.method === 'GET' && !action) return reply(200, serverThread(name));
      if (req.method !== 'POST' || action !== 'log') return reply(404, { error: 'not_found' });
      const body = JSON.parse(raw);
      const { plan, log } = threads.get(name);
      log.push({ date: '2026-11-30 00:10', who: body.who, what: body.what });
      const item = plan.find((entry) => entry.idx === body.check);
      if (item) item.done = true;
      return reply(201, { ok: true, data: serverThread(name), hint: null, plan_idx: item ? item.idx : null });
    });
  });
  await new Promise((resolve) => home.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => home.close(resolve)));
  const homeUrl = `http://127.0.0.1:${home.address().port}`;
  const agentsFile = path.join(dir, 'agents.json');
  const roster = [
    { id: 'window-a', workspace: 'seat', transport: 'terminal', terminal: { adapter: 'none' }, repos: ['server'],
      homeIdentity: { id: 'fixture-mouse', aliases: [] } },
  ];
  const workspaces = [{ id: 'seat', displayName: '席位', workDir: dir, homeIdentity: { id: 'fixture-mouse', aliases: [] } }];
  fs.writeFileSync(agentsFile, JSON.stringify({ agents: roster }));
  const agents = roster.map((agent) => normalizeAgent(agent, workspaces));
  const config = {
    host: '127.0.0.1', port: 0, dbPath: path.join(dir, 'test.db'),
    archivePath: path.join(dir, 'archive.jsonl'), projectsDir: path.join(dir, 'projects'),
    projectDiscoveryFile: path.join(dir, 'project-discovery.json'),
    tokenFile, crewMcp: { url: 'unused-in-server-test', tokenFile }, projects: [],
    nudge: { enabled: false }, delivery: {}, contextWatch: { enabled: false },
    notify: { type: 'none' }, remoteBridge: { enabled: false },
    homeBridge: { privateUrl: homeUrl, publicUrl: homeUrl, tokenFile: homeTokenFile, humanField: 'pending_owner' },
    workspaces,
  };
  const ctx = build({ config, agents, roster, agentsFile });
  t.after(() => {
    ctx.homeBridge?.destroy();
    ctx.meetings.detach();
    ctx.projectDocuments.detach();
    ctx.hub.detach();
    ctx.dispatcher.detach();
    ctx.manager.destroyAll();
    return ctx.store.close();
  });
  const base = await listen(t, ctx.app);
  const client = await clientFor(t, base, 'window-a', ctx.scopedTokens.create('window-a'));
  const write = (args) => client.callTool({ name: 'thread_log', arguments: args });

  assert.ok(JSON.stringify(serverThread('large-thread')).length > 10000, 'the server home answers with the whole thread');
  const small = await write({ name: 'small-thread', what: 'the line just written', no_plan_change: true });
  const large = await write({ name: 'large-thread', what: 'the line just written', no_plan_change: true });
  assert.equal(large.isError, undefined, JSON.stringify(large.content));
  assert.deepEqual(payload(large), { ok: true, hint: null, plan_idx: null, data: {
    name: 'large-thread', status: 'building', owner: 'fixture-mouse', next: 'write one line',
    progress: { done: 0, total: 40, current_idx: 1 }, log_count: 301,
    last_log: { id: null, at: '2026-11-30 00:10', who: 'fixture-mouse', what: 'the line just written' },
    more: '全文用 thread_show',
  } });
  assert.ok(Math.abs(large.content[0].text.length - small.content[0].text.length) <= 10,
    `receipt grew with the thread: ${small.content[0].text.length} -> ${large.content[0].text.length}`);

  const checked = payload(await write({ name: 'large-thread', what: 'step 3 landed', check: 3, evidence: 'commit abc123' }));
  assert.equal(checked.plan_idx, 3);
  assert.deepEqual(checked.data.plan_item, { n: 3, done: true, text: 'step 03 of the plan' });
  assert.deepEqual(checked.data.last_log, { id: null, at: '2026-11-30 00:10', who: 'fixture-mouse', what: 'step 3 landed' });
  assert.equal(checked.data.log_count, 302);
  assert.equal(checked.data.plan, undefined);
});

test('a side window signs thread writes as its workspace mouse', async (t) => {
  const calls = [];
  const app = express();
  app.use(express.json());
  app.use('/api', (req, _res, next) => { calls.push({ method: req.method, path: req.path, body: req.body }); next(); });
  app.post('/api/threads', (req, res) => res.json({ ok: true, data: { name: req.body.name } }));
  app.post('/api/threads/:name/log', (req, res) => res.json({ ok: true, data: {} }));
  const manager = {
    get: (id) => id === 'window-a-side'
      ? { workspace: 'seat-a', workspaceIdentity: { id: 'mouse-a' }, side: {} } : null,
  };
  app.use(createCrewMcpRouter({ requireToken, manager }));
  const base = await listen(t, app);
  const client = await clientFor(t, base, 'window-a-side');

  const created = await client.callTool({ name: 'thread_new', arguments: { name: 'Branch work' } });
  assert.equal(created.isError, undefined);
  const logged = await client.callTool({ name: 'thread_log', arguments: { name: 'Branch work', what: 'progress' } });
  assert.equal(logged.isError, undefined);
  assert.equal(calls[0].body.owner, 'mouse-a');
  assert.equal(calls[1].body.who, 'mouse-a');

  calls.length = 0;
  const parentClient = await clientFor(t, base, 'window-a');
  await parentClient.callTool({ name: 'thread_log', arguments: { name: 'Branch work', what: 'main' } });
  assert.equal(calls[0].body.who, 'window-a', 'a parent without a side record still signs itself');
});

// The real scoped-token chain (B1): a side window's thread_* calls must
// cross the real requireToken guard, not just reach a stubbed API. Order
// tools already did; thread tools used to be refused with 403.
test('side window thread writes pass the real scoped-token guard signed as the workspace mouse', async (t) => {
  const roster = new Map([
    ['parent-a', { id: 'parent-a', workspaceIdentity: { id: 'mouse-a' } }],
    ['side-a', { id: 'side-a', workspaceIdentity: { id: 'mouse-a' }, side: {} }],
  ]);
  const registry = new ScopedTokenRegistry({ parentOf: (id) => roster.get(id)?.workspaceIdentity?.id });
  const guard = createRequireToken({ loadToken: () => 'isolated-server-token', scopedTokens: registry });
  const gate = (req, res, next) => { if (guard(req, res, req.path)) next(); };

  const reached = [];
  const app = express();
  app.use(express.json());
  for (const p of ['/api/threads', '/api/threads/:name/log', '/api/threads/:name',
    '/api/threads/:name/plan/:n/check', '/api/threads/:name/plan/:n/uncheck',
    '/api/threads/:name/plan', '/api/threads/:name/finish', '/api/threads/:name/archive',
    '/api/threads/:name/asks', '/api/asks/:id/close', '/api/thread-watches',
    '/api/thread-watches/:thread', '/api/orders/:id/accept',
    '/api/meeting-requests', '/api/agents/status']) {
    app.all(p, gate, (req, res) => {
      reached.push({ method: req.method, path: req.path, identity: req.mousecrewAuth?.agent, body: req.body });
      res.json({ ok: true, data: {} });
    });
  }
  app.get('/api/threads', gate, (_req, res) => res.json({ threads: [] }));
  app.get('/api/threads/:name', gate, (_req, res) => res.json({ name: 'x' }));
  app.get('/api/orders/:id', gate, (_req, res) => res.json({ id: 'x', status: 'assigned' }));
  app.use(createCrewMcpRouter({
    requireToken: gate, scopedTokens: registry, manager: { get: (id) => roster.get(id) },
  }));
  const base = await listen(t, app);

  const sideToken = registry.create('side-a');
  const side = await clientFor(t, base, 'side-a', sideToken);
  for (const [name, args] of [
    ['thread_log', { name: 'Main', what: 'ORD-1 lesson', no_plan_change: true }],
    ['thread_new', { name: 'Example' }],
    ['thread_set', { name: 'Main', field: 'next', value: 'carry on' }],
    ['thread_plan', { name: 'Main', text: 'step one' }],
    ['thread_plan', { name: 'Main', text: 're-step' }],
    ['thread_uncheck', { name: 'Main', n: 1 }],
    ['thread_finish', { name: 'Main', snapshot: 'done' }],
    ['thread_archive', { name: 'Main', why: 'over' }],
    ['thread_watch', { name: 'Main', waiting_for: 'a result', fire_at: '2026-11-02T08:00:00+08:00' }],
    ['thread_unwatch', { name: 'Main' }],
    ['thread_ask', { name: 'Main', text: 'decide?' }],
    ['thread_close', { id: 'ASK-1', decision: 'yes' }],
    ['thread_list', {}],
    ['thread_show', { name: 'Main' }],
    ['order_accept', { id: 'ORD-1' }],
    ['meeting_request', { topic: 'T', members: ['side-a'] }],
    ['status', {}],
  ]) {
    const result = await side.callTool({ name, arguments: args });
    assert.equal(result.isError, undefined, `${name} must cross the scoped guard: ${result.content?.[0]?.text}`);
  }

  // Every write carried the workspace mouse identity through the real guard…
  const threadWrites = reached.filter((r) => r.path.startsWith('/api/threads')
    || r.path.startsWith('/api/asks') || r.path.startsWith('/api/thread-watches'));
  assert.ok(threadWrites.length >= 12, `thread calls reached the guard: ${reached.length}`);
  for (const r of threadWrites) {
    assert.equal(r.identity, 'mouse-a', `${r.method} ${r.path} must authenticate as the workspace mouse`);
  }
  assert.equal(reached.find((r) => r.path === '/api/threads').body.owner, 'mouse-a');
  assert.equal(reached.find((r) => r.path === '/api/threads/Main/log').body.who, 'mouse-a');
  assert.equal(reached.find((r) => r.path === '/api/thread-watches' && r.method === 'POST').body.owner, 'mouse-a');
  assert.equal(reached.find((r) => r.path === '/api/orders/ORD-1/accept').identity, 'mouse-a');
  // …while meetings and status still speak as the side itself.
  assert.equal(reached.find((r) => r.path === '/api/meeting-requests').identity, 'side-a');
  assert.equal(reached.find((r) => r.path === '/api/agents/status').identity, 'side-a');

  reached.length = 0;
  const parent = await clientFor(t, base, 'parent-a', registry.create('parent-a'));
  const logged = await parent.callTool({ name: 'thread_log', arguments: { name: 'Main', what: 'main' } });
  assert.equal(logged.isError, undefined);
  const watched = await parent.callTool({ name: 'thread_watch', arguments: {
    name: 'Main', waiting_for: 'main result', fire_at: '2026-11-03T08:00:00+08:00',
  } });
  assert.equal(watched.isError, undefined);
  const unwatched = await parent.callTool({ name: 'thread_unwatch', arguments: { name: 'Main' } });
  assert.equal(unwatched.isError, undefined);
  assert.equal(reached[0].identity, 'mouse-a', 'a main window signs the same workspace mouse');
  assert.equal(reached.find((r) => r.path === '/api/thread-watches' && r.method === 'POST').body.owner, 'mouse-a');
});

// A real backend (build) with one mouse, a main and a side window, and two private
// threads it owns: crew tools reach the real watch routes through the real MCP.
async function realWatchBackend(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mousecrew-crew-watch-store-'));
  cleanupDirs.push(dir);
  const tokenFile = path.join(dir, 'auth.json');
  const agentsFile = path.join(dir, 'agents.json');
  fs.writeFileSync(tokenFile, JSON.stringify({ token: TOKEN }), { mode: 0o600 });
  const workspaces = [{
    id: 'seat', displayName: 'Mouse', workDir: path.join(dir, 'seat'),
    homeIdentity: { id: 'mouse-a', name: '甲', aliases: ['小甲'] },
  }];
  const roster = [
    { id: 'main-a', workspace: 'seat', displayName: 'Main', transport: 'terminal', terminal: { adapter: 'none' } },
    { id: 'side-a', workspace: 'seat', displayName: 'Side', transport: 'terminal', terminal: { adapter: 'none' },
      side: { parent: 'main-a', parentThread: 'Main line', branch: 'Side line', collected: false } },
  ];
  fs.writeFileSync(agentsFile, JSON.stringify({ workspaces, agents: roster }));
  const config = {
    host: '127.0.0.1', port: 0, dbPath: path.join(dir, 'test.db'),
    archivePath: path.join(dir, 'archive.jsonl'), projectsDir: path.join(dir, 'projects'),
    projectDiscoveryFile: path.join(dir, 'project-discovery.json'), tokenFile,
    crewMcp: { url: 'unused-in-server-test', tokenFile }, projects: [], workspaces,
    nudge: { enabled: false }, delivery: {}, contextWatch: { enabled: false },
    notify: { type: 'none' }, remoteBridge: { enabled: false },
  };
  const agents = roster.map(row => normalizeAgent(row, workspaces));
  let ctx = null;
  t.after(() => {
    if (!ctx) return;
    ctx.threadWatcher?.stop();
    ctx.lifetick?.stop();
    ctx.meetings.detach();
    ctx.projectDocuments.detach();
    ctx.hub.detach();
    ctx.dispatcher.detach();
    ctx.manager.destroyAll();
    return ctx.store.close();
  });
  ctx = build({ config, agents, roster, agentsFile });
  for (const name of ['Main line', 'Side line']) {
    ctx.store.thread.create.run(name, 'mouse-a', 'doing', 'private', '', '', '', null, '', '', null, '');
  }
  const base = await listen(t, ctx.app);
  const headers = (agent) => ({ Authorization: `Bearer ${TOKEN}`, 'X-Mousecrew-Agent': agent });
  return { ctx, base, headers };
}

test('main and side watch tools persist the mouse owner through the real MCP and watch routes', async (t) => {
  const { ctx, base, headers } = await realWatchBackend(t);
  for (const [agent, name] of [['main-a', 'Main line'], ['side-a', 'Side line']]) {
    const client = await clientFor(t, base, agent, ctx.scopedTokens.create(agent));
    const watched = await client.callTool({ name: 'thread_watch', arguments: {
      name, waiting_for: `${name} result`, fire_at: '2099-11-03T08:00:00+08:00',
    } });
    assert.equal(watched.isError, undefined, watched.content?.[0]?.text);
    const whole = await fetch(`${base}/api/thread-watches`, { headers: headers(agent) });
    assert.equal(whole.status, 400);
    assert.equal((await whole.json()).code, 'watches_needs_view');
    const read = await fetch(`${base}/api/thread-watches?open=1`, { headers: headers(agent) });
    assert.equal(read.status, 200);
    assert.equal((await read.json()).find((row) => row.thread === name).owner, 'mouse-a');
    assert.equal(ctx.watchStore.list().find((row) => row.thread === name && ['active', 'firing'].includes(row.state)).owner, 'mouse-a');
    const unwatched = await client.callTool({ name: 'thread_unwatch', arguments: { name } });
    assert.equal(unwatched.isError, undefined, unwatched.content?.[0]?.text);
    assert.equal(ctx.watchStore.list().some((row) => row.thread === name && ['active', 'firing'].includes(row.state)), false);
  }
});

test('thread_watch onto a thread that already has a reminder: the tool text names that reminder', async (t) => {
  const { ctx, base } = await realWatchBackend(t);
  const client = await clientFor(t, base, 'side-a', ctx.scopedTokens.create('side-a'));
  const watch = () => client.callTool({ name: 'thread_watch', arguments: {
    name: 'Side line', waiting_for: 'Side line result', fire_at: '2099-11-03T08:00:00+08:00',
  } });
  const first = await watch();
  assert.equal(first.isError, undefined, first.content?.[0]?.text);
  const firstId = JSON.parse(first.content[0].text).id;
  const again = await watch();
  assert.equal(again.isError, true);
  const text = again.content[0].text;
  const open = ctx.watchStore.list().find((row) => row.thread === 'Side line' && ['active', 'firing'].includes(row.state));
  assert.equal(open.id, firstId);
  assert.match(text, /watch_exists/);
  assert.ok(text.includes(`#${open.id}`), `the tool text names reminder #${open.id}: ${text}`);
  assert.match(text, /先 thread_unwatch/);
  assert.equal(ctx.watchStore.list().filter((row) => row.thread === 'Side line').length, 1, 'no second row was written');
});

test('handoff fork tokens activate before main and side thread logs, then revoke cleanly', async (t) => {
  const roster = new Map([
    ['main-a', { id: 'main-a', workspace: 'seat-a', workspaceIdentity: { id: 'mouse-a' } }],
    ['side-a', { id: 'side-a', workspace: 'seat-a', workspaceIdentity: { id: 'mouse-a' }, side: {} }],
  ]);
  const registry = new ScopedTokenRegistry({
    parentOf: (id) => roster.get(id)?.workspaceIdentity?.id || null,
  });
  const guard = createRequireToken({ loadToken: () => TOKEN, scopedTokens: registry });
  const gate = (req, res, next) => { if (guard(req, res, req.path)) next(); };
  const logs = [];
  const app = express();
  app.use(express.json());
  app.post('/api/threads/:name/log', gate, (req, res) => {
    logs.push({ who: req.body.who, what: req.body.what, noPlanChange: req.body.no_plan_change });
    res.json({ ok: true, data: { name: req.params.name, log: [...logs] } });
  });
  app.get('/api/threads/:name', gate, (req, res) => {
    res.json({ name: req.params.name, log: [...logs] });
  });
  app.use(createCrewMcpRouter({
    requireToken: gate, scopedTokens: registry, manager: { get: (id) => roster.get(id) },
  }));
  const base = await listen(t, app);

  const mainToken = registry.create('main-a', { active: false });
  const sideToken = registry.create('side-a', { active: false });
  assert.equal(registry.authenticate(mainToken), null);
  assert.equal(registry.authenticate(sideToken), null);
  assert.equal(registry.activate(mainToken), true);
  assert.equal(registry.activate(sideToken), true);
  const main = await clientFor(t, base, 'main-a', mainToken);
  const side = await clientFor(t, base, 'side-a', sideToken);

  for (const [client, what] of [[main, 'main fork'], [side, 'side fork']]) {
    const result = await client.callTool({
      name: 'thread_log',
      arguments: { name: 'Handoff', what, no_plan_change: true },
    });
    assert.equal(result.isError, undefined, result.content?.[0]?.text);
  }
  const shown = await main.callTool({ name: 'thread_show', arguments: { name: 'Handoff' } });
  assert.equal(shown.isError, undefined, shown.content?.[0]?.text);
  assert.deepEqual(JSON.parse(shown.content[0].text).log, [
    { who: 'mouse-a', what: 'main fork', noPlanChange: true },
    { who: 'mouse-a', what: 'side fork', noPlanChange: true },
  ]);

  assert.equal(registry.revoke(sideToken), true);
  const before = logs.length;
  let refused = false;
  try {
    const result = await side.callTool({
      name: 'thread_log', arguments: { name: 'Handoff', what: 'after revoke', no_plan_change: true },
    });
    refused = result.isError === true;
  } catch {
    refused = true;
  }
  assert.equal(refused, true);
  assert.equal(logs.length, before);
});

test('project tools forward to the project gate and pass its verdicts back verbatim', async (t) => {
  const calls = [];
  const callIdentities = [];
  const app = express();
  app.use(express.json());
  app.use('/api', (req, _res, next) => {
    const path = req.baseUrl + req.path;
    calls.push({ method: req.method, path, body: req.body });
    callIdentities.push({ path, agent: req.get('X-Mousecrew-Agent') });
    next();
  });
  const project = { id: 'p1', name: 'Demo', prefix: 'DM', folder: 'Demo', description: '', archived: false, repos: [] };
  app.get('/api/projects', (_req, res) => res.json([project]));
  app.post('/api/projects', (req, res) => {
    if (req.body.name === 'Taken') {
      return res.status(409).json({
        error: 'name_taken', detail: 'project name "Taken" is already in use',
      });
    }
    if (req.body.prefix === 'DMX') {
      return res.status(409).json({
        error: 'prefix_taken', detail: 'project prefix "DMX" is already in use', suggestion: 'DMB',
      });
    }
    if (req.body.prefix === 'bad!') {
      return res.status(400).json({
        error: 'invalid_prefix', detail: 'prefix must contain 2-5 uppercase letters',
      });
    }
    if (req.body.name === '') {
      return res.status(400).json({
        error: 'invalid_project_document', detail: 'project name is empty after cleaning',
      });
    }
    if (req.body.folder === '') {
      return res.status(400).json({
        error: 'invalid_project_folder', detail: 'folder must be one path segment',
      });
    }
    if (req.body.repo === '') {
      return res.status(400).json({
        error: 'invalid_repo', detail: 'repository path must be a non-empty string',
      });
    }
    return res.status(201).json({ ...project, ...req.body });
  });
  app.post('/api/projects/:id/repos', (req, res) => {
    if (req.params.id === 'archived') {
      return res.status(409).json({
        error: 'project_archived', code: 'project_archived', detail: 'project "archived" is archived',
      });
    }
    return res.json({ ...project, id: req.params.id, repos: [req.body.path] });
  });
  app.post('/api/threads', (req, res) => {
    if (req.body.name === 'Thread collision') {
      return res.status(409).json({ error: 'thread_exists' });
    }
    return res.json({ ok: true, data: { ...req.body, status: 'discussing' }, hint: 'route hint' });
  });
  const manager = {
    get: (id) => id === 'window-a'
      ? { id, workspace: 'seat', workspaceIdentity: { id: 'mouse-a' } }
      : null,
  };
  app.use(createCrewMcpRouter({ requireToken, manager }));
  const base = await listen(t, app);
  const client = await clientFor(t, base, 'window-a');

  const listed = await client.callTool({ name: 'project_list', arguments: {} });
  assert.equal(listed.isError, undefined);
  assert.deepEqual(JSON.parse(listed.content[0].text), [project]);
  assert.deepEqual(calls.at(-1), { method: 'GET', path: '/api/projects', body: {} });

  calls.length = 0;
  const created = await client.callTool({
    name: 'project_create',
    arguments: { name: 'Demo', prefix: 'DM', folder: 'Demo', description: 'd', repo: '/repo' },
  });
  assert.equal(created.isError, undefined);
  assert.deepEqual(calls.find(call => call.path === '/api/projects'), {
    method: 'POST', path: '/api/projects',
    body: { name: 'Demo', prefix: 'DM', folder: 'Demo', description: 'd', repo: '/repo' },
  });
  assert.deepEqual(calls.find(call => call.path === '/api/threads'), {
    method: 'POST', path: '/api/threads',
    body: { name: 'Demo', owner: 'mouse-a', goal: 'd', next: '', space: 'public', project: 'p1', kind: 'main' },
  });
  assert.equal(callIdentities.find(call => call.path === '/api/projects').agent, 'window-a');
  assert.equal(callIdentities.find(call => call.path === '/api/threads').agent, 'mouse-a');
  assert.equal(payload(created).thread, 'Demo');
  assert.equal(payload(created).hint, HINTS.project_created);

  calls.length = 0;
  const attached = await client.callTool({
    name: 'project_add_repo', arguments: { project: 'p1', repo: '/repo' },
  });
  assert.equal(attached.isError, undefined);
  assert.deepEqual(payload(attached).repos, ['/repo']);
  assert.deepEqual(calls, [{
    method: 'POST', path: '/api/projects/p1/repos', body: { path: '/repo' },
  }]);
  assert.equal(callIdentities.at(-1).agent, 'window-a');

  calls.length = 0;
  const archived = await client.callTool({
    name: 'project_add_repo', arguments: { project: 'archived', repo: '/repo' },
  });
  assert.equal(archived.isError, true);
  assert.deepEqual(JSON.parse(archived.content[0].text), {
    error: 'project_archived', code: 'project_archived', detail: 'project "archived" is archived',
  });
  assert.deepEqual(calls, [{
    method: 'POST', path: '/api/projects/archived/repos', body: { path: '/repo' },
  }]);

  calls.length = 0;
  const bare = await client.callTool({ name: 'project_create', arguments: { name: 'Bare' } });
  assert.equal(bare.isError, undefined);
  assert.deepEqual(calls.find(call => call.path === '/api/projects').body, { name: 'Bare' },
    'omitted options stay omitted for the gate');
  assert.equal(calls.find(call => call.path === '/api/threads').body.goal, '');

  calls.length = 0;
  const stranded = await client.callTool({ name: 'project_create', arguments: { name: 'Thread collision' } });
  assert.equal(stranded.isError, undefined, 'a created project is not turned into a tool failure');
  assert.equal(payload(stranded).name, 'Thread collision');
  assert.equal(payload(stranded).thread, null);
  assert.equal(payload(stranded).thread_error.error, 'thread_exists');
  assert.match(payload(stranded).hint, /already exists/);
  assert.match(payload(stranded).hint, /thread_new/);
  assert.match(payload(stranded).hint, /project/);

  calls.length = 0;
  const conflict = await client.callTool({ name: 'project_create', arguments: { name: 'Taken' } });
  assert.equal(conflict.isError, true);
  assert.deepEqual(JSON.parse(conflict.content[0].text), {
    error: 'name_taken', detail: 'project name "Taken" is already in use',
  });
  assert.deepEqual(calls.map(call => call.path), ['/api/projects'], 'a failed project creates no thread request');

  calls.length = 0;
  const suggested = await client.callTool({ name: 'project_create', arguments: { name: 'Demo', prefix: 'DMX' } });
  assert.equal(suggested.isError, true);
  assert.deepEqual(JSON.parse(suggested.content[0].text).suggestion, 'DMB');
  assert.deepEqual(calls.map(call => call.path), ['/api/projects']);

  // The MCP layer must not pre-validate the prefix: a malformed one still
  // reaches the gate and returns its 400 verbatim.
  calls.length = 0;
  const invalid = await client.callTool({ name: 'project_create', arguments: { name: 'Demo', prefix: 'bad!' } });
  assert.equal(invalid.isError, true);
  assert.deepEqual(JSON.parse(invalid.content[0].text), {
    error: 'invalid_prefix', detail: 'prefix must contain 2-5 uppercase letters',
  });
  assert.deepEqual(calls.map(call => call.path), ['/api/projects']);

  // Same class: empty value fields reach the gate and get its 400 back verbatim.
  const gate400 = [
    [{ name: '' }, 'invalid_project_document'],
    [{ name: 'Demo', folder: '' }, 'invalid_project_folder'],
    [{ name: 'Demo', repo: '' }, 'invalid_repo'],
  ];
  for (const [args, code] of gate400) {
    calls.length = 0;
    const res = await client.callTool({ name: 'project_create', arguments: args });
    assert.equal(res.isError, true, `expected gate error for ${JSON.stringify(args)}`);
    assert.equal(JSON.parse(res.content[0].text).error, code);
    assert.deepEqual(calls.map(call => call.path), ['/api/projects']);
  }
});

test('scoped tokens create projects and attach repositories through real auth; other project writes stay 403', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mousecrew-crew-projects-'));
  cleanupDirs.push(dir);
  const tokenFile = path.join(dir, 'auth.json');
  const agentsFile = path.join(dir, 'agents.json');
  fs.writeFileSync(tokenFile, JSON.stringify({ token: TOKEN }), { mode: 0o600 });
  const workspaces = [{
    id: 'seat', displayName: 'Seat', workDir: dir,
    homeIdentity: { id: 'mouse-a', aliases: [] },
  }];
  const roster = [
    { id: 'window-a', workspace: 'seat', transport: 'terminal', terminal: { adapter: 'none' }, repos: ['server'] },
    { id: 'side-a', workspace: 'seat', transport: 'terminal', terminal: { adapter: 'none' }, repos: ['server'],
      side: { parent: 'window-a', branch: 'b', parentThread: 't' } },
  ];
  fs.writeFileSync(agentsFile, JSON.stringify({ workspaces, agents: roster }));
  const agents = roster.map(row => normalizeAgent(row, workspaces));
  const config = {
    host: '127.0.0.1', port: 0, dbPath: path.join(dir, 'test.db'),
    archivePath: path.join(dir, 'archive.jsonl'), projectsDir: path.join(dir, 'projects'),
    projectDiscoveryFile: path.join(dir, 'project-discovery.json'),
    tokenFile, crewMcp: { url: 'unused-in-server-test', tokenFile }, projects: [],
    nudge: { enabled: false }, delivery: {}, contextWatch: { enabled: false },
    notify: { type: 'none' }, remoteBridge: { enabled: false }, workspaces,
  };
  const ctx = build({ config, agents, roster, agentsFile });
  t.after(() => {
    ctx.meetings.detach();
    ctx.projectDocuments.detach();
    ctx.hub.detach();
    ctx.dispatcher.detach();
    ctx.manager.destroyAll();
    return ctx.store.close();
  });
  const base = await listen(t, ctx.app);

  for (const agent of ['window-a', 'side-a']) {
    const procToken = ctx.scopedTokens.create(agent);
    const client = await clientFor(t, base, agent, procToken);
    const name = `Demo ${agent}`;
    const description = `made by ${agent}`;
    const created = await client.callTool({
      name: 'project_create', arguments: { name, description },
    });
    assert.equal(created.isError, undefined,
      `${agent} must reach project and thread writes: ${created.content?.[0]?.text}`);
    assert.equal(payload(created).thread, name);
    assert.equal(payload(created).hint, HINTS.project_created);
    const project = ctx.store.db.prepare('SELECT * FROM projects WHERE id = ?').get(payload(created).id);
    assert.equal(project.name, name, `${agent} project is in the registry`);
    const thread = ctx.store.thread.get.get(name);
    assert.equal(thread.owner, 'mouse-a', `${agent} creates the thread as its workspace mouse`);
    assert.equal(thread.project, payload(created).id);
    assert.equal(thread.status, 'discussing');
    assert.equal(thread.space, 'public');
    assert.equal(thread.kind, 'main');
    assert.equal(thread.goal, description);

    const repo = path.join(dir, `repo-${agent}`);
    fs.mkdirSync(repo);
    await run('git', ['init', '-q', repo]);
    const attached = await client.callTool({
      name: 'project_add_repo', arguments: { project: payload(created).id, repo },
    });
    assert.equal(attached.isError, undefined,
      `${agent} must attach through real auth: ${attached.content?.[0]?.text}`);
    assert.deepEqual(payload(attached).repos, [fs.realpathSync(repo)]);
    const saved = ctx.store.db.prepare(
      'SELECT path FROM project_repos WHERE project_id = ?',
    ).get(payload(created).id);
    assert.equal(saved.path, fs.realpathSync(repo), `${agent} attachment is in the registry`);

    const listed = await client.callTool({ name: 'project_list', arguments: {} });
    assert.equal(listed.isError, undefined, `${agent} must reach GET /api/projects`);
    const projects = JSON.parse(listed.content[0].text);
    const listedProject = projects.find(row => row.name === name);
    assert.ok(listedProject, `${agent} sees its project: ${projects.map(row => row.name)}`);
    assert.deepEqual(listedProject.repos, [fs.realpathSync(repo)]);

    const noProject = await client.callTool({
      name: 'thread_new', arguments: { name: `No project ${agent}` },
    });
    assert.equal(noProject.isError, undefined,
      `${agent} opens a project-less main through the real MCP door: ${noProject.content?.[0]?.text}`);
    assert.equal(ctx.store.thread.get.get(`No project ${agent}`).status, 'discussing');
    assert.equal(ctx.store.thread.get.get(`No project ${agent}`).project, '');
    const withProject = await client.callTool({
      name: 'thread_new', arguments: { name: `Project thread ${agent}`, project: payload(created).id },
    });
    assert.equal(withProject.isError, undefined, `${agent} creates with a project`);
    assert.equal(ctx.store.thread.get.get(`Project thread ${agent}`).owner, 'mouse-a');
  }

  const headers = (token, agent) => ({
    Authorization: `Bearer ${token}`,
    'Content-Type': 'application/json',
    ...(agent ? { 'X-Mousecrew-Agent': agent } : {}),
  });
  const collisionName = 'Thread collision persisted';
  const collisionProject = ctx.projectRegistry.records(false)[0].id;
  const existing = await fetch(`${base}/api/threads`, {
    method: 'POST', headers: headers(TOKEN), body: JSON.stringify({
      name: collisionName, owner: 'original-owner', goal: 'keep me', next: 'still here',
      kind: 'main', project: collisionProject,
    }),
  });
  assert.equal(existing.status, 200);
  const collisionClient = await clientFor(t, base, 'window-a', ctx.scopedTokens.create('window-a'));
  const stranded = await collisionClient.callTool({
    name: 'project_create', arguments: { name: collisionName },
  });
  assert.equal(stranded.isError, undefined, 'the project stays successful after the thread collision');
  assert.equal(payload(stranded).thread, null);
  assert.equal(payload(stranded).thread_error.error, 'thread_exists');
  assert.equal(ctx.store.db.prepare('SELECT name FROM projects WHERE id = ?').get(payload(stranded).id).name,
    collisionName, 'the project remains in the registry');
  assert.deepEqual(
    { owner: ctx.store.thread.get.get(collisionName).owner, goal: ctx.store.thread.get.get(collisionName).goal,
      next: ctx.store.thread.get.get(collisionName).next },
    { owner: 'original-owner', goal: 'keep me', next: 'still here' },
    'the existing thread was not changed',
  );
  assert.match(payload(stranded).hint, /thread_new/);
  assert.match(payload(stranded).hint, /project/);

  const scoped = ctx.scopedTokens.create('window-a');
  const list = await fetch(`${base}/api/projects`, { headers: headers(scoped, 'window-a') });
  assert.equal(list.status, 200);
  const rows = await list.json();
  const target = rows.find(row => row.name === 'Demo window-a');
  assert.ok(target, 'direct GET sees the created project');

  const mapResponse = await fetch(`${base}/api/maps`, {
    method: 'POST', headers: headers(TOKEN), body: JSON.stringify({ project: target.id, text: 'CLI leaf' }),
  });
  assert.equal(mapResponse.status, 200);
  const mapItem = (await mapResponse.json()).data;
  const cli = path.resolve(__dirname, '../bin/mousecrew.js');
  const cliEnv = { ...process.env, MOUSECREW_URL: base, MOUSECREW_TOKEN: TOKEN };
  for (const [name, value] of [
    ['CLI missing map value', undefined],
    ['CLI invalid map text', 'not-a-number'],
    ['CLI infinite map', 'Infinity'],
    ['CLI zero map', '0'],
    ['CLI negative map', '-1'],
    ['CLI fractional map', '1.5'],
  ]) {
    const args = [cli, 'thread', 'new', name, '--owner', 'audit', '--project', target.id, '--map-item'];
    if (value !== undefined) args.push(value);
    await assert.rejects(
      run(process.execPath, args, { env: cliEnv }),
      (error) => {
        assert.notEqual(error.code, 0);
        assert.match(error.stderr, /^bad_map_item: map_item must be a positive integer/m);
        return true;
      },
    );
    assert.equal(ctx.store.thread.get.get(name), undefined,
      `${name} does not create a thread`);
  }
  await run(process.execPath, [cli, 'thread', 'new', 'CLI valid map', '--owner', 'audit',
    '--project', target.id, '--map-item', String(mapItem.id)], { env: cliEnv });
  assert.equal(ctx.store.thread.get.get('CLI valid map').map_item, mapItem.id,
    'a valid CLI map item reaches the authoritative gate and persists');
  await run(process.execPath, [cli, 'thread', 'new', 'CLI no map', '--owner', 'audit',
    '--project', target.id], { env: cliEnv });
  assert.equal(ctx.store.thread.get.get('CLI no map').map_item, null,
    'omitting the CLI map item stays optional');

  for (const [method, route, body] of [
    ['PATCH', `/api/projects/${target.id}`, { name: 'Renamed' }],
    ['POST', `/api/projects/${target.id}/archive`, { archived: true }],
    ['DELETE', `/api/projects/${target.id}/repos`, { path: '/tmp/x' }],
  ]) {
    const response = await fetch(`${base}${route}`, {
      method, headers: headers(scoped, 'window-a'), body: JSON.stringify(body),
    });
    assert.equal(response.status, 403, `${method} ${route}`);
  }

  await fetch(`${base}/api/projects/${target.id}/archive`, {
    method: 'POST', headers: headers(TOKEN), body: JSON.stringify({ archived: true }),
  });
  const client = await clientFor(t, base, 'window-a', ctx.scopedTokens.create('window-a'));
  const archivedRepo = path.join(dir, 'repo-archived');
  fs.mkdirSync(archivedRepo);
  await run('git', ['init', '-q', archivedRepo]);
  const beforeArchivedAttach = ctx.store.db.prepare('SELECT COUNT(*) n FROM project_repos').get().n;
  const archivedAttach = await client.callTool({
    name: 'project_add_repo', arguments: { project: target.id, repo: archivedRepo },
  });
  assert.equal(archivedAttach.isError, true);
  assert.equal(JSON.parse(archivedAttach.content[0].text).error, 'project_archived');
  assert.equal(ctx.store.db.prepare('SELECT COUNT(*) n FROM project_repos').get().n, beforeArchivedAttach,
    'an archived project gains no repository row');
  const listed = await client.callTool({ name: 'project_list', arguments: {} });
  assert.ok(!JSON.parse(listed.content[0].text).some(row => row.id === target.id),
    'archived projects stay out of project_list');
});

test('scoped tokens create a project with its repository through real auth; bad repo paths stay out', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mousecrew-crew-create-repo-'));
  cleanupDirs.push(dir);
  const tokenFile = path.join(dir, 'auth.json');
  const agentsFile = path.join(dir, 'agents.json');
  fs.writeFileSync(tokenFile, JSON.stringify({ token: TOKEN }), { mode: 0o600 });
  const workspaces = [{
    id: 'seat', displayName: 'Seat', workDir: dir,
    homeIdentity: { id: 'mouse-a', aliases: [] },
  }];
  const roster = [
    { id: 'window-a', workspace: 'seat', transport: 'terminal', terminal: { adapter: 'none' }, repos: ['server'] },
    { id: 'side-a', workspace: 'seat', transport: 'terminal', terminal: { adapter: 'none' }, repos: ['server'],
      side: { parent: 'window-a', branch: 'b', parentThread: 't' } },
  ];
  fs.writeFileSync(agentsFile, JSON.stringify({ workspaces, agents: roster }));
  const agents = roster.map(row => normalizeAgent(row, workspaces));
  const config = {
    host: '127.0.0.1', port: 0, dbPath: path.join(dir, 'test.db'),
    archivePath: path.join(dir, 'archive.jsonl'), projectsDir: path.join(dir, 'projects'),
    projectDiscoveryFile: path.join(dir, 'project-discovery.json'),
    tokenFile, crewMcp: { url: 'unused-in-server-test', tokenFile }, projects: [],
    nudge: { enabled: false }, delivery: {}, contextWatch: { enabled: false },
    notify: { type: 'none' }, remoteBridge: { enabled: false }, workspaces,
  };
  const ctx = build({ config, agents, roster, agentsFile });
  t.after(() => {
    ctx.meetings.detach();
    ctx.projectDocuments.detach();
    ctx.hub.detach();
    ctx.dispatcher.detach();
    ctx.manager.destroyAll();
    return ctx.store.close();
  });
  const base = await listen(t, ctx.app);

  for (const agent of ['window-a', 'side-a']) {
    const procToken = ctx.scopedTokens.create(agent);
    const client = await clientFor(t, base, agent, procToken);
    const name = `Repo project ${agent}`;

    // A zero-commit repository made the way the new-project skill teaches: git init -b main.
    const repo = path.join(dir, `created-repo-${agent}`);
    fs.mkdirSync(repo);
    await run('git', ['init', '-q', '-b', 'main', repo]);

    const created = await client.callTool({
      name: 'project_create',
      arguments: { name, repo: fs.realpathSync(repo) },
    });
    assert.equal(created.isError, undefined,
      `${agent} must create with a repo through real auth: ${created.content?.[0]?.text}`);
    assert.deepEqual(payload(created).repos, [fs.realpathSync(repo)],
      `${agent} create response carries the real repo path`);
    assert.equal(payload(created).thread, name, `${agent} create names the same-name thread`);
    const thread = ctx.store.thread.get.get(name);
    assert.equal(thread.project, payload(created).id, `${agent} same-name thread is on the project`);
    assert.equal(thread.kind, 'main', `${agent} same-name thread is a main thread`);
    const saved = ctx.store.db.prepare(
      'SELECT path FROM project_repos WHERE project_id = ?',
    ).get(payload(created).id);
    assert.equal(saved.path, fs.realpathSync(repo), `${agent} repo is in the registry`);

    const listed = await client.callTool({ name: 'project_list', arguments: {} });
    assert.equal(listed.isError, undefined, `${agent} must reach GET /api/projects`);
    const projects = JSON.parse(listed.content[0].text);
    const listedProject = projects.find(row => row.name === name);
    assert.ok(listedProject, `${agent} sees its project: ${projects.map(row => row.name)}`);
    assert.deepEqual(listedProject.repos, [fs.realpathSync(repo)],
      `${agent} project_list reads the repo back`);

    // ~ is not expanded and relative paths resolve from the backend working
    // directory: both miss every real repository, return invalid_repo, persist nothing.
    for (const [label, badRepo] of [
      ['tilde', '~/x'],
      ['relative', `no-such-repo-${agent}`],
    ]) {
      const badName = `${label} repo ${agent}`;
      const reposBefore = ctx.store.db.prepare('SELECT COUNT(*) n FROM project_repos').get().n;
      const refused = await client.callTool({
        name: 'project_create', arguments: { name: badName, repo: badRepo },
      });
      assert.equal(refused.isError, true, `${agent} ${label} path must be refused`);
      assert.equal(JSON.parse(refused.content[0].text).error, 'invalid_repo',
        `${agent} ${label} path returns invalid_repo`);
      assert.equal(ctx.store.db.prepare('SELECT COUNT(*) n FROM projects WHERE name = ?').get(badName).n, 0,
        `${agent} ${label} path creates no project row`);
      assert.equal(ctx.store.db.prepare('SELECT COUNT(*) n FROM project_repos').get().n, reposBefore,
        `${agent} ${label} path creates no repo row`);
      assert.equal(ctx.store.thread.get.get(badName), undefined,
        `${agent} ${label} path creates no thread`);
    }
  }
});

test('home-bridge: project_list reads the home roster and project_create builds it there plus the local folder', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mousecrew-crew-home-projects-'));
  cleanupDirs.push(dir);
  const tokenFile = path.join(dir, 'auth.json');
  const homeTokenFile = path.join(dir, 'home-token.json');
  fs.writeFileSync(tokenFile, JSON.stringify({ token: TOKEN }), { mode: 0o600 });
  fs.writeFileSync(homeTokenFile, JSON.stringify({ token: 'home-token' }), { mode: 0o600 });
  const homeSeen = [];
  const home = http.createServer((req, res) => {
    let body = '';
    req.on('data', chunk => { body += chunk; });
    req.on('end', () => {
      homeSeen.push(`${req.method} ${req.url}`);
      const url = new URL(req.url, 'http://fixture');
      res.writeHead(200, { 'Content-Type': 'application/json' });
      if (req.method === 'POST' && url.pathname === '/api/projects') {
        const parsed = JSON.parse(body);
        res.end(JSON.stringify({ id: 'created-1', name: parsed.name, prefix: parsed.prefix || 'AUTO' }));
        return;
      }
      res.end(JSON.stringify([
        { id: 'server-app', name: 'ServerApp', prefix: 'SRV', description: null, color: null },
        { id: '77cf0ca6', name: '壳子', prefix: 'PJ', description: null, color: null },
      ]));
    });
  });
  await new Promise(resolve => home.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => home.close(resolve)));
  const homeUrl = `http://127.0.0.1:${home.address().port}`;
  const agentsFile = path.join(dir, 'agents.json');
  const roster = [
    { id: 'window-a', workspace: 'seat', transport: 'terminal', terminal: { adapter: 'none' }, repos: ['server'],
      homeIdentity: { id: 'fixture-mouse', aliases: [] } },
  ];
  const workspaces = [{ id: 'seat', displayName: '席位', workDir: dir,
    homeIdentity: { id: 'fixture-mouse', aliases: [] } }];
  fs.writeFileSync(agentsFile, JSON.stringify({ agents: roster }));
  const agents = roster.map(agent => normalizeAgent(agent, workspaces));
  const config = {
    host: '127.0.0.1', port: 0, dbPath: path.join(dir, 'test.db'),
    archivePath: path.join(dir, 'archive.jsonl'), projectsDir: path.join(dir, 'projects'),
    projectDiscoveryFile: path.join(dir, 'project-discovery.json'),
    tokenFile, crewMcp: { url: 'unused-in-server-test', tokenFile }, projects: [],
    nudge: { enabled: false }, delivery: {}, contextWatch: { enabled: false },
    notify: { type: 'none' }, remoteBridge: { enabled: false },
    homeBridge: { privateUrl: homeUrl, publicUrl: homeUrl, tokenFile: homeTokenFile, humanField: 'pending_owner' },
    workspaces,
  };
  const ctx = build({ config, agents, roster, agentsFile });
  t.after(() => {
    ctx.homeBridge?.destroy();
    ctx.meetings.detach();
    ctx.projectDocuments.detach();
    ctx.hub.detach();
    ctx.dispatcher.detach();
    ctx.manager.destroyAll();
    return ctx.store.close();
  });
  const base = await listen(t, ctx.app);
  const client = await clientFor(t, base, 'window-a', ctx.scopedTokens.create('window-a'));

  const listed = await client.callTool({ name: 'project_list', arguments: {} });
  assert.equal(listed.isError, undefined, JSON.stringify(listed.content));
  assert.deepEqual(JSON.parse(listed.content[0].text), [
    { id: 'server-app', name: 'ServerApp', prefix: 'SRV', archived: false },
    { id: '77cf0ca6', name: '壳子', prefix: 'PJ', archived: false },
  ]);
  assert.deepEqual(homeSeen, ['GET /api/projects'], 'the list came from home, not the local registry');

  const created = await client.callTool({ name: 'project_create', arguments: { name: 'Local' } });
  assert.equal(created.isError, undefined, JSON.stringify(created.content));
  const built = JSON.parse(created.content[0].text);
  assert.equal(built.name, 'Local');
  assert.equal(built.folder, 'Local');
  assert.equal(built.thread, 'Local', '同名线照旧开出来');
  assert.ok(!ctx.store.thread.get.get('Local'), '线跟项目一样在家里，本机不多一条');
  assert.ok(fs.existsSync(path.join(dir, 'projects', 'Local')), 'the document folder is on this machine');
  const withRepo = await client.callTool({ name: 'project_create', arguments: { name: '带仓库', repo: '/tmp/repo' } });
  assert.equal(withRepo.isError, true);
  assert.match(JSON.parse(withRepo.content[0].text).detail, /去掉 repo 再建/);
  const attached = await client.callTool({
    name: 'project_add_repo', arguments: { project: 'server-app', repo: '/tmp/repo' },
  });
  assert.equal(attached.isError, true);
  assert.equal(JSON.parse(attached.content[0].text).error, '我们家的项目在服务器上，这一版不在 App 里建');
  assert.deepEqual(homeSeen, ['GET /api/projects', 'POST /api/projects', 'POST /api/threads'],
    'the create and its same-name thread went home; the repo one and the repo attachment never did');
  const localRows = ctx.store.db.prepare('SELECT name FROM projects').all();
  assert.deepEqual(localRows, [], '她那版的项目名册只有服务器那一份');
  assert.equal(ctx.store.db.prepare('SELECT COUNT(*) n FROM project_repos').get().n, 0,
    'the refused attachment left no local repository row');
  assert.equal(ctx.store.thread.get.get('带仓库'), undefined, 'the refused create made no local thread');
});

test('roster_list and group_reply_to sign as the calling window through the real scoped gate', async (t) => {
  const roster = new Map([
    ['w-main', { id: 'w-main', transport: 'local', displayName: '梅', workspaceIdentity: { id: 'mouse-a' } }],
    ['side-1', { id: 'side-1', transport: 'local', displayName: '梅 · 线',
      workspaceIdentity: { id: 'mouse-a' }, side: { parent: 'w-main', parentThread: '线', collected: false } }],
  ]);
  const scopedTokens = new ScopedTokenRegistry({ parentOf: (id) => roster.get(id)?.workspaceIdentity?.id || null });
  const mainProc = scopedTokens.create('w-main');
  const sideProc = scopedTokens.create('side-1');
  const guard = createRequireToken({ loadToken: () => TOKEN, scopedTokens });
  const gate = (req, res, next) => { if (guard(req, res, req.path)) next(); };

  const { createRosterRouter } = require('../src/routes/roster');
  const { createGroupRouter } = require('../src/routes/group');
  const { createTurnRecipients } = require('../src/lib/turn-recipients');
  const turnRecipients = createTurnRecipients();
  const manager = {
    list: () => [...roster.values()],
    get: (id) => roster.get(id),
    runtime: (id) => (id === 'side-1' ? { currentJob: { opts: { source: 'group', groupTurn: 'turn-x' } } } : null),
  };
  turnRecipients.open('turn-x');
  const attachmentDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mousecrew-crew-attachments-'));
  cleanupDirs.push(attachmentDir);

  const app = express();
  app.use(express.json());
  app.use(gate, createRosterRouter({ manager }));
  // The recipients door lives on the group router; the roster read stays on
  // the roster router — both behind the same scoped-token gate.
  app.use(gate, createGroupRouter({
    hub: { post: () => 'w-main' },
    dispatcher: { selectRecipients: turnRecipients.select },
    identity: {}, requireToken: gate, attachmentDir, manager,
  }));
  app.use(createCrewMcpRouter({ requireToken: gate, scopedTokens, manager }));
  const base = await listen(t, app);

  // Main window reads the App roster as itself.
  const mainClient = await clientFor(t, base, 'w-main', mainProc);
  const listed = await mainClient.callTool({ name: 'roster_list', arguments: {} });
  assert.equal(listed.isError, undefined, JSON.stringify(listed.content));
  const rows = JSON.parse(listed.content[0].text).roster;
  assert.equal(rows.length, 2);
  assert.deepEqual(rows.map(r => r.id).sort(), ['side-1', 'w-main']);

  // Side window picks recipients as itself on its group turn.
  const sideClient = await clientFor(t, base, 'side-1', sideProc);
  const picked = await sideClient.callTool({ name: 'group_reply_to', arguments: { to: ['w-main'] } });
  assert.equal(picked.isError, undefined, JSON.stringify(picked.content));
  assert.deepEqual(turnRecipients.take('turn-x'), ['w-main']);

  // Window A's scoped token cannot speak for window B — the gate itself refuses.
  const res = await fetch(`${base}/api/roster?group=app`, {
    headers: { Authorization: `Bearer ${mainProc}`, 'X-Mousecrew-Agent': 'side-1' },
  });
  assert.equal(res.status, 403);
  const res2 = await fetch(`${base}/api/group/recipients`, {
    method: 'POST', headers: { 'Content-Type': 'application/json',
      Authorization: `Bearer ${sideProc}`, 'X-Mousecrew-Agent': 'w-main' },
    body: JSON.stringify({ to: ['w-main'] }),
  });
  assert.equal(res2.status, 403);
});

test('a side window holding the thread itself writes thread_set next through the real gate', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mousecrew-crew-held-thread-'));
  cleanupDirs.push(dir);
  const tokenFile = path.join(dir, 'auth.json');
  const agentsFile = path.join(dir, 'agents.json');
  fs.writeFileSync(tokenFile, JSON.stringify({ token: TOKEN }), { mode: 0o600 });
  const workspaces = [{ id: 'seat', displayName: 'Seat', workDir: dir }];
  const roster = [
    { id: 'w-main', workspace: 'seat', transport: 'terminal', terminal: { adapter: 'none' },
      repos: ['server'], homeIdentity: { id: 'mouse-a' } },
    // branch === parentThread: the side holds the discussing thread itself.
    { id: 'side-1', workspace: 'seat', transport: 'terminal', terminal: { adapter: 'none' },
      repos: ['server'], homeIdentity: { id: 'mouse-a-side' },
      side: { parent: 'w-main', parentThread: '灵感线', branch: '灵感线', collected: false } },
  ];
  fs.writeFileSync(agentsFile, JSON.stringify({ workspaces, agents: roster }));
  const agents = roster.map(normalizeAgent);
  const crewMcp = { url: 'unused-in-server-test', tokenFile };
  const config = {
    host: '127.0.0.1', port: 0, dbPath: path.join(dir, 'test.db'),
    archivePath: path.join(dir, 'archive.jsonl'), projectsDir: path.join(dir, 'projects'),
    projectDiscoveryFile: path.join(dir, 'project-discovery.json'),
    tokenFile, crewMcp, projects: [{ id: 'proj', name: 'Project', prefix: 'PRJ' }], nudge: { enabled: false }, delivery: {},
    contextWatch: { enabled: false }, notify: { type: 'none' }, remoteBridge: { enabled: false },
    workspaces,
  };
  // Register cleanup before build so a throwing build still reaches t.after.
  let ctx = null;
  t.after(() => {
    if (!ctx) return;
    ctx.meetings.detach();
    ctx.projectDocuments.detach();
    ctx.hub.detach();
    ctx.dispatcher.detach();
    ctx.manager.destroyAll();
    return ctx.store.close();
  });
  ctx = build({ config, agents, roster, agentsFile });
  const base = await listen(t, ctx.app);
  const headers = { 'Content-Type': 'application/json', Authorization: `Bearer ${TOKEN}` };
  const api = async (method, route, body) => {
    const response = await fetch(`${base}${route}`, {
      method, headers, body: body === undefined ? undefined : JSON.stringify(body),
    });
    return { status: response.status, body: await response.json() };
  };

  assert.equal((await api('POST', '/api/threads', {
    name: '灵感线', owner: 'mouse-a', status: 'discussing', kind: 'main', project: 'proj',
  })).status, 200);
  const client = await clientFor(t, base, 'side-1', ctx.scopedTokens.create('side-1'));
  const wrote = await client.callTool({
    name: 'thread_set', arguments: { name: '灵感线', field: 'next', value: '定到：先讨论范围' },
  });
  assert.equal(wrote.isError, undefined, JSON.stringify(wrote.content));
  const thread = await api('GET', '/api/threads/' + encodeURIComponent('灵感线'));
  assert.equal(thread.body.next, '定到：先讨论范围',
    'the write landed on the held thread, signed through the scoped gate');
});

test('main_window_message validates locally and a real delegated call returns while main is still running', { timeout: 12000 }, async t => {
  const { harness } = require('./main-window-message.test');
  const h = await harness(t);
  h.app.use(createCrewMcpRouter({ requireToken: h.requireToken, scopedTokens: h.scopedTokens, manager: h.manager }));
  const client = await clientFor(t, h.base, 'side', h.tokens.side);
  const listed = await client.listTools();
  const definition = listed.tools.find(tool => tool.name === 'main_window_message');
  assert.ok(definition);
  assert.deepEqual(Object.keys(definition.inputSchema.properties), ['text']);
  for (const args of [{}, { text: '' }, { text: ' \n\t' }, { text: 'x'.repeat(4001) }, { text: 'ok', to: 'main' }]) {
    const refused = await client.callTool({ name: 'main_window_message', arguments: args });
    assert.equal(refused.isError, true, JSON.stringify(args));
    assert.equal(h.apiCalls.filter(call => call.path === '/api/side-windows/main-message').length, 0);
  }
  await h.prime();
  const result = await client.callTool({ name: 'main_window_message', arguments: { text: 'UNIQUE_QUESTION' } });
  assert.equal(result.isError, undefined, JSON.stringify(result.content));
  assert.equal(payload(result).hint, '主窗已开始');
  assert.equal(h.apiCalls.filter(call => call.path === '/api/side-windows/main-message').length, 1);
  assert.equal(h.manager.status().main.state, 'busy');
  assert.equal(h.inputs('side').length, 0);
  await h.finish('main', 'UNIQUE_ANSWER'); await h.returned();
});

test('the status tool answers with the short board: collected side windows left out, each row trimmed', async (t) => {
  const roster = [
    { id: 'main-a', displayName: '示例甲', workspace: 'sample-a' },
    { id: 'side-gone', displayName: '示例甲', workspace: 'sample-a', side: { branch: '旧线', collected: true } },
  ];
  const app = express();
  app.get('/api/agents/status', (_req, res) => res.json({
    'main-a': { id: 'main-a', state: 'idle', queueLength: 0, context: { tokens: 1 }, stats: { turns: 9 }, approvals: [] },
    'side-gone': { id: 'side-gone', state: 'unspawned', queueLength: 0 },
  }));
  app.use(createCrewMcpRouter({
    requireToken, manager: { get: (id) => roster.find(cfg => cfg.id === id), list: () => roster },
  }));
  const base = await listen(t, app);
  const client = await clientFor(t, base, 'main-a');
  const result = await client.callTool({ name: 'status', arguments: {} });
  assert.equal(result.isError, undefined);
  assert.deepEqual(payload(result), {
    'main-a': { displayName: '示例甲', workspace: 'sample-a', state: 'idle', queueLength: 0 },
  });
});

test('roster_list leaves collected side windows out', async (t) => {
  const app = express();
  app.get('/api/roster', (req, res) => res.json({ roster: [
    { id: 'main-a', name: '示例甲', kind: 'main', thread: null, collected: false, mouse: 'sample-a', window: 'main-a' },
    { id: 'side-gone', name: '示例甲', kind: 'side', thread: '旧线', collected: true, mouse: 'sample-a', window: 'side-gone' },
  ], group: req.query.group }));
  app.use(createCrewMcpRouter({ requireToken }));
  const base = await listen(t, app);
  const client = await clientFor(t, base, 'main-a');
  const result = await client.callTool({ name: 'roster_list', arguments: {} });
  assert.equal(result.isError, undefined);
  const listed = payload(result);
  assert.equal(listed.group, 'app');
  assert.deepEqual(listed.roster.map(row => row.id), ['main-a']);
});
