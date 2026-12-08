// Migration probes — the data surface of the two-kinds migration stays
// pinned, not just printed. Old databases are built from the real baseline
// DDL (test/baseline-schema.sql, the pre-migration src/db.js schema) plus
// schema-metadata ensure(), not from the code under test.
const test = require('node:test');
const assert = require('node:assert');
const { spawn, spawnSync } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { DatabaseSync } = require('node:sqlite');

const { open } = require('../src/db');
const HomeDeliveryIndex = require('../src/lib/HomeDeliveryIndex');
const { attachHomeDelivered, getHomeDelivered } = require('../src/lib/HomeDelivered');
const { ensure } = require('../src/lib/schema-metadata');
const perms = require('./permission-fixture');
const WindowsAclFixture = require('./fixtures/private-file/WindowsAclFixture.cjs');

const BASELINE_DDL = fs.readFileSync(path.join(__dirname, 'baseline-schema.sql'), 'utf8');
const EARLIEST_DDL = fs.readFileSync(path.join(__dirname, 'earliest-schema.sql'), 'utf8');

// A "the whole backend once ran" old database: baseline DDL + the idempotent
// column adds schema-metadata used to run at every boot.
function oldOpen(p) {
  const db = new DatabaseSync(p);
  db.exec('PRAGMA journal_mode = WAL');
  db.exec('PRAGMA foreign_keys = ON');
  db.exec(BASELINE_DDL);
  ensure(db);
  return { db, close: () => db.close() };
}

const THREADS = [
  // name, status, kind, parent, blocked_by, extra
  ['idea-main', 'idea', 'main'],
  ['idea-empty', 'idea', ''],
  ['todo-plan', 'todo', 'main'],
  ['todo-noplan', 'todo', 'main'],
  ['todo-plan-emptykind', 'todo', ''],
  ['todo-noplan-emptykind', 'todo', ''],
  ['doing-main', 'doing', 'main'],
  ['doing-empty', 'doing', ''],
  ['blocked-empty', 'blocked', 'main', '', ''],
  ['blocked-space', 'blocked', '', '', '   '],
  ['blocked-why', 'blocked', 'main', '', 'waiting on X'],
  ['done-main', 'done', 'main'],
  ['done-empty', 'done', ''],
  ['arch-idea', 'idea', '', '', '', { archived: true }],
  ['arch-done', 'done', 'main', '', '', { archived: true }],
  ['arch-todo-plan', 'todo', '', '', '', { archived: true }],
  ['arch-blocked', 'blocked', 'main', '', '', { archived: true }],
  ['branch-idea', 'idea', 'branch', 'doing-main'],
  ['branch-todo', 'todo', 'branch', 'doing-main'],
  ['branch-doing', 'doing', 'branch', 'doing-main'],
  ['branch-blocked', 'blocked', 'branch', 'doing-main', ''],
  ['branch-done', 'done', 'branch', 'doing-main'],
  ['prev-holder', 'doing', 'main', '', '', { prev: 'done-main' }],
  ['holey', 'idea', 'main'],
  ['with-holder', 'doing', 'main', '', '', { holder: 'h1', goal: 'g1', next: 'n1', map_item: 7, project: 'p1' }],
];
const EXPECT = {
  'idea-main': ['discussing', 'main'], 'idea-empty': ['discussing', 'main'],
  'todo-plan': ['building', 'main'], 'todo-noplan': ['discussing', 'main'],
  'todo-plan-emptykind': ['building', 'main'], 'todo-noplan-emptykind': ['discussing', 'main'],
  'doing-main': ['building', 'main'], 'doing-empty': ['building', 'main'],
  'blocked-empty': ['building', 'main'], 'blocked-space': ['building', 'main'], 'blocked-why': ['building', 'main'],
  'done-main': ['done', 'main'], 'done-empty': ['done', 'main'],
  'arch-idea': ['discussing', 'main'], 'arch-done': ['done', 'main'],
  'arch-todo-plan': ['building', 'main'], 'arch-blocked': ['building', 'main'],
  'branch-idea': ['building', 'branch'], 'branch-todo': ['building', 'branch'], 'branch-doing': ['building', 'branch'],
  'branch-blocked': ['building', 'branch'], 'branch-done': ['done', 'branch'],
  'prev-holder': ['building', 'main'], 'with-holder': ['building', 'main'],
};

function seed(db, { asks = true } = {}) {
  let n = 1;
  const ins = db.prepare(`INSERT INTO threads (name, owner, status, kind, parent, blocked_by, goal, next, prev, holder, map_item, project,
      archived_at, snapshot, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`);
  for (const [name, status, kind, parent = '', blocked = '', x = {}] of THREADS) {
    const day = String(n).padStart(2, '0');
    n += 1;
    ins.run(name, 'owner-a', status, kind, parent, blocked, x.goal || '', x.next || '', x.prev || null, x.holder || '',
      x.map_item ?? null, x.project || '', x.archived ? `2021-02-${day} 01:02:03` : null,
      status === 'done' ? 'snap' : '', `2020-01-${day} 00:00:00`, `2020-03-${day} 10:20:30`);
  }
  db.prepare(`DELETE FROM threads WHERE name='holey'`).run();
  ins.run('after-hole', 'owner-a', 'doing', 'main', '', '', '', '', null, '', null, '', null, '', '2020-01-30 00:00:00', '2020-03-30 10:20:30');
  EXPECT['after-hole'] = ['building', 'main'];
  const plan = db.prepare('INSERT INTO thread_plan (thread_name, idx, done, text) VALUES (?,?,?,?)');
  plan.run('todo-plan', 1, 1, 'p1'); plan.run('todo-plan', 2, 0, 'p2');
  plan.run('todo-plan-emptykind', 1, 0, 'p1');
  plan.run('arch-todo-plan', 1, 0, 'p1');
  plan.run('doing-main', 1, 0, 'linked');
  db.exec(`INSERT OR IGNORE INTO projects (id, name) VALUES ('p1', 'p1')`);
  db.exec(`INSERT INTO work_orders (id, project_id, title, status, timeline, thread) VALUES ('ORD-1', 'p1', 't', 'in_progress', '[]', 'doing-main')`);
  db.exec(`UPDATE thread_plan SET order_id='ORD-1' WHERE thread_name='doing-main' AND idx=1`);
  const log = db.prepare('INSERT INTO thread_log (thread_name, who, what) VALUES (?,?,?)');
  log.run('doing-main', 'w', 'l1'); log.run('idea-main', 'w', 'l2'); log.run('arch-done', 'w', 'l3');
  if (asks) {
    db.exec(`CREATE TABLE IF NOT EXISTS thread_asks (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      thread TEXT NOT NULL REFERENCES threads(name) ON DELETE CASCADE ON UPDATE CASCADE,
      text TEXT NOT NULL CHECK (length(trim(text)) > 0),
      asked_by TEXT NOT NULL CHECK (length(trim(asked_by)) > 0),
      asked_at TEXT NOT NULL,
      asked_at_estimated INTEGER NOT NULL DEFAULT 0 CHECK (asked_at_estimated IN (0,1)),
      order_id TEXT REFERENCES work_orders(id),
      state TEXT NOT NULL DEFAULT 'open' CHECK (state IN ('open','replied','closed')),
      reply_to TEXT, reply_cc TEXT, reply_text TEXT, reply_at TEXT,
      closed_by TEXT, closed_decision TEXT, closed_at TEXT)`);
    db.exec(`INSERT INTO thread_asks (thread, text, asked_by, asked_at) VALUES ('doing-main','q1','w','2026-10-01')`);
    db.exec(`INSERT INTO thread_asks (thread, text, asked_by, asked_at, state) VALUES ('idea-main','q2','w','2026-10-01','closed')`);
  }
}

function dump(dbPath) {
  const db = new DatabaseSync(dbPath, { readOnly: true });
  const out = {
    threads: db.prepare('SELECT rowid AS rid, * FROM threads ORDER BY rowid').all(),
    plan: db.prepare('SELECT * FROM thread_plan ORDER BY thread_name, idx').all(),
    log: db.prepare('SELECT * FROM thread_log ORDER BY id').all(),
    orders: db.prepare('SELECT id, thread FROM work_orders ORDER BY id').all(),
  };
  try { out.asks = db.prepare('SELECT * FROM thread_asks ORDER BY id').all(); } catch { out.asks = null; }
  db.close();
  return out;
}

function backups(dir, base) {
  // Every file wearing the backup prefix, finished or not — a stranded
  // .partial must fail the zero-backup cells, not hide under the filter.
  return fs.readdirSync(dir).filter((f) => f.startsWith(`${base}.before-two-kinds-`));
}

// Every invariant the migration checklist printed, as failures. Returns the
// messages so a failing test tells you which cell went wrong.
function verifyMigrated(dbPath, before) {
  const bad = [];
  const after = dump(dbPath);
  assert.equal(after.threads.length, before.threads.length, 'thread count preserved');
  const byName = new Map(before.threads.map((r) => [r.name, r]));
  for (const r of after.threads) {
    const old = byName.get(r.name);
    assert.ok(old, `no invented row ${r.name}`);
    const want = EXPECT[r.name];
    if (want) assert.deepEqual([r.status, r.kind], want, `mapping ${r.name}`);
    assert.equal(r.space, 'public', `space ${r.name}`);
    for (const f of ['rid', 'updated_at', 'created_at', 'archived_at', 'goal', 'next', 'prev', 'holder', 'map_item', 'project', 'parent', 'snapshot', 'needs_human', 'owner']) {
      assert.equal(r[f], old[f], `${r.name}.${f} unchanged`);
    }
    const wantBlocked = old.status === 'blocked' && !String(old.blocked_by).trim() ? '迁移前是卡住，原因没写' : old.blocked_by;
    assert.equal(r.blocked_by, wantBlocked, `${r.name}.blocked_by`);
    assert.equal(r.design_doc, '', `${r.name}.design_doc default`);
    assert.equal(r.settled, '', `${r.name}.settled default`);
  }
  assert.deepEqual(after.plan, before.plan, 'thread_plan preserved verbatim');
  assert.deepEqual(after.asks, before.asks, 'thread_asks preserved verbatim');
  assert.deepEqual(after.orders, before.orders, 'work_orders.thread untouched');
  assert.equal(after.log.length, before.log.length, 'thread_log count preserved');
  assert.ok(after.log.every((l) => l.phase === ''), 'pre-migration log lines keep empty phase');
  assert.deepEqual(after.log.map(({ phase, ...x }) => x), before.log, 'thread_log preserved besides phase');

  const db = new DatabaseSync(dbPath);
  db.exec('PRAGMA foreign_keys=ON');
  const refused = (label, sql) => assert.throws(() => db.exec(sql), undefined, label);
  refused('FK thread_plan', `INSERT INTO thread_plan (thread_name, idx, done, text) VALUES ('no-such',1,0,'x')`);
  refused('FK thread_log', `INSERT INTO thread_log (thread_name, who, what) VALUES ('no-such','w','x')`);
  if (after.asks) refused('FK thread_asks', `INSERT INTO thread_asks (thread, text, asked_by, asked_at) VALUES ('no-such','q','w','x')`);
  refused('FK threads.prev', `UPDATE threads SET prev='no-such' WHERE name='doing-main'`);
  refused('trigger no_update', `UPDATE thread_log SET what='x'`);
  refused('trigger no_delete', `DELETE FROM thread_log`);
  refused('CHECK public status=idea', `UPDATE threads SET status='idea' WHERE name='doing-main'`);
  refused('CHECK public status=blocked', `UPDATE threads SET status='blocked' WHERE name='doing-main'`);
  refused('CHECK flip space alone', `UPDATE threads SET space='private' WHERE name='doing-main'`);
  refused('CHECK empty kind', `UPDATE threads SET kind='' WHERE name='doing-main'`);
  refused('CHECK private with kind', `UPDATE threads SET space='private', status='idea' WHERE name='doing-main'`);
  refused('CHECK name length', `INSERT INTO threads (name, owner) VALUES ('${'x'.repeat(121)}','a')`);
  refused('CHECK empty owner', `INSERT INTO threads (name, owner) VALUES ('emptyowner','  ')`);
  assert.deepEqual(
    db.prepare(`SELECT name FROM sqlite_master WHERE type='index' AND tbl_name='threads' AND name NOT LIKE 'sqlite_%' ORDER BY name`).all().map((r) => r.name),
    ['idx_threads_counts', 'idx_threads_map_item', 'idx_threads_owner', 'idx_threads_parent',
      'idx_threads_parent_archived_page', 'idx_threads_project_archived_page', 'idx_threads_space_mapped_owner_archived_page',
      'idx_threads_space_mapped_archived_page', 'idx_threads_space_owner_archived_page', 'idx_threads_space_archived_page', 'idx_threads_status'].sort(),
    'threads indexes rebuilt (the rebuild drops every user index; db.js re-creates them on boot)');
  assert.ok(
    db.prepare(`SELECT name FROM sqlite_master WHERE type='trigger' ORDER BY name`).all().some((r) => r.name === 'thread_log_no_update'),
    'log triggers rebuilt');
  assert.equal(db.prepare('PRAGMA foreign_key_check').all().length, 0, 'foreign_key_check clean');
  assert.equal(db.prepare('PRAGMA integrity_check').get().integrity_check, 'ok', 'integrity');
  assert.equal(db.prepare(`SELECT COUNT(*) n FROM sqlite_master WHERE name='threads_new'`).get().n, 0, 'no threads_new leftover');
  db.close();
  return bad;
}

function tmpdir(t, name) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `mig-${name}-`));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test('migrated backup is a faithful pre-migration copy, wal rows included', (t) => {
  const dir = tmpdir(t, 'full');
  const p = path.join(dir, 'm.db');
  const s = oldOpen(p); seed(s.db); s.close();
  const before = dump(p);
  const store = open(p);
  assert.equal(store.db.prepare('PRAGMA foreign_keys').get().foreign_keys, 1);
  store.close();
  const b = backups(dir, 'm.db');
  assert.equal(b.length, 1, 'one backup');
  const bak = new DatabaseSync(path.join(dir, b[0]), { readOnly: true });
  assert.equal(bak.prepare('PRAGMA integrity_check').get().integrity_check, 'ok');
  assert.equal(bak.prepare('SELECT COUNT(*) n FROM threads').get().n, before.threads.length);
  assert.ok(/'blocked'/.test(bak.prepare(`SELECT sql FROM sqlite_master WHERE name='threads'`).get().sql),
    'the backup still carries the old CHECK vocabulary');
  assert.ok(!bak.prepare('PRAGMA table_info(thread_log)').all().some((c) => c.name === 'phase'),
    'the backup predates the phase column');
  bak.close();
  verifyMigrated(p, before);
  // Idempotent: three more opens, no second backup, identical schema + data.
  const once = dump(p);
  const sqlA = new DatabaseSync(p, { readOnly: true });
  const schemaA = JSON.stringify(sqlA.prepare('SELECT type,name,sql FROM sqlite_master ORDER BY name').all());
  sqlA.close();
  for (let i = 0; i < 3; i += 1) { const x = open(p); x.close(); }
  assert.equal(backups(dir, 'm.db').length, 1, 'already-migrated opens do not back up again');
  assert.deepEqual(dump(p), once, 'repeated opens change nothing');
  const sqlB = new DatabaseSync(p, { readOnly: true });
  assert.equal(JSON.stringify(sqlB.prepare('SELECT type,name,sql FROM sqlite_master ORDER BY name').all()), schemaA);
  sqlB.close();
});

test('fresh database gets the new schema directly, no backup', (t) => {
  const dir = tmpdir(t, 'fresh');
  const store = open(path.join(dir, 'm.db'));
  assert.equal(backups(dir, 'm.db').length, 0);
  assert.ok(/'discussing'/.test(store.db.prepare(`SELECT sql FROM sqlite_master WHERE name='threads'`).get().sql));
  assert.ok(store.db.prepare('PRAGMA table_info(thread_log)').all().some((c) => c.name === 'phase'));
  store.close();
});

test('a db.js-only old database (pre-ALTER columns missing) migrates', (t) => {
  const dir = tmpdir(t, 'noalter');
  const p = path.join(dir, 'm.db');
  const db = new DatabaseSync(p);
  db.exec('PRAGMA journal_mode = WAL'); db.exec('PRAGMA foreign_keys = ON');
  db.exec(BASELINE_DDL); // no ensure() — kind/project/holder/order_id columns missing
  db.exec(`INSERT INTO threads (name, owner, status, created_at, updated_at) VALUES ('a','o','doing','2020-01-01','2020-02-02'),('b','o','todo','2020-01-01','2020-02-02'),('c','o','blocked','2020-01-01','2020-02-02')`);
  db.exec(`INSERT INTO thread_plan (thread_name, idx, done, text) VALUES ('a',1,0,'x')`);
  db.close();
  const store = open(p);
  const rows = store.db.prepare('SELECT name,status,kind FROM threads ORDER BY rowid').all();
  assert.deepEqual(rows.map((r) => [r.name, r.status, r.kind]),
    [['a', 'building', 'main'], ['b', 'discussing', 'main'], ['c', 'building', 'main']]);
  assert.ok(store.db.prepare('PRAGMA table_info(thread_plan)').all().some((c) => c.name === 'order_id'));
  store.close();
  assert.equal(backups(dir, 'm.db').length, 1);
});

test('the earliest known schema migrates; a name over 120 chars fails the rebuild but stays readable', (t) => {
  const dir = tmpdir(t, 'earliest');
  // earliest: the better-sqlite3-era DDL — no name-length CHECK, no later columns.
  const p = path.join(dir, 'm.db');
  const db = new DatabaseSync(p);
  db.exec('PRAGMA journal_mode=WAL; PRAGMA foreign_keys=ON');
  db.exec(EARLIEST_DDL);
  db.exec(`INSERT INTO threads (name, owner, status, prev) VALUES ('old1','o','done',NULL),('old2','o','blocked','old1'),('old3','o','todo',NULL),('old4','o','idea',NULL)`);
  db.exec(`INSERT INTO thread_plan (thread_name, idx, done, text) VALUES ('old3',1,0,'x')`);
  db.exec(`INSERT INTO thread_log (thread_name, who, what) VALUES ('old2','w','l')`);
  db.close();
  const store = open(p);
  assert.deepEqual(
    store.db.prepare('SELECT name,status,kind,space,blocked_by,prev FROM threads ORDER BY rowid').all()
      .map((r) => [r.name, r.status, r.kind, r.space, r.blocked_by, r.prev]),
    [['old1', 'done', 'main', 'public', '', null],
     ['old2', 'building', 'main', 'public', '迁移前是卡住，原因没写', 'old1'],
     ['old3', 'building', 'main', 'public', '', null],
     ['old4', 'discussing', 'main', 'public', '', null]]);
  store.close();
  assert.equal(backups(dir, 'm.db').length, 1);

  const p2 = path.join(dir, 'long.db');
  const db2 = new DatabaseSync(p2);
  db2.exec('PRAGMA journal_mode=WAL; PRAGMA foreign_keys=ON');
  db2.exec(EARLIEST_DDL);
  db2.exec(`INSERT INTO threads (name, owner, status) VALUES ('${'n'.repeat(130)}','o','doing'),('short','o','idea')`);
  db2.close();
  const seen = [];
  const orig = process.stderr.write.bind(process.stderr);
  process.stderr.write = (s) => { seen.push(s); return true; };
  let store2;
  try { store2 = open(p2); } finally { process.stderr.write = orig; }
  assert.ok(seen.some((s) => s.includes('🔴')), 'the refused migration reports itself');
  // open() did not throw; the old words are still served.
  assert.deepEqual(store2.db.prepare('SELECT substr(name,1,8) n,status FROM threads ORDER BY rowid').all()
    .map((r) => [r.n, r.status]), [['nnnnnnnn', 'doing'], ['short', 'idea']]);
  store2.close();
  assert.equal(backups(dir, 'long.db').length, 0, 'a refused migration keeps no backup');
});

test('a directory the process can write but not list (0300) still opens and migrates', (t) => {
  const dir = tmpdir(t, 'unlistable');
  const p = path.join(dir, 'm.db');
  const s = oldOpen(p); seed(s.db); s.close();
  // write+execute: the VACUUM target is creatable, readdir fails. POSIX 是 chmod
  // 0300；Windows 上照同一个意思只拒列这一个目录（不带继承），撤在 finally 里。
  const acl = process.platform === 'win32' ? new WindowsAclFixture() : null;
  if (acl) acl.deny(dir, 'RD'); else perms.restrict(dir, 0o300);
  const seen = [];
  const orig = process.stderr.write.bind(process.stderr);
  process.stderr.write = (s) => { seen.push(s); return true; };
  let store;
  try {
    if (acl) {
      let code = null;
      try { fs.readdirSync(dir); } catch (e) { code = e && e.code; }
      assert.ok(code, '拒列前提没生效：readdir 照样列得出，这一格在这台造不出来（按停点 4 报回单上）');
    }
    store = open(p);
  } finally {
    process.stderr.write = orig;
    if (acl) acl.clearDenial(dir); else perms.allow(dir, 0o700);
  }
  assert.ok(store, 'open() must not throw on a failed partial-sweep listing');
  assert.ok(seen.every((s) => !s.includes('readdir')), 'no listing error leaked as the failure reason');
  store.close();
});

test('paths with quotes and Chinese characters back up and migrate', (t) => {
  const dir = tmpdir(t, 'quote');
  const sub = path.join(dir, '用户');
  fs.mkdirSync(sub);
  const p = path.join(sub, "m'中.db");
  const s = oldOpen(p); seed(s.db); s.close();
  const store = open(p);
  assert.equal(store.db.prepare(`SELECT COUNT(*) n FROM threads WHERE status='building'`).get().n, 16);
  store.close();
  assert.equal(backups(sub, "m'中.db").length, 1, 'backup lands beside a quoted, non-ascii path');
});

test('a kill mid-flight leaves WAL rows recoverable and the backup contains them', (t) => {
  const dir = tmpdir(t, 'wal');
  const p = path.join(dir, 'm.db');
  // Child writes rows into WAL without checkpointing, says so, then SIGKILLs
  // itself. The marker rules out an ordinary error before the kill; the exit
  // result is compared against this platform's own kill, so neither a clean
  // exit nor a crash can stand in for a kill mid-flight.
  const marker = `rows-in-wal:${process.pid}`;
  const child = spawnSync(process.execPath, ['-e', `
    const {DatabaseSync} = require('node:sqlite');
    const db = new DatabaseSync(${JSON.stringify(p)});
    db.exec('PRAGMA journal_mode=WAL; PRAGMA foreign_keys=ON');
    db.exec(${JSON.stringify(BASELINE_DDL)});
    db.exec(${JSON.stringify("ALTER TABLE threads ADD COLUMN project TEXT NOT NULL DEFAULT '';ALTER TABLE threads ADD COLUMN kind TEXT NOT NULL DEFAULT '';ALTER TABLE threads ADD COLUMN parent TEXT NOT NULL DEFAULT '';ALTER TABLE threads ADD COLUMN map_item INTEGER;ALTER TABLE threads ADD COLUMN holder TEXT NOT NULL DEFAULT '';")});
    db.exec('PRAGMA wal_autocheckpoint=0');
    db.exec("INSERT INTO threads (name, owner, status) VALUES ('only-in-wal','o','doing')");
    process.stdout.write(${JSON.stringify(marker)});
    process.kill(process.pid, 'SIGKILL');
  `], { encoding: 'utf8' });
  assert.ok(child.stdout.includes(marker),
    `the child wrote the WAL rows before it was killed: stdout=${JSON.stringify(child.stdout)}`);
  assert.equal(child.stderr, '',
    `the child must not have failed on its own before the kill: ${child.stderr}`);
  if (process.platform === 'win32') {
    // Windows reports an unconditional termination as an exit code and no
    // signal; read that code off this platform instead of hard-coding a guess.
    const probe = spawnSync(process.execPath, ['-e', "process.kill(process.pid, 'SIGKILL')"]);
    assert.equal(child.signal, null,
      `a killed child reports no signal: code=${child.status} signal=${child.signal}`);
    assert.equal(child.status, probe.status,
      `the child must die of the kill, not of its own exit: code=${child.status} terminated=${probe.status}`);
  } else {
    assert.equal(child.signal, 'SIGKILL',
      `the child must die of SIGKILL, not of its own exit: code=${child.status} signal=${child.signal}`);
  }
  assert.ok(fs.existsSync(`${p}-wal`), 'WAL survives the kill');
  const store = open(p);
  assert.deepEqual(store.db.prepare(`SELECT name,status FROM threads WHERE name='only-in-wal'`).get(),
    { name: 'only-in-wal', status: 'building' });
  store.close();
  const b = backups(dir, 'm.db');
  assert.equal(b.length, 1);
  const bak = new DatabaseSync(path.join(dir, b[0]), { readOnly: true });
  assert.equal(bak.prepare(`SELECT status FROM threads WHERE name='only-in-wal'`).get().status, 'doing',
    'the backup carries the row with its pre-migration word');
  assert.equal(bak.prepare('PRAGMA integrity_check').get().integrity_check, 'ok');
  bak.close();
});

test('a SIGKILL inside VACUUM INTO leaves a .partial the next open sweeps — never the real backup name', async (t) => {
  const dir = tmpdir(t, 'partial');
  const p = path.join(dir, 'm.db');
  const s = oldOpen(p); seed(s.db, { asks: false });
  // Fat rows so the backup copy lasts long enough to be killed mid-way:
  // ~120MB of log rows keeps VACUUM INTO busy for a few hundred ms.
  s.db.exec('BEGIN');
  const fill = s.db.prepare(`INSERT INTO thread_log (thread_name, who, what) VALUES ('doing-main', 'w', ?)`);
  for (let i = 0; i < 6000; i += 1) fill.run(`fill${i} ${'x'.repeat(20000)}`);
  s.db.exec('COMMIT');
  s.db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
  s.close();

  const openSrc = `const {open} = require(${JSON.stringify(path.join(__dirname, '../src/db.js'))}); open(${JSON.stringify(p)}).close();`;
  const partialOf = () => fs.readdirSync(dir).filter((f) => f.endsWith('.partial') || f.endsWith('.partial-journal'));
  // Kill while the copy is visibly underway: kill only when the .partial has
  // grown past a few MB of the ~120MB total — VACUUM cannot have finished.
  // A signal that lands after the rename leaves no .partial at all; that
  // tells the same story (no half file wears the real name) so it counts too.
  const child = spawn(process.execPath, ['-e', openSrc]);
  t.after(() => { try { child.kill('SIGKILL'); } catch { /* already gone */ } });
  const deadline = Date.now() + 30000;
  let killed = false;
  while (Date.now() < deadline && !killed) {
    const [part] = partialOf();
    if (part && fs.statSync(path.join(dir, part)).size > 3 * 1024 * 1024) {
      child.kill('SIGKILL');
      killed = true;
    }
    await new Promise((r) => setImmediate(r));
  }
  assert.ok(killed, 'VACUUM INTO was caught mid-copy');
  await new Promise((r) => child.on('exit', r));
  const leftovers = partialOf();
  // Killed while the .partial was still small — the copy never finished,
  // so nothing may carry the finished name.
  assert.ok(leftovers.length >= 1, 'the .partial (or its journal) is left behind');
  assert.ok(backups(dir, 'm.db').every((f) => f.endsWith('.partial') || f.endsWith('.partial-journal')),
    'a half-written backup never wears the real name');
  const store = open(p);
  store.close();
  assert.equal(partialOf().length, 0, 'the next open sweeps a leftover .partial');
  assert.equal(backups(dir, 'm.db').length, 1, 'exactly one real backup ends up on disk');
  const chk = new DatabaseSync(p, { readOnly: true });
  assert.equal(chk.prepare(`SELECT COUNT(*) n FROM threads WHERE status='building'`).get().n, 16,
    'the retried migration completes');
  assert.equal(chk.prepare('SELECT COUNT(*) n FROM thread_log').get().n, 6003,
    'all log rows — seeds and fat rows — survive');
  assert.equal(chk.prepare('PRAGMA integrity_check').get().integrity_check, 'ok');
  chk.close();
});

test('a migration whose inserts silently lose rows rolls back and keeps no backup (A9)', (t) => {
  // The row-count check is the last guard: triggers smuggled into the DDL
  // make threads / thread_plan come up short. Without the check the mutant
  // commits a table missing rows — this is what A9 must not survive.
  const dir = tmpdir(t, 'mismatch');
  const { migrate, threadsDdl } = require('../src/lib/thread-two-kinds-local');
  const rules = require('../src/lib/thread-rules');
  const ddl = threadsDdl(rules);
  for (const [label, extra] of [
    ['threads', `CREATE TRIGGER skip_row BEFORE INSERT ON threads_new WHEN NEW.name='blocked-why' BEGIN SELECT RAISE(IGNORE); END;`],
    ['thread_plan', `CREATE TRIGGER del_plan AFTER INSERT ON threads_new WHEN NEW.name='todo-plan' BEGIN DELETE FROM thread_plan WHERE thread_name='todo-plan'; END;`],
  ]) {
    const p = path.join(dir, `${label}.db`);
    const s = oldOpen(p); seed(s.db); s.close();
    const before = dump(p);
    const db = new DatabaseSync(p);
    const heard = [];
    const orig = process.stderr.write.bind(process.stderr);
    process.stderr.write = (x) => { heard.push(String(x)); return true; };
    let out;
    try { out = migrate(db, { dbPath: p, ddl: ddl + extra }); }
    finally { process.stderr.write = orig; }
    assert.equal(out.migrated, false, `${label}: migration refused`);
    assert.equal(out.failed, true, label);
    assert.ok(heard.some((x) => x.includes('🔴') && x.includes('row count mismatch')),
      `${label}: the count check reports itself, got ${heard.join('').slice(0, 120)}`);
    assert.equal(db.prepare(`SELECT COUNT(*) n FROM sqlite_master WHERE name='threads_new'`).get().n, 0,
      `${label}: no threads_new residue`);
    assert.equal(db.prepare('PRAGMA foreign_keys').get().foreign_keys, 1, `${label}: foreign keys restored`);
    db.close();
    assert.deepEqual(dump(p), before, `${label}: old tables verbatim after rollback`);
    assert.equal(backups(dir, `${label}.db`).length, 0, `${label}: the taken-back backup is removed`);
  }
});

test('failure path: dangling prev keeps serving the old table, next open retries and wins', (t) => {
  const dir = tmpdir(t, 'dangling');
  const p = path.join(dir, 'm.db');
  const s = oldOpen(p); seed(s.db);
  s.db.exec('PRAGMA foreign_keys=OFF');
  s.db.exec(`UPDATE threads SET prev='ghost' WHERE name='doing-empty'`);
  s.close();
  const raw = new DatabaseSync(p);
  assert.ok(raw.prepare('PRAGMA foreign_key_check').all().length > 0, 'fixture has a real FK violation');
  raw.close();
  const store = open(p);
  assert.equal(store.db.prepare('PRAGMA foreign_keys').get().foreign_keys, 1, 'foreign keys are back on');
  assert.equal(store.thread.get.get('doing-main').status, 'doing', 'old table still serves old words');
  assert.ok(/'blocked'/.test(store.db.prepare(`SELECT sql FROM sqlite_master WHERE name='threads'`).get().sql));
  assert.equal(store.db.prepare(`SELECT COUNT(*) n FROM sqlite_master WHERE name='threads_new'`).get().n, 0, 'no threads_new residue');
  assert.equal(store.db.prepare('PRAGMA table_info(thread_log)').all().some((c) => c.name === 'phase'), false,
    'thread_log stayed old — the failed rebuild added nothing');
  assert.deepEqual(store.threadLog.byThread.all('doing-main').map((l) => l.what), ['l1'],
    'old log rows still read — the missing-phase fallback serves them (M5)');
  store.close();
  assert.equal(backups(dir, 'm.db').length, 0, 'a refused migration leaves no backup behind');
  // Fix the dangling row, next open() migrates.
  const fix = new DatabaseSync(p);
  fix.exec(`UPDATE threads SET prev=NULL WHERE name='doing-empty'`);
  fix.close();
  const again = open(p); again.close();
  assert.equal(backups(dir, 'm.db').length, 1, 'the retry takes its one backup');
});

test('a rebuild that dies mid-transaction leaves the old table verbatim', (t) => {
  const dir = tmpdir(t, 'phaseexists');
  const p = path.join(dir, 'm.db');
  const s = oldOpen(p); seed(s.db);
  s.db.exec(`ALTER TABLE thread_log ADD COLUMN phase TEXT NOT NULL DEFAULT ''`);
  s.close();
  const before = dump(p);
  const store = open(p);
  assert.equal(store.db.prepare('PRAGMA foreign_keys').get().foreign_keys, 1);
  assert.equal(store.db.prepare(`SELECT COUNT(*) n FROM sqlite_master WHERE name='threads_new'`).get().n, 0);
  store.close();
  assert.deepEqual(dump(p).threads, before.threads, 'rolled-back rebuild touched nothing');
});

test('a leftover threads_new table is dropped, not copied', (t) => {
  const dir = tmpdir(t, 'threadsnew');
  const p = path.join(dir, 'm.db');
  const s = oldOpen(p); seed(s.db);
  s.db.exec(`CREATE TABLE threads_new (x TEXT); INSERT INTO threads_new VALUES ('leftover')`);
  s.close();
  const store = open(p);
  assert.equal(store.db.prepare(`SELECT COUNT(*) n FROM threads WHERE status='building'`).get().n, 16);
  assert.equal(store.db.prepare(`SELECT COUNT(*) n FROM sqlite_master WHERE name='threads_new'`).get().n, 0,
    'the leftover temp table did not survive');
  store.close();
  const b = backups(dir, 'm.db');
  const bak = new DatabaseSync(path.join(dir, b[0]), { readOnly: true });
  assert.equal(bak.prepare('SELECT COUNT(*) n FROM threads_new').get().n, 1,
    'the backup still shows what was there before');
  bak.close();
});

test('a held write lock: old table serves, next open after release migrates', (t) => {
  const dir = tmpdir(t, 'lock');
  const p = path.join(dir, 'm.db');
  const s = oldOpen(p); seed(s.db); s.close();
  const lock = new DatabaseSync(p);
  lock.exec('BEGIN IMMEDIATE');
  const store = open(p); // does not throw
  assert.equal(store.db.prepare('PRAGMA foreign_keys').get().foreign_keys, 1);
  assert.equal(store.thread.get.get('doing-main').status, 'doing', 'old words under the lock');
  assert.equal(HomeDeliveryIndex.installed(store.db), false, 'the locked old database has no delivery schema');
  const homeBridge = { config: { kind: 'mousecrew' }, group: {} };
  attachHomeDelivered({ homeBridge, store });
  assert.equal(getHomeDelivered(homeBridge), undefined, 'no delivery service prepares tables that could not be installed');
  store.close();
  assert.equal(backups(dir, 'm.db').length, 0, 'no backup while locked');
  lock.exec('ROLLBACK');
  lock.close();
  const again = open(p);
  assert.equal(again.db.prepare(`SELECT COUNT(*) n FROM threads WHERE status='building'`).get().n, 16);
  assert.equal(HomeDeliveryIndex.installed(again.db), true, 'the next open after release installs the delivery schema');
  again.close();
  assert.equal(backups(dir, 'm.db').length, 1);
});
test('sweep removes this database\'s stale partials and leaves a prefix-sharing sibling untouched', (t) => {
  const dir = tmpdir(t, 'neighbors');
  const p = path.join(dir, 'm.db');
  const s = oldOpen(p); seed(s.db); s.close();
  // Stale halves of THIS database from an earlier interrupted run — swept.
  fs.writeFileSync(path.join(dir, 'm.db.before-two-kinds-stale.partial'), 'half-a');
  fs.writeFileSync(path.join(dir, 'm.db.before-two-kinds-stale.partial-journal'), 'half-j');
  // A neighboring database whose name shares the m.db prefix, with its own
  // leftovers — not this migration's business, bytes must survive.
  const siblingDb = path.join(dir, 'm.db-old.db');
  const s2 = oldOpen(siblingDb); seed(s2.db); s2.close();
  const siblingPartial = path.join(dir, 'm.db-old.db.before-two-kinds-zzz.partial');
  const siblingJournal = path.join(dir, 'm.db-old.db.before-two-kinds-zzz.partial-journal');
  fs.writeFileSync(siblingPartial, 'sibling-half');
  fs.writeFileSync(siblingJournal, 'sibling-journal');
  const siblingDbBytes = fs.readFileSync(siblingDb);
  const store = open(p);
  assert.equal(store.db.prepare(`SELECT COUNT(*) n FROM threads WHERE status='building'`).get().n, 16,
    'the migration still completes');
  store.close();
  assert.equal(fs.existsSync(path.join(dir, 'm.db.before-two-kinds-stale.partial')), false,
    'this database\'s stale .partial is swept');
  assert.equal(fs.existsSync(path.join(dir, 'm.db.before-two-kinds-stale.partial-journal')), false,
    'this database\'s stale .partial-journal is swept');
  assert.equal(fs.readFileSync(siblingPartial, 'utf8'), 'sibling-half',
    'the prefix-sharing sibling\'s .partial is untouched');
  assert.equal(fs.readFileSync(siblingJournal, 'utf8'), 'sibling-journal',
    'the prefix-sharing sibling\'s .partial-journal is untouched');
  assert.deepEqual(fs.readFileSync(siblingDb), siblingDbBytes, 'the sibling database itself is byte-identical');
});
