'use strict';

const { sessionIndex } = require('./ConversationExportPages');

const START_MARGIN_MS = 60 * 60 * 1000;

function sessionStart(db, channel, localSessionId) {
  return db.prepare(`SELECT id, ts FROM messages INDEXED BY idx_messages_session
    WHERE channel = ? AND role != 'assistant'
      AND CASE WHEN json_valid(metadata) THEN json_extract(metadata, '$.localSessionId') END = ?
    ORDER BY id LIMIT 1`).get(channel, localSessionId);
}

function lowerBound(db, channel, runtime) {
  const entry = runtime.sessions?.find(session => session.localSessionId === runtime.localSessionId);
  const started = Date.parse(entry?.startedAt);
  if (!Number.isFinite(started)) return { reason: 'session_start_unknown' };
  const first = sessionStart(db, channel, runtime.localSessionId);
  if (first && (!Number.isFinite(Date.parse(first.ts)) || started - START_MARGIN_MS > Date.parse(first.ts))) {
    return { reason: 'session_start_untrusted' };
  }
  const fromTime = db.prepare(`SELECT MIN(id) AS id FROM messages INDEXED BY idx_messages_channel
    WHERE channel = ? AND ts >= ?`).get(channel, new Date(started - START_MARGIN_MS).toISOString()).id;
  const ids = [first?.id, fromTime].filter(Number.isSafeInteger);
  return ids.length ? { id: Math.min(...ids) } : { reason: 'session_rows_unknown' };
}

function earlierBoundary(rows, localSessionId, floor, parse) {
  let next = floor;
  for (const row of rows) {
    let data;
    try { data = parse(row); } catch { continue; }
    if (data?.localSessionId !== localSessionId || !data.retractBoundary) continue;
    const boundary = data.retractBoundary;
    if (Number.isSafeInteger(boundary.startedAfterMessageId)) next = Math.min(next, boundary.startedAfterMessageId + 1);
    if (Array.isArray(boundary.queuedMessageIds)) {
      for (const id of boundary.queuedMessageIds) if (Number.isSafeInteger(id)) next = Math.min(next, id);
    }
  }
  return next;
}

function read({ store, channel, runtime, parse, warn, targetId }) {
  let bound;
  try { bound = lowerBound(store.db, channel, runtime); }
  catch (error) {
    if (!store.db || /no such index: idx_messages_session/.test(error.message)) bound = { reason: 'session_index_unavailable' };
    else throw error;
  }
  if (bound.reason || targetId < bound.id) {
    warn(bound.reason || 'target_before_session_bound');
    return store.msg.all.all(channel);
  }
  const tail = store.db.prepare(`SELECT id, content, metadata, ts, role FROM messages
    WHERE channel = ? AND id >= ? ORDER BY id`);
  const prefix = store.db.prepare(`SELECT id, content, metadata, ts, role FROM messages
    WHERE channel = ? AND id >= ? AND id < ? ORDER BY id`);
  let floor = bound.id;
  let rows = tail.all(channel, floor);
  for (;;) {
    const next = earlierBoundary(rows, runtime.localSessionId, floor, parse);
    if (next >= floor) return rows;
    rows = prefix.all(channel, next, floor).concat(rows);
    floor = next;
  }
}

function pageLowerBound(db, channel, runtime) {
  if (!db.prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND name = ?").get(sessionIndex)) {
    return { reason: 'session_index_unavailable' };
  }
  return db.prepare(`SELECT MIN(id) AS id FROM messages INDEXED BY ${sessionIndex}
    WHERE channel = ? AND CASE WHEN json_valid(metadata) THEN json_extract(metadata, '$.localSessionId') END = ?`)
    .get(channel, runtime.localSessionId);
}

module.exports = { read, pageLowerBound };
