'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const { spawn: realSpawn } = require('node:child_process');
const express = require('express');
const { EventEmitter } = require('node:events');
const { createFakeProcess } = require('./fixtures/pi-fixture');
const { createAgentsRouter } = require('./routes-helpers.cjs');
const { AgentRuntime } = require('../src/lib/agent-runtime');
const { AgentManager } = require('../src/lib/agent-manager');
const { createSideRotateGreeting } = require('../src/lib/side-rotate-greeting');
const { LogBook } = require('../src/lib/logbook');
const { ScopedTokenRegistry, createRequireToken } = require('../src/lib/require-token');
const { buildIdentity } = require('../src/lib/identity');
const { WorkspaceRules } = require('../src/lib/workspace');
const { load, normalizeAgent, validateAgents } = require('../src/config');
const { open } = require('../src/db');
const { build } = require('../src/server');
const assertPrivateFile = require('./assert-private-file');
const { mergeWindowEnvironment, windowEnvironmentValue } = require('../src/lib/window-env');

for (const platform of ['win32', 'darwin']) {
  test(`window environment merging follows ${platform} name casing and layer order`, () => {
    const descriptor = Object.getOwnPropertyDescriptor(process, 'platform');
    const base = Object.freeze({ Path: 'host', Keep: 'base', ProgramFiles: 'programs' });
    const user = Object.freeze({ PATH: 'workspace', KEEP: 'workspace' });
    const connection = Object.freeze({ path: 'connection' });
    try {
      Object.defineProperty(process, 'platform', { value: platform });
      assert.deepEqual(mergeWindowEnvironment(base, undefined, undefined), base);
      assert.deepEqual(mergeWindowEnvironment(base, user, connection), platform === 'win32'
        ? { path: 'connection', KEEP: 'workspace', ProgramFiles: 'programs' }
        : { Path: 'host', Keep: 'base', ProgramFiles: 'programs', PATH: 'workspace', KEEP: 'workspace', path: 'connection' });
      assert.deepEqual(mergeWindowEnvironment({ Path: 'first', PATH: 'second' }), platform === 'win32'
        ? { PATH: 'second' } : { Path: 'first', PATH: 'second' });
      assert.deepEqual(mergeWindowEnvironment({}, {}, { PATH: '' }), { PATH: '' });
      assert.equal(windowEnvironmentValue(base, 'PATH'), platform === 'win32' ? 'host' : undefined);
      assert.equal(windowEnvironmentValue({ PATH: '' }, 'PATH'), '');
      assert.equal(windowEnvironmentValue({}, 'PATH'), undefined);
      assert.deepEqual(base, { Path: 'host', Keep: 'base', ProgramFiles: 'programs' });
    } finally {
      Object.defineProperty(process, 'platform', descriptor);
    }
  });
}

const DESKTOP_TOKEN = 'desktop-token';
const PHONE_TOKEN = 'phone-token';
const SECRET = 'window-env-secret-7731';

function fakeProcess({ asyncKill = false, manualKill = false } = {}) {
  return createFakeProcess({ onKill(proc) {
    if (proc.exitCode !== null) return;
    proc.killRequested = true;
    if (!manualKill) proc.closeNow(143, null, asyncKill ? process.nextTick : undefined);
  } });
}

async function tick() {
  await new Promise(resolve => setImmediate(resolve));
}

async function readyClaude(runtime, proc, sessionId = 'window-env-session') {
  const before = proc.written.length;
  const initial = runtime.currentJob ? null : runtime.send('initial turn', { source: 'dm' });
  if (initial) await tick();
  proc.say({ type: 'system', subtype: 'init', session_id: sessionId });
  if (initial) {
    proc.say({ type: 'assistant', message: { content: [{ type: 'text', text: 'ready' }] } });
    finishClaude(proc, 'ready', sessionId);
    await initial;
    proc.written.splice(before);
  }
}

function finishClaude(proc, text = 'done', sessionId = 'window-env-session') {
  proc.say({ type: 'result', result: text, session_id: sessionId });
}

function readyPi(proc, sessionId = 'window-env-pi-session') {
  proc.say({
    type: 'response', command: 'get_state', success: true,
    data: { sessionId, isStreaming: false },
  });
}

function finishPi(proc) {
  proc.say({ type: 'agent_settled' });
}

function closeFake(proc) {
  proc.exitCode = 143;
  proc.emit('close', 143, null);
}

class FakeManager extends EventEmitter {
  constructor(configs, queued = {}, dataDir) {
    super();
    this.deps = { dataDir };
    this.instances = new Map();
    this.configs = new Map(configs.map(cfg => [cfg.id, cfg]));
    this.queued = queued;
    this.updates = [];
  }

  get(id) { return this.configs.get(id) || null; }
  list() { return [...this.configs.values()]; }
  status() {
    return Object.fromEntries(this.list().map(cfg => [cfg.id, {
      id: cfg.id, state: 'stopped', queueLength: 0, displayName: cfg.displayName,
    }]));
  }
  setCompanionActive() {}
  setHandoffThreadRows() {}
  setCompactThreadsProvider() {}
  setBrainSwitch() {}
  updateConfig(id, cfg, restart) {
    if (!this.configs.has(id)) return false;
    this.configs.set(id, cfg);
    this.updates.push({ id, cfg, restart });
    return { queued: this.queued[id] === true };
  }
  prepareReplace(id) { return this.configs.has(id); }
  replace(id, cfg) { if (!this.configs.has(id)) return false; this.configs.set(id, cfg); return true; }
  prepareRemove() { return { ok: false, code: 'agent_busy' }; }
  remove() { return false; }
  rename() { return false; }
  add() { return false; }
  runtime() { return null; }
  retryHandoffPrewrite() { return false; }
  sendBackgroundMessage() { return Promise.resolve({ text: '' }); }
}

async function request(base, method, route, body, token = DESKTOP_TOKEN) {
  const response = await fetch(base + route, {
    method,
    headers: {
      ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await response.text();
  let json = null;
  try { json = JSON.parse(text); } catch {}
  return { response, text, json };
}

async function routeRig(t, {
  realManager = false, managerDeps = {}, workspaceEnv = null,
  mainOverrides = {}, asyncKill = false, manualKill = false,
} = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mousecrew-window-env-'));
  const workDir = path.join(root, 'work');
  fs.mkdirSync(workDir);
  const workspaces = [{ id: 'ws', displayName: 'Workspace', workDir,
    ...(workspaceEnv ? { env: workspaceEnv } : {}) }];
  const roster = [
    { id: 'main', displayName: 'Main', workspace: 'ws', transport: 'local', runner: 'claude',
      ...mainOverrides },
    {
      id: 'side', displayName: 'Side', workspace: 'ws', transport: 'local', runner: 'pi',
      side: { parent: 'main', branch: 'env', parentThread: 'Window env' },
      pi: { provider: 'provider-a', model: 'model-a', extensions: [], args: [] },
    },
    { id: 'loose', displayName: 'Loose', transport: 'remote' },
  ];
  const configs = roster.map(agent => normalizeAgent(agent, workspaces));
  const logs = [];
  const logbook = new LogBook(path.join(root, 'logbook'));
  const appendLog = logbook.append.bind(logbook);
  logbook.append = (entry, options) => {
    const recorded = appendLog(entry, options);
    logs.push(recorded);
    return recorded;
  };
  const spawns = [];
  const spawn = (command, args, options) => {
    const proc = fakeProcess({ asyncKill, manualKill });
    if (Array.isArray(args) && args.includes('auth') && args.includes('check')) {
      process.nextTick(() => {
        proc.say({ status: 'ready', provider: 'provider-a', authType: 'api_key' });
        proc.emit('close', 0, null);
      });
      return proc;
    }
    spawns.push({ command, args, options, proc });
    return proc;
  };
  const manager = realManager
    ? new AgentManager(configs, {
      dataDir: root, logbook, spawn, shellSpawn: realSpawn, startFailureLimit: 3,
      ...managerDeps,
    })
    : new FakeManager(configs, { side: true }, root);
  const identity = buildIdentity(configs, () => workspaces);
  const workspace = new WorkspaceRules(configs, () => workspaces);
  const agentsFile = path.join(root, 'agents.json');
  fs.writeFileSync(agentsFile, `${JSON.stringify({ workspaces, agents: roster }, null, 2)}\n`, { mode: 0o644 });
  const dbPath = path.join(root, 'test.db');
  const store = open(dbPath);
  const scopedTokens = new ScopedTokenRegistry();
  const processToken = scopedTokens.create('main');
  scopedTokens.activate(processToken);
  const phoneKeys = {
    authenticate(token) { return token === PHONE_TOKEN ? { id: 'phone', name: 'Phone' } : null; },
    trackConnection() {},
  };
  const gate = createRequireToken({ loadToken: () => DESKTOP_TOKEN, scopedTokens, phoneKeys, logbook });
  const requireToken = (req, res, next) => gate(req, res, req.path) && next();
  const telegram = new EventEmitter();
  Object.assign(telegram, {
    available: false, status: () => ({}), connect: async () => ({}), disconnect: () => ({}),
    send: async () => {}, setOrderRouter() {},
  });
  const config = {
    workspaces, dbPath, tokenFile: path.join(root, 'auth.json'),
    claudeAccountsDir: path.join(root, 'claude-accounts'),
  };
  const router = createAgentsRouter({
    manager, identity, workspace, store, requireToken, config, roster, agentsFile,
    meetings: { removeMemberFromAll() {} }, telegram, phonePush: null, lifetick: null,
    serverStartedAt: new Date().toISOString(), conversationArchive: { record() {} },
    pi: null, homeBridge: null, logbook,
    mainAgent: { resolve: () => ({ workspace: 'ws' }), read: () => ({}), write: () => ({ ok: true }) },
    projects: null, login: null, dispatcher: null,
  });
  const app = express();
  app.use(require('../src/lib/api-v1').createApiV1());
  app.use(express.json());
  app.use(router);
  const server = http.createServer(app);
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => {
    server.closeAllConnections?.();
    server.close(resolve);
  }));
  t.after(async () => {
    if (realManager) await manager.destroyAll();
    else manager.emit('manager:destroy');
    store.close();
    logbook.close();
    fs.rmSync(root, { recursive: true, force: true });
  });
  return {
    root, workspaces, roster, manager, agentsFile, processToken, logbook, logs, spawns,
    base: `http://127.0.0.1:${server.address().port}`,
  };
}

async function agentStatus(rig, id) {
  const result = await request(rig.base, 'GET', `/api/agents/${encodeURIComponent(id)}/status`);
  assert.equal(result.response.status, 200);
  return result.json;
}

function advanceScheduledRestart(t, status) {
  assert.ok(status.process.nextRestartAt);
  t.mock.timers.tick(Date.parse(status.process.nextRestartAt) - Date.now());
}

async function readSseUntil(reader, marker) {
  let text = '';
  const deadline = Date.now() + 3_000;
  while (!text.includes(marker) && Date.now() < deadline) {
    const chunk = await Promise.race([
      reader.read(),
      new Promise(resolve => setTimeout(() => resolve(null), 3_000)),
    ]);
    if (!chunk || chunk.done) break;
    text += Buffer.from(chunk.value).toString();
  }
  return text;
}

async function assertNoConfigChange(rig, id, expectedState) {
  const before = await agentStatus(rig, id);
  assert.equal(before.state, expectedState);
  const spawnCount = rig.spawns.length;
  const same = await request(rig.base, 'PUT', `/api/agents/${id}/env`, {
    env: { MATRIX_VALUE: 'same' },
  });
  assert.equal(same.response.status, 200);
  assert.deepEqual(same.json.restart, []);
  const rejected = await request(rig.base, 'PUT', `/api/agents/${id}/env`, {
    env: { BAD_VALUE: null },
  });
  assert.equal(rejected.response.status, 400);
  assert.equal(rig.spawns.length, spawnCount);
  assert.equal((await agentStatus(rig, id)).state, expectedState);
  assert.deepEqual((await request(rig.base, 'GET', `/api/agents/${id}/env`)).json.env, {
    MATRIX_VALUE: 'same',
  });
}

async function collectRunningSide(rig, sessionId) {
  const runtime = rig.manager.runtime('side');
  runtime.start();
  const proc = rig.spawns.at(-1).proc;
  readyPi(proc, sessionId);
  await tick();
  assert.equal((await agentStatus(rig, 'side')).state, 'idle');
  const sendBackgroundMessage = rig.manager.sendBackgroundMessage.bind(rig.manager);
  rig.manager.sendBackgroundMessage = async () => { throw new Error('fixture delivery failed'); };
  try {
    const collected = await request(rig.base, 'POST', '/api/side-windows/side/collect');
    assert.equal(collected.response.status, 200);
  } finally {
    rig.manager.sendBackgroundMessage = sendBackgroundMessage;
  }
  assert.equal((await request(rig.base, 'GET', '/api/side-windows?ids=side')).json.sides[0].side.collected, true);
  assert.equal((await agentStatus(rig, 'side')).state, 'stopped');
}

function wireSideGreeting(rig, threads) {
  createSideRotateGreeting({
    manager: rig.manager,
    workspaces: rig.workspaces,
    threads: threads || {
      getThread: async name => ({ name, status: 'building', goal: 'goal' }),
      threadOrders: async () => [],
    },
  });
}

test('the desktop route stores one workspace map, restarts every window, and keeps values private', async t => {
  const rig = await routeRig(t, { realManager: true });
  rig.manager.updates = [];
  const updateConfig = rig.manager.updateConfig.bind(rig.manager);
  rig.manager.updateConfig = (id, cfg, restart) => {
    const result = updateConfig(id, cfg, restart);
    rig.manager.updates.push({ id, cfg, restart });
    return id === 'side' ? { ...result, queued: true } : result;
  };
  for (const [method, token] of [
    ['GET', null], ['PUT', null], ['GET', PHONE_TOKEN], ['PUT', PHONE_TOKEN],
    ['GET', rig.processToken], ['PUT', rig.processToken],
  ]) {
    const body = method === 'PUT' ? { env: { PRIVATE_VALUE: SECRET } } : undefined;
    const result = await request(rig.base, method, '/api/agents/main/env', body, token);
    assert.equal(result.response.status, token === null ? 401 : 403);
    assert.equal(result.text.includes(SECRET), false);
  }

  const initial = await request(rig.base, 'GET', '/api/agents/main/env');
  assert.equal(initial.response.status, 200);
  assert.deepEqual(initial.json.env, {});
  assert.deepEqual(initial.json.rules, {
    namePattern: '^[A-Z_][A-Z0-9_]*$', nameMaxLength: 64, valueMaxLength: 4096,
    maxEntries: 50, reservedPrefixes: ['MOUSECREW_'],
    reservedNames: ['PI_MCP_CONFIG_MODE', 'PI_CODING_AGENT_DIR', 'ELECTRON_RUN_AS_NODE', 'CLAUDE_CONFIG_DIR', 'HOME'],
  });

  const streamController = new AbortController();
  const stream = await fetch(`${rig.base}/api/agents/events`, {
    headers: { Authorization: `Bearer ${DESKTOP_TOKEN}` }, signal: streamController.signal,
  });
  const reader = stream.body.getReader();
  const firstEvent = await reader.read();
  assert.match(Buffer.from(firstEvent.value).toString(), /"type":"hello"/);
  const nextEvent = reader.read().then(value => value, () => null);

  const saved = await request(rig.base, 'PUT', '/api/agents/main/env', {
    env: { PRIVATE_VALUE: SECRET, PATH: '/workspace/bin' },
  });
  assert.equal(saved.response.status, 200);
  assert.deepEqual(saved.json, {
    env: { PRIVATE_VALUE: SECRET, PATH: '/workspace/bin' },
    restart: [{ id: 'main', queued: false }, { id: 'side', queued: true }],
  });
  assert.deepEqual(rig.manager.updates.map(({ id, restart }) => ({ id, restart })), [
    { id: 'main', restart: true }, { id: 'side', restart: true },
  ]);
  const disk = JSON.parse(fs.readFileSync(rig.agentsFile, 'utf8'));
  assert.deepEqual(disk.workspaces[0].env, { PRIVATE_VALUE: SECRET, PATH: '/workspace/bin' });
  assertPrivateFile(rig.agentsFile, () => assert.equal(fs.statSync(rig.agentsFile).mode & 0o777, 0o600));
  assert.equal((await request(rig.base, 'GET', '/api/agents/side/env')).json.env.PRIVATE_VALUE, SECRET);

  for (const route of ['/api/agents/status', '/api/agents/main/seat', '/api/roster', '/api/workspaces']) {
    const result = await request(rig.base, 'GET', route);
    assert.equal(result.response.status, 200, route);
    assert.equal(result.text.includes(SECRET), false, route);
  }
  const phoneWorkspaces = await request(rig.base, 'GET', '/api/v1/workspaces', undefined, PHONE_TOKEN);
  assert.equal(phoneWorkspaces.response.status, 200);
  assert.equal(phoneWorkspaces.text.includes(SECRET), false);
  assert.equal(JSON.stringify(rig.logs).includes(SECRET), false);
  const pushed = await Promise.race([
    nextEvent,
    new Promise(resolve => setTimeout(() => resolve(null), 200)),
  ]);
  if (pushed?.value) assert.equal(Buffer.from(pushed.value).toString().includes(SECRET), false);
  streamController.abort();

  const updates = rig.manager.updates.length;
  const same = await request(rig.base, 'PUT', '/api/agents/main/env', {
    env: { PATH: '/workspace/bin', PRIVATE_VALUE: SECRET },
  });
  assert.deepEqual(same.json.restart, []);
  assert.equal(rig.manager.updates.length, updates);

  const replaced = await request(rig.base, 'PUT', '/api/agents/main/mouse', { runner: 'claude' });
  assert.equal(replaced.response.status, 200);
  assert.equal((await request(rig.base, 'GET', '/api/agents/main/env')).json.env.PRIVATE_VALUE, SECRET);
  assert.equal(JSON.parse(fs.readFileSync(rig.agentsFile, 'utf8')).workspaces[0].env.PRIVATE_VALUE, SECRET);

  const cleared = await request(rig.base, 'PUT', '/api/agents/main/env', { env: {} });
  assert.equal(cleared.response.status, 200);
  assert.equal(Object.hasOwn(JSON.parse(fs.readFileSync(rig.agentsFile, 'utf8')).workspaces[0], 'env'), false);
});

test('the route rejects invalid maps without echoing values or changing the workspace', async t => {
  const rig = await routeRig(t);
  const fifty = Object.fromEntries(Array.from({ length: 50 }, (_, index) => [`KEY_${index}`, `value-${index}`]));
  assert.equal((await request(rig.base, 'PUT', '/api/agents/main/env', { env: fifty })).response.status, 200);
  assert.equal((await request(rig.base, 'PUT', '/api/agents/main/env', {
    env: { MAX_VALUE: 'x'.repeat(4096) },
  })).response.status, 200);
  assert.equal((await request(rig.base, 'PUT', '/api/agents/main/env', {
    env: { KEPT_VALUE: 'kept' },
  })).response.status, 200);
  const updates = rig.manager.updates.length;
  const cases = [
    [{ BAD: 'not-used', EXTRA: 'field' }, '完整'],
    [{ env: { '1ABC': 'name-secret-1' } }, '1ABC'],
    [{ env: { 'ab-c': 'name-secret-2' } }, 'ab-c'],
    [{ env: { 'A B': 'name-secret-3' } }, 'A B'],
    [{ env: { ["A".repeat(65)]: 'name-secret-4' } }, '最长 64'],
    [{ env: { MOUSECREW_TOKEN: 'reserved-secret-1' } }, 'MOUSECREW_TOKEN'],
    [{ env: { MOUSECREW_X: 'reserved-secret-2' } }, 'MOUSECREW_X'],
    [{ env: { CLAUDE_CONFIG_DIR: 'reserved-secret-3' } }, 'Claude 配置目录'],
    [{ env: { HOME: 'reserved-secret-4' } }, 'HOME'],
    [{ env: { PI_CODING_AGENT_DIR: 'reserved-secret-5' } }, 'PI_CODING_AGENT_DIR'],
    [{ env: { PI_MCP_CONFIG_MODE: 'reserved-secret-6' } }, 'PI_MCP_CONFIG_MODE'],
    [{ env: { ELECTRON_RUN_AS_NODE: 'reserved-secret-7' } }, 'ELECTRON_RUN_AS_NODE'],
    [{ env: { BAD_TYPE: { secret: 'typed-secret' } } }, '必须是字符串'],
    [{ env: { NULL_VALUE: 'null-secret\0tail' } }, '空字符'],
    [{ env: { TOO_LONG: `long-secret-${'x'.repeat(4096)}` } }, '最长 4096'],
    [{ env: Object.fromEntries(Array.from({ length: 51 }, (_, index) => [`KEY_${index}`, `count-secret-${index}`])) }, '最多 50'],
  ];
  for (const [body, message] of cases) {
    const values = JSON.stringify(body);
    const result = await request(rig.base, 'PUT', '/api/agents/main/env', body);
    assert.equal(result.response.status, 400);
    assert.match(result.json.error, new RegExp(message));
    for (const secret of values.match(/[a-z]+-secret[^"}]*/g) || []) {
      assert.equal(result.text.includes(secret), false, secret);
    }
  }
  assert.equal(rig.manager.updates.length, updates);
  assert.deepEqual(JSON.parse(fs.readFileSync(rig.agentsFile, 'utf8')).workspaces[0].env, {
    KEPT_VALUE: 'kept',
  });
  assert.deepEqual((await request(rig.base, 'GET', '/api/agents/main/env')).json.env, {
    KEPT_VALUE: 'kept',
  });

  const missing = await request(rig.base, 'GET', '/api/agents/missing/env');
  assert.equal(missing.response.status, 404);
  assert.equal(missing.json.error, '没有这个窗口。');
  const loose = await request(rig.base, 'GET', '/api/agents/loose/env');
  assert.equal(loose.response.status, 400);
  assert.equal(loose.json.error, '这个窗口不属于工作区，环境变量挂在工作区上');
});

test('startup validation and normalization use the same workspace rules', () => {
  const workspaces = [{
    id: 'ws', displayName: 'Workspace', workDir: '/tmp/workspace',
    env: { CLAUDE_CONFIG_DIR: '/not-allowed' },
  }];
  const roster = [{ id: 'one', displayName: 'One', workspace: 'ws', transport: 'local', runner: 'claude' }];
  const invalid = validateAgents(roster, workspaces);
  assert.match(invalid.errors.join('\n'), /CLAUDE_CONFIG_DIR/);
  workspaces[0].env = { NULL_VALUE: 'startup-secret\0tail' };
  const nullValue = validateAgents(roster, workspaces);
  assert.match(nullValue.errors.join('\n'), /空字符/);
  assert.equal(nullValue.errors.join('\n').includes('startup-secret'), false);
  workspaces[0].env = { WORKSPACE_ENV: 'kept' };
  assert.deepEqual(validateAgents(roster, workspaces).errors, []);
  assert.deepEqual(normalizeAgent(roster[0], workspaces).env, { WORKSPACE_ENV: 'kept' });
});

test('the real manager keeps workspace values through side starts, mouse replacement, and reload', async t => {
  const rig = await routeRig(t, { realManager: true });
  const saved = await request(rig.base, 'PUT', '/api/agents/main/env', {
    env: { SHARED_WORKSPACE_VALUE: SECRET },
  });
  assert.equal(saved.response.status, 200);
  assert.deepEqual(saved.json.restart, [
    { id: 'main', queued: false }, { id: 'side', queued: false },
  ]);
  const mainBeforeStart = await agentStatus(rig, 'main');
  const sideBeforeStart = await agentStatus(rig, 'side');
  assert.equal(mainBeforeStart.processAlive, false);
  assert.equal(sideBeforeStart.processAlive, false);
  assert.match(mainBeforeStart.state, /^(unspawned|stopped)$/);
  assert.match(sideBeforeStart.state, /^(unspawned|stopped)$/);

  rig.manager.runtime('side').start();
  assert.equal(rig.spawns.length, 1);
  assert.equal(rig.spawns[0].options.env.SHARED_WORKSPACE_VALUE, SECRET);
  assert.equal(JSON.stringify(rig.spawns[0].args).includes(SECRET), false);

  const replaced = await request(rig.base, 'PUT', '/api/agents/main/mouse', { runner: 'claude' });
  assert.equal(replaced.response.status, 200);
  rig.manager.runtime('main').start();
  assert.equal(rig.spawns.length, 2);
  assert.equal(rig.spawns[1].options.env.SHARED_WORKSPACE_VALUE, SECRET);

  const reloaded = load({ agentsFile: rig.agentsFile, root: rig.root });
  assert.equal(reloaded.agents.find(agent => agent.id === 'main').env.SHARED_WORKSPACE_VALUE, SECRET);
  const reloadSpawns = [];
  const reloadedManager = new AgentManager(reloaded.agents, {
    dataDir: path.join(rig.root, 'reloaded'),
    scopedTokens: new ScopedTokenRegistry(),
    spawn: (command, args, options) => {
      const proc = fakeProcess();
      reloadSpawns.push({ command, args, options, proc });
      return proc;
    },
  });
  t.after(() => reloadedManager.destroyAll());
  reloadedManager.runtime('main').start();
  assert.equal(reloadSpawns[0].options.env.SHARED_WORKSPACE_VALUE, SECRET);
});

test('the public env route drives the real runtime lifecycle matrix', async t => {
  await t.test('idle process restarts immediately with the new value', async st => {
    const rig = await routeRig(st, { realManager: true });
    const runtime = rig.manager.runtime('main');
    runtime.start();
    await readyClaude(runtime, rig.spawns[0].proc, 'idle-session');
    await tick();
    assert.equal((await agentStatus(rig, 'main')).state, 'idle');

    const saved = await request(rig.base, 'PUT', '/api/agents/main/env', { env: { MATRIX_VALUE: 'idle' } });
    assert.deepEqual(saved.json.restart.find(item => item.id === 'main'), { id: 'main', queued: false });
    assert.equal(rig.spawns.length, 2);
    assert.equal(rig.spawns[1].options.env.MATRIX_VALUE, 'idle');
    await readyClaude(runtime, rig.spawns[1].proc, 'idle-session');
    await tick();
    assert.equal((await agentStatus(rig, 'main')).state, 'idle');
  });

  await t.test('busy consecutive puts queue one restart and the last value wins', async st => {
    const rig = await routeRig(st, { realManager: true });
    const runtime = rig.manager.runtime('main');
    const work = runtime.send('current turn', { source: 'dm' });
    await tick();
    await readyClaude(runtime, rig.spawns[0].proc, 'busy-session');
    await tick();
    assert.equal((await agentStatus(rig, 'main')).state, 'busy');

    const first = await request(rig.base, 'PUT', '/api/agents/main/env', { env: { MATRIX_VALUE: 'first' } });
    const second = await request(rig.base, 'PUT', '/api/agents/main/env', { env: { MATRIX_VALUE: 'last' } });
    assert.equal(first.json.restart.find(item => item.id === 'main').queued, true);
    assert.equal(second.json.restart.find(item => item.id === 'main').queued, true);
    assert.equal(rig.spawns.length, 1);

    finishClaude(rig.spawns[0].proc, 'done', 'busy-session');
    await work;
    await tick();
    assert.equal(rig.spawns.length, 2);
    assert.equal(rig.spawns[1].options.env.MATRIX_VALUE, 'last');
  });

  await t.test('a starting process queues consecutive puts and restarts once with the last value', async st => {
    const rig = await routeRig(st, { realManager: true });
    const runtime = rig.manager.runtime('side');
    runtime.start();
    await tick();
    assert.equal((await agentStatus(rig, 'side')).state, 'starting');

    const first = await request(rig.base, 'PUT', '/api/agents/main/env', { env: { MATRIX_VALUE: 'first' } });
    const second = await request(rig.base, 'PUT', '/api/agents/main/env', { env: { MATRIX_VALUE: 'starting-last' } });
    assert.equal(first.json.restart.find(item => item.id === 'side').queued, true);
    assert.equal(second.json.restart.find(item => item.id === 'side').queued, true);
    assert.equal(rig.spawns.length, 1);
    const collect = await request(rig.base, 'POST', '/api/side-windows/side/collect');
    assert.equal(collect.response.status, 409, 'a starting side is not idle: this collect is deferred, and says so');
    assert.equal(collect.json.code, 'collect_deferred');
    assert.notEqual((await request(rig.base, 'GET', '/api/side-windows?ids=side')).json.sides[0].side.collected, true);
    const archive = await request(rig.base, 'POST', '/api/agents/side/archive');
    assert.equal(archive.response.status, 409);
    assert.equal(archive.json.code, 'agent_busy');
    assert.equal((await agentStatus(rig, 'side')).state, 'starting');
    readyPi(rig.spawns[0].proc, 'starting-session');
    await tick();
    assert.equal(rig.spawns.length, 2);
    assert.equal(rig.spawns[1].options.env.MATRIX_VALUE, 'starting-last');
  });

  await t.test('a failed session change releases one queued config restart', async st => {
    const rig = await routeRig(st, { realManager: true });
    const runtime = rig.manager.runtime('main');
    runtime.start();
    await readyClaude(runtime, rig.spawns[0].proc, 'wash-failed-session');
    await tick();
    const token = runtime.beginSessionChange();
    assert.ok(token);

    const saved = await request(rig.base, 'PUT', '/api/agents/main/env', { env: { MATRIX_VALUE: 'wash-failed' } });
    assert.equal(saved.json.restart.find(item => item.id === 'main').queued, true);
    assert.equal(rig.spawns.length, 1);
    assert.equal(runtime.endSessionChange(token), true);
    await tick();
    assert.equal(rig.spawns.length, 2);
    assert.equal(rig.spawns[1].options.env.MATRIX_VALUE, 'wash-failed');
  });

  await t.test('a successful session change uses the last queued config without another restart', async st => {
    const rig = await routeRig(st, { realManager: true, asyncKill: true });
    const runtime = rig.manager.runtime('main');
    runtime.start();
    await readyClaude(runtime, rig.spawns[0].proc, 'wash-old-session');
    await tick();
    const token = runtime.beginSessionChange();
    assert.ok(token);

    const first = await request(rig.base, 'PUT', '/api/agents/main/env', { env: { MATRIX_VALUE: 'wash-first' } });
    const second = await request(rig.base, 'PUT', '/api/agents/main/env', { env: { MATRIX_VALUE: 'wash-last' } });
    assert.equal(first.json.restart.find(item => item.id === 'main').queued, true);
    assert.equal(second.json.restart.find(item => item.id === 'main').queued, true);
    runtime.newSession(token);
    assert.equal(rig.spawns.length, 1);
    assert.equal(runtime.endSessionChange(token), true);
    await tick();
    assert.equal(rig.spawns.length, 2);
    assert.equal(rig.spawns[1].options.env.MATRIX_VALUE, 'wash-last');
    await readyClaude(runtime, rig.spawns[1].proc, 'wash-new-session');
    await tick();
    assert.equal(rig.spawns.length, 2, JSON.stringify(rig.spawns.map(({ command, options }) => ({
      command, value: options.env.MATRIX_VALUE,
    }))));
    assert.equal((await agentStatus(rig, 'main')).state, 'idle');
  });

  await t.test('a side replacement that starts after the put consumes the queued config once', async st => {
    const rig = await routeRig(st, { realManager: true, manualKill: true });
    const runtime = rig.manager.runtime('side');
    wireSideGreeting(rig);
    runtime.start();
    readyPi(rig.spawns[0].proc, 'side-before-put');
    await tick();

    assert.deepEqual(runtime.rotate({ force: true }), { queued: false, rotating: true });
    assert.equal(rig.spawns[0].proc.killRequested, true);
    const saved = await request(rig.base, 'PUT', '/api/agents/main/env', {
      env: { MATRIX_VALUE: 'replacement-current' },
    });
    assert.equal(saved.json.restart.find(item => item.id === 'side').queued, true);
    assert.equal(rig.spawns.length, 1);

    closeFake(rig.spawns[0].proc);
    await tick();
    assert.equal(rig.spawns.length, 2);
    assert.equal(rig.spawns[1].options.env.MATRIX_VALUE, 'replacement-current');
    readyPi(rig.spawns[1].proc, 'side-after-put');
    const hasPrompt = () => rig.spawns[1].proc.written.some(line => {
      try { return JSON.parse(line).type === 'prompt'; } catch { return false; }
    });
    for (let attempt = 0; attempt < 20 && !hasPrompt(); attempt += 1) await tick();
    assert.equal(hasPrompt(), true);
    finishPi(rig.spawns[1].proc);
    await tick();
    await tick();
    assert.equal(runtime.sessionChangeActive, false);
    assert.equal(rig.spawns.length, 2);
    assert.equal((await agentStatus(rig, 'side')).state, 'idle');
  });

  await t.test('a put after the side replacement starts remains queued until its handshake', async st => {
    const rig = await routeRig(st, { realManager: true, manualKill: true });
    const runtime = rig.manager.runtime('side');
    let resolveThreadRead;
    const threadRead = new Promise(resolve => { resolveThreadRead = resolve; });
    wireSideGreeting(rig, {
      getThread: async () => threadRead,
      threadOrders: async () => [],
    });
    runtime.start();
    readyPi(rig.spawns[0].proc, 'side-old-config');
    await tick();

    assert.deepEqual(runtime.rotate({ force: true }), { queued: false, rotating: true });
    closeFake(rig.spawns[0].proc);
    await tick();
    assert.equal(rig.spawns.length, 2);
    assert.equal(rig.spawns[1].options.env.MATRIX_VALUE, undefined);
    assert.equal((await agentStatus(rig, 'side')).state, 'starting');

    const saved = await request(rig.base, 'PUT', '/api/agents/main/env', {
      env: { MATRIX_VALUE: 'replacement-late' },
    });
    assert.equal(saved.json.restart.find(item => item.id === 'side').queued, true);
    resolveThreadRead({
      status: 'building',
      get name() { throw new Error('fixture briefing failed'); },
    });
    await tick();
    await tick();
    assert.equal(runtime.sessionChangeActive, false);
    assert.equal(rig.spawns.length, 2);

    readyPi(rig.spawns[1].proc, 'side-old-config-replacement');
    await tick();
    assert.equal(rig.spawns.length, 3);
    assert.equal(rig.spawns[2].options.env.MATRIX_VALUE, 'replacement-late');
    readyPi(rig.spawns[2].proc, 'side-new-config');
    await tick();
    assert.equal((await agentStatus(rig, 'side')).state, 'idle');
  });

  await t.test('a session-change restart is cancelled when the side is collected through the public route', async st => {
    const rig = await routeRig(st, { realManager: true });
    const runtime = rig.manager.runtime('side');
    runtime.start();
    readyPi(rig.spawns[0].proc, 'collect-wash-session');
    await tick();
    const token = runtime.beginSessionChange({ force: true, greeting: true });
    assert.ok(token);
    const saved = await request(rig.base, 'PUT', '/api/agents/main/env', {
      env: { MATRIX_VALUE: 'collected-during-wash' },
    });
    assert.equal(saved.json.restart.find(item => item.id === 'side').queued, true);

    const sendBackgroundMessage = rig.manager.sendBackgroundMessage.bind(rig.manager);
    rig.manager.sendBackgroundMessage = async () => { throw new Error('fixture delivery failed'); };
    const collected = await request(rig.base, 'POST', '/api/side-windows/side/collect');
    rig.manager.sendBackgroundMessage = sendBackgroundMessage;
    assert.equal(collected.response.status, 200);
    assert.equal((await request(rig.base, 'GET', '/api/side-windows?ids=side')).json.sides[0].side.collected, true);
    assert.equal((await agentStatus(rig, 'side')).state, 'stopped');
    assert.equal(runtime.endSessionChange(token), true);
    assert.equal(rig.spawns.length, 1);

    const resumed = await request(rig.base, 'POST', '/api/side-windows/side/resume');
    assert.equal(resumed.response.status, 200);
    await tick();
    assert.equal(rig.spawns.length, 2);
    assert.equal(rig.spawns[1].options.env.MATRIX_VALUE, 'collected-during-wash');
  });

  await t.test('a real collected side stores the config and receives it through the public resume route', async st => {
    const rig = await routeRig(st, { realManager: true });
    await collectRunningSide(rig, 'collected-before-change');
    const saved = await request(rig.base, 'PUT', '/api/agents/main/env', {
      env: { MATRIX_VALUE: 'collected' },
    });
    assert.deepEqual(saved.json.restart.find(item => item.id === 'side'), { id: 'side', queued: false });
    assert.equal(rig.spawns.length, 1);

    const resumed = await request(rig.base, 'POST', '/api/side-windows/side/resume');
    assert.equal(resumed.response.status, 200);
    await tick();
    assert.equal(rig.spawns.length, 2);
    assert.equal(rig.spawns[1].options.env.MATRIX_VALUE, 'collected');
  });

  await t.test('an idle-shutdown process stays down until the next public wake', async st => {
    st.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1_000 });
    const rig = await routeRig(st, { realManager: true, mainOverrides: { idleTimeoutMs: 10 } });
    const runtime = rig.manager.runtime('main');
    runtime.start();
    await readyClaude(runtime, rig.spawns[0].proc, 'idle-shutdown-session');
    await tick();
    st.mock.timers.tick(10);
    await tick();
    assert.equal((await agentStatus(rig, 'main')).state, 'stopped');

    const saved = await request(rig.base, 'PUT', '/api/agents/main/env', {
      env: { MATRIX_VALUE: 'idle-shutdown' },
    });
    assert.deepEqual(saved.json.restart.find(item => item.id === 'main'), { id: 'main', queued: false });
    assert.equal(rig.spawns.length, 1);
    runtime.wake();
    assert.equal(rig.spawns.length, 2);
    assert.equal(rig.spawns[1].options.env.MATRIX_VALUE, 'idle-shutdown');
    st.mock.timers.reset();
  });

  await t.test('the public archive route refuses a busy window without losing its queued restart', async st => {
    const rig = await routeRig(st, { realManager: true });
    const runtime = rig.manager.runtime('main');
    const work = runtime.send('current turn', { source: 'dm' });
    await tick();
    await readyClaude(runtime, rig.spawns[0].proc, 'archive-busy-session');
    await tick();
    const saved = await request(rig.base, 'PUT', '/api/agents/main/env', { env: { MATRIX_VALUE: 'after-busy' } });
    assert.equal(saved.json.restart.find(item => item.id === 'main').queued, true);

    const archive = await request(rig.base, 'POST', '/api/agents/main/archive');
    assert.equal(archive.response.status, 409);
    assert.equal(archive.json.code, 'agent_busy');
    assert.equal((await agentStatus(rig, 'main')).state, 'busy');
    assert.equal(rig.spawns.length, 1);

    finishClaude(rig.spawns[0].proc, 'done', 'archive-busy-session');
    await work;
    await tick();
    assert.equal(rig.spawns.length, 2);
    assert.equal(rig.spawns[1].options.env.MATRIX_VALUE, 'after-busy');
  });

  await t.test('a runtime that gave up only stores the new config', async st => {
    st.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1_000 });
    const rig = await routeRig(st, { realManager: true });
    const runtime = rig.manager.runtime('main');
    runtime.start();
    for (let attempt = 0; attempt < 2; attempt += 1) {
      rig.spawns[attempt].proc.emit('close', 11 + attempt, null);
      const retrying = await agentStatus(rig, 'main');
      const listed = await request(rig.base, 'GET', '/api/agents/status');
      assert.equal(listed.response.status, 200);
      assert.equal(listed.json.main.process.restartAttempt, attempt + 1);
      assert.equal(listed.json.main.process.nextRestartAt, retrying.process.nextRestartAt);
      advanceScheduledRestart(st, retrying);
    }
    rig.spawns[2].proc.emit('close', 13, null);
    const failed = await agentStatus(rig, 'main');
    assert.equal(failed.state, 'error');
    assert.equal(failed.process.restartAttempt, 3);
    assert.equal(Object.hasOwn(failed.process, 'nextRestartAt'), false);

    const saved = await request(rig.base, 'PUT', '/api/agents/main/env', { env: { MATRIX_VALUE: 'after-failure' } });
    assert.equal(saved.json.restart.find(item => item.id === 'main').queued, false);
    assert.equal(rig.spawns.length, 3);
    assert.equal((await agentStatus(rig, 'main')).processAlive, false);
    runtime.wake();
    assert.equal(rig.spawns.length, 4);
    assert.equal(rig.spawns[3].options.env.MATRIX_VALUE, 'after-failure');
    st.mock.timers.reset();
  });
});

test('unchanged and rejected puts leave every real lifecycle state alone', async t => {
  await t.test('unspawned', async st => {
    const rig = await routeRig(st, { realManager: true, workspaceEnv: { MATRIX_VALUE: 'same' } });
    await assertNoConfigChange(rig, 'main', 'unspawned');
  });

  await t.test('idle-shutdown', async st => {
    st.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1_000 });
    const rig = await routeRig(st, {
      realManager: true, workspaceEnv: { MATRIX_VALUE: 'same' }, mainOverrides: { idleTimeoutMs: 10 },
    });
    const runtime = rig.manager.runtime('main');
    runtime.start();
    await readyClaude(runtime, rig.spawns[0].proc, 'same-stopped');
    await tick();
    st.mock.timers.tick(10);
    await tick();
    await assertNoConfigChange(rig, 'main', 'stopped');
    st.mock.timers.reset();
  });

  await t.test('idle', async st => {
    const rig = await routeRig(st, { realManager: true, workspaceEnv: { MATRIX_VALUE: 'same' } });
    rig.manager.runtime('main').start();
    await readyClaude(rig.manager.runtime('main'), rig.spawns[0].proc, 'same-idle');
    await tick();
    await assertNoConfigChange(rig, 'main', 'idle');
  });

  await t.test('busy', async st => {
    const rig = await routeRig(st, { realManager: true, workspaceEnv: { MATRIX_VALUE: 'same' } });
    const work = rig.manager.runtime('main').send('busy', { source: 'dm' });
    await tick();
    await readyClaude(rig.manager.runtime('main'), rig.spawns[0].proc, 'same-busy');
    await tick();
    await assertNoConfigChange(rig, 'main', 'busy');
    finishClaude(rig.spawns[0].proc, 'done', 'same-busy');
    await work;
  });

  await t.test('starting', async st => {
    const rig = await routeRig(st, { realManager: true, workspaceEnv: { MATRIX_VALUE: 'same' } });
    rig.manager.runtime('side').start();
    await tick();
    await assertNoConfigChange(rig, 'side', 'starting');
  });

  await t.test('session-change', async st => {
    const rig = await routeRig(st, { realManager: true, workspaceEnv: { MATRIX_VALUE: 'same' } });
    const runtime = rig.manager.runtime('main');
    runtime.start();
    await readyClaude(runtime, rig.spawns[0].proc, 'same-wash');
    await tick();
    const token = runtime.beginSessionChange();
    assert.ok(token);
    await assertNoConfigChange(rig, 'main', 'idle');
    assert.equal(runtime.endSessionChange(token), true);
    assert.equal(rig.spawns.length, 1);
  });

  await t.test('collected', async st => {
    const rig = await routeRig(st, { realManager: true, workspaceEnv: { MATRIX_VALUE: 'same' } });
    await collectRunningSide(rig, 'same-before-collect');
    await assertNoConfigChange(rig, 'side', 'stopped');
    assert.equal(rig.spawns.length, 1);
    const resumed = await request(rig.base, 'POST', '/api/side-windows/side/resume');
    assert.equal(resumed.response.status, 200);
    await tick();
    assert.equal(rig.spawns.length, 2);
    assert.equal(rig.spawns[1].options.env.MATRIX_VALUE, 'same');
  });

  await t.test('gave-up', async st => {
    st.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1_000 });
    const rig = await routeRig(st, { realManager: true, workspaceEnv: { MATRIX_VALUE: 'same' } });
    const runtime = rig.manager.runtime('main');
    runtime.start();
    for (let attempt = 0; attempt < 2; attempt += 1) {
      rig.spawns[attempt].proc.emit('close', 11 + attempt, null);
      advanceScheduledRestart(st, await agentStatus(rig, 'main'));
    }
    rig.spawns[2].proc.emit('close', 13, null);
    await assertNoConfigChange(rig, 'main', 'error');
    st.mock.timers.reset();
  });
});

test('a rejected null value cannot reach real shell output, logs, console, status, or SSE', async t => {
  const rig = await routeRig(t, { realManager: true });
  assert.equal((await request(rig.base, 'PUT', '/api/agents/main/env', {
    env: { KEPT_VALUE: 'kept' },
  })).response.status, 200);
  const diskBefore = fs.readFileSync(rig.agentsFile, 'utf8');
  const logsBefore = rig.logs.length;
  const logSeqBefore = rig.logbook.query({ limit: 1 }).newest || 0;
  const secret = 'nul-leak-secret\0tail';
  const consoleLines = [];
  const originals = { log: console.log, error: console.error, warn: console.warn };
  for (const method of Object.keys(originals)) console[method] = (...args) => consoleLines.push(args.join(' '));
  t.after(() => Object.assign(console, originals));

  const streamController = new AbortController();
  const stream = await fetch(`${rig.base}/api/agents/events`, {
    headers: { Authorization: `Bearer ${DESKTOP_TOKEN}` }, signal: streamController.signal,
  });
  const reader = stream.body.getReader();
  await reader.read();

  const rejected = await request(rig.base, 'PUT', '/api/agents/main/env', {
    env: { BAD_VALUE: secret },
  });
  assert.equal(rejected.response.status, 400);
  assert.match(rejected.json.error, /空字符/);
  assert.equal(rejected.text.includes('nul-leak-secret'), false);
  assert.equal(fs.readFileSync(rig.agentsFile, 'utf8'), diskBefore);
  assert.deepEqual((await request(rig.base, 'GET', '/api/agents/main/env')).json.env, {
    KEPT_VALUE: 'kept',
  });

  const shell = await request(rig.base, 'POST', '/api/agent/main/shell', { command: 'printf shell-ok' });
  assert.equal(shell.response.status, 202);
  let events = '';
  const deadline = Date.now() + 3_000;
  while (!events.includes('shell:done') && Date.now() < deadline) {
    const chunk = await Promise.race([
      reader.read(),
      new Promise(resolve => setTimeout(() => resolve(null), 3_000)),
    ]);
    if (!chunk || chunk.done) break;
    events += Buffer.from(chunk.value).toString();
  }
  streamController.abort();
  assert.match(events, /shell-ok/);
  assert.match(events, /shell:done/);
  assert.equal(events.includes('nul-leak-secret'), false);
  assert.equal(JSON.stringify(rig.logs.slice(logsBefore)).includes('nul-leak-secret'), false);
  assert.equal(JSON.stringify(rig.logbook.query({ after: logSeqBefore })).includes('nul-leak-secret'), false);
  assert.equal(consoleLines.join('\n').includes('nul-leak-secret'), false);
  assert.equal(JSON.stringify(await agentStatus(rig, 'main')).includes('nul-leak-secret'), false);
});

test('a successful write stays private through the production backend event chain', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mousecrew-window-env-server-'));
  const workDir = path.join(root, 'work');
  fs.mkdirSync(workDir);
  const tokenFile = path.join(root, 'auth.json');
  const agentsFile = path.join(root, 'agents.json');
  const workspaces = [{ id: 'ws', displayName: 'Workspace', workDir }];
  const roster = [{
    id: 'main', displayName: 'Main', workspace: 'ws', transport: 'local', runner: 'claude',
    localMcp: false, kimiCu: false, permissions: 'never',
  }];
  const agents = roster.map(agent => normalizeAgent(agent, workspaces));
  fs.writeFileSync(tokenFile, JSON.stringify({ token: DESKTOP_TOKEN }), { mode: 0o600 });
  fs.writeFileSync(agentsFile, `${JSON.stringify({ workspaces, agents: roster }, null, 2)}\n`);

  const consoleLines = [];
  const originals = { log: console.log, error: console.error, warn: console.warn };
  for (const method of Object.keys(originals)) console[method] = (...args) => consoleLines.push(args.join(' '));
  t.after(() => Object.assign(console, originals));

  const ctx = build({
    config: {
      host: '127.0.0.1', port: 0, dbPath: path.join(root, 'test.db'),
      archivePath: path.join(root, 'archive.jsonl'), tokenFile, workspaces,
      projectsDir: path.join(root, 'projects'),
      projectDiscoveryFile: path.join(root, 'project-discovery.json'),
      claudeAccountsDir: path.join(root, 'claude-accounts'),
      nudge: { enabled: false }, delivery: {}, contextWatch: { enabled: false },
      notify: { type: 'none' }, remoteBridge: { enabled: false },
    },
    agents, roster, agentsFile,
  });
  const spawns = [];
  ctx.manager.deps.spawn = (command, args, options) => {
    const proc = fakeProcess();
    spawns.push({ command, args, options, proc });
    return proc;
  };
  const server = http.createServer(ctx.app);
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  t.after(async () => {
    ctx.meetings.detach();
    ctx.projectDocuments.detach();
    ctx.browserMcp?.destroy();
    ctx.hub.detach();
    ctx.dispatcher.detach();
    ctx.browserClient?.destroy();
    ctx.nudger.stop();
    ctx.lifetick.stop();
    ctx.telegram.destroy();
    ctx.homeBridge?.destroy();
    ctx.manager.destroyAll();
    ctx.logbook.close();
    await ctx.store.close();
    server.closeAllConnections?.();
    await new Promise(resolve => server.close(resolve));
    fs.rmSync(root, { recursive: true, force: true });
  });

  const runtime = ctx.manager.runtime('main');
  runtime.start();
  await readyClaude(runtime, spawns[0].proc, 'private-old-session');
  await tick();
  const logSeqBefore = ctx.logbook.query({ limit: 1 }).newest || 0;
  const consoleBefore = consoleLines.length;
  const streamController = new AbortController();
  const stream = await fetch(`${base}/api/agents/events`, {
    headers: { Authorization: `Bearer ${DESKTOP_TOKEN}` }, signal: streamController.signal,
  });
  const reader = stream.body.getReader();
  assert.match(Buffer.from((await reader.read()).value).toString(), /"type":"hello"/);

  const secret = 'successful-window-env-secret-8842';
  const saved = await request(base, 'PUT', '/api/agents/main/env', {
    env: { PRIVATE_RUNTIME_VALUE: secret },
  });
  assert.equal(saved.response.status, 200);
  assert.deepEqual(saved.json.restart, [{ id: 'main', queued: false }]);
  assert.equal(spawns.length, 2);
  assert.equal(spawns[1].options.env.PRIVATE_RUNTIME_VALUE, secret);
  assert.equal(JSON.stringify(spawns[1].args).includes(secret), false);
  await readyClaude(runtime, spawns[1].proc, 'private-new-session');
  await tick();
  const events = await readSseUntil(reader, '"state":"idle"');
  streamController.abort();
  assert.match(events, /"state":"idle"/);

  for (const route of ['/api/agents/status', '/api/agents/main/seat', '/api/roster']) {
    const result = await request(base, 'GET', route);
    assert.equal(result.response.status, 200);
    assert.equal(result.text.includes(secret), false, route);
  }
  assert.equal(events.includes(secret), false);
  assert.equal(JSON.stringify(ctx.logbook.query({ after: logSeqBefore })).includes(secret), false);
  assert.equal(fs.readFileSync(path.join(root, 'server-log.jsonl'), 'utf8').includes(secret), false);
  assert.equal(consoleLines.slice(consoleBefore).join('\n').includes(secret), false);
  assert.equal(JSON.parse(fs.readFileSync(agentsFile, 'utf8')).workspaces[0].env.PRIVATE_RUNTIME_VALUE, secret);
  assert.equal((await request(base, 'GET', '/api/agents/main/env')).json.env.PRIVATE_RUNTIME_VALUE, secret);
});

test('real runtimes pass workspace values through process and shell environments, never arguments', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mousecrew-window-env-runtime-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  function runtime(runner) {
    const workDir = path.join(root, runner);
    fs.mkdirSync(workDir);
    const workspace = {
      id: `ws-${runner}`, displayName: runner, workDir,
      env: { WORKSPACE_ONLY: `${runner}-${SECRET}`, SHARED_NAME: 'workspace', PATH: '/workspace/bin' },
    };
    const raw = runner === 'pi' ? {
      id: runner, displayName: runner, workspace: workspace.id, transport: 'local', runner,
      pi: {
        provider: 'provider-a', model: 'model-a', command: ['pi-fixture'], extensions: [], args: [],
        env: { SHARED_NAME: 'connection', PATH: '/connection/bin' },
      },
    } : { id: runner, displayName: runner, workspace: workspace.id, transport: 'local', runner };
    const cfg = normalizeAgent(raw, [workspace]);
    const spawns = [];
    const shellSpawns = [];
    const rt = new AgentRuntime(cfg, {
      dataDir: root,
      spawn: (command, args, options) => {
        const proc = fakeProcess();
        spawns.push({ command, args, options, proc });
        return proc;
      },
      shellSpawn: (command, args, options) => {
        const proc = fakeProcess();
        shellSpawns.push({ command, args, options, proc });
        process.nextTick(() => proc.emit('close', 0, null));
        return proc;
      },
    });
    t.after(() => rt.destroy());
    return { rt, spawns, shellSpawns };
  }

  const claude = runtime('claude');
  claude.rt.start();
  assert.equal(claude.spawns[0].options.env.WORKSPACE_ONLY, `claude-${SECRET}`);
  assert.equal(
    claude.spawns[0].options.env.PATH,
    `${path.resolve(__dirname, '../bin')}${path.delimiter}/workspace/bin`,
  );
  assert.equal(JSON.stringify(claude.spawns[0].args).includes(SECRET), false);

  const pi = runtime('pi');
  pi.rt.start();
  assert.equal(pi.spawns[0].options.env.WORKSPACE_ONLY, `pi-${SECRET}`);
  assert.equal(pi.spawns[0].options.env.SHARED_NAME, 'connection');
  assert.match(pi.spawns[0].options.env.PATH, /\/connection\/bin$/);
  assert.equal(JSON.stringify(pi.spawns[0].args).includes(SECRET), false);

  claude.rt.startShell('printf shell-ok');
  assert.equal(claude.shellSpawns[0].options.env.WORKSPACE_ONLY, `claude-${SECRET}`);
  assert.equal(JSON.stringify(claude.shellSpawns[0].args).includes(SECRET), false);
  await new Promise(resolve => setImmediate(resolve));
});
