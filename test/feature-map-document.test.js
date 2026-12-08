const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const express = require('express');
const { open } = require('../src/db');
const ProjectDocuments = require('../src/lib/project-documents');
const MachineIdentity = require('../src/lib/machine-identity');
const { createProjectRegistry } = require('../src/lib/project-registry');
const { createFeatureMapDocument, HEADER } = require('../src/lib/feature-map-document');
const { createProjectDocumentsRouter } = require('../src/routes/project-documents');
const { isCancelClose } = require('../src/lib/order-state-machine');
const perms = require('./permission-fixture');

const MACHINE = '123e4567-e89b-42d3-a456-426614174000';

function harness(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mousecrew-feature-map-'));
  const store = open(path.join(root, 'mousecrew.db'));
  const documents = new ProjectDocuments({ projectsDir: path.join(root, 'projects') });
  const registry = createProjectRegistry({
    store, documents,
    machineIdentity: new MachineIdentity({ directory: root, idFactory: () => MACHINE }),
  });
  registry.create({ id: 'p1', name: 'Demo', folder: 'Demo', prefix: 'DM' });
  const logs = [];
  const generator = createFeatureMapDocument({
    store, registry, documents, isCancelClose,
    now: () => new Date('2026-10-24T01:02:03.000Z'),
    log: error => logs.push(error.message),
  });
  t.after(() => {
    documents.detach();
    store.close();
    fs.rmSync(root, { recursive: true, force: true });
  });
  return { root, store, documents, registry, generator, logs };
}

function addThread(h, name, item, status) {
  require('../src/lib/schema-metadata').ensure(h.store.db);
  h.store.db.prepare(`INSERT INTO threads (name, owner, status, goal, next, prev, project, kind, map_item)
    VALUES (?, 'owner', ?, '', '', NULL, 'p1', 'main', ?)`).run(name, status, item.id);
}

function target(h) {
  return path.join(h.documents.root, 'Demo', 'feature-map.md');
}

test('generated Markdown keeps hierarchy and completion, and only real changes rewrite it', t => {
  const h = harness(t);
  const maps = require('../src/lib/map-items').createMapItemsStore({ store: h.store, config: h.registry });
  const parent = maps.add({ project: 'p1', text: '大类' });
  const child = maps.add({ project: 'p1', parent_id: parent.id, text: '小类' });
  const doneItem = maps.add({ project: 'p1', text: '已完成独立项' });
  addThread(h, 'doing-line', child, 'building');
  addThread(h, 'done-line', doneItem, 'done');
  const expected = `${HEADER}\n\n- ⬜ 大类\n  - ⬜ 小类\n- ✅ 已完成独立项\n`;
  assert.equal(h.generator.generate('Demo').written, true);
  assert.equal(fs.readFileSync(target(h), 'utf8'), expected);

  let document = h.documents.readDocument('Demo', 'feature-map.md');
  h.documents.confirmDocument('Demo', 'feature-map.md', document.contentHash);
  const confirmedAt = h.documents.readDocument('Demo', 'feature-map.md').confirmation.confirmedAt;
  const firstMtime = fs.statSync(target(h)).mtimeMs;
  assert.equal(h.generator.generate('Demo').reason, 'unchanged');
  assert.equal(fs.statSync(target(h)).mtimeMs, firstMtime);
  document = h.documents.readDocument('Demo', 'feature-map.md');
  assert.equal(document.confirmation.state, 'current');

  maps.edit({ id: child.id, text: '小类改名' });
  h.store.db.prepare('UPDATE threads SET status=? WHERE name=?').run('done', 'doing-line');
  assert.equal(h.generator.generate('Demo').written, true);
  assert.equal(fs.readFileSync(target(h), 'utf8'), `${HEADER}\n\n- ✅ 大类\n  - ✅ 小类改名\n- ✅ 已完成独立项\n`);
  document = h.documents.readDocument('Demo', 'feature-map.md');
  assert.equal(document.confirmation.state, 'changed');
  assert.equal(document.confirmation.confirmedAt, confirmedAt);
});

test('an empty map neither creates nor renames anything', t => {
  const h = harness(t);
  const file = target(h);
  fs.writeFileSync(file, '# 手写旧版\n');
  assert.equal(h.generator.generate('Demo').reason, 'empty-map');
  assert.equal(fs.readFileSync(file, 'utf8'), '# 手写旧版\n');
  assert.deepEqual(fs.readdirSync(path.dirname(file)).filter(name => name.startsWith('feature-map-旧版')), []);
});

test('a handwritten map is preserved in the first free backup name', t => {
  const h = harness(t);
  const maps = require('../src/lib/map-items').createMapItemsStore({ store: h.store, config: h.registry });
  maps.add({ project: 'p1', text: '新地图' });
  fs.writeFileSync(target(h), '# 我的手写地图\n');
  const baseBackup = path.join(h.documents.root, 'Demo', 'feature-map-旧版.md');
  fs.writeFileSync(baseBackup, '已有备份');
  const result = h.generator.generate('Demo');
  const datedBackup = path.join(h.documents.root, 'Demo', 'feature-map-旧版-2026-10-24.md');
  assert.equal(result.backup, datedBackup);
  assert.equal(fs.readFileSync(datedBackup, 'utf8'), '# 我的手写地图\n');
  assert.equal(fs.readFileSync(baseBackup, 'utf8'), '已有备份');
  assert.equal(fs.readFileSync(target(h), 'utf8'), `${HEADER}\n\n- ⬜ 新地图\n`);
});

test('a write failure is logged and other documents remain readable', t => {
  const h = harness(t);
  const maps = require('../src/lib/map-items').createMapItemsStore({ store: h.store, config: h.registry });
  maps.add({ project: 'p1', text: '新地图' });
  const dir = path.join(h.documents.root, 'Demo');
  fs.writeFileSync(path.join(dir, 'notes.md'), '# 其他文档');
  perms.restrict(dir, 0o500);
  try {
    assert.ok(h.generator.generate('Demo').error);
    assert.equal(h.documents.readDocument('Demo', 'notes.md').markdown, '# 其他文档');
    assert.equal(h.logs.length, 1);
  } finally {
    perms.allow(dir, 0o700);
  }
});

test('home-bridge project-tree reads leave the local handwritten copy byte-identical', async t => {
  const h = harness(t);
  fs.writeFileSync(target(h), '# 自用版手写副本\n');
  const before = fs.readFileSync(target(h));
  const app = express();
  app.use(createProjectDocumentsRouter({
    projects: h.documents, registry: h.registry, store: h.store, isCancelClose, homeBridge: {},
    requireToken: (_req, _res, next) => next(),
  }));
  const server = http.createServer(app);
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(async () => {
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
  });
  const base = `http://127.0.0.1:${server.address().port}`;
  const read = await fetch(`${base}/api/project-tree/projects/Demo/documents/feature-map.md`).then(res => res.json());
  assert.equal(read.document.markdown, '# 自用版手写副本\n');
  assert.deepEqual(fs.readFileSync(target(h)), before);
  assert.deepEqual(fs.readdirSync(path.dirname(target(h))).filter(name => name.startsWith('feature-map-旧版')), []);
});

test('project document routes generate only on reading the feature map', async t => {
  const h = harness(t);
  const maps = require('../src/lib/map-items').createMapItemsStore({ store: h.store, config: h.registry });
  maps.add({ project: 'p1', text: '路由地图' });
  const app = express();
  app.use(createProjectDocumentsRouter({
    projects: h.documents, registry: h.registry, store: h.store, isCancelClose,
    requireToken: (_req, _res, next) => next(),
  }));
  const server = http.createServer(app);
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(async () => {
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
  });
  const base = `http://127.0.0.1:${server.address().port}`;
  const removed = await fetch(`${base}/api/project-tree/projects/Demo/documents`);
  assert.equal(removed.status, 404);
  assert.equal(fs.existsSync(target(h)), false);
  const read = await fetch(`${base}/api/project-tree/projects/Demo/documents/feature-map.md`).then(res => res.json());
  assert.equal(read.document.markdown, `${HEADER}\n\n- ⬜ 路由地图\n`);
});

test('a generated file is rewritten in place when the map changes, never renamed to a backup', t => {
  const h = harness(t);
  const maps = require('../src/lib/map-items').createMapItemsStore({ store: h.store, config: h.registry });
  maps.add({ project: 'p1', text: '第一版' });
  assert.equal(h.generator.generate('Demo').written, true);
  const file = target(h);
  assert.match(fs.readFileSync(file, 'utf8'), /- ⬜ 第一版/);

  maps.add({ project: 'p1', text: '第二版' });
  const again = h.generator.generate('Demo');
  assert.equal(again.written, true);
  assert.equal(again.backup, null, 'a generated map is overwritten, not backed up');
  assert.deepEqual(
    fs.readdirSync(path.dirname(file)).filter(name => name.startsWith('feature-map-旧版')),
    [],
  );
  assert.equal(fs.readFileSync(file, 'utf8'), `${HEADER}\n\n- ⬜ 第一版\n- ⬜ 第二版\n`);
});

test('when renaming a handwritten map but writing the generated file fails, the original is restored', t => {
  const h = harness(t);
  const maps = require('../src/lib/map-items').createMapItemsStore({ store: h.store, config: h.registry });
  maps.add({ project: 'p1', text: '新地图' });
  const file = target(h);
  fs.writeFileSync(file, '# 我的手写地图\n');
  const realWrite = fs.writeFileSync;
  fs.writeFileSync = (file, ...rest) => {
    if (file === target(h)) throw Object.assign(new Error('denied'), { code: 'EACCES' });
    return realWrite(file, ...rest);
  };
  try {
    const result = h.generator.generate('Demo');
    assert.ok(result.error, 'the failed write surfaces as an error');
    assert.equal(fs.readFileSync(file, 'utf8'), '# 我的手写地图\n',
      'the handwritten original is moved back to feature-map.md');
  } finally {
    fs.writeFileSync = realWrite;
  }
  assert.deepEqual(
    fs.readdirSync(path.dirname(file)).filter(name => name.startsWith('feature-map-旧版')),
    [],
    'no leftover backup stays next to the restored original',
  );
  assert.equal(h.logs.length, 1);
});

test('reading feature-map.md directly generates it without listing documents first', async t => {
  const h = harness(t);
  const maps = require('../src/lib/map-items').createMapItemsStore({ store: h.store, config: h.registry });
  maps.add({ project: 'p1', text: '直读生成' });
  const app = express();
  app.use(createProjectDocumentsRouter({
    projects: h.documents, registry: h.registry, store: h.store, isCancelClose,
    requireToken: (_req, _res, next) => next(),
  }));
  const server = http.createServer(app);
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(async () => {
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
  });
  const base = `http://127.0.0.1:${server.address().port}`;
  assert.equal(fs.existsSync(target(h)), false, 'nothing generated before any route runs');
  const read = await fetch(`${base}/api/project-tree/projects/Demo/documents/feature-map.md`)
    .then(res => res.json());
  assert.equal(read.document.markdown, `${HEADER}\n\n- ⬜ 直读生成\n`);
});
