// test/old-threads-fixture.js — builds a real old-schema database on disk for
// the migration tests: the five-state threads DDL the repo used to ship, plus
// the metadata ALTERs an old production db may or may not have picked up.

const { DatabaseSync } = require('node:sqlite');
const path = require('path');

// The old schema, verbatim except for the values that came from thread-rules:
// STATES was ['idea','todo','doing','blocked','done'], NAME_MAX was 120.
const OLD_THREADS_SCHEMA = `
  CREATE TABLE threads (
    name        TEXT PRIMARY KEY CHECK (length(name) BETWEEN 1 AND 120),
    owner       TEXT NOT NULL CHECK (length(trim(owner)) > 0),
    status      TEXT NOT NULL DEFAULT 'idea'
                CHECK (status IN ('idea','todo','doing','blocked','done')),
    goal        TEXT NOT NULL DEFAULT '',
    next        TEXT NOT NULL DEFAULT '',
    blocked_by  TEXT NOT NULL DEFAULT '',
    needs_human TEXT NOT NULL DEFAULT '',
    snapshot    TEXT NOT NULL DEFAULT '',
    prev        TEXT REFERENCES threads(name),
    archived_at DATETIME,
    created_at  DATETIME DEFAULT (datetime('now')),
    updated_at  DATETIME DEFAULT (datetime('now'))
  );
  CREATE TABLE thread_plan (
    thread_name TEXT NOT NULL REFERENCES threads(name) ON DELETE CASCADE,
    idx         INTEGER NOT NULL CHECK (idx >= 1),
    done        INTEGER NOT NULL DEFAULT 0 CHECK (done IN (0, 1)),
    text        TEXT NOT NULL CHECK (length(trim(text)) > 0),
    PRIMARY KEY (thread_name, idx)
  );
  CREATE TABLE thread_log (
    id          INTEGER PRIMARY KEY,
    thread_name TEXT NOT NULL REFERENCES threads(name) ON DELETE CASCADE,
    at          DATETIME DEFAULT (datetime('now')),
    who         TEXT NOT NULL CHECK (length(trim(who)) > 0),
    what        TEXT NOT NULL CHECK (length(trim(what)) > 0)
  );
`;

// The column set as it existed after every schema-metadata ALTER an old
// production database could already have: kind/parent/project/map_item/holder
// and thread_plan.order_id arrived later, so an old db may or may not have
// them. full=false reproduces the pre-ALTER shape; migrate must cope with both.
function oldThreadInsert(db, row) {
  db.prepare(`INSERT INTO threads
    (name, owner, status, goal, next, blocked_by, needs_human, snapshot, prev)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`)
    .run(row.name, row.owner, row.status, row.goal || '', row.next || '',
      row.blocked_by || '', row.needs_human || '', row.snapshot || '', row.prev ?? null);
}

function makeOldDb(dir, { alter = true, rows = [], plans = [], logs = [], asks = true } = {}) {
  const dbPath = path.join(dir, 'old.db');
  const db = new DatabaseSync(dbPath);
  // A real old database is WAL — the app has always opened with journal_mode
  // = WAL, so fixtures that skip it stop looking like the thing they mimic
  // (the write-lock cell's WAL pragma behaves differently on a delete-mode db).
  db.exec('PRAGMA journal_mode = WAL');
  db.exec('PRAGMA foreign_keys = ON');
  db.exec(OLD_THREADS_SCHEMA);
  if (alter) {
    db.exec(`ALTER TABLE threads ADD COLUMN kind TEXT NOT NULL DEFAULT '';
      ALTER TABLE threads ADD COLUMN parent TEXT NOT NULL DEFAULT '';
      ALTER TABLE threads ADD COLUMN project TEXT NOT NULL DEFAULT '';
      ALTER TABLE threads ADD COLUMN map_item INTEGER;
      ALTER TABLE threads ADD COLUMN holder TEXT NOT NULL DEFAULT '';
      ALTER TABLE thread_plan ADD COLUMN order_id TEXT;`);
  }
  for (const row of rows) oldThreadInsert(db, row);
  if (alter) {
    for (const row of rows.filter((r) => r.kind || r.project || r.parent || r.holder)) {
      db.prepare(`UPDATE threads SET kind=?, parent=?, project=?, map_item=?, holder=? WHERE name=?`)
        .run(row.kind || '', row.parent || '', row.project || '', row.map_item ?? null, row.holder || '', row.name);
    }
  }
  for (const [name, idx, done, text] of plans) {
    db.prepare('INSERT INTO thread_plan (thread_name, idx, done, text) VALUES (?,?,?,?)')
      .run(name, idx, done, text);
  }
  for (const [name, what] of logs) {
    db.prepare(`INSERT INTO thread_log (thread_name, who, what) VALUES (?,'shu',?)`)
      .run(name, what);
  }
  if (asks) {
    db.exec(`CREATE TABLE thread_asks (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      thread TEXT NOT NULL REFERENCES threads(name) ON DELETE CASCADE ON UPDATE CASCADE,
      text TEXT NOT NULL CHECK (length(trim(text)) > 0),
      asked_by TEXT NOT NULL CHECK (length(trim(asked_by)) > 0),
      asked_at TEXT NOT NULL,
      asked_at_estimated INTEGER NOT NULL DEFAULT 0 CHECK (asked_at_estimated IN (0,1)),
      order_id TEXT, -- real DDL references work_orders; the fixture has no orders table and the thread-side FK is what the tests exercise
      state TEXT NOT NULL DEFAULT 'open' CHECK (state IN ('open','replied','closed')),
      reply_to TEXT, reply_cc TEXT, reply_text TEXT, reply_at TEXT,
      closed_by TEXT, closed_decision TEXT, closed_at TEXT)`);
    if (rows.length) {
      db.prepare('INSERT INTO thread_asks (thread, text, asked_by, asked_at) VALUES (?,?,?,?)')
        .run(rows[0].name, 'q?', 'shu', '2026-10-30');
    }
  }
  db.close();
  return dbPath;
}

module.exports = { makeOldDb, oldThreadInsert, OLD_THREADS_SCHEMA };
