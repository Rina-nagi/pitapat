const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { open } = require('../src/db');
const ProjectDocuments = require('../src/lib/project-documents');
const MachineIdentity = require('../src/lib/machine-identity');
const { createProjectRegistry } = require('../src/lib/project-registry');
const maps = require('../src/lib/map-items');

const MACHINE = '123e4567-e89b-42d3-a456-426614174000';

function harness(t, name) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), `mousecrew-map-${name}-`));
  const store = open(path.join(root, 'mousecrew.db'));
  const documents = new ProjectDocuments({ projectsDir: path.join(root, 'projects') });
  const registry = createProjectRegistry({
    store,
    documents,
    machineIdentity: new MachineIdentity({ directory: root, idFactory: () => MACHINE }),
  });
  t.after(() => {
    documents.detach();
    store.close();
    fs.rmSync(root, { recursive: true, force: true });
  });
  return { store, registry, map: maps.createMapItemsStore({ store, config: registry }) };
}

test('map items build a tree and progress counts leaves', t => {
  const h = harness(t, 'tree');
  h.registry.create({ id: 'm273', name: 'M273', prefix: 'MAP' });
  const parent = h.map.add({ project: 'm273', text: 'parent' });
  h.map.add({ project: 'm273', parent_id: parent.id, text: 'leaf' });
  const tree = h.map.tree('m273', []);
  assert.equal(tree.progress.total, 1);
  assert.equal(tree.items[0].children.length, 1);
});

test('map item with multiple attached threads is done only when all finish', t => {
  const h = harness(t, 'many');
  h.registry.create({ id: 'm273', name: 'M273', prefix: 'MAP' });
  const item = h.map.add({ project: 'm273', text: 'shared' });
  const tree = h.map.tree('m273', [
    { name: 'a', map_item: item.id, status: 'done' },
    { name: 'b', map_item: item.id, status: 'discussing' },
  ]);
  assert.equal(tree.items[0].done, false);
});

test('map item stores keep database ownership per factory instance', t => {
  const a = harness(t, 'a');
  const b = harness(t, 'b');
  a.registry.create({ id: 'm273', name: 'M273', prefix: 'MAP' });
  b.registry.create({ id: 'm273', name: 'M273', prefix: 'MAP' });
  a.map.add({ project: 'm273', text: 'only-a' });
  assert.equal(a.map.tree('m273', []).items.length, 1);
  assert.equal(b.map.tree('m273', []).items.length, 0);
});

test('map projects come from the database registry, not startup configuration', t => {
  const h = harness(t, 'source');
  h.registry.create({ id: 'historical', name: 'Historical', prefix: 'OLD' });
  h.map.add({ project: 'historical', text: 'registry project' });
  assert.equal(h.map.tree('historical', []).items.length, 1);
  h.registry.setArchived('historical', true);
  assert.throws(
    () => h.map.add({ project: 'historical', text: 'archived project' }),
    /没有.*这个项目/,
  );
});

test('shared map tree attaches live main-thread progress for routes and generation', t => {
  const h = harness(t, 'shared-progress');
  h.registry.create({ id: 'm273', name: 'M273', prefix: 'MAP' });
  const item = h.map.add({ project: 'm273', text: 'shared' });
  require('../src/lib/schema-metadata').ensure(h.store.db);
  h.store.db.prepare(`INSERT INTO threads (name, owner, status, goal, next, prev, project, kind, map_item)
    VALUES ('main', 'owner', 'done', '', '', NULL, 'm273', 'main', ?)`).run(item.id);
  const tree = maps.mapTreeWithProgress({
    store: h.store, maps: h.map, project: 'm273', isCancelClose: () => false,
  });
  assert.equal(tree.items[0].done, true);
  assert.deepEqual(tree.items[0].threads[0].progress, { done: 0, total: 0, current_idx: null });
});
