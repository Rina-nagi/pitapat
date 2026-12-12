'use strict';

require('./clean-caller-env');
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { boot, TOKEN } = require('./routes-helpers.cjs');
const { normalizeAgent } = require('../src/config');
const { rig } = require('./fixtures/acp-effort-rig.cjs');

async function backend(t, provider = 'kiro', settings = {}, defaultBrain) {
  const cleanup = [];
  const r = rig({ after: fn => cleanup.push(fn), mock: t.mock }, provider, settings);
  const workspaces = ['control', 'new', 'default'].map(id => ({ id, displayName: id, workDir: path.join(r.root, id),
    ...(id === 'default' && defaultBrain ? { brain: defaultBrain } : {}) }));
  for (const space of workspaces) fs.mkdirSync(space.workDir);
  const rows = [{ id: 'control-main', workspace: 'control', transport: 'terminal', terminal: { adapter: 'none' } }];
  const h = await boot(t, rows.map(row => normalizeAgent(row, workspaces)), {}, { workspaces, agents: rows }, { login: r.login });
  t.after(async () => { for (const close of cleanup) await close(); });
  h.ctx.manager.deps.dataDir = r.root;
  h.ctx.manager.deps.acpQuotas = { kiro: { get: async () => null } };
  fs.writeFileSync(path.join(h.dir, 'main-agent.json'), JSON.stringify({ workspace: 'control' }));
  r.connect({ baseUrl: h.base, token: TOKEN });
  const raw = () => JSON.parse(fs.readFileSync(h.agentsFile, 'utf8'));
  return { ...r, ...h, raw };
}

const settings = { catalogModels: [{ model_id: 'model-a' }], effortModels: { 'model-a': ['none', 'low'] } };
const brain = { runner: 'acp', provider: 'kiro', model: 'model-a', effort: 'none' };

test('real HTTP new, replacement, workspace, fallback and card writers persist ACP none; Pi still refuses it', async t => {
  const r = await backend(t, 'kiro', settings);
  const catalog = await r.call('GET', '/api/login/models?provider=kiro');
  assert.equal(catalog.status, 200); assert.deepEqual(catalog.body.models[0].thinkingLevels, ['none', 'low']);
  const login = await r.call('POST', '/api/login', { workspaceId: 'new', provider: 'kiro', authType: 'oauth', modelId: 'model-a', effort: 'none' });
  assert.equal(login.status, 202);
  const final = await r.until(() => r.login.state(), state => state.last?.loginId === login.body.loginId);
  assert.equal(final.last.type, 'login_completed', JSON.stringify(final));
  const id = final.last.windowId, cfg = { runner: 'acp', acp: { provider: 'kiro', model: 'model-a', command: r.command }, effort: 'none' };
  assert.equal(r.raw().agents.find(row => row.id === id).effort, 'none');
  assert.equal((await r.call('GET', `/api/agents/${id}/seat`)).body.effort, 'none');
  const replaced = await r.call('PUT', `/api/agents/${id}/mouse`, { ...cfg, effort: 'low' });
  assert.equal(replaced.status, 200, JSON.stringify(replaced));
  assert.equal(r.raw().agents.find(row => row.id === id).effort, 'low');
  assert.equal((await r.call('PUT', `/api/agents/${id}/mouse`, cfg)).status, 200);
  assert.equal((await r.call('GET', `/api/agents/${id}/seat`)).body.effort, 'none');
  for (const route of ['brain', 'fallback']) {
    const result = await r.call('PUT', `/api/main-agent/workspaces/default/${route}`, { brain, allow_metered: true });
    assert.equal(result.status, 200, JSON.stringify(result));
    const saved = r.raw().workspaces.find(row => row.id === 'default')[route];
    assert.equal(route === 'brain' ? saved.effort : saved.brain.effort, 'none');
    const read = await r.call('GET', route === 'brain' ? '/api/workspaces' : '/api/main-agent/workspaces/default/fallback');
    assert.equal(read.status, 200);
    assert.equal(route === 'brain' ? read.body.workspaces.find(space => space.id === 'default').brain.effort : read.body.fallback.brain.effort, 'none');
  }
  assert.equal((await r.call('PATCH', `/api/agents/${id}/settings`, { effort: 'low' })).status, 200);
  assert.equal((await r.call('PATCH', `/api/agents/${id}/settings`, { effort: 'none' })).status, 200);
  assert.equal(r.raw().agents.find(row => row.id === id).effort, 'none');
  assert.equal((await r.call('GET', `/api/agents/${id}/seat`)).body.effort, 'none');
  const pi = await r.call('PUT', `/api/agents/${id}/mouse`, { runner: 'pi', pi: { provider: 'test', model: 'model-a' }, effort: 'none' });
  assert.equal(pi.status, 400);
  assert.equal((await r.call('GET', `/api/agents/${id}/seat`)).body.effort, 'none');
});

test('all actual ACP writers reject flag-like, whitespace and overlong efforts without changing roster bytes', async t => {
  const r = await backend(t, 'kiro', settings);
  const cfg = { runner: 'acp', acp: { provider: 'kiro', model: 'model-a', command: r.command }, effort: 'none' };
  const created = await r.call('POST', '/api/workspaces/new/windows', { ...cfg, displayName: 'Effort card' });
  assert.equal(created.status, 201, JSON.stringify(created));
  const id = created.body.id;
  for (const effort of ['-x', 'has space', 'a'.repeat(33), ' low']) {
    const before = fs.readFileSync(r.agentsFile);
    const calls = [
      ['POST', '/api/workspaces/default/windows', { ...cfg, displayName: 'Invalid', effort }],
      ['PUT', `/api/agents/${id}/mouse`, { ...cfg, effort }],
      ['PUT', '/api/main-agent/workspaces/default/brain', { brain: { ...brain, effort }, allow_metered: true }],
      ['PUT', '/api/main-agent/workspaces/default/fallback', { brain: { ...brain, effort }, allow_metered: true }],
      ['PATCH', `/api/agents/${id}/settings`, { effort }],
    ];
    for (const [method, route, body] of calls) {
      const result = await r.call(method, route, body);
      assert.equal(result.status, 400, `${method} ${route}: ${JSON.stringify(effort)} ${JSON.stringify(result)}`);
      assert.deepEqual(fs.readFileSync(r.agentsFile), before, `${method} ${route} must not persist invalid effort`);
    }
  }
});

test('legacy Antigravity model IDs remain authorized in an old window and a workspace default without migration', async t => {
  const legacy = 'gemini-4-hydrogen-xhigh';
  const r = await backend(t, 'antigravity', { standardModels: { 'real-model': ['low', 'high'] } }, { runner: 'acp', provider: 'antigravity', model: legacy });
  const listed = await r.call('GET', '/api/login/models?provider=antigravity');
  assert.deepEqual(listed.body.models.map(model => model.id), ['real-model']);
  const opened = await r.call('POST', '/api/login', { workspaceId: 'new', provider: 'antigravity', authType: 'oauth', modelId: legacy });
  assert.equal(opened.status, 202);
  const final = await r.until(() => r.login.state(), state => state.last?.loginId === opened.body.loginId);
  assert.equal(final.last.type, 'login_completed', JSON.stringify(final));
  assert.equal(r.ctx.manager.get(final.last.windowId).acp.model, legacy);
  const result = await r.call('POST', '/api/main-agent/main-windows', { workspace: 'default', displayName: 'Legacy default' });
  assert.equal(result.status, 201, JSON.stringify(result));
  assert.equal(r.ctx.manager.get(result.body.id).acp.model, legacy);
  assert.equal(r.raw().workspaces.find(space => space.id === 'default').brain.model, legacy);
});
