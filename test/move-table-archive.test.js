'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { temporaryRoot } = require('./server-cli-fixture.cjs');
const { open } = require('../src/db');
const MoveTableArchive = require('../src/lib/MoveTableArchive');
const BoardMoveTables = require('../src/lib/BoardMoveTables');
const { createMapItemsStore } = require('../src/lib/map-items');
const { createThreadAsks } = require('../src/lib/thread-asks');
const { createProjectRegistry } = require('../src/lib/project-registry');

const boards = Object.keys(BoardMoveTables);

function boot(file) {
  const store = open(file);
  createMapItemsStore({ store, config: {} });
  createThreadAsks({ store });
  createProjectRegistry({ store });
  return store;
}

function objects(db, tables) {
  return db.prepare(`SELECT type, name, tbl_name AS tbl, sql FROM sqlite_master
    WHERE type IN ('index', 'trigger') AND sql IS NOT NULL AND tbl_name IN (${tables.map(() => '?').join(', ')})
    ORDER BY tbl_name, type, name`).all(...tables);
}

const archived = suffix => boards.map(table => `moved_${suffix}_${table}`);
const move = store => store.transaction(() => new MoveTableArchive(store).replace(boards))();
const shape = rows => rows.map(({ type, name, tbl, sql }) => ({ type, name, tbl, sql }));

function assertArchive(db, suffix, before) {
  const rows = objects(db, archived(suffix));
  assert.equal(rows.length, before.length, '存档表上索引、触发器一个不少');
  for (const row of rows) assert.ok(row.name.endsWith(`_${suffix}`), `${row.name} 带这次的后缀`);
  assert.deepEqual(rows.map(row => `${row.type} ${row.tbl.replace(`moved_${suffix}_`, '')} ${row.name.slice(0, -suffix.length - 1)}`).sort(),
    before.map(row => `${row.type} ${row.tbl} ${row.name}`).sort());
}

function seedLog(db, name) {
  db.prepare("INSERT INTO threads (name, owner) VALUES (?, 'tester')").run(name);
  db.prepare("INSERT INTO thread_log (thread_name, who, what) VALUES (?, 'tester', 'line')").run(name);
}

test('换家以后在用的看板表照旧用原名，带后缀的只在存档表上', t => {
  const store = boot(path.join(temporaryRoot(t).root, 'store.db'));
  t.after(() => store.db.close());
  const before = shape(objects(store.db, boards));
  assert.ok(before.some(row => row.name === 'idx_orders_status'), '正例：换家前按名字找得到');
  const suffix = move(store);
  assert.deepEqual(shape(objects(store.db, boards)), before, '在用表的名字和定义跟换家前一字不差');
  assertArchive(store.db, suffix, before);
  assert.doesNotThrow(() => store.db.prepare('SELECT id FROM work_orders INDEXED BY idx_orders_status WHERE status = ?').all('open'));
});

test('在用的和存档的 thread_log 换家以后都照旧只许追加', t => {
  const store = boot(path.join(temporaryRoot(t).root, 'store.db'));
  t.after(() => store.db.close());
  seedLog(store.db, 'before');
  const suffix = move(store);
  seedLog(store.db, 'after');
  assert.throws(() => store.db.prepare("UPDATE thread_log SET what = 'changed'").run(), /append-only/);
  assert.throws(() => store.db.prepare('DELETE FROM thread_log').run(), /append-only/);
  assert.throws(() => store.db.prepare(`UPDATE moved_${suffix}_thread_log SET what = 'changed'`).run(), /append-only/);
  assert.throws(() => store.db.prepare(`DELETE FROM moved_${suffix}_thread_log`).run(), /append-only/);
});

test('换第二次家在用表照旧是原名，后缀不叠，两份存档各带各的', t => {
  const store = boot(path.join(temporaryRoot(t).root, 'store.db'));
  t.after(() => store.db.close());
  const before = shape(objects(store.db, boards));
  const first = move(store), second = move(store);
  assert.notEqual(first, second);
  assert.deepEqual(shape(objects(store.db, boards)), before);
  assertArchive(store.db, first, before);
  assertArchive(store.db, second, before);
  for (const row of objects(store.db, archived(first))) assert.ok(!row.name.includes(second), `${row.name} 不叠第二次的后缀`);
});

test('换家以后重开库，启动补建都落在在用表上，不多建不漏建，按名字点索引能用', t => {
  const file = path.join(temporaryRoot(t).root, 'store.db');
  let store = boot(file);
  const before = shape(objects(store.db, boards));
  const total = () => store.db.prepare("SELECT COUNT(*) AS n FROM sqlite_master WHERE type IN ('index', 'trigger') AND sql IS NOT NULL").get().n;
  const suffix = move(store);
  const moved = total();
  store.db.close();
  store = boot(file);
  t.after(() => store.db.close());
  assert.deepEqual(shape(objects(store.db, boards)), before);
  assertArchive(store.db, suffix, before);
  assert.equal(total(), moved, '重开库没有多建任何索引、触发器');
  assert.doesNotThrow(() => store.db.prepare('SELECT id FROM work_orders INDEXED BY idx_orders_status WHERE status = ?').all('open'));
});
