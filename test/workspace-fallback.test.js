'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { once } = require('node:events');
const express = require('express');
const { createWorkspaceBrain } = require('../src/lib/workspace-brain');
const { createWorkspaceFallback } = require('../src/lib/workspace-fallback');
const { createWorkspaceFallbackRouter } = require('../src/routes/workspace-fallback');
const { createRosterStore } = require('../src/lib/roster-store');
const { mouseConfigError } = require('../src/lib/window-entry');
const { buildIdentity } = require('../src/lib/identity');
const { createQuotaSwapStore } = require('../src/lib/quota-swap-store');

const DEFAULT = { runner: 'claude', provider: 'claude', model: 'opus' };
const BACKUP = { runner: 'pi', provider: 'openai-codex', model: 'gpt-fixture' };

async function rig(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'workspace-fallback-'));
  const spaces = [
    { id: 'ws', displayName: '路由测试鼠', workDir: dir, brain: DEFAULT },
    { id: 'locked', displayName: '锁定鼠', workDir: dir, mouse: { displayName: '锁定鼠' } },
  ];
  const roster = [{ id: 'main', displayName: '路由测试鼠', workspace: 'ws', runner: 'claude' }];
  const manager = { get: id => roster.find(row => row.id === id), list: () => roster };
  const logs = [];
  const agentsFile = path.join(dir, 'agents.json');
  const rosterStore = createRosterStore({ manager, identity: { replace() {} }, workspace: { refresh() {} },
    config: { workspaces: spaces }, roster, agentsFile });
  rosterStore.writeRoster(rosterStore.roster);
  const login = {
    loggedIn: true,
    piWindowStartup() { return null; },
    async listProviders() { return { providers: [
      { id: 'openai-codex', loggedIn: this.loggedIn }, { id: 'anthropic', loggedIn: true, credential: 'key' },
    ] }; },
    async listModels() { return [{ id: BACKUP.model }]; },
  };
  const brain = createWorkspaceBrain({ rosterStore,
    validateConfig: body => mouseConfigError(body, { claudeAccountsDir: path.join(dir, 'accounts') }),
    claudeAccountsDir: path.join(dir, 'accounts'), login, logbook: { append: row => logs.push(row) } });
  const fallback = createWorkspaceFallback({ rosterStore, workspaceBrain: brain, say: (...args) => logs.push(args) });
  const swaps = createQuotaSwapStore({ directory: dir, say: (...args) => logs.push(args) });
  const app = express();
  app.use(express.json());
  app.use((req, res, next) => {
    req.mousecrewAuth = { kind: req.get('x-fixture-auth') || 'server' };
    req.mousecrewOriginatingAgent = req.get('x-fixture-origin') || 'main';
    next();
  });
  app.use(createWorkspaceFallbackRouter({ manager, mainAgent: { resolve: () => ({ workspace: 'ws' }) },
    identity: buildIdentity(roster, spaces), workspaceBrain: brain, fallback, swaps }));
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(async () => {
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
    fs.rmSync(dir, { recursive: true, force: true });
  });
  async function request(method, body, workspace = 'ws', headers = {}) {
    const res = await fetch(`http://127.0.0.1:${server.address().port}/api/main-agent/workspaces/${workspace}/fallback`, {
      method, headers: { 'content-type': 'application/json', ...headers },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    return { status: res.status, body: await res.json() };
  }
  return { request, fallback, swaps, agentsFile, rosterStore, logs, login };
}


// 路径里的反斜杠写进 JSON 原文是两个：原文和转义后的样子都算「在里面」。
const jsonHas = (text, value) => text.includes(value) || text.includes(JSON.stringify(value).slice(1, -1));

test('PUT fallback uses the roster owner; the file and GET read it back; clear removes it', async t => {
  const r = await rig(t);
  assert.equal((await r.request('PUT', { brain: BACKUP })).status, 200);
  const saved = JSON.parse(fs.readFileSync(r.agentsFile, 'utf8'));
  assert.deepEqual(saved.workspaces[0].fallback, { brain: BACKUP, at: 95 });
  assert.deepEqual((await r.request('GET')).body, { workspace: 'ws', fallback: saved.workspaces[0].fallback, swaps: [] });
  assert.equal((await r.request('PUT', { brain: BACKUP, at: 1 })).body.fallback.at, 1);
  assert.equal((await r.request('PUT', { clear: true })).status, 200);
  assert.equal((await r.request('GET')).body.fallback, null);
  assert.equal(Object.hasOwn(JSON.parse(fs.readFileSync(r.agentsFile, 'utf8')).workspaces[0], 'fallback'), false);
});

test('a fallback equal to the workspace default survives PUT, disk and GET', async t => {
  const r = await rig(t);
  assert.equal((await r.request('PUT', { brain: DEFAULT })).status, 200);
  const saved = JSON.parse(fs.readFileSync(r.agentsFile, 'utf8'));
  assert.deepEqual(saved.workspaces[0].fallback, { brain: DEFAULT, at: 95 });
  assert.deepEqual((await r.request('GET')).body.fallback, saved.workspaces[0].fallback);
});

for (const [name, body, workspace, status] of [
  ['locked', { brain: BACKUP }, 'locked', 409],
  ['unknown', { brain: BACKUP }, 'missing', 404],
  ['neither', {}, 'ws', 400],
  ['both', { brain: BACKUP, clear: true }, 'ws', 400],
  ['zero', { brain: BACKUP, at: 0 }, 'ws', 400],
  ['over 100', { brain: BACKUP, at: 101 }, 'ws', 400],
  ['fraction', { brain: BACKUP, at: 1.5 }, 'ws', 400],
  ['string', { brain: BACKUP, at: '95' }, 'ws', 400],
  ['unknown brain field', { brain: { ...BACKUP, command: ['unsafe'] } }, 'ws', 400],
]) {
  test(`fallback rejects ${name} without changing the file`, async t => {
    const r = await rig(t);
    const before = fs.readFileSync(r.agentsFile, 'utf8');
    assert.equal((await r.request('PUT', body, workspace)).status, status);
    assert.equal(fs.readFileSync(r.agentsFile, 'utf8'), before);
  });
}

test('fallback uses the same main gate, scoped permissions and metered authorization', async t => {
  const r = await rig(t);
  const scoped = { 'x-fixture-auth': 'scoped' };
  assert.equal((await r.request('GET', undefined, 'ws', { ...scoped, 'x-fixture-origin': 'outsider' })).status, 403);
  assert.equal((await r.request('PUT', { brain: { ...BACKUP, permissions: 'never' } }, 'ws', scoped)).body.code,
    'permissions_never_app_only');
  const metered = { ...BACKUP, provider: 'anthropic' };
  assert.equal((await r.request('PUT', { brain: metered }, 'ws', scoped)).body.code, 'metered_confirmation_required');
  assert.equal((await r.request('PUT', { brain: metered, allow_metered: true }, 'ws', scoped)).status, 200);
  r.login.loggedIn = false;
  assert.equal((await r.request('PUT', { brain: BACKUP })).body.code, 'brain_not_logged_in');
});

test('bad stored fallback is ignored on GET and logged rather than making the roster unreadable', async t => {
  const r = await rig(t);
  const data = JSON.parse(fs.readFileSync(r.agentsFile, 'utf8'));
  data.workspaces[0].fallback = { brain: BACKUP, at: 'bad' };
  r.rosterStore.commitRoster(r.rosterStore.roster, data.workspaces, () => {});
  const result = await r.request('GET');
  assert.equal(result.status, 200);
  assert.equal(result.body.fallback, null);
  assert.ok(r.logs.some(row => row[1]?.includes('备用模型无效')));
});

test('GET fallback exposes only the public swap view and shares brain fields with the real seat route', async t => {
  const { build } = require('../src/server');
  const { normalizeAgent } = require('../src/config');
  const { windowBrain } = require('../src/lib/order-brain');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fallback-view-'));
  const account = path.join(dir, 'accounts', 'explicit-view-account');
  const command = path.join(dir, 'private-cli-command');
  const token = 'fallback-view-fixture-token-abcdefghijklmnop';
  const space = { id: 'ws', displayName: '投影视图鼠', workDir: dir, brain: DEFAULT };
  const raw = { id: 'main', displayName: '投影主窗', workspace: 'ws', runner: 'claude',
    transport: 'local', model: 'opus', permissions: 'ask', claudeHome: account, cliCommand: command };
  const agentsFile = path.join(dir, 'agents.json'), tokenFile = path.join(dir, 'auth.json');
  fs.writeFileSync(agentsFile, JSON.stringify({ agents: [raw], workspaces: [space] }));
  fs.writeFileSync(tokenFile, JSON.stringify({ token }), { mode: 0o600 });
  const config = { host: '127.0.0.1', port: 0, dbPath: path.join(dir, 'db.sqlite'),
    archivePath: path.join(dir, 'archive.jsonl'), tokenFile, workspaces: [space],
    claudeAccountsDir: path.join(dir, 'accounts'), projectsDir: path.join(dir, 'projects'),
    projectDiscoveryFile: path.join(dir, 'discovery.json'), nudge: { enabled: false }, delivery: {},
    contextWatch: { enabled: false }, notify: { type: 'none' }, remoteBridge: { enabled: false } };
  const cfg = normalizeAgent(raw, [space]);
  const ctx = build({ config, agents: [cfg], roster: [raw], agentsFile }, {
    kimiQuota: { async get() { return null; } },
    pi: { async listProviders() { return { pi: { available: true }, providers: [] }; },
      async listModels() { return []; }, async modelContextWindow() { return null; } },
    claudeLogin: { async provider() { return { id: 'claude', loggedIn: true }; } },
  });
  const server = ctx.app.listen(0, '127.0.0.1');
  t.after(async () => {
    ctx.meetings.detach(); ctx.projectDocuments.detach(); ctx.hub.detach(); ctx.dispatcher.detach();
    ctx.lifetick.stop(); ctx.threadWatcher.stop(); ctx.manager.destroyAll(); ctx.login.destroy();
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
    ctx.logbook.close(); await ctx.store.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  await once(server, 'listening');
  await new Promise(resolve => setImmediate(resolve));
  const swaps = createQuotaSwapStore({ directory: ctx.manager.deps.dataDir, say() {} });
  const reset = new Date(Date.now() + 600_000).toISOString();
  const from = windowBrain(cfg), to = { ...BACKUP };
  swaps.update(data => {
    data.swaps.push({ workspace: 'ws', provider: 'claude', resetsAt: reset,
      fallback: { brain: BACKUP, at: 95 }, returned: ['private-returned-window'],
      returnNotified: true, backupNotified: true,
      windows: { main: { state: 'switching', from, to, restoreBody: swaps.capture(cfg),
        reason: null, failureNotified: true } } });
    data.notices.push({ workspace: 'ws', provider: 'claude', resetsAt: reset });
  });
  async function get(route) {
    const response = await fetch(`http://127.0.0.1:${server.address().port}${route}`, {
      headers: { Authorization: `Bearer ${token}` },
    });
    assert.equal(response.status, 200);
    return response.json();
  }
  const stored = fs.readFileSync(swaps.file, 'utf8');
  assert.ok(jsonHas(stored, account));
  assert.ok(jsonHas(stored, command));
  const result = await get('/api/main-agent/workspaces/ws/fallback');
  const json = JSON.stringify(result);
  for (const hidden of [account, command, 'restoreBody', 'returnNotified', 'backupNotified',
    'failureNotified', 'notices', 'returned']) assert.equal(jsonHas(json, hidden), false, hidden);
  const seat = await get('/api/agents/main/seat');
  assert.deepEqual(result.swaps, [{ provider: 'claude', resetsAt: reset, fallback: BACKUP,
    windows: [{ agent: 'main', state: 'switching', from: seat.quotaSwap.from, to: seat.quotaSwap.to }] }]);
  assert.deepEqual(result.swaps[0].windows[0].from, from);
  assert.deepEqual(result.swaps[0].windows[0].to, to);
  assert.equal(fs.readFileSync(swaps.file, 'utf8'), stored);
  swaps.update(data => { data.swaps[0].windows.main.state = 'failed';
    data.swaps[0].windows.main.reason = 'forge_failed'; });
  const failed = (await get('/api/main-agent/workspaces/ws/fallback')).swaps[0].windows[0];
  assert.deepEqual(failed, { agent: 'main', state: 'failed', from, to, reason: 'forge_failed' });
  assert.equal(Object.hasOwn(await get('/api/agents/main/seat'), 'quotaSwap'), false);
});
