'use strict';

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const crypto = require('node:crypto');
const os = require('node:os');
const path = require('node:path');
const {
  migrateWorkspaceIdentity, STATE_FILE,
} = require('../src/lib/workspace-identity-migration');
const { STATE_FILE: AVATAR_STATE_FILE } = require('../src/lib/workspace-avatar-migration');

function fixture(t, roster) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mousecrew-workspace-identity-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const agentsFile = path.join(dir, 'agents.json');
  const raw = `${JSON.stringify(roster, null, 2)}\n`;
  fs.writeFileSync(agentsFile, raw);
  return { dir, agentsFile, raw };
}

function backupFiles(dir) {
  return fs.readdirSync(dir).filter(name => name.endsWith('.迁移前.json'));
}

test('workspace identity migration matches the nine-workspace 5+1+1+2 roster shape without changing window rows', (t) => {
  const workspaces = Array.from({ length: 9 }, (_, index) => ({
    id: `seat-${index}`, displayName: `Seat ${index}`, workDir: `/tmp/seat-${index}`,
  }));
  const agents = [];
  for (const [index, sideCount] of [4, 1, 4, 4, 4].entries()) {
    agents.push({ id: `main-${index}`, displayName: `显示鼠${index}`, workspace: `seat-${index}`, transport: 'local',
      homeIdentity: { id: `mouse-${index}`, aliases: [`别名${index}`] } });
    for (let side = 0; side < sideCount; side++) agents.push({
      id: `side-${index}-${side}`, workspace: `seat-${index}`, transport: 'local',
      side: { parent: `main-${index}`, branch: `branch-${index}-${side}`, parentThread: 'main', collected: false },
      homeIdentity: { id: `mouse-${index}-s${index}${side}000000`, aliases: [`鼠${index} · branch ${side}`] },
    });
  }
  agents.push(
    { id: 'ordinary-identified', displayName: '显示鼠5', workspace: 'seat-5', transport: 'local',
      homeIdentity: { id: 'mouse-5', aliases: ['别名5'] } },
    { id: 'ordinary-peer', workspace: 'seat-5', transport: 'local' },
    { id: 'ordinary-plain-a', workspace: 'seat-6', transport: 'local' },
    { id: 'ordinary-plain-b', workspace: 'seat-6', transport: 'local' },
  );
  const before = { version: 1, workspaces, agents };
  const { dir, agentsFile, raw } = fixture(t, before);

  const logs = migrateWorkspaceIdentity({ agentsFile, now: () => new Date('2026-10-27T01:02:03.004Z') });
  const after = JSON.parse(fs.readFileSync(agentsFile, 'utf8'));
  assert.deepEqual(after.agents, agents);
  assert.deepEqual(after.workspaces.map(workspace => workspace.homeIdentity || null), [
    ...Array.from({ length: 6 }, (_, index) => ({
      id: `mouse-${index}`, name: `显示鼠${index}`, aliases: [`别名${index}`],
    })),
    null, null, null,
  ]);
  assert.deepEqual(after.workspaces.map(workspace => workspace.mouseName || null), [
    ...Array.from({ length: 6 }, (_, index) => `显示鼠${index}`),
    null, null, null,
  ]);
  assert.equal(fs.readFileSync(path.join(dir, backupFiles(dir)[0]), 'utf8'), raw);
  assert.equal(logs[0].code, 'migrated');
  assert.equal(JSON.parse(fs.readFileSync(path.join(dir, STATE_FILE), 'utf8')).status, 'complete');
});

test('a completed workspace identity migration is byte-stable and makes no second backup', (t) => {
  const { dir, agentsFile } = fixture(t, {
    workspaces: [{ id: 'desk', displayName: 'Desk', workDir: '/tmp/desk' }],
    agents: [{ id: 'main', workspace: 'desk', homeIdentity: { id: 'mouse', aliases: ['鼠'] } }],
  });
  migrateWorkspaceIdentity({ agentsFile });
  const once = fs.readFileSync(agentsFile);
  const backups = backupFiles(dir);
  assert.deepEqual(migrateWorkspaceIdentity({ agentsFile }), []);
  assert.deepEqual(fs.readFileSync(agentsFile), once);
  assert.deepEqual(backupFiles(dir), backups);
});

test('complete is terminal even if a later settings change clears the workspace identity', (t) => {
  const { dir, agentsFile } = fixture(t, {
    workspaces: [{ id: 'desk', displayName: 'Desk' }],
    agents: [{ id: 'main', displayName: 'Mouse', workspace: 'desk',
      homeIdentity: { id: 'mouse', aliases: ['鼠'] } }],
  });
  migrateWorkspaceIdentity({ agentsFile });
  const changed = JSON.parse(fs.readFileSync(agentsFile, 'utf8'));
  changed.workspaces[0].homeIdentity = null;
  fs.writeFileSync(agentsFile, `${JSON.stringify(changed, null, 2)}\n`);
  const backups = backupFiles(dir);

  assert.deepEqual(migrateWorkspaceIdentity({ agentsFile }), []);
  assert.equal(JSON.parse(fs.readFileSync(agentsFile, 'utf8')).workspaces[0].homeIdentity, null);
  assert.deepEqual(backupFiles(dir), backups);
});

test('a prepared half-migration resumes missing workspaces using the original backup', (t) => {
  const { dir, agentsFile, raw } = fixture(t, {
    workspaces: [
      { id: 'one', displayName: 'One', homeIdentity: { id: 'one-mouse', aliases: ['一'] } },
      { id: 'two', displayName: 'Two' },
    ],
    agents: [
      { id: 'one-main', workspace: 'one', homeIdentity: { id: 'one-mouse', aliases: ['一'] } },
      { id: 'two-main', workspace: 'two', homeIdentity: { id: 'two-mouse', aliases: ['二'] } },
    ],
  });
  const original = JSON.parse(raw);
  delete original.workspaces[0].homeIdentity;
  const originalRaw = `${JSON.stringify(original, null, 2)}\n`;
  const backupPath = path.join(dir, 'agents.original.迁移前.json');
  fs.writeFileSync(backupPath, originalRaw);
  fs.writeFileSync(path.join(dir, STATE_FILE), JSON.stringify({
    version: 1, status: 'prepared', backupPath,
    sourceHash: crypto.createHash('sha256').update(originalRaw).digest('hex'),
  }));

  assert.equal(migrateWorkspaceIdentity({ agentsFile })[0].code, 'migrated');
  const after = JSON.parse(fs.readFileSync(agentsFile, 'utf8'));
  assert.deepEqual(after.workspaces[0].homeIdentity, { id: 'one-mouse', name: 'one-main', aliases: ['一'] });
  assert.equal(after.workspaces[0].mouseName, 'one-main');
  assert.deepEqual(after.workspaces[1].homeIdentity, { id: 'two-mouse', name: 'two-main', aliases: ['二'] });
  assert.equal(after.workspaces[1].mouseName, 'two-main');
  assert.deepEqual(backupFiles(dir), ['agents.original.迁移前.json']);
  assert.equal(fs.readFileSync(backupPath, 'utf8'), originalRaw);
});

test('a prepared migration whose roster is already complete still reports the completed migration', (t) => {
  const { dir, agentsFile } = fixture(t, {
    workspaces: [{ id: 'desk', displayName: 'Desk',
      homeIdentity: { id: 'mouse', name: 'Mouse', aliases: ['鼠'] } }],
    agents: [{ id: 'main', displayName: 'Mouse', workspace: 'desk',
      homeIdentity: { id: 'mouse', aliases: ['鼠'] } }],
  });
  const backupPath = path.join(dir, 'agents.original.迁移前.json');
  const original = 'original roster bytes\n';
  fs.writeFileSync(backupPath, original);
  fs.writeFileSync(path.join(dir, STATE_FILE), JSON.stringify({
    version: 1, status: 'prepared', backupPath,
    sourceHash: crypto.createHash('sha256').update(original).digest('hex'),
  }));

  const logs = migrateWorkspaceIdentity({ agentsFile });
  assert.equal(logs[0].code, 'migrated');
  assert.equal(logs[0].backupPath, backupPath);
  assert.equal(JSON.parse(fs.readFileSync(path.join(dir, STATE_FILE), 'utf8')).status, 'complete');
});

test('a partial backup write leaves the roster byte-identical and the next start repairs it', (t) => {
  const { dir, agentsFile, raw } = fixture(t, {
    workspaces: [{ id: 'desk', displayName: 'Desk' }],
    agents: [{ id: 'main', workspace: 'desk', homeIdentity: { id: 'mouse', aliases: ['鼠'] } }],
  });
  const fileSystem = {
    ...fs,
    writeFileSync(target, content, options) {
      if (String(target).includes('.迁移前.json.') && String(target).endsWith('.tmp')) {
        fs.writeFileSync(target, String(content).slice(0, 13), options);
        throw new Error('disk full');
      }
      return fs.writeFileSync(target, content, options);
    },
  };
  const logs = migrateWorkspaceIdentity({ agentsFile, fileSystem });
  assert.equal(logs[0].code, 'backup_failed');
  assert.equal(fs.readFileSync(agentsFile, 'utf8'), raw);
  assert.equal(JSON.parse(fs.readFileSync(path.join(dir, STATE_FILE), 'utf8')).status, 'preparing');
  assert.deepEqual(backupFiles(dir), []);

  assert.equal(migrateWorkspaceIdentity({ agentsFile })[0].code, 'migrated');
  assert.equal(fs.readFileSync(path.join(dir, backupFiles(dir)[0]), 'utf8'), raw);
  assert.equal(JSON.parse(fs.readFileSync(path.join(dir, STATE_FILE), 'utf8')).status, 'complete');
});

test('a prepared partial final backup is atomically replaced before migration', (t) => {
  const { dir, agentsFile, raw } = fixture(t, {
    workspaces: [{ id: 'desk', displayName: 'Desk' }],
    agents: [{ id: 'main', workspace: 'desk', homeIdentity: { id: 'mouse', aliases: ['鼠'] } }],
  });
  const backupPath = path.join(dir, 'agents.retry.迁移前.json');
  fs.writeFileSync(backupPath, raw.slice(0, 13));
  fs.writeFileSync(path.join(dir, STATE_FILE), JSON.stringify({
    version: 1, status: 'preparing', backupPath,
    sourceHash: crypto.createHash('sha256').update(raw).digest('hex'),
  }));

  assert.equal(migrateWorkspaceIdentity({ agentsFile })[0].code, 'migrated');
  assert.equal(fs.readFileSync(backupPath, 'utf8'), raw);
  assert.equal(JSON.parse(fs.readFileSync(path.join(dir, STATE_FILE), 'utf8')).status, 'complete');
});

test('a roster changed after backup is left untouched for manual recovery', (t) => {
  const { dir, agentsFile, raw } = fixture(t, {
    workspaces: [{ id: 'desk', displayName: 'Desk' }],
    agents: [{ id: 'main', workspace: 'desk', homeIdentity: { id: 'mouse', aliases: ['鼠'] } }],
  });
  const backupPath = path.join(dir, 'agents.original.迁移前.json');
  fs.writeFileSync(backupPath, raw);
  fs.writeFileSync(path.join(dir, STATE_FILE), JSON.stringify({
    version: 1, status: 'prepared', backupPath,
    sourceHash: crypto.createHash('sha256').update(raw).digest('hex'),
  }));
  const changed = JSON.parse(raw);
  changed.agents.push({ id: 'later', workspace: 'desk', transport: 'terminal' });
  const changedRaw = `${JSON.stringify(changed, null, 2)}\n`;
  fs.writeFileSync(agentsFile, changedRaw);

  assert.equal(migrateWorkspaceIdentity({ agentsFile })[0].code, 'roster_changed');
  assert.equal(fs.readFileSync(agentsFile, 'utf8'), changedRaw);
  assert.equal(fs.readFileSync(backupPath, 'utf8'), raw);
});

test('ambiguous or duplicate legacy identities are not guessed', (t) => {
  const ambiguous = fixture(t, {
    workspaces: [{ id: 'desk', displayName: 'Desk' }],
    agents: [
      { id: 'one', workspace: 'desk', homeIdentity: { id: 'one', aliases: ['一'] } },
      { id: 'two', workspace: 'desk', homeIdentity: { id: 'two', aliases: ['二'] } },
    ],
  });
  assert.equal(migrateWorkspaceIdentity({ agentsFile: ambiguous.agentsFile })[0].code, 'ambiguous_workspace');
  assert.equal(fs.readFileSync(ambiguous.agentsFile, 'utf8'), ambiguous.raw);

  const duplicate = fixture(t, {
    workspaces: [{ id: 'one' }, { id: 'two' }],
    agents: [
      { id: 'one-main', workspace: 'one', homeIdentity: { id: 'same', aliases: ['一'] } },
      { id: 'two-main', workspace: 'two', homeIdentity: { id: 'same', aliases: ['二'] } },
    ],
  });
  assert.equal(migrateWorkspaceIdentity({ agentsFile: duplicate.agentsFile })[0].code, 'duplicate_identity');
  assert.equal(fs.readFileSync(duplicate.agentsFile, 'utf8'), duplicate.raw);

  const duplicateAlias = fixture(t, {
    workspaces: [{ id: 'three' }, { id: 'four' }],
    agents: [
      { id: 'three-main', workspace: 'three', homeIdentity: { id: 'three', aliases: ['同名'] } },
      { id: 'four-main', workspace: 'four', homeIdentity: { id: 'four', aliases: ['同名'] } },
    ],
  });
  assert.equal(migrateWorkspaceIdentity({ agentsFile: duplicateAlias.agentsFile })[0].code, 'duplicate_identity');
  assert.equal(fs.readFileSync(duplicateAlias.agentsFile, 'utf8'), duplicateAlias.raw);
});

// The migration runs only at backend start. config.load() reads the
// roster and never writes to it — a failed command must not rewrite it either.

function dirSnapshot(dir) {
  const entries = {};
  for (const name of fs.readdirSync(dir).sort()) {
    const full = path.join(dir, name);
    if (!fs.lstatSync(full).isFile()) continue;
    entries[name] = crypto.createHash('sha256').update(fs.readFileSync(full)).digest('hex');
  }
  return entries;
}

function loadableFixture(t, agents) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mousecrew-load-readonly-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const workDir = path.join(dir, 'wd');
  fs.mkdirSync(workDir);
  const agentsFile = path.join(dir, 'agents.json');
  fs.writeFileSync(agentsFile, `${JSON.stringify({
    version: 1,
    workspaces: [{ id: 'desk', displayName: 'Desk', workDir }],
    agents,
  }, null, 2)}\n`);
  return { dir, agentsFile, workDir };
}

test('config.load() on an unmigrated roster reads it and writes nothing', (t) => {
  const { load } = require('../src/config');
  const { dir, agentsFile } = loadableFixture(t,
    [{ id: 'main', workspace: 'desk', transport: 'local',
      homeIdentity: { id: 'mouse-one', aliases: ['一只'] } }]);
  const before = dirSnapshot(dir);

  const loaded = load({ root: dir, agentsFile });
  assert.equal(loaded.startupLogs, undefined, 'load() no longer returns migration logs');
  assert.equal(loaded.agents[0].homeIdentity.id, 'mouse-one',
    'the pre-363 shape still reads: the window keeps its own identity');
  assert.equal(loaded.agents[0].mouseName, 'Desk',
    'workspace identity is empty until the backend migrates; the name falls back to the workspace name');
  assert.deepEqual(dirSnapshot(dir), before,
    'agents.json, no backup, no done-marker — the directory is byte-identical');
});

test('config.load() on a roster that fails validation writes nothing either', (t) => {
  const { load } = require('../src/config');
  const { dir, agentsFile } = loadableFixture(t,
    [{ id: 'main', workspace: 'desk', transport: 'local', runner: 'pi',
      homeIdentity: { id: 'mouse-one', aliases: ['一只'] } }]);
  const before = dirSnapshot(dir);

  assert.throws(() => load({ root: dir, agentsFile }), /agent roster is invalid/);
  assert.deepEqual(dirSnapshot(dir), before,
    'a rejected load must not have migrated or written a backup first');
});

test('loadForStart runs the migration once, as part of backend start', (t) => {
  const { loadForStart } = require('../src/server');
  const { dir, agentsFile } = loadableFixture(t,
    [{ id: 'main', workspace: 'desk', transport: 'local',
      homeIdentity: { id: 'mouse-one', aliases: ['一只'] } }]);
  const raw = fs.readFileSync(agentsFile, 'utf8');
  const workspaceRoot = path.join(dir, 'wsroot');

  const first = loadForStart({ root: dir, agentsFile, workspaceRoot }, null);
  assert.deepEqual(first.agents[0].workspaceIdentity, { id: 'mouse-one', name: 'main', aliases: ['一只'] });
  assert.equal(first.agents[0].mouseName, 'main');
  assert.equal(backupFiles(dir).length, 1);
  assert.equal(fs.readFileSync(path.join(dir, backupFiles(dir)[0]), 'utf8'), raw);
  assert.equal(JSON.parse(fs.readFileSync(path.join(dir, STATE_FILE), 'utf8')).status, 'complete');
  assert.equal(JSON.parse(fs.readFileSync(path.join(dir, AVATAR_STATE_FILE), 'utf8'))
    .completed.desk.sourceWindow, null);
  assert.ok(first.seatsWarnings.some(
    w => w.kind === 'workspace-identity-migration' && w.code === 'migrated'),
    'the identity migration lands in seatsWarnings for build() to book');
  assert.ok(first.seatsWarnings.some(
    w => w.kind === 'workspace-avatar-migration' && w.code === 'migrated'),
    'the avatar migration uses the same startup entry');

  const afterFirst = dirSnapshot(dir);
  const second = loadForStart({ root: dir, agentsFile, workspaceRoot }, null);
  assert.ok(!second.seatsWarnings.some(w => w.kind?.endsWith('-migration')),
    'the second start does not log either migration again');
  assert.deepEqual(dirSnapshot(dir), afterFirst, 'the second start writes nothing to the roster');
});
