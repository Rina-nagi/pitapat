'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createWorkspaceBrain } = require('../src/lib/workspace-brain');
const { createOpeningConfig } = require('../src/lib/window-opening-brain');
const { createRosterStore } = require('../src/lib/roster-store');
const { mouseConfigError } = require('../src/lib/window-entry');
const { validateAgents } = require('../src/config');

function rig(t, { workspaces = null, login = null } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'workspace-brain-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const claudeAccountsDir = path.join(dir, 'claude-accounts');
  fs.mkdirSync(path.join(claudeAccountsDir, 'account-a'), { recursive: true });
  const spaces = workspaces || [
    { id: 'ws', displayName: '前端', workDir: path.join(dir, 'ws') },
    { id: 'locked', displayName: '锁定', workDir: path.join(dir, 'locked'), mouse: { displayName: '锁定' } },
  ];
  for (const item of spaces) fs.mkdirSync(item.workDir, { recursive: true });
  const roster = [{
    id: 'old', displayName: '旧窗', workspace: 'ws', runner: 'pi', permissions: 'ask',
    pi: { provider: 'old', model: 'old', extensions: [], args: [] },
  }];
  const agentsFile = path.join(dir, 'agents.json');
  fs.writeFileSync(agentsFile, `${JSON.stringify({ workspaces: spaces, agents: roster }, null, 2)}\n`);
  const manager = { list: () => roster };
  const rosterStore = createRosterStore({
    manager, identity: { replace() {} }, workspace: { refresh() {} },
    config: { workspaces: spaces }, roster, agentsFile,
  });
  const logs = [];
  const service = createWorkspaceBrain({
    rosterStore,
    validateConfig: body => mouseConfigError(body, { claudeAccountsDir }),
    claudeAccountsDir,
    login: login || { piWindowStartup() { return null; }, async listProviders() { return { providers: [] }; }, async listModels() { return []; } },
    logbook: { append: row => logs.push(row) },
  });
  return { service, rosterStore, agentsFile, logs };
}

test('workspace brain is the one roster writer, rejects extra process config, and clears cleanly', (t) => {
  const r = rig(t);
  const before = fs.readFileSync(r.agentsFile, 'utf8');
  const invalid = r.service.write('ws', {
    runner: 'pi', provider: 'openai-codex', model: 'gpt', command: ['pi'],
  });
  assert.equal(invalid.status, 400);
  assert.match(invalid.error, /command/);
  assert.equal(fs.readFileSync(r.agentsFile, 'utf8'), before);

  const written = r.service.write('ws', {
    runner: 'pi', provider: 'openai-codex', model: 'gpt', permissions: 'never', effort: 'high',
  });
  assert.equal(written.status, 200);
  assert.deepEqual(r.service.read('ws'), {
    runner: 'pi', provider: 'openai-codex', model: 'gpt', permissions: 'never', effort: 'high',
  });
  const file = JSON.parse(fs.readFileSync(r.agentsFile, 'utf8'));
  assert.deepEqual(file.workspaces.find(item => item.id === 'ws').brain, written.brain);
  assert.equal(file.agents[0].permissions, 'ask', 'remembering permissions changes only future windows');
  assert.equal(r.service.write('locked', written.brain).status, 409);

  const cleared = r.service.write('ws', null);
  assert.equal(cleared.status, 200);
  assert.equal(Object.hasOwn(JSON.parse(fs.readFileSync(r.agentsFile, 'utf8')).workspaces[0], 'brain'), false);
});

test('Pi brain opening rejects a login owner without the public startup method', (t) => {
  const { service } = rig(t, { login: {} });
  assert.throws(() => service.toWindowConfig({
    runner: 'pi', provider: 'openai', model: 'gpt',
  }), { name: 'TypeError', message: /piWindowStartup/ });
});

test('invalid stored brain is ignored with one safe log line', (t) => {
  const spaces = [{
    id: 'ws', displayName: '前端', workDir: fs.mkdtempSync(path.join(os.tmpdir(), 'workspace-brain-bad-')),
    brain: { runner: 'pi', provider: 'p', model: 'm', env: { SECRET: 'no' } },
  }];
  t.after(() => fs.rmSync(spaces[0].workDir, { recursive: true, force: true }));
  const r = rig(t, { workspaces: spaces });
  assert.deepEqual(validateAgents(r.rosterStore.roster, spaces).errors, [],
    'a bad brain never prevents the backend roster from loading');
  assert.equal(r.service.read('ws', { logInvalid: false }), null);
  assert.equal(r.logs.length, 0);
  assert.equal(r.service.read('ws'), null);
  assert.equal(r.logs.length, 1);
  assert.match(r.logs[0].text, /brain 无效/);
  assert.doesNotMatch(r.logs[0].text, /SECRET/);
});

test('brain_list exposes only safe fields and uses the shared billing table', async (t) => {
  const login = {
    piWindowStartup() { return null; },
    async listProviders() {
      return { providers: [
        { id: 'kimi-coding', name: 'Kimi', loggedIn: true, credential: 'key', baseUrl: 'https://relay-7Q3.invalid', authLabel: 'LABEL-7Q3' },
        { id: 'anthropic', name: 'Anthropic', loggedIn: true, credential: 'oauth' },
        { id: 'openai', name: 'OpenAI', loggedIn: true, credential: null },
        { id: 'claude', name: 'Claude', loggedIn: false, accounts: [{ id: 'account-a', loggedIn: true, subscriptionType: 'pro', email: '7q3@invalid', orgName: 'ORG-7Q3' }] },
      ] };
    },
    async listModels(provider) { return [{ id: `${provider}-model`, name: `${provider} model`, baseUrl: 'model-base-7Q3' }]; },
  };
  const r = rig(t, { login });
  const result = await r.service.list();
  assert.equal(result.status, 200);
  assert.deepEqual(result.providers.map(row => [row.id, row.billing]), [
    ['kimi-coding', 'subscription'], ['anthropic', 'metered'], ['openai', 'unknown'], ['claude', 'subscription'],
  ]);
  assert.deepEqual(result.providers.at(-1).accounts, [{ id: 'account-a', loggedIn: true, subscriptionType: 'pro' }]);
  const text = JSON.stringify(result);
  for (const secret of ['relay-7Q3', 'LABEL-7Q3', 'model-base-7Q3', '7q3@invalid', 'ORG-7Q3']) {
    assert.equal(text.includes(secret), false, secret);
  }
});

test('ACP families take billing from their own description, never from the pi credential rule', async (t) => {
  const login = {
    piWindowStartup() { return null; },
    async listProviders() {
      return { providers: [
        { id: 'kiro', name: 'Kiro', loggedIn: true, credential: 'kiro', authTypes: ['oauth'] },
        { id: 'antigravity', name: 'Antigravity', loggedIn: true, credential: 'antigravity', authTypes: ['oauth'] },
      ] };
    },
    async listModels(provider) { return [{ id: `${provider}-model`, name: `${provider} model` }]; },
  };
  const r = rig(t, { login });
  const listed = await r.service.list();
  assert.deepEqual(listed.providers.map(row => [row.id, row.runner, row.billing]), [
    ['kiro', 'acp', 'metered'], ['antigravity', 'acp', 'subscription'],
  ]);
  assert.equal(await r.service.billing({ runner: 'acp', provider: 'kiro', model: 'kiro-model' }), 'metered');
  assert.equal(await r.service.billing({ runner: 'acp', provider: 'antigravity', model: 'antigravity-model' }), 'subscription');
});

test('the Claude row tells the default account login apart from the extra accounts', async (t) => {
  for (const [own, extra, loggedIn, defaultLoggedIn] of [[false, true, true, false], [true, false, true, true], [false, false, false, false]]) {
    const login = {
      piWindowStartup() { return null; },
      async listProviders() {
        return { providers: [{ id: 'claude', name: 'Claude', loggedIn: own, accounts: [{ id: 'account-a', loggedIn: extra }] }] };
      },
      async listModels() { return []; },
    };
    const row = (await rig(t, { login }).service.list()).providers[0];
    assert.deepEqual([row.loggedIn, row.defaultLoggedIn], [loggedIn, defaultLoggedIn], `default ${own}, extra ${extra}`);
    assert.deepEqual(row.accounts, [{ id: 'account-a', loggedIn: extra }]);
  }
});

test('opening asks only whether the stored brain can log in, never for model lists', async (t) => {
  const cases = [
    { name: 'Claude brain', brain: { runner: 'claude', provider: 'claude', model: 'opus' }, kept: true, reads: 0 },
    { name: 'logged-in Pi brain', brain: { runner: 'pi', provider: 'openai', model: 'gpt' }, kept: true, reads: 1 },
    { name: 'logged-out Pi brain', brain: { runner: 'pi', provider: 'kimi-coding', model: 'k3' }, kept: false, reads: 1 },
    { name: 'logged-out Kiro brain', brain: { runner: 'acp', provider: 'kiro', model: 'auto' }, kept: false, reads: 1 },
    { name: 'unreadable login list', brain: { runner: 'pi', provider: 'openai', model: 'gpt' }, kept: true, reads: 1, broken: true },
  ];
  for (const item of cases) {
    const calls = { providers: 0, models: 0 };
    const login = {
      piWindowStartup() { return null; },
      async listProviders() {
        calls.providers += 1;
        if (item.broken) throw new Error('login unavailable');
        return { providers: [
          { id: 'openai', loggedIn: true }, { id: 'kimi-coding', loggedIn: false },
          { id: 'kiro', loggedIn: false }, { id: 'claude', loggedIn: true, accounts: [] },
        ] };
      },
      async listModels() { calls.models += 1; return [{ id: 'k3', name: 'k3' }]; },
    };
    const workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'workspace-brain-opening-'));
    t.after(() => fs.rmSync(workDir, { recursive: true, force: true }));
    const r = rig(t, { workspaces: [{ id: 'ws', displayName: '前端', workDir, brain: item.brain }], login });
    const opening = createOpeningConfig({ workspaceBrain: r.service, latestWindow: () => null });
    const rows = await opening.loginRows('ws', null);
    const selected = opening.openingConfig(r.rosterStore.workspaces[0], null, null, null, true, true, rows);
    assert.equal(selected.brainSelected, item.kept, `${item.name}: stored brain kept`);
    assert.equal(calls.providers, item.reads, `${item.name}: login reads`);
    assert.equal(calls.models, 0, `${item.name}: model lists`);
    const ignored = r.logs.filter(row => /开窗时忽略/.test(row.text));
    assert.equal(ignored.length, item.kept ? 0 : 1, `${item.name}: one ignore line only when logged out`);
  }
});
