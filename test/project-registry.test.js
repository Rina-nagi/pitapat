const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { open } = require('../src/db');
const ProjectDocuments = require('../src/lib/project-documents');
const MachineIdentity = require('../src/lib/machine-identity');
const { createProjectRegistry } = require('../src/lib/project-registry');

const MACHINE = '123e4567-e89b-42d3-a456-426614174000';

function harness(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mousecrew-project-registry-'));
  const store = open(path.join(root, 'mousecrew.db'));
  const documents = new ProjectDocuments({ projectsDir: path.join(root, 'projects') });
  let nextId = 0;
  const registry = createProjectRegistry({
    store,
    documents,
    machineIdentity: new MachineIdentity({ directory: root, idFactory: () => MACHINE }),
    idFactory: () => `project-${++nextId}`,
  });
  t.after(() => {
    documents.detach();
    store.close();
    fs.rmSync(root, { recursive: true, force: true });
  });
  return { root, store, documents, registry };
}

function state(h) {
  return {
    rows: h.registry.records(true).map(row => ({ ...row })),
    folders: h.documents.listProjects().map(row => row.name),
  };
}

function rejectedWithoutChange(h, action, code) {
  const before = state(h);
  assert.throws(action, error => code === undefined || error.code === code);
  assert.deepEqual(state(h), before);
}

function git(directory, ...args) {
  return execFileSync('git', ['-C', directory, ...args], { encoding: 'utf8' }).trim();
}

test('prefix suggestion is read-only and shares the project gate allocation', t => {
  const h = harness(t);
  for (const name of ['中文', '另一个', 'Alpha Beta', 'Alpha Build', '  A/B  ', 'Alpha Beta Charlie Delta Echo', 'Alpha Bravo Cedar Drift Elm']) {
    const before = state(h);
    const prefix = h.registry.suggestPrefix(name);
    assert.deepEqual(state(h), before);
    assert.equal(h.registry.create({ name }).prefix, prefix);
  }
  for (const name of ['', ' ', undefined]) assert.throws(() => h.registry.suggestPrefix(name), error => error.statusCode === 400);
});

test('the project gate cleans names, allocates prefixes, and keeps rename separate from folders', t => {
  const h = harness(t);
  const english = h.registry.create({ name: '  Alpha/Beta  ' });
  assert.deepEqual({ name: english.name, prefix: english.prefix, folder: english.folder }, {
    name: 'Alpha-Beta', prefix: 'AB', folder: 'Alpha-Beta',
  });
  assert.equal(h.registry.create({ name: '中文项目' }).prefix, 'PJ');
  assert.equal(h.registry.create({ name: '另一个中文项目' }).prefix, 'PJA');
  assert.equal(h.registry.create({ name: 'Alpha Build' }).prefix, 'ABA');
  assert.equal(h.registry.create({ name: 'Alpha Beta Charlie Delta Echo' }).prefix, 'ABCDE');
  assert.equal(h.registry.create({ name: 'Alpha Bravo Cedar Drift Elm' }).prefix, 'ABCDA');

  const renamed = h.registry.update(english.id, { name: 'Renamed Project', description: 'about' });
  assert.equal(renamed.name, 'Renamed Project');
  assert.equal(renamed.folder, 'Alpha-Beta');
  assert.equal(renamed.description, 'about');
});

test('the project gate rejects every invalid input without leaving database rows or folders', t => {
  const h = harness(t);
  const first = h.registry.create({ name: 'First Project', prefix: 'FST', folder: 'shared' });

  rejectedWithoutChange(h, () => h.registry.create({ name: 'first project', prefix: 'ONE' }), 'name_taken');
  let duplicatePrefix;
  try { h.registry.create({ name: 'Second Project', prefix: 'FST' }); } catch (error) { duplicatePrefix = error; }
  assert.equal(duplicatePrefix.code, 'prefix_taken');
  assert.match(duplicatePrefix.suggestion, /^[A-Z]{2,5}$/);
  assert.deepEqual(state(h).rows.map(row => row.id), [first.id]);
  rejectedWithoutChange(h, () => h.registry.create({ name: 'Second Project', prefix: 'bad' }), 'invalid_prefix');
  rejectedWithoutChange(h, () => h.registry.create({ name: 'Second Project', prefix: 'SEC', folder: 'shared' }), 'folder_taken');
  rejectedWithoutChange(h, () => h.registry.create({
    name: 'Second Project', prefix: 'SEC', repo: path.join(h.root, 'missing'),
  }), 'invalid_repo');
  rejectedWithoutChange(h, () => h.registry.create({ name: 'Second Project', prefix: 'SEC', repo: h.root }), 'invalid_repo');

  h.store.db.exec(`CREATE TRIGGER reject_project BEFORE INSERT ON projects
    WHEN NEW.name = 'Reject Me' BEGIN SELECT RAISE(ABORT, 'fixture reject'); END`);
  rejectedWithoutChange(h, () => h.registry.create({ name: 'Reject Me', prefix: 'REJ' }), undefined);
});

test('repository paths are stored under the machine id and linked worktrees fold to the main worktree', t => {
  const h = harness(t);
  const main = path.join(h.root, 'main');
  const worktree = path.join(h.root, 'worktree');
  fs.mkdirSync(main);
  git(main, 'init', '-q', '-b', 'main');
  git(main, 'config', 'user.email', 'test@example.com');
  git(main, 'config', 'user.name', 'test');
  fs.writeFileSync(path.join(main, 'one.txt'), 'one');
  git(main, 'add', '.');
  git(main, 'commit', '-q', '-m', 'one');
  git(main, 'worktree', 'add', '-q', '-b', 'feature', worktree);
  const nested = path.join(worktree, 'nested');
  fs.mkdirSync(nested);

  const project = h.registry.create({ name: 'Repository Project', prefix: 'REP' });
  h.registry.addRepo(project.id, nested);
  assert.deepEqual(h.registry.present(project).repos, [fs.realpathSync(main)]);
  assert.deepEqual(h.registry.attachedRepos(), [fs.realpathSync(main)]);
  assert.equal(fs.readFileSync(path.join(h.root, 'machine-id'), 'utf8').trim(), MACHINE);
  h.registry.removeRepo(project.id, worktree);
  assert.deepEqual(h.registry.present(h.registry.find(project.id)).repos, []);
  h.registry.addRepo(project.id, worktree);
  assert.deepEqual(h.registry.present(h.registry.find(project.id)).repos, [fs.realpathSync(main)]);
});

test('an archived project rejects repository attachment before inspecting the repository', t => {
  const h = harness(t);
  const project = h.registry.create({ name: 'Archived Repository', prefix: 'ARC' });
  h.registry.setArchived(project.id, true);

  assert.throws(
    () => h.registry.addRepo(project.id, path.join(h.root, 'missing')),
    error => error.statusCode === 409 && error.code === 'project_archived',
  );
  assert.equal(h.store.db.prepare('SELECT COUNT(*) n FROM project_repos').get().n, 0);
});

test('attached repository reads fail closed even when the project registry is empty', t => {
  const h = harness(t);
  fs.writeFileSync(path.join(h.root, 'machine-id'), 'not-a-machine-id\n');
  assert.equal(h.registry.attachedRepos(), null);
  assert.deepEqual(h.registry.records(true), []);
});

test('a moved repository can be detached by its saved path', t => {
  const h = harness(t);
  const repo = path.join(h.root, 'repo');
  const moved = path.join(h.root, 'repo-moved');
  fs.mkdirSync(repo);
  git(repo, 'init', '-q', '-b', 'main');
  const project = h.registry.create({ name: 'Movable Repository', prefix: 'MOV', repo });
  const saved = h.registry.present(project).repos[0];
  fs.renameSync(repo, moved);

  h.registry.removeRepo(project.id, saved);

  assert.deepEqual(h.registry.present(h.registry.find(project.id)).repos, []);
  assert.equal(h.store.db.prepare('SELECT COUNT(*) n FROM project_repos').get().n, 0);
});

test('archive hides projects, permits name and prefix reuse, and refuses a conflicting restore', t => {
  const h = harness(t);
  const old = h.registry.create({ name: 'Shared Name', prefix: 'OLD', folder: 'old-folder' });
  h.registry.setArchived(old.id, true);
  const current = h.registry.create({ name: 'Shared Name', prefix: 'OLD', folder: 'new-folder' });

  assert.deepEqual(h.registry.list(false).map(row => row.id), [current.id]);
  assert.deepEqual(h.registry.list(true).map(row => row.id), [old.id, current.id]);
  assert.throws(() => h.registry.setArchived(old.id, false), error => error.code === 'name_taken');

  const prefixOld = h.registry.create({ name: 'Prefix Old', prefix: 'PRE', folder: 'prefix-old' });
  h.registry.setArchived(prefixOld.id, true);
  h.registry.create({ name: 'Prefix New', prefix: 'PRE', folder: 'prefix-new' });
  assert.throws(() => h.registry.setArchived(prefixOld.id, false), error => error.code === 'prefix_taken');
});

test('prefix allocation reports exhaustion after every PJ candidate through five letters is occupied', t => {
  const h = harness(t);
  const insert = h.store.db.prepare('INSERT INTO projects (id, name, prefix) VALUES (?, ?, ?)');
  const suffix = value => {
    let number = value;
    let text = '';
    do {
      text = String.fromCharCode(65 + (number % 26)) + text;
      number = Math.floor(number / 26) - 1;
    } while (number >= 0);
    return text;
  };
  h.store.transaction(() => {
    insert.run('seed-pj', 'seed-pj', 'PJ');
    let id = 0;
    for (let number = 0; ; number += 1) {
      const tail = suffix(number);
      if (tail.length > 3) break;
      insert.run(`seed-${++id}`, `seed-${id}`, `PJ${tail}`);
    }
  })();

  rejectedWithoutChange(h, () => h.registry.create({ name: '中文' }), 'prefix_unavailable');
});

test('device-like project names get an underscore so the folder stays usable everywhere', t => {
  const h = harness(t);
  for (const [name, folder] of [['COM0', '_COM0'], ['LPT0', '_LPT0'], ['COM\u00b9', '_COM\u00b9'],
    ['LPT\u00b3', '_LPT\u00b3'], ['CONIN$', '_CONIN$'], ['CONOUT$', '_CONOUT$'],
    ['nul', '_nul'], ['COM1.md', '_COM1.md']]) {
    assert.equal(h.registry.create({ name }).folder, folder, name);
  }
  assert.equal(h.registry.create({ name: 'COM10' }).folder, 'COM10');
  assert.equal(h.registry.create({ name: 'console' }).folder, 'console');
});
