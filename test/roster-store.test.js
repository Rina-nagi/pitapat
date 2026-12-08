'use strict';

require('./clean-caller-env');
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { load } = require('../src/config');
const { AgentManager } = require('../src/lib/agent-manager');
const { createRosterStore } = require('../src/lib/roster-store');
const { buildIdentity } = require('../src/lib/identity');
const { WorkspaceRules } = require('../src/lib/workspace');
const { fixture } = require('./brain-switch-fixture.cjs');

function rig(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mousecrew-roster-store-'));
  const agentsFile = path.join(dir, 'agents.json');
  const document = { '// roster': 'Keep the workspace path as written.',
    workspaces: [{ id: 'seat', displayName: 'Seat', workDir: '~/roster-seat',
      homeIdentity: { id: 'old-home', aliases: [] } }],
    agents: [{ id: 'window', workspace: 'seat', displayName: 'Old', runner: 'claude', model: 'old-model',
      '// runner': 'The last successful brain is Claude.' }] };
  fs.writeFileSync(agentsFile, JSON.stringify(document, null, '\t') + '\r\n');
  const { config, roster: original, agents } = load({ root: dir, agentsFile, configFile: path.join(dir, 'config.json') });
  const manager = new AgentManager(agents, { dataDir: dir });
  const identity = buildIdentity(manager.list(), () => config.workspaces);
  const workspace = new WorkspaceRules(manager.list(), () => config.workspaces);
  const rosterStore = createRosterStore({ manager, identity, workspace, config, roster: original, agentsFile });
  const nextRoster = [{ ...original[0], displayName: 'New', model: 'new-model' }];
  const nextWorkspaces = [{ ...config.workspaces[0], homeIdentity: { id: 'new-home', aliases: [] } }];
  t.after(async () => {
    await manager.destroyAll();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  return { agentsFile, config, manager, identity, workspace, rosterStore, nextRoster, nextWorkspaces };
}

test('callback refusal restores the roster file verbatim and leaves roster, workspaces and identity unchanged', t => {
  const h = rig(t);
  const before = fs.readFileSync(h.agentsFile, 'utf8');
  const previous = structuredClone({ workspaces: h.rosterStore.workspaces, agents: h.rosterStore.roster });
  assert.equal(JSON.parse(before).workspaces[0].workDir, '~/roster-seat');
  assert.equal(h.rosterStore.workspaces[0].workDir, path.join(os.homedir(), 'roster-seat'));
  assert.equal(Object.hasOwn(h.rosterStore.roster[0], '// runner'), false);
  const roster = h.rosterStore.roster;
  const workspaces = h.rosterStore.workspaces;
  const managerConfig = h.manager.get('window');
  const error = new Error('manager refused');
  assert.equal(h.identity.isKnown('old-home'), true);
  assert.throws(() => h.rosterStore.commitRoster(h.nextRoster, h.nextWorkspaces, () => {
    assert.deepEqual(JSON.parse(fs.readFileSync(h.agentsFile, 'utf8')), {
      workspaces: h.nextWorkspaces, agents: h.nextRoster,
    });
    throw error;
  }), thrown => thrown === error);
  assert.equal(fs.readFileSync(h.agentsFile, 'utf8'), before);
  assert.equal(h.rosterStore.roster, roster);
  assert.equal(h.rosterStore.workspaces, workspaces);
  assert.deepEqual({ workspaces, agents: roster }, previous);
  assert.deepEqual(h.config.workspaces, workspaces);
  assert.equal(h.manager.get('window'), managerConfig);
  assert.equal(h.workspace.get('window'), managerConfig);
  assert.equal(h.identity.displayNameOf('window'), 'Old');
  assert.equal(h.identity.isKnown('old-home'), true);
  assert.equal(h.identity.isKnown('new-home'), false);
});

test('a failed rollback still throws the original callback error without retrying or changing memory', t => {
  const h = rig(t);
  const before = structuredClone({ workspaces: h.rosterStore.workspaces, agents: h.rosterStore.roster });
  const error = new Error('manager refused');
  const write = fs.writeFileSync;
  let attempts = 0;
  t.mock.method(fs, 'writeFileSync', (file, ...args) => {
    if (path.dirname(file) === path.dirname(h.agentsFile) && path.basename(file).startsWith('.agents.json.')) {
      if (++attempts === 2) throw new Error('rollback disk full');
    }
    return write(file, ...args);
  });
  assert.throws(() => h.rosterStore.commitRoster(h.nextRoster, h.nextWorkspaces, () => { throw error; }),
    thrown => thrown === error);
  assert.equal(attempts, 2);
  assert.deepEqual(JSON.parse(fs.readFileSync(h.agentsFile, 'utf8')), {
    workspaces: h.nextWorkspaces, agents: h.nextRoster,
  });
  assert.deepEqual({ workspaces: h.rosterStore.workspaces, agents: h.rosterStore.roster }, before);
  assert.deepEqual(h.config.workspaces, before.workspaces);
  assert.equal(h.manager.get('window').model, 'old-model');
  assert.equal(h.identity.displayNameOf('window'), 'Old');
  assert.equal(h.workspace.get('window').model, 'old-model');
});

test('successful commit writes the file before manager update, then publishes roster, workspaces and identity', t => {
  const h = rig(t);
  const roster = h.rosterStore.roster;
  const workspaces = h.rosterStore.workspaces;
  h.rosterStore.commitRoster(h.nextRoster, h.nextWorkspaces, agents => {
    assert.deepEqual(JSON.parse(fs.readFileSync(h.agentsFile, 'utf8')), {
      workspaces: h.nextWorkspaces, agents: h.nextRoster,
    });
    assert.equal(h.rosterStore.roster[0].model, 'old-model');
    assert.equal(h.identity.displayNameOf('window'), 'Old');
    assert.equal(h.manager.rename('window', agents[0]), true);
  });
  assert.equal(h.rosterStore.roster, roster);
  assert.equal(h.rosterStore.workspaces, workspaces);
  assert.deepEqual(h.rosterStore.roster, h.nextRoster);
  assert.deepEqual(h.rosterStore.workspaces, h.nextWorkspaces);
  assert.equal(h.config.workspaces, workspaces);
  assert.equal(h.manager.get('window').model, 'new-model');
  assert.equal(h.workspace.get('window').model, 'new-model');
  assert.equal(h.identity.displayNameOf('window'), 'New');
  assert.equal(h.identity.isKnown('new-home'), true);
  assert.equal(h.identity.isKnown('old-home'), false);
});

test('brain switch refused during replacement returns 500 and startup still loads the original brain', async t => {
  const f = fixture(t, { content: false });
  const before = fs.readFileSync(f.agentsFile, 'utf8');
  const roster = structuredClone(f.roster.roster);
  const workspaces = structuredClone(f.roster.workspaces);
  const replace = t.mock.method(f.manager, 'replaceForSessionChange', () => {
    assert.equal(JSON.parse(fs.readFileSync(f.agentsFile, 'utf8')).agents[0].runner, f.target.runner);
    return false;
  });
  const result = await f.service.switchManual('switcher', f.target);
  assert.deepEqual([result.ok, result.status, result.reason], [false, 500, 'roster_update_failed']);
  assert.equal(replace.mock.callCount(), 1);
  assert.equal(fs.readFileSync(f.agentsFile, 'utf8'), before);
  assert.deepEqual(f.roster.roster, roster);
  assert.deepEqual(f.roster.workspaces, workspaces);
  assert.equal(f.manager.runtime('switcher'), f.runtime);
  assert.equal(f.manager.get('switcher').runner, 'claude');
  const reloaded = load({ root: f.dir, agentsFile: f.agentsFile, configFile: path.join(f.dir, 'config.json') });
  assert.equal(reloaded.agents.find(row => row.id === 'switcher').runner, 'claude');
});
