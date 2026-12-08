'use strict';

require('./clean-caller-env');
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const { setTimeout: delay } = require('node:timers/promises');
const { build } = require('../src/server');
const { normalizeAgent, validateAgents } = require('../src/config');
const ExecutableLocator = require('../src/lib/ExecutableLocator');
const KiroLogin = require('../src/lib/KiroLogin');
const LoginService = require('../src/lib/LoginService');
const { createWorkspaceBrain } = require('../src/lib/workspace-brain');
const { createOrderBrain, checkedBrain } = require('../src/lib/order-brain');
const { mouseConfigError } = require('../src/lib/window-entry');
const { windowBrainNames, capabilitiesFor } = require('../src/lib/runner-capabilities');
const { PROVIDER_RUNNERS, providerRunner, providerWakeItems } = require('../kit/launch-options.mjs');
const { createWindowsCommand, normalCommandTimeoutMs } = require('./windows-fake-command');

const roots = [];
test.after(() => { for (const root of roots) fs.rmSync(root, { recursive: true, force: true }); });
const brain = { runner: 'acp', provider: 'kiro', model: 'fixture-model' };
async function until(read, check) {
  for (let i = 0; i < normalCommandTimeoutMs(3000) / 25; i++) {
    const value = await read();
    if (check(value)) return value;
    await delay(25);
  }
  assert.fail(`fake Kiro did not finish within ${normalCommandTimeoutMs(3000) / 1000} seconds`);
}
function owners(t) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'kiro-selection-')); roots.push(home);
  const bin = path.join(home, 'bin with space'); fs.mkdirSync(bin);
  const state = path.join(home, 'fixture-login');
  const source = `#!${process.execPath}\nconst fs=require('node:fs');
const state=${JSON.stringify(state)};
const mode=fs.existsSync(state)?fs.readFileSync(state,'utf8'):'out';
fs.appendFileSync(${JSON.stringify(path.join(home, 'calls.jsonl'))},JSON.stringify(process.argv.slice(2))+'\\n');
if(process.argv[2]==='whoami') { console.log(mode==='in'||mode==='bad-models'?JSON.stringify({provider:'fixture'}):'{}'); }
else if(process.argv[2]==='login') { fs.writeFileSync(state,'in'); console.log('fixture login complete'); }
else if(process.argv[2]==='chat') { console.log(mode==='bad-models'?'broken':JSON.stringify({models:[{model_id:'fixture-model',model_name:'Fixture',context_window_tokens:200000}]})); }
else if(process.argv[2]==='acp') { process.env.HOME=${JSON.stringify(home)};require(${JSON.stringify(path.join(__dirname, 'fixtures/fake-acp-agent.js'))}); }
else process.exit(9);
`;
  let command;
  if (process.platform === 'win32') {
    command = createWindowsCommand(bin, 'kiro-cli', source);
  } else {
    command = path.join(bin, 'kiro-cli');
    fs.writeFileSync(command, source, { mode: 0o700 });
  }
  const kiro = new KiroLogin({ locator: new ExecutableLocator('kiro-cli', { env: { PATH: bin }, homeDir: home, cwd: home }), statusTimeoutMs: normalCommandTimeoutMs(5000), modelsTimeoutMs: normalCommandTimeoutMs(5000) });
  let connection = null;
  const login = new LoginService({ acp: { kiro }, connection: () => connection,
    pi: { async listProviders() { return { pi: { available: true }, providers: [{ id: 'example', name: 'Example', authTypes: ['oauth'], loggedIn: true, credential: 'oauth' }] }; }, async listModels() { return [{ id: 'pi-model', name: 'Pi model' }]; }, windowStartup() { return null; }, async login() { assert.fail('Kiro must not call Pi.login'); }, destroy() {} },
    claude: { async provider() { return { id: 'claude', name: 'Claude', authTypes: ['oauth'], installed: true, loggedIn: true }; }, destroy() {} },
  });
  t.after(() => login.destroy());
  return { home, bin, command, kiro, login, mode(value) { fs.writeFileSync(state, value); }, connect(value) { connection = value; } };
}
async function backend(t) {
  const r = owners(t), token = 'kiro-selection-fixture';
  const workspaces = ['control', 'new', 'default'].map(id => ({ id, displayName: id, workDir: path.join(r.home, id) }));
  workspaces.forEach(space => fs.mkdirSync(space.workDir));
  const roster = [{ id: 'control-main', workspace: 'control', transport: 'local', runner: 'pi', pi: { provider: 'example', model: 'pi-model', extensions: [], args: [] } }];
  assert.deepEqual(validateAgents(roster, workspaces).errors, []);
  const agentsFile = path.join(r.home, 'agents.json'), tokenFile = path.join(r.home, 'token.json');
  fs.writeFileSync(agentsFile, JSON.stringify({ workspaces, agents: roster }));
  fs.writeFileSync(tokenFile, JSON.stringify({ token }), { mode: 0o600 });
  fs.writeFileSync(path.join(r.home, 'main-agent.json'), JSON.stringify({ workspace: 'control' }));
  const config = { host: '127.0.0.1', port: 0, tokenFile, workspaces, dbPath: path.join(r.home, 'test.db'),
    crewMcp: { url: 'http://127.0.0.1:9/mcp/crew', tokenFile }, archivePath: path.join(r.home, 'archive.jsonl'),
    projectsDir: path.join(r.home, 'projects'), projectDiscoveryFile: path.join(r.home, 'discovery.json'),
    projects: [{ id: 'fixture', name: 'Fixture', prefix: 'FIX' }], nudge: { enabled: false }, contextWatch: { enabled: false }, delivery: {},
    notify: { type: 'none' }, remoteBridge: { enabled: false } };
  const ctx = build({ config, agents: roster.map(row => normalizeAgent(row, workspaces)), roster, agentsFile }, { login: r.login });
  const server = http.createServer(ctx.app); await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${server.address().port}`; r.connect({ baseUrl: base, token });
  t.after(async () => { ctx.meetings.detach(); ctx.projectDocuments.detach(); ctx.hub.detach(); ctx.dispatcher.detach(); ctx.manager.destroyAll(); await ctx.store.close(); server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); });
  async function api(method, route, body) {
    const response = await fetch(base + route, { method, headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) });
    return { status: response.status, body: await response.json() };
  }
  return { ...r, ctx, api };
}

test('provider-to-runner entries name registered brains, with one wake capability fallback', () => {
  for (const [provider, runner] of Object.entries(PROVIDER_RUNNERS)) {
    assert.ok(windowBrainNames().includes(runner), `${provider} maps to unregistered runner ${runner}`);
    assert.equal(providerWakeItems(provider), capabilitiesFor(runner).wakeItems, provider);
  }
  assert.equal(providerRunner('kiro'), 'acp'); assert.equal(providerRunner('claude'), 'claude');
  for (const provider of ['example', 'toString', '__proto__']) assert.equal(providerRunner(provider), 'pi');
});

test('real login owners report missing/logged-out/logged-in/unreadable Kiro without failing the whole list', async t => {
  const r = owners(t);
  let row = (await r.login.listProviders()).providers.find(item => item.id === 'kiro');
  assert.equal(row.installed, true); assert.equal(row.loggedIn, false); assert.equal(row.command, r.command); assert.equal(row.credential, 'kiro');
  r.mode('in'); row = (await r.login.listProviders()).providers.find(item => item.id === 'kiro'); assert.equal(row.loggedIn, true);
  assert.deepEqual(r.login.acpWindowStartup('kiro'), { command: r.command });
  r.mode('out'); assert.equal((await r.login.listProviders()).providers.find(item => item.id === 'kiro').loggedIn, false);
  fs.renameSync(r.command, `${r.command}.offline`);
  row = (await r.login.listProviders()).providers.find(item => item.id === 'kiro');
  assert.equal(row.installed, false); assert.equal(row.loggedIn, false); assert.match(row.installUrl, /^https:\/\/kiro\.dev\//);
  assert.throws(() => r.login.acpWindowStartup('kiro'), error => error.code === 'acp_not_installed');
  t.mock.method(r.kiro, 'provider', async () => { throw Error('fixture failure'); });
  const listed = await r.login.listProviders(); assert.ok(listed.providers.some(item => item.id === 'claude'));
  assert.equal(listed.providers.find(item => item.id === 'kiro').loggedIn, false);
});

test('real workspace/order checks cover login, unknown models, runner mismatch and deliberate points consent', async t => {
  const r = owners(t), rosterStore = { roster: [], workspaces: [{ id: 'worker', brain }] };
  const service = createWorkspaceBrain({ rosterStore, login: r.login, validateConfig: mouseConfigError });
  async function check(value, consent = true) {
    let status, body; const res = { status(value) { status = value; return this; }, json(value) { body = value; return this; } };
    const result = await checkedBrain({ mousecrewAuth: { kind: 'scoped' }, body: { brain: value, ...(consent ? { allow_metered: true } : {}) } }, res, service);
    return { result, status, body };
  }
  assert.equal((await check(brain)).body.code, 'brain_not_logged_in');
  r.mode('in');
  const row = (await service.list()).providers.find(item => item.id === 'kiro');
  assert.equal(row.runner, 'acp'); assert.equal(row.billing, 'metered'); assert.equal(row.models[0].id, brain.model);
  assert.ok((await check(brain)).result); assert.equal((await check(brain, false)).body.code, 'metered_confirmation_required');
  for (const invalid of [{ ...brain, model: 'absent' }, { ...brain, runner: 'pi' }, { ...brain, runner: 'claude' }, { ...brain, provider: 'example' }]) assert.equal((await check(invalid)).status, 400);
  const auto = { runner: 'acp', provider: 'kiro' }; assert.ok((await check(auto)).result);
  assert.deepEqual(service.toWindowConfig(auto), { runner: 'acp', acp: { provider: 'kiro', command: r.command } });
  const orders = createOrderBrain({ rosterStore, login: r.login, validateConfig: mouseConfigError, manager: {}, queue: () => null });
  const opening = selected => orders.checkOpening({ workspace: 'worker', thread: 'Topic', brain: selected.brain }, ['FIX-1'], { async orderRow() { return { id: 'FIX-1', assignee: 'worker', brain: selected }; } });
  assert.equal((await opening({ brain, allow_metered: true })).ok, true);
  assert.equal((await opening({ brain, allow_metered: false })).ok, false);
  assert.equal((await opening({ brain: { ...brain, model: 'absent' }, allow_metered: true })).status, 400);
  const listed = r.login.listProviders.bind(r.login);
  t.mock.method(r.login, 'listProviders', async () => ({ ...(await listed()), providers: [] }));
  assert.equal((await check(brain)).body.code, 'brain_not_logged_in');
  assert.equal((await opening({ brain, allow_metered: true })).status, 400);
});

test('real HTTP login and default opening retain absolute acp.command, model location, and useful model errors', async t => {
  const r = await backend(t); r.mode('in');
  const created = await r.api('POST', '/api/login', { workspaceId: 'new', provider: 'kiro', authType: 'oauth', modelId: 'fixture-model', permissions: 'ask' });
  assert.equal(created.status, 202, JSON.stringify(created.body));
  let state = await until(() => r.login.state(), value => value.last?.type === 'login_completed' || value.last?.type === 'login_error');
  assert.equal(state.last.type, 'login_completed', JSON.stringify(state));
  const id = state.last.windowId, cfg = r.ctx.manager.get(id);
  assert.equal(cfg.runner, 'acp'); assert.deepEqual(cfg.acp, { provider: 'kiro', model: 'fixture-model', command: r.command });
  assert.equal(cfg.model, null); assert.equal(cfg.pi, null); assert.equal(cfg.claudeHomeExplicit, false);
  const raw = JSON.parse(fs.readFileSync(path.join(r.home, 'agents.json'))).agents.find(row => row.id === id);
  for (const key of ['model', 'pi', 'claudeHome', 'effort', 'extraArgs']) assert.equal(Object.hasOwn(raw, key), false, key);
  const changed = await r.api('POST', '/api/login', { workspaceId: 'new', windowId: id, provider: 'kiro', authType: 'oauth', modelId: 'fixture-model' });
  assert.equal(changed.status, 202); state = await until(() => r.login.state(), value => value.last?.loginId === changed.body.loginId);
  assert.equal(state.last.type, 'login_completed', JSON.stringify(state)); assert.equal(r.ctx.manager.get(id).acp.command, r.command);
  assert.equal((await r.api('PUT', '/api/main-agent/workspaces/default/brain', { brain, allow_metered: true })).status, 200);
  const opened = await r.api('POST', '/api/main-agent/main-windows', { workspace: 'default', displayName: 'Default window' });
  assert.equal(opened.status, 201, JSON.stringify(opened.body)); assert.equal(r.ctx.manager.get(opened.body.id).acp.command, r.command);
  r.mode('bad-models'); const models = await r.api('GET', '/api/login/models?provider=kiro');
  assert.equal(models.status, 502); assert.equal(models.body.code, 'acp_models_unavailable');
  fs.renameSync(r.command, `${r.command}.offline`);
  const missing = await r.api('GET', '/api/login/models?provider=kiro'); assert.equal(missing.status, 409); assert.equal(missing.body.code, 'acp_not_installed');
  const failed = await r.api('POST', '/api/login', { workspaceId: 'new', windowId: id, provider: 'kiro', authType: 'oauth' });
  state = await until(() => r.login.state(), value => value.last?.loginId === failed.body.loginId);
  assert.equal(state.last.type, 'login_error'); assert.equal(state.last.code, 'acp_not_installed');
});
