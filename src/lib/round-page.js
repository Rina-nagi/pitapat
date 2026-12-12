'use strict';

const { capabilitiesFor } = require('./runner-capabilities');
const { archivedIds, candidateOf } = require('./round-eligibility');
const { createParser } = require('./round-rows');
const { pageLowerBound } = require('./round-history');

function readPageRows(db, channel, runtime, from, limit) {
  const bound = pageLowerBound(db, channel, runtime);
  if (bound.id === null) return null;
  return db.prepare(`SELECT id, content, metadata, ts, role FROM messages
    WHERE channel = ? AND id >= ? ORDER BY id LIMIT ?`)
    .all(channel, bound.reason ? from : Math.max(from, bound.id), limit);
}

function page({ manager, store, archive }, id, from, limit) {
  const cfg = manager.get(id);
  if (!cfg) return { reason: 'window_not_found', rounds: [] };
  if (cfg.transport !== 'local' || cfg.bridged || !capabilitiesFor(cfg.runner).retract) {
    return { reason: 'unsupported_window', rounds: [] };
  }
  const runtime = manager.runtime(id);
  if (!runtime.localSessionId) return { reason: 'no_session', rounds: [] };
  try {
    if (!archive.ready || !runtime.currentSessionFile()) return { reason: 'session_unavailable', rounds: [] };
  } catch { return { reason: 'session_unavailable', rounds: [] }; }
  const blocked = runtime.retractionBlocked();
  if (blocked) return { reason: blocked, rounds: [] };
  const channel = `dm-${id}`;
  const rows = readPageRows(store.db, channel, runtime, from, limit);
  if (rows === null) return { rounds: [], next: null };
  let archived;
  try { archived = archivedIds(archive, id, rows.map(row => row.id)); }
  catch { return { reason: 'session_unavailable', rounds: [] }; }
  const last = rows.at(-1);
  const next = last ? store.db.prepare('SELECT id FROM messages WHERE channel = ? AND id > ? ORDER BY id LIMIT 1')
    .get(channel, last.id)?.id ?? null : null;
  const parse = createParser();
  const active = runtime.readTurnSnapshot?.()?.id;
  const rounds = [];
  for (const row of rows) {
    const candidate = candidateOf(row, { runtime, cfg, archived, parse });
    if (!candidate) continue;
    const { data, marker } = candidate;
    const directMessage = row.role === 'user' && data.dm === true;
    if (!directMessage && marker.turnId === active) continue;
    rounds.push({ messageId: row.id, clientMessageId: data.clientMessageId || null,
      turnId: data.executionTurnId || data.turn?.id || null, directMessage });
  }
  return { rounds, next };
}

module.exports = page;
