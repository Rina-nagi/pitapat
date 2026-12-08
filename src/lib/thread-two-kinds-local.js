// thread-two-kinds-local.js — the threads CREATE TABLE (one copy: db.js installs it,
// migrate() rebuilds old tables with it) and the one-time two-kinds migration.
//
// This file sits in the foundation layer: it does not require the ledger
// (thread-rules). The vocabulary is handed in by db.js, which is the only place
// allowed to reach up for the rules.
//
// Migration runs inside open(), before CREATE TABLE IF NOT EXISTS and before any
// prepare, so a database written by the old five-state schema is rebuilt before
// anything tries to read it through the new vocabulary. There is no manual step.
//
// Failure path: a failure *inside* the rebuild — the
// backup target unwritable while the directory itself is writable, a count
// mismatch, a foreign-key violation, the rebuild itself throwing — rolls
// the transaction back, restores foreign_keys, prints one 🔴 line to stderr,
// and open() does NOT throw: the old table keeps serving reads, writes are
// answered 400 migration_pending by the one gate (lib/thread-migration-gate),
// and the next open() tries again. Failures the migration cannot even reach
// (a held write lock, a read-only directory — baseline's own open() throws in
// both) are not rescued either: the same family, the same bar — no better
// than baseline. Throwing here would keep the App from opening at all, which
// is worse than a threads table that refuses writes for one boot.

const fs = require('fs');
const path = require('path');

// One copy of the CREATE TABLE. db.js runs it verbatim on a fresh database;
// migrate() runs it on threads_new when rebuilding an old one. Keep the column
// set complete here — a table-level CHECK can only name columns the table owns.
// Every legal value (states, spaces, kinds) is handed in by db.js.
function threadsDdl({ PUBLIC_STATES, PRIVATE_STATES, SPACES, KINDS, NAME_MAX }) {
  const publicKinds = KINDS.map((k) => `'${k}'`).join(', ');
  const spaceList = SPACES.map((space) => `'${space}'`).join(', ');
  const spaceCheck = SPACES.map((space) => (space === 'public'
    ? `(space = '${space}' AND status IN (${PUBLIC_STATES.map((s) => `'${s}'`).join(', ')}) AND kind IN (${publicKinds}))`
    : `(space = '${space}' AND status IN (${PRIVATE_STATES.map((s) => `'${s}'`).join(', ')}) AND kind = '')`)).join(' OR ');
  return `
  CREATE TABLE IF NOT EXISTS threads (
    -- Bounded because the name goes in a URL and in every list line.
    name        TEXT PRIMARY KEY CHECK (length(name) BETWEEN 1 AND ${NAME_MAX}),
    owner       TEXT NOT NULL CHECK (length(trim(owner)) > 0),
    -- Two kinds of thread. public: shared, main or branch. private: one mouse's
    -- own (the App-side gate decides who may see it; here it is just a column).
    space       TEXT NOT NULL DEFAULT 'public'
                CHECK (space IN (${spaceList})),
    status      TEXT NOT NULL DEFAULT 'discussing',
    kind        TEXT NOT NULL DEFAULT 'main',
    goal        TEXT NOT NULL DEFAULT '',
    -- One next action, concrete enough to start on. On a discussing public
    -- thread this is "定到哪了" — settled below keeps its last shape at promote.
    next        TEXT NOT NULL DEFAULT '',
    blocked_by  TEXT NOT NULL DEFAULT '',
    needs_human TEXT NOT NULL DEFAULT '',
    -- Written only by /finish, and required before status may become 'done'.
    snapshot    TEXT NOT NULL DEFAULT '',
    -- Set at promote: the design doc path, and the last "settled" next, so the
    -- discussion card can show where the conversation had landed.
    design_doc  TEXT NOT NULL DEFAULT '',
    settled     TEXT NOT NULL DEFAULT '',
    -- One-way index: a new thread points at the old one.
    prev        TEXT REFERENCES threads(name),
    project     TEXT NOT NULL DEFAULT '',
    parent      TEXT NOT NULL DEFAULT '',
    map_item    INTEGER,
    holder      TEXT NOT NULL DEFAULT '',
    -- Archive is a soft delete. There is no hard delete and there will not be one.
    archived_at DATETIME,
    created_at  DATETIME DEFAULT (datetime('now')),
    updated_at  DATETIME DEFAULT (datetime('now')),
    -- The (space, status, kind) triple is checked as a whole: no single-column
    -- update can reach an illegal combination.
    CHECK (${spaceCheck})
  );
`;
}

// Every column the new schema writes, in order — the dynamic INSERT SELECT is
// built from this so a db that never ran schema-metadata's ALTERs still migrates.
const COLUMNS = [
  'name', 'owner', 'space', 'status', 'kind', 'goal', 'next', 'blocked_by',
  'needs_human', 'snapshot', 'design_doc', 'settled', 'prev', 'project',
  'parent', 'map_item', 'holder', 'archived_at', 'created_at', 'updated_at',
];

const MIGRATED_MARK = `'discussing'`;

function threadsTableSql(db) {
  const row = db.prepare(
    `SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'threads'`,
  ).get();
  return row ? row.sql : null;
}

function columnNames(db, table) {
  return new Set(db.prepare(`PRAGMA table_info(${table})`).all().map((c) => c.name));
}

// The status word translation, written in one place. 'idea' and 'doing' were
// the old public meanings; 'blocked' folds into building + blocked_by; 'todo'
// splits on whether the thread already had a plan; 'done' is unchanged. A
// non-main kind with a real status meant "branch at work" — always building.
function statusExpr(hasPlanCount) {
  return `CASE
    WHEN status = 'done' THEN 'done'
    WHEN kind = 'branch' THEN 'building'
    WHEN status = 'doing' THEN 'building'
    WHEN status = 'blocked' THEN 'building'
    WHEN status = 'todo' AND ${hasPlanCount} > 0 THEN 'building'
    WHEN status IN ('idea', 'todo') THEN 'discussing'
    ELSE status END`;
}

// Removes half-written backup files this migration may have left behind
// (a VACUUM cut short by disk-full or SIGKILL). Best effort: when the
// directory cannot even be listed (e.g. a 0300 mode — writable, unreadable)
// the sweep is skipped and the migration proceeds; the failure path must
// never throw from here, or open() would fail where baseline boots fine.
function sweepPartials(dir, base) {
  let entries;
  try { entries = fs.readdirSync(dir); } catch { return; }
  for (const f of entries.filter(
    (n) => n.startsWith(`${base}.before-two-kinds-`) && (n.endsWith('.partial') || n.endsWith('.partial-journal')),
  )) {
    try { fs.unlinkSync(path.join(dir, f)); } catch { /* best effort */ }
  }
}

function migrate(db, { dbPath, ensureSchema = () => {}, ddl } = {}) {
  // A database with no threads table at all is brand new: CREATE TABLE IF NOT
  // EXISTS will install the schema itself, so there is nothing to migrate.
  const sql = threadsTableSql(db);
  if (sql == null || sql.includes(MIGRATED_MARK)) return { migrated: false };

  let keepBackup = null;
  try {
    ensureSchema(db);

    const counts = {};
    for (const t of ['threads', 'thread_plan', 'thread_log', 'thread_asks']) {
      counts[t] = db.prepare(
        `SELECT COUNT(*) AS n FROM sqlite_master WHERE type='table' AND name=?`,
      ).get(t).n
        ? db.prepare(`SELECT COUNT(*) AS n FROM ${t}`).get().n
        : null;
    }

    // Backup first, outside the transaction (VACUUM cannot run inside one) and
    // as a bound parameter (paths with a quote in them exist). The file lands
    // under a .partial name and is renamed once it is complete: a VACUUM cut
    // short (disk full, SIGKILL) leaves a half file that must never wear the
    // real backup name, and the partials get cleaned on the next run.
    const stamp = new Date().toISOString().replace(/[:.]/g, '-');
    const backupPath = `${dbPath}.before-two-kinds-${stamp}`;
    const partialPath = `${backupPath}.partial`;
    sweepPartials(path.dirname(dbPath), path.basename(dbPath));
    db.prepare('VACUUM INTO ?').run(partialPath);
    fs.renameSync(partialPath, backupPath);
    keepBackup = backupPath;

    const have = columnNames(db, 'threads');
    const planCount = 'COALESCE((SELECT COUNT(*) FROM thread_plan p WHERE p.thread_name = threads.name), 0)';
    const select = COLUMNS.map((c) => {
      switch (c) {
        case 'space': return `'public' AS space`;
        case 'status': return `${statusExpr(planCount)} AS status`;
        case 'kind': return `CASE WHEN kind = 'branch' THEN 'branch' ELSE 'main' END AS kind`;
        case 'blocked_by':
          return `CASE WHEN status = 'blocked' AND (blocked_by IS NULL OR trim(blocked_by) = '')
            THEN '迁移前是卡住，原因没写' ELSE blocked_by END AS blocked_by`;
        default:
          return have.has(c) ? c : `'' AS ${c}`;
      }
    }).join(', ');

    // foreign_keys must be OFF before the transaction (it is a no-op inside
    // one) because DROP TABLE threads would otherwise cascade into thread_log —
    // and thread_log is append-only by trigger, so the drop refuses.
    db.exec('PRAGMA foreign_keys = OFF');
    db.exec('BEGIN IMMEDIATE');
    // A threads_new that survived a killed migration is our own leftover —
    // without this the retry would fail on "table already exists" forever.
    db.exec('DROP TABLE IF EXISTS threads_new');
    db.exec(ddl.replace('CREATE TABLE IF NOT EXISTS threads', 'CREATE TABLE threads_new'));
    db.prepare(
      `INSERT INTO threads_new (rowid, ${COLUMNS.join(', ')}) SELECT rowid, ${select} FROM threads`,
    ).run();
    db.exec('DROP TABLE threads');
    db.exec('ALTER TABLE threads_new RENAME TO threads');
    db.exec(`ALTER TABLE thread_log ADD COLUMN phase TEXT NOT NULL DEFAULT ''`);
    // foreign_key_check without an argument scans every table — orphans in
    // unrelated tables (a work_order pointing at a dropped project) would trap
    // this migration in the failure path forever, and the contract's check is
    // scoped to the four tables it rebuilt.
    const violations = Object.keys(counts).filter((t) => counts[t] !== null)
      .flatMap((t) => db.prepare(`PRAGMA foreign_key_check(${t})`).all());
    if (violations.length) {
      throw new Error(`foreign_key_check non-empty after rebuild (${violations.length} rows)`);
    }
    for (const t of ['threads', 'thread_plan', 'thread_log', 'thread_asks']) {
      if (counts[t] === null) continue;
      const n = db.prepare(`SELECT COUNT(*) AS n FROM ${t}`).get().n;
      if (n !== counts[t]) {
        throw new Error(`row count mismatch on ${t}: ${counts[t]} -> ${n}`);
      }
    }
    db.exec('COMMIT');
    db.exec('PRAGMA foreign_keys = ON');
    return { migrated: true, backup: path.basename(backupPath) };
  } catch (error) {
    // One failure path for everything above — backup refusal, a held write
    // lock, a rebuild that dies mid-transaction. Roll back if a transaction is
    // open, restore foreign keys, print the one 🔴 line, and let open() carry
    // on serving the old table.
    try { db.exec('ROLLBACK'); } catch { /* no transaction open */ }
    try { db.exec('PRAGMA foreign_keys = ON'); } catch { /* best effort */ }
    // A backup taken before the throw is not kept — three crashed boots would
    // otherwise litter the directory with three identical copies. The same for
    // a half-written .partial (and the journal SQLite may leave beside it):
    // it must not survive wearing a name that looks finished.
    if (keepBackup) try { fs.unlinkSync(keepBackup); } catch { /* best effort */ }
    sweepPartials(path.dirname(dbPath), path.basename(dbPath));
    // The reason only — never row content, never the token, never the
    // contents of another file (SQLite's own message may carry the path).
    process.stderr.write(`🔴 thread two-kinds migration failed: ${error.message}\n`);
    return { migrated: false, failed: true };
  }
}

module.exports = { threadsDdl, migrate };
