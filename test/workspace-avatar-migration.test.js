'use strict';

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const windowAvatarPath = require('../kit/windowAvatarPath');
const workspaceAvatarPath = require('../src/lib/workspace-avatar-path');
const { migrateWorkspaceAvatars, STATE_FILE } = require('../src/lib/workspace-avatar-migration');

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'workspace-avatar-migration-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const workDir = path.join(root, 'workspace');
  const agentsFile = path.join(root, 'agents.json');
  fs.mkdirSync(workDir, { recursive: true });
  const workspaces = [{ id: 'ws', displayName: 'Workspace', workDir }];
  const agents = [
    { id: 'side', workspace: 'ws', side: { parent: 'main-first' } },
    { id: 'main-first', workspace: 'ws' },
    { id: 'main-second', workspace: 'ws' },
  ];
  fs.writeFileSync(agentsFile, `${JSON.stringify({ workspaces, agents }, null, 2)}\n`);
  return { root, workDir, agentsFile };
}

test('workspace avatar migration copies the first main avatar that exists and never removes it', (t) => {
  const { root, workDir, agentsFile } = fixture(t);
  const mainAvatar = Buffer.from('main avatar');
  const sideAvatar = Buffer.from('side avatar');
  fs.mkdirSync(path.dirname(windowAvatarPath(workDir, 'main-second')), { recursive: true });
  fs.writeFileSync(windowAvatarPath(workDir, 'main-second'), mainAvatar);
  fs.writeFileSync(windowAvatarPath(workDir, 'side'), sideAvatar);

  const logs = migrateWorkspaceAvatars({ agentsFile, now: () => new Date('2026-01-02T03:04:05Z') });
  assert.equal(logs.at(-1).code, 'migrated');
  assert.deepEqual(fs.readFileSync(workspaceAvatarPath(workDir)), mainAvatar);
  assert.deepEqual(fs.readFileSync(windowAvatarPath(workDir, 'main-second')), mainAvatar);
  assert.deepEqual(fs.readFileSync(windowAvatarPath(workDir, 'side')), sideAvatar);
  const state = JSON.parse(fs.readFileSync(path.join(root, STATE_FILE), 'utf8'));
  assert.deepEqual(state.completed.ws, {
    at: '2026-01-02T03:04:05.000Z', sourceWindow: 'main-second',
  });
});

test('workspace avatar migration expands tilde for workspace and window override paths', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'workspace-avatar-migration-home-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const homeDir = path.join(root, 'home');
  const workDir = path.join(homeDir, 'workspace');
  const overrideDir = path.join(homeDir, 'override');
  const agentsFile = path.join(root, 'agents.json');
  const workspaces = [{ id: 'ws', displayName: 'Workspace', workDir: '~/workspace' }];
  const agents = [{ id: 'main', workspace: 'ws', workDir: '~/override' }];
  fs.mkdirSync(workDir, { recursive: true });
  fs.mkdirSync(path.dirname(windowAvatarPath(overrideDir, 'main')), { recursive: true });
  fs.writeFileSync(windowAvatarPath(overrideDir, 'main'), 'override avatar');
  fs.writeFileSync(agentsFile, `${JSON.stringify({ workspaces, agents }, null, 2)}\n`);

  migrateWorkspaceAvatars({
    agentsFile, homeDir, now: () => new Date('2026-01-02T03:04:05Z'),
  });
  assert.equal(fs.readFileSync(workspaceAvatarPath(workDir), 'utf8'), 'override avatar');
  const state = JSON.parse(fs.readFileSync(path.join(root, STATE_FILE), 'utf8'));
  assert.equal(state.completed.ws.sourceWindow, 'main');
});

test('completed workspace avatar migration does not restore a deleted workspace avatar', (t) => {
  const { workDir, agentsFile } = fixture(t);
  const source = windowAvatarPath(workDir, 'main-first');
  fs.mkdirSync(path.dirname(source), { recursive: true });
  fs.writeFileSync(source, 'old avatar');
  migrateWorkspaceAvatars({ agentsFile });
  fs.rmSync(workspaceAvatarPath(workDir));
  assert.deepEqual(migrateWorkspaceAvatars({ agentsFile }), []);
  assert.equal(fs.existsSync(workspaceAvatarPath(workDir)), false);
  assert.equal(fs.readFileSync(source, 'utf8'), 'old avatar');
});

test('a workspace with no main avatar is marked complete instead of adopting a later avatar', (t) => {
  const { workDir, agentsFile } = fixture(t);
  migrateWorkspaceAvatars({ agentsFile });
  const source = windowAvatarPath(workDir, 'main-first');
  fs.mkdirSync(path.dirname(source), { recursive: true });
  fs.writeFileSync(source, 'late avatar');
  assert.deepEqual(migrateWorkspaceAvatars({ agentsFile }), []);
  assert.equal(fs.existsSync(workspaceAvatarPath(workDir)), false);
});
