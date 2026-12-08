'use strict';

require('./clean-caller-env');
const test = require('node:test');
const cleanupDirs = [];
test.after(() => {
  for (const dir of cleanupDirs) fs.rmSync(dir, { recursive: true, force: true });
});
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const { EventEmitter } = require('node:events');
const { PassThrough } = require('node:stream');
const { Client } = require('@modelcontextprotocol/sdk/client/index.js');
const { StreamableHTTPClientTransport } = require('@modelcontextprotocol/sdk/client/streamableHttp.js');
const { build } = require('../src/server');
// 工具结果只往模型送一份：模型看到的就是 content[0].text 里那份文字。
function payload(result) {
  return JSON.parse(result.content[0].text);
}

const { normalizeAgent } = require('../src/config');
const { mouseConfigError } = require('../src/lib/window-entry');
const { buildIdentity } = require('../src/lib/identity');
const { createOrderBrain, sameBrain, windowBrain } = require('../src/lib/order-brain');
const { createWindowOpening } = require('../src/lib/window-opening');
const { createSideQueue } = require('../src/lib/side-queue');
const { createSideDispatch } = require('../src/lib/side-dispatch');
const HomeInbox = require('../src/lib/HomeInbox');
const HomeDelivery = require('../src/lib/HomeDelivery');
const bus = require('../src/lib/event-bus');
const PiLogin = require('../src/lib/PiLogin');
const LoginService = require('../src/lib/LoginService');

const SUB = { runner: 'pi', provider: 'github-copilot', model: 'chosen', permissions: 'ask' };
const METERED = { runner: 'pi', provider: 'anthropic', model: 'paid', permissions: 'ask' };
const DEFAULT = { runner: 'pi', provider: 'github-copilot', model: 'default', permissions: 'ask' };
const TOKEN = 'order-brain-fixture-token';

function fakeLogin() {
  return {
    loggedIn: true, credential: 'oauth',
    piWindowStartup() { return null; },
    // Real shape: providers carry no models; the catalog comes from listModels.
    async listProviders() { return { providers: [
      { id: 'github-copilot', loggedIn: this.loggedIn, credential: this.credential },
      { id: 'anthropic', loggedIn: true, credential: 'key' },
      { id: 'openai', loggedIn: true },
    ] }; },
    async listModels(id) {
      const catalog = {
        'github-copilot': ['chosen', 'default', 'same-model'],
        anthropic: ['paid'],
        openai: ['chosen', 'same-model', 'other'],
      };
      return (catalog[id] || []).map(model => ({ id: model, name: model, thinkingLevels: ['off', 'low', 'high'] }));
    },
    destroy() {},
  };
}

function fakeProcess(_command, args) {
  const proc = new EventEmitter();
  proc.stdin = new PassThrough(); proc.stdout = new PassThrough(); proc.stderr = new PassThrough();
  proc.kill = () => proc.emit('close', 0, null);
  const say = value => proc.stdout.write(JSON.stringify(value) + '\n');
  if (args.includes('auth')) {
    process.nextTick(() => { say({ status: 'ready', authType: 'oauth' }); proc.emit('close', 0, null); });
  } else proc.stdin.on('data', raw => {
    for (const line of raw.toString().trim().split('\n')) {
      const event = JSON.parse(line);
      process.nextTick(() => {
        say({ type: 'response', id: event.id, command: event.type, success: true,
          data: event.type === 'get_state' ? { sessionId: 'fake-session', isStreaming: false } : {} });
        if (event.type === 'prompt') {
          say({ type: 'agent_start' });
          say({ type: 'message_end', message: { role: 'assistant', content: [], stopReason: 'stop' } });
          say({ type: 'agent_settled' });
        }
      });
    }
  });
  return proc;
}

async function backend(t, { workerMain = true } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'order-brain-'));
  cleanupDirs.push(dir);
  const workspaces = ['control', 'worker', 'audit'].map(id => ({
    id, displayName: id, workDir: path.join(dir, id), brain: DEFAULT,
  }));
  for (const space of workspaces) fs.mkdirSync(space.workDir);
  const roster = workspaces.map(space => ({ id: `${space.id}-main`, workspace: space.id,
    displayName: space.id, transport: 'local', runner: 'pi', permissions: 'ask',
    pi: { provider: DEFAULT.provider, model: DEFAULT.model, extensions: [], args: [] } }))
    .filter(row => workerMain || row.workspace !== 'worker');
  const tokenFile = path.join(dir, 'auth.json'), agentsFile = path.join(dir, 'agents.json');
  fs.writeFileSync(tokenFile, JSON.stringify({ token: TOKEN }), { mode: 0o600 });
  fs.writeFileSync(agentsFile, JSON.stringify({ workspaces, agents: roster }));
  fs.writeFileSync(path.join(dir, 'main-agent.json'), JSON.stringify({ workspace: 'control' }));
  fs.writeFileSync(path.join(dir, 'delivery-flow.json'), JSON.stringify({
    default: { review: 'audit', merge: 'audit', after_merge: 'main', set_by: 'fixture',
      set_at: '2026-11-24T00:00:00.000Z' },
    projects: {},
  }));
  const login = fakeLogin();
  const config = {
    host: '127.0.0.1', port: 0, dbPath: path.join(dir, 'test.db'), tokenFile, workspaces,
    crewMcp: { url: 'http://127.0.0.1:9/mcp/crew', tokenFile },
    archivePath: path.join(dir, 'archive.jsonl'), projectsDir: path.join(dir, 'projects'),
    projectDiscoveryFile: path.join(dir, 'discovery.json'), claudeAccountsDir: path.join(dir, 'accounts'),
    projects: [{ id: 'proj', name: 'Fixture', prefix: 'FIX' }],
    nudge: { enabled: false }, contextWatch: { enabled: false }, delivery: {},
    notify: { type: 'none' }, remoteBridge: { enabled: false },
  };
  const ctx = build({ config, agents: roster.map(row => normalizeAgent(row, workspaces)), roster, agentsFile }, { login });
  ctx.manager.deps.spawn = fakeProcess;
  const delivered = [];
  t.mock.method(ctx.manager, 'sendBackgroundMessage', async (id, text, options = {}) => {
    delivered.push({ id, text, options });
    options.onAccepted?.({ id });
    options.onStart?.('fake-session');
    return { text: '' };
  });
  t.after(async () => {
    ctx.meetings.detach(); ctx.projectDocuments.detach(); ctx.hub.detach(); ctx.dispatcher.detach();
    ctx.manager.destroyAll(); await ctx.store.close();
  });
  const server = http.createServer(ctx.app);
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => { server.closeAllConnections(); server.close(resolve); }));
  const base = `http://127.0.0.1:${server.address().port}`;
  config.crewMcp.url = base + '/mcp/crew';
  async function api(method, route, body, token = TOKEN) {
    const response = await fetch(base + encodeURI(route), { method,
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body) });
    return { status: response.status, body: await response.json() };
  }
  async function client(agent) {
    const connection = new Client({ name: 'order-brain-test', version: '1' });
    await connection.connect(new StreamableHTTPClientTransport(new URL(base + '/mcp/crew'), {
      requestInit: { headers: { Authorization: `Bearer ${ctx.scopedTokens.create(agent)}`, 'X-Mousecrew-Agent': agent } },
    }));
    t.after(() => connection.close());
    return connection;
  }
  async function thread(name) {
    assert.equal((await api('POST', '/api/threads', {
      name, owner: 'control', goal: 'test', next: 'work', project: 'proj',
    })).status, 200);
    assert.equal((await api('POST', `/api/threads/${name}/promote`, {
      who: 'control', design_doc: 'fixture.md', plan_items: ['work'],
    })).status, 200);
  }
  return { ctx, api, client, thread, delivered, login, base };
}

for (const action of ['create', 'dispatch']) {
  test(`order_${action} gates billing, caller, shape and permissions before any write`, async t => {
    const r = await backend(t);
    const mainToken = r.ctx.scopedTokens.create('control-main');
    const otherToken = r.ctx.scopedTokens.create('audit-main');
    const cases = [
      ['subscription', SUB, {}, mainToken, 200],
      ['metered confirmed', METERED, { allow_metered: true }, mainToken, 200],
      ['metered unconfirmed', METERED, {}, mainToken, 400],
      ['unknown unconfirmed', { ...METERED, provider: 'openai' }, {}, mainToken, 400],
      ['not main agent', SUB, {}, otherToken, 403],
      ['illegal field', { ...SUB, apiKey: 'must-not-be-stored' }, {}, mainToken, 400],
      ['permissions never', { ...SUB, permissions: 'never' }, {}, mainToken, 400],
    ];
    for (const [name, brain, fields, token, status] of cases) {
      await t.test(name, async () => {
        let id;
        if (action === 'dispatch') {
          const created = await r.api('POST', '/api/orders', { title: name, assignee: 'audit-main', project_id: 'proj' });
          id = created.body.id;
        }
        const before = (await r.api('GET', id ? `/api/orders/${id}` : '/api/orders')).body;
        const response = await r.api('POST', id ? `/api/orders/${id}/dispatch` : '/api/orders', {
          title: name, project_id: 'proj', assignee: 'worker-main', actor: r.ctx.scopedTokens.authenticate(token).agent, brain, ...fields,
        }, token);
        assert.equal(response.status, status, JSON.stringify(response.body));
        if (status !== 200) {
          assert.deepEqual((await r.api('GET', id ? `/api/orders/${id}` : '/api/orders')).body, before);
          if (name.includes('unconfirmed')) assert.equal(response.body.code, 'metered_confirmation_required');
          if (name === 'not main agent') assert.match(response.body.error, /主 agent/);
          return;
        }
        const saved = (await r.api('GET', `/api/orders/${id || response.body.id}`)).body;
        assert.deepEqual(saved.brain, brain);
        assert.equal(saved.allow_metered, fields.allow_metered === true);
        assert.equal(saved.assignee, 'worker-main');
        assert.deepEqual(JSON.parse(r.ctx.store.order.getById.get(saved.id).brain), {
          brain, allow_metered: fields.allow_metered === true,
        });
      });
    }
  });
}

async function settle(predicate) {
  for (let attempt = 0; attempt < 100; attempt++) {
    if (await predicate()) return;
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  assert.fail('fixture delivery did not settle');
}

test('windowBrain reads a non-local row without asking the local runner table', () => {
  // A remote or terminal window's brain is not installed here; naming it must not throw.
  assert.deepEqual(windowBrain({ transport: 'remote', runner: 'ghost' }),
    { runner: 'ghost', provider: null, model: null });
  assert.deepEqual(windowBrain({ transport: 'terminal', runner: 'ghost' }),
    { runner: 'ghost', provider: null, model: null });
});

test('real MCP creates a chosen-brain side, read APIs show it, and conflict keeps the draft id', async t => {
  const r = await backend(t);
  await r.thread('chosen-line');
  const main = await r.client('control-main');
  const result = await main.callTool({ name: 'order_create', arguments: {
    title: 'chosen side', desc: 'work', project: 'proj', assignee: 'worker', thread: 'chosen-line', brain: SUB,
  } });
  assert.equal(result.isError, undefined, JSON.stringify(result));
  const id = payload(result).order.id;
  await settle(() => r.ctx.manager.list().some(row => row.side?.parentThread === 'chosen-line'));
  const side = r.ctx.manager.list().find(row => row.side?.parentThread === 'chosen-line');
  assert.deepEqual(windowBrain(side), { runner: 'pi', provider: SUB.provider, model: SUB.model });
  assert.deepEqual((await r.api('GET', `/api/orders/${id}`)).body.brain, SUB);
  const listed = (await r.api('GET', '/api/side-windows')).body.sides.find(row => row.id === side.id);
  assert.deepEqual(listed.brain, windowBrain(side));
  const unchanged = (await r.api('GET', `/api/orders/${id}`)).body;
  const conflict = await main.callTool({ name: 'order_dispatch', arguments: { id, brain: METERED, allow_metered: true } });
  assert.equal(conflict.isError, true);
  assert.equal(payload(conflict).code, 'order_brain_conflict');
  assert.deepEqual((await r.api('GET', `/api/orders/${id}`)).body, unchanged);
  const second = await main.callTool({ name: 'order_create', arguments: {
    title: 'conflicting draft', desc: 'work', project: 'proj', assignee: 'worker', thread: 'chosen-line',
    brain: METERED, allow_metered: true,
  } });
  assert.equal(second.isError, true);
  assert.equal(payload(second).code, 'order_brain_conflict');
  const draft = (await r.api('GET', `/api/orders/${payload(second).id}`)).body;
  assert.equal(draft.status, 'draft');
  assert.deepEqual(draft.brain, METERED);
  const count = (await r.api('GET', '/api/orders?open=1')).body.length;
  const self = await main.callTool({ name: 'order_create', arguments: { title: 'self', brain: SUB } });
  assert.equal(self.isError, true);
  assert.match(payload(self).error, /不开副窗/);
  assert.equal((await r.api('GET', '/api/orders?open=1')).body.length, count);
});

test('a brain from a provider this window login has no session for is refused, and the same model elsewhere is named', async t => {
  const r = await backend(t);
  r.login.loggedIn = false;
  const response = await r.api('PUT', '/api/main-agent/workspaces/worker/brain', { brain: SUB });
  assert.equal(response.status, 400, JSON.stringify(response.body));
  assert.equal(response.body.code, 'brain_not_logged_in');
  assert.match(response.body.error, /github-copilot 没登录/);
  assert.match(response.body.error, /chosen 在 openai 下有/);
  // The hint reads the same rows brain_list shows: the catalogs come from listModels.
  const listed = await r.api('GET', '/api/main-agent/brains');
  const openaiRow = listed.body.providers.find(row => row.id === 'openai');
  assert.equal(openaiRow.models.some(model => model.id === 'same-model'), true, JSON.stringify(listed.body));
  const sameModel = await r.api('PUT', '/api/main-agent/workspaces/worker/brain', {
    brain: { ...SUB, model: 'same-model' },
  });
  assert.equal(sameModel.status, 400, JSON.stringify(sameModel.body));
  assert.match(sameModel.body.error, /same-model 在 openai 下有/, 'the named provider is one brain_list shows with that model');
  // A Claude brain is still judged by its own login, as today.
  const claude = await r.api('PUT', '/api/main-agent/workspaces/audit/brain',
    { brain: { runner: 'claude', provider: 'claude', model: 'sonnet' } });
  assert.equal(claude.status, 200, JSON.stringify(claude.body));
  // A logged-in provider with that model passes exactly as today.
  r.login.loggedIn = true;
  const accepted = await r.api('PUT', '/api/main-agent/workspaces/worker/brain', { brain: SUB });
  assert.equal(accepted.status, 200, JSON.stringify(accepted.body));
});

function openingRig({ rows = [], orders = {}, home = false, busy = false, logbook = null } = {}) {
  const roster = rows.map(row => ({ ...row, ...(row.side ? { side: { ...row.side } } : {}) }));
  const workspaces = [{ id: 'worker', displayName: 'Worker', workDir: '/tmp/worker', brain: DEFAULT,
    ...(home ? { homeIdentity: { id: 'home-worker', aliases: [] } } : {}) },
  { id: 'audit', displayName: 'Audit', workDir: '/tmp/audit', brain: DEFAULT }];
  const rosterStore = { roster, workspaces };
  const manager = { get: id => roster.find(row => row.id === id), list: () => roster, runtime: () => null };
  const login = fakeLogin();
  let queue;
  const service = createOrderBrain({ rosterStore, manager, login, validateConfig: mouseConfigError,
    claudeAccountsDir: '/tmp/accounts', identity: buildIdentity(roster, workspaces), queue: () => queue,
    ...(logbook ? { logbook } : {}) });
  const opened = [], resumed = [], failures = [];
  const threads = {
    async orderRow(id) { if (!orders[id]) throw new Error('missing order'); return orders[id]; },
    async getThread(name) { return { name, kind: 'main', status: 'building' }; },
    async mainThread(name) { return this.getThread(name); },
    async branchFor(mouse, parent) { return { name: `${mouse.id}-${parent}`, parent }; },
  };
  const sides = { threads,
    async open({ entry }) {
      if (busy) return { ok: false, status: 409, code: 'side_limit' };
      opened.push(entry); roster.push(entry); return { ok: true, status: 201, id: entry.id };
    },
    async resume({ id }) { resumed.push(id); return { ok: true, id, resumed: true }; },
    async prepare({ id }) { resumed.push(id); return { ok: true, id, opening: `开场给 ${id}` }; },
  };
  const openings = createWindowOpening({ manager, rosterStore, sides, workspaceBrain: service.workspaceBrain,
    orderBrain: service, validateConfig: mouseConfigError, homeBridge: home ? {} : null });
  queue = createSideQueue({ sides, openings, rosterStore, failMessage: async (_message, failure) => failures.push(failure) });
  openings.setQueue(queue);
  const open = (id = 'APP-1', workspaceId = 'worker') => openings.open({ workspaceId,
    topic: 'topic', orderRefs: [id], message: { record: { message: { orderRef: { id } } }, enqueue() {} } });
  return { open, openings, queue, opened, resumed, failures, login, roster, rosterStore, threads, service, manager,
    free() { busy = false; } };
}

function order(brain = SUB, extra = {}) {
  return { id: 'APP-1', assignee: 'worker', thread: 'topic', brain: JSON.stringify({ brain, allow_metered: false }), ...extra };
}

test('order opening uses local string and home object rows; no brain and audit notifications use defaults', async t => {
  for (const [name, row, home, workspace] of [
    ['local', order(), false, 'worker'],
    ['home', order(SUB, { assignee: 'home-worker', brain: SUB, allow_metered: false }), true, 'worker'],
    ['unspecified', order(null), false, 'worker'],
    ['audit notification', order(), false, 'audit'],
  ]) await t.test(name, async () => {
    const r = openingRig({ orders: { 'APP-1': row }, home });
    const response = await r.open('APP-1', workspace);
    assert.equal(response.ok, true, JSON.stringify(response));
    assert.equal(r.opened[0].pi.model, name === 'local' || name === 'home' ? SUB.model : DEFAULT.model);
  });
});

test('collected or awake different-brain sides refuse opening; same brain ignores effort and permissions', async t => {
  for (const collected of [true, false]) for (const different of [true, false]) {
    await t.test(`${collected ? 'collected' : 'awake'} ${different ? 'different' : 'same'}`, async () => {
      const side = { id: 'side', workspace: 'worker', transport: 'local', runner: 'pi', permissions: 'never', effort: 'high',
        pi: { provider: SUB.provider, model: different ? 'other' : SUB.model },
        side: { parentThread: 'topic', branch: 'worker-topic', collected } };
      const r = openingRig({ rows: [side], orders: { 'APP-1': order() } });
      const response = await r.open();
      assert.equal(response.ok, !different, JSON.stringify(response));
      if (different) {
        assert.equal(response.code, 'order_brain_conflict');
        assert.equal(response.window, 'side');
        assert.equal(response.current.model, 'other');
        assert.equal(response.requested.model, SUB.model);
      }
      assert.equal(r.resumed.length, !different && collected ? 1 : 0);
      assert.equal(r.opened.length, 0);
    });
  }
  assert.equal(sameBrain({ runner: 'claude', provider: 'claude', model: 'sonnet', account: 'a' },
    { runner: 'claude', provider: 'claude', model: 'sonnet', account: 'b' }), false);
});

test('a stored workspace brain for a logged-out provider is ignored when a window opens', async () => {
  const logs = [];
  const main = { id: 'worker-main', workspace: 'worker', displayName: 'Worker', transport: 'local', runner: 'pi',
    permissions: 'ask', pi: { provider: 'anthropic', model: 'paid', extensions: [], args: [] } };
  const r = openingRig({ rows: [main], logbook: { append: entry => logs.push(entry) } });
  r.login.loggedIn = false;
  const response = await r.openings.open({ workspaceId: 'worker', topic: 'topic' });
  assert.equal(response.ok, true, JSON.stringify(response));
  assert.equal(r.opened[0].pi.provider, 'anthropic', 'the template opened the window, not the dead brain');
  assert.equal(r.opened[0].pi.model, 'paid');
  assert.equal(logs.filter(entry => entry.text
    === '工作区 worker 的模型 provider github-copilot 没登录，开窗时忽略').length, 1,
  `one line per opening, not one per config pass: ${JSON.stringify(logs)}`);
});

for (const change of ['logout', 'metered', 'latest', 'mixed']) {
  test(`queued order rechecks authoritative selection at drain: ${change}`, async () => {
    const orders = { 'APP-1': order() };
    const r = openingRig({ orders, busy: true });
    const response = await r.open();
    assert.equal(response.queued, true, JSON.stringify(response));
    if (change === 'logout') r.login.loggedIn = false;
    if (change === 'metered') r.login.credential = 'key';
    if (change === 'latest') orders['APP-1'] = order({ ...SUB, model: DEFAULT.model });
    if (change === 'mixed') {
      orders['APP-2'] = order({ ...SUB, model: DEFAULT.model }, { id: 'APP-2' });
      r.queue.enqueueMessage({ workspace: 'worker', thread: 'topic' }, {
        record: { message: { orderRef: { id: 'APP-2' } } }, enqueue() {},
      });
    }
    r.free();
    await r.queue.drain('worker');
    assert.equal(r.opened.length, change === 'latest' ? 1 : 0);
    if (change === 'latest') assert.equal(r.opened[0].pi.model, DEFAULT.model);
    else {
      assert.equal(r.failures.length, change === 'mixed' ? 2 : 1);
      assert.equal(r.failures[0].code, change === 'mixed' ? 'order_brain_conflict' : 'order_brain_unavailable');
      if (change === 'logout') {
        assert.match(r.failures[0].error.message, /github-copilot 没登录；chosen 在 openai 下有/,
          'a logged-out brain is named as such, not as an unknown model');
      }
    }
  });
}

test('an order whose stored brain is logged out opens nothing and reports it at opening time', async () => {
  const r = openingRig({ orders: { 'APP-1': order() } });
  r.login.loggedIn = false;
  const response = await r.open();
  assert.equal(response.ok, false, JSON.stringify(response));
  assert.equal(response.code, 'order_brain_unavailable');
  assert.match(response.error, /github-copilot 没登录/);
  assert.equal(r.opened.length, 0, 'no window opens on a brain that cannot run');
  assert.equal(r.failures.length, 0, 'the refusal is returned to the caller, not reported as a later failure');
});

test('a second queued order with another brain is refused before its message enters the queue', async () => {
  const r = openingRig({ busy: true, orders: { 'APP-1': order(),
    'APP-2': order(DEFAULT, { id: 'APP-2' }) } });
  assert.equal((await r.open()).queued, true);
  assert.equal((await r.open('APP-2')).code, 'order_brain_conflict');
  assert.equal(r.queue.has('worker', 'topic').messages.length, 1);
});

test('late awake or collected conflicts report once, preserve the order and open no second side', async () => {
  for (const collected of [true, false]) {
    const row = order(SUB, { status: 'assigned' });
    const before = structuredClone(row);
    const r = openingRig({ orders: { 'APP-1': row }, rows: [{
      id: 'side', workspace: 'worker', transport: 'local', runner: 'pi', pi: { provider: DEFAULT.provider, model: DEFAULT.model },
      side: { parentThread: 'topic', branch: 'worker-topic', collected },
    }] });
    const reports = [];
    const dispatch = createSideDispatch({ openings: r.openings, rosterStore: r.rosterStore,
      threads: r.threads, queue: r.queue, say() {} });
    assert.equal((await dispatch.routeWorkspace('worker', 'APP-1', () => assert.fail('must not deliver'),
      report => reports.push(report))).id, null);
    assert.equal(reports.length, 1);
    assert.match(reports[0].reason, /default.*chosen/);
    assert.deepEqual(row, before);
    assert.equal(r.opened.length, 0);
    assert.equal(r.resumed.length, 0);
  }
});

test('queued brainIgnored compares fields rather than object identity', async () => {
  const r = openingRig({ busy: true });
  const request = brain => r.openings.open({ workspaceId: 'worker', topic: 'manual', brain });
  assert.equal((await request(SUB)).queued, true);
  assert.equal((await request({ ...SUB, effort: 'high' })).brainIgnored, undefined);
  assert.equal((await request(DEFAULT)).brainIgnored, true);
});

test('dispatch detects local awake, collected and queued brain conflicts without changing the order', async t => {
  for (const state of ['awake', 'collected', 'queued']) await t.test(state, async t => {
    const r = await backend(t);
    await r.thread('conflict-line');
    if (state === 'queued') assert.equal((await r.api('PUT', '/api/workspaces/worker/side-limit', { limit: 0 })).status, 200);
    const opened = await r.api('POST', '/api/main-agent/side-windows', {
      workspace: 'worker', thread: 'conflict-line', brain: DEFAULT,
    });
    assert.equal(opened.status, state === 'queued' ? 202 : 201, JSON.stringify(opened.body));
    if (state === 'collected') {
      assert.equal((await r.api('POST', `/api/side-windows/${opened.body.id}/collect`, {})).status, 200);
    }
    const created = await r.api('POST', '/api/orders', {
      title: state, assignee: 'worker', project_id: 'proj', thread: 'conflict-line',
    });
    const id = created.body.id;
    const before = (await r.api('GET', `/api/orders/${id}`)).body;
    assert.equal(before.brain, null);
    const response = await r.api('POST', `/api/orders/${id}/dispatch`, { brain: SUB });
    assert.equal(response.status, 409, JSON.stringify(response.body));
    assert.equal(response.body.code, 'order_brain_conflict');
    assert.equal(response.body.current.model, DEFAULT.model);
    assert.equal(response.body.requested.model, SUB.model);
    assert.deepEqual((await r.api('GET', `/api/orders/${id}`)).body, before);
  });
});

test('side-dispatch forwards the normalized order brain, but never the author brain to an auditor', async () => {
  for (const [assignee, brain, expected] of [
    ['worker', JSON.stringify({ brain: SUB, allow_metered: true }), SUB],
    ['worker', SUB, SUB], ['audit', SUB, null],
  ]) {
    const calls = [];
    const dispatch = createSideDispatch({
      rosterStore: { roster: [], workspaces: [{ id: 'worker', displayName: 'Worker' }, { id: 'audit' }] },
      threads: { async orderRow() { return { assignee, thread: ' topic ', brain }; } },
      openings: { async open(args) { calls.push(args); return { ok: true, id: 'side' }; } }, queue: {},
    });
    assert.deepEqual(await dispatch.routeWorkspace('worker', 'APP-1', () => {}), { id: 'side' });
    assert.equal(calls[0].topic, 'topic');
    assert.deepEqual(calls[0].brain, expected);
  }
});

test('order notifications to a named collected side keep the target and reach brain checks', async t => {
  for (const outcome of ['same', 'different', 'logout', 'metered']) await t.test(outcome, async t => {
    const r = await backend(t);
    await r.thread('named-line');
    await r.thread('order-line');
    const opened = await r.api('POST', '/api/main-agent/side-windows', {
      workspace: 'worker', thread: 'named-line', brain: SUB,
    });
    assert.equal(opened.status, 201, JSON.stringify(opened.body));
    const sideId = opened.body.id;
    assert.equal((await r.api('POST', `/api/side-windows/${sideId}/collect`, {})).status, 200);
    const created = await r.api('POST', '/api/orders', {
      title: outcome, assignee: 'worker', project_id: 'proj', thread: 'order-line',
      brain: outcome === 'different' ? DEFAULT : SUB,
    });
    assert.equal(created.status, 200, JSON.stringify(created.body));
    const id = created.body.id;
    const before = (await r.api('GET', `/api/orders/${id}`)).body;
    const lookups = [], sent = [];
    const reader = r.ctx.store.order.getById;
    const read = reader.get;
    t.mock.method(reader, 'get', function (...args) { lookups.push(args[0]); return read.apply(this, args); });
    for (const cfg of r.ctx.manager.list()) t.mock.method(r.ctx.manager.runtime(cfg.id), 'send', async text => {
      sent.push({ id: cfg.id, text }); return { text: 'fixture reply' };
    });
    if (outcome === 'logout') r.login.loggedIn = false;
    if (outcome === 'metered') r.login.credential = 'key';
    await r.ctx.dispatcher.dispatchTo(sideId, 'named order notification', 'system', {
      orderRef: { id }, sender: 'control-main', reDispatch: false,
    });
    assert.ok(lookups.includes(id), 'the real named-window route must read the authoritative order');
    assert.deepEqual(sent.map(row => row.id), [outcome === 'same' ? sideId : 'worker-main']);
    assert.equal(r.ctx.manager.get(sideId).side.collected === true, outcome !== 'same');
    const listed = (await r.api('GET', `/api/side-windows?ids=${sideId}`)).body.sides;
    assert.equal(listed.length, 1);
    assert.equal(listed[0].id, sideId);
    assert.equal(listed[0].side.parentThread, 'named-line', 'do not reroute to the order thread');
    assert.deepEqual((await r.api('GET', `/api/orders/${id}`)).body, before);
  });
});

test('same-brain queued orders keep each order billing consent through real MCP and drain', async t => {
  for (const [name, sequence, mode, opens] of [
    ['unconfirmed then confirmed', ['A', 'B'], 'mixed', false],
    ['confirmed then unconfirmed', ['B', 'A'], 'mixed', false],
    ['subscription needs no metered consent', ['A', 'B'], 'subscription', true],
    ['all orders confirmed', ['A', 'B'], 'confirmed', true],
  ]) await t.test(name, async t => {
    const r = await backend(t);
    await r.thread('billing-line');
    assert.equal((await r.api('PUT', '/api/workspaces/worker/side-limit', { limit: 0 })).status, 200);
    const main = await r.client('control-main');
    const ids = {};
    for (const letter of sequence) {
      const result = await main.callTool({ name: 'order_create', arguments: {
        title: letter, desc: 'queued billing consent', project: 'proj', assignee: 'worker',
        thread: 'billing-line', brain: SUB,
      } });
      assert.equal(result.isError, undefined, JSON.stringify(result));
      ids[letter] = payload(result).order.id;
      await settle(async () => (await r.api('GET', '/api/side-windows')).body.queued[0]?.count >= Object.keys(ids).length);
    }
    if (mode !== 'subscription') r.login.credential = 'key';
    const confirmed = mode === 'confirmed' ? ['A', 'B'] : mode === 'mixed' ? ['B'] : [];
    for (let i = 0; i < confirmed.length; i++) {
      const result = await main.callTool({ name: 'order_dispatch', arguments: {
        id: ids[confirmed[i]], brain: SUB, allow_metered: true,
      } });
      assert.equal(result.isError, undefined, JSON.stringify(result));
      await settle(async () => (await r.api('GET', '/api/side-windows')).body.queued[0]?.count >= 3 + i);
    }
    const before = {};
    for (const letter of ['A', 'B']) {
      before[letter] = (await r.api('GET', `/api/orders/${ids[letter]}`)).body;
      assert.equal(before[letter].allow_metered, confirmed.includes(letter));
    }
    const fallback = [];
    t.mock.method(r.ctx.manager.runtime('worker-main'), 'send', async text => {
      fallback.push(text); return { text: 'fixture reply' };
    });
    assert.equal((await r.api('PUT', '/api/workspaces/worker/side-limit', { limit: 1 })).status, 200);
    const listed = (await r.api('GET', '/api/side-windows')).body;
    assert.equal(listed.queued.length, 0);
    assert.equal(listed.sides.length, opens ? 1 : 0, 'no unconfirmed order may start a metered side');
    if (opens) assert.deepEqual(listed.sides[0].brain, { runner: 'pi', provider: SUB.provider, model: SUB.model });
    else {
      await settle(() => fallback.length >= 2);
      for (const id of Object.values(ids)) assert.ok(fallback.some(text => text.includes(id)));
    }
    for (const letter of ['A', 'B']) assert.deepEqual((await r.api('GET', `/api/orders/${ids[letter]}`)).body, before[letter]);
  });
});

test('real Inbox retries an opening order read network error without replacing the default brain', async t => {
  const main = { id: 'main', workspace: 'worker', transport: 'local', runner: 'pi', pi: { provider: DEFAULT.provider, model: DEFAULT.model },
    homeIdentity: { id: 'home-worker', aliases: [] }, workspaceIdentity: { id: 'home-worker', aliases: [] } };
  const r = openingRig({ rows: [main], home: true, orders: { 'APP-1': order(null) } });
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'order-brain-home-'));
  cleanupDirs.push(dir);
  let reads = 0, now = 0;
  const read = r.threads.orderRow;
  r.threads.orderRow = async id => {
    if (++reads === 2) throw Object.assign(new Error('temporary order read'), { code: 'network' });
    return read(id);
  };
  const waits = [], reports = [], logs = [];
  const dispatch = createSideDispatch({ openings: r.openings, rosterStore: r.rosterStore,
    threads: r.threads, queue: r.queue, homeBridge: {}, now: () => now,
    wait: async ms => { waits.push(ms); now += ms; }, say: text => logs.push(text),
    reportGroup: async (...args) => reports.push(args), reportMain: async (...args) => reports.push(args) });
  const delivery = new HomeDelivery({ manager: r.manager, directory: dir, connected: () => false,
    get: async () => ({}), post: async () => ({}), download: async () => Buffer.from(''), say() {} });
  delivery.sideRouter = dispatch;
  delivery.start();
  t.after(() => delivery.destroy());
  const inbox = new HomeInbox({ getWindows: () => r.manager.list(), observe: record => delivery.receive(record),
    baselineMessage() {}, orderPrefixes: ['APP'] });
  inbox.group({ type: 'message', sender: 'fixture-human', room: 'group-dev',
    content: 'APP-1 keep the default brain', to: ['home-worker'], order_id: 'APP-1' });
  await settle(() => r.opened.length > 0 || reports.length > 0);
  assert.deepEqual(reports, []);
  assert.deepEqual(waits, [15_000]);
  assert.equal(logs.filter(line => line.includes('分窗重试')).length, 1);
  assert.equal(r.opened.length, 1);
  assert.equal(r.opened[0].pi.model, DEFAULT.model);
  await settle(() => delivery.queue.pending(r.opened[0].id).length === 1);
  assert.equal(delivery.queue.pending('main').length, 0);
  assert.equal(delivery.queue.state.pending.length, 1);
});

test('routeWorkspace keeps an opening order read network error and reports once without retries', async () => {
  const r = openingRig({ home: true, orders: { 'APP-1': order(null) } });
  let reads = 0;
  const read = r.threads.orderRow;
  r.threads.orderRow = async id => {
    if (++reads === 2) throw Object.assign(new Error('temporary order read'), { code: 'network' });
    return read(id);
  };
  const reports = [], failures = [], waits = [];
  const dispatch = createSideDispatch({ openings: r.openings, rosterStore: r.rosterStore,
    threads: r.threads, queue: r.queue, homeBridge: {}, wait: async ms => waits.push(ms) });
  const result = await dispatch.routeWorkspace('worker', 'APP-1', () => assert.fail('must not deliver'),
    report => reports.push(report), { reportFailure: failure => failures.push(failure) });
  assert.equal(result.id, null);
  assert.equal(reads, 2);
  assert.deepEqual(waits, []);
  assert.equal(reports.length, 1);
  assert.equal(failures.length, 1);
  assert.equal(failures[0].code, 'network');
  assert.equal(reports[0].reason, 'temporary order read');
  assert.doesNotMatch(reports[0].reason, /单上的模型/);
  assert.equal(r.opened.length, 0);
});

test('a conflict can be resolved by re-dispatching the returned current brain', async t => {
  const r = await backend(t);
  await r.thread('reuse-line');
  const existing = await r.api('POST', '/api/main-agent/side-windows', {
    workspace: 'worker', thread: 'reuse-line', brain: DEFAULT,
  });
  assert.equal(existing.status, 201);
  const sent = [];
  t.mock.method(r.ctx.manager.runtime(existing.body.id), 'send', async text => { sent.push(text); return { text: 'fixture reply' }; });
  const main = await r.client('control-main');
  const conflict = await main.callTool({ name: 'order_create', arguments: {
    title: 'reuse current', desc: 'work', project: 'proj', assignee: 'worker', thread: 'reuse-line', brain: SUB,
  } });
  assert.equal(conflict.isError, true);
  assert.equal(payload(conflict).code, 'order_brain_conflict');
  assert.match(payload(conflict).error, /current.*brain/);
  const { id, current } = payload(conflict);
  const retried = await main.callTool({ name: 'order_dispatch', arguments: { id, brain: current } });
  assert.equal(retried.isError, undefined, JSON.stringify(retried));
  const saved = (await r.api('GET', `/api/orders/${id}`)).body;
  assert.equal(saved.status, 'assigned');
  assert.equal(sameBrain(saved.brain, current), true);
  await settle(() => sent.length === 1);
  const sides = (await r.api('GET', '/api/side-windows')).body.sides;
  assert.equal(sides.length, 1);
  assert.equal(sides[0].id, existing.body.id);
});

test('MCP reassign-and-dispatch rejects invalid brain requests without any partial write', async t => {
  for (const [name, caller, brain] of [
    ['metered unconfirmed', 'control-main', METERED],
    ['not main agent', 'audit-main', SUB],
    ['illegal field', 'control-main', { ...SUB, apiKey: 'not-a-key' }],
  ]) await t.test(name, async t => {
    const r = await backend(t);
    const created = await r.api('POST', '/api/orders', {
      title: name, assignee: 'worker', project_id: 'proj', brain: SUB,
    });
    assert.equal(created.status, 200);
    const id = created.body.id;
    const before = (await r.api('GET', `/api/orders/${id}`)).body;
    const client = await r.client(caller);
    const result = await client.callTool({ name: 'order_dispatch', arguments: { id, assignee: 'audit', brain } });
    assert.equal(result.isError, true, JSON.stringify(result));
    if (name === 'metered unconfirmed') assert.equal(payload(result).code, 'metered_confirmation_required');
    if (name === 'not main agent') assert.match(payload(result).error, /主 agent/);
    assert.deepEqual((await r.api('GET', `/api/orders/${id}`)).body, before);
  });
});

test('admission-time conflicting sides are refused by the post-admission brain check once', async () => {
  for (const collected of [true, false]) {
    const r = openingRig({ home: true, orders: { 'APP-1': order() } });
    const branchFor = r.threads.branchFor;
    r.threads.branchFor = async (...args) => {
      const branch = await branchFor(...args);
      r.roster.push({ id: 'late-side', workspace: 'worker', transport: 'local', runner: 'pi',
        pi: { provider: DEFAULT.provider, model: DEFAULT.model },
        side: { parentThread: 'topic', branch: branch.name, collected } });
      return branch;
    };
    const reports = [];
    const dispatch = createSideDispatch({ openings: r.openings, rosterStore: r.rosterStore,
      threads: r.threads, queue: r.queue, homeBridge: {} });
    const result = await dispatch.routeWorkspace('worker', 'APP-1', () => assert.fail('must not deliver'), report => reports.push(report));
    assert.equal(result.id, null);
    assert.equal(reports.length, 1);
    assert.match(reports[0].reason, /default.*chosen/);
    assert.equal(r.opened.length, 0);
    assert.equal(r.resumed.length, 0);
  }
});

test('dispatch card errors reach Express as HTTP 500 without an unhandled rejection', async t => {
  const r = await backend(t);
  const created = await r.api('POST', '/api/orders', { title: 'card failure', assignee: 'worker', project_id: 'proj' });
  assert.equal(created.status, 200);
  const id = created.body.id;
  const emit = bus.emit;
  t.mock.method(bus, 'emit', function (event, ...args) {
    if (event === 'group:post' && args[0]?.broadcast?.type === 'order_card' && args[0].broadcast.order_id === id) {
      throw new Error('fixture card failed after commit');
    }
    return emit.call(this, event, ...args);
  });
  const rejections = [];
  const onRejection = error => rejections.push(error);
  process.on('unhandledRejection', onRejection);
  t.after(() => process.off('unhandledRejection', onRejection));
  const response = await fetch(`${r.base}/api/orders/${id}/dispatch`, {
    method: 'POST', headers: { Authorization: `Bearer ${TOKEN}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ actor: 'control-main' }), signal: AbortSignal.timeout(2000),
  });
  assert.equal(response.status, 500);
  await response.text();
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(rejections, []);
  assert.equal((await r.api('GET', `/api/orders/${id}`)).body.status, 'assigned');
});

test('order opening resolves effort from order then workspace then template without changing the order', async t => {
  for (const [name, requested, stored, template, expected] of [
    ['order', 'xhigh', 'high', 'medium', 'xhigh'],
    ['workspace', undefined, 'high', 'medium', 'high'],
    ['template', undefined, undefined, 'medium', 'medium'],
    ['runner default', undefined, undefined, undefined, null],
  ]) await t.test(name, async t => {
    const r = await backend(t);
    const remembered = await r.api('PUT', '/api/main-agent/workspaces/worker/brain', {
      brain: { ...DEFAULT, ...(stored ? { effort: stored } : {}) },
    });
    assert.equal(remembered.status, 200);
    if (template) assert.equal((await r.api('PATCH', '/api/agents/worker-main/settings', { effort: template })).status, 200);
    await r.thread('effort-line');
    const brain = { ...SUB, ...(requested ? { effort: requested } : {}) };
    const main = await r.client('control-main');
    const created = await main.callTool({ name: 'order_create', arguments: {
      title: name, desc: 'work', project: 'proj', assignee: 'worker', thread: 'effort-line', brain,
    } });
    assert.equal(created.isError, undefined, JSON.stringify(created));
    let side;
    await settle(async () => { side = (await r.api('GET', '/api/side-windows')).body.sides[0]; return Boolean(side); });
    assert.equal(r.ctx.manager.get(side.id).effort ?? null, expected);
    assert.equal(side.effort, expected);
    const saved = (await r.api('GET', `/api/orders/${payload(created).order.id}`)).body;
    assert.deepEqual(saved.brain, brain, 'opening-time inheritance never writes back to the order');
  });
});

test('App-only Pi providers open without a main using the same startup as login', async t => {
  for (const source of ['workspace', 'order']) await t.test(source, async t => {
    const r = await backend(t, { workerMain: false });
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'app-pi-brain-'));
    cleanupDirs.push(root);
    const located = { appContext: true, entry: path.join(root, 'index.js'), cli: path.join(root, 'cli.js'),
      executable: process.execPath, authDir: path.join(root, 'auth'), version: 'fixture' };
    const provider = { id: 'app-only-provider', name: 'App-only', auth: { apiKey: { name: 'key' } } };
    const model = { id: 'app-only-model', name: 'App model', provider: provider.id };
    const runtime = {
      async refresh() {}, getProviders: () => [provider], getProvider: id => id === provider.id ? provider : null,
      getModels: () => [model], getProviderAuthStatus: () => ({ configured: true, source: 'stored' }),
      async listCredentials() { return [{ providerId: provider.id, type: 'api_key' }]; },
    };
    const pi = new PiLogin({ source: { locate: () => located }, importModule: async () => ({ ModelRuntime: {
      async create(options) {
        assert.equal(options.authPath, path.join(located.authDir, 'auth.json'));
        assert.equal(options.modelsPath, path.join(located.authDir, 'models.json'));
        return runtime;
      },
    } }) });
    const service = new LoginService({ pi, claude: { async provider() { return { id: 'claude', loggedIn: false }; } },
      acp: { kiro: { async provider() { return { id: 'kiro', name: 'Kiro', authTypes: ['oauth'], loggedIn: false }; }, async listModels() { return []; }, destroy() {} } },
      connection: () => null });
    t.after(() => service.destroy());
    for (const name of ['piWindowStartup', 'listProviders', 'listModels']) {
      t.mock.method(r.login, name, service[name].bind(service));
    }
    const loginReply = await pi.login(provider.id, 'api_key', { prompt: () => assert.fail('already logged in') }, model.id);
    const spawns = [];
    r.ctx.manager.deps.spawn = (command, args, options) => {
      spawns.push({ command, args, env: options.env });
      return fakeProcess(command, args);
    };
    const brain = { runner: 'pi', provider: provider.id, model: model.id, permissions: 'ask' };
    if (source === 'workspace') {
      assert.equal((await r.api('PUT', '/api/main-agent/workspaces/worker/brain', { brain })).status, 200);
    }
    await r.thread('app-line');
    const main = await r.client('control-main');
    const created = await main.callTool({ name: 'order_create', arguments: {
      title: source, desc: 'work', project: 'proj', assignee: 'worker', thread: 'app-line',
      ...(source === 'order' ? { brain, allow_metered: true } : {}),
    } });
    assert.equal(created.isError, undefined, JSON.stringify(created));
    let side;
    await settle(async () => { side = (await r.api('GET', '/api/side-windows')).body.sides[0]; return Boolean(side) && spawns.length > 0; });
    const config = r.ctx.manager.get(side.id);
    assert.deepEqual(config.pi.command, loginReply.pi.command);
    assert.deepEqual(config.pi.env, loginReply.pi.env);
    assert.equal(config.side.parent, undefined, 'there is no worker main to copy');
    assert.equal(config.pi.env.PI_CODING_AGENT_DIR, located.authDir);
    assert.equal(config.pi.provider, provider.id);
    assert.equal(config.pi.model, model.id);
    for (const spawn of spawns) {
      assert.equal(spawn.command, located.executable);
      assert.equal(spawn.args[0], located.cli);
      assert.equal(spawn.env.PI_CODING_AGENT_DIR, located.authDir);
      assert.equal(spawn.env.ELECTRON_RUN_AS_NODE, '1');
    }
    assert.equal((await r.api('GET', `/api/orders/${payload(created).order.id}`)).body.status, 'assigned');
  });
});

for (const [name, row] of [
  ['unspecified', order(null)],
  ['non-assignee', order(SUB, { assignee: 'audit' })],
]) {
  test(`queued manual brain survives ${name} order at drain (C-011)`, async () => {
    const r = openingRig({ busy: true, orders: { 'APP-1': row } });
    assert.equal((await r.openings.open({ workspaceId: 'worker', topic: 'topic', brain: SUB })).queued, true);
    assert.equal((await r.open()).queued, true);
    r.free();
    await r.queue.drain('worker');
    assert.deepEqual(r.opened.map(config => config.pi.model), [SUB.model]);
    assert.deepEqual(r.failures, []);
  });
}
