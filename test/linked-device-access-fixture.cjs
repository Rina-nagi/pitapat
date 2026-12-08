'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const { build } = require('../src/server');
const { normalizeAgent } = require('../src/config');
const { closeWithTest } = require('./server-cli-fixture.cjs');
const { createFakeWindowsPrivateFiles } = require('./fake-windows-private-files');

async function fixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'linked-device-access-'));
  const token = 'linked-device-access-fixture-server-token';
  const tokenFile = path.join(dir, 'auth.json'), agentsFile = path.join(dir, 'agents.json');
  const space = { id: 'desk', displayName: 'Desk', workDir: dir };
  const raw = { id: 'main', workspace: 'desk', runner: 'claude', transport: 'local',
    model: 'sonnet', permissions: 'ask', claudeHome: path.join(dir, 'account') };
  const otherSpace = { id: 'other', displayName: 'Other', workDir: path.join(dir, 'other') };
  fs.mkdirSync(otherSpace.workDir);
  const roster = [raw, { ...raw, id: 'outsider', workspace: 'other' }];
  const workspaces = [space, otherSpace];
  fs.writeFileSync(tokenFile, JSON.stringify({ token }), { mode: 0o600 });
  fs.writeFileSync(agentsFile, JSON.stringify({ agents: roster, workspaces }));
  fs.writeFileSync(path.join(dir, 'main-agent.json'), JSON.stringify({ workspace: 'desk' }));
  const ctx = build({ config: {
    host: '127.0.0.1', port: 0, dbPath: path.join(dir, 'store.db'), archivePath: path.join(dir, 'archive.jsonl'),
    tokenFile, projectsDir: path.join(dir, 'projects'), projectDiscoveryFile: path.join(dir, 'discovery.json'),
    claudeAccountsDir: path.join(dir, 'accounts'), workspaces, crewMcp: true,
    notify: { type: 'none' }, delivery: {}, nudge: { enabled: false }, contextWatch: { enabled: false },
  }, agents: roster.map(row => normalizeAgent(row, workspaces)), roster, agentsFile }, {
    ...(process.platform === 'win32' ? { privateFiles: createFakeWindowsPrivateFiles().files } : {}),
    pi: { async listProviders() { return { pi: { available: false }, providers: [] }; }, async listModels() { return []; } },
    claudeLogin: { async provider() { return { id: 'claude', loggedIn: false }; } },
  });
  const server = http.createServer(ctx.app);
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  await closeWithTest(t, async () => {
    ctx.homeBridge?.destroy(); ctx.login.destroy(); ctx.projectDocuments.detach(); ctx.meetings.detach();
    ctx.hub.detach(); ctx.dispatcher.detach(); ctx.threadWatcher.stop(); ctx.lifetick.stop();
    ctx.watchdogFollowup.stop(); await ctx.manager.destroyAll(); ctx.logbook.close(); await ctx.store.close();
    server.closeAllConnections(); await new Promise(resolve => server.close(resolve));
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const base = `http://127.0.0.1:${server.address().port}`;
  const call = async (method, route, body, key = token, headers = {}) => {
    const response = await fetch(base + route, { method, headers: {
      Authorization: `Bearer ${key}`, ...headers, ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
    }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
    return { status: response.status, value: method === 'HEAD' ? await response.text() : await response.json() };
  };
  assert.equal((await call('GET', '/api/main-agent')).value.problem, null, 'mainAgentGate must reach authorization, not missing-main 409');
  return { dir, base, ctx, call, token };
}

async function linkedFixture(t) {
  const home = await fixture(t), member = await fixture(t);
  const created = await home.call('POST', '/api/device-pair/codes', { address: home.base });
  assert.equal(created.status, 200);
  const joined = await member.call('POST', '/api/device-link/join', { linkCode: created.value.linkCode, name: 'Member' });
  assert.equal(joined.status, 200);
  const record = JSON.parse(fs.readFileSync(path.join(member.dir, 'device-link.json'), 'utf8'));
  const phone = home.ctx.phoneKeys.pair(home.ctx.phoneKeys.createCode().code, 'Phone');
  const device = JSON.parse(fs.readFileSync(path.join(member.dir, 'hub-device-key.json'), 'utf8'));
  return { home, member, record, phone, device };
}

const workspaceRoutes = [
  ['PUT', '/api/workspaces/desk/docs/system', { content: 'phone workspace instructions' }, false, 200],
  ['DELETE', '/api/workspaces/desk/docs/system', undefined, false, 200],
  ['PUT', '/api/workspaces/desk/docs/mainAgent', { content: 'phone main agent prompt' }, false, 200],
  ['PUT', '/api/workspaces/desk/docs/mainAgentInclude', { include: false }, false, 200],
  ['PUT', '/api/profile/name', { name: 'Phone name' }, false, 200],
  ['PUT', '/api/profile/avatar', undefined, false, 400],
  ['GET', '/api/main-agent/brains', undefined, true, 200],
  ['HEAD', '/api/main-agent/brains', undefined, false, 200, true],
  ['HEAD', '/api/main-agent/workspaces/desk/fallback', undefined, false, 200, true],
  ['HEAD', '/api/agents/main/env', undefined, false, 200, true],
  ['GET', '/api/main-agent/workspaces/desk/fallback', undefined, false, 200],
  ['PUT', '/api/main-agent/workspaces/desk/fallback', { clear: true }, false, 200],
  ['POST', '/api/workspaces/desk/docs-sync/resolve', {}, false, 400, true],
  ['GET', '/api/agents/main/env', undefined, false, 200, true],
  ['PUT', '/api/agents/main/env', { env: {} }, false, 200, true],
  ['PUT', '/api/main-agent/workspaces/desk/brain', { clear: true }, true, 200, true],
];

module.exports = { fixture, linkedFixture, workspaceRoutes };
