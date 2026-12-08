// test/thread-two-kinds-local.test.js — the one-time migration, row by row of
// the contract's death table, against real old-schema databases.
//
// The "old database" is written by hand with the five-state CREATE TABLE the
// repo used to ship; every row exercises one mapping branch. open() must
// rebuild it, stamp the new vocabulary, and leave a backup file behind.

const test = require('node:test');
const assert = require('node:assert');
const { DatabaseSync } = require('node:sqlite');
const fs = require('fs');
const crypto = require('crypto');
const os = require('os');
const path = require('path');

const { open } = require('../src/db');
const { makeOldDb, OLD_THREADS_SCHEMA } = require('./old-threads-fixture');
const perms = require('./permission-fixture');

function tempDir() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mousecrew-two-kinds-'));
  return dir;
}

const ROWS = [
  { name: 'done-line', owner: 'a', status: 'done', kind: 'main', snapshot: 'finished' },
  { name: 'gap-line', owner: 'a', status: 'doing', kind: 'main' },
  { name: 'doing-line', owner: 'a', status: 'doing', kind: 'main' },
  { name: 'blocked-with-why', owner: 'a', status: 'blocked', kind: 'main', blocked_by: 'waiting on stuff' },
  { name: 'blocked-no-why', owner: 'a', status: 'blocked', kind: 'main' },
  { name: 'todo-with-plan', owner: 'a', status: 'todo', kind: 'main' },
  { name: 'todo-no-plan', owner: 'a', status: 'todo', kind: 'main' },
  { name: 'idea-line', owner: 'a', status: 'idea', kind: 'main' },
  { name: 'branch-line', owner: 'b', status: 'doing', kind: 'branch', parent: 'done-line' },
];

test('migration maps every old status word through the death table, with a backup', (t) => {
  const dir = tempDir();
  const dbPath = makeOldDb(dir, {
    rows: ROWS,
    plans: [['todo-with-plan', 1, 0, 'only item']],
    logs: [['done-line', 'shipped it'], ['doing-line', 'half way']],
  });
  // Punch a rowid hole and stamp an old updated_at: the rebuild must keep
  // rowids (they are what the INSERT SELECT carries) and must not touch
  // timestamps a writer never meant to set.
  {
    const db = new DatabaseSync(dbPath);
    db.exec("DELETE FROM threads WHERE name = 'gap-line'");
    db.exec("UPDATE threads SET updated_at = '2020-01-01 00:00:00' WHERE name = 'doing-line'");
    db.close();
  }
  const store = open(dbPath);
  t.after(() => { store.close(); fs.rmSync(dir, { recursive: true, force: true }); });

  const expect = {
    'done-line': ['done', 'main'],
    'doing-line': ['building', 'main'],
    'blocked-with-why': ['building', 'main'],
    'blocked-no-why': ['building', 'main'],
    'todo-with-plan': ['building', 'main'],
    'todo-no-plan': ['discussing', 'main'],
    'idea-line': ['discussing', 'main'],
    'branch-line': ['building', 'branch'],
  };
  for (const [name, [status, kind]] of Object.entries(expect)) {
    const row = store.thread.get.get(name);
    assert.equal(row.status, status, name);
    assert.equal(row.kind, kind, name);
    assert.equal(row.space, 'public', name);
  }
  assert.equal(store.thread.get.get('blocked-with-why').blocked_by, 'waiting on stuff');
  assert.equal(store.thread.get.get('blocked-no-why').blocked_by, '迁移前是卡住，原因没写',
    'a blocked row without a reason gets the honest placeholder');
  assert.equal(store.thread.get.get('branch-line').parent, 'done-line');

  // thread_log gained phase: old lines keep '' and a new line stamps the
  // thread's current status.
  const lines = store.db.prepare('SELECT thread_name, phase FROM thread_log ORDER BY id').all();
  assert.deepEqual(lines.map((l) => l.phase), ['', '']);
  store.threadLog.insert.run('doing-line', 'shu', 'after migration');
  assert.equal(store.db.prepare(
    `SELECT phase FROM thread_log WHERE what = 'after migration'`).get().phase, 'building');

  // rowid survived the rebuild: deleting one row leaves a hole, and a rebuild
  // that renumbered would not.
  const rowids = store.db.prepare('SELECT rowid FROM threads ORDER BY rowid').all().map((r) => r.rowid);
  assert.equal(new Set(rowids).size, rowids.length);
  assert.ok(!rowids.includes(2), 'the rowid hole survives — rows were not renumbered');
  assert.equal(store.thread.get.get('doing-line').updated_at, '2020-01-01 00:00:00',
    'updated_at is carried, not refreshed');

  // The migration must run with foreign_keys OFF: dropping the old table would
  // otherwise cascade into the append-only thread_log and refuse. Assert the
  // mechanism is actually there, in order.
  const src = fs.readFileSync(require('path').join(__dirname, '../src/lib/thread-two-kinds-local.js'), 'utf8');
  assert.ok(src.indexOf('foreign_keys = OFF') < src.indexOf('BEGIN IMMEDIATE'),
    'foreign_keys OFF happens outside and before the transaction');
  assert.ok(src.indexOf("db.exec('DROP TABLE threads')") > src.indexOf("db.exec('BEGIN IMMEDIATE')"));

  // Nothing was lost — ROWS.length minus the one deleted for the hole.
  assert.equal(store.db.prepare('SELECT COUNT(*) n FROM threads').get().n, ROWS.length - 1);
  assert.equal(store.db.prepare('SELECT COUNT(*) n FROM thread_plan').get().n, 1);
  assert.equal(store.db.prepare('SELECT COUNT(*) n FROM thread_asks').get().n, 1);
  assert.equal(fs.readdirSync(dir).filter((f) => f.startsWith('old.db.before-two-kinds-')).length, 1,
    'exactly one backup file');

  // Opening again is a no-op: no second backup, same data. The stamp names the
  // file so a second run inside the same second would overwrite it — deface the
  // backup and check the defacement survives, which fails if open() re-migrates.
  const backupName = fs.readdirSync(dir).find((f) => f.startsWith('old.db.before-two-kinds-'));
  fs.writeFileSync(path.join(dir, backupName), 'defaced');
  const second = open(dbPath);
  // Without the already-migrated check the re-run reaches VACUUM INTO, fails on
  // the same-second stamp collision, and raises the gate flag — reads stay up
  // but the store is poisoned. The check keeps this false.
  assert.equal(second.threadsMigrationFailed, false,
    'the second open() is a clean no-op, not a failed re-migration');
  second.close();
  assert.equal(fs.readdirSync(dir).filter((f) => f.startsWith('old.db.before-two-kinds-')).length, 1);
  assert.equal(fs.readFileSync(path.join(dir, backupName), 'utf8'), 'defaced',
    'the existing backup is left alone — open() did not re-migrate');
});

test('a pre-ALTER old database (no kind/project/holder columns) migrates too', (t) => {
  const dir = tempDir();
  const dbPath = makeOldDb(dir, {
    alter: false,
    rows: [
      { name: 'main-line', owner: 'a', status: 'doing' },
      { name: 'prev-line', owner: 'a', status: 'done', snapshot: 'x' },
    ],
    plans: [['main-line', 1, 1, 'done item']],
    logs: [['main-line', 'note']],
    asks: false,
  });
  const store = open(dbPath);
  t.after(() => { store.close(); fs.rmSync(dir, { recursive: true, force: true }); });
  assert.equal(store.thread.get.get('main-line').status, 'building');
  assert.equal(store.thread.get.get('main-line').kind, 'main');
  assert.equal(store.thread.get.get('prev-line').status, 'done');
  assert.equal(store.db.prepare('SELECT COUNT(*) n FROM thread_plan').get().n, 1);
  assert.equal(store.db.prepare('SELECT COUNT(*) n FROM thread_log').get().n, 1);
});

test('a failed migration keeps the old table readable and open() does not throw', (t) => {
  const dir = tempDir();
  const dbPath = makeOldDb(dir, {
    rows: [{ name: 'survivor', owner: 'a', status: 'doing' }],
    logs: [['survivor', 'old line']],
  });
  // Leave a threads_new behind: a previous migration was killed mid-flight.
  // The next open() must recover it, not fail on the table existing twice.
  const db = new DatabaseSync(dbPath);
  db.exec('CREATE TABLE threads_new (x TEXT)');
  db.close();

  const store = open(dbPath);
  t.after(() => { store.close(); fs.rmSync(dir, { recursive: true, force: true }); });
  assert.equal(store.thread.get.get('survivor').status, 'building',
    'the leftover threads_new is dropped and the migration completes');
  assert.equal(store.db.prepare(`SELECT COUNT(*) n FROM thread_log`).get().n, 1);
});

test('when the rebuild itself fails, open() still serves reads on the old table', (t) => {
  const dir = tempDir();
  const dbPath = makeOldDb(dir, {
    rows: [{ name: 'still-there', owner: 'a', status: 'idea' }],
  });
  // Force the INSERT SELECT to fail: rename thread_plan so the plan-count
  // subquery inside the INSERT references a missing table mid-transaction.
  // (The migration reads counts first; the subquery only runs inside the txn.)
  const db = new DatabaseSync(dbPath);
  db.exec('ALTER TABLE thread_plan RENAME TO thread_plan_gone');
  db.close();

  const store = open(dbPath);
  t.after(() => { store.close(); fs.rmSync(dir, { recursive: true, force: true }); });
  const row = store.thread.get.get('still-there');
  assert.equal(row.status, 'idea', 'the old table is still there and readable');
  // The backup taken before the throw is removed — repeated failures do not
  // pile up identical copies.
  assert.equal(fs.readdirSync(dir).filter((f) => f.startsWith('old.db.before-two-kinds-')).length, 0,
    'a failed migration leaves no backup file');
  // The lazy prepares behind the action routes must not explode on the old
  // schema — build() stands, and reads keep working.
  const actions = require('../src/lib/thread-actions');
  assert.doesNotThrow(() => actions.createThreadActions({
    store, isCancelClose: () => false, projects: { config: {} },
  }), 'action prepares are lazy: the old schema survives createThreadActions');
});

test('an orphan in an unrelated table does not trap the migration (fk_check is scoped to the four thread tables)', (t) => {
  const dir = tempDir();
  const dbPath = makeOldDb(dir, {
    rows: [{ name: 'plain', owner: 'a', status: 'doing' }],
  });
  // work_orders points at a project that does not exist — an orphan row the
  // contract's foreign_key_check is NOT scoped to.
  const db = new DatabaseSync(dbPath);
  db.exec(`PRAGMA foreign_keys = OFF;
    CREATE TABLE projects (id TEXT PRIMARY KEY, name TEXT);
    CREATE TABLE work_orders (
      id TEXT PRIMARY KEY, project_id TEXT REFERENCES projects(id),
      parent_order_id TEXT REFERENCES work_orders(id), title TEXT NOT NULL,
      description TEXT, status TEXT NOT NULL DEFAULT 'draft', assignee TEXT,
      repo TEXT, priority INTEGER DEFAULT 0, commit_hash TEXT, git_branch TEXT,
      files_changed TEXT, blocked_by TEXT, pause_reason TEXT,
      needs_restart INTEGER DEFAULT 1, audit_revision INTEGER NOT NULL DEFAULT 0,
      frozen INTEGER NOT NULL DEFAULT 0, timeline TEXT, created_by TEXT, thread TEXT,
      created_at DATETIME DEFAULT (datetime('now')),
      updated_at DATETIME DEFAULT (datetime('now')), completed_at DATETIME);
    INSERT INTO work_orders (id, title, thread, project_id)
      VALUES ('WO-1', 'w', 'plain', 'ghost-project');`);
  db.close();
  const store = open(dbPath);
  t.after(() => { store.close(); fs.rmSync(dir, { recursive: true, force: true }); });
  assert.equal(store.thread.get.get('plain').status, 'building',
    'the orphan outside the four thread tables does not block the rebuild');
});

test('backup-write failure (read-only dir): open() throws like baseline, db file untouched, next open() migrates', (t) => {
  const dir = tempDir();
  const dbPath = makeOldDb(dir, {
    rows: [{ name: 'backup-me', owner: 'a', status: 'doing' }],
  });
  // A read-only DIRECTORY is the same family as a held write lock —
  // baseline's own open() throws `attempt to write a readonly database` there
  // (its bare PRAGMA/DDL cannot land), so the bar for this cell is no better:
  // open() must throw the same /readonly/ error, report the migration once,
  // and leave the database file byte-identical. The narrowed cell
  // stays "the backup target itself is unwritable while the rest is
  // writable" — that one still has to boot read-only.
  const before = crypto.createHash('sha256').update(fs.readFileSync(dbPath)).digest('hex');
  perms.restrict(dir, 0o555);
  try {
    assert.throws(() => open(dbPath), perms.deniedText(
      /readonly/,
      /readonly|unable to open database file/,
    ), 'open() gets no further than baseline under a read-only dir');
  } finally {
    perms.allow(dir, 0o755);
  }
  assert.equal(crypto.createHash('sha256').update(fs.readFileSync(dbPath)).digest('hex'), before,
    'the failed open() left the database file untouched');
  // The failure is recoverable: same database, next open() migrates cleanly.
  const store = open(dbPath);
  t.after(() => { store.close(); fs.rmSync(dir, { recursive: true, force: true }); });
  assert.equal(store.thread.get.get('backup-me').status, 'building');
  assert.equal(fs.readdirSync(dir).filter((f) => f.startsWith('old.db.before-two-kinds-')).length, 1);
});

test('write-lock conflict: the migration reports itself once and the next open() migrates', (t) => {
  const dir = tempDir();
  const dbPath = makeOldDb(dir, {
    rows: [{ name: 'locked-line', owner: 'a', status: 'idea' }],
  });
  const holder = new DatabaseSync(dbPath);
  t.after(() => { try { holder.close(); } catch { /* already closed */ } });
  holder.exec('BEGIN IMMEDIATE');
  // Verdict under a held write lock: the migration refuses cleanly (one 🔴
  // line, not caught by this test — stderr carries it), then open() throws
  // `database is locked` on the ordinary DDL step — the same boot failure a
  // baseline build has in this cell (the baseline/candidate build()
  // comparison lives in the order's evidence runs).
  const seen = [];
  const orig = process.stderr.write.bind(process.stderr);
  process.stderr.write = (s) => { seen.push(s); return true; };
  try {
    assert.throws(() => open(dbPath), /database is locked/,
      'a held write lock fails this boot on the schema DDL, like baseline');
  } finally { process.stderr.write = orig; }
  assert.ok(seen.some((s) => s.includes('🔴')), 'the migration reports itself once');
  holder.exec('ROLLBACK');
  holder.close();
  const migrated = open(dbPath);
  t.after(() => { migrated.close(); fs.rmSync(dir, { recursive: true, force: true }); });
  assert.equal(migrated.thread.get.get('locked-line').status, 'discussing',
    'once the lock frees, the next open() completes the migration');
  // And writes are unblocked on the new schema.
  migrated.thread.create.run('after-lock', 'a', 'discussing', 'public', 'main', '', '', null, '', '', null, '');
});

test('write-lock on a database the whole backend once ran: same verdict, next open() migrates', (t) => {
  // The second lock fixture: not the hand-made old DDL but a
  // database that went through a full open() — every table and ALTER present —
  // with its three thread tables rolled back to the old five-state shape (the
  // migration's INSERTs only read old columns; thread_log loses phase, which
  // is exactly what a pre-migration database looks like).
  const dir = tempDir();
  const dbPath = path.join(dir, 'full.db');
  const first = open(dbPath);
  first.thread.create.run('locked-line', 'a', 'discussing', 'public', 'main', '', '', null, '', '', null, '');
  first.threadLog.insert.run('locked-line', 'a', 'old line');
  first.close();
  const db = new DatabaseSync(dbPath);
  db.exec(`UPDATE threads SET status = 'building' WHERE name = 'locked-line'`);
  // legacy_alter_table keeps RENAME from rewriting every other table's
  // REFERENCES target — a real old database points at `threads`, not at a
  // scratch name.
  db.exec(`PRAGMA legacy_alter_table = ON;
    PRAGMA foreign_keys = OFF;
    ALTER TABLE threads RENAME TO threads_old_shape;
    ALTER TABLE thread_log RENAME TO thread_log_old_shape;`);
  // Only the threads CREATE — thread_plan keeps its order_id ALTER (a real
  // old backend has it), thread_log is rebuilt without phase below.
  db.exec(OLD_THREADS_SCHEMA.slice(0, OLD_THREADS_SCHEMA.indexOf('CREATE TABLE thread_plan')));
  // A real old backend has the metadata ALTERs too.
  db.exec(`ALTER TABLE threads ADD COLUMN kind TEXT NOT NULL DEFAULT '';
    ALTER TABLE threads ADD COLUMN parent TEXT NOT NULL DEFAULT '';
    ALTER TABLE threads ADD COLUMN project TEXT NOT NULL DEFAULT '';
    ALTER TABLE threads ADD COLUMN map_item INTEGER;
    ALTER TABLE threads ADD COLUMN holder TEXT NOT NULL DEFAULT '';`);
  db.exec(`CREATE TABLE thread_log (
      id INTEGER PRIMARY KEY,
      thread_name TEXT NOT NULL REFERENCES threads(name) ON DELETE CASCADE,
      at DATETIME DEFAULT (datetime('now')),
      who TEXT NOT NULL CHECK (length(trim(who)) > 0),
      what TEXT NOT NULL CHECK (length(trim(what)) > 0));
    INSERT INTO threads (name, owner, status, goal, next, blocked_by, needs_human, snapshot, prev,
             kind, parent, project, map_item, holder, archived_at, created_at, updated_at)
           SELECT name, owner, CASE status WHEN 'building' THEN 'doing' WHEN 'discussing' THEN 'todo' ELSE status END,
             goal, next, blocked_by, needs_human, snapshot, prev,
             kind, parent, project, map_item, holder, archived_at, created_at, updated_at
             FROM threads_old_shape;
    DROP TABLE threads_old_shape;
    INSERT INTO thread_log (thread_name, who, what) SELECT thread_name, who, what FROM thread_log_old_shape;
    DROP TABLE thread_log_old_shape;
    -- The append-only triggers exist on a real old database too — RENAME did
    -- not carry them onto the new old-shaped table.
    CREATE TRIGGER thread_log_no_update BEFORE UPDATE ON thread_log
      BEGIN SELECT RAISE(ABORT, 'thread_log is append-only'); END;
    CREATE TRIGGER thread_log_no_delete BEFORE DELETE ON thread_log
      BEGIN SELECT RAISE(ABORT, 'thread_log is append-only'); END;`);
  db.exec('PRAGMA foreign_keys = ON; PRAGMA legacy_alter_table = OFF');
  db.close();

  const holder = new DatabaseSync(dbPath);
  t.after(() => { try { holder.close(); } catch { /* already closed */ } });
  holder.exec('BEGIN IMMEDIATE');
  const seen = [];
  const orig = process.stderr.write.bind(process.stderr);
  process.stderr.write = (s) => { seen.push(s); return true; };
  try {
    assert.throws(() => open(dbPath), /database is locked/,
      'a held write lock fails this boot on the schema DDL, like baseline');
  } finally { process.stderr.write = orig; }
  assert.ok(seen.some((s) => s.includes('🔴')), 'the migration reports itself once on the full-backend fixture');
  holder.exec('ROLLBACK');
  holder.close();
  const migrated = open(dbPath);
  t.after(() => { migrated.close(); fs.rmSync(dir, { recursive: true, force: true }); });
  assert.equal(migrated.thread.get.get('locked-line').status, 'building',
    'once the lock frees, the next open() completes the migration on the full-backend fixture');
});

test('the rebuilt table keeps its foreign keys, triggers and indexes — behavior, not strings', (t) => {
  const dir = tempDir();
  const dbPath = makeOldDb(dir, {
    rows: [{ name: 'fk-line', owner: 'a', status: 'doing' }],
    plans: [['fk-line', 1, 0, 'one']],
    logs: [['fk-line', 'line']],
  });
  const store = open(dbPath);
  t.after(() => { store.close(); fs.rmSync(dir, { recursive: true, force: true }); });
  const db = store.db;

  // Foreign key behavior: an orphan plan row cannot be inserted, and deleting
  // a thread cascades to plan rows that point at it.
  // Every FK that points at threads still refuses an orphan row — behavior,
  // not the DDL string: insert attempts that violate each constraint.
  assert.throws(
    () => db.prepare('INSERT INTO thread_plan (thread_name, idx, done, text) VALUES (?,?,?,?)')
      .run('no-such-thread', 1, 0, 'orphan'),
    /FOREIGN KEY/,
    'thread_plan still references threads after the rebuild');
  assert.throws(
    () => db.prepare(`INSERT INTO thread_log (thread_name, who, what) VALUES (?,?,?)`)
      .run('no-such-thread', 'a', 'orphan line'),
    /FOREIGN KEY/,
    'thread_log still references threads after the rebuild');
  assert.throws(
    () => db.prepare(`INSERT INTO thread_asks (thread, text, asked_by, asked_at) VALUES (?,?,?,?)`)
      .run('no-such-thread', 'q', 'a', '2026-10-31'),
    /FOREIGN KEY/,
    'thread_asks still references threads after the rebuild');
  assert.throws(
    () => store.thread.create.run('bad-prev', 'a', 'discussing', 'public', 'main', '', '', 'ghost-prev', '', '', null, ''),
    /FOREIGN KEY/,
    'threads.prev still references threads.name after the rebuild');
  // Cascade direction: fk-line has log rows, so the append-only trigger blocks
  // the cascading delete — a logged thread is effectively undeletable (the
  // archive flag is how threads go away). A thread with only plan rows does
  // cascade cleanly.
  assert.throws(() => db.exec(`DELETE FROM threads WHERE name = 'fk-line'`),
    /append-only/, 'a thread with log rows cannot be hard-deleted');
  db.exec(`INSERT INTO threads (name, owner, status, space, kind) VALUES ('clean', 'a', 'idea', 'private', '')`);
  db.exec(`INSERT INTO thread_plan (thread_name, idx, done, text) VALUES ('clean', 1, 0, 'p')`);
  db.exec(`DELETE FROM threads WHERE name = 'clean'`);
  assert.equal(db.prepare(`SELECT COUNT(*) AS n FROM thread_plan WHERE thread_name = 'clean'`).get().n, 0,
    'the rebuilt FK still cascades deletes');

  // thread_log is append-only by trigger: update and delete both refuse.
  db.prepare('INSERT INTO thread_log (thread_name, who, what) VALUES (?,?,?)').run('fk-line', 'a', 'more');
  assert.throws(
    () => db.exec(`UPDATE thread_log SET what = 'x' WHERE what = 'more'`),
    /append-only/);
  assert.throws(
    () => db.exec(`DELETE FROM thread_log WHERE what = 'more'`),
    /append-only/);

  // Index names exist (presence only — the behavior asserted above is the
  // constraint surface; an index's observable behavior is just speed).
  const indexes = db.prepare(
    `SELECT name FROM sqlite_master WHERE type='index' AND name LIKE 'idx_thread%'`).all().map((r) => r.name);
  for (const want of ['idx_threads_owner', 'idx_threads_status', 'idx_thread_log_name']) {
    assert.ok(indexes.includes(want), `index ${want} exists`);
  }
});
