// db.js — one SQLite file. No migrations framework on purpose: added columns go
// through idempotent ALTERs, all of them before createStore prepares a statement.
// The threads table is the exception — the two-kinds vocabulary is rebuilt once
// by lib/thread-two-kinds-local.js before any prepare.

// The state list lives in one place. Repeating it in the CHECK constraint would mean a
// second copy that only disagrees with the first once somebody adds a state — and the
// disagreement would surface as a write failing for a value the code believes is legal.
const { NAME_MAX, PUBLIC_STATES, PRIVATE_STATES, SPACES, KINDS } = require('./lib/thread-rules');
const { threadsDdl, migrate } = require('./lib/thread-two-kinds-local');
const { createStore } = require('./lib/db-store');
const { TERMINAL_STATES } = require('./lib/order-state-machine');
const { wrapPrepare } = require('./lib/request-budget');
const { configureConnection } = require('./lib/db-connection');
const { prepareSearchWrites } = require('./lib/message-search-index');
const { attachMaintenance } = require('./lib/db-maintenance');
const { inspectDatabase, isCorrupt, corruptFail, corruptGuard, corruptFailure, openReadWrite } = require('./lib/db-health');

// The vocabulary lives in the ledger; this file is allowed to reach up and
// hands the words down to the foundation so it never has to look up itself.
const THREADS_SCHEMA = threadsDdl({ PUBLIC_STATES, PRIVATE_STATES, SPACES, KINDS, NAME_MAX });
const THREAD_ARCHIVED_EXPR = '(archived_at IS NOT NULL)';
const { ensure: ensureMetadataSchema } = require('./lib/schema-metadata');
const fs = require('fs');

function open(dbPath) {
  // 库在才体检，只读连接（读写连接一关就会把 -wal 合进去）。
  const existing = fs.existsSync(dbPath) ? inspectDatabase(dbPath) : null;
  if (existing && !existing.ok) throw corruptFailure(dbPath, existing.detail);
  return openReadWrite(dbPath, (db) => build(dbPath, db));
}

function build(dbPath, db) {
  wrapPrepare();
  const guard = corruptGuard(dbPath, db);
  guard(() => configureConnection(db));

  // One-time threads rebuild before CREATE TABLE / any prepare (see
  // thread-two-kinds-local.js for the failure path). open() carries the
  // result on the store: threadsMigrationFailed stays true for this process
  // and the migration gate answers thread writes 400 while reads keep
  // working. The next open() retries the rebuild.
  const mig = guard(() => migrate(db, { dbPath, ensureSchema: ensureMetadataSchema, ddl: THREADS_SCHEMA }));

  let transactionDepth = 0;
  function transaction(fn) {
    if (typeof fn !== 'function') throw new TypeError('transaction requires a function');
    return function runTransaction(...args) {
      const depth = transactionDepth;
      const savepoint = `mousecrew_${depth}`;
      db.exec(depth === 0 ? 'BEGIN IMMEDIATE' : `SAVEPOINT ${savepoint}`);
      transactionDepth += 1;
      try {
        const result = fn.apply(this, args);
        db.exec(depth === 0 ? 'COMMIT' : `RELEASE SAVEPOINT ${savepoint}`);
        return result;
      } catch (error) {
        if (depth === 0) {
          db.exec('ROLLBACK');
        } else {
          db.exec(`ROLLBACK TO SAVEPOINT ${savepoint}`);
          db.exec(`RELEASE SAVEPOINT ${savepoint}`);
        }
        throw error;
      } finally {
        transactionDepth = depth;
      }
    };
  }

  guard(() => db.exec(`
    CREATE TABLE IF NOT EXISTS messages (
      id INTEGER PRIMARY KEY,
      channel TEXT NOT NULL,
      role TEXT NOT NULL,
      content TEXT NOT NULL,
      ts DATETIME DEFAULT (datetime('now')),
      metadata TEXT
    );

    CREATE TABLE IF NOT EXISTS meetings (
      id TEXT PRIMARY KEY,
      topic TEXT NOT NULL,
      initiator TEXT NOT NULL,
      members TEXT NOT NULL,
      status TEXT NOT NULL CHECK (status IN ('open', 'paused', 'ended')),
      created_at TEXT NOT NULL,
      archive_file TEXT,
      archived_message_id INTEGER NOT NULL DEFAULT 0,
      conclusion TEXT,
      conclusion_revision INTEGER NOT NULL DEFAULT 0,
      archived_conclusion_revision INTEGER NOT NULL DEFAULT 0,
      next_member INTEGER NOT NULL DEFAULT 0,
      round_seen TEXT NOT NULL DEFAULT '[]',
      round_skips TEXT NOT NULL DEFAULT '[]',
      cursors TEXT NOT NULL DEFAULT '{}'
    );

    CREATE TABLE IF NOT EXISTS meeting_requests (
      id TEXT PRIMARY KEY,
      topic TEXT NOT NULL,
      requester TEXT NOT NULL,
      members TEXT NOT NULL,
      reason TEXT NOT NULL DEFAULT '',
      status TEXT NOT NULL CHECK (status IN ('pending', 'approved', 'rejected')),
      created_at TEXT NOT NULL,
      resolved_at TEXT,
      decision_reason TEXT,
      meeting_id TEXT REFERENCES meetings(id)
    );

    CREATE UNIQUE INDEX IF NOT EXISTS idx_meeting_requests_pending_requester
      ON meeting_requests(requester) WHERE status = 'pending';

    CREATE TABLE IF NOT EXISTS projects (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      prefix TEXT,
      description TEXT,
      created_at DATETIME DEFAULT (datetime('now'))
    );

    CREATE TABLE IF NOT EXISTS work_orders (
      id TEXT PRIMARY KEY,
      project_id TEXT REFERENCES projects(id),
      parent_order_id TEXT REFERENCES work_orders(id),
      title TEXT NOT NULL,
      description TEXT,
      status TEXT NOT NULL DEFAULT 'draft',
      assignee TEXT,
      repo TEXT,
      priority INTEGER DEFAULT 0,
      commit_hash TEXT,
      git_branch TEXT,
      files_changed TEXT,
      blocked_by TEXT,
      pause_reason TEXT,
      needs_restart INTEGER DEFAULT 1,
      audit_revision INTEGER NOT NULL DEFAULT 0,
      frozen INTEGER NOT NULL DEFAULT 0,
      timeline TEXT,
      created_by TEXT,
      created_at DATETIME DEFAULT (datetime('now')),
      updated_at DATETIME DEFAULT (datetime('now')),
      completed_at DATETIME
    );

    CREATE TABLE IF NOT EXISTS agent_logs (
      id INTEGER PRIMARY KEY,
      work_order_id TEXT NOT NULL REFERENCES work_orders(id),
      agent_name TEXT NOT NULL,
      action TEXT NOT NULL,
      detail TEXT,
      ts DATETIME DEFAULT (datetime('now'))
    );

    CREATE TABLE IF NOT EXISTS order_revisions (
      order_id TEXT NOT NULL REFERENCES work_orders(id),
      audit_revision INTEGER NOT NULL,
      git_branch TEXT,
      commit_hash TEXT,
      files_changed TEXT,
      frozen_by TEXT NOT NULL,
      frozen_at DATETIME DEFAULT (datetime('now')),
      PRIMARY KEY (order_id, audit_revision)
    );

    -- A thread is the work that is not an order — the idea from last night, the
    -- half-finished thing. Its CREATE TABLE lives in lib/thread-two-kinds-local.js
    -- so the migration rebuild and the fresh install can never drift.
    ${'' + THREADS_SCHEMA + ''}

    -- The plan is current state, not history: un-ticking has to be possible
    -- because "where we are now" can be wrong.
    CREATE TABLE IF NOT EXISTS thread_plan (
      thread_name TEXT NOT NULL REFERENCES threads(name) ON DELETE CASCADE,
      idx         INTEGER NOT NULL CHECK (idx >= 1),
      done        INTEGER NOT NULL DEFAULT 0 CHECK (done IN (0, 1)),
      text        TEXT NOT NULL CHECK (length(trim(text)) > 0),
      PRIMARY KEY (thread_name, idx)
    );

    -- The log is history, append-only. phase is the thread's status the moment
    -- the line was written — discussion-period lines stay folded behind the
    -- promoted thread's card.
    CREATE TABLE IF NOT EXISTS thread_log (
      id          INTEGER PRIMARY KEY,
      thread_name TEXT NOT NULL REFERENCES threads(name) ON DELETE CASCADE,
      at          DATETIME DEFAULT (datetime('now')),
      who         TEXT NOT NULL CHECK (length(trim(who)) > 0),
      what        TEXT NOT NULL CHECK (length(trim(what)) > 0),
      phase       TEXT NOT NULL DEFAULT ''
    );

    -- Append-only by trigger, not by route: nobody can rewrite or remove a log
    -- line, the correction goes on the next line. Soft-delete archiving exists
    -- for the same reason — SQLite has no DISABLE TRIGGER, and taking the lock
    -- off the door to empty the bin is not a trade worth making.
    CREATE TRIGGER IF NOT EXISTS thread_log_no_update
      BEFORE UPDATE ON thread_log
      BEGIN SELECT RAISE(ABORT, 'thread_log is append-only'); END;

    CREATE TRIGGER IF NOT EXISTS thread_log_no_delete
      BEFORE DELETE ON thread_log
      BEGIN SELECT RAISE(ABORT, 'thread_log is append-only'); END;

    -- One row per model call: who asked, which provider/model, and the token
    -- counts. list_price_usd is the price-list number pi reports — with a
    -- subscription login nothing was actually charged, so the column is named
    -- after what it is. Append-only like thread_log: never corrected, never
    -- removed; a wrong row is answered by the next row, not by editing this one.
    CREATE TABLE IF NOT EXISTS usage_rows (
      id                INTEGER PRIMARY KEY,
      ts                TEXT NOT NULL,
      agent             TEXT NOT NULL,
      provider          TEXT,
      model             TEXT,
      input_tokens      INTEGER,
      cache_read_tokens  INTEGER,
      cache_write_tokens INTEGER,
      output_tokens     INTEGER,
      reasoning_tokens  INTEGER,
      list_price_usd    REAL,
      turn_id           TEXT,
      source            TEXT
    );

    CREATE TRIGGER IF NOT EXISTS usage_rows_no_update
      BEFORE UPDATE ON usage_rows
      BEGIN SELECT RAISE(ABORT, 'usage_rows is append-only'); END;

    CREATE TRIGGER IF NOT EXISTS usage_rows_no_delete
      BEFORE DELETE ON usage_rows
      BEGIN SELECT RAISE(ABORT, 'usage_rows is append-only'); END;

    CREATE INDEX IF NOT EXISTS idx_usage_ts ON usage_rows(ts);
    CREATE INDEX IF NOT EXISTS idx_usage_agent_ts ON usage_rows(agent, ts);
    CREATE INDEX IF NOT EXISTS idx_usage_model_ts ON usage_rows(model, ts);

    CREATE INDEX IF NOT EXISTS idx_messages_channel ON messages(channel, ts);
    CREATE INDEX IF NOT EXISTS idx_meetings_created ON meetings(created_at);
    CREATE INDEX IF NOT EXISTS idx_orders_status ON work_orders(status);
    CREATE INDEX IF NOT EXISTS idx_orders_assignee ON work_orders(assignee);
    CREATE INDEX IF NOT EXISTS idx_orders_blocked ON work_orders(blocked_by);
    CREATE INDEX IF NOT EXISTS idx_logs_order ON agent_logs(work_order_id);
    CREATE INDEX IF NOT EXISTS idx_threads_owner ON threads(owner);
    CREATE INDEX IF NOT EXISTS idx_threads_status ON threads(status);
    CREATE INDEX IF NOT EXISTS idx_thread_log_name ON thread_log(thread_name, id);
  `));

  // Idempotent column adds for databases created by an older version.
  for (const sql of [
    'ALTER TABLE work_orders ADD COLUMN repo TEXT',
    'ALTER TABLE work_orders ADD COLUMN git_branch TEXT',
    'ALTER TABLE work_orders ADD COLUMN audit_revision INTEGER NOT NULL DEFAULT 0',
    'ALTER TABLE work_orders ADD COLUMN frozen INTEGER NOT NULL DEFAULT 0',
    'ALTER TABLE projects ADD COLUMN prefix TEXT',
    // Every usage row also says subscription/metered/unknown and who
    // woke the turn up. NULL on rows from before these columns existed — the
    // read side counts them as 'unknown' / no caller.
    'ALTER TABLE usage_rows ADD COLUMN billing TEXT',
    'ALTER TABLE usage_rows ADD COLUMN caller TEXT',
  ]) {
    try { db.exec(sql); } catch (error) { if (isCorrupt(error)) corruptFail(dbPath, db, error); /* 列已在 */ }
  }
  // A statement prepared before an ALTER returns the old column list from its
  // first .all() (node:sqlite), so the other modules' columns go in here too.
  ensureMetadataSchema(db);

  // The index shapes below name the new columns; the tables themselves can be
  // older — a database whose threads migration failed has no space on threads,
  // and one the old backend left behind can carry a thread_log with no phase
  // (the readers fall back there, and boot must not die building the index).
  const columnExists = (table, column) => db.prepare(`PRAGMA table_info(${table})`).all()
    .some((field) => field.name === column);
  const threadsPaged = !mig.failed && columnExists('threads', 'space');
  const logPhased = columnExists('thread_log', 'phase');

  for (const [sql, warning] of [
    [`CREATE INDEX IF NOT EXISTS idx_messages_session
      ON messages(channel, (CASE WHEN json_valid(metadata) THEN json_extract(metadata, '$.localSessionId') END))
      WHERE role != 'assistant'`, '会话记录索引暂未建立：数据库正被另一连接锁住，下次开库重试。\n'],
    ['CREATE INDEX IF NOT EXISTS idx_threads_parent ON threads(parent)', '线程分支索引暂未建立：数据库正被另一连接锁住，下次开库重试。\n'],
    ['CREATE INDEX IF NOT EXISTS idx_orders_created_id ON work_orders(created_at, id)', '工单翻页索引暂未建立：数据库正被另一连接锁住，下次开库重试。\n'],
    ['CREATE INDEX IF NOT EXISTS idx_orders_thread ON work_orders(thread, created_at, id)', '工单线程索引暂未建立：数据库正被另一连接锁住，下次开库重试。\n'],
    [`CREATE INDEX IF NOT EXISTS idx_orders_open ON work_orders(created_at, id) WHERE status NOT IN (${TERMINAL_STATES.map(state => `'${state}'`).join(', ')})`, '工单在途索引暂未建立：数据库正被另一连接锁住，下次开库重试。\n'],
    // kind is part of the index-driving equality (a page asking one kind must
    // not walk rows of the other kind); the mapped indexes additionally carry
    // (map_item IS NOT NULL) so a mapped=1 read never crosses unmapped rows.
    // They live in this guarded batch because the two-kinds migration rebuilds
    // threads wholesale and user indexes die with the old table — they are
    // re-created here on every boot. On a migration-failed database space does
    // not exist: they fail to build, the BUSY branch below does not cover that,
    // so they are skipped entirely there (the reads scan instead — correct,
    // allowed to be slow).
    ...(threadsPaged ? [
      [`CREATE INDEX IF NOT EXISTS idx_threads_space_archived_page ON threads(space, kind, status, ${THREAD_ARCHIVED_EXPR}, updated_at, name)`, '线程按需读索引暂未建立：数据库正被另一连接锁住，下次开库重试。\n'],
      [`CREATE INDEX IF NOT EXISTS idx_threads_space_owner_archived_page ON threads(space, kind, status, owner, ${THREAD_ARCHIVED_EXPR}, updated_at, name)`, '线程按需读索引暂未建立：数据库正被另一连接锁住，下次开库重试。\n'],
      [`CREATE INDEX IF NOT EXISTS idx_threads_space_mapped_archived_page ON threads(space, kind, (map_item IS NOT NULL), status, ${THREAD_ARCHIVED_EXPR}, updated_at, name)`, '线程按需读索引暂未建立：数据库正被另一连接锁住，下次开库重试。\n'],
      [`CREATE INDEX IF NOT EXISTS idx_threads_space_mapped_owner_archived_page ON threads(space, kind, (map_item IS NOT NULL), status, owner, ${THREAD_ARCHIVED_EXPR}, updated_at, name)`, '线程按需读索引暂未建立：数据库正被另一连接锁住，下次开库重试。\n'],
      [`CREATE INDEX IF NOT EXISTS idx_threads_project_archived_page ON threads(project, kind, (map_item IS NOT NULL), status, ${THREAD_ARCHIVED_EXPR}, updated_at, name)`, '线程按需读索引暂未建立：数据库正被另一连接锁住，下次开库重试。\n'],
      [`CREATE INDEX IF NOT EXISTS idx_threads_parent_archived_page ON threads(parent, status, ${THREAD_ARCHIVED_EXPR}, updated_at, name)`, '线程按需读索引暂未建立：数据库正被另一连接锁住，下次开库重试。\n'],
      ['CREATE INDEX IF NOT EXISTS idx_threads_map_item ON threads(map_item)', '线程按需读索引暂未建立：数据库正被另一连接锁住，下次开库重试。\n'],
      ['CREATE INDEX IF NOT EXISTS idx_threads_counts ON threads(space, archived_at, project, kind, status)', '线程按需读索引暂未建立：数据库正被另一连接锁住，下次开库重试。\n'],
    ] : []),
    ...(logPhased ? [
      ['CREATE INDEX IF NOT EXISTS idx_thread_log_phase ON thread_log(thread_name, phase, id)', '线程按需读索引暂未建立：数据库正被另一连接锁住，下次开库重试。\n'],
    ] : []),
  ]) {
    try {
      guard(() => db.exec(sql));
    } catch (error) {
      const SQLITE_BUSY = 5;
      if ((error.errcode & 0xff) !== SQLITE_BUSY) throw error;
      process.stderr.write(warning);
    }
  }

  prepareSearchWrites(db);
  require('./lib/HomeDeliveryIndex').ensure(db);
  const store = createStore(db, transaction);
  store.threadsMigrationFailed = mig.failed === true;
  return attachMaintenance({ ...store, db, transaction, close: () => db.close() }, dbPath);
}

module.exports = { open, THREAD_ARCHIVED_EXPR };
