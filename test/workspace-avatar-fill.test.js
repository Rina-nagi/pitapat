'use strict';

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { loadForStart } = require('../src/server');
const { fillMissingWorkspaceAvatars } = require('../src/lib/workspace-avatar-pick');
const workspaceAvatarPath = require('../src/lib/workspace-avatar-path');
const windowAvatarPath = require('../kit/windowAvatarPath');

const LIBRARY_DIR = path.join(__dirname, '..', 'kit', 'workspace-avatars');
const LIBRARY_NAMES = [
  'mouse-01.png', 'mouse-02.png', 'mouse-03.png', 'mouse-04.png',
  'mouse-05.png', 'mouse-06.png', 'mouse-07.png', 'mouse-08.png',
];
const picture = name => fs.readFileSync(path.join(LIBRARY_DIR, name));
const libraryNameOf = bytes => LIBRARY_NAMES.find(name => picture(name).equals(bytes)) || null;

function temporaryRoot(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'workspace-avatar-fill-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return root;
}

function writeRoster(root, workspaces, agents = []) {
  const agentsFile = path.join(root, 'data', 'agents.json');
  fs.mkdirSync(path.dirname(agentsFile), { recursive: true });
  fs.writeFileSync(agentsFile, `${JSON.stringify({ workspaces, agents }, null, 2)}\n`);
  return agentsFile;
}

function folder(root, name, avatar = null) {
  const dir = path.join(root, name);
  fs.mkdirSync(dir, { recursive: true });
  if (avatar) {
    fs.mkdirSync(path.join(dir, '.mousecrew'));
    fs.writeFileSync(workspaceAvatarPath(dir), avatar);
  }
  return dir;
}

function markAvatarMigrationDone(agentsFile, ids) {
  const completed = Object.fromEntries(ids.map(id => [id, { at: '2026-11-01T00:00:00.000Z', sourceWindow: null }]));
  fs.writeFileSync(path.join(path.dirname(agentsFile), 'workspace-avatar-migration-v1.json'),
    JSON.stringify({ version: 1, completed }));
}

function fillLogs(logs) {
  return logs.filter(log => log.kind === 'workspace-avatar-fill');
}

function start(root, agentsFile) {
  return loadForStart({ root: path.dirname(agentsFile), agentsFile, workspaceRoot: path.join(root, 'mousecrew') }, null);
}

function linkKinds() {
  return process.platform === 'win32' ? ['dir', 'junction'] : ['dir'];
}

function makeLink(kind, target, at) {
  try {
    fs.symlinkSync(target, at, kind);
    return true;
  } catch (error) {
    if (process.platform === 'win32' && (error.code === 'EPERM' || error.code === 'EACCES')) return false;
    throw error;
  }
}

test('a fresh home whose only workspace is the factory Companion gets a library avatar on first start', (t) => {
  const root = temporaryRoot(t);
  const agentsFile = path.join(root, 'data', 'agents.json');
  fs.mkdirSync(path.dirname(agentsFile), { recursive: true });

  const { seatsWarnings } = start(root, agentsFile);

  const roster = JSON.parse(fs.readFileSync(agentsFile, 'utf8'));
  const companion = roster.workspaces.find(workspace => workspace.id === 'companion');
  assert.ok(companion, 'the factory roster lists Companion');
  assert.ok(libraryNameOf(fs.readFileSync(workspaceAvatarPath(companion.workDir))),
    'Companion now holds one of the library pictures');
  const filled = fillLogs(seatsWarnings);
  assert.deepEqual(filled.map(log => [log.level, log.code]), [['info', 'filled']]);
  assert.match(filled[0].at, /^\d{4}-\d{2}-\d{2}T/, 'the start log carries its time like the other startup lines');
});

test('an upgraded roster whose avatar migration already ran still gets the missing avatar', (t) => {
  const root = temporaryRoot(t);
  const workDir = folder(root, 'backend');
  const agentsFile = writeRoster(root, [{ id: 'backend', displayName: 'backend', workDir }],
    [{ id: 'main', workspace: 'backend', transport: 'local' }]);
  markAvatarMigrationDone(agentsFile, ['backend']);

  start(root, agentsFile);

  assert.ok(libraryNameOf(fs.readFileSync(workspaceAvatarPath(workDir))));
});

test('an avatar.png that is already there is left byte for byte, and a second start writes nothing', (t) => {
  const root = temporaryRoot(t);
  const library = folder(root, 'library', picture('mouse-03.png'));
  const own = folder(root, 'own', Buffer.from('the user picked this'));
  const fresh = folder(root, 'fresh');
  const workspaces = [
    { id: 'library', displayName: 'library', workDir: library },
    { id: 'own', displayName: 'own', workDir: own },
    { id: 'fresh', displayName: 'fresh', workDir: fresh },
  ];

  const first = fillMissingWorkspaceAvatars({ workspaces });

  assert.ok(picture('mouse-03.png').equals(fs.readFileSync(workspaceAvatarPath(library))));
  assert.equal(fs.readFileSync(workspaceAvatarPath(own), 'utf8'), 'the user picked this');
  assert.deepEqual(first.map(log => [log.level, log.code]), [['info', 'filled']]);
  assert.match(first[0].text, /1/);
  const filled = fs.readFileSync(workspaceAvatarPath(fresh));
  const before = [library, own, fresh].map(dir => fs.readdirSync(path.join(dir, '.mousecrew')).sort());

  const second = fillMissingWorkspaceAvatars({ workspaces });

  assert.deepEqual(second, [], 'a workspace that already has its avatar is not logged');
  assert.deepEqual(fs.readFileSync(workspaceAvatarPath(fresh)), filled);
  assert.deepEqual([library, own, fresh].map(dir => fs.readdirSync(path.join(dir, '.mousecrew')).sort()), before);
});

test('two workspaces filled in the same start get two different pictures', (t) => {
  const root = temporaryRoot(t);
  const first = folder(root, 'first');
  const second = folder(root, 'second');
  const workspaces = [
    { id: 'first', displayName: 'first', workDir: first },
    { id: 'second', displayName: 'second', workDir: second },
  ];

  const logs = fillMissingWorkspaceAvatars({ workspaces });

  const one = libraryNameOf(fs.readFileSync(workspaceAvatarPath(first)));
  const two = libraryNameOf(fs.readFileSync(workspaceAvatarPath(second)));
  assert.ok(one && two);
  assert.notEqual(one, two);
  assert.deepEqual(logs.map(log => [log.level, log.code]), [['info', 'filled']]);
  assert.match(logs[0].text, /2/);
});

test('a workspace whose folder is gone gets no avatar and its folder is not created', (t) => {
  const root = temporaryRoot(t);
  const missing = path.join(root, 'gone', 'workspace');
  const present = folder(root, 'present');
  const workspaces = [
    { id: 'gone', displayName: 'gone', workDir: missing },
    { id: 'present', displayName: 'present', workDir: present },
  ];

  const logs = fillMissingWorkspaceAvatars({ workspaces });

  assert.equal(fs.existsSync(path.join(root, 'gone')), false, 'the missing workspace folder was not created');
  assert.ok(libraryNameOf(fs.readFileSync(workspaceAvatarPath(present))), 'the other workspace is still filled');
  const warned = logs.filter(log => log.level === 'warn');
  assert.equal(warned.length, 1);
  assert.equal(warned[0].code, 'not_written');
  assert.match(warned[0].text, /gone/);
});

test('a workspace path that is a file, not a folder, is left alone', (t) => {
  const root = temporaryRoot(t);
  const file = path.join(root, 'not-a-folder');
  fs.writeFileSync(file, 'plain file');
  const workspaces = [{ id: 'file', displayName: 'file', workDir: file }];

  const logs = fillMissingWorkspaceAvatars({ workspaces });

  assert.equal(fs.readFileSync(file, 'utf8'), 'plain file');
  assert.deepEqual(logs.map(log => [log.level, log.code]), [['warn', 'not_written']]);
});

test('a workspace whose .mousecrew is a link gets nothing written through it, and the others still fill', (t) => {
  for (const kind of linkKinds()) {
    const root = temporaryRoot(t);
    const linked = folder(root, 'linked');
    const outside = folder(root, 'outside');
    if (!makeLink(kind, outside, path.join(linked, '.mousecrew'))) {
      t.diagnostic('this account cannot create a directory link');
      continue;
    }
    const plain = folder(root, 'plain');
    const workspaces = [
      { id: 'linked', displayName: 'linked', workDir: linked },
      { id: 'plain', displayName: 'plain', workDir: plain },
    ];

    const logs = fillMissingWorkspaceAvatars({ workspaces });

    assert.deepEqual(fs.readdirSync(outside), []);
    assert.ok(libraryNameOf(fs.readFileSync(workspaceAvatarPath(plain))));
    assert.deepEqual(logs.filter(log => log.level === 'warn').map(log => log.code), ['not_written']);
  }
});

test('a write that fails for one workspace only warns, and the next workspace is still filled', (t) => {
  const root = temporaryRoot(t);
  const full = folder(root, 'full');
  const fine = folder(root, 'fine');
  const workspaces = [
    { id: 'full', displayName: 'full', workDir: full },
    { id: 'fine', displayName: 'fine', workDir: fine },
  ];
  const fsImpl = {
    ...fs,
    writeFileSync(at, bytes, options) {
      if (path.dirname(String(at)) === path.join(full, '.mousecrew') && String(at).includes('avatar.png')) {
        throw Object.assign(new Error('ENOSPC'), { code: 'ENOSPC' });
      }
      return fs.writeFileSync(at, bytes, options);
    },
  };

  const logs = fillMissingWorkspaceAvatars({ workspaces, fs: fsImpl });

  assert.equal(fs.existsSync(workspaceAvatarPath(full)), false);
  assert.ok(libraryNameOf(fs.readFileSync(workspaceAvatarPath(fine))));
  assert.deepEqual(logs.map(log => [log.level, log.code]), [['warn', 'not_written'], ['info', 'filled']]);
});

test("an old main-window avatar wins: the avatar migration runs before the fill", (t) => {
  const root = temporaryRoot(t);
  const workDir = folder(root, 'desk');
  const old = Buffer.from('the old window avatar');
  fs.mkdirSync(path.dirname(windowAvatarPath(workDir, 'main')), { recursive: true });
  fs.writeFileSync(windowAvatarPath(workDir, 'main'), old);
  const agentsFile = writeRoster(root, [{ id: 'desk', displayName: 'desk', workDir }],
    [{ id: 'main', workspace: 'desk', transport: 'local' }]);

  const { seatsWarnings } = start(root, agentsFile);

  assert.deepEqual(fs.readFileSync(workspaceAvatarPath(workDir)), old);
  assert.deepEqual(fillLogs(seatsWarnings), []);
});

test('a workDir written with ~ is filled under the home folder and counted as holding its picture', (t) => {
  const root = temporaryRoot(t);
  const homeDir = folder(root, 'home');
  const held = LIBRARY_NAMES.slice(0, 7).map((name, index) => {
    folder(homeDir, `held-${index}`, picture(name));
    return { id: `held-${index}`, displayName: `held-${index}`, workDir: `~/held-${index}` };
  });
  const fresh = folder(homeDir, 'fresh');
  const workspaces = [...held, { id: 'fresh', displayName: 'fresh', workDir: '~/fresh' }];
  t.mock.method(Math, 'random', () => 0);

  const logs = fillMissingWorkspaceAvatars({ workspaces, homeDir });

  assert.equal(libraryNameOf(fs.readFileSync(workspaceAvatarPath(fresh))), LIBRARY_NAMES[7],
    'the seven pictures held under ~ are counted, so the only unheld one is drawn');
  assert.deepEqual(logs.map(log => [log.level, log.code]), [['info', 'filled']]);
});

test('a roster the config check refuses gets no avatar written, not even for its valid workspaces', (t) => {
  const root = temporaryRoot(t);
  const nameless = folder(root, 'nameless');
  const named = folder(root, 'named');
  const agentsFile = writeRoster(root, [
    { id: 'nameless', workDir: nameless },
    { id: 'named', displayName: 'named', workDir: named },
  ], [{ id: 'main', workspace: 'named', transport: 'local' }]);

  assert.throws(() => start(root, agentsFile), /workspace "nameless": displayName must be a non-empty string/);

  assert.equal(fs.existsSync(workspaceAvatarPath(nameless)), false, 'the workspace the check refused got no avatar');
  const listed = JSON.parse(fs.readFileSync(agentsFile, 'utf8')).workspaces;
  assert.deepEqual(listed.filter(workspace => fs.existsSync(workspaceAvatarPath(workspace.workDir))).map(workspace => workspace.id), [],
    'a start that was refused wrote no avatar anywhere');
});
