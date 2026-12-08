'use strict';

const test = require('node:test');
const assert = require('node:assert');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { migrateWorkspaceCompanion, STATE_FILE, VERSION } = require('../src/lib/workspace-companion-migration');
const { runStartupMigrations } = require('../src/lib/startup-migrations');
const prepareFactorySeats = require('../src/lib/factory-seats');
const { load } = require('../src/config');
const { boot } = require('./routes-helpers.cjs');

const digest = (text) => crypto.createHash('sha256').update(text).digest('hex');
const BACKUP_MARK = '陪伴开关迁移前';
const temporaryRoot = (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'companion-switch-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return root;
};
const seat = (root, id, extra = {}) => ({ id, displayName: id, workDir: path.join(root, id), ...extra });

function roster(t, root, workspaces, agents = []) {
  const agentsFile = path.join(root, 'agents.json');
  const text = `${JSON.stringify({ workspaces, agents }, null, 2)}\n`;
  fs.writeFileSync(agentsFile, text);
  return {
    root,
    agentsFile,
    text,
    read: () => JSON.parse(fs.readFileSync(agentsFile, 'utf8')),
    textNow: () => fs.readFileSync(agentsFile, 'utf8'),
    backups: () => fs.readdirSync(root).filter(name => name.includes(BACKUP_MARK)),
  };
}

test('upgrade switches the old companion workspace on, leaves another workspace alone, and keeps a backup', (t) => {
  const root = temporaryRoot(t);
  const rig = roster(t, root, [seat(root, 'companion'), seat(root, 'lover')]);

  const logs = migrateWorkspaceCompanion({ agentsFile: rig.agentsFile, now: () => new Date('2026-11-27T10:00:00Z') });

  const after = rig.read();
  assert.equal(after.workspaces[0].companion, true);
  assert.equal(Object.hasOwn(after.workspaces[1], 'companion'), false);
  assert.deepEqual(rig.backups(), ['agents.2026-11-27T10-00-00-000Z.陪伴开关迁移前.json']);
  assert.equal(fs.readFileSync(path.join(root, rig.backups()[0]), 'utf8'), rig.text);
  const state = JSON.parse(fs.readFileSync(path.join(root, STATE_FILE), 'utf8'));
  assert.equal(state.version, VERSION);
  assert.equal(state.status, 'complete');
  assert.equal(state.sourceHash, digest(rig.text));
  assert.equal(logs.at(-1).code, 'migrated');
});

test('a companion switch that is already written is left exactly as written', (t) => {
  const root = temporaryRoot(t);
  const rig = roster(t, root, [seat(root, 'companion', { companion: false })]);

  migrateWorkspaceCompanion({ agentsFile: rig.agentsFile });

  assert.equal(rig.read().workspaces[0].companion, false);
  assert.equal(rig.textNow(), rig.text);
});

test('a completed migration never re-opens the switch, not even for a fresh workspace wearing the same id', (t) => {
  const root = temporaryRoot(t);
  const rig = roster(t, root, [seat(root, 'companion')]);
  migrateWorkspaceCompanion({ agentsFile: rig.agentsFile });

  const turnedOff = { workspaces: [seat(root, 'companion', { companion: false })], agents: [] };
  fs.writeFileSync(rig.agentsFile, `${JSON.stringify(turnedOff, null, 2)}\n`);
  migrateWorkspaceCompanion({ agentsFile: rig.agentsFile });
  assert.equal(rig.read().workspaces[0].companion, false);

  const recreated = { workspaces: [seat(root, 'companion', { displayName: 'Fresh' })], agents: [] };
  fs.writeFileSync(rig.agentsFile, `${JSON.stringify(recreated, null, 2)}\n`);
  migrateWorkspaceCompanion({ agentsFile: rig.agentsFile });
  assert.equal(Object.hasOwn(rig.read().workspaces[0], 'companion'), false);
});

test('windows without a handoff mode freeze at what the old rule gave them', (t) => {
  const root = temporaryRoot(t);
  const rig = roster(t, root, [seat(root, 'companion'), seat(root, 'architect')], [
    { id: 'companion-main', displayName: 'Companion', workspace: 'companion', transport: 'local', runner: 'claude' },
    { id: 'companion-side', displayName: 'Companion side', workspace: 'companion', transport: 'local',
      runner: 'claude', side: { parent: 'companion-main', branch: 'topic', parentThread: 'topic' } },
    { id: 'architect-main', displayName: 'Architect', workspace: 'architect', transport: 'local', runner: 'claude' },
  ]);

  migrateWorkspaceCompanion({ agentsFile: rig.agentsFile });

  assert.deepEqual(rig.read().agents.map(agent => agent.compactKind), ['companion', 'companion', 'work']);
});

test('a window that already wrote its handoff mode keeps it', (t) => {
  const root = temporaryRoot(t);
  const rig = roster(t, root, [seat(root, 'companion')], [
    { id: 'companion-main', displayName: 'Companion', workspace: 'companion', compactKind: 'work',
      transport: 'local', runner: 'claude' },
  ]);

  migrateWorkspaceCompanion({ agentsFile: rig.agentsFile });

  assert.equal(rig.read().agents[0].compactKind, 'work');
});

test('an unreadable roster only warns, keeps the file byte for byte, and the migration chain still returns', (t) => {
  const root = temporaryRoot(t);
  const rig = roster(t, root, [seat(root, 'companion')]);
  fs.writeFileSync(rig.agentsFile, '{ this is not json\n');

  const logs = runStartupMigrations({ agentsFile: rig.agentsFile });

  assert.ok(logs.some(entry => entry.kind === 'workspace-companion-migration' && entry.code === 'roster_unreadable'));
  assert.equal(rig.textNow(), '{ this is not json\n');
  assert.deepEqual(rig.backups(), []);
  assert.equal(fs.existsSync(path.join(root, STATE_FILE)), false);
});

test('a run cut off after the backup is redone next start without adding anything twice', (t) => {
  const root = temporaryRoot(t);
  const rig = roster(t, root, [seat(root, 'companion')]);
  const backupPath = path.join(root, 'agents.2026-11-27T10-00-00-000Z.陪伴开关迁移前.json');
  fs.writeFileSync(backupPath, rig.text);
  fs.writeFileSync(path.join(root, STATE_FILE), `${JSON.stringify({
    version: VERSION, status: 'preparing', backupPath, sourceHash: digest(rig.text),
  }, null, 2)}\n`);

  migrateWorkspaceCompanion({ agentsFile: rig.agentsFile });
  const migrated = rig.textNow();
  assert.equal(rig.read().workspaces[0].companion, true);
  assert.deepEqual(rig.backups(), [path.basename(backupPath)]);

  migrateWorkspaceCompanion({ agentsFile: rig.agentsFile });
  assert.equal(rig.textNow(), migrated);
});

test('a state file holding something other than a state reads as broken, not as missing', (t) => {
  const root = temporaryRoot(t);
  const rig = roster(t, root, [seat(root, 'companion')]);
  const stateFile = path.join(root, STATE_FILE);
  fs.writeFileSync(stateFile, 'null\n');

  const logs = migrateWorkspaceCompanion({ agentsFile: rig.agentsFile });

  assert.deepEqual(logs.map(entry => entry.code), ['state_invalid']);
  assert.equal(rig.textNow(), rig.text);
  assert.deepEqual(rig.backups(), []);
  assert.equal(fs.readFileSync(stateFile, 'utf8'), 'null\n');
});

test('a run cut off after the backup, with the roster hand-edited since, backs up what is there now', (t) => {
  const root = temporaryRoot(t);
  const rig = roster(t, root, [seat(root, 'companion'), seat(root, 'desk')]);
  const firstBackup = path.join(root, 'agents.2026-11-27T10-00-00-000Z.陪伴开关迁移前.json');
  fs.writeFileSync(firstBackup, rig.text);
  fs.writeFileSync(path.join(root, STATE_FILE), `${JSON.stringify({
    version: VERSION, status: 'preparing', backupPath: firstBackup, sourceHash: digest(rig.text),
  }, null, 2)}\n`);
  const edited = JSON.parse(rig.text);
  edited.workspaces[1].displayName = 'Desk renamed';
  const editedText = `${JSON.stringify(edited, null, 2)}\n`;
  fs.writeFileSync(rig.agentsFile, editedText);

  migrateWorkspaceCompanion({ agentsFile: rig.agentsFile, now: () => new Date('2026-11-27T11:00:00Z') });

  const backups = rig.backups();
  assert.equal(backups.length, 2);
  assert.equal(fs.readFileSync(path.join(root, 'agents.2026-11-27T11-00-00-000Z.陪伴开关迁移前.json'), 'utf8'),
    editedText);
  const after = rig.read();
  assert.equal(after.workspaces[0].companion, true);
  assert.equal(after.workspaces[1].displayName, 'Desk renamed');
  assert.equal(JSON.parse(fs.readFileSync(path.join(root, STATE_FILE), 'utf8')).status, 'complete');
});

test('a run whose backup went missing still finishes, backing up the roster as it is now', (t) => {
  const root = temporaryRoot(t);
  const rig = roster(t, root, [seat(root, 'companion')]);
  const firstBackup = path.join(root, 'agents.2026-11-27T10-00-00-000Z.陪伴开关迁移前.json');
  fs.writeFileSync(firstBackup, rig.text);
  fs.writeFileSync(path.join(root, STATE_FILE), `${JSON.stringify({
    version: VERSION, status: 'preparing', backupPath: firstBackup, sourceHash: digest(rig.text),
  }, null, 2)}\n`);
  fs.rmSync(firstBackup);
  const edited = JSON.parse(rig.text);
  edited.workspaces[0].displayName = 'Companion renamed';
  const editedText = `${JSON.stringify(edited, null, 2)}\n`;
  fs.writeFileSync(rig.agentsFile, editedText);

  migrateWorkspaceCompanion({ agentsFile: rig.agentsFile, now: () => new Date('2026-11-27T12:00:00Z') });

  assert.deepEqual(rig.backups(), ['agents.2026-11-27T12-00-00-000Z.陪伴开关迁移前.json']);
  assert.equal(fs.readFileSync(path.join(root, rig.backups()[0]), 'utf8'), editedText);
  const after = rig.read();
  assert.equal(after.workspaces[0].companion, true);
  assert.equal(after.workspaces[0].displayName, 'Companion renamed');
  assert.equal(JSON.parse(fs.readFileSync(path.join(root, STATE_FILE), 'utf8')).status, 'complete');
});

test('a retry at the same instant leaves the old backup alone and writes a second one', (t) => {
  const root = temporaryRoot(t);
  const rig = roster(t, root, [seat(root, 'companion')]);
  const oldText = rig.text;
  const oldBackup = path.join(root, 'agents.2026-11-27T10-00-00-000Z.陪伴开关迁移前.json');
  fs.writeFileSync(oldBackup, oldText);
  fs.writeFileSync(path.join(root, STATE_FILE), `${JSON.stringify({
    version: VERSION, status: 'preparing', backupPath: oldBackup, sourceHash: digest(oldText),
  }, null, 2)}\n`);
  const edited = JSON.parse(oldText);
  edited.workspaces[0].displayName = 'Companion renamed';
  const editedText = `${JSON.stringify(edited, null, 2)}\n`;
  fs.writeFileSync(rig.agentsFile, editedText);

  migrateWorkspaceCompanion({ agentsFile: rig.agentsFile, now: () => new Date('2026-11-27T10:00:00Z') });

  assert.equal(fs.readFileSync(oldBackup, 'utf8'), oldText);
  const secondBackup = path.join(root, 'agents.2026-11-27T10-00-00-000Z.陪伴开关迁移前-2.json');
  assert.equal(fs.readFileSync(secondBackup, 'utf8'), editedText);
  assert.deepEqual(rig.backups().sort(), [path.basename(oldBackup), path.basename(secondBackup)].sort());
  assert.equal(rig.read().workspaces[0].companion, true);
  assert.equal(rig.read().workspaces[0].displayName, 'Companion renamed');
  const state = JSON.parse(fs.readFileSync(path.join(root, STATE_FILE), 'utf8'));
  assert.equal(state.status, 'complete');
  assert.equal(state.backupPath, secondBackup);
});

test('a run that only missed marking itself done keeps the pre-migration backup it already had', (t) => {
  const root = temporaryRoot(t);
  const rig = roster(t, root, [seat(root, 'companion', { companion: true })]);
  const migratedText = rig.text;
  const preMigration = `${JSON.stringify({ workspaces: [seat(root, 'companion')], agents: [] }, null, 2)}\n`;
  const oldBackup = path.join(root, 'agents.2026-11-27T10-00-00-000Z.陪伴开关迁移前.json');
  fs.writeFileSync(oldBackup, preMigration);
  fs.writeFileSync(path.join(root, STATE_FILE), `${JSON.stringify({
    version: VERSION, status: 'preparing', backupPath: oldBackup, sourceHash: digest(preMigration),
  }, null, 2)}\n`);

  const logs = migrateWorkspaceCompanion({ agentsFile: rig.agentsFile, now: () => new Date('2026-11-27T10:00:00Z') });

  assert.equal(rig.textNow(), migratedText);
  const state = JSON.parse(fs.readFileSync(path.join(root, STATE_FILE), 'utf8'));
  assert.equal(fs.readFileSync(state.backupPath, 'utf8'), preMigration);
  assert.equal(fs.readFileSync(oldBackup, 'utf8'), preMigration);
  assert.deepEqual(rig.backups(), [path.basename(oldBackup)]);
  assert.equal(state.status, 'complete');
  assert.equal(state.backupPath, oldBackup);
  assert.deepEqual(logs.map(entry => entry.code), ['migrated']);
});

test('a first run that does not touch the roster still backs it up byte for byte and reports the backup', (t) => {
  const root = temporaryRoot(t);
  const rig = roster(t, root, [seat(root, 'companion', { companion: true }), seat(root, 'architect')]);

  const logs = migrateWorkspaceCompanion({ agentsFile: rig.agentsFile, now: () => new Date('2026-11-27T10:00:00Z') });

  assert.equal(rig.textNow(), rig.text);
  const backup = path.join(root, 'agents.2026-11-27T10-00-00-000Z.陪伴开关迁移前.json');
  assert.deepEqual(rig.backups().map(name => fs.readFileSync(path.join(root, name), 'utf8')), [rig.text]);
  assert.equal(fs.existsSync(backup), true);
  const state = JSON.parse(fs.readFileSync(path.join(root, STATE_FILE), 'utf8'));
  assert.equal(state.status, 'complete');
  assert.equal(state.backupPath, backup);
  assert.equal(state.sourceHash, digest(rig.text));
  assert.equal(logs.at(-1).level, 'info');
  assert.equal(logs.at(-1).backupPath, backup);
});

test('a reused backup whose recorded hash is stale updates the state before the roster write lands', (t) => {
  const root = temporaryRoot(t);
  const rig = roster(t, root, [seat(root, 'companion')]);
  const oldBackup = path.join(root, 'agents.2026-11-27T10-00-00-000Z.陪伴开关迁移前.json');
  fs.writeFileSync(oldBackup, rig.text);
  fs.writeFileSync(path.join(root, STATE_FILE), `${JSON.stringify({
    version: VERSION, status: 'preparing', backupPath: oldBackup, sourceHash: digest('stale'),
  }, null, 2)}\n`);
  const renames = [];
  const watching = {
    ...fs,
    renameSync(temp, target) {
      renames.push(path.basename(temp));
      return fs.renameSync(temp, target);
    },
  };

  const logs = migrateWorkspaceCompanion({ agentsFile: rig.agentsFile, fileSystem: watching, now: () => new Date('2026-11-27T11:00:00Z') });

  const state = JSON.parse(fs.readFileSync(path.join(root, STATE_FILE), 'utf8'));
  assert.equal(state.status, 'complete');
  assert.equal(state.backupPath, oldBackup);
  assert.equal(state.sourceHash, digest(rig.text));
  assert.equal(rig.read().workspaces[0].companion, true);
  const stateWrite = renames.findIndex(name => name.includes(STATE_FILE));
  const rosterWrite = renames.findIndex(name => name.startsWith('.agents.json.'));
  assert.ok(stateWrite >= 0 && rosterWrite >= 0 && stateWrite < rosterWrite);
  assert.equal(logs.at(-1).level, 'info');
  assert.equal(logs.at(-1).backupPath, oldBackup);
});

test('a run whose pre-migration backup is gone says so and does not relabel the migrated roster', (t) => {
  const root = temporaryRoot(t);
  const rig = roster(t, root, [seat(root, 'companion', { companion: true })]);
  const migratedText = rig.text;
  const oldBackup = path.join(root, 'agents.2026-11-27T10-00-00-000Z.陪伴开关迁移前.json');
  fs.writeFileSync(path.join(root, STATE_FILE), `${JSON.stringify({
    version: VERSION, status: 'preparing', backupPath: oldBackup, sourceHash: digest('gone'),
  }, null, 2)}\n`);

  const logs = migrateWorkspaceCompanion({ agentsFile: rig.agentsFile, now: () => new Date('2026-11-27T11:00:00Z') });

  assert.deepEqual(logs.map(entry => entry.code), ['migrated']);
  assert.equal(logs[0].level, 'warn');
  assert.equal(logs[0].backupPath, undefined);
  assert.equal(rig.textNow(), migratedText);
  assert.deepEqual(rig.backups(), []);
  assert.equal(JSON.parse(fs.readFileSync(path.join(root, STATE_FILE), 'utf8')).status, 'complete');
});

test('a new install ships exactly the companion workspace switched on, and migration leaves the roster untouched', (t) => {
  const root = temporaryRoot(t);
  const agentsFile = path.join(root, 'agents.json');

  prepareFactorySeats(root, agentsFile);
  const written = JSON.parse(fs.readFileSync(agentsFile, 'utf8'));
  assert.deepEqual(written.workspaces.map(row => row.id),
    ['companion']);
  assert.deepEqual(written.workspaces.map(row => row.companion), [true]);
  const shipped = fs.readFileSync(agentsFile, 'utf8');

  runStartupMigrations({ agentsFile });

  assert.equal(fs.readFileSync(agentsFile, 'utf8'), shipped);
});

async function listedUnder(t, rows) {
  const root = temporaryRoot(t);
  const workspaces = rows.map(([id, extra = {}]) => seat(root, id, extra));
  const app = await boot(t, [], {}, { workspaces, agents: [] });
  return Object.fromEntries((await app.call('GET', '/api/workspaces')).body.workspaces.map(row => [row.id, row]));
}

test('the listed switch answers strictly true, and the new-window handoff mode comes from the workspace', async (t) => {
  const listed = await listedUnder(t, [
    ['companion', { companion: true }], ['architect'], ['lover', { companion: 'yes' }],
  ]);

  assert.deepEqual([listed.companion.companion, listed.architect.companion, listed.lover.companion],
    [true, false, false]);
  assert.deepEqual([listed.companion.defaultCompactKind, listed.architect.defaultCompactKind,
    listed.lover.defaultCompactKind], ['work-companion', 'work', 'work']);
});

test('the relay setting follows the switch instead of the workspace id', async (t) => {
  const root = temporaryRoot(t);
  const app = await boot(t, [], {}, {
    workspaces: [seat(root, 'companion', { companion: false }), seat(root, 'lover', { companion: true })],
    agents: [],
  });

  const listed = Object.fromEntries((await app.call('GET', '/api/workspaces')).body.workspaces.map(row => [row.id, row]));
  assert.equal(Object.hasOwn(listed.companion, 'conversationRelay'), false);
  assert.deepEqual(listed.lover.conversationRelay, { enabled: true, content: 'messages' });

  const set = await app.call('PATCH', '/api/workspaces/lover', { conversationRelay: { enabled: false } });
  assert.equal(set.status, 200);
  assert.deepEqual(set.body.workspace.conversationRelay, { enabled: false, content: 'messages' });
  const refused = await app.call('PATCH', '/api/workspaces/companion', { conversationRelay: { enabled: true } });
  assert.equal(refused.status, 400);
  assert.equal(refused.body.error, '只有陪伴工作区能设对话接力。');
});

test('a workspace that is not there answers 404 even when the patch carries a relay', async (t) => {
  const root = temporaryRoot(t);
  const app = await boot(t, [], {}, { workspaces: [seat(root, 'companion', { companion: true })], agents: [] });

  const missing = await app.call('PATCH', '/api/workspaces/ghost', { conversationRelay: { enabled: true } });

  assert.equal(missing.status, 404);
  assert.equal(missing.body.error, '没有这个工作区。');
});

test('a hand-written window without a handoff mode reads the new default from its workspace', (t) => {
  const root = temporaryRoot(t);
  const agentsFile = path.join(root, 'agents.json');
  fs.writeFileSync(agentsFile, `${JSON.stringify({
    workspaces: [seat(root, 'companion', { companion: true }), seat(root, 'desk')],
    agents: [
      { id: 'companion-main', displayName: 'Companion', workspace: 'companion', transport: 'local', runner: 'claude' },
      { id: 'companion-side', displayName: 'Companion side', workspace: 'companion', transport: 'local',
        runner: 'claude', side: { parent: 'companion-main', branch: 'topic', parentThread: 'topic' } },
      { id: 'desk-main', displayName: 'Desk', workspace: 'desk', transport: 'local', runner: 'claude' },
    ],
  }, null, 2)}\n`);

  const loaded = load({ agentsFile, root });

  assert.deepEqual(loaded.agents.map(agent => [agent.id, agent.compactKind]),
    [['companion-main', 'work-companion'], ['companion-side', 'work'], ['desk-main', 'work']]);
});