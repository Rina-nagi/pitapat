const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');

const { open } = require('../src/db');
const { ensure } = require('../src/lib/schema-metadata');
const { threadsDdl } = require('../src/lib/thread-two-kinds-local');
const rules = require('../src/lib/thread-rules');

const BASELINE_DDL = fs.readFileSync(path.join(__dirname, 'baseline-schema.sql'), 'utf8');

function dbPath() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mousecrew-first-read-'));
  return path.join(dir, 'mousecrew.db');
}

// An install from after the two-kinds rebuild but before work_orders.thread,
// work_orders.brain and thread_plan.order_id existed: migrate() has nothing to
// rebuild, so nothing on its path adds those columns.
function olderInstall(file) {
  const db = new DatabaseSync(file);
  db.exec(BASELINE_DDL);
  db.exec('DROP TABLE thread_log; DROP TABLE thread_plan; DROP TABLE threads;');
  db.exec(threadsDdl(rules));
  db.exec(`CREATE TABLE thread_plan (
    thread_name TEXT NOT NULL REFERENCES threads(name) ON DELETE CASCADE,
    idx INTEGER NOT NULL CHECK (idx >= 1),
    done INTEGER NOT NULL DEFAULT 0 CHECK (done IN (0, 1)),
    text TEXT NOT NULL CHECK (length(trim(text)) > 0),
    PRIMARY KEY (thread_name, idx))`);
  const columns = db.prepare('PRAGMA table_info(work_orders)').all().map(row => row.name);
  assert.ok(!columns.includes('thread') && !columns.includes('brain'), columns.join(','));
  db.exec("INSERT INTO work_orders (id, title) VALUES ('WO-OLD', 'old order')");
  db.close();
}

function schemaVersion(store) {
  return store.db.prepare('PRAGMA schema_version').get().schema_version;
}

for (const [label, prepare] of [['a brand-new database', () => {}], ['an older install', olderInstall]]) {
  test(`${label}: the first order list already carries thread and brain`, (t) => {
    const file = dbPath();
    prepare(file);
    const store = open(file);
    t.after(() => { store.close(); fs.rmSync(path.dirname(file), { recursive: true, force: true }); });
    store.db.exec("INSERT OR IGNORE INTO work_orders (id, title) VALUES ('WO-NEW', 'new order')");
    const first = store.order.all.all();
    assert.ok(first.length > 0);
    for (const row of first) {
      assert.ok('thread' in row && 'brain' in row, `first list row lacks columns: ${Object.keys(row).join(',')}`);
    }
    assert.deepEqual(Object.keys(first[0]).sort(), Object.keys(store.order.all.all()[0]).sort());
  });

  test(`${label}: open() leaves nothing for a later ensure() to add`, (t) => {
    const file = dbPath();
    prepare(file);
    const store = open(file);
    t.after(() => { store.close(); fs.rmSync(path.dirname(file), { recursive: true, force: true }); });
    const before = schemaVersion(store);
    ensure(store.db);
    assert.equal(schemaVersion(store), before);
    const planColumns = store.db.prepare('PRAGMA table_info(thread_plan)').all().map(row => row.name);
    assert.ok(planColumns.includes('order_id'), planColumns.join(','));
  });
}
