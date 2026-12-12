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
const { spawn, spawnSync } = require('node:child_process');
const { EventEmitter, once } = require('node:events');
const { load, normalizeAgent, validateAgents } = require('../src/config');
const { open } = require('../src/db');
const { ensure } = require('../src/lib/schema-metadata');
const { createRosterStore } = require('../src/lib/roster-store');
const { createSideWindows } = require('../src/lib/side-window');
const { loadHomeWake } = require('../src/lib/home-wake-config');
const { LogBook } = require('../src/lib/logbook');
const { AgentManager } = require('../src/lib/agent-manager');
const backgroundMessage = require('../src/lib/background-message');
const { createSideCollectOnMerge } = require('../src/lib/side-collect-on-merge');
const bus = require('../src/lib/event-bus');
const assertPrivateFile = require('./assert-private-file');
const { skipOnWindows } = require('./posix-only');
const perms = require('./permission-fixture');

const secret = 'fixture-home-token-not-a-real-key';
const privateText = 'only-in-test-private-body-不可写入日志';
const identity = { id: 'fixture-mouse', aliases: ['潮', 'fixture-mouse'] };
const legacyWindow = { id: 'one', displayName: 'not-a-home-identity', workDir: '/tmp/one', homeIdentity: identity };
const window = { ...legacyWindow, workspace: 'ws', workspaceIdentity: identity, mouseName: '潮' };
const localWindow = { ...window, transport: 'local' };
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
async function until(check) {
  for (let i = 0; i < 300; i++) { if (check()) return; await sleep(10); }
  assert.fail('home bridge condition did not settle');
}
// The root suite runs on a saturated machine: give the fixtures that wait on a real
// read of the fake home room for it to come back.
async function untilLong(check) {
  for (let i = 0; i < 3000; i++) { if (check()) return; await sleep(10); }
  assert.fail('home bridge condition did not settle');
}
const attempted = (agent, key) => JSON.stringify([agent, `wake:${key}`]);
function directory(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'home-bridge-'));
  cleanupDirs.push(dir);
  return dir;
}
// the bridge's own reports: presence and the roster push are the only allowed POSTs
const HOME_POST_PATHS = ['/api/agents/presence', '/api/group/roster'];
const onlyReadsAndReports = req => req.method === 'GET' || HOME_POST_PATHS.includes(req.path);
async function home(t) {
  const streams = new Map(), requests = [], history = [], pending = [], data = new Map();
  const state = { history, pending, streams, requests, data, fail: null, heldPresence: [], holdPresence: false,
    heldProjects: [], holdProjects: false, acks: [] };
  const server = http.createServer((req, res) => {
    requests.push({ method: req.method, path: req.url, authorized: req.headers.authorization === `Bearer ${secret}` });
    if (req.url === '/api/agents/presence' && state.holdPresence) { state.heldPresence.push(res); return; }
    if (req.url === '/api/projects' && state.holdProjects) { state.heldProjects.push(res); return; }
    if (state.fail === 'hang') return;
    if (state.fail === 302) { res.writeHead(302, { Location: '/must-not-follow' }); res.end(); return; }
    if (state.fail === 503) { res.writeHead(503); res.end(secret); return; }
    if (state.fail === 401 || req.headers.authorization !== `Bearer ${secret}`) { res.writeHead(401); res.end(secret); return; }
    if (req.url.endsWith('/ack') && req.method === 'POST') {
      let raw = '';
      req.on('data', chunk => { raw += chunk; });
      req.on('end', () => {
        requests.push({ method: req.method, path: req.url, authorized: true });
        state.acks.push({ path: req.url, body: raw ? JSON.parse(raw) : null });
        res.setHeader('Content-Type', 'application/json');
        res.end('{"ok":true}');
      });
      return;
    }
    if (req.url.includes('/events')) {
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      res.write(': connected\n\n');
      const clients = streams.get(req.url) || new Set(); clients.add(res); streams.set(req.url, clients);
      req.on('close', () => clients.delete(res));
      return;
    }
    res.setHeader('Content-Type', 'application/json');
    if (req.url.startsWith('/api/group/history')) {
      // Shape rule: only `paged=1` reads number rows; an un-paged pull strips id.
      const paged = new URL(req.url, 'http://fake-home').searchParams.get('paged') === '1';
      const rows = history.map(row => ({ ...row }));
      if (!paged) rows.forEach(row => delete row.id);
      res.end(JSON.stringify({ messages: rows }));
    }
    else if (req.url === '/api/dm/pending') res.end(JSON.stringify({ pending }));
    else if (data.has(req.url)) res.end(JSON.stringify(data.get(req.url)));
    else { res.writeHead(404); res.end(); }
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => { server.closeAllConnections(); server.close(); });
  state.url = `http://127.0.0.1:${server.address().port}`;
  state.send = (channel, event) => {
    const bytes = Buffer.from(`data: ${JSON.stringify(event)}\r\n\r\n`);
    for (const res of streams.get(channel) || []) {
      const cut = bytes.indexOf(Buffer.from('潮')) + 1;
      res.write(bytes.subarray(0, cut)); res.write(bytes.subarray(cut));
    }
  };
  return state;
}
function bridge(t, dir, privateHome, publicHome = privateHome, options = {}) {
  const HomeBridge = require('../src/lib/HomeBridge');
  const tokenFile = path.join(dir, 'token.json');
  fs.writeFileSync(tokenFile, JSON.stringify({ token: secret }), { mode: 0o600 });
  const logbook = new LogBook(dir);
  const getWindows = options.getWindows || (() => [window]);
  const getStatus = options.getStatus || (() => Object.fromEntries(getWindows().map(item => [item.id, { state: 'error', queueLength: 0 }])));
  const sends = [];
  const manager = Object.assign(new EventEmitter(), {
    list: getWindows, get: id => getWindows().find(item => item.id === id),
    status: getStatus,
    sendBackgroundMessage: async (id, message, received) => {
      sends.push({ id, message, received });
      if (options.sendBackgroundMessage) return options.sendBackgroundMessage(id, message, received);
      received.onStart?.('fixture-session');
      return { text: '' };
    },
  });
  const instance = new HomeBridge({
    config: { privateUrl: privateHome.url, publicUrl: publicHome.url, tokenFile,
      group: options.group === undefined ? { room: 'group-dev', name: 'Home', members: [] } : options.group },
    manager, directory: dir, logbook,
    timing: { poll: 60, probe: 150, retry: 30, cap: 300, request: 100 },
    ...options,
  });
  t.after(() => { instance.destroy(); logbook.close(); });
  return { instance, manager, tokenFile, logbook, sends,
    observations: () => logbook.query({ limit: 200 }).entries.filter(row => row.kind === 'home-receive') };
}
function row(n, content = '@潮 ' + privateText, extra = {}) {
  // Server rows are numbered; the fake strips `id` on un-paged reads, so a
  // pull that forgets `paged=1` loses the number and the view assertions catch it.
  return { id: n, ts: new Date(1_700_000_000_000 + n).toISOString(), room: 'group-dev', content, metadata: JSON.stringify({ sender: 'fixture-owner', ...extra }) };
}
function event(history) {
  return { ...history, ts: undefined, metadata: undefined, type: 'message', ...JSON.parse(history.metadata) };
}
function wakeHarness(t, options = {}) {
  const HomeWake = require('../src/lib/HomeWake');
  const dir = options.dir || directory(t);
  const wakeDir = options.wakeDir || path.join(dir, 'wake');
  const stateFile = options.stateFile || path.join(dir, 'home-wake-state.json');
  const ids = options.ids || ['fixture-mouse'];
  let now = options.now ?? 1_000_000;
  let windows = options.windows || [localWindow];
  let statuses = options.statuses || { one: { state: 'busy', queueLength: 0 } };
  let homePending = Boolean(options.homePending);
  const sends = [], logs = [];
  const manager = {
    list: () => windows,
    get: id => windows.find(item => item.id === id),
    runtime: () => null,
    status: () => statuses,
    sendBackgroundMessage: async (id, message, received) => {
      sends.push({ id, message, received });
      if (options.send) return options.send({ id, message, received });
      received.onStart?.('fixture-session');
      return { text: '' };
    },
  };
  const delivery = {
    hasPending: id => typeof options.hasPending === 'function'
      ? options.hasPending(id) : homePending,
    prepareWindow: options.prepareWindow || (async (id, text) => ({ id, text })),
    hasQueuedSignal: options.hasQueuedSignal,
  };
  const config = options.config === undefined
    ? { enabled: true, dir: wakeDir, ids, stateFile }
    : options.config;
  const wake = new HomeWake({ config, manager, delivery, directory: dir,
    say: (level, text, meta) => logs.push({ level, text, meta }), now: () => now,
    ...(options.defaultInterval ? {} : { intervalMs: 60 * 60 * 1000 }), staleMs: options.staleMs });
  t.after(() => wake.destroy());
  return {
    dir, wakeDir, stateFile, wake, manager, delivery, sends, logs,
    start: () => wake.start(),
    tick: () => wake.tick(),
    setNow: value => { now = value; },
    setWindows: value => { windows = value; },
    setStatuses: value => { statuses = value; },
    setHomePending: value => { homePending = value; },
    write(name, body) {
      fs.mkdirSync(wakeDir, { recursive: true });
      const file = path.join(wakeDir, name);
      fs.writeFileSync(file, typeof body === 'string' ? body : JSON.stringify(body));
      return file;
    },
    readState: () => JSON.parse(fs.readFileSync(stateFile, 'utf8')),
  };
}

test('home configuration is absent by default; identities are explicit and validated', t => {
  const dir = directory(t);
  fs.writeFileSync(path.join(dir, 'agents.json'), JSON.stringify({ agents: [legacyWindow] }));
  assert.equal(load({ root: dir }).config.homeBridge, null);
  fs.mkdirSync(path.join(dir, 'data'));
  fs.writeFileSync(path.join(dir, 'data/home-bridge.json'), JSON.stringify({ privateUrl: 'http://127.0.0.1:8000', publicUrl: 'https://home.example', tokenFile: './home-token.json' }));
  assert.deepEqual(load({ root: dir }).config.homeBridge, { privateUrl: 'http://127.0.0.1:8000', publicUrl: 'https://home.example', tokenFile: path.join(dir, 'data/home-token.json'), kind: 'external' });
  assert.deepEqual(normalizeAgent(legacyWindow).homeIdentity, identity);
  assert.equal(normalizeAgent({ id: 'unclaimed', displayName: '潮', workDir: '/tmp/unclaimed' }).homeIdentity, undefined);
  for (const homeIdentity of [{ id: 'not an id', aliases: [] }, { id: 'fixture-mouse', aliases: [''] }, { id: 'fixture-mouse', aliases: '潮' }]) {
    assert.ok(validateAgents([{ ...legacyWindow, homeIdentity }]).errors.length);
  }
  assert.ok(validateAgents([legacyWindow, { ...legacyWindow, id: 'two', workDir: '/tmp/two', displayName: 'second' }]).errors.some(error => error.includes('homeIdentity')));
  const workspace = { id: 'locked', displayName: 'locked', workDir: '/tmp/locked', mouse: { displayName: 'locked', runner: 'claude' } };
  assert.ok(validateAgents([{ id: 'locked-window', workspace: 'locked', homeIdentity: identity }], [workspace]).errors.some(error => error.includes('homeIdentity')));
  const file = path.join(dir, 'data/home-bridge.json');
  const validBridge = { privateUrl: 'http://127.0.0.1:8000', publicUrl: 'https://home.example', tokenFile: './home-token.json' };
  fs.writeFileSync(file, JSON.stringify({ ...validBridge, senderNames: { 'fixture-owner': 'Fixture Owner' } }));
  assert.deepEqual(load({ root: dir }).config.homeBridge.senderNames, { 'fixture-owner': 'Fixture Owner' });
  for (const senderNames of [null, [], secret, 42, { fixture: 42 }, { fixture: { secret } }]) {
    fs.writeFileSync(file, JSON.stringify({ ...validBridge, senderNames }));
    assert.throws(() => load({ root: dir }), error => error.message.includes('senderNames') && !error.message.includes(secret));
  }
  fs.writeFileSync(file, JSON.stringify({ ...validBridge, orderPrefixes: ['ABC', 'XYZ'] }));
  assert.deepEqual(load({ root: dir }).config.homeBridge.orderPrefixes, ['ABC', 'XYZ']);
  for (const orderPrefixes of [null, 'ABC', {}, ['a'], ['A'], ['ABCDEFGHI'], ['AB|CD'], [42], [secret]]) {
    fs.writeFileSync(file, JSON.stringify({ ...validBridge, orderPrefixes }));
    assert.throws(() => load({ root: dir }), error => error.message.includes('orderPrefixes') && !error.message.includes(secret));
  }
  fs.writeFileSync(file, JSON.stringify({ ...validBridge, humanField: 'pending_owner' }));
  assert.equal(load({ root: dir }).config.homeBridge.humanField, 'pending_owner');
  for (const humanField of ['', 'Pending_owner', 'pending-owner', 42, null, secret]) {
    fs.writeFileSync(file, JSON.stringify({ ...validBridge, humanField }));
    assert.throws(() => load({ root: dir }), error => error.message.includes('humanField') && !error.message.includes(secret));
  }
  fs.writeFileSync(file, JSON.stringify({ ...validBridge, mainAgentMention: '  main-agent  ' }));
  assert.equal(load({ root: dir }).config.homeBridge.mainAgentMention, 'main-agent');
  for (const mainAgentMention of ['', '@main-agent', 'main\nagent', 42, null, secret.repeat(8)]) {
    fs.writeFileSync(file, JSON.stringify({ ...validBridge, mainAgentMention }));
    assert.throws(() => load({ root: dir }), error => error.message.includes('mainAgentMention')
      && !error.message.includes(secret));
  }
  fs.writeFileSync(file, JSON.stringify({ ...validBridge, humanMention: '  fixture-human  ' }));
  assert.equal(load({ root: dir }).config.homeBridge.humanMention, 'fixture-human');
  for (const humanMention of ['', '@fixture-human', 'fixture\nhuman', 42, null, secret.repeat(8)]) {
    fs.writeFileSync(file, JSON.stringify({ ...validBridge, humanMention }));
    assert.throws(() => load({ root: dir }), error => error.message.includes('humanMention')
      && !error.message.includes(secret));
  }
  for (const replyHints of [{}, { dm: 'sample-reply {name}' },
    { dm: 'sample-reply {name} {as}', group: 'sample-publish {as}', notGroupTurn: 'sample-publish --to。' },
    { dm: 'x'.repeat(300) }]) {
    fs.writeFileSync(file, JSON.stringify({ ...validBridge, replyHints }));
    assert.deepEqual(load({ root: dir }).config.homeBridge.replyHints, replyHints);
  }
  for (const [label, replyHints] of [
    ['extra key', { extra: secret }], ['non-string', { dm: 42 }], ['empty', { group: '' }],
    ['line break', { notGroupTurn: 'sample\nreply' }], ['too long', { dm: secret.repeat(30) }],
    ['not an object', null], ['array', []], ['blank', { dm: '   ' }],
  ]) {
    fs.writeFileSync(file, JSON.stringify({ ...validBridge, replyHints }));
    assert.throws(() => load({ root: dir }), error => error.message.includes('replyHints') && !error.message.includes(secret), label);
  }
  fs.writeFileSync(file, JSON.stringify({ ...validBridge, kind: 'mousecrew' }));
  assert.equal(load({ root: dir }).config.homeBridge.kind, 'mousecrew');
  for (const kind of ['external', 'Mousecrew', '', 42, null, {}, secret]) {
    fs.writeFileSync(file, JSON.stringify({ ...validBridge, kind }));
    assert.throws(() => load({ root: dir }), error => error.message.includes('kind') && !error.message.includes(secret));
  }
  for (const raw of [secret, JSON.stringify({ privateUrl: `http://${secret}@example.com`, publicUrl: 'https://home.example', tokenFile: './token.json' }), JSON.stringify({ token: secret })]) {
    fs.writeFileSync(file, raw);
    assert.throws(() => load({ root: dir }), error => !error.message.includes(secret) && error.message.includes('home-bridge.json'));
  }
});

test('invalid heartbeat configuration disables only heartbeat and keeps the home connection', async t => {
  const dir = directory(t), fake = await home(t);
  fs.writeFileSync(path.join(dir, 'agents.json'), JSON.stringify({ agents: [legacyWindow] }));
  const data = path.join(dir, 'data');
  fs.mkdirSync(data);
  fs.writeFileSync(path.join(data, 'heartbeat.txt'), '[FAKE_PRIVATE_CONDITION] hidden');
  fs.writeFileSync(path.join(data, 'home-heartbeat.json'), JSON.stringify({
    schedule: { 'fixture-mouse': [10] }, template: './heartbeat.txt',
  }));
  const invalid = load({ root: dir });
  const heartbeat = invalid.config.homeHeartbeat;
  assert.equal(heartbeat.enabled, false);
  assert.equal(JSON.stringify(heartbeat).includes('FAKE_PRIVATE_CONDITION'), false);
  const h = bridge(t, dir, fake, fake, { heartbeatConfig: heartbeat });
  h.instance.start();
  await until(() => h.instance.status().connected);
  assert.equal(h.instance.status().connected, true);
  assert.equal(h.instance.status().heartbeat.enabled, false);
  assert.equal(h.logbook.query({ q: 'FAKE_PRIVATE_CONDITION' }).entries.length, 0);
});

test('a real home order card broadcasts one local order update; ordinary chat does not', async t => {
  const dir = directory(t), fake = await home(t);
  const workspaces = [{ id: 'ws', displayName: '潮', workDir: dir, homeIdentity: identity }];
  const raw = [
    { id: 'one', displayName: '潮', workspace: 'ws', transport: 'terminal', terminal: { adapter: 'none' } },
    { id: 'side-one', displayName: '潮 · main-line', workspace: 'ws', transport: 'terminal',
      terminal: { adapter: 'none' }, side: { parent: 'one', branch: 'branch-line',
        parentThread: 'main-line', collected: false, resume: 'session' } },
  ];
  const registry = new Map(raw.map((row) => [row.id, normalizeAgent(row, workspaces)]));
  const h = bridge(t, dir, fake, fake, { getWindows: () => [...registry.values()] });
  const runtime = { state: 'idle', proc: {}, currentJob: null, backgroundTaskCount: () => 0,
    _backgroundWakePending: false, _backgroundTurn: null, _claudeFollowupsPending: [],
    status: () => ({ context: { tokens: 0 }, compactions: 0 }),
    stop() { this.state = 'stopped'; this.proc = null; } };
  h.manager.runtime = (id) => id === 'side-one' ? runtime : null;
  h.manager.rename = (id, config) => { if (!registry.has(id)) return false; registry.set(id, config); return true; };
  const store = open(path.join(dir, 'side.db'));
  ensure(store.db);
  t.after(() => store.close());
  fs.writeFileSync(path.join(dir, 'agents.json'), JSON.stringify({ workspaces, agents: raw }));
  const rosterStore = createRosterStore({ manager: h.manager, identity: { replace() {} },
    workspace: { refresh() {} }, config: { workspaces }, roster: raw,
    agentsFile: path.join(dir, 'agents.json') });
  const sides = createSideWindows({ manager: h.manager, rosterStore, store,
    homeBridge: h.instance, logbook: h.logbook });
  createSideCollectOnMerge({ manager: h.manager, sides,
    mainAgent: { resolve: () => ({ workspace: 'none', window: null, problem: 'missing' }) },
    rosterStore: { roster: [], workspaces: [], commitRoster() {} },
    identity: { sameMouse: () => false }, logbook: { append() {} }, queue: { onWaiting() {}, waitingIn: () => 0 } });
  fake.data.set('/api/orders/APP-1', { id: 'APP-1', thread: 'main-line', status: 'closed',
    timeline: JSON.stringify([{ from: 'auditing', status: 'closed' }]) });
  fake.data.set('/api/orders?brief=1&thread=main-line', [{ id: 'APP-1', thread: 'main-line', status: 'closed',
    title: 'fixture', assignee: 'fixture-mouse' }]);
  fake.data.set('/api/threads/branch-line', { thread: 'branch-line', holder: 'other-window' });
  const updates = [];
  const cards = [];
  const receive = payload => updates.push(payload);
  bus.on('group:broadcast', receive);
  h.manager.on('order-card', payload => cards.push(payload));
  t.after(() => bus.off('group:broadcast', receive));
  h.instance.start();
  await until(() => h.instance.status().connected);
  fake.send('/api/group/events?rooms=all', {
    actor: 'auditor', assignee: 'fixture-mouse', comment: 'done', from_status: 'auditing',
    order_id: 'APP-1', room: 'group-dev', title: 'fixture', to_status: 'closed', type: 'order_card',
  });
  await until(() => updates.length === 1);
  fake.send('/api/group/events?rooms=all', {
    type: 'message', sender: 'fixture-owner', room: 'group-dev', content: '聊天里提到 APP-1',
  });
  await sleep(20);
  assert.deepEqual(updates, [{ type: 'order_update', order_id: 'APP-1', what: 'home' }]);
  assert.equal(cards.length, 1);
  assert.deepEqual(cards[0], {
    actor: 'auditor', assignee: 'fixture-mouse', comment: 'done', from_status: 'auditing',
    order_id: 'APP-1', room: 'group-dev', title: 'fixture', to_status: 'closed', type: 'order_card',
  });
  await until(() => sides.list()[0].side.collected === true);
  assert.equal(sides.list()[0].side.collected, true);
  assert.equal(h.sends.some((entry) => entry.id === 'side-one'
    && entry.message.includes('APP-1') && entry.message.includes('thread_log')), true);
});

test('native home order consumers include linked work in side opening and collect it after merge', async t => {
  const dir = directory(t), fake = await home(t);
  const workspaces = [{ id: 'ws', displayName: '潮', workDir: dir, homeIdentity: identity }];
  const raw = [{ id: 'one', displayName: '潮', workspace: 'ws', transport: 'terminal', terminal: { adapter: 'none' } }];
  const registry = new Map(raw.map(row => [row.id, normalizeAgent(row, workspaces)]));
  const h = bridge(t, dir, fake, fake, {
    getWindows: () => [...registry.values()],
    config: { kind: 'mousecrew', privateUrl: fake.url, publicUrl: fake.url,
      tokenFile: path.join(dir, 'token.json'), group: { room: 'group-dev', name: 'Home', members: [] } },
  });
  const runtime = { state: 'idle', proc: {}, currentJob: null, backgroundTaskCount: () => 0,
    _backgroundWakePending: false, _backgroundTurn: null, _claudeFollowupsPending: [],
    status: () => ({ context: { tokens: 0 }, compactions: 0 }),
    stop() { this.state = 'stopped'; this.proc = null; } };
  h.manager.runtime = id => id === 'side-one' ? runtime : null;
  h.manager.add = config => {
    if (registry.has(config.id)) return false;
    registry.set(config.id, config);
    return true;
  };
  h.manager.rename = (id, config) => { if (!registry.has(id)) return false; registry.set(id, config); return true; };
  const store = open(path.join(dir, 'side.db'));
  ensure(store.db);
  t.after(() => store.close());
  const agentsFile = path.join(dir, 'agents.json');
  fs.writeFileSync(agentsFile, JSON.stringify({ workspaces, agents: raw }));
  const rosterStore = createRosterStore({ manager: h.manager, identity: { replace() {} },
    workspace: { refresh() {} }, config: { workspaces }, roster: raw, agentsFile });
  const sides = createSideWindows({ manager: h.manager, rosterStore, store,
    homeBridge: h.instance, logbook: h.logbook });
  createSideCollectOnMerge({ manager: h.manager, sides,
    mainAgent: { resolve: () => ({ workspace: 'none', window: null, problem: 'missing' }) },
    rosterStore, identity: require('../src/lib/identity').buildIdentity([...registry.values()], workspaces),
    logbook: h.logbook, say() {}, queue: { onWaiting() {}, waitingIn: () => 0 } });
  const order = { id: 'APP-1', thread: 'main-line', status: 'in_progress',
    title: 'linked native work', assignee: 'fixture-mouse' };
  fake.data.set('/api/projects', []);
  fake.data.set('/api/threads/main-line', { name: 'main-line', owner: 'home-owner', status: 'building' });
  fake.data.set('/api/threads/branch-line', { name: 'branch-line', holder: 'other-window' });
  fake.data.set('/api/orders?brief=1&thread=main-line', [order]);
  h.instance.start();
  await until(() => h.instance.status().connected);
  const opened = await sides.open({ entry: {
    id: 'side-one', displayName: '潮 · main-line', workspace: 'ws', transport: 'terminal',
    terminal: { adapter: 'none' }, side: { parent: 'one', branch: 'branch-line',
      parentThread: 'main-line', collected: false, resume: 'session' },
  } });
  assert.equal(opened.ok, true);
  const opening = h.sends.find(entry => entry.id === 'side-one' && entry.received.caller === 'side-window');
  assert.ok(opening);
  assert.ok(opening.message.includes('APP-1｜in_progress｜linked native work'));
  assert.ok(fake.requests.some(req => req.method === 'GET' && req.path === '/api/orders?brief=1&thread=main-line' && req.authorized));
  assert.equal(sides.list()[0].side.collected, false);
  order.status = 'closed';
  fake.data.set('/api/orders/APP-1', { ...order,
    timeline: [{ from: 'auditing', status: 'closed' }] });
  const collected = new Promise(resolve => h.manager.on('side:collect', event => {
    if (event.agent === 'side-one' && event.phase === 'end') resolve();
  }));
  fake.send('/api/group/events?rooms=all', {
    actor: 'auditor', assignee: 'fixture-mouse', from_status: 'auditing', order_id: 'APP-1',
    room: 'group-dev', title: order.title, to_status: 'closed', type: 'order_card',
  });
  await until(() => sides.list()[0].side.collected === true);
  await collected;
  assert.equal(runtime.state, 'stopped');
  assert.equal(JSON.parse(fs.readFileSync(agentsFile, 'utf8')).agents.find(row => row.id === 'side-one').side.collected, true);
  assert.ok(h.sends.some(entry => entry.id === 'side-one'
    && entry.message.includes('APP-1 · closed · linked native work') && entry.message.includes('thread_log')));
});

test('home receive builds a silent baseline, deduplicates real SSE/history and DM, and never writes home', async t => {
  const dir = directory(t), fake = await home(t);
  fake.history.push(...Array.from({ length: 200 }, (_, i) => row(i)));
  let windows = [window, { id: 'unclaimed', displayName: '潮' }];
  const h = bridge(t, dir, fake, fake, { getWindows: () => windows });
  h.instance.start();
  await until(() => h.instance.status().connected);
  assert.equal(h.instance.status().baselineCount, 200);
  assert.deepEqual(h.observations(), []);
  // The baseline pull asked for `paged=1`, so the fake numbered the rows and
  // the view snapshot can anchor paging on the earliest numbered row.
  // id=0 is not a positive integer, so that row stays unnumbered and the
  // cursor anchor skips it (shape rule: ids start at 1).
  assert.equal(h.instance.group.messages[0].homeMessageId, null);
  assert.equal(h.instance.group.messages[1].homeMessageId, 1);
  assert.equal(h.instance.group.snapshot().older, '1');
  const next = row(201);
  fake.send('/api/group/events?rooms=all', event(next));
  await until(() => h.observations().length === 1);
  fake.history.push({ ...next, ts: next.ts.replace('T', ' ').replace('Z', '') });
  const card = row(202, '@潮 card-body', { type: 'order_card' });
  fake.history.push(card); fake.send('/api/group/events?rooms=all', event(card));
  await until(() => fake.requests.filter(req => req.path.includes('history')).length >= 3);
  assert.equal(h.observations().length, 1);
  assert.equal(h.observations()[0].agent, 'one');
  const self = row(203, '@潮 self', { sender: 'fixture-mouse' });
  fake.send('/api/group/events?rooms=all', event(self));
  await until(() => h.observations().length === 2);
  assert.equal(h.observations()[1].agent, null);
  const caps = row(204, '@FIXTURE-MOUSE upper'); fake.send('/api/group/events?rooms=all', event(caps));
  await until(() => h.observations().length === 3);
  assert.equal(h.observations()[2].agent, null);
  const dm = { type: 'dm', target: 'fixture-mouse', dmId: 'dm-one', sender: 'fixture-owner', content: privateText };
  fake.send('/api/dm/events', dm); fake.pending.push(dm);
  fake.send('/api/dm/events', { ...dm, target: 'other', dmId: 'dm-other' });
  await until(() => h.observations().length === 4);
  await until(() => fake.requests.filter(req => req.path.includes('pending')).length >= 3);
  assert.equal(h.observations().length, 4);
  windows = [{ ...window, id: 'two' }];
  fake.send('/api/group/events?rooms=all', event(row(205)));
  await until(() => h.observations().length === 5);
  assert.equal(h.observations().at(-1).agent, 'two');
  windows = [{ ...window, id: 'two' }, { id: 'three', workspace: 'ws2',
    homeIdentity: { id: 'fixture-second-window', aliases: ['桨窗'] },
    workspaceIdentity: { id: 'fixture-second', aliases: ['桨'] }, mouseName: '桨' }];
  fake.send('/api/group/events?rooms=all', event(row(206, '@潮 @桨 ' + privateText)));
  await until(() => h.observations().length === 7);
  assert.deepEqual(h.observations().slice(-2).map(line => line.agent), ['two', 'three']);
  assert.equal(JSON.parse(h.observations().at(-1).text).fingerprint, JSON.parse(h.observations().at(-2).text).fingerprint);
  windows = [window];
  for (const clients of fake.streams.values()) for (const response of clients) response.end();
  fake.history.push(row(207, '@潮 reconnect-only'));
  await until(() => h.instance.status().connected && h.observations().length === 8);
  assert.equal(h.observations().at(-1).agent, 'one');
  assert.equal(h.logbook.query({ q: '基线建立' }).entries.length, 1);
  assert.ok(fake.requests.every(req => onlyReadsAndReports(req) && req.authorized && !req.path.includes('ack')));
  const exposed = JSON.stringify([h.logbook.query({ limit: 200 }), h.instance.status()]);
  assert.ok(!exposed.includes(secret)); assert.ok(!exposed.includes(privateText));
  h.instance.destroy();
  await until(() => [...fake.streams.values()].every(clients => clients.size === 0));
  assert.equal(h.instance.status().connected, false);
});

test('home history before SSE observes one occurrence when only history has a timestamp', async t => {
  const dir = directory(t), fake = await home(t), h = bridge(t, dir, fake);
  h.instance.start(); await until(() => h.instance.status().connected);
  const message = row(500);
  fake.history.push({ ...message, ts: message.ts.replace('T', ' ').replace('Z', '') });
  await until(() => h.observations().length === 1);
  fake.send('/api/group/events?rooms=all', event(message));
  const barrier = row(501, '@潮 ordered-stream-barrier');
  fake.send('/api/group/events?rooms=all', event(barrier));
  await until(() => h.observations().some(line => JSON.parse(line.text).length === barrier.content.length));
  assert.equal(h.observations().length, 2);
  fake.send('/api/group/events?rooms=all', event(row(502)));
  const secondBarrier = row(503, '@潮 consumed-match-second-barrier');
  fake.send('/api/group/events?rooms=all', event(secondBarrier));
  await until(() => h.observations().some(line => JSON.parse(line.text).length === secondBarrier.content.length));
  assert.equal(h.observations().length, 4);
  assert.ok(fake.requests.every(req => onlyReadsAndReports(req) && !req.path.includes('ack')));
});

test('home repeated live occurrences each pair with only one historical occurrence', async t => {
  const dir = directory(t), fake = await home(t), h = bridge(t, dir, fake);
  h.instance.start(); await until(() => h.instance.status().connected);
  fake.send('/api/group/events?rooms=all', event(row(600)));
  fake.send('/api/group/events?rooms=all', event(row(601)));
  const barrier = row(602, '@潮 repeated-live-barrier');
  fake.send('/api/group/events?rooms=all', event(barrier));
  await until(() => h.observations().some(line => JSON.parse(line.text).length === barrier.content.length));
  assert.equal(h.observations().length, 3);
  assert.notEqual(JSON.parse(h.observations()[0].text).fingerprint, JSON.parse(h.observations()[1].text).fingerprint);
  fake.history.push(row(600), row(601), barrier);
  const pendingReads = fake.requests.filter(req => req.path.includes('pending')).length;
  await until(() => fake.requests.filter(req => req.path.includes('pending')).length >= pendingReads + 2);
  assert.equal(h.observations().length, 3);
});

test('home live occurrence still matches history received an hour later', async t => {
  const dir = directory(t), fake = await home(t), h = bridge(t, dir, fake);
  h.instance.start(); await until(() => h.instance.status().connected);
  const message = row(650);
  fake.send('/api/group/events?rooms=all', event(message));
  await until(() => h.observations().length === 1);
  const later = Date.now() + 60 * 60 * 1000;
  t.mock.method(Date, 'now', () => later);
  const pendingReads = fake.requests.filter(req => req.path.includes('pending')).length;
  fake.history.push(message);
  await until(() => fake.requests.filter(req => req.path.includes('pending')).length >= pendingReads + 2);
  assert.equal(h.observations().length, 1);
});

for (const caughtUp of [false, true]) {
  test(`home same text after disconnect is new with earlier history caught up=${caughtUp}`, async t => {
    const dir = directory(t), fake = await home(t), h = bridge(t, dir, fake);
    h.instance.start(); await until(() => h.instance.status().connected);
    const first = row(1000), second = row(1000 + 3600000);
    fake.send('/api/group/events?rooms=all', event(first));
    await until(() => h.observations().length === 1);
    if (caughtUp) {
      fake.history.push(first);
      const pendingReads = fake.requests.filter(req => req.path.includes('pending')).length;
      await until(() => fake.requests.filter(req => req.path.includes('pending')).length >= pendingReads + 2);
    }
    for (const clients of fake.streams.values()) for (const response of clients) response.end();
    if (!caughtUp) fake.history.push(first);
    fake.history.push(second);
    await until(() => h.instance.status().connected && h.observations().length >= 2);
    assert.equal(h.observations().length, 2);
    const later = Date.now() + 6000;
    t.mock.method(Date, 'now', () => later);
    fake.send('/api/group/events?rooms=all', event(row(1000 + 7200000)));
    const barrier = row(1000 + 7200001, '@潮 reconnected-live-barrier');
    fake.send('/api/group/events?rooms=all', event(barrier));
    await until(() => h.observations().some(line => JSON.parse(line.text).length === barrier.content.length));
    assert.equal(h.observations().length, 4);
    assert.ok(fake.requests.every(req => onlyReadsAndReports(req) && !req.path.includes('ack')));
  });
}

for (const elapsedMs of [0, 6000]) {
  test(`home history learned during disconnect only matches live within its short window, elapsed=${elapsedMs}`, async t => {
    const dir = directory(t), fake = await home(t), h = bridge(t, dir, fake);
    h.instance.start(); await until(() => h.instance.status().connected);
    for (const clients of fake.streams.values()) for (const response of clients) response.end();
    await until(() => !h.instance.status().connected);
    fake.history.push(row(700));
    await until(() => h.instance.status().connected && h.observations().length === 1);
    if (elapsedMs) {
      const later = Date.now() + elapsedMs;
      t.mock.method(Date, 'now', () => later);
    }
    fake.send('/api/group/events?rooms=all', event(row(701)));
    const barrier = row(702, '@潮 history-offline-barrier');
    fake.send('/api/group/events?rooms=all', event(barrier));
    await until(() => h.observations().some(line => JSON.parse(line.text).length === barrier.content.length));
    assert.equal(h.observations().length, elapsedMs ? 3 : 2);
  });
}

test('home historical matches expire without consuming a later live occurrence', async t => {
  const dir = directory(t), fake = await home(t), h = bridge(t, dir, fake);
  h.instance.start(); await until(() => h.instance.status().connected);
  fake.history.push(row(800));
  await until(() => h.observations().length === 1);
  const later = Date.now() + 6000;
  t.mock.method(Date, 'now', () => later);
  fake.send('/api/group/events?rooms=all', event(row(801)));
  const barrier = row(802, '@潮 expired-history-barrier');
  fake.send('/api/group/events?rooms=all', event(barrier));
  await until(() => h.observations().some(line => JSON.parse(line.text).length === barrier.content.length));
  assert.equal(h.observations().length, 3);
});

test('home bridge falls back on an unanswered private endpoint and returns when private recovers', async t => {
  const dir = directory(t), inner = await home(t), outer = await home(t);
  // The public route must also ask for the paged pull: only that response
  // numbers rows. A mutant pulling the un-paged string here gets unnumbered
  // rows and this assertion goes red.
  outer.history.push(row(11), row(12), row(13));
  inner.fail = 'hang';
  const h = bridge(t, dir, inner, outer);
  h.instance.start();
  await until(() => h.instance.status().connected && h.instance.status().route === 'public');
  assert.equal(h.logbook.query({ q: '回落公网' }).entries.length, 1);
  assert.equal(h.instance.group.messages.at(-1).homeMessageId, 13);
  assert.equal(h.instance.group.snapshot().older, '11');
  inner.fail = null;
  await until(() => h.instance.status().connected && h.instance.status().route === 'private');
  assert.ok(h.logbook.query({ q: '切回内网' }).entries.length >= 1);
  assert.ok([...inner.requests, ...outer.requests].every(req => onlyReadsAndReports(req)));
});

test('home retries still probe private while both routes fail and never follow redirects', async t => {
  const dir = directory(t), inner = await home(t), outer = await home(t);
  inner.fail = 503; outer.fail = 302;
  const h = bridge(t, dir, inner, outer, { timing: { poll: 60, probe: 150, retry: 300, cap: 600, request: 100 } });
  h.instance.start();
  await until(() => h.instance.status().error === 'http_302');
  assert.ok(h.instance.status().retryMs <= 150);
  inner.fail = null;
  await until(() => h.instance.status().connected && h.instance.status().route === 'private');
  assert.ok([...inner.requests, ...outer.requests].every(req => onlyReadsAndReports(req) && !req.path.includes('must-not-follow')));
});

test('home reconnect clamped to the private probe goes to private even if its timer fires before Date.now() reaches the probe', async t => {
  const dir = directory(t), inner = await home(t), outer = await home(t);
  inner.fail = 503; outer.fail = 302;
  const h = bridge(t, dir, inner, outer, { timing: { poll: 60, probe: 150, retry: 300, cap: 600, request: 100 } });
  h.instance.start();
  await until(() => h.instance.status().error === 'http_302');
  h.instance.privateProbeAt += 5;
  inner.fail = null; outer.fail = null;
  await until(() => h.instance.status().connected);
  assert.equal(h.instance.status().route, 'private');
  assert.equal(h.logbook.query({ q: '切回内网' }).entries.length, 0);
});

test('home public reconnect that would land within one request timeout of the private probe goes to private directly', async t => {
  const dir = directory(t), inner = await home(t), outer = await home(t);
  inner.fail = 503; outer.fail = 302;
  const h = bridge(t, dir, inner, outer, { timing: { poll: 60, probe: 100000, retry: 300, cap: 600, request: 1000 } });
  h.instance.start();
  await until(() => h.instance.status().error === 'http_302');
  const failed = h.instance._failed.bind(h.instance);
  let armed = true;
  h.instance._failed = (controller, error) => {
    if (armed && h.instance._current(controller)) {
      armed = false;
      // the backoff is at its cap (600): the probe falls 50 ms after the reconnect, inside one request timeout
      h.instance.privateProbeAt = Date.now() + 650;
      failed(controller, error);
      inner.fail = null; outer.fail = null;
      return;
    }
    failed(controller, error);
  };
  await until(() => !armed);
  await untilLong(() => h.instance.status().connected);
  await sleep(200);
  assert.equal(h.instance.status().route, 'private');
  assert.equal(h.logbook.query({ q: '切回内网' }).entries.length, 0);
});

test('home missing tokens and 401 use maximum backoff, do not leak values, and reread rotated files', async t => {
  const dir = directory(t), fake = await home(t);
  const h = bridge(t, dir, fake);
  fs.unlinkSync(h.tokenFile);
  h.instance.start();
  await until(() => h.instance.status().error === 'token_unreadable');
  assert.equal(h.instance.status().retryMs, 300);
  assert.equal(fake.requests.length, 0);
  fs.writeFileSync(h.tokenFile, JSON.stringify({ token: 'rejected-fixture-key' }), { mode: 0o600 });
  await until(() => h.instance.status().error === 'unauthorized');
  assert.equal(h.instance.status().retryMs, 300);
  assert.equal(fake.requests.length, 1);
  fs.writeFileSync(h.tokenFile, JSON.stringify({ token: secret }));
  await until(() => h.instance.status().connected);
  const logs = JSON.stringify(h.logbook.query());
  assert.ok(logs.includes('token_unreadable')); assert.ok(logs.includes('unauthorized'));
  assert.ok(!logs.includes(secret)); assert.ok(!logs.includes('rejected-fixture-key'));
});

test('home fingerprints retain room, order revision and attachment identity across both inputs', async t => {
  const dir = directory(t), fake = await home(t), h = bridge(t, dir, fake);
  h.instance.start(); await until(() => h.instance.status().connected);
  const messages = [
    row(300, '@潮 same', { order_id: 'TASK-195', revision: 1, kind: 'rejected', attachments: [{ url: '/uploads/a.png' }] }),
    row(300, '@潮 same', { order_id: 'TASK-195', revision: 1, kind: 'rejected', attachments: [{ url: '/uploads/b.png' }] }),
    row(300, '@潮 same', { order_id: 'TASK-195', revision: 2, kind: 'rejected', attachments: [{ url: '/uploads/a.png' }] }),
  ];
  messages.push({ ...messages[0], room: 'group-lounge' });
  for (const message of messages) fake.send('/api/group/events?rooms=all', event(message));
  await until(() => h.observations().length === 4);
  fake.history.push(...messages);
  await until(() => fake.requests.filter(req => req.path.includes('history')).length >= 3);
  assert.equal(h.observations().length, 4);
  assert.equal(new Set(h.observations().map(line => JSON.parse(line.text).fingerprint)).size, 4);
});

test('real server startup owns home connection and exposes redacted health and per-window logbook rows', async t => {
  const dir = directory(t), fake = await home(t);
  const data = path.join(dir, 'data'); fs.mkdirSync(data);
  const tokenFile = path.join(dir, 'home-token.json');
  fs.writeFileSync(tokenFile, JSON.stringify({ token: secret }), { mode: 0o600 });
  const localToken = 'fixture-local-auth';
  fs.writeFileSync(path.join(dir, 'auth.json'), JSON.stringify({ token: localToken }), { mode: 0o600 });
  fs.writeFileSync(path.join(data, 'home-bridge.json'), JSON.stringify({ privateUrl: fake.url, publicUrl: fake.url, tokenFile }));
  fs.writeFileSync(path.join(dir, 'agents.json'), JSON.stringify({
    workspaces: [{ id: 'ws', displayName: '潮', workDir: dir, homeIdentity: identity }],
    agents: [{ ...legacyWindow, workspace: 'ws', workDir: dir }],
  }));
  fs.writeFileSync(path.join(dir, 'config.json'), JSON.stringify({ host: '127.0.0.1', port: 0,
    dbPath: path.join(data, 'test.db'), tokenFile: path.join(dir, 'auth.json'),
    archivePath: path.join(data, 'archive.jsonl'), projectsDir: path.join(dir, 'projects'),
    nudge: { enabled: false }, remoteBridge: { enabled: false }, contextWatch: { enabled: false } }));
  const serverModule = path.join(__dirname, '../src/server.js'), configModule = path.join(__dirname, '../src/config.js');
  const child = spawn(process.execPath, ['-e', `const path = require('node:path'); const ctx = require(${JSON.stringify(serverModule)}).start({ loaded: require(${JSON.stringify(configModule)}).load({ root: process.argv[1], agentsFile: path.join(process.argv[1], 'agents.json') }) }); ctx.manager.status = () => ({ one: { state: 'error', queueLength: 0 } }); ctx.server.once('listening', () => process.send({ port: ctx.server.address().port }));`, dir], { stdio: ['ignore', 'pipe', 'pipe', 'ipc'] });
  let output = ''; child.stdout.on('data', chunk => { output += chunk; }); child.stderr.on('data', chunk => { output += chunk; });
  const exited = once(child, 'exit');
  t.after(async () => { if (child.exitCode === null) child.kill('SIGTERM'); await exited; });
  const [{ port }] = await once(child, 'message');
  await until(() => fake.streams.get('/api/dm/events')?.size === 1);
  fake.send('/api/group/events?rooms=all', event(row(400)));
  await until(() => output.includes('"fingerprint"'));
  const health = await (await fetch(`http://127.0.0.1:${port}/healthz`)).json();
  assert.equal(health.homeBridge.connected, true); assert.equal(health.homeBridge.received, 1);
  assert.deepEqual(health.homeBridge.wake, { enabled: false, ids: [] });
  const logs = await (await fetch(`http://127.0.0.1:${port}/api/logs?agent=one`, { headers: { Authorization: `Bearer ${localToken}` } })).json();
  assert.ok(logs.entries.some(line => line.kind === 'home-receive' && line.agent === 'one'));
  const all = JSON.stringify([health, logs, output]);
  assert.ok(!all.includes(secret)); assert.ok(!all.includes(privateText));
  child.kill('SIGTERM'); await exited;
  await until(() => [...fake.streams.values()].every(clients => clients.size === 0));
  assert.ok(fake.requests.every(req => req.method === 'GET'
    || (req.method === 'POST' && req.authorized
      && ['/api/agents/presence', '/api/group/roster'].includes(req.path))));
});

test('home wake configuration is opt-in, strict, relative to data, and never echoes contents', t => {
  const dir = directory(t);
  fs.writeFileSync(path.join(dir, 'agents.json'), JSON.stringify({ agents: [legacyWindow] }));
  const data = path.join(dir, 'data');
  fs.mkdirSync(data);
  assert.equal(loadHomeWake(data), null);
  fs.writeFileSync(path.join(data, 'home-wake.json'), JSON.stringify({ dir: './wake-inbox', ids: ['fixture-mouse'] }));
  assert.deepEqual(loadHomeWake(data), {
    enabled: true,
    dir: path.join(data, 'wake-inbox'),
    ids: ['fixture-mouse'],
    stateFile: path.join(data, 'home-wake-state.json'),
  });
  for (const raw of [
    secret,
    JSON.stringify([]),
    JSON.stringify({ dir: './wake', ids: ['fixture-mouse'], extra: secret }),
    JSON.stringify({ dir: '', ids: ['fixture-mouse'] }),
    JSON.stringify({ dir: '~/wake', ids: ['fixture-mouse'] }),
    JSON.stringify({ dir: ' ./wake', ids: ['fixture-mouse'] }),
    JSON.stringify({ dir: './wake ', ids: ['fixture-mouse'] }),
    JSON.stringify({ dir: './wake', ids: [] }),
    JSON.stringify({ dir: './wake', ids: ['fixture-mouse', 'fixture-mouse'] }),
    JSON.stringify({ dir: './wake', ids: ['不是英文'] }),
  ]) {
    fs.writeFileSync(path.join(data, 'home-wake.json'), raw);
    const result = loadHomeWake(data);
    assert.equal(result.enabled, false);
    assert.equal(JSON.stringify(result).includes(secret), false);
  }
  const withoutBridge = load({ root: dir }).config;
  assert.equal(withoutBridge.homeBridge, null);
  assert.equal(Object.hasOwn(withoutBridge, 'homeWake'), false);
});

test('home wake config alone cannot start intake without home-bridge.json', async t => {
  const dir = directory(t), data = path.join(dir, 'data'), wakeDir = path.join(data, 'wake-inbox');
  fs.mkdirSync(wakeDir, { recursive: true });
  const body = JSON.stringify({ agent: 'fixture-mouse', key: 'stay', content: 'stay' });
  const source = path.join(wakeDir, 'stay.json');
  fs.writeFileSync(source, body);
  fs.writeFileSync(path.join(dir, 'agents.json'), JSON.stringify({ agents: [legacyWindow] }));
  fs.writeFileSync(path.join(data, 'home-wake.json'), JSON.stringify({
    dir: './wake-inbox', ids: ['fixture-mouse'],
  }));
  fs.writeFileSync(path.join(dir, 'auth.json'), JSON.stringify({ token: 'fixture-local-auth' }), { mode: 0o600 });
  fs.writeFileSync(path.join(dir, 'config.json'), JSON.stringify({ host: '127.0.0.1', port: 0,
    dbPath: path.join(data, 'test.db'), tokenFile: path.join(dir, 'auth.json'),
    archivePath: path.join(data, 'archive.jsonl'), projectsDir: path.join(dir, 'projects'),
    nudge: { enabled: false }, remoteBridge: { enabled: false }, contextWatch: { enabled: false } }));
  const serverModule = path.join(__dirname, '../src/server.js'), configModule = path.join(__dirname, '../src/config.js');
  const child = spawn(process.execPath, ['-e', `const path = require('node:path'); const ctx = require(${JSON.stringify(serverModule)}).start({ loaded: require(${JSON.stringify(configModule)}).load({ root: process.argv[1], agentsFile: path.join(process.argv[1], 'agents.json') }) }); const ready = () => process.send({ port: ctx.server.address().port, hasHomeBridge: Boolean(ctx.homeBridge) }); if (ctx.server.listening) ready(); else ctx.server.once('listening', ready);`, dir], { stdio: ['ignore', 'pipe', 'pipe', 'ipc'] });
  let output = ''; child.stdout.on('data', chunk => { output += chunk; }); child.stderr.on('data', chunk => { output += chunk; });
  const exited = once(child, 'exit');
  t.after(async () => { if (child.exitCode === null) child.kill('SIGTERM'); await exited; });
  const [{ port, hasHomeBridge }] = await once(child, 'message');
  await sleep(30);
  const health = await (await fetch(`http://127.0.0.1:${port}/healthz`)).json();
  assert.equal(hasHomeBridge, false);
  assert.equal(Object.hasOwn(health, 'homeBridge'), false);
  assert.equal(fs.readFileSync(source, 'utf8'), body);
  assert.equal(fs.existsSync(path.join(data, 'home-wake-state.json')), false);
  assert.equal(output.includes('拍醒'), false);
  child.kill('SIGTERM'); await exited;
});

test('home bridge loads wake configuration once, scans while disconnected, reports health, and stops on destroy', async t => {
  const dir = directory(t), wakeDir = path.join(dir, 'wake-inbox');
  fs.writeFileSync(path.join(dir, 'home-wake.json'), JSON.stringify({
    dir: './wake-inbox', ids: ['fixture-mouse'],
  }));
  fs.mkdirSync(wakeDir);
  fs.writeFileSync(path.join(wakeDir, 'first.json'), JSON.stringify({
    agent: 'fixture-mouse', key: 'first', content: 'from the real bridge',
  }));
  const h = bridge(t, dir, { url: 'http://127.0.0.1:1' }, undefined, {
    getWindows: () => [localWindow],
    getStatus: () => ({ one: { state: 'idle', queueLength: 0 } }),
  });
  assert.equal(h.instance.wake.intervalMs, 2000);
  h.instance.start();
  await until(() => !fs.existsSync(path.join(wakeDir, 'first.json')));
  assert.deepEqual(h.instance.status().wake, { enabled: true, ids: ['fixture-mouse'] });
  assert.equal(h.instance.connected, false);
  fs.writeFileSync(path.join(dir, 'home-wake.json'), '{broken');
  fs.writeFileSync(path.join(wakeDir, 'after-config-change.json'), JSON.stringify({
    agent: 'fixture-mouse', key: 'after-config-change', content: 'still enabled',
  }));
  h.instance.wake.tick();
  await until(() => !fs.existsSync(path.join(wakeDir, 'after-config-change.json')));
  assert.deepEqual(h.instance.wake.status(), { enabled: true, ids: ['fixture-mouse'] });

  h.instance.destroy();
  assert.equal(h.instance.wake.timer, null);
  fs.writeFileSync(path.join(wakeDir, 'after-destroy.json'), JSON.stringify({
    agent: 'fixture-mouse', key: 'after-destroy', content: 'stay',
  }));
  h.instance.wake.tick();
  assert.equal(fs.existsSync(path.join(wakeDir, 'after-destroy.json')), true);
});

test('real home bridge delivers while disconnected only without a HomeDelivery backlog', async t => {
  const disconnected = { url: 'http://127.0.0.1:1' };
  const subject = label => {
    const dir = directory(t), wakeDir = path.join(dir, 'wake-inbox');
    fs.writeFileSync(path.join(dir, 'home-wake.json'), JSON.stringify({
      dir: './wake-inbox', ids: ['fixture-mouse'],
    }));
    fs.mkdirSync(wakeDir);
    fs.writeFileSync(path.join(wakeDir, `${label}.json`), JSON.stringify({
      agent: 'fixture-mouse', key: label, content: label,
    }));
    let now = 0;
    const h = bridge(t, dir, disconnected, undefined, {
      getWindows: () => [localWindow],
      getStatus: () => ({ one: { state: 'idle', queueLength: 0 } }),
      timing: { wake: 60 * 60 * 1000, delivery: 60 * 60 * 1000,
        request: 20, retry: 60 * 60 * 1000, cap: 60 * 60 * 1000 },
    });
    h.instance.wake.now = () => now;
    h.instance.wake.staleMs = 1000;
    return { ...h, setNow: value => { now = value; } };
  };

  const free = subject('free');
  free.instance.start();
  await until(() => free.sends.length === 1);
  assert.equal(free.instance.connected, false);
  assert.equal(free.instance.wake.state.pending.length, 0);

  const blocked = subject('blocked');
  blocked.instance.delivery.receive({ kind: 'dm', windowTargets: ['one'], mouseTargets: [],
    message: { sender: 'fixture-home', target: 'fixture-mouse', dmId: 'backlog', content: 'backlog' } });
  assert.equal(blocked.instance.delivery.hasPending('one'), true);
  blocked.instance.start();
  assert.equal(blocked.sends.length, 0);
  assert.equal(blocked.instance.wake.state.pending.length, 1);
  blocked.setNow(1000);
  blocked.instance.wake.tick();
  await sleep(5);
  assert.equal(blocked.sends.length, 0);
  assert.equal(blocked.instance.wake.state.pending.length, 0);
  assert.equal(blocked.logbook.query({ q: '已作废' }).entries.length, 1);
});

test('home wake does nothing without a valid config and corrupt state disables only itself', t => {
  const absent = wakeHarness(t, { config: null });
  absent.start();
  assert.equal(absent.wake.active, false);
  assert.equal(absent.wake.timer, null);
  assert.deepEqual(absent.wake.status(), { enabled: false, ids: [] });

  const dir = directory(t), stateFile = path.join(dir, 'home-wake-state.json');
  fs.writeFileSync(stateFile, '{broken');
  const broken = wakeHarness(t, { dir, stateFile });
  broken.start();
  assert.deepEqual(broken.wake.status(), { enabled: false, ids: [] });
  assert.equal(broken.wake.timer, null);
  assert.equal(broken.logs.filter(row => row.text.includes('状态') || row.text.includes('state')).length, 1);

  const shapeDir = directory(t), shapeState = path.join(shapeDir, 'home-wake-state.json');
  fs.writeFileSync(shapeState, JSON.stringify({ pending: [], seen: [], extra: true }));
  const wrongShape = wakeHarness(t, { dir: shapeDir, stateFile: shapeState });
  wrongShape.start();
  assert.deepEqual(wrongShape.wake.status(), { enabled: false, ids: [] });
});

test('invalid home wake config logs once, starts no timer, and touches no directory', t => {
  const dir = directory(t), wakeDir = path.join(dir, 'wake-inbox');
  fs.writeFileSync(path.join(dir, 'home-wake.json'), JSON.stringify({ dir: './wake-inbox', ids: [] }));
  const h = bridge(t, dir, { url: 'http://127.0.0.1:1' });
  h.instance.start();
  assert.equal(h.instance.wake.active, false);
  assert.equal(h.instance.wake.timer, null);
  assert.equal(fs.existsSync(wakeDir), false);
  assert.equal(h.logbook.query({ limit: 20 }).entries.filter(row => row.text.includes('拍醒未启用')).length, 1);
});

test('home wake directory creation failure is logged and retried without throwing', t => {
  const h = wakeHarness(t);
  const mkdir = fs.mkdirSync;
  let fail = true;
  t.mock.method(fs, 'mkdirSync', (dir, ...args) => {
    if (dir === h.wakeDir && fail) {
      fail = false;
      throw Object.assign(new Error('fixture'), { code: 'EACCES' });
    }
    return mkdir(dir, ...args);
  });
  assert.doesNotThrow(() => h.start());
  assert.equal(h.logs.some(row => row.text.includes('目录无法打开') && row.text.includes('EACCES')), true);
  h.tick();
  assertPrivateFile(h.wakeDir, () => assert.equal(fs.statSync(h.wakeDir).mode & 0o777, 0o700));
});

test('home wake logs the same directory failure once until it changes', t => {
  const h = wakeHarness(t);
  const mkdir = fs.mkdirSync;
  let code = 'EACCES';
  t.mock.method(fs, 'mkdirSync', (dir, ...args) => {
    if (dir === h.wakeDir) throw Object.assign(new Error('fixture'), { code });
    return mkdir(dir, ...args);
  });
  h.start();
  h.tick();
  h.tick();
  assert.equal(h.logs.filter(row => row.text.includes('目录无法打开')).length, 1);
  code = 'EPERM';
  h.tick();
  assert.equal(h.logs.filter(row => row.text.includes('目录无法打开')).length, 2);
});

test('home wake preserves permissions on an existing directory', { skip: skipOnWindows('src/lib/HomeWake.js:129 只对新目录用 mode 0o700；Windows 上没有 POSIX 权限位') }, t => {
  const h = wakeHarness(t);
  fs.mkdirSync(h.wakeDir, { mode: 0o755 });
  fs.chmodSync(h.wakeDir, 0o755);
  h.start();
  assert.equal(fs.statSync(h.wakeDir).mode & 0o777, 0o755);
});

test('home wake creates a 0700 directory and persists accepted requests in a 0600 atomic state file', t => {
  const h = wakeHarness(t);
  h.start();
  assertPrivateFile(h.wakeDir, () => assert.equal(fs.statSync(h.wakeDir).mode & 0o777, 0o700));
  const source = h.write('one.json', { agent: '潮', key: 'one', content: 'hello' });
  h.tick();
  assert.equal(fs.existsSync(source), false);
  assertPrivateFile(h.stateFile, () => assert.equal(fs.statSync(h.stateFile).mode & 0o777, 0o600));
  assert.equal(h.readState().pending.length, 1);
  assert.deepEqual(h.readState().seen, [attempted('fixture-mouse', 'one')]);
});

test('home wake leaves unowned and unrecognizable files byte-identical, while rejecting malformed owned requests', t => {
  const h = wakeHarness(t);
  const untouched = new Map([
    ['not-json.json', '{unfinished'],
    ['array.json', '[]'],
    ['agent-type.json', JSON.stringify({ agent: 7, key: 'k', content: 'x' })],
    ['other.json', JSON.stringify({ agent: 'other-mouse', key: 'k', content: 'x' })],
  ]);
  for (const [name, body] of untouched) h.write(name, body);
  const missingKey = h.write('missing-key.json', { agent: '潮', content: 'x' });
  const missingContent = h.write('missing-content.json', { agent: 'fixture-mouse', key: 'missing-content' });
  const tooLong = h.write('too-long.json', { agent: 'fixture-mouse', key: 'too-long', content: 'x'.repeat(601) });
  h.start();
  for (const [name, body] of untouched) assert.equal(fs.readFileSync(path.join(h.wakeDir, name), 'utf8'), body);
  assert.equal(fs.existsSync(missingKey), false);
  assert.equal(fs.existsSync(missingContent), false);
  assert.equal(fs.existsSync(tooLong), false);
  assert.equal(h.logs.filter(row => row.text.includes('拒收')).length, 3);
  for (const name of untouched.keys()) assert.equal(h.logs.some(row => row.text.includes(name)), false);
});

test('home wake scans files independently and logs the same read failure once until the file changes', t => {
  const h = wakeHarness(t);
  const failed = h.write('a.json', { agent: 'fixture-mouse', key: 'a', content: 'a' });
  const accepted = h.write('b.json', { agent: 'fixture-mouse', key: 'b', content: 'b' });
  const original = fs.openSync;
  t.mock.method(fs, 'openSync', (file, ...args) => {
    if (file === failed) throw Object.assign(new Error('fixture'), { code: 'EIO' });
    return original(file, ...args);
  });
  h.start();
  h.tick();
  assert.equal(fs.existsSync(failed), true);
  assert.equal(fs.existsSync(accepted), false);
  assert.deepEqual(h.wake.state.pending.map(item => item.key), ['wake:b']);
  assert.equal(h.logs.filter(row => row.text.includes('a.json') && row.text.includes('EIO')).length, 1);
  fs.writeFileSync(failed, JSON.stringify({ agent: 'fixture-mouse', key: 'changed', content: 'changed' }));
  h.tick();
  assert.equal(h.logs.filter(row => row.text.includes('a.json') && row.text.includes('EIO')).length, 2);
});

test('home wake ignores directories, FIFOs, symlinks, and files over 1 MiB without repeated logs', t => {
  const dir = directory(t), wakeDir = path.join(dir, 'wake');
  fs.mkdirSync(wakeDir);
  fs.mkdirSync(path.join(wakeDir, 'directory.json'));
  // 符号链接这格两边各指什么：posix 上指 /dev/null（字符设备，lstat 不是普通文件）；Windows 上没有 /dev/null，
  // 指到一份真文件上（lstat 看的是链接本身，同样不是普通文件，而 existsSync 要跟到存在的目标）。
  fs.symlinkSync(process.platform === 'win32' ? path.join(wakeDir, 'large.json') : '/dev/null', path.join(wakeDir, 'link.json'));
  fs.writeFileSync(path.join(wakeDir, 'large.json'), Buffer.alloc(1024 * 1024 + 1, 120));
  const fifo = path.join(wakeDir, 'a-fifo.json');
  if (process.platform === 'win32') {
    // Windows 上 mkfifo 造出来的是普通文件（两轮车道都是 2 !== 3），换成目录联接顶这一格：
    // 产品同样走 src/lib/HomeWake.js:156 的 !stat.isFile()，测试照旧要数到 3 条「不是普通文件」。
    fs.symlinkSync(path.join(wakeDir, 'directory.json'), fifo, 'junction');
  } else {
    const made = spawnSync('mkfifo', [fifo], { encoding: 'utf8' });
    assert.equal(made.status, 0, made.stderr);
  }
  const modulePath = path.join(__dirname, '../src/lib/HomeWake.js');
  const script = `
    const fs = require('node:fs');
    const path = require('node:path');
    const HomeWake = require(${JSON.stringify(modulePath)});
    const dir = process.argv[1], wakeDir = path.join(dir, 'wake'), logs = [];
    const wake = new HomeWake({
      config: { enabled: true, dir: wakeDir, ids: ['fixture-mouse'], stateFile: path.join(dir, 'state.json') },
      manager: { list: () => [], status: () => ({}) }, delivery: { hasPending: () => false }, directory: dir,
      intervalMs: 60 * 60 * 1000, say: (level, text) => logs.push(text),
    });
    wake.start(); wake.tick(); wake.destroy();
    process.stdout.write(JSON.stringify(logs));
  `;
  const result = spawnSync(process.execPath, ['-e', script, dir], { encoding: 'utf8', timeout: 2000 });
  assert.equal(result.status, 0, result.error?.code || result.stderr);
  const logs = JSON.parse(result.stdout);
  assert.equal(logs.filter(line => line.includes('不是普通文件')).length, 3);
  assert.equal(logs.filter(line => line.includes('大于1MiB')).length, 1);
  for (const name of ['a-fifo.json', 'directory.json', 'link.json', 'large.json']) {
    assert.equal(fs.existsSync(path.join(wakeDir, name)), true);
  }
});

test('home wake forgets a file failure after the source disappears', t => {
  const h = wakeHarness(t);
  const source = path.join(h.wakeDir, 'gone.json');
  fs.mkdirSync(source, { recursive: true });
  const stat = fs.lstatSync(source), lstat = fs.lstatSync;
  t.mock.method(fs, 'lstatSync', file => file === source ? stat : lstat(file));
  h.start();
  assert.equal(h.logs.filter(row => row.text.includes('gone.json')).length, 1);
  fs.rmSync(source, { recursive: true });
  h.tick();
  fs.mkdirSync(source);
  h.tick();
  assert.equal(h.logs.filter(row => row.text.includes('gone.json')).length, 2);
});

test('home wake rolls back a failed queue write and deduplicates unchanged persistence failures', t => {
  const h = wakeHarness(t);
  const source = h.write('retry.json', { agent: 'fixture-mouse', key: 'retry', content: 'retry me' });
  const rename = fs.renameSync;
  let failureCode = 'ENOSPC';
  t.mock.method(fs, 'renameSync', (from, to) => {
    if (to === h.stateFile && failureCode) {
      throw Object.assign(new Error('fixture'), { code: failureCode });
    }
    return rename(from, to);
  });
  h.start();
  h.tick();
  h.tick();
  assert.equal(fs.existsSync(source), true);
  assert.deepEqual(h.wake.state, { pending: [], seen: [] });
  const failures = () => h.logs.filter(row => row.text.includes('入队失败'));
  assert.equal(failures().length, 1);
  assert.match(failures()[0].text, /ENOSPC/);

  failureCode = 'EACCES';
  h.tick();
  assert.equal(failures().length, 2);
  assert.match(failures()[1].text, /EACCES/);

  failureCode = null;
  h.tick();
  assert.equal(fs.existsSync(source), false);
  assert.deepEqual(h.wake.state.pending.map(item => item.key), ['wake:retry']);
});

test('home wake logs one unchanged delete failure across repeated ticks', t => {
  const h = wakeHarness(t);
  const source = h.write('stuck.json', { agent: 'fixture-mouse', key: 'stuck', content: 'once' });
  const unlink = fs.unlinkSync;
  t.mock.method(fs, 'unlinkSync', file => {
    if (file === source) throw Object.assign(new Error('fixture'), { code: 'EBUSY' });
    return unlink(file);
  });
  h.start();
  h.tick();
  h.tick();
  assert.equal(h.logs.filter(row => row.text.includes('删除失败') && row.text.includes('stuck.json')).length, 1);
  assert.equal(h.wake.state.pending.length, 1);
});

test('home wake deduplicates rejection and deletion logs until a malformed source changes', { skip: skipOnWindows('POSIX 语义是「目录不可写 ⇒ 删不掉里面的文件」，走的是 src/lib/HomeWake.js 那条删除失败的路；夹具现在能用目录 DC + 子项 D 两条授权一起堵（见 test/permission-fixture.js），但这条删除失败还没在 Windows 上跑过，车道上限用完，先不擅自打开') }, t => {
  const h = wakeHarness(t);
  const source = h.write('bad.json', { agent: 'fixture-mouse', content: 'missing key' });
  perms.restricting(h.wakeDir, 0o500, 0o700, () => {
    h.start();
    h.tick();
    h.tick();
    assert.equal(fs.existsSync(source), true);
    assert.equal(h.logs.filter(row => row.text.includes('拒收 bad.json')).length, 1);
    assert.equal(h.logs.filter(row => row.text.includes('删除失败') && row.text.includes('bad.json')).length, 1);

    fs.writeFileSync(source, JSON.stringify({ agent: 'fixture-mouse', key: 'now-missing-content' }));
    h.tick();
    assert.equal(h.logs.filter(row => row.text.includes('拒收 bad.json')).length, 2);
    assert.equal(h.logs.filter(row => row.text.includes('删除失败') && row.text.includes('bad.json')).length, 2);
  });
  h.tick();
  assert.equal(fs.existsSync(source), false);
});

test('home wake retries a failed source deletion without queueing twice', t => {
  const h = wakeHarness(t);
  const source = h.write('delete.json', { agent: 'fixture-mouse', key: 'delete', content: 'once' });
  const unlink = fs.unlinkSync;
  let fail = true;
  t.mock.method(fs, 'unlinkSync', file => {
    if (file === source && fail) {
      fail = false;
      throw Object.assign(new Error('fixture'), { code: 'EBUSY' });
    }
    return unlink(file);
  });
  h.start();
  assert.equal(fs.existsSync(source), true);
  assert.equal(h.wake.state.pending.length, 1);
  h.tick();
  assert.equal(fs.existsSync(source), false);
  assert.equal(h.wake.state.pending.length, 1);
  assert.deepEqual(h.wake.state.seen, [attempted('fixture-mouse', 'delete')]);
  assert.equal(h.logs.filter(row => row.text.includes('同身份同 key 已排过')).length, 1);
});

test('four same-sender requests in one scan merge into one pending wake and remove all sources', t => {
  const h = wakeHarness(t);
  for (let n = 1; n <= 4; n++) h.write(`${n}.json`, {
    agent: 'fixture-mouse', sender: 'fixture-sender', key: `burst-${n}`, content: `wake ${n}`,
  });
  h.start();
  assert.deepEqual(fs.readdirSync(h.wakeDir), []);
  assert.equal(h.wake.state.pending.length, 1);
  assert.equal(h.wake.state.pending[0].content, 'wake 1');
  assert.deepEqual(h.wake.state.seen, [attempted('fixture-mouse', 'burst-1')]);
  assert.equal(h.logs.filter(row => row.text.includes('并入在队')).length, 3);
});

test('the same key is deduplicated per identity, not across identities', t => {
  const h = wakeHarness(t, { ids: ['fixture-mouse', 'fixture-second'] });
  h.write('one.json', { agent: 'fixture-mouse', sender: 'one', key: 'shared', content: 'one' });
  h.write('two.json', { agent: 'fixture-second', sender: 'two', key: 'shared', content: 'two' });
  h.start();
  assert.deepEqual(h.wake.state.pending.map(item => [item.agent, item.key]), [
    ['fixture-mouse', 'wake:shared'], ['fixture-second', 'wake:shared'],
  ]);
  assert.deepEqual(h.wake.state.seen, [
    attempted('fixture-mouse', 'shared'), attempted('fixture-second', 'shared'),
  ]);
});

test('home wake retains only the latest 500 processed identity-and-key pairs', t => {
  const h = wakeHarness(t);
  for (let n = 0; n <= 500; n++) h.write(`${String(n).padStart(3, '0')}.json`, {
    agent: 'fixture-mouse', sender: `sender-${n}`, key: `key-${n}`, content: `wake ${n}`,
  });
  h.start();
  assert.equal(h.wake.state.seen.length, 500);
  assert.equal(h.wake.state.seen.includes(attempted('fixture-mouse', 'key-0')), false);
  assert.equal(h.wake.state.seen.at(-1), attempted('fixture-mouse', 'key-500'));
});

test('a wake with no claimed window waits and expires without delivery', t => {
  const h = wakeHarness(t, { now: 0, windows: [], statuses: {} });
  h.write('unclaimed.json', { agent: 'fixture-mouse', key: 'unclaimed', content: 'wait' });
  h.start();
  assert.equal(h.wake.state.pending.length, 1);
  h.setNow(10 * 60 * 1000);
  h.tick();
  assert.equal(h.sends.length, 0);
  assert.equal(h.wake.state.pending.length, 0);
  assert.equal(h.logs.some(row => row.text.includes('已作废')), true);
});

test('home wake logs unchanged expiry persistence failures once until the error changes', t => {
  const h = wakeHarness(t, { now: 0, windows: [], statuses: {} });
  h.write('expiry-persist.json', { agent: 'fixture-mouse', key: 'expiry-persist', content: 'wait' });
  h.start();
  const rename = fs.renameSync;
  let failureCode = 'ENOSPC';
  t.mock.method(fs, 'renameSync', (from, to) => {
    if (to === h.stateFile && failureCode) {
      throw Object.assign(new Error('fixture'), { code: failureCode });
    }
    return rename(from, to);
  });
  h.setNow(10 * 60 * 1000);
  h.tick();
  h.tick();
  h.tick();
  const failures = () => h.logs.filter(row => row.text.includes('过期状态保存失败'));
  assert.equal(h.wake.state.pending.length, 1);
  assert.equal(failures().length, 1);
  assert.match(failures()[0].text, /ENOSPC/);

  failureCode = 'EACCES';
  h.tick();
  assert.equal(failures().length, 2);
  assert.match(failures()[1].text, /EACCES/);

  failureCode = null;
  h.tick();
  assert.equal(h.wake.state.pending.length, 0);
});

test('an expired pending wake is not a merge target and is never forced into a busy window', t => {
  const h = wakeHarness(t, { now: 0 });
  h.write('old.json', { agent: 'fixture-mouse', sender: 'fixture-sender', key: 'old', content: 'old body' });
  h.start();
  h.setNow(10 * 60 * 1000 + 1);
  h.write('new.json', { agent: 'fixture-mouse', sender: 'fixture-sender', key: 'new', content: 'new body' });
  h.tick();
  assert.equal(h.sends.length, 0);
  assert.deepEqual(h.wake.state.pending.map(item => item.key), ['wake:new']);
  const expired = h.logs.find(row => row.text.includes('已作废'));
  assert.ok(expired);
  assert.equal(expired.text.includes('old body'), false);
});

test('an alias is recognized only while a claiming window is present', t => {
  const h = wakeHarness(t, { windows: [], statuses: {} });
  const source = h.write('alias.json', { agent: '潮', key: 'alias', content: 'wait for claim' });
  h.start();
  assert.equal(fs.existsSync(source), true);
  assert.equal(h.logs.some(row => row.text.includes('alias.json')), false);
  h.setWindows([localWindow]);
  h.setStatuses({ one: { state: 'busy', queueLength: 0 } });
  h.tick();
  assert.equal(fs.existsSync(source), false);
  assert.deepEqual(h.wake.state.pending.map(item => item.key), ['wake:alias']);
});

test('home wake ignores connection state but waits for home delivery backlog to drain', async t => {
  const h = wakeHarness(t, { windows: [], statuses: {} });
  h.write('gated.json', { agent: 'fixture-mouse', key: 'gated', content: 'deliver later' });
  h.start();
  assert.equal(h.sends.length, 0, 'no claimed window');
  h.setWindows([localWindow]);
  h.setStatuses({ one: { state: 'busy', queueLength: 0 } });
  h.tick(); await sleep(5);
  assert.equal(h.sends.length, 0, 'busy window');
  h.setStatuses({ one: { state: 'idle', queueLength: 1 } });
  h.tick(); await sleep(5);
  assert.equal(h.sends.length, 0, 'App queue is not empty');
  h.setStatuses({ one: { state: 'idle', queueLength: 0 } });
  h.setHomePending(true);
  h.tick(); await sleep(5);
  assert.equal(h.sends.length, 0, 'home bridge has pending delivery');
  h.setHomePending(false);
  h.tick();
  await until(() => h.sends.length === 1);
  assert.equal(h.wake.state.pending.length, 0);
});

test('home wake sends one exact standalone envelope without delivery metadata and settles only onStart', async t => {
  let received;
  const h = wakeHarness(t, {
    statuses: { one: { state: 'idle', queueLength: 0 } },
    send: async call => { received = call.received; return { text: '' }; },
  });
  h.write('send.json', { agent: '潮', sender: '编的名字', key: 'send', content: '一句编的话' });
  h.start();
  await until(() => h.sends.length === 1);
  assert.equal(h.sends[0].message, '[拍醒·编的名字] 一句编的话');
  assert.equal(received.showReply, true);
  assert.equal(received.caller, 'wake:bridge');
  assert.equal(Object.hasOwn(received, 'delivery'), false);
  assert.equal(h.wake.state.pending.length, 1);
  received.onStart();
  assert.equal(h.wake.state.pending.length, 0);

  const defaulted = wakeHarness(t, { statuses: { one: { state: 'idle', queueLength: 0 } } });
  defaulted.write('default-sender.json', { agent: 'fixture-mouse', key: 'default-sender', content: '没有写发送者' });
  defaulted.start();
  await until(() => defaulted.sends.length === 1);
  assert.equal(defaulted.sends[0].message, '[拍醒·本机] 没有写发送者');

  const startedFailure = wakeHarness(t, {
    statuses: { one: { state: 'idle', queueLength: 0 } },
    send: async call => {
      call.received.onStart('fixture-session');
      throw Object.assign(new Error('fixture'), { code: 'EPIPE' });
    },
  });
  startedFailure.write('started-failure.json', {
    agent: 'fixture-mouse', key: 'started-failure', content: 'already started',
  });
  startedFailure.start();
  await until(() => startedFailure.logs.some(row => row.text.includes('后续发送失败')));
  assert.equal(startedFailure.wake.state.pending.length, 0);
  assert.equal(startedFailure.logs.some(row => row.text.includes('后续发送失败')
    && row.text.includes('待递保留')), false);
});

test('home wake retains pending work when send never starts or throws', async t => {
  const noStart = wakeHarness(t, {
    statuses: { one: { state: 'idle', queueLength: 0 } },
    send: async () => ({ text: '' }),
  });
  noStart.write('nostart.json', { agent: 'fixture-mouse', key: 'nostart', content: 'wait' });
  noStart.start();
  await until(() => noStart.sends.length === 1);
  assert.equal(noStart.wake.state.pending.length, 1);
  await until(() => noStart.logs.some(row => row.text.includes('未开始')));

  const failed = wakeHarness(t, {
    statuses: { one: { state: 'idle', queueLength: 0 } },
    send: async () => { throw Object.assign(new Error('fixture'), { code: 'EPIPE' }); },
  });
  failed.write('failed.json', { agent: 'fixture-mouse', key: 'failed', content: 'wait' });
  failed.start();
  await until(() => failed.sends.length === 1);
  assert.equal(failed.wake.state.pending.length, 1);
  await until(() => failed.logs.some(row => row.text.includes('EPIPE')));
  failed.setNow(1_002_000);
  failed.tick();
  await until(() => failed.sends.length === 2);
  assert.equal(failed.logs.filter(row => row.text.includes('EPIPE')).length, 1);
});

test('home wake keeps pending and aborts the turn when onStart state commit fails', async t => {
  const HomeWake = require('../src/lib/HomeWake');
  const dir = directory(t), wakeDir = path.join(dir, 'wake'), stateFile = path.join(dir, 'home-wake-state.json');
  fs.mkdirSync(wakeDir);
  fs.writeFileSync(path.join(wakeDir, 'settle-failure.json'), JSON.stringify({
    agent: 'fixture-mouse', key: 'settle-failure', content: 'once',
  }));
  let busy = true, attempts = 0;
  const delivered = [], logs = [], emitted = [];
  const manager = {
    list: () => [localWindow], get: () => localWindow,
    emit: (name, event) => emitted.push([name, event.delivery]),
    status: () => ({ one: { state: busy ? 'busy' : 'idle', queueLength: 0 } }),
    runtime: () => ({ send: async (message, options) => {
      const verdict = options.freshness();
      if (verdict?.skip) return { skipped: true };
      attempts += 1;
      options.onStart('fixture-session');
      delivered.push(message);
      return { text: '' };
    } }),
    sendBackgroundMessage(id, message, options) {
      return backgroundMessage(this, id, message, options);
    },
  };
  let now = 0;
  const create = () => new HomeWake({
    config: { enabled: true, dir: wakeDir, ids: ['fixture-mouse'], stateFile },
    manager, delivery: { hasPending: () => false }, directory: dir, now: () => now,
    intervalMs: 60 * 60 * 1000, say: (level, text) => logs.push({ level, text }),
  });
  const first = create();
  t.after(() => first.destroy());
  first.start();
  assert.equal(JSON.parse(fs.readFileSync(stateFile)).pending.length, 1);

  const rename = fs.renameSync;
  let failureCode = 'ENOSPC';
  t.mock.method(fs, 'renameSync', (from, to) => {
    if (to === stateFile && failureCode) {
      const state = JSON.parse(fs.readFileSync(from, 'utf8'));
      if (state.pending.length === 0) {
        throw Object.assign(new Error('fixture'), { code: failureCode });
      }
    }
    return rename(from, to);
  });
  busy = false;
  first.tick();
  await until(() => logs.some(row => row.text.includes('home_wake_state_write_failed')));
  assert.equal(delivered.length, 0);
  assert.equal(first.state.pending.length, 1);
  assert.equal(JSON.parse(fs.readFileSync(stateFile)).pending.length, 1);

  const failures = () => logs.filter(row => row.text.includes('拍醒投递失败'));
  assert.equal(attempts, 1);
  assert.equal(failures().length, 1);
  assert.match(failures()[0].text, /ENOSPC/);

  first.tick();
  await sleep(5);
  assert.equal(attempts, 1);
  now = 30 * 1000;
  first.tick();
  await sleep(5);
  assert.equal(attempts, 1);
  for (now of [60 * 1000, 120 * 1000]) {
    first.tick();
    await until(() => attempts === now / (60 * 1000) + 1);
    assert.equal(failures().length, 1);
  }

  failureCode = 'EACCES';
  now = 180 * 1000;
  first.tick();
  await until(() => attempts === 4);
  assert.equal(failures().length, 2);
  assert.match(failures()[1].text, /EACCES/);

  failureCode = null;
  now = 240 * 1000;
  first.tick();
  await until(() => delivered.length === 1 && first.state.pending.length === 0);
  assert.equal(attempts, 5);
  assert.deepEqual(emitted, [['delivery', 'background']], 'the delivered wake opens with 收到后台消息');
  assert.equal(JSON.parse(fs.readFileSync(stateFile)).pending.length, 0);
  first.destroy();

  const restarted = create();
  t.after(() => restarted.destroy());
  restarted.start();
  await sleep(5);
  assert.equal(delivered.length, 1);
});

test('home wake state failure leaves a real AgentRuntime usable and retries once after one minute', async t => {
  const HomeWake = require('../src/lib/HomeWake');
  const dir = directory(t), work = path.join(dir, 'work'), bin = path.join(dir, 'bin');
  const wakeDir = path.join(dir, 'wake'), stateFile = path.join(dir, 'home-wake-state.json');
  const marker = path.join(dir, 'fake-pi-input.jsonl'), script = path.join(bin, 'fake-pi.js');
  fs.mkdirSync(work); fs.mkdirSync(bin); fs.mkdirSync(wakeDir);
  fs.writeFileSync(script, `const fs = require('node:fs');
const readline = require('node:readline');
const marker = ${JSON.stringify(marker)};
readline.createInterface({ input: process.stdin }).on('line', (line) => {
  fs.appendFileSync(marker, line + '\\n');
  if (line.includes('"get_state"')) {
    process.stdout.write(JSON.stringify({ type: 'response', command: 'get_state', success: true, data: { sessionId: 'fixture-session', isStreaming: false } }) + '\\n');
    return;
  }
  if (line.includes('"prompt"')) {
    process.stdout.write(JSON.stringify({ type: 'message_end', message: { role: 'assistant', stopReason: 'stop', content: [{ type: 'text', text: 'done' }] } }) + '\\n');
    process.stdout.write(JSON.stringify({ type: 'agent_settled' }) + '\\n');
  }
});
`, { mode: 0o644 });
  const workspace = { id: 'ws', displayName: 'Fixture', workDir: work, homeIdentity: identity };
  const cfg = normalizeAgent({ id: 'one', workspace: 'ws', displayName: 'Fixture', transport: 'local',
    runner: 'pi', workDir: work, permissions: 'never', kimiCu: false,
    pi: { provider: 'fixture', model: 'fixture', command: [process.execPath, script], extensions: [], args: [] } }, [workspace]);
  const received = () => {
    if (!fs.existsSync(marker)) return [];
    return fs.readFileSync(marker, 'utf8').trim().split('\n').filter(Boolean)
      .map(line => JSON.parse(line)).filter(row => row.command === 'prompt' || row.type === 'prompt')
      .map(row => row.message || row.prompt);
  };
  const count = text => received().filter(message => message === text || message.endsWith(text)).length;
  let manager = new AgentManager([cfg], { dataDir: dir });
  t.after(() => manager.destroyAll());
  const warmup = manager.runtime('one').send('WARMUP', { source: 'dm', showReply: false });
  await until(() => count('WARMUP') === 1);
  await warmup;
  assert.equal(manager.status().one.state, 'idle');

  let now = Date.now(), failSettle = true;
  const rename = fs.renameSync;
  t.mock.method(fs, 'renameSync', (from, to) => {
    if (failSettle && to === stateFile) {
      const state = JSON.parse(fs.readFileSync(from, 'utf8'));
      if (state.pending.length === 0) throw Object.assign(new Error('fixture'), { code: 'ENOSPC' });
    }
    return rename(from, to);
  });
  const logs = [];
  const create = () => new HomeWake({
    config: { enabled: true, dir: wakeDir, ids: ['fixture-mouse'], stateFile },
    manager, delivery: { hasPending: () => false }, directory: dir, now: () => now,
    intervalMs: 60 * 60 * 1000, say: (level, text) => logs.push({ level, text }),
  });
  fs.writeFileSync(path.join(wakeDir, 'runtime.json'), JSON.stringify({
    agent: 'fixture-mouse', key: 'runtime', content: 'SECOND',
  }));
  const first = create();
  t.after(() => first.destroy());
  first.start();
  await until(() => logs.some(row => row.text.includes('home_wake_state_write_failed')));
  assert.equal(manager.status().one.state, 'idle');
  assert.equal(count('SECOND'), 0);
  assert.equal(first.state.pending.length, 1);

  const user = manager.runtime('one').send('USER-MSG', { source: 'dm', showReply: false });
  await until(() => count('USER-MSG') === 1);
  await user;
  failSettle = false;
  first.tick();
  await sleep(5);
  assert.equal(count('SECOND'), 0);
  now += 60 * 1000;
  first.tick();
  await until(() => count('SECOND') === 1);
  assert.equal(first.state.pending.length, 0);
  first.destroy();
  manager.destroyAll();

  manager = new AgentManager([cfg], { dataDir: dir });
  const restarted = create();
  t.after(() => restarted.destroy());
  restarted.start();
  await sleep(20);
  assert.equal(count('SECOND'), 1);
});

test('home wake freshness rejects expiry, claim changes, and newly busy windows', async t => {
  let received;
  const h = wakeHarness(t, {
    statuses: { one: { state: 'idle', queueLength: 0 } },
    send: async call => { received = call.received; return { skipped: true }; },
  });
  h.write('fresh.json', { agent: 'fixture-mouse', key: 'fresh', content: 'freshness' });
  h.start();
  await until(() => received);
  h.setWindows([{ ...localWindow, id: 'remote', transport: 'remote' }, localWindow]);
  h.setStatuses({ remote: { state: 'idle', queueLength: 0 }, one: { state: 'idle', queueLength: 0 } });
  assert.equal(received.freshness(), null);
  h.setWindows([{ ...localWindow, id: 'two' }]);
  h.setStatuses({ two: { state: 'idle', queueLength: 0 } });
  assert.equal(received.freshness().reason, 'wake_claim_changed');
  h.setWindows([localWindow]);
  h.setStatuses({ one: { state: 'busy', queueLength: 0 } });
  assert.equal(received.freshness().reason, 'wake_window_busy');
  h.setNow(1_000_000 + 11 * 60 * 1000);
  assert.equal(received.freshness().reason, 'wake_expired');
});

test('collected side windows are resumed before wake delivery and failures keep the wake', async t => {
  const collected = { ...localWindow, side: { collected: true, parent: 'main' } };
  const resumed = { ...localWindow, id: 'resumed', side: { collected: false, parent: 'main' } };
  let ok;
  ok = wakeHarness(t, {
    windows: [collected], statuses: { resumed: { state: 'idle', queueLength: 0 } },
    prepareWindow: async (id, text) => { ok.setWindows([resumed]); return { id: 'resumed', text }; },
  });
  ok.write('resume.json', { agent: 'fixture-mouse', key: 'resume', content: 'resume' });
  ok.start();
  await until(() => ok.sends.length === 1);
  assert.equal(ok.sends[0].id, 'resumed');

  const failed = wakeHarness(t, {
    windows: [collected], statuses: { one: { state: 'idle', queueLength: 0 } },
    prepareWindow: async () => { throw Object.assign(new Error('fixture'), { code: 'resume_failed' }); },
  });
  failed.write('resume-fail.json', { agent: 'fixture-mouse', key: 'resume-fail', content: 'resume' });
  failed.start();
  await until(() => failed.logs.some(row => row.text.includes('接回副窗失败')));
  assert.equal(failed.sends.length, 0);
  assert.equal(failed.wake.state.pending.length, 1);
});

test('home wake drops only pending state outside configured ids and keeps the rest usable', t => {
  const dir = directory(t), stateFile = path.join(dir, 'home-wake-state.json');
  const queuedAt = new Date(1_000_000).toISOString();
  fs.writeFileSync(stateFile, JSON.stringify({
    pending: [
      { agent: 'retired-mouse', kind: 'wake', sender: 'old', content: privateText,
        key: 'wake:retired', queuedAt },
      { agent: 'fixture-mouse', kind: 'wake', sender: 'kept', content: 'keep',
        key: 'wake:kept', queuedAt },
    ],
    seen: [attempted('fixture-mouse', 'kept')],
  }));
  const h = wakeHarness(t, { dir });
  assert.equal(h.wake.enabled, true);
  assert.deepEqual(h.wake.state.pending.map(item => item.agent), ['fixture-mouse']);
  assert.deepEqual(h.readState().pending.map(item => item.agent), ['fixture-mouse']);
  assert.equal(h.logs.filter(row => row.text.includes('retired-mouse')).length, 1);
  assert.equal(h.logs.some(row => row.text.includes(privateText)), false);
});

test('home wake restart preserves pending and seen keys, then delivers exactly once', async t => {
  const dir = directory(t), first = wakeHarness(t, { dir });
  first.write('restart.json', { agent: 'fixture-mouse', key: 'restart', content: 'after restart' });
  first.start();
  assert.equal(first.wake.state.pending.length, 1);
  first.wake.destroy();

  const second = wakeHarness(t, { dir, statuses: { one: { state: 'idle', queueLength: 0 } } });
  second.start();
  await until(() => second.sends.length === 1);
  assert.equal(second.sends[0].message, '[拍醒·本机] after restart');
  assert.equal(second.wake.state.pending.length, 0);
  second.write('duplicate.json', { agent: 'fixture-mouse', key: 'restart', content: 'must not repeat' });
  second.tick();
  await sleep(5);
  assert.equal(second.sends.length, 1);
  assert.equal(fs.existsSync(path.join(second.wakeDir, 'duplicate.json')), false);
});

test('home wake destroy stops its timer, scanning, delivery, and queued freshness', async t => {
  let received;
  const h = wakeHarness(t, {
    statuses: { one: { state: 'idle', queueLength: 0 } },
    send: async call => { received = call.received; return { skipped: true }; },
  });
  h.write('before-destroy.json', { agent: 'fixture-mouse', key: 'before-destroy', content: 'wait' });
  h.start();
  await until(() => received);
  h.wake.destroy();
  assert.equal(received.freshness().reason, 'wake_expired');
  assert.equal(h.wake.timer, null);
  const source = h.write('after-destroy.json', { agent: 'fixture-mouse', key: 'after-destroy', content: 'stay' });
  h.tick();
  assert.equal(fs.existsSync(source), true);
  assert.equal(h.sends.length, 1);
});

const idleOne = { one: { state: 'idle', queueLength: 0 } };
const pendingKeys = state => state.pending.map(item => item.key);
function failStateWrites(t, stateFile) {
  const rename = fs.renameSync;
  const control = { code: 'ENOSPC' };
  t.mock.method(fs, 'renameSync', (from, to) => {
    if (to === stateFile && control.code) {
      throw Object.assign(new Error('fixture'), { code: control.code });
    }
    return rename(from, to);
  });
  return control;
}

for (const [label, claimed, state] of [
  ['an idle window', localWindow, 'idle'],
  ['a stopped window', localWindow, 'stopped'],
  ['a collected side window', { ...localWindow, side: { collected: true, parent: 'main' } }, 'stopped'],
]) {
  test(`a stale wake kept by an unwritable state is not sent to ${label}, and expires once after recovery`, async t => {
    let prepared = 0;
    const h = wakeHarness(t, { now: 0, windows: [], statuses: {},
      prepareWindow: async (id, text) => { prepared += 1; return { id, text }; } });
    h.write('stale.json', { agent: 'fixture-mouse', key: 'stale', content: 'too late' });
    h.start();
    assert.deepEqual(pendingKeys(h.wake.state), ['wake:stale']);

    const writes = failStateWrites(t, h.stateFile);
    h.setNow(10 * 60 * 1000);
    h.setWindows([claimed]);
    h.setStatuses({ one: { state, queueLength: 0 } });
    for (let tick = 0; tick < 10; tick++) h.tick();
    await until(() => h.wake.selected.size === 0);
    assert.equal(h.sends.length, 0);
    assert.equal(prepared, 0);
    assert.deepEqual(pendingKeys(h.wake.state), ['wake:stale']);
    assert.equal(h.logs.filter(row => row.text.includes('过期状态保存失败')).length, 1);
    assert.equal(h.logs.some(row => row.text.includes('已作废')), false);

    writes.code = null;
    h.tick();
    await until(() => h.wake.selected.size === 0);
    assert.deepEqual(pendingKeys(h.wake.state), []);
    assert.deepEqual(pendingKeys(h.readState()), []);
    assert.equal(h.logs.filter(row => row.text.includes('已作废')).length, 1);
    assert.equal(h.sends.length, 0);
    assert.equal(prepared, 0);
  });
}

test('a stale wake does not take the turn of a fresher wake for the same identity', async t => {
  const h = wakeHarness(t, { now: 0, windows: [], statuses: {}, send: async () => ({ text: '' }) });
  h.write('older.json', { agent: 'fixture-mouse', sender: '甲', key: 'older', content: 'too late' });
  h.start();
  h.setNow(5 * 60 * 1000);
  h.write('newer.json', { agent: 'fixture-mouse', sender: '乙', key: 'newer', content: 'still good' });
  h.tick();
  assert.deepEqual(pendingKeys(h.wake.state), ['wake:older', 'wake:newer']);

  failStateWrites(t, h.stateFile);
  h.setNow(10 * 60 * 1000);
  h.setWindows([localWindow]);
  h.setStatuses(idleOne);
  h.tick();
  await until(() => h.wake.selected.size === 0);
  assert.deepEqual(h.sends.map(row => row.message), ['[拍醒·乙] still good']);
  assert.deepEqual(pendingKeys(h.wake.state), ['wake:older', 'wake:newer']);
});

test('home wake keeps a wake in memory and on disk when freshness refuses it, then delivers next tick', async t => {
  const h = wakeHarness(t, {
    statuses: idleOne,
    send: async call => {
      if (h.sends.length === 1) h.setStatuses({ one: { state: 'busy', queueLength: 0 } });
      const verdict = call.received.freshness();
      if (verdict?.skip) return { text: '', skipped: 'stale', reason: verdict.reason };
      call.received.onStart('fixture-session');
      return { text: '' };
    },
  });
  h.write('refused.json', { agent: 'fixture-mouse', key: 'refused', content: 'wait' });
  h.start();
  await until(() => h.sends.length === 1 && h.wake.selected.size === 0);
  assert.deepEqual(pendingKeys(h.wake.state), ['wake:refused']);
  assert.deepEqual(pendingKeys(h.readState()), ['wake:refused']);

  h.setStatuses(idleOne);
  h.tick();
  await until(() => h.sends.length === 2 && h.wake.selected.size === 0);
  assert.deepEqual(pendingKeys(h.wake.state), []);
  assert.deepEqual(pendingKeys(h.readState()), []);
});

test('home wake keeps a wake whose onStart never came and tries again on the next tick', async t => {
  const h = wakeHarness(t, {
    statuses: idleOne,
    send: async call => {
      if (h.sends.length === 1) return { text: '' };
      call.received.onStart('fixture-session');
      return { text: '' };
    },
  });
  h.write('unstarted.json', { agent: 'fixture-mouse', key: 'unstarted', content: 'wait' });
  h.start();
  await until(() => h.sends.length === 1 && h.wake.selected.size === 0);
  assert.deepEqual(pendingKeys(h.wake.state), ['wake:unstarted']);
  assert.deepEqual(pendingKeys(h.readState()), ['wake:unstarted']);
  assert.equal(h.logs.filter(row => row.text.includes('未开始')).length, 1);

  h.tick();
  await until(() => h.sends.length === 2 && h.wake.selected.size === 0);
  assert.deepEqual(pendingKeys(h.wake.state), []);
  assert.deepEqual(pendingKeys(h.readState()), []);
});

for (const state of ['stopped', 'unspawned']) {
  test(`home wake delivers to a claimed ${state} window`, async t => {
    const h = wakeHarness(t, { statuses: { one: { state, queueLength: 0 } } });
    h.write('resting.json', { agent: 'fixture-mouse', key: 'resting', content: 'wake up' });
    h.start();
    await until(() => h.sends.length === 1);
    assert.equal(h.sends[0].id, 'one');
    assert.deepEqual(pendingKeys(h.wake.state), []);
  });
}

test('home wake scans every two seconds by default', t => {
  t.mock.timers.enable({ apis: ['setInterval'] });
  const h = wakeHarness(t, { defaultInterval: true });
  h.start();
  const first = h.write('first.json', { agent: 'fixture-mouse', sender: '甲', key: 'first', content: 'one' });
  t.mock.timers.tick(1999);
  assert.equal(fs.existsSync(first), true);
  t.mock.timers.tick(1);
  assert.equal(fs.existsSync(first), false);

  const second = h.write('second.json', { agent: 'fixture-mouse', sender: '乙', key: 'second', content: 'two' });
  t.mock.timers.tick(1999);
  assert.equal(fs.existsSync(second), true);
  t.mock.timers.tick(1);
  assert.equal(fs.existsSync(second), false);
  assert.deepEqual(pendingKeys(h.wake.state), ['wake:first', 'wake:second']);
});

test('home wake never touches files without a .json suffix', t => {
  const h = wakeHarness(t);
  const bodies = {
    'mine.txt': JSON.stringify({ agent: 'fixture-mouse', key: 'mine', content: 'valid' }),
    'broken.json.tmp': JSON.stringify({ agent: 'fixture-mouse' }),
    'other.txt': JSON.stringify({ agent: 'someone-else', key: 'other', content: 'not mine' }),
    noextension: 'not json at all',
  };
  const files = Object.entries(bodies).map(([name, body]) => [h.write(name, body), body]);
  h.start();
  h.tick();
  for (const [file, body] of files) assert.equal(fs.readFileSync(file, 'utf8'), body);
  assert.deepEqual(h.wake.state.pending, []);
  assert.deepEqual(h.logs, []);
});

test('a valid home-wake.json written after startup does not replace the running configuration', t => {
  const dir = directory(t), inbox = path.join(dir, 'wake-inbox'), other = path.join(dir, 'other-inbox');
  fs.writeFileSync(path.join(dir, 'home-wake.json'), JSON.stringify({ dir: './wake-inbox', ids: ['fixture-mouse'] }));
  fs.mkdirSync(inbox);
  fs.mkdirSync(other);
  const h = bridge(t, dir, { url: 'http://127.0.0.1:1' }, undefined, {
    getWindows: () => [localWindow],
    getStatus: () => ({ one: { state: 'busy', queueLength: 0 } }),
  });
  h.instance.start();
  fs.writeFileSync(path.join(dir, 'home-wake.json'), JSON.stringify({
    dir: './other-inbox', ids: ['fixture-mouse', 'other-mouse'],
  }));
  const mine = path.join(inbox, 'mine.json'), theirs = path.join(other, 'theirs.json');
  fs.writeFileSync(mine, JSON.stringify({ agent: 'fixture-mouse', key: 'mine', content: 'old directory' }));
  fs.writeFileSync(theirs, JSON.stringify({ agent: 'fixture-mouse', key: 'theirs', content: 'new directory' }));
  h.instance.wake.tick();
  assert.equal(fs.existsSync(mine), false);
  assert.equal(fs.existsSync(theirs), true);
  assert.deepEqual(h.instance.wake.status(), { enabled: true, ids: ['fixture-mouse'] });
});

test('home wake recognizes aliases only from local windows', t => {
  const remote = { ...localWindow, id: 'remote', transport: 'remote',
    workspaceIdentity: { id: 'fixture-mouse', name: '远处的名字', aliases: ['远处的别名'] } };
  const h = wakeHarness(t, { windows: [remote], statuses: { remote: { state: 'idle', queueLength: 0 } } });
  const body = JSON.stringify({ agent: '远处的别名', key: 'remote-alias', content: 'not here' });
  const file = h.write('remote-alias.json', body);
  h.start();
  assert.equal(fs.readFileSync(file, 'utf8'), body);
  assert.deepEqual(h.wake.state.pending, []);
  assert.deepEqual(h.logs, []);
});

test('home wake retries an onStart state failure at sixty seconds, not fifty-nine', async t => {
  const h = wakeHarness(t, { now: 0, windows: [], statuses: {} });
  h.write('minute.json', { agent: 'fixture-mouse', key: 'minute', content: 'wait a minute' });
  h.start();
  failStateWrites(t, h.stateFile);
  h.setWindows([localWindow]);
  h.setStatuses(idleOne);
  h.tick();
  await until(() => h.sends.length === 1 && h.wake.selected.size === 0);

  h.setNow(59_000);
  h.tick();
  await until(() => h.wake.selected.size === 0);
  assert.equal(h.sends.length, 1);

  h.setNow(60_000);
  h.tick();
  await until(() => h.sends.length === 2 && h.wake.selected.size === 0);
  assert.deepEqual(pendingKeys(h.wake.state), ['wake:minute']);
});

test('home wake logs one expiry persistence failure across a moving clock and again after recovery', t => {
  const h = wakeHarness(t, { now: 0, windows: [], statuses: {} });
  h.write('older.json', { agent: 'fixture-mouse', sender: '甲', key: 'older', content: 'first to expire' });
  h.start();
  h.setNow(5 * 60 * 1000);
  h.write('newer.json', { agent: 'fixture-mouse', sender: '乙', key: 'newer', content: 'second to expire' });
  h.tick();
  assert.deepEqual(pendingKeys(h.wake.state), ['wake:older', 'wake:newer']);

  const writes = failStateWrites(t, h.stateFile);
  const failures = () => h.logs.filter(row => row.text.includes('过期状态保存失败'));
  for (const seconds of [0, 2, 4, 60, 120]) {
    h.setNow(10 * 60 * 1000 + seconds * 1000);
    h.tick();
  }
  assert.equal(failures().length, 1);

  writes.code = null;
  h.tick();
  assert.deepEqual(pendingKeys(h.wake.state), ['wake:newer']);

  writes.code = 'ENOSPC';
  h.setNow(15 * 60 * 1000);
  h.tick();
  assert.equal(failures().length, 2);
  assert.deepEqual(pendingKeys(h.wake.state), ['wake:newer']);
});

test('home wake logs an enqueue failure again when the source file changes', t => {
  const h = wakeHarness(t);
  failStateWrites(t, h.stateFile);
  const failures = () => h.logs.filter(row => row.text.includes('入队失败'));
  h.write('changing.json', { agent: 'fixture-mouse', key: 'changing', content: 'first' });
  h.start();
  h.tick();
  assert.equal(failures().length, 1);

  h.write('changing.json', { agent: 'fixture-mouse', key: 'changing', content: 'a longer second version' });
  h.tick();
  h.tick();
  assert.equal(failures().length, 2);
});

test('home wake logs a directory open failure again after it recovered', t => {
  const h = wakeHarness(t);
  const mkdir = fs.mkdirSync;
  let failing = true;
  t.mock.method(fs, 'mkdirSync', (dir, ...args) => {
    if (dir === h.wakeDir && failing) throw Object.assign(new Error('fixture'), { code: 'EACCES' });
    return mkdir(dir, ...args);
  });
  const failures = () => h.logs.filter(row => row.text.includes('目录无法打开'));
  h.start();
  h.tick();
  assert.equal(failures().length, 1);
  failing = false;
  h.tick();
  failing = true;
  h.tick();
  assert.equal(failures().length, 2);
});

test('home wake logs a directory read failure again after it recovered', t => {
  const h = wakeHarness(t);
  const readdir = fs.readdirSync;
  let failing = true;
  t.mock.method(fs, 'readdirSync', (dir, ...args) => {
    if (dir === h.wakeDir && failing) throw Object.assign(new Error('fixture'), { code: 'EACCES' });
    return readdir(dir, ...args);
  });
  const failures = () => h.logs.filter(row => row.text.includes('目录无法读取'));
  h.start();
  h.tick();
  assert.equal(failures().length, 1);
  failing = false;
  h.tick();
  failing = true;
  h.tick();
  assert.equal(failures().length, 2);
});

for (const [label, unresumed] of [
  ['comes back empty', async () => null],
  ['throws', async () => { throw Object.assign(new Error('fixture'), { code: 'resume_failed' }); }],
]) {
  test(`a collected side window whose resume ${label} is retried after one minute, not on every tick`, async t => {
    const collected = { ...localWindow, side: { collected: true, parent: 'main' } };
    const resumed = { ...localWindow, id: 'resumed', side: { collected: false, parent: 'main' } };
    let prepared = 0, seatFree = false, h;
    h = wakeHarness(t, {
      now: 0, windows: [collected], statuses: { resumed: { state: 'idle', queueLength: 0 } },
      prepareWindow: async (id, text) => {
        prepared += 1;
        if (!seatFree) return unresumed();
        h.setWindows([resumed]);
        return { id: 'resumed', text };
      },
    });
    h.write('seat.json', { agent: 'fixture-mouse', key: 'seat', content: 'wait for a seat' });
    h.start();
    await until(() => prepared === 1 && h.wake.selected.size === 0);
    for (let tick = 0; tick < 10; tick++) {
      h.setNow(tick * 2000);
      h.tick();
      await until(() => h.wake.selected.size === 0);
    }
    assert.equal(prepared, 1);
    assert.equal(h.sends.length, 0);
    assert.deepEqual(pendingKeys(h.wake.state), ['wake:seat']);
    assert.deepEqual(pendingKeys(h.readState()), ['wake:seat']);

    seatFree = true;
    h.setNow(59_000);
    h.tick();
    await until(() => h.wake.selected.size === 0);
    assert.equal(prepared, 1);
    h.setNow(60_000);
    h.tick();
    await until(() => h.sends.length === 1 && h.wake.selected.size === 0);
    assert.equal(prepared, 2);
    assert.equal(h.sends[0].id, 'resumed');
    assert.deepEqual(pendingKeys(h.wake.state), []);
    assert.deepEqual(pendingKeys(h.readState()), []);
  });
}

function wakeSideAdmission(t, { resume = 'session' } = {}) {
  const HomeDelivery = require('../src/lib/HomeDelivery');
  const { createSideDispatch } = require('../src/lib/side-dispatch');
  const { createWindowOpening } = require('../src/lib/window-opening');
  const { createSideQueue } = require('../src/lib/side-queue');
  const { createSideResume } = require('../src/lib/side-resume');
  const side = { ...localWindow, side: { parent: null, parentThread: 'Topic', branch: 'Side', collected: true, resume } };
  let delivery, router, refusal = null, seatFree = false, admissionCalls = 0;
  const h = wakeHarness(t, { now: 0, windows: [side], statuses: idleOne,
    prepareWindow: (...args) => delivery.prepareWindow(...args),
    hasQueuedSignal: (...args) => delivery.hasQueuedSignal(...args) });
  const store = { roster: [side], workspaces: [{ id: 'ws', displayName: '潮', workDir: h.dir, homeIdentity: identity }] };
  const threads = {
    async getThread(name) { return { name, kind: 'main', project: 'app' }; },
    async branchFor() { return { name: 'Side' }; },
    async writeHolder() {},
  };
  t.mock.method(require('../src/lib/side-briefing'), 'resumeOrdersMessage', () => '你回来了。');
  const resumes = createSideResume({ manager: h.manager, rosterStore: store, threads,
    sideCfgOf: h.manager.get, collecting: new Set(), commitSide: (_, mutate) => Object.assign(side, mutate(side)),
    briefingContext: async () => ({ orders: [] }), sendFirst: () => assert.fail('no standalone opening'),
    isIdleNow: () => false, armIdle: () => {}, say: () => {},
  });
  const sides = { ...resumes, threads, async prepare(options) {
    admissionCalls += 1;
    if (refusal) return refusal;
    if (!seatFree) return { ok: false, status: 409, code: 'side_limit' };
    return resumes.prepare(options);
  } };
  const openings = createWindowOpening({ manager: h.manager, rosterStore: store, sides, homeBridge: {} });
  const queue = createSideQueue({ sides, openings, rosterStore: store,
    failMessage: (message, failure) => router.failMessage(message, failure) });
  openings.setQueue(queue);
  router = createSideDispatch({ openings, rosterStore: store, threads, queue });
  delivery = new HomeDelivery({ manager: h.manager, directory: h.dir, connected: () => true, say: () => {} });
  delivery.sideRouter = router;
  t.after(() => delivery.destroy());
  return { ...h, side, queue, delivery, router, admissionCalls: () => admissionCalls,
    refuse: code => { refusal = { ok: false, status: 503, code }; }, free: () => { seatFree = true; } };
}

for (const scenario of ['survives briefing', 'expires during briefing', 'group starts during holder write']) for (const resume of ['session', 'fresh']) {
  test(`a queued wake: ${scenario} (${resume})`, async t => {
    const expireDuringBriefing = scenario === 'expires during briefing';
    const groupStartsFirst = scenario === 'group starts during holder write';
    const HomeDelivery = require('../src/lib/HomeDelivery');
    const { createSideDispatch } = require('../src/lib/side-dispatch');
    const { createWindowOpening } = require('../src/lib/window-opening');
    const { createSideQueue } = require('../src/lib/side-queue');
    const { createSideResume } = require('../src/lib/side-resume');
    let side = { ...localWindow, side: { parent: null, parentThread: 'Topic', branch: 'Side', collected: true, resume } };
    const seat = { ...localWindow, id: 'occupant', side: { parent: null, parentThread: 'Other', branch: 'Other', collected: false } };
    let delivery;
    const h = wakeHarness(t, { now: 0, staleMs: 60_000, windows: [seat, side], statuses: idleOne,
      prepareWindow: (...args) => delivery.prepareWindow(...args),
      hasQueuedSignal: (...args) => delivery.hasQueuedSignal(...args),
      hasPending: id => delivery.hasPending(id) });
    const rosterStore = { roster: [seat, side], workspaces: [{ id: 'ws', displayName: '潮', workDir: h.dir,
      homeIdentity: identity, sideLimit: 1 }] };
    const holderWrites = [];
    let releaseHolder;
    const holderGate = new Promise(resolve => { releaseHolder = resolve; });
    t.after(releaseHolder);
    const threads = {
      async getThread(name) { return { name, kind: 'main', project: 'app' }; },
      async branchFor() { return { name: 'Side' }; },
      async writeHolder(...args) { holderWrites.push(args.slice(0, 2)); if (groupStartsFirst) await holderGate; },
    };
    let briefingEntered = false, releaseBriefing;
    const gate = new Promise(resolve => { releaseBriefing = resolve; });
    t.after(releaseBriefing);
    const sides = { threads, ...createSideResume({ manager: h.manager, rosterStore, threads,
      sideCfgOf: id => rosterStore.roster.find(row => row.id === id && row.side),
      collecting: new Set(), commitSide: (id, mutate) => {
        side = mutate(side);
        rosterStore.roster = [side];
        h.setWindows(rosterStore.roster);
      }, briefingContext: async () => { briefingEntered = true; await gate; return { orders: [] }; },
      sendFirst: () => assert.fail('no standalone opening'), isIdleNow: () => false, armIdle: () => {}, say: () => {},
    }) };
    const openings = createWindowOpening({ manager: h.manager, rosterStore, sides, homeBridge: {} });
    let router;
    const queue = createSideQueue({ sides, openings, rosterStore, failMessage: (...args) => router.failMessage(...args) });
    openings.setQueue(queue);
    router = createSideDispatch({ openings, rosterStore, threads, queue });
    delivery = new HomeDelivery({ manager: h.manager, directory: h.dir, connected: () => true, say: () => {} });
    delivery.sideRouter = router;
    t.after(() => delivery.destroy());
    delivery.start();
    h.write('resume.json', { agent: 'fixture-mouse', key: 'resume', content: 'queued wake' });
    h.start();
    await until(() => delivery.hasQueuedSignal(side.id, 'wake'));
    assert.deepEqual(queue.queued().map(row => row.count), [1]);
    assert.equal(side.side.collected, true);
    assert.equal(briefingEntered, false);
    rosterStore.roster = [side];
    h.setWindows(rosterStore.roster);
    const drain = queue.drain('ws');
    await until(() => briefingEntered);
    assert.equal(side.side.collected, true, 'set the clock before the actual uncollect commit');
    if (expireDuringBriefing) h.setNow(60_000);
    releaseBriefing();
    if (groupStartsFirst) {
      await until(() => holderWrites.length === 1);
      assert.equal(side.side.collected, false);
      const HomeInbox = require('../src/lib/HomeInbox');
      const inbox = new HomeInbox({ getWindows: h.manager.list,
        observe: record => delivery.receive(record), baselineMessage: () => {} });
      inbox.group({ type: 'message', sender: 'human', room: 'group-dev',
        content: 'ordinary group line', to: [side.homeIdentity.id] });
      delivery.tick();
      await until(() => h.sends.some(row => row.received.caller === 'group:bridge'));
      await until(() => !delivery.hasPending(side.id));
      releaseHolder();
    }
    await drain;
    await until(() => h.wake.selected.size === 0);
    assert.deepEqual(queue.queued(), []);
    if (groupStartsFirst && resume === 'fresh') {
      // 名册一落盘它就算醒着：写 holder 时直接进窗口的那条，排在开场后面。
      assert.deepEqual(h.sends.map(row => row.received.caller), ['side-window', 'group:bridge', 'wake:bridge']);
      assert.equal(h.sends[0].received.resumeTrigger, true);
      assert.match(h.sends[1].message, /ordinary group line/);
      assert.doesNotMatch(h.sends[1].message, /^你是/, '群消息不带开场');
      assert.equal(h.sends[2].message, '[拍醒·本机] queued wake', '拍醒不带开场');
    } else if (groupStartsFirst) {
      assert.deepEqual(h.sends.map(row => row.received.caller), ['group:bridge', 'wake:bridge']);
      assert.match(h.sends[0].message, /ordinary group line/);
      assert.match(h.sends[1].message, /\[拍醒·本机\] queued wake$/);
      assert.deepEqual(h.sends.map(row => row.message.startsWith('你回来了。')), [true, false]);
    } else if (expireDuringBriefing) {
      assert.deepEqual(h.sends, []);
      assert.deepEqual({ collected: side.side.collected, holderWrites }, { collected: true, holderWrites: [] });
    } else if (resume === 'fresh') {
      assert.equal(side.side.collected, false);
      assert.equal(holderWrites.length, 1);
      assert.deepEqual(h.sends.map(row => row.received.caller), ['side-window', 'wake:bridge'], '开场一轮，拍醒一轮');
      assert.match(h.sends[0].message, /^你是/);
      assert.equal(h.sends[1].message, '[拍醒·本机] queued wake');
    } else {
      assert.equal(side.side.collected, false);
      assert.equal(holderWrites.length, 1);
      assert.equal(h.sends.length, 1);
      assert.match(h.sends[0].message, /^你回来了。.*\n[\s\S]*\[拍醒·本机\] queued wake$/);
    }
  });
}

test('a fresh resume that grows a branch queues its opening before a group line that arrives while the main thread holder clears', async t => {
  const HomeDelivery = require('../src/lib/HomeDelivery');
  const HomeInbox = require('../src/lib/HomeInbox');
  const { createSideResume } = require('../src/lib/side-resume');
  const { resumeForMessage } = require('../src/lib/resume-round');
  let side = { ...localWindow, side: { parent: null, parentThread: 'Topic', branch: 'Topic', collected: true, resume: 'fresh' } };
  const h = wakeHarness(t, { windows: [side], statuses: idleOne });
  const rosterStore = { roster: [side], workspaces: [{ id: 'ws', displayName: '潮', workDir: h.dir, homeIdentity: identity }] };
  const holderWrites = [];
  let releaseClear;
  const clearGate = new Promise(resolve => { releaseClear = resolve; });
  t.after(releaseClear);
  const threads = {
    async getThread(name) { return { name, kind: 'main', project: 'app', status: '施工中' }; },
    async branchFor() { return { name: 'Side' }; },
    async writeHolder(...args) {
      holderWrites.push(args.slice(0, 2));
      if (args[0] === 'Topic' && args[1] === '') await clearGate;
    },
  };
  const sides = createSideResume({ manager: h.manager, rosterStore, threads,
    sideCfgOf: id => rosterStore.roster.find(row => row.id === id && row.side),
    collecting: new Set(), commitSide: (id, mutate) => {
      side = mutate(side);
      rosterStore.roster = [side];
      h.setWindows(rosterStore.roster);
    }, briefingContext: async () => ({ orders: [] }),
    sendFirst: () => assert.fail('no standalone opening'), isIdleNow: () => false, armIdle: () => {}, say: () => {},
  });
  const delivery = new HomeDelivery({ manager: h.manager, directory: h.dir, connected: () => true, say: () => {} });
  delivery.start();
  t.after(() => delivery.destroy());
  // 她私聊叫回走的就是这一下：不带拍醒信号，开场不留给后来的那条去拼。
  const resumed = resumeForMessage(sides, { side: side.side, id: side.id });
  await until(() => holderWrites.length === 1);
  assert.deepEqual(holderWrites, [['Topic', '']], '长了分支，先清主线上的 holder');
  assert.equal(side.side.collected, false);
  const inbox = new HomeInbox({ getWindows: h.manager.list,
    observe: record => delivery.receive(record), baselineMessage: () => {} });
  inbox.group({ type: 'message', sender: 'human', room: 'group-dev',
    content: 'ordinary group line', to: [side.homeIdentity.id] });
  delivery.tick();
  await until(() => h.sends.some(row => row.received.caller === 'group:bridge'));
  assert.deepEqual(h.sends.map(row => row.received.caller), ['side-window', 'group:bridge'],
    '开场在前，清 holder 时直接进窗口的那条在后');
  assert.equal(h.sends[0].received.resumeTrigger, true);
  assert.match(h.sends[0].message, /^你是/);
  assert.match(h.sends[1].message, /ordinary group line/);
  assert.doesNotMatch(h.sends[1].message, /^你是/, '群消息不带开场');
  releaseClear();
  assert.deepEqual(await resumed, { ok: true, opening: null, ranResume: true });
  assert.deepEqual(holderWrites, [['Topic', ''], ['Side', side.displayName]]);
  assert.equal(side.side.branch, 'Side');
});

test('a no-main wake retried during side admission queues once and carries the opening on resume', async t => {
  const h = wakeSideAdmission(t);
  h.write('first.json', { agent: 'fixture-mouse', key: 'first', content: 'first wake' });
  h.start();
  await until(() => h.delivery.hasQueuedSignal(h.side.id, 'wake'));
  for (const seconds of [60, 120]) {
    h.setNow(seconds * 1000);
    h.write('latest.json', { agent: 'fixture-mouse', key: `latest-${seconds}`, content: `latest wake ${seconds}` });
    h.tick();
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(h.queue.queued().map(entry => entry.count), [1]);
    assert.deepEqual(pendingKeys(h.readState()), [`wake:latest-${seconds}`]);
  }
  assert.equal(h.sends.length, 0);
  h.free();
  await h.queue.drain('ws');
  await until(() => h.wake.selected.size === 0);
  assert.deepEqual(h.sends.map(row => row.message), ['你回来了。\n\n[拍醒·本机] latest wake 120']);
  assert.deepEqual(pendingKeys(h.readState()), []);
});

test('a queued wake keeps the resume opening until its turn really starts', async t => {
  const h = wakeSideAdmission(t);
  const send = h.manager.sendBackgroundMessage;
  h.manager.sendBackgroundMessage = async () => ({ skipped: 'fixture-before-start' });
  h.write('resume.json', { agent: 'fixture-mouse', key: 'resume', content: 'queued wake' });
  h.start();
  await until(() => h.queue.queued().length === 1);
  h.free();
  await h.queue.drain('ws');
  await until(() => h.wake.selected.size === 0);
  h.manager.sendBackgroundMessage = send;
  h.setNow(60_000);
  h.tick();
  await until(() => h.sends.length === 1);
  assert.deepEqual(h.sends.map(row => row.message), ['你回来了。\n\n[拍醒·本机] queued wake']);
  assert.deepEqual(pendingKeys(h.readState()), []);
});

test('only the first of two started wakes carries the opening from the same resume', async t => {
  const h = wakeSideAdmission(t);
  h.write('first.json', { agent: 'fixture-mouse', key: 'first', content: 'first wake' });
  h.start();
  await until(() => h.delivery.hasQueuedSignal(h.side.id, 'wake'));
  h.free();
  await h.queue.drain('ws');
  await until(() => h.wake.selected.size === 0);
  h.setNow(60_000);
  h.write('second.json', { agent: 'fixture-mouse', key: 'second', content: 'second wake' });
  h.tick();
  await until(() => h.sends.length === 2 && h.wake.selected.size === 0);
  assert.deepEqual(h.sends.map(row => row.message), [
    '你回来了。\n\n[拍醒·本机] first wake', '[拍醒·本机] second wake',
  ]);
  assert.deepEqual(pendingKeys(h.readState()), []);
});

for (const resume of ['session', 'fresh']) {
  test(`a heartbeat that resumes a collected side (${resume})`, async t => {
    const HomeHeartbeat = require('../src/lib/HomeHeartbeat');
    const h = wakeSideAdmission(t, { resume });
    const send = h.manager.sendBackgroundMessage;
    // 开场进了窗口的队，窗口就不是空的：心跳发之前看的那一眼会看到它。
    h.manager.sendBackgroundMessage = async (id, message, received) => {
      if (received.caller === 'side-window') h.setStatuses({ one: { state: 'busy', queueLength: 1 } });
      return send(id, message, received);
    };
    const clock = new Date(2026, 0, 1, 10);
    const heartbeat = new HomeHeartbeat({ manager: h.manager, delivery: h.delivery, directory: h.dir,
      config: { enabled: true, schedule: { 'fixture-mouse': [10] }, template: 'fixture heartbeat' },
      now: () => clock, staleMs: 60_000 });
    t.after(() => heartbeat.destroy());
    heartbeat.start();
    await until(() => h.delivery.hasQueuedSignal(h.side.id, 'heartbeat'));
    h.free();
    await h.queue.drain('ws');
    await until(() => heartbeat.selected.size === 0);
    assert.equal(h.side.side.collected, false);
    if (resume === 'session') {
      assert.deepEqual(h.sends.map(row => row.message), ['你回来了。\n\n[心跳] fixture heartbeat'],
        '原会话接回：开场和心跳是同一轮');
      return;
    }
    assert.deepEqual(h.sends.map(row => row.received.caller), ['side-window'], '开场先自己一轮，心跳不扣它');
    assert.equal(h.sends[0].received.resumeTrigger, true);
    h.setStatuses(idleOne);
    heartbeat.tick();
    await until(() => h.sends.length === 2 && heartbeat.selected.size === 0);
    assert.deepEqual(h.sends.map(row => row.received.caller), ['side-window', 'heartbeat:bridge']);
    assert.equal(h.sends[1].message, '[心跳] fixture heartbeat', '开场那一轮完了，心跳原样进下一轮');
  });
}

test('side admission drops an expired heartbeat without calling the opener', async t => {
  const HomeHeartbeat = require('../src/lib/HomeHeartbeat');
  const h = wakeSideAdmission(t);
  let clock = new Date(2026, 0, 1, 10);
  const heartbeat = new HomeHeartbeat({ manager: h.manager, delivery: h.delivery, directory: h.dir,
    config: { enabled: true, schedule: { 'fixture-mouse': [10] }, template: 'fixture heartbeat' },
    now: () => clock, staleMs: 60_000 });
  t.after(() => heartbeat.destroy());
  heartbeat.start();
  await until(() => h.delivery.hasQueuedSignal(h.side.id, 'heartbeat'));
  assert.equal(h.admissionCalls(), 1);
  clock = new Date(clock.getTime() + 60_000);
  h.free();
  await h.queue.drain('ws');
  await until(() => heartbeat.selected.size === 0);
  assert.equal(h.admissionCalls(), 1);
  assert.equal(h.side.side.collected, true);
  assert.deepEqual(h.queue.queued(), []);
  assert.deepEqual(h.sends, []);
});

test('queued no-main wake reports the resume refusal code rather than a missing window', async t => {
  const h = wakeSideAdmission(t);
  h.write('first.json', { agent: 'fixture-mouse', key: 'first', content: 'private wake body' });
  h.start();
  await until(() => h.delivery.hasQueuedSignal(h.side.id, 'wake'));
  h.refuse('disconnected');
  await h.queue.drain('ws');
  await until(() => h.wake.selected.size === 0);
  const report = h.logs.find(row => row.text.includes('接回副窗失败'))?.text || '';
  assert.match(report, /家里断线（disconnected）/);
  assert.doesNotMatch(report, /找不到窗口|private wake body/);
  assert.deepEqual(h.sends, []);
  assert.deepEqual(pendingKeys(h.readState()), ['wake:first']);
});

test('a wake whose side window keeps failing to resume still expires at ten minutes', async t => {
  const collected = { ...localWindow, side: { collected: true, parent: 'main' } };
  let prepared = 0;
  const h = wakeHarness(t, { now: 0, windows: [collected], statuses: {},
    prepareWindow: async () => { prepared += 1; return null; } });
  h.write('never.json', { agent: 'fixture-mouse', key: 'never', content: 'no seat ever' });
  h.start();
  await until(() => prepared === 1 && h.wake.selected.size === 0);
  h.setNow(10 * 60 * 1000 - 1);
  h.tick();
  await until(() => h.wake.selected.size === 0);
  assert.equal(prepared, 2);
  h.setNow(10 * 60 * 1000);
  h.tick();
  await until(() => h.wake.selected.size === 0);
  assert.equal(prepared, 2);
  assert.equal(h.sends.length, 0);
  assert.deepEqual(pendingKeys(h.wake.state), []);
  assert.equal(h.logs.filter(row => row.text.includes('已作废')).length, 1);
});

for (const missingLiveId of [false, true]) {
  test(`order notice SSE/history enters a window ${missingLiveId ? 'twice without the live id' : 'once with matching ids'}`, async t => {
    const dir = directory(t), fake = await home(t);
    const config = { privateUrl: fake.url, publicUrl: fake.url, tokenFile: path.join(dir, 'token.json'),
      kind: 'mousecrew', group: { room: 'group-dev', name: 'Home', members: [] } };
    fake.data.set('/api/projects', [{ prefix: 'TST' }]);
    const h = bridge(t, dir, fake, fake, { config,
      getWindows: () => [localWindow], getStatus: () => ({ one: { state: 'idle', queueLength: 0 } }),
      timing: { poll: 40, request: 500, delivery: 10, presence: 60000 } });
    h.instance.start(); await until(() => h.instance.status().connected);
    const message = row(1, '@潮 TST-001 notice', { order_id: 'TST-001', to: ['fixture-mouse'] });
    const live = event(message);
    if (missingLiveId) delete live.order_id;
    fake.send('/api/group/events?rooms=all', live);
    await until(() => h.sends.length === 1);
    fake.history.push(message);
    const polls = fake.requests.filter(req => req.path.includes('pending')).length;
    await until(() => fake.requests.filter(req => req.path.includes('pending')).length >= polls + 2);
    await until(() => h.sends.length === (missingLiveId ? 2 : 1));
    assert.equal(h.sends.length, missingLiveId ? 2 : 1);
  });
}

test('mousecrew routes the first live order to its side before the first presence completes', async t => {
  const { createSideDispatch } = require('../src/lib/side-dispatch');
  const { createSideThreads } = require('../src/lib/side-threads');
  const dir = directory(t), fake = await home(t);
  fake.holdPresence = true;
  fake.data.set('/api/projects', [{ id: 'new-project', prefix: 'TST' }]);
  fake.data.set('/api/orders/TST-001', { id: 'TST-001', title: 'first live order', status: 'assigned', thread: 'Topic', timeline: [] });
  const windows = [localWindow, { ...localWindow, id: 'two',
    homeIdentity: { id: 'fixture-side', aliases: ['Fixture side'] },
    side: { parent: 'one', parentThread: 'Topic', branch: 'Fixture side', collected: false } }];
  const config = { privateUrl: fake.url, publicUrl: fake.url, tokenFile: path.join(dir, 'token.json'),
    kind: 'mousecrew', group: { room: 'group-dev', name: 'Home', members: [] } };
  const h = bridge(t, dir, fake, fake, { config,
    getWindows: () => windows, getStatus: () => ({ one: { state: 'idle', queueLength: 0 }, two: { state: 'idle', queueLength: 0 } }),
    timing: { poll: 60000, request: 1000, delivery: 10, presence: 60000 } });
  const opened = [];
  h.instance.setSideRouter(createSideDispatch({ homeBridge: h.instance,
    queue: { onCollected() {}, queued: () => [] },
    threads: createSideThreads({ homeBridge: h.instance }),
    rosterStore: { roster: windows, workspaces: [{ id: 'ws', homeIdentity: identity }] },
    openings: { open: async options => { opened.push(options); return { ok: true, id: 'two' }; } },
  }));
  h.instance.start();
  await until(() => fake.heldPresence.length === 1);
  fake.send('/api/group/events?rooms=all', event(row(1, '@潮 first-live-order', { to: ['fixture-mouse'], order_id: 'TST-001' })));
  await until(() => h.sends.length === 1);
  assert.equal(h.sends[0].id, 'two');
  assert.match(h.sends[0].message, /first-live-order/);
  assert.equal(opened.length, 1);
  assert.equal(opened[0].topic, 'Topic');
  assert.deepEqual(opened[0].orderRefs, ['TST-001']);
  assert.equal(fake.requests.filter(request => request.path === '/api/projects').length, 1);
  fake.holdPresence = false;
  for (const res of fake.heldPresence) res.end('{}');
});

// A home that has just minted a project never tells this member the new prefix on
// its own: an order notice about it has to read the table once more and look again.
function sideFor(h, windows, opened) {
  const { createSideDispatch } = require('../src/lib/side-dispatch');
  const { createSideThreads } = require('../src/lib/side-threads');
  h.instance.setSideRouter(createSideDispatch({ homeBridge: h.instance,
    queue: { onCollected() {}, queued: () => [] },
    threads: createSideThreads({ homeBridge: h.instance }),
    rosterStore: { roster: windows, workspaces: [{ id: 'ws', homeIdentity: identity }] },
    openings: { open: async options => { opened.push(options); return { ok: true, id: 'two' }; } },
  }));
}
function readCount(fake) { return fake.requests.filter(request => request.path === '/api/projects').length; }
// A real prefix table over a scripted project list: answers[n] is what the nth read returns
// (a function gets the promise controls, so a read can be held).
function prefixTable(options = {}) {
  const HomePrefixTable = require('../src/lib/homePrefixTable');
  const answers = options.answers || [];
  const said = [];
  let served = 0;
  const table = new HomePrefixTable({ kind: 'mousecrew', orderPrefixes: [],
    say: (level, text) => said.push(text), current: options.current || (() => true),
    running: options.running || (() => true),
    projects: () => { const answer = answers[served]; served += 1;
      return typeof answer === 'function' ? answer() : Promise.resolve(answer || []); } });
  table.list.push(...(options.prefixes || ['APP']));
  table.asked = () => served;
  table.said = said;
  return table;
}
const orderSide = () => ({ ...localWindow, id: 'two',
  homeIdentity: { id: 'fixture-side', aliases: ['Fixture side'] },
  side: { parent: 'one', parentThread: 'Topic', branch: 'Fixture side', collected: false } });

test('an order number still not in the table is asked for again once its twenty seconds are up', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: 1_000_000 });
  const table = prefixTable({ prefixes: ['APP'], answers: [() => [], () => []] });
  await table.refresh('controller', '补读', 'ABS');
  assert.equal(table.asked(), 1, 'the first ask goes out');
  assert.equal(await table.refresh('controller', '补读', 'ABS'), null, 'inside the twenty seconds it keeps quiet');
  t.mock.timers.tick(20_001);
  await table.refresh('controller', '补读', 'ABS');
  assert.equal(table.asked(), 2, 'past the twenty seconds it asks again');
  t.mock.timers.reset();
});

test('an order about a prefix the table has not read yet reads the table once and reaches its side', async t => {
  const dir = directory(t), fake = await home(t);
  fake.data.set('/api/projects', [{ id: 'old-project', prefix: 'OLD' }]);
  fake.data.set('/api/orders/NEW-001', { id: 'NEW-001', title: 'made a moment ago', status: 'assigned', thread: 'Topic', timeline: [] });
  const windows = [localWindow, orderSide()];
  const config = { privateUrl: fake.url, publicUrl: fake.url, tokenFile: path.join(dir, 'token.json'),
    kind: 'mousecrew', group: { room: 'group-dev', name: 'Home', members: [] } };
  const h = bridge(t, dir, fake, fake, { config, getWindows: () => windows,
    getStatus: () => ({ one: { state: 'idle', queueLength: 0 }, two: { state: 'idle', queueLength: 0 } }),
    timing: { poll: 60000, request: 1000, delivery: 10, presence: 60000 } });
  const opened = [];
  sideFor(h, windows, opened);
  h.instance.start(); await untilLong(() => h.instance.status().connected);
  // Connecting reads the table, and so does the presence round after its own roster
  // round-trip: both have to reach the home and land before the line's own read is counted.
  await untilLong(() => readCount(fake) >= 2);
  await untilLong(() => h.instance.prefixes.read === null);
  const readsAtConnect = readCount(fake);
  fake.data.set('/api/projects', [{ id: 'old-project', prefix: 'OLD' }, { id: 'new-project', prefix: 'NEW' }]);
  fake.send('/api/group/events?rooms=all', event(row(1, '@潮 made-a-moment-ago', { to: ['fixture-mouse'], order_id: 'NEW-001' })));
  await untilLong(() => h.sends.length === 1);
  assert.equal(readCount(fake), readsAtConnect + 1, 'the line asked the home for the table exactly once');
  assert.equal(h.sends[0].id, 'two');
  assert.equal(opened.length, 1);
  assert.deepEqual(opened[0].orderRefs, ['NEW-001']);
});

test('two notices with the same new prefix both reach their side after one read', async t => {
  const HomeInbox = require('../src/lib/HomeInbox');
  let release;
  const records = [];
  const table = prefixTable({ answers: [() => new Promise(resolve => {
    release = () => resolve([{ id: 'new-project', prefix: 'NEW' }]);
  })] });
  const inbox = new HomeInbox({ getWindows: () => [localWindow], observe: record => records.push(record),
    baselineMessage: () => {}, orderPrefixes: table.list, refreshPrefixes: prefix => table.refresh('controller', '补读', prefix) });
  inbox.history([]);
  inbox.group(event(row(1, '@潮 first', { to: ['fixture-mouse'], order_id: 'NEW-001' })));
  inbox.group(event(row(2, '@潮 second', { to: ['fixture-mouse'], order_id: 'NEW-002' })));
  await sleep(20);
  assert.equal(table.asked(), 1, 'the second one does not read the table again');
  release();
  await inbox.queue;
  assert.deepEqual(records.map(record => record.message.orderRef.id), ['NEW-001', 'NEW-002']);
});

test('one unread prefix asks for the table once in twenty seconds; nothing else asks at all', async t => {
  const HomeInbox = require('../src/lib/HomeInbox');
  const seen = [];
  const table = prefixTable({ prefixes: ['APP'], answers: [[{ id: 'app', prefix: 'APP' }]] });
  const inbox = new HomeInbox({ getWindows: () => [localWindow], observe: record => seen.push(record.message.content),
    baselineMessage: () => {}, orderPrefixes: table.list, refreshPrefixes: prefix => table.refresh('controller', '补读', prefix) });
  inbox.history([]);
  const line = (n, content, extra = {}) => event(row(n, content, { to: ['fixture-mouse'], ...extra }));
  inbox.group(line(1, '@潮 ghost one', { order_id: 'GHOST-001' }));
  inbox.group(line(2, '@潮 ghost two', { order_id: 'GHOST-002' }));
  inbox.group(line(3, '@潮 plain line'));
  inbox.group(line(4, '@潮 known order', { order_id: 'APP-1' }));
  inbox.group(line(5, '@潮 other ghost', { order_id: 'OTHER-001' }));
  await inbox.queue;
  assert.equal(table.asked(), 2, 'the ask for GHOST, then one more read for everything still waiting');
  assert.deepEqual(seen, ['@潮 ghost one', '@潮 ghost two', '@潮 plain line', '@潮 known order', '@潮 other ghost']);
});

test('four unread prefixes at once that the table never has take two reads and all four fall to the main window', async t => {
  const HomeInbox = require('../src/lib/HomeInbox');
  const records = [];
  const table = prefixTable({ prefixes: ['APP'], answers: [[{ id: 'app', prefix: 'APP' }], [{ id: 'app', prefix: 'APP' }]] });
  const inbox = new HomeInbox({ getWindows: () => [localWindow], observe: record => records.push(record),
    baselineMessage: () => {}, orderPrefixes: table.list,
    refreshPrefixes: prefix => table.refresh('controller', '补读', prefix) });
  inbox.history([]);
  const line = (n, extra) => event(row(n, `@潮 unread ${n}`, { to: ['fixture-mouse'], ...extra }));
  inbox.group(line(1, { order_id: 'ONE-001' }));
  inbox.group(line(2, { order_id: 'TWO-001' }));
  inbox.group(line(3, { order_id: 'THR-001' }));
  inbox.group(line(4, { order_id: 'FOU-001' }));
  await inbox.queue;
  assert.equal(table.asked(), 2, 'the first ask, then one more read for everything still waiting');
  assert.deepEqual(records.map(record => record.message.content),
    ['@潮 unread 1', '@潮 unread 2', '@潮 unread 3', '@潮 unread 4']);
  assert.deepEqual(records.map(record => record.message.orderRef.id), [null, null, null, null],
    'none of them names a home project, so none of them gets a side');
});

test('the one more read names everything still waiting, even prefixes the first read did not bring', async t => {
  const HomeInbox = require('../src/lib/HomeInbox');
  const records = [];
  const table = prefixTable({ prefixes: ['APP'],
    answers: [[{ id: 'one', prefix: 'ONE' }], [{ id: 'one', prefix: 'ONE' }, { id: 'two', prefix: 'TWO' }]] });
  const inbox = new HomeInbox({ getWindows: () => [localWindow], observe: record => records.push(record),
    baselineMessage: () => {}, orderPrefixes: table.list,
    refreshPrefixes: prefix => table.refresh('controller', '补读', prefix) });
  inbox.history([]);
  const line = (n, extra) => event(row(n, `@潮 unread ${n}`, { to: ['fixture-mouse'], ...extra }));
  inbox.group(line(1, { order_id: 'ONE-001' }));
  inbox.group(line(2, { order_id: 'TWO-001' }));
  await inbox.queue;
  assert.equal(table.asked(), 2, 'the first read brought ONE only; one more read brings the rest');
  assert.deepEqual(records.map(record => record.message.orderRef.id), ['ONE-001', 'TWO-001'],
    'both lines are named, so both get their side, in arrival order');
});

test('one table read serves a burst, and two of them never run at once', async t => {
  let release;
  const table = prefixTable({ prefixes: [], answers: [() => new Promise(resolve => {
    release = () => resolve([{ id: 'tst', prefix: 'TST' }]);
  })] });
  const first = table.refresh('controller', '', 'AAA');
  const second = table.refresh('controller', '', 'BBB');
  assert.equal(second, first, 'the second line waits on the read already in flight');
  await sleep(10);
  assert.equal(table.asked(), 1);
  release();
  await first;
  assert.equal(table.asked(), 1);
  assert.deepEqual(table.list, ['TST']);
});

test('a line that only waited on another prefix reads once for its own', async t => {
  let release;
  const table = prefixTable({ prefixes: [], answers: [() => new Promise(resolve => {
    release = () => resolve([{ id: 'aaa', prefix: 'AAA' }]);
  }), [{ id: 'aaa', prefix: 'AAA' }, { id: 'bbb', prefix: 'BBB' }]] });
  const first = table.refresh('controller', '', 'AAA');
  const joined = table.refresh('controller', '', 'BBB');
  assert.equal(joined, first);
  release();
  await first;
  assert.equal(table.asked(), 1);
  assert.equal(table.list.includes('BBB'), false, 'the read it waited on went out before its own project existed');
  const own = table.refresh('controller', '补读', 'BBB');
  assert.ok(own, 'so its own prefix gets a read of its own');
  await own;
  assert.equal(table.asked(), 2);
  assert.deepEqual(table.list, ['AAA', 'BBB']);
  assert.equal(table.refresh('controller', '补读', 'BBB'), null, 'and then it waits its twenty seconds');
});

test('every read a line asked for says so, and a kept-back one says why', async t => {
  const down = () => Promise.reject(Object.assign(new Error('down'), { code: 'http_500' }));
  const late = () => Promise.reject(Object.assign(new Error('late'), { code: 'timeout' }));
  const table = prefixTable({ prefixes: [], answers: [down, down, down, late] });
  await table.refresh('controller');
  await table.refresh('controller');
  assert.equal(table.said.length, 1, 'the presence tick does not repeat itself every twenty seconds');
  await table.refresh('controller', '补读');
  assert.equal(table.said.length, 2, 'a read a line asked for says so even after the tick already failed');
  assert.match(table.said[1], /单号前缀读取失败（补读）/);
  await table.refresh('controller', '补读');
  assert.equal(table.said.length, 3);
  assert.match(table.said[2], /单号前缀读取超时（补读）/);
});

test('a read made useless because the bridge went away says so', async t => {
  const table = prefixTable({ prefixes: [], answers: [null], current: () => false });
  await table.refresh('controller', '补读');
  assert.match(table.said[0], /作废（补读）：家桥没连着/);
});

test('a line whose mentions column is broken is logged as it is handed over, not while it waits', async t => {
  const HomeInbox = require('../src/lib/HomeInbox');
  const said = [], records = [];
  let resolveRead;
  const inbox = new HomeInbox({ getWindows: () => [localWindow], observe: record => records.push(record),
    baselineMessage: () => {}, orderPrefixes: ['APP'], say: (level, text) => said.push(text),
    refreshPrefixes: () => new Promise(resolve => {
      resolveRead = () => { inbox.orderPrefixes.push('NEW'); resolve(true); };
    }) });
  inbox.history([]);
  inbox.group({ type: 'message', sender: 'visitor', room: 'group-dev', content: '@潮 unread',
    mentions: 'not-an-array', messageId: 42, order_id: 'NEW-001' });
  await until(() => typeof resolveRead === 'function');
  assert.deepEqual(said, [], 'a line still waiting on a read has said nothing yet');
  resolveRead();
  await inbox.queue;
  assert.equal(records.length, 1, 'it is handed over once');
  assert.equal(said.length, 1, 'and one line is written, at that hand-over');
  assert.match(said[0], /家带来的叫谁那一栏坏了/);
});

test('a read cut off while the bridge is still running says it was voided, and a destroyed bridge stays quiet', async t => {
  // An aborted request leaves the controller it was sent on behind: it is still live, just
  // no longer current. That is what tells a cut-off read apart from a bridge that is gone.
  let current = true;
  const cutOff = () => { current = false; return Promise.reject(Object.assign(new Error('gone'), { code: 'aborted' })); };
  const live = prefixTable({ prefixes: [], answers: [cutOff], running: () => true, current: () => current });
  await live.refresh('controller', '补读');
  assert.equal(live.said.length, 1, 'one line for the interrupted read');
  assert.match(live.said[0], /作废（补读）：断线了/);

  current = true;
  const destroyed = prefixTable({ prefixes: [], answers: [cutOff], running: () => false, current: () => true });
  await destroyed.refresh('controller', '补读');
  assert.deepEqual(destroyed.said, [], 'a destroyed bridge has no log to write into');
});

test('a prefix the home really does not have still falls to the main window', async t => {
  const dir = directory(t), fake = await home(t);
  fake.data.set('/api/projects', [{ id: 'old-project', prefix: 'OLD' }]);
  const windows = [localWindow, orderSide()];
  const config = { privateUrl: fake.url, publicUrl: fake.url, tokenFile: path.join(dir, 'token.json'),
    kind: 'mousecrew', group: { room: 'group-dev', name: 'Home', members: [] } };
  const h = bridge(t, dir, fake, fake, { config, getWindows: () => windows,
    getStatus: () => ({ one: { state: 'idle', queueLength: 0 }, two: { state: 'idle', queueLength: 0 } }),
    timing: { poll: 60000, request: 1000, delivery: 10, presence: 60000 } });
  const opened = [];
  sideFor(h, windows, opened);
  h.instance.start(); await untilLong(() => h.instance.status().connected);
  for (const n of [1, 2]) {
    fake.send('/api/group/events?rooms=all', event(row(n, `@潮 ghost-${n}`, { to: ['fixture-mouse'], order_id: `GHOST-00${n}` })));
    await untilLong(() => h.sends.length === n);
  }
  assert.deepEqual(h.sends.map(send => send.id), ['one', 'one']);
  assert.equal(opened.length, 0);
});

test('a prefix read that never comes back hands the line over and says it timed out', async t => {
  const dir = directory(t), fake = await home(t);
  fake.data.set('/api/projects', [{ id: 'old-project', prefix: 'OLD' }]);
  const windows = [localWindow, orderSide()];
  const config = { privateUrl: fake.url, publicUrl: fake.url, tokenFile: path.join(dir, 'token.json'),
    kind: 'mousecrew', group: { room: 'group-dev', name: 'Home', members: [] } };
  const h = bridge(t, dir, fake, fake, { config, getWindows: () => windows,
    getStatus: () => ({ one: { state: 'idle', queueLength: 0 }, two: { state: 'idle', queueLength: 0 } }),
    timing: { poll: 60000, request: 500, delivery: 10, presence: 60000 } });
  const opened = [];
  sideFor(h, windows, opened);
  h.instance.start(); await untilLong(() => h.instance.status().connected);
  fake.holdProjects = true;
  fake.send('/api/group/events?rooms=all', event(row(1, '@潮 ghost', { to: ['fixture-mouse'], order_id: 'GHOST-001' })));
  await untilLong(() => h.sends.length === 1);
  assert.deepEqual(h.sends.map(send => send.id), ['one'], 'no order number in time, so it goes to the main window');
  assert.equal(opened.length, 0);
  assert.equal(h.logbook.query({ q: '单号前缀读取超时' }).entries.length, 1);
  fake.heldProjects.forEach(res => res.end());
});

test('an SSE line held in the queue and the same row from history reach the main window once', async t => {
  const dir = directory(t), fake = await home(t);
  fake.data.set('/api/projects', [{ id: 'old-project', prefix: 'OLD' }]);
  const windows = [localWindow];
  const config = { privateUrl: fake.url, publicUrl: fake.url, tokenFile: path.join(dir, 'token.json'),
    kind: 'mousecrew', group: { room: 'group-dev', name: 'Home', members: [] } };
  const h = bridge(t, dir, fake, fake, { config, getWindows: () => windows,
    getStatus: () => ({ one: { state: 'idle', queueLength: 0 } }),
    timing: { poll: 200, request: 3000, delivery: 10, presence: 60000 } });
  const opened = [];
  sideFor(h, windows, opened);
  h.instance.start(); await untilLong(() => h.instance.status().connected);
  await untilLong(() => h.logbook.query({ q: '基线建立' }).entries.length === 1);
  fake.holdProjects = true;
  const notice = row(41, '@潮 held order', { to: ['fixture-mouse'], order_id: 'ZED-001' });
  fake.send('/api/group/events?rooms=all', event(notice));
  await untilLong(() => h.instance.inbox.queued === 1);
  const pulls = () => fake.requests.filter(req => req.path.includes('/api/group/history')).length;
  const before = pulls();
  fake.history.push({ ...notice, ts: notice.ts.replace('T', ' ').replace('Z', '') });
  // The same row comes back on this poll and on the next one, still while it is queued.
  await untilLong(() => pulls() >= before + 2);
  fake.holdProjects = false;
  for (const held of fake.heldProjects.splice(0)) {
    held.setHeader('Content-Type', 'application/json');
    held.end(JSON.stringify([{ id: 'old-project', prefix: 'OLD' }]));
  }
  await untilLong(() => h.sends.length >= 1);
  await untilLong(() => h.instance.inbox.queued === 0);
  assert.deepEqual(h.sends.map(send => send.id), ['one'], 'recognized by neither read, so it goes to the main window');
  assert.equal(h.instance.status().received, 1, 'history did not hand the same line over a second time');
  assert.equal(opened.length, 0);
});

test('one order number the home does not have is asked for once in twenty seconds, and the line after it rides that', async t => {
  const dir = directory(t), fake = await home(t);
  fake.data.set('/api/projects', [{ id: 'old-project', prefix: 'OLD' }]);
  const windows = [localWindow];
  const config = { privateUrl: fake.url, publicUrl: fake.url, tokenFile: path.join(dir, 'token.json'),
    kind: 'mousecrew', group: { room: 'group-dev', name: 'Home', members: [] } };
  const h = bridge(t, dir, fake, fake, { config, getWindows: () => windows,
    getStatus: () => ({ one: { state: 'idle', queueLength: 0 } }),
    timing: { poll: 60000, request: 500, delivery: 10, presence: 60000 } });
  const opened = [];
  sideFor(h, windows, opened);
  h.instance.start(); await untilLong(() => h.instance.status().connected);
  // The presence round asks for the table too, after its own roster round-trip. A line
  // that rides that read does not count as having asked for its own prefix: wait for
  // both reads to have reached the home and settled before counting ZED-001's own ask.
  await untilLong(() => fake.requests.filter(req => req.path === '/api/projects').length >= 2);
  await untilLong(() => h.instance.prefixes.read === null);
  const gets = () => fake.requests.filter(req => req.path === '/api/projects').length;
  const before = gets();
  fake.send('/api/group/events?rooms=all', event(row(1, '@潮 ghost one', { to: ['fixture-mouse'], order_id: 'ZED-001' })));
  await untilLong(() => h.sends.length === 1);
  assert.equal(gets() - before, 2, 'one ask for ZED-001, then the one read the whole queue shares');
  // A second line with the same order number right away, well inside the twenty seconds.
  fake.send('/api/group/events?rooms=all', event(row(2, '@潮 ghost two', { to: ['fixture-mouse'], order_id: 'ZED-002' })));
  await untilLong(() => h.instance.status().received === 2);
  await untilLong(() => h.instance.inbox.queued === 0);
  assert.equal(gets() - before, 2, 'the same prefix is not asked for again inside its twenty seconds');
  assert.equal(opened.length, 0);
});

test('a prefix read cut off by a dropped stream says it was voided and the line still falls to the main window once', async t => {
  const dir = directory(t), fake = await home(t);
  fake.data.set('/api/projects', [{ id: 'old-project', prefix: 'OLD' }]);
  const windows = [localWindow, orderSide()];
  const config = { privateUrl: fake.url, publicUrl: fake.url, tokenFile: path.join(dir, 'token.json'),
    kind: 'mousecrew', group: { room: 'group-dev', name: 'Home', members: [] } };
  const h = bridge(t, dir, fake, fake, { config, getWindows: () => windows,
    getStatus: () => ({ one: { state: 'idle', queueLength: 0 }, two: { state: 'idle', queueLength: 0 } }),
    timing: { poll: 60000, request: 5000, delivery: 10, presence: 60000 } });
  const opened = [];
  sideFor(h, windows, opened);
  h.instance.start(); await untilLong(() => h.instance.status().connected);
  fake.holdProjects = true;
  fake.send('/api/group/events?rooms=all', event(row(1, '@潮 held', { to: ['fixture-mouse'], order_id: 'GHOST-001' })));
  await untilLong(() => h.instance.inbox.queued === 1);
  // The stream drops while the read is still out: that aborts it, it does not time out.
  for (const clients of fake.streams.values()) for (const response of clients) response.end();
  await untilLong(() => h.logbook.query({ q: '单号前缀读取作废' }).entries.length === 1);
  assert.match(h.logbook.query({ q: '单号前缀读取作废' }).entries[0].text, /断线了/);
  await untilLong(() => h.sends.length >= 1);
  assert.deepEqual(h.sends.map(send => send.id), ['one'], 'nothing recognizes it, so it goes to the main window');
  assert.equal(opened.length, 0, 'no side is opened for a prefix nobody could read');
  assert.equal(h.instance.status().received, 1, 'the line is handed over once, not again when the stream comes back');
  assert.equal(h.instance.inbox.queued, 0, 'the queue drained rather than waiting on a read that is gone');
  assert.ok(h.instance.controller, 'the bridge is still up; only the stream was cut off');
});

test('three unread prefixes arriving at once read once and wait one timeout, then all three go to the main window', async t => {
  const dir = directory(t), fake = await home(t);
  fake.data.set('/api/projects', [{ id: 'old-project', prefix: 'OLD' }]);
  const windows = [localWindow, orderSide()];
  const config = { privateUrl: fake.url, publicUrl: fake.url, tokenFile: path.join(dir, 'token.json'),
    kind: 'mousecrew', group: { room: 'group-dev', name: 'Home', members: [] } };
  const h = bridge(t, dir, fake, fake, { config, getWindows: () => windows,
    getStatus: () => ({ one: { state: 'idle', queueLength: 0 }, two: { state: 'idle', queueLength: 0 } }),
    timing: { poll: 60000, request: 500, delivery: 10, presence: 60000 } });
  const opened = [];
  sideFor(h, windows, opened);
  h.instance.start(); await untilLong(() => h.instance.status().connected);
  const readsBefore = readCount(fake);
  fake.holdProjects = true;
  ['ONE-001', 'TWO-001', 'THR-001'].forEach((id, index) => fake.send('/api/group/events?rooms=all',
    event(row(index + 1, `@潮 ${id}`, { to: ['fixture-mouse'], order_id: id }))));
  await untilLong(() => h.instance.status().received === 3);
  // One window takes one hand-over at a time: wait for the first to reach the manager
  // before checking which window it went to.
  await untilLong(() => h.sends.length >= 1);
  assert.equal(readCount(fake) - readsBefore, 1, 'one read for all three');
  assert.equal(opened.length, 0, 'no order number in time, so all three go to the main window');
  assert.deepEqual(h.sends.map(send => send.id), ['one'], 'the one in flight goes to the main window');
  assert.equal(h.logbook.query({ q: '单号前缀读取超时' }).entries.length, 1, 'one line for the one read');
  assert.equal(h.instance.inbox.queued, 0, 'and nothing asks again for itself');
  fake.heldProjects.forEach(res => res.end());
});

test('a hand-over that fails between connections says so, keeps the queue moving, and throws nothing', async t => {
  const dir = directory(t), fake = await home(t);
  fake.data.set('/api/projects', [{ id: 'old-project', prefix: 'OLD' }]);
  const windows = [localWindow, orderSide()];
  let broken = false;
  const config = { privateUrl: fake.url, publicUrl: fake.url, tokenFile: path.join(dir, 'token.json'),
    kind: 'mousecrew', group: { room: 'group-dev', name: 'Home', members: [] } };
  const h = bridge(t, dir, fake, fake, {
    config, getWindows: () => { if (broken) throw Object.assign(new Error('gone'), { code: 'receive_failed' }); return windows; },
    getStatus: () => ({ one: { state: 'idle', queueLength: 0 }, two: { state: 'idle', queueLength: 0 } }),
    timing: { poll: 60000, request: 60000, delivery: 10, presence: 60000 } });
  const opened = [];
  sideFor(h, windows, opened);
  const presence = [];
  const realPresence = h.instance._presence.bind(h.instance);
  h.instance._presence = controller => {
    const run = realPresence(controller);
    run.settled = false;
    run.then(() => { run.settled = true; }, () => { run.settled = true; });
    presence.push(run);
    return run;
  };
  fake.holdPresence = true;
  h.instance.start(); await untilLong(() => h.instance.status().connected);
  await until(() => fake.heldPresence.length === 1);
  fake.holdProjects = true;
  fake.send('/api/group/events?rooms=all', event(row(1, '@潮 held', { to: ['fixture-mouse'], order_id: 'GHOST-001' })));
  await untilLong(() => h.instance.inbox.queued === 1);
  assert.equal(presence[0].settled, false, 'the presence report is still in flight when its connection goes');
  broken = true;
  h.instance.destroy();
  fake.heldProjects.forEach(res => { try { res.end(); } catch { /* the bridge is gone */ } });
  fake.heldPresence.forEach(res => { try { res.end('{}'); } catch { /* the bridge is gone */ } });
  assert.equal(presence.length, 1);
  assert.equal(await presence[0].then(() => 'settled', error => error.message), 'settled',
    'the report that outlived its connection stops there instead of reading the roster');
  await until(() => h.logbook.query({ q: '家桥没连着' }).entries.length === 1);
  assert.equal(h.instance.inbox.queued, 0, 'the queue drained instead of stopping');
  assert.equal(h.instance.controller, null);
});

test('a home that is not mousecrew hands an unrecognized line over before the call returns', async t => {
  const HomeInbox = require('../src/lib/HomeInbox');
  const seen = [];
  const inbox = new HomeInbox({ getWindows: () => [localWindow], observe: record => seen.push(record.message.orderRef?.id ?? null),
    baselineMessage: () => {}, orderPrefixes: ['APP'], refreshPrefixes: null });
  inbox.history([]);
  inbox.group(event(row(1, '@潮 one', { to: ['fixture-mouse'], order_id: 'ZED-101' })));
  assert.deepEqual(seen, [null], 'handed over before the call returned');
  inbox.group(event(row(2, '@潮 two', { to: ['fixture-mouse'], order_id: 'ZED-102' })));
  assert.deepEqual(seen, [null, null]);
  assert.equal(inbox.queued, 0, 'nothing is ever queued without a table to read');
});

test('three new prefixes queued behind one read are handed on in arrival order and none reads for itself', async t => {
  const HomeInbox = require('../src/lib/HomeInbox');
  const records = [];
  let reads = 0, held = null, release = () => {};
  const inbox = new HomeInbox({ getWindows: () => [localWindow], observe: record => records.push(record),
    baselineMessage: () => {}, orderPrefixes: ['APP'],
    refreshPrefixes: () => { reads += 1; if (!held) held = new Promise(resolve => { release = () => resolve(false); });
      return held; } });
  inbox.history([]);
  const line = (n, id) => event(row(n, `@潮 ${id}`, { to: ['fixture-mouse'], order_id: id }));
  inbox.group(line(1, 'ONE-001'));
  inbox.group(line(2, 'TWO-001'));
  inbox.group(line(3, 'THR-001'));
  await sleep(20);
  assert.equal(reads, 1, 'one read serves all three');
  assert.equal(inbox.queued, 3);
  assert.deepEqual(records, [], 'nothing is handed on before the read is done');
  release();
  await inbox.queue;
  assert.deepEqual(records.map(record => record.message.content), ['@潮 ONE-001', '@潮 TWO-001', '@潮 THR-001'],
    'the order they arrived in is the order they were handed on');
  assert.deepEqual(records.map(record => record.message.orderRef?.id ?? null), [null, null, null]);
  assert.equal(reads, 1, 'a read that brought nothing back is not asked again for any of them');
});

test('a line that arrives while the table is being read again is handed on after it', async t => {
  const HomeInbox = require('../src/lib/HomeInbox');
  let release;
  const records = [];
  const inbox = new HomeInbox({ getWindows: () => [localWindow], observe: record => records.push(record),
    baselineMessage: () => {}, orderPrefixes: ['APP'],
    refreshPrefixes: () => new Promise(resolve => {
      release = () => { inbox.orderPrefixes.push('NEW'); resolve(); };
    }) });
  inbox.history([]);
  const line = (n, content, extra = {}) => event(row(n, content, { to: ['fixture-mouse'], ...extra }));
  inbox.group(line(1, '@潮 unread order', { order_id: 'NEW-001' }));
  inbox.group(line(2, '@潮 plain line'));
  await sleep(30);
  assert.deepEqual(records, []);
  release();
  await inbox.queue;
  assert.deepEqual(records.map(record => record.message.content), ['@潮 unread order', '@潮 plain line']);
  assert.equal(records[0].message.orderRef.id, 'NEW-001');
});

test('a re-read prefix takes the live notice and the copy that joined the queue once', async t => {
  const HomeInbox = require('../src/lib/HomeInbox');
  let release;
  const seen = [];
  const inbox = new HomeInbox({ getWindows: () => [localWindow], observe: record => seen.push(record.message.content),
    baselineMessage: () => {}, orderPrefixes: ['APP'],
    refreshPrefixes: () => new Promise(resolve => { release = () => { inbox.orderPrefixes.push('NEW'); resolve(); }; }) });
  inbox.history([]);
  const notice = row(1, '@潮 made-a-moment-ago', { to: ['fixture-mouse'], order_id: 'NEW-001' });
  inbox.group(event(notice));
  inbox.history([notice]);
  await sleep(20);
  assert.deepEqual(seen, [], 'the read is still out, so nothing has been handed over');
  release();
  await inbox.queue;
  assert.deepEqual(seen, ['@潮 made-a-moment-ago']);
  inbox.history([notice]);
  await inbox.queue;
  assert.deepEqual(seen, ['@潮 made-a-moment-ago'], 'a later page does not take it again');
});

test('a line whose hand-over failed is taken once more from history', async t => {
  const HomeInbox = require('../src/lib/HomeInbox');
  let release, broken = true;
  const seen = [];
  const inbox = new HomeInbox({ getWindows: () => [localWindow],
    observe: record => { if (broken) throw Object.assign(new Error('write_failed'), { code: 'write_failed' });
      seen.push(record.message.content); },
    baselineMessage: () => {}, orderPrefixes: ['APP'],
    refreshPrefixes: () => new Promise(resolve => { release = () => { inbox.orderPrefixes.push('NEW'); resolve(); }; }),
    onFailure: () => {} });
  inbox.history([]);
  const notice = row(1, '@潮 unread order', { to: ['fixture-mouse'], order_id: 'NEW-001' });
  inbox.group(event(notice));
  inbox.history([notice]);
  release();
  await inbox.queue;
  assert.deepEqual(seen, []);
  broken = false;
  inbox.history([notice]);
  await inbox.queue;
  assert.deepEqual(seen, ['@潮 unread order']);
});

test('a history copy paired to an SSE line that is still queued is not handed over again on the next poll', async t => {
  const HomeInbox = require('../src/lib/HomeInbox');
  let release;
  const seen = [];
  const held = new Promise(resolve => { release = () => { inbox.orderPrefixes.push('NEW'); resolve(true); }; });
  const inbox = new HomeInbox({ getWindows: () => [localWindow],
    observe: record => seen.push(record.message.content),
    baselineMessage: () => {}, orderPrefixes: ['APP'],
    refreshPrefixes: () => held,
    onFailure: () => {} });
  inbox.history([]);
  const notice = row(41, '@潮 unread order', { to: ['fixture-mouse'], order_id: 'NEW-001' });
  // The live copy gets here first and waits on the read; history then brings the same
  // row, and the poll after that brings it once more before the hand-over has landed.
  inbox.group(event(notice));
  await until(() => typeof release === 'function');
  inbox.history([notice]);
  inbox.history([notice]);
  release();
  await inbox.queue;
  assert.deepEqual(seen, ['@潮 unread order'], 'the paired copy waits for the hand-over and is not taken again');
});

test('the same history line that arrives again while the first copy is still queued reaches the window once', async t => {
  const HomeInbox = require('../src/lib/HomeInbox');
  let release;
  const seen = [];
  const read = new Promise(resolve => {
    release = () => { inbox.orderPrefixes.push('NEW'); resolve(); };
  });
  const inbox = new HomeInbox({ getWindows: () => [localWindow],
    observe: record => seen.push(record.message.content),
    baselineMessage: () => {}, orderPrefixes: ['APP'],
    refreshPrefixes: () => read,
    onFailure: () => {} });
  inbox.history([]);
  const notice = row(41, '@潮 unread order', { to: ['fixture-mouse'], order_id: 'NEW-001' });
  inbox.history([notice]);
  await until(() => typeof release === 'function');
  // The home polls again while the first copy still waits: same row, same number.
  inbox.history([notice]);
  release();
  await inbox.queue;
  assert.deepEqual(seen, ['@潮 unread order']);
  // A copy of a line that already landed stays seen: it is not handed over again.
  inbox.history([notice]);
  await inbox.queue;
  assert.deepEqual(seen, ['@潮 unread order'], 'a line that already landed stays seen');
});

test('a duplicate held back while the first copy was queued still comes in once that hand-over failed', async t => {
  const HomeInbox = require('../src/lib/HomeInbox');
  let release, broken = true;
  const seen = [];
  const read = new Promise(resolve => {
    release = () => { inbox.orderPrefixes.push('NEW'); resolve(); };
  });
  const inbox = new HomeInbox({ getWindows: () => [localWindow],
    observe: record => { if (broken) throw Object.assign(new Error('write_failed'), { code: 'write_failed' });
      seen.push(record.message.content); },
    baselineMessage: () => {}, orderPrefixes: ['APP'],
    refreshPrefixes: () => read,
    onFailure: () => {} });
  inbox.history([]);
  const notice = row(41, '@潮 unread order', { to: ['fixture-mouse'], order_id: 'NEW-001' });
  inbox.history([notice]);
  await until(() => typeof release === 'function');
  inbox.history([notice]);
  release();
  await inbox.queue;
  assert.deepEqual(seen, [], 'the failed hand-over did not reach the window');
  broken = false;
  inbox.history([notice]);
  await inbox.queue;
  assert.deepEqual(seen, ['@潮 unread order'], 'the copy the home sends again is taken exactly once');
});

for (const mode of ['late-ascending-history', 'latest-history-window', 'same-time-history']) {
  test(`distinct same-text rows remain independent with ${mode}`, async () => {
    const HomeInbox = require('../src/lib/HomeInbox');
    const HomeObservation = require('../src/lib/home-bridge-observe');
    const normalize = require('../src/lib/normalizeHomeGroup');
    const windows = ['open', 'closed'].map(id => ({ id, workspaceIdentity: { id, name: id, aliases: [] },
      homeIdentity: { id, aliases: [] } }));
    const gate = Promise.withResolvers(), accepted = [], viewed = [];
    let refreshes = 0;
    const bridge = { config: { kind: 'mousecrew' }, rosterPush: {
      relayFor: id => id === 'open' ? { device: 'fixture-body', windowId: 'open' } : null,
      refresh: () => {
        refreshes += 1;
        return mode !== 'same-time-history' && refreshes === (mode === 'late-ascending-history' ? 1 : 2) ? gate.promise : {};
      },
    } };
    const observation = new HomeObservation({ delivery: { receive: record => {
      for (const target of record.targets) accepted.push(`${record.message.homeMessageId}:${target}`);
    } }, group: { append: message => viewed.push(message.homeMessageId) },
      manager: { get: id => windows.find(item => item.id === id), deps: { getHomeBridge: () => bridge } }, say() {} });
    const inbox = new HomeInbox({ getWindows: () => windows,
      observe: (record, acknowledge) => observation.receive(record, acknowledge), baselineMessage() {} });
    const messageRow = (id, ts) => ({ id, ts, content: '@open @closed same-content', role: 'user', room: 'group-dev',
      metadata: { type: 'message', sender: 'human', mentions: windows.map(item => ({ id: item.id, mouseTarget: true })) } });
    const control = messageRow(100, '2026-12-05T11:59:00.000Z');
    const first = messageRow(101, '2026-12-05T12:00:00.000Z');
    const second = messageRow(102, mode === 'same-time-history' ? first.ts : '2026-12-05T12:00:01.000Z');
    const live = item => ({ ...item, ...item.metadata, messageId: item.id });
    inbox.history([control]);
    assert.equal(inbox.groupSeen.has(normalize(control, 'history', []).key), true, 'known baseline checks the seen reader');
    if (mode === 'same-time-history') {
      inbox.history([first, second]);
      await inbox.queue;
      inbox.history([first, second]);
    } else {
      inbox.group(live(first));
      if (mode === 'latest-history-window') await inbox.queue;
      inbox.group(live(second));
      if (mode === 'latest-history-window') inbox.history([second]);
      gate.resolve(null);
      await inbox.queue;
      if (mode === 'latest-history-window') {
        assert.equal(inbox.groupSeen.has(normalize(second, 'history', []).key), false,
          'a held current row must not inherit completion from an earlier row outside the latest history window');
      }
      inbox.history(mode === 'late-ascending-history' ? [first, second] : [second]);
    }
    await inbox.queue;
    assert.deepEqual(accepted.slice().sort(), ['101:closed', '101:open', '102:closed', '102:open'],
      'distinct home rows reach every mixed recipient once, including retries');
    assert.deepEqual(viewed, [101, 102], 'each distinct group row is displayed once');
    assert.equal(observation.status().received, 2, 'the counter counts each distinct row once');
  });
}

test('a broken failure callback does not stop the queue', async t => {
  const HomeInbox = require('../src/lib/HomeInbox');
  const seen = [], reported = [];
  const inbox = new HomeInbox({ getWindows: () => [localWindow],
    observe: record => { if (record.message.content.includes('first')) throw new Error('signal');
      seen.push(record.message.content); },
    baselineMessage: () => {}, orderPrefixes: ['APP'], refreshPrefixes: () => Promise.resolve(),
    onFailure: () => { reported.push('receive_failed'); throw new Error('signal is not defined'); } });
  inbox.history([]);
  inbox.group(event(row(1, '@潮 first', { to: ['fixture-mouse'], order_id: 'NEW-001' })));
  inbox.group(event(row(2, '@潮 second')));
  await inbox.queue;
  assert.deepEqual(reported, ['receive_failed']);
  assert.deepEqual(seen, ['@潮 second']);
  assert.equal(inbox.queued, 0, 'the queue counter still came back down');
});

test('an outside home also reads the project list for an unread order prefix, and the notice reaches its side', async t => {
  const dir = directory(t), fake = await home(t);
  fake.data.set('/api/projects', [{ id: 'old-project', prefix: 'OLD' }]);
  fake.data.set('/api/orders/NEW-001', { id: 'NEW-001', title: 'made a moment ago', status: 'in_progress', thread: 'Topic', timeline: [] });
  const windows = [localWindow, orderSide()];
  const config = { privateUrl: fake.url, publicUrl: fake.url, tokenFile: path.join(dir, 'token.json'),
    kind: 'external', orderPrefixes: ['EXT'], group: { room: 'group-dev', name: 'Home', members: [] } };
  const h = bridge(t, dir, fake, fake, { config, getWindows: () => windows,
    getStatus: () => ({ one: { state: 'idle', queueLength: 0 }, two: { state: 'idle', queueLength: 0 } }),
    timing: { poll: 60000, request: 1000, delivery: 10, presence: 60000 } });
  const opened = [];
  sideFor(h, windows, opened);
  // Held presence: its round never reaches the table, so the only reads are the one
  // connecting makes (landed before the streams open) and the one the line asks for.
  fake.holdPresence = true;
  h.instance.start(); await untilLong(() => h.instance.status().connected);
  await untilLong(() => fake.heldPresence.length === 1);
  const readsAtConnect = readCount(fake);
  fake.data.set('/api/projects', [{ id: 'old-project', prefix: 'OLD' }, { id: 'new-project', prefix: 'NEW' }]);
  fake.send('/api/group/events?rooms=all', event(row(1, '@潮 made-a-moment-ago', { to: ['fixture-mouse'], order_id: 'NEW-001' })));
  await untilLong(() => h.sends.length === 1);
  assert.equal(h.sends[0].id, 'two', 'the notice went to the side window of the order thread, not the main window');
  assert.equal(readCount(fake), readsAtConnect + 1, 'the line asked the home for the table exactly once');
  assert.equal(opened.length, 1);
  assert.deepEqual(opened[0].orderRefs, ['NEW-001']);
  assert.deepEqual(h.instance.orderPrefixes, ['EXT', 'OLD', 'NEW'], 'the configured prefix stays beside the read ones');
  for (const res of fake.heldPresence) res.end('{}');
});

test('mousecrew project prefixes refresh on presence, survive failed reads, and feed inbox and older pages', async t => {
  const dir = directory(t), fake = await home(t);
  fake.data.set('/api/projects', [{ prefix: 'TST' }]);
  const config = { privateUrl: fake.url, publicUrl: fake.url, tokenFile: path.join(dir, 'token.json'),
    kind: 'mousecrew', group: { room: 'group-dev', name: 'Home', members: [] } };
  const h = bridge(t, dir, fake, fake, { config,
    timing: { poll: 40, presence: 30, request: 500, delivery: 10, retry: 20 } });
  h.instance.start(); await until(() => h.instance.status().connected);
  fake.send('/api/group/events?rooms=all', event(row(1, '@潮 TST-001 first', { order_id: 'TST-001' })));
  await until(() => h.instance.group.messages.length === 1);
  assert.equal(h.instance.group.messages[0].orderRef.id, 'TST-001');
  fake.data.set('/api/projects', [{ prefix: 'TST' }, { prefix: 'NEW' }]);
  await until(() => h.instance.orderPrefixes.includes('NEW'));
  fake.send('/api/group/events?rooms=all', event(row(2, '@潮 NEW-001 next', { order_id: 'NEW-001' })));
  await until(() => h.instance.group.messages.length === 2);
  assert.equal(h.instance.group.messages[1].orderRef.id, 'NEW-001');
  fake.data.delete('/api/projects');
  await until(() => h.instance.prefixes.failed);
  assert.deepEqual(h.instance.orderPrefixes, ['TST', 'NEW']);
  const normalized = h.instance.group.normalize(row(3, 'NEW-002 older', { order_id: 'NEW-002' }));
  assert.equal(normalized.orderRef.id, 'NEW-002', 'older-page normalizer sees the same refreshed prefixes');
  fake.data.set('/api/projects', [{ prefix: 'RST' }]);
  h.instance.retry();
  await until(() => h.instance.status().connected && h.instance.orderPrefixes.includes('RST'));
  assert.deepEqual(h.instance.orderPrefixes, ['RST']);
});

for (const kind of ['mousecrew', null]) {
  test(`${kind || 'external'} local roster changes push immediately only for a mousecrew home`, async t => {
    const dir = directory(t), fake = await home(t);
    fake.data.set('/api/projects', [{ prefix: 'TST' }]);
    fake.data.set('/api/agents/presence', {});
    fake.data.set('/api/group/roster', { rejected: [] });
    const workspaces = [{ id: 'ws', homeIdentity: identity }];
    const main = normalizeAgent({ ...localWindow, runner: 'exec', workDir: dir,
      exec: { command: '/usr/bin/false', args: [] } }, workspaces);
    const manager = new AgentManager([main], { dataDir: dir });
    t.after(() => manager.destroyAll());
    const config = { privateUrl: fake.url, publicUrl: fake.url, tokenFile: path.join(dir, 'token.json'),
      ...(kind ? { kind } : {}), group: { room: 'group-dev', name: 'Home', members: [] } };
    const h = bridge(t, dir, fake, fake, { config, manager,
      timing: { poll: 60000, request: 500, delivery: 60000, presence: 60000 } });
    h.instance.start();
    await until(() => h.instance.rosterPush.lastFingerprint !== null);
    const pushes = () => fake.requests.filter(req => req.path === '/api/group/roster').length;
    assert.equal(pushes(), 1);
    const initial = h.instance.rosterPush.lastFingerprint;
    const side = normalizeAgent({ ...main, id: 'two', displayName: 'Side',
      homeIdentity: { id: 'fixture-side', aliases: [] },
      side: { parent: 'one', parentThread: 'Topic', branch: 'Side', collected: false } }, workspaces);
    assert.equal(manager.add(side), true);
    if (kind) await until(() => h.instance.rosterPush.lastFingerprint !== initial);
    else await sleep(30);
    assert.equal(pushes(), kind ? 2 : 1);
    manager.emit('roster:local', { agent: 'two' });
    await sleep(30);
    assert.equal(pushes(), kind ? 2 : 1, 'the existing fingerprint still deduplicates unchanged entries');
    h.instance.destroy();
    assert.equal(manager.listenerCount('roster:local'), 0);
    assert.equal(manager.rename('two', { ...side, homeIdentity: { id: 'fixture-side', aliases: ['Renamed side'] } }), true);
    await sleep(30);
    assert.equal(pushes(), kind ? 2 : 1, 'destroy detaches the local roster listener');
  });
}

test('omitted kind reads home projects on top of the configured prefixes and keeps both through a failed read', async t => {
  const dir = directory(t), fake = await home(t);
  fake.data.set('/api/projects', [{ prefix: 'TST' }]);
  const config = { privateUrl: fake.url, publicUrl: fake.url, tokenFile: path.join(dir, 'token.json'),
    orderPrefixes: ['EXT'], group: { room: 'group-dev', name: 'Home', members: [] } };
  const h = bridge(t, dir, fake, fake, { config,
    timing: { poll: 40, presence: 20, request: 500, delivery: 10, retry: 20 } });
  h.instance.start(); await until(() => h.instance.status().connected);
  assert.deepEqual(h.instance.orderPrefixes, ['EXT', 'TST'], 'connecting already read the home projects');
  fake.send('/api/group/events?rooms=all', event(row(1, '@潮 EXT-001 configured', { order_id: 'EXT-001' })));
  fake.send('/api/group/events?rooms=all', event(row(2, '@潮 TST-001 from the home', { order_id: 'TST-001' })));
  await until(() => h.instance.group.messages.length === 2);
  assert.deepEqual(h.instance.group.messages.map(message => message.orderRef.id), ['EXT-001', 'TST-001']);
  fake.data.set('/api/projects', [{ prefix: 'TST' }, { prefix: 'NEW' }]);
  await until(() => h.instance.orderPrefixes.includes('NEW'));
  fake.data.delete('/api/projects');
  await until(() => h.instance.prefixes.failed);
  assert.deepEqual(h.instance.orderPrefixes, ['EXT', 'TST', 'NEW'], 'a failed read keeps the last table');
  fake.data.set('/api/projects', [{ prefix: 'RST' }]);
  h.instance.retry();
  await until(() => h.instance.status().connected && h.instance.orderPrefixes.includes('RST'));
  assert.deepEqual(h.instance.orderPrefixes, ['EXT', 'RST'], 'the read part is replaced whole, the configured one stays');
});

// ── 后台话：家里存的后台话由本机那扇窗收，⛔ 当私聊 ────────────────────────

const BG_TEXT = '【待拍板 #7 有回复了】proj · 线甲\n问题（潮）：要不要开？\n她的回复：开';

test('a pulled background line goes to its own handler and is receipted; a dm still goes to the inbox', async t => {
  const dir = directory(t), fake = await home(t);
  const delivered = [];
  const h = bridge(t, dir, fake, fake, { getWindows: () => [{ ...window, transport: 'local' }] });
  h.instance.setBackgroundDeliver((id, text, options) => {
    delivered.push({ id, text, options });
    return Promise.resolve();
  });
  const inboxDms = [];
  h.instance.inbox.dm = event => { inboxDms.push(event); };
  h.instance.start();
  await until(() => h.instance.status().connected);
  const at = '2026-11-12T02:00:00.000Z';
  fake.pending.push({ type: 'dm', target: 'fixture-mouse', dmId: 'dm-one', sender: 'fixture-owner',
    content: privateText, ts: at });
  fake.pending.push({ type: 'background', target: 'fixture-mouse', dmId: 'bg-one', content: BG_TEXT, ts: at,
    ask: { id: 7, thread: '线甲' } });
  await until(() => delivered.length === 1, 'background handed over');
  assert.deepEqual(delivered, [{ id: 'one', text: BG_TEXT,
    options: { showReply: false, caller: 'home-background' } }], '字一字不差、不显示回话');
  assert.deepEqual([...new Set(inboxDms.map(event => event.dmId))], ['dm-one'], '私聊那条照旧进 inbox，后台话不进去');
  await until(() => fake.acks.some(ack => ack.body?.dmId === 'bg-one'), 'receipt posted home');
  const receipt = fake.acks.find(ack => ack.body?.dmId === 'bg-one');
  assert.deepEqual([receipt.path, receipt.body.status], ['/api/dm/fixture-mouse/ack', 'delivered']);
  assert.ok(!fake.acks.some(ack => ack.body?.dmId === 'dm-one'), '私聊不从这里回执');

  // 本机找不到这扇窗（家里地址对不上）⇒ 只回执 expired，一个字不递
  fake.pending.length = 0;
  fake.pending.push({ type: 'background', target: 'nobody-here', dmId: 'bg-two', content: BG_TEXT, ts: at });
  await until(() => fake.acks.some(ack => ack.body?.dmId === 'bg-two'), 'expiry posted home');
  assert.equal(fake.acks.find(ack => ack.body?.dmId === 'bg-two').body.status, 'expired');
  assert.equal(delivered.length, 1);
  h.instance.destroy();
});
