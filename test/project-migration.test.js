const test = require('node:test');
const cleanupDirs = [];
test.after(() => {
  for (const dir of cleanupDirs) fs.rmSync(dir, { recursive: true, force: true });
});

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { open } = require('../src/db');
const ProjectDocuments = require('../src/lib/project-documents');
const MachineIdentity = require('../src/lib/machine-identity');
const { createProjectRegistry } = require('../src/lib/project-registry');
const { mergeProjects, prepareProjects } = require('../src/lib/project-migration');
const { createMapItemsStore } = require('../src/lib/map-items');
const { ensure: ensureMetadata } = require('../src/lib/schema-metadata');

const MACHINE = '123e4567-e89b-42d3-a456-426614174000';

function root(t, name) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), `mousecrew-${name}-`));
  cleanupDirs.push(directory);
  return directory;
}

function snapshot(store) {
  const projects = store.db.prepare('SELECT id,name,prefix,folder FROM projects ORDER BY id').all();
  const orders = store.db.prepare('SELECT id,project_id FROM work_orders ORDER BY id').all();
  const threads = store.db.prepare('SELECT name,project FROM threads ORDER BY name').all();
  const maps = store.db.prepare('SELECT id,project FROM map_items ORDER BY id').all();
  return { projects, orders, threads, maps };
}

test('old configured projects and project folders merge once without moving attached work', t => {
  const directory = root(t, 'project-merge');
  const store = open(path.join(directory, 'mousecrew.db'));
  t.after(() => store.close());
  const legacyRepo = path.join(directory, 'legacy-repo');
  fs.mkdirSync(legacyRepo);
  execFileSync('git', ['-C', legacyRepo, 'init', '-q', '-b', 'main']);
  store.db.exec('ALTER TABLE projects ADD COLUMN repo TEXT');
  store.db.prepare('INSERT INTO projects (id,name,prefix,repo) VALUES (?,?,?,?)')
    .run('alpha', 'Alpha Project', 'ALP', legacyRepo);
  store.db.prepare('INSERT INTO projects (id,name,prefix) VALUES (?,?,?)').run('docs', 'Documentation', 'DOC');
  ensureMetadata(store.db);
  store.order.create.run({
    id: 'ALP-001', project_id: 'alpha', title: 'old order', description: null,
    status: 'draft', assignee: null, repo: null, created_by: 'old', timeline: '[]',
  });
  store.thread.create.run('old thread', 'owner', 'discussing', 'public', 'main', '', '', null, '', '', null, '');
  store.db.prepare("UPDATE threads SET project='alpha',kind='main' WHERE name='old thread'").run();

  const documents = new ProjectDocuments({ projectsDir: path.join(directory, 'projects') });
  t.after(() => documents.detach());
  for (const folder of ['Alpha Project', 'docs', 'Loose Folder']) {
    documents.ensureProjectFolder(folder);
  }
  const registry = createProjectRegistry({
    store,
    documents,
    machineIdentity: new MachineIdentity({ directory, idFactory: () => MACHINE }),
    idFactory: (() => { let id = 0; return () => `new-${++id}`; })(),
  });
  const maps = createMapItemsStore({ store, config: registry });
  maps.add({ project: 'alpha', text: 'old map item' });
  const before = snapshot(store);
  const logs = [];
  const configured = [
    { id: 'alpha', name: 'Configured Alpha', prefix: 'ZZZ' },
    { id: 'docs', name: 'Documentation', prefix: 'DOC' },
  ];

  mergeProjects({ registry, documents, configured, log: line => logs.push(line) });
  const afterFirst = snapshot(store);
  assert.equal(afterFirst.projects.length, before.projects.length + 1);
  assert.deepEqual(afterFirst.orders, before.orders);
  assert.deepEqual(afterFirst.threads, before.threads);
  assert.deepEqual(afterFirst.maps, before.maps);
  assert.equal(registry.find('alpha').folder, 'Alpha Project');
  assert.deepEqual(registry.present(registry.find('alpha')).repos, [fs.realpathSync(legacyRepo)]);
  assert.equal(store.db.prepare('PRAGMA table_info(projects)').all().some(column => column.name === 'repo'), false);
  assert.equal(registry.find('docs').folder, 'docs');
  assert.equal(registry.records(true).find(row => row.folder === 'Loose Folder').name, 'Loose Folder');
  assert.ok(logs.some(line => line.includes('以库为准')));

  mergeProjects({ registry, documents, configured, log: line => logs.push(line) });
  assert.deepEqual(snapshot(store), afterFirst);
});

test('她那版起后台不往本机名册补登项目根下的文件夹，通用版和成员机照旧补', t => {
  const prepare = (homeBridge, directory) => {
    const store = open(path.join(directory, 'mousecrew.db'));
    t.after(() => store.close());
    const prepared = prepareProjects({
      store,
      dataDir: directory,
      projectsDir: path.join(directory, 'projects'),
      configured: [],
      log: () => {},
      ...(homeBridge === undefined ? {} : { homeBridge }),
    });
    return { ...prepared, store, count: () => store.db.prepare('SELECT COUNT(*) AS n FROM projects').get().n };
  };

  const selfUse = root(t, 'project-adopt-self');
  const first = prepare({}, selfUse);
  t.after(() => first.documents.detach());
  first.documents.ensureProjectFolder('她建的');
  fs.writeFileSync(path.join(selfUse, 'projects', '她建的', 'note.md'), '# note');
  const second = prepare({}, selfUse);
  t.after(() => second.documents.detach());
  assert.equal(second.count(), 0, '她那版的项目名册只有服务器那一份');
  assert.equal(fs.readFileSync(path.join(selfUse, 'projects', '她建的', 'note.md'), 'utf8'), '# note');

  const generic = root(t, 'project-adopt-generic');
  const third = prepare(undefined, generic);
  t.after(() => third.documents.detach());
  third.documents.ensureProjectFolder('留下的');
  const fourth = prepare(undefined, generic);
  t.after(() => fourth.documents.detach());
  assert.equal(fourth.count(), 1, '通用版照旧补登');
  assert.equal(fourth.registry.records(true)[0].folder, '留下的');

  const member = root(t, 'project-adopt-member');
  const fifth = prepare({ kind: 'mousecrew' }, member);
  t.after(() => fifth.documents.detach());
  fifth.documents.ensureProjectFolder('家那台建的');
  const sixth = prepare({ kind: 'mousecrew' }, member);
  t.after(() => sixth.documents.detach());
  assert.equal(sixth.count(), 1, '成员机照旧补登');
});

test('startup merge gives every active and archived legacy project a stable folder', t => {
  const directory = root(t, 'project-missing-folders');
  const store = open(path.join(directory, 'mousecrew.db'));
  t.after(() => store.close());
  const documents = new ProjectDocuments({ projectsDir: path.join(directory, 'projects') });
  t.after(() => documents.detach());
  documents.ensureProjectFolder('Conflict Project');
  const registry = createProjectRegistry({
    store,
    documents,
    machineIdentity: new MachineIdentity({ directory, idFactory: () => MACHINE }),
  });
  const insert = store.db.prepare(`INSERT INTO projects (id,name,prefix,folder,archived_at)
    VALUES (?,?,?,?,?)`);
  insert.run('holder', 'Folder Holder', 'HLD', 'Conflict Project', null);
  insert.run('old', 'Old Project', 'OLD', null, null);
  insert.run('archived', 'Archived Project', 'ARC', null, '2026-10-01T00:00:00.000Z');
  insert.run('conflict', 'Conflict Project', 'CON', null, '2026-10-01T00:00:00.000Z');
  const configured = [{ id: 'old', name: 'Old Project', prefix: 'OLD' }];

  mergeProjects({ registry, documents, configured });

  assert.equal(registry.find('old').folder, 'Old Project');
  assert.equal(registry.find('archived').folder, 'Archived Project');
  assert.equal(registry.find('conflict').folder, 'Conflict Project-conflict');
  assert.ok(registry.find('archived').archived_at);
  assert.deepEqual(documents.listProjects().map(project => project.name), [
    'Archived Project', 'Conflict Project', 'Conflict Project-conflict', 'Old Project',
  ]);
  const afterFirst = registry.records(true).map(project => ({ ...project }));
  mergeProjects({ registry, documents, configured });
  assert.deepEqual(registry.records(true).map(project => ({ ...project })), afterFirst);
});

test('startup merge preserves the project id after a 60-character folder collision', t => {
  const directory = root(t, 'project-long-folder-conflict');
  const store = open(path.join(directory, 'mousecrew.db'));
  t.after(() => store.close());
  const documents = new ProjectDocuments({ projectsDir: path.join(directory, 'projects') });
  t.after(() => documents.detach());
  const name = 'A'.repeat(60);
  documents.ensureProjectFolder(name);
  const registry = createProjectRegistry({
    store,
    documents,
    machineIdentity: new MachineIdentity({ directory, idFactory: () => MACHINE }),
  });
  store.db.prepare('INSERT INTO projects (id,name,prefix,folder) VALUES (?,?,?,?)')
    .run('holder', 'Folder Holder', 'HLD', name);
  store.db.prepare('INSERT INTO projects (id,name,prefix) VALUES (?,?,?)')
    .run('long-old', name, 'LNG');

  mergeProjects({ registry, documents });

  assert.equal(registry.find('long-old').folder, `${name}-long-old`);
  assert.deepEqual(documents.listProjects().map(project => project.name), [name, `${name}-long-old`]);
});

test('startup merge rolls back when both folder names for an unbound project are occupied', t => {
  const directory = root(t, 'project-folder-conflict');
  const store = open(path.join(directory, 'mousecrew.db'));
  t.after(() => store.close());
  const documents = new ProjectDocuments({ projectsDir: path.join(directory, 'projects') });
  t.after(() => documents.detach());
  documents.ensureProjectFolder('Old Project');
  documents.ensureProjectFolder('Old Project-old');
  const registry = createProjectRegistry({
    store,
    documents,
    machineIdentity: new MachineIdentity({ directory, idFactory: () => MACHINE }),
  });
  store.db.prepare('INSERT INTO projects (id,name,prefix,folder) VALUES (?,?,?,?)')
    .run('holder', 'Folder Holder', 'HLD', 'Old Project');
  store.db.prepare('INSERT INTO projects (id,name,prefix) VALUES (?,?,?)')
    .run('old', 'Old Project', 'OLD');
  const before = registry.records(true).map(project => ({ ...project }));

  assert.throws(() => mergeProjects({ registry, documents }), /Old Project-old.*occupied/);
  assert.deepEqual(registry.records(true).map(project => ({ ...project })), before);
  assert.deepEqual(documents.listProjects().map(project => project.name), ['Old Project', 'Old Project-old']);
});

test('prepareProjects creates the default project only when the roster is completely empty', t => {
  const directory = root(t, 'project-default');
  const workspaceRoot = path.join(directory, 'workspaces');
  const store = open(path.join(directory, 'mousecrew.db'));
  t.after(() => store.close());
  const prepare = (overrides = {}) => prepareProjects({
    store,
    dataDir: directory,
    projectsDir: path.join(directory, 'projects'),
    configured: [],
    publishChange: () => {},
    log: () => {},
    ...overrides,
  });

  const empty = prepare();
  t.after(() => empty.documents.detach());
  assert.equal(empty.registry.records(true).length, 0);

  const disabled = prepare({ workspaceRoot, homeBridge: {} });
  t.after(() => disabled.documents.detach());
  assert.equal(disabled.registry.records(true).length, 0);

  const first = prepare({ workspaceRoot });
  t.after(() => first.documents.detach());
  const records = first.registry.records(true);
  assert.equal(records.length, 1);
  assert.deepEqual(
    { name: records[0].name, prefix: records[0].prefix, folder: records[0].folder },
    { name: '日常', prefix: 'DAILY', folder: '日常' },
  );
  assert.ok(fs.existsSync(path.join(directory, 'projects', '日常')));

  const again = prepare({ workspaceRoot });
  t.after(() => again.documents.detach());
  assert.equal(again.registry.records(true).length, 1);

  first.registry.setArchived(records[0].id, true);
  const logsAfterArchive = [];
  const afterArchive = prepare({ workspaceRoot, log: line => logsAfterArchive.push(line) });
  t.after(() => afterArchive.documents.detach());
  assert.equal(afterArchive.registry.records(true).length, 1);
  assert.deepEqual(logsAfterArchive, [], 'archiving the default must not trigger another create');

  const occupied = root(t, 'project-default-occupied');
  const occupiedStore = open(path.join(occupied, 'mousecrew.db'));
  t.after(() => occupiedStore.close());
  const occupiedPrepared = prepareProjects({
    store: occupiedStore,
    dataDir: occupied,
    projectsDir: path.join(occupied, 'projects'),
    configured: [{ id: 'old', name: 'Old Project', prefix: 'OLD' }],
    publishChange: () => {},
    log: () => {},
    workspaceRoot: path.join(occupied, 'workspaces'),
  });
  t.after(() => occupiedPrepared.documents.detach());
  assert.equal(occupiedPrepared.registry.records(true).some(row => row.name === '日常'), false);
});

test('prepareProjects logs a failed default project and keeps the registry usable', t => {
  const directory = root(t, 'project-default-fail');
  const store = open(path.join(directory, 'mousecrew.db'));
  t.after(() => store.close());
  store.db.exec(`CREATE TRIGGER reject_default_project BEFORE INSERT ON projects
    WHEN NEW.name = '日常' BEGIN SELECT RAISE(ABORT, 'default project rejected'); END`);
  const logs = [];

  const prepared = prepareProjects({
    store,
    dataDir: directory,
    projectsDir: path.join(directory, 'projects'),
    configured: [],
    publishChange: () => {},
    log: line => logs.push(line),
    workspaceRoot: path.join(directory, 'workspaces'),
  });
  t.after(() => prepared.documents.detach());

  assert.equal(prepared.registry.records(true).length, 0);
  assert.ok(logs.some(line => line.includes('默认项目没建成') && line.includes('default project rejected')));
  assert.equal(prepared.registry.create({ name: 'After Failure', prefix: 'AFT' }).name, 'After Failure');
});

test('a failed startup merge rolls back the database and new folders while returning a usable registry', t => {
  const directory = root(t, 'project-merge-fail');
  const store = open(path.join(directory, 'mousecrew.db'));
  t.after(() => store.close());
  store.db.exec(`CREATE TRIGGER reject_second_project BEFORE INSERT ON projects
    WHEN NEW.id = 'two' BEGIN SELECT RAISE(ABORT, 'second project rejected'); END`);
  const logs = [];
  const prepared = prepareProjects({
    store,
    dataDir: directory,
    projectsDir: path.join(directory, 'projects'),
    configured: [
      { id: 'one', name: 'One Project', prefix: 'ONE' },
      { id: 'two', name: 'Two Project', prefix: 'TWO' },
    ],
    publishChange: () => {},
    log: line => logs.push(line),
  });
  t.after(() => prepared.documents.detach());

  assert.deepEqual(prepared.registry.records(true), []);
  assert.deepEqual(prepared.documents.listProjects(), []);
  assert.ok(logs.some(line => line.includes('合并失败') && line.includes('second project rejected')));
  assert.equal(prepared.registry.create({ name: 'After Failure', prefix: 'AFT' }).name, 'After Failure');
});
