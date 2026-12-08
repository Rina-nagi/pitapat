// db-store.js — the prepared-statement groups behind open()'s store object.
//
// One class, one file: db.js owns connection open, pragmas, the threads
// migration call, the DDL install and the transaction helper; this file owns
// nothing but "which statements exist and how each group is built". Groups
// are built exactly the way db.js used to build them — statements prepare at
// open() and a missing table throws.
//
// The one exception is lazy(): statements that name the NEW two-kinds columns
// (space/kind/design_doc/settled, thread_log.phase) would throw at prepare
// time on a database whose migration is still pending or just failed. Those
// defer to first use so open() stays alive on the failure path; threadLog
// reads additionally carry an old-shape fallback (an old line has no phase —
// "not folded"), so reads keep working.

function createStore(db, transaction) {
  const msg = {
    insert: db.prepare('INSERT INTO messages (channel, role, content, ts, metadata) VALUES (?, ?, ?, ?, ?)'),
    recent: db.prepare('SELECT content, metadata, ts, role FROM messages WHERE channel = ? ORDER BY ts DESC, id DESC LIMIT ?'),
    all: db.prepare('SELECT id, content, metadata, ts, role FROM messages WHERE channel = ? ORDER BY id ASC'),
    after: db.prepare('SELECT id, content, metadata, ts, role FROM messages WHERE channel = ? AND id > ? ORDER BY id ASC'),
    latestId: db.prepare('SELECT COALESCE(MAX(id), 0) AS id FROM messages WHERE channel = ?'),
  };

  const meeting = {
    all: db.prepare('SELECT * FROM meetings ORDER BY created_at ASC'),
    get: db.prepare('SELECT * FROM meetings WHERE id = ?'),
    create: db.prepare(`INSERT INTO meetings
      (id, topic, initiator, members, status, created_at, next_member, round_seen, round_skips, cursors)
      VALUES (@id, @topic, @initiator, @members, @status, @created_at, @next_member, @round_seen, @round_skips, @cursors)`),
    save: db.prepare(`UPDATE meetings SET
      topic = @topic, members = @members, status = @status, archive_file = @archive_file,
      archived_message_id = @archived_message_id, conclusion = @conclusion,
      conclusion_revision = @conclusion_revision,
      archived_conclusion_revision = @archived_conclusion_revision,
      next_member = @next_member, round_seen = @round_seen,
      round_skips = @round_skips, cursors = @cursors
      WHERE id = @id`),
  };

  const meetingRequest = {
    pending: db.prepare("SELECT * FROM meeting_requests WHERE status = 'pending' ORDER BY created_at ASC"),
    resolved: db.prepare(`SELECT * FROM meeting_requests
      WHERE status IN ('approved', 'rejected')
      ORDER BY resolved_at DESC, id DESC LIMIT ?`),
    get: db.prepare('SELECT * FROM meeting_requests WHERE id = ?'),
    pendingByRequester: db.prepare("SELECT * FROM meeting_requests WHERE requester = ? AND status = 'pending'"),
    create: db.prepare(`INSERT INTO meeting_requests
      (id, topic, requester, members, reason, status, created_at)
      VALUES (@id, @topic, @requester, @members, @reason, 'pending', @created_at)`),
    approve: db.prepare(`UPDATE meeting_requests SET
      topic = @topic, members = @members, status = 'approved', resolved_at = @resolved_at,
      meeting_id = @meeting_id, decision_reason = NULL
      WHERE id = @id AND status = 'pending'`),
    reject: db.prepare(`UPDATE meeting_requests SET
      status = 'rejected', resolved_at = @resolved_at, decision_reason = @decision_reason
      WHERE id = @id AND status = 'pending'`),
  };

  const order = {
    all: db.prepare('SELECT * FROM work_orders ORDER BY created_at DESC'),
    getById: db.prepare('SELECT * FROM work_orders WHERE id = ?'),
    getByIds: db.prepare('SELECT * FROM work_orders WHERE id IN (SELECT value FROM json_each(?)) ORDER BY created_at DESC'),
    getByStatus: db.prepare('SELECT * FROM work_orders WHERE status = ?'),
    getByProject: db.prepare('SELECT * FROM work_orders WHERE project_id = ? ORDER BY created_at DESC'),
    getBlockedBy: db.prepare("SELECT * FROM work_orders WHERE blocked_by = ? AND status = 'paused'"),
    create: db.prepare(`INSERT INTO work_orders (id, project_id, title, description, status, assignee, repo, created_by, timeline)
                        VALUES (@id, @project_id, @title, @description, @status, @assignee, @repo, @created_by, @timeline)`),
    setBlockFields: db.prepare('UPDATE work_orders SET blocked_by = ?, pause_reason = ? WHERE id = ?'),
    setDeliveryFlow: db.prepare('UPDATE work_orders SET delivery_flow = ? WHERE id = ?'),
    setNeedsRestart: db.prepare('UPDATE work_orders SET needs_restart = ? WHERE id = ?'),
    setAssignee: db.prepare('UPDATE work_orders SET assignee = ? WHERE id = ?'),
    setCommitFields: db.prepare('UPDATE work_orders SET commit_hash = ?, git_branch = ?, files_changed = ? WHERE id = ?'),
    setBranch: db.prepare('UPDATE work_orders SET git_branch = ? WHERE id = ?'),
    freeze: db.prepare('UPDATE work_orders SET audit_revision = audit_revision + 1, frozen = 1 WHERE id = ?'),
    setFrozen: db.prepare('UPDATE work_orders SET frozen = ? WHERE id = ?'),
    // Scheduler notes are history, not work-order movement. Touching updated_at here would
    // make the scheduler read its own note as evidence that the assignee acted.
    appendTimelineNote: db.prepare('UPDATE work_orders SET timeline = ? WHERE id = ?'),
    maxSeqForPrefix: db.prepare(
      'SELECT MAX(CAST(substr(id, ?) AS INTEGER)) AS n FROM work_orders WHERE id LIKE ?'
    ),
  };

  const log = {
    insert: db.prepare('INSERT INTO agent_logs (work_order_id, agent_name, action, detail) VALUES (?, ?, ?, ?)'),
    byOrder: db.prepare('SELECT * FROM agent_logs WHERE work_order_id = ? ORDER BY ts ASC, id ASC'),
  };

  // Snapshots are append-only by construction: there is intentionally no UPDATE statement.
  const orderRevision = {
    insert: db.prepare(`INSERT INTO order_revisions
      (order_id, audit_revision, git_branch, commit_hash, files_changed, frozen_by)
      VALUES (?, ?, ?, ?, ?, ?)`),
    get: db.prepare('SELECT * FROM order_revisions WHERE order_id = ? AND audit_revision = ?'),
    byOrder: db.prepare('SELECT * FROM order_revisions WHERE order_id = ? ORDER BY audit_revision'),
  };

  // Lazily prepared statements: on a database whose threads-table migration
  // failed the new columns do not exist — deferring keeps open() alive, and
  // each threadLog read carries a fallback in the old shape (an old line has
  // no phase = "not folded") so reads keep working.
  const lazy = (sql, fallback) => {
    let s;
    const schemaError = (e) => /no such (column|table)|no column named|has no column/i.test(e.message);
    const wrap = (m) => (...a) => {
      if (!s) {
        try { s = db.prepare(sql); } catch (e) {
          if (fallback !== undefined && schemaError(e)) {
            s = db.prepare(fallback);
          } else {
            throw e;
          }
        }
      }
      return s[m](...a);
    };
    // The production SQL text rides along so a test measuring rows-examined
    // runs the same statement shape instead of a copied literal (node:sqlite
    // exposes sourceSQL only on a prepared statement, not on this wrapper).
    return { all: wrap('all'), get: wrap('get'), run: wrap('run'), sql };
  };

  const {
    LIGHT, keyOf, DISTINCT_ASSIGNEES,
    idsScanSql, lightScanSql, lightScanFallbackSql, fullScanSql,
  } = require('./order-page-sql');
  const { TERMINAL_STATES } = require('./order-state-machine');
  // The open clause as literals: json_each(@terminal) is opaque to the
  // planner, so a partial index on the open rows could never match it. db.js
  // builds that index from the same literals — one derivation for both.
  const TERMINAL_SQL = `status NOT IN (${TERMINAL_STATES.map(state => `'${state}'`).join(', ')})`;
  const SCAN_OPTIONS = { terminalSql: TERMINAL_SQL };

  // Statements are built per presence key on first use: the caller computes
  // which filters it actually has, and a filter that is not there never
  // reaches the SQL. The set of keys is small and fixed (six bits).
  const scanStatements = {};
  const scansFor = (kind) => {
    const cache = scanStatements[kind] || (scanStatements[kind] = {});
    return (presence, { cursor = false } = {}) => {
      const key = `${keyOf(presence)}${cursor ? 'c' : ''}`;
      if (!cache[key]) {
        const options = { ...SCAN_OPTIONS, cursor };
        if (kind === 'ids') {
          cache[key] = lazy(idsScanSql(presence, options), idsScanSql(presence, { ...options, fallback: true }));
        } else if (kind === 'light') {
          cache[key] = lazy(lightScanSql(presence, SCAN_OPTIONS), lightScanFallbackSql(presence, SCAN_OPTIONS));
        } else {
          cache[key] = lazy(fullScanSql(presence, SCAN_OPTIONS), fullScanSql(presence, { ...SCAN_OPTIONS, fallback: true }));
        }
      }
      return cache[key];
    };
  };

  const orderPage = {
    idsScan: scansFor('ids'),
    lightScan: scansFor('light'),
    fullScan: scansFor('full'),
    rows: lazy(`SELECT ${LIGHT}, thread, brain, delivery_flow FROM work_orders
      WHERE id IN (SELECT value FROM json_each(?)) ORDER BY created_at DESC, id DESC`,
    `SELECT ${LIGHT} FROM work_orders
      WHERE id IN (SELECT value FROM json_each(?)) ORDER BY created_at DESC, id DESC`),
    assignees: db.prepare(DISTINCT_ASSIGNEES),
  };

  const thread = {
    all: db.prepare('SELECT * FROM threads WHERE archived_at IS NULL ORDER BY updated_at DESC'),
    allWithArchived: db.prepare('SELECT * FROM threads ORDER BY updated_at DESC'),
    get: db.prepare('SELECT * FROM threads WHERE name = ?'),
    getLive: db.prepare('SELECT * FROM threads WHERE name = ? AND archived_at IS NULL'),
    byParent: db.prepare('SELECT * FROM threads WHERE parent = ? AND archived_at IS NULL ORDER BY updated_at DESC'),
    create: lazy(`INSERT INTO threads (name, owner, status, space, kind, goal, next, prev, project, parent, map_item, holder)
                  VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`),
    touch: db.prepare("UPDATE threads SET updated_at = datetime('now') WHERE name = ?"),
    // One statement per settable field. A single UPDATE built from a field name would be
    // the place where `plan` and `snapshot` sneak back in — see thread-rules.SETTABLE.
    setOwner: db.prepare("UPDATE threads SET owner = ?, updated_at = datetime('now') WHERE name = ?"),
    setStatus: db.prepare("UPDATE threads SET status = ?, updated_at = datetime('now') WHERE name = ?"),
    setGoal: db.prepare("UPDATE threads SET goal = ?, updated_at = datetime('now') WHERE name = ?"),
    setNext: db.prepare("UPDATE threads SET next = ?, updated_at = datetime('now') WHERE name = ?"),
    setBlockedBy: db.prepare("UPDATE threads SET blocked_by = ?, updated_at = datetime('now') WHERE name = ?"),
    setNeedsHuman: db.prepare("UPDATE threads SET needs_human = ?, updated_at = datetime('now') WHERE name = ?"),
    setPrev: db.prepare("UPDATE threads SET prev = ?, updated_at = datetime('now') WHERE name = ?"),
    setProject: db.prepare("UPDATE threads SET project = ?, updated_at = datetime('now') WHERE name = ?"),
    setBranchProject: db.prepare(`UPDATE threads SET project = ?, map_item = NULL, updated_at = datetime('now')
                                  WHERE parent = ? AND kind = 'branch'`),
    // finish() is the only writer of snapshot, and it moves status in the same statement so
    // the two can never disagree. A thread cannot be done without a snapshot, ever.
    finish: db.prepare(`UPDATE threads SET snapshot = ?, status = 'done', updated_at = datetime('now')
                        WHERE name = ?`),
    reopen: db.prepare("UPDATE threads SET status = 'building', updated_at = datetime('now') WHERE name = ?"),
    archive: db.prepare("UPDATE threads SET archived_at = datetime('now'), updated_at = datetime('now') WHERE name = ?"),
    unarchive: db.prepare("UPDATE threads SET archived_at = NULL, updated_at = datetime('now') WHERE name = ?"),
  };

  const threadPlan = {
    byThread: db.prepare('SELECT idx, done, text FROM thread_plan WHERE thread_name = ? ORDER BY idx ASC'),
    clear: db.prepare('DELETE FROM thread_plan WHERE thread_name = ?'),
    insert: db.prepare('INSERT INTO thread_plan (thread_name, idx, done, text) VALUES (?, ?, ?, ?)'),
    setDone: db.prepare('UPDATE thread_plan SET done = ? WHERE thread_name = ? AND idx = ?'),
    get: db.prepare('SELECT * FROM thread_plan WHERE thread_name = ? AND idx = ?'),
  };

  const LOG_FALLBACK = 'SELECT at, who, what FROM thread_log WHERE thread_name = ? ORDER BY id ASC';
  const threadLog = {
    byThread: lazy(`SELECT at, who, what, phase FROM thread_log WHERE thread_name = ? ORDER BY id ASC`, LOG_FALLBACK),
    discussion: lazy("SELECT at, who, what FROM thread_log WHERE thread_name = ? AND phase = 'discussing' ORDER BY id ASC",
      'SELECT at, who, what FROM thread_log WHERE thread_name = ? AND 0 ORDER BY id ASC'),
    afterDiscussion: lazy("SELECT at, who, what, phase FROM thread_log WHERE thread_name = ? AND phase != 'discussing' ORDER BY id ASC", LOG_FALLBACK),
    discussionCount: lazy("SELECT COUNT(*) AS n FROM thread_log WHERE thread_name = ? AND phase = 'discussing'",
      'SELECT 0 AS n WHERE ? IS NOT NULL'),
    currentCount: lazy("SELECT COUNT(*) AS n FROM thread_log WHERE thread_name = ? AND phase != 'discussing'",
      'SELECT COUNT(*) AS n FROM thread_log WHERE thread_name = ?'),
    // One page of the current phase, newest first (the route reverses it). `before`
    // is the oldest id already shown, so the next page is the 50 lines before it.
    // A discussing thread shows its whole log (byThread above); a demote puts the
    // build-time lines back in view.
    allLatest: lazy('SELECT id, at, who, what, phase FROM thread_log WHERE thread_name = ? ORDER BY id DESC LIMIT ?',
      'SELECT id, at, who, what FROM thread_log WHERE thread_name = ? ORDER BY id DESC LIMIT ?'),
    allBefore: lazy('SELECT id, at, who, what, phase FROM thread_log WHERE thread_name = ? AND id < ? ORDER BY id DESC LIMIT ?',
      'SELECT id, at, who, what FROM thread_log WHERE thread_name = ? AND id < ? ORDER BY id DESC LIMIT ?'),
    totalCount: db.prepare('SELECT COUNT(*) AS n FROM thread_log WHERE thread_name = ?'),
    currentLatest: lazy(`SELECT id, at, who, what, phase FROM thread_log WHERE thread_name = ? AND phase != 'discussing' ORDER BY id DESC LIMIT ?`,
      'SELECT id, at, who, what FROM thread_log WHERE thread_name = ? ORDER BY id DESC LIMIT ?'),
    currentBefore: lazy(`SELECT id, at, who, what, phase FROM thread_log WHERE thread_name = ? AND phase != 'discussing' AND id < ? ORDER BY id DESC LIMIT ?`,
      'SELECT id, at, who, what FROM thread_log WHERE thread_name = ? AND id < ? ORDER BY id DESC LIMIT ?'),
    // The discussion period paged backwards (discussion=1&paged=1): same page
    // shape as the current phase, newest first, the route reverses it. On a
    // failed-migration database there is no discussion period at all — the
    // fallback matches nothing, like threadLog.discussion above.
    discussionLatest: lazy(`SELECT id, at, who, what, phase FROM thread_log WHERE thread_name = ? AND phase = 'discussing' ORDER BY id DESC LIMIT ?`,
      'SELECT id, at, who, what FROM thread_log WHERE thread_name = ? AND 0 ORDER BY id DESC LIMIT ?'),
    discussionBefore: lazy(`SELECT id, at, who, what, phase FROM thread_log WHERE thread_name = ? AND phase = 'discussing' AND id < ? ORDER BY id DESC LIMIT ?`,
      'SELECT id, at, who, what FROM thread_log WHERE thread_name = ? AND 0 ORDER BY id DESC LIMIT ?'),
    // phase is stamped by the thread's status at write time — the call stays 3-arg.
    // Bare ? only: node:sqlite in Node 22.13–22.19 skips ?NNN when binding positionally.
    insert: (() => {
      const statement = lazy('INSERT INTO thread_log (thread_name, who, what, phase) SELECT ?, ?, ?, status FROM threads WHERE name = ?');
      return { run: (name, who, what) => statement.run(name, who, what, name) };
    })(),
  };

  return {
    db, transaction, msg, meeting, meetingRequest, order, orderPage, orderRevision, log, thread, threadPlan, threadLog,
    close: () => db.close(),
  };
}

module.exports = { createStore };
