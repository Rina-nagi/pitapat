    CREATE TABLE IF NOT EXISTS threads (
      name        TEXT PRIMARY KEY,
      owner       TEXT NOT NULL CHECK (length(trim(owner)) > 0),
      -- Five states, enforced by the database. Free-text status drifts into dozens of
      -- phrasings and then nobody can filter on it. An enum is cruel and also a mercy.
      status      TEXT NOT NULL DEFAULT 'idea'
                  CHECK (status IN ('idea', 'todo', 'doing', 'blocked', 'done')),
      goal        TEXT NOT NULL DEFAULT '',
      -- One next action, concrete enough to start on. This is the handle you leave behind.
      next        TEXT NOT NULL DEFAULT '',
      blocked_by  TEXT NOT NULL DEFAULT '',
      -- Waiting on a person, not on another thread. Kept separate so a board can show it.
      needs_human TEXT NOT NULL DEFAULT '',
      -- Written only by /finish, and required before status may become 'done'.
      snapshot    TEXT NOT NULL DEFAULT '',
      -- One-way index: a new thread points at the old one. Deliberately not bidirectional —
      -- two writes to keep in step is two chances to end up half-updated.
      prev        TEXT REFERENCES threads(name),
      -- Archive is a soft delete. There is no hard delete and there will not be one.
      archived_at DATETIME,
      created_at  DATETIME DEFAULT (datetime('now')),
      updated_at  DATETIME DEFAULT (datetime('now'))
    );

    -- The plan is current state, not history: ticking a box is an edit, and un-ticking one
    -- has to be possible too, because "where we are now" can be wrong.
    CREATE TABLE IF NOT EXISTS thread_plan (
      thread_name TEXT NOT NULL REFERENCES threads(name) ON DELETE CASCADE,
      idx         INTEGER NOT NULL CHECK (idx >= 1),
      done        INTEGER NOT NULL DEFAULT 0 CHECK (done IN (0, 1)),
      text        TEXT NOT NULL CHECK (length(trim(text)) > 0),
      PRIMARY KEY (thread_name, idx)
    );

    -- The log is history. One line per real step, append-only.
    CREATE TABLE IF NOT EXISTS thread_log (
      id          INTEGER PRIMARY KEY,
      thread_name TEXT NOT NULL REFERENCES threads(name) ON DELETE CASCADE,
      at          DATETIME DEFAULT (datetime('now')),
      who         TEXT NOT NULL CHECK (length(trim(who)) > 0),
      what        TEXT NOT NULL CHECK (length(trim(what)) > 0)
    );

    -- Append-only is enforced here rather than in the route, because a rule that lives in
    -- one handler is a rule until someone writes a second handler. Nobody can rewrite or
    -- remove a log line — including whoever wrote it, five seconds later, having realised
    -- it was wrong. The correction goes on the next line.
    --
    -- This is also why archiving is a soft delete: SQLite has no DISABLE TRIGGER, so the
    -- only way to hard-delete would be DROP TRIGGER → delete → recreate, and for those few
    -- seconds the door is genuinely unlocked. Taking the lock off the door to empty the bin
    -- is not a trade worth making for a bin nobody needs emptied.
    CREATE TRIGGER IF NOT EXISTS thread_log_no_update
      BEFORE UPDATE ON thread_log
      BEGIN SELECT RAISE(ABORT, 'thread_log is append-only'); END;

    CREATE TRIGGER IF NOT EXISTS thread_log_no_delete
      BEFORE DELETE ON thread_log
      BEGIN SELECT RAISE(ABORT, 'thread_log is append-only'); END;

    CREATE INDEX IF NOT EXISTS idx_threads_owner ON threads(owner);
    CREATE INDEX IF NOT EXISTS idx_threads_status ON threads(status);
    CREATE INDEX IF NOT EXISTS idx_thread_log_name ON thread_log(thread_name, id);
