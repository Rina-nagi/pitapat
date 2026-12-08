'use strict';

const ACTIVE_STATES = Object.freeze(['active', 'firing']);
const STATES = Object.freeze(['active', 'firing', 'done', 'stopped']);
const END_REASONS = Object.freeze([
  'fired', 'unwatched', 'thread_done', 'thread_archived', 'thread_gone',
]);
const OWNER_LIMIT = 5;

function createThreadWatchStore({ store, now = () => new Date() }) {
  const db = store.db;
  db.exec(`
    CREATE TABLE IF NOT EXISTS thread_watches (
      id            INTEGER PRIMARY KEY AUTOINCREMENT,
      thread        TEXT NOT NULL,
      owner         TEXT NOT NULL,
      waiting_for   TEXT NOT NULL,
      fire_at       TEXT NOT NULL,
      state         TEXT NOT NULL DEFAULT 'active'
                    CHECK (state IN ('active','firing','done','stopped')),
      pending_text  TEXT,
      created_at    TEXT NOT NULL,
      ended_at      TEXT,
      ended_why     TEXT
    );
    CREATE UNIQUE INDEX IF NOT EXISTS idx_thread_watches_open_thread
      ON thread_watches(thread) WHERE state IN ('active','firing');
    -- The ended read pages backwards over finished reminders; partial so
    -- active rows never enter it. It belongs with the table because db.js
    -- runs before this table exists.
    CREATE INDEX IF NOT EXISTS idx_thread_watches_ended
      ON thread_watches(ended_at, id) WHERE state IN ('done','stopped');
    CREATE INDEX IF NOT EXISTS idx_thread_watches_owner_ended
      ON thread_watches(owner, ended_at, id) WHERE state IN ('done','stopped');
  `);

  const Q = {
    byId: db.prepare('SELECT * FROM thread_watches WHERE id = ?'),
    listAll: db.prepare('SELECT * FROM thread_watches ORDER BY id DESC'),
    listOwner: db.prepare('SELECT * FROM thread_watches WHERE owner = ? ORDER BY id DESC'),
    listOpen: db.prepare("SELECT * FROM thread_watches WHERE state IN ('active','firing') ORDER BY id DESC"),
    listOpenOwner: db.prepare("SELECT * FROM thread_watches WHERE state IN ('active','firing') AND owner = ? ORDER BY id DESC"),
    // Ended paging: one statement per (cursor × owner) presence — a filter the
    // caller did not ask for is not in the SQL at all.
    endedLatest: db.prepare("SELECT * FROM thread_watches WHERE state IN ('done','stopped') ORDER BY ended_at DESC, id DESC LIMIT ?"),
    endedBefore: db.prepare("SELECT * FROM thread_watches WHERE state IN ('done','stopped') AND (ended_at, id) < (?, ?) ORDER BY ended_at DESC, id DESC LIMIT ?"),
    endedOwnerLatest: db.prepare("SELECT * FROM thread_watches WHERE state IN ('done','stopped') AND owner = ? ORDER BY ended_at DESC, id DESC LIMIT ?"),
    endedOwnerBefore: db.prepare("SELECT * FROM thread_watches WHERE state IN ('done','stopped') AND owner = ? AND (ended_at, id) < (?, ?) ORDER BY ended_at DESC, id DESC LIMIT ?"),
    work: db.prepare("SELECT * FROM thread_watches WHERE state IN ('active','firing') ORDER BY id"),
    countOwner: db.prepare("SELECT count(*) AS count FROM thread_watches WHERE owner = ? AND state IN ('active','firing')"),
    insert: db.prepare(`INSERT INTO thread_watches (
      thread, owner, waiting_for, fire_at,
      state, pending_text, created_at, ended_at, ended_why
    ) VALUES (
      @thread, @owner, @waiting_for, @fire_at,
      'active', NULL, @created_at, NULL, NULL
    )`),
    fire: db.prepare(`UPDATE thread_watches
      SET state = 'firing', pending_text = ?
      WHERE id = ? AND state = 'active'`),
    complete: db.prepare(`UPDATE thread_watches
      SET state = 'done', pending_text = NULL, ended_at = ?, ended_why = 'fired'
      WHERE id = ? AND state = 'firing' AND pending_text = ?`),
    stop: db.prepare(`UPDATE thread_watches
      SET state = 'stopped', pending_text = NULL, ended_at = ?, ended_why = ?
      WHERE id = ? AND state = ?`),
    openByThread: db.prepare("SELECT * FROM thread_watches WHERE thread = ? AND state IN ('active','firing')"),
    openByThreadOwner: db.prepare("SELECT * FROM thread_watches WHERE thread = ? AND owner = ? AND state IN ('active','firing')"),
    pending: db.prepare("SELECT id FROM thread_watches WHERE id = ? AND state = 'firing' AND pending_text = ?"),
  };

  const timestamp = () => now().toISOString();
  const coded = (code) => Object.assign(new Error(code), { code });
  // Carries which reminder already holds this thread and whose it is: only its owner can unwatch it.
  const exists = (open) => Object.assign(coded('watch_exists'), { watchId: open?.id ?? null, watchOwner: open?.owner ?? null });
  const row = (id) => Q.byId.get(id) || null;
  const changedRow = (result, id) => result.changes === 1 ? row(id) : null;

  const createTx = store.transaction((input) => {
    const open = Q.openByThread.get(input.thread);
    if (open) throw exists(open);
    if (Q.countOwner.get(input.owner).count >= OWNER_LIMIT) throw coded('watch_limit');
    let id;
    try {
      id = Number(Q.insert.run({
        thread: input.thread,
        owner: input.owner,
        waiting_for: input.waiting_for,
        fire_at: input.fire_at,
        created_at: timestamp(),
      }).lastInsertRowid);
    } catch (error) {
      if (/UNIQUE constraint failed: thread_watches\.thread/.test(String(error.message))) {
        throw exists(Q.openByThread.get(input.thread));
      }
      throw error;
    }
    return row(id);
  });

  function create(input) {
    return createTx(input);
  }

  function list(owner = null) {
    return owner ? Q.listOwner.all(owner) : Q.listAll.all();
  }

  // open=1: only the active/firing ones, same row shape and order as list().
  function listOpen(owner = null) {
    return owner ? Q.listOpenOwner.all(owner) : Q.listOpen.all();
  }

  // ended=1: one page of done/stopped, (ended_at, id) descending.
  // before = {at, id} or null; take = limit+1 rows so the caller can tell
  // whether another page exists.
  function listEnded(owner, before, take) {
    if (owner) {
      return before
        ? Q.endedOwnerBefore.all(owner, before.at, before.id, take)
        : Q.endedOwnerLatest.all(owner, take);
    }
    return before
      ? Q.endedBefore.all(before.at, before.id, take)
      : Q.endedLatest.all(take);
  }

  function workRows() {
    return Q.work.all();
  }

  function fire(id, pendingText) {
    return changedRow(Q.fire.run(pendingText, id), id);
  }

  function complete(id, pendingText) {
    return changedRow(Q.complete.run(timestamp(), id, pendingText), id);
  }

  function stop(id, fromState, why) {
    if (!END_REASONS.includes(why) || why === 'fired') throw new TypeError('invalid stop reason');
    return changedRow(Q.stop.run(timestamp(), why, id, fromState), id);
  }

  const unwatchTx = store.transaction(({ thread, owner = null }) => {
    const current = owner ? Q.openByThreadOwner.get(thread, owner) : Q.openByThread.get(thread);
    if (!current) return null;
    return stop(current.id, current.state, 'unwatched');
  });

  function unwatch(thread, owner = null) {
    return unwatchTx({ thread, owner });
  }

  function pendingMatches(id, pendingText) {
    return Boolean(Q.pending.get(id, pendingText));
  }

  return {
    ACTIVE_STATES, END_REASONS, OWNER_LIMIT, STATES,
    complete, create, fire, get: row, list, listOpen, listEnded, pendingMatches, stop, unwatch, workRows,
  };
}

module.exports = { createThreadWatchStore };
