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

    -- A thread is a piece of work that can be put down and picked back up. Orders are for
    -- work that goes through the board; threads are for everything that does not — the idea
    -- from last night, the half-finished thing, the one you will get back to. Those are the
    -- ones that get lost, because nothing was ever opened for them.
    --
    -- Every constraint below is load-bearing. See lib/thread-rules.js for why each exists.
    CREATE TABLE IF NOT EXISTS threads (
      -- Bounded because the name goes in a URL and in every list line. Unbounded, one
      -- thread with a pasted paragraph for a name makes the whole list unreadable.
      name        TEXT PRIMARY KEY CHECK (length(name) BETWEEN 1 AND 120),
      owner       TEXT NOT NULL CHECK (length(trim(owner)) > 0),
      -- Five states, enforced by the database. Free-text status drifts into dozens of
      -- phrasings and then nobody can filter on it. An enum is cruel and also a mercy.
      status      TEXT NOT NULL DEFAULT 'idea'
                  CHECK (status IN ('idea','todo','doing','blocked','done')),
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
