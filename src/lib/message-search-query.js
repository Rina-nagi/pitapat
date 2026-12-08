'use strict';

const { encodeCursor, decodeCursor } = require('./list-page');
const { progress } = require('./message-search-index');
const MovedHistory = require('./MovedConversationHistory');
const MessagePairIndex = require('./MessagePairIndex');
const HomeDeliveryIndex = require('./HomeDeliveryIndex');
const { validSourceCursor, sourceAnchor } = require('./home-dm-history-cursor');
const PAGE_SIZE = 20;
const asciiLower = text => text.replace(/[A-Z]/g, character => character.toLowerCase());

function invalid(code) {
  throw Object.assign(new TypeError(code), { code });
}

function parseQuery(query) {
  if (typeof query.q !== 'string') invalid('invalid_query');
  const q = query.q.trim();
  if (!q || Array.from(q).length > 100) invalid('invalid_query');
  const scopes = ['window', 'group', 'meeting'].filter(key => query[key] !== undefined);
  if (scopes.length > 1 || scopes.some(key => typeof query[key] !== 'string' || !query[key])
    || query.group !== undefined && query.group !== '1') invalid('invalid_query');
  const channel = query.window !== undefined ? `dm-${query.window}`
    : query.meeting !== undefined ? `meeting-${query.meeting}` : query.group ? 'group' : null;
  if (query.before !== undefined && typeof query.before !== 'string') invalid('invalid_before');
  return { q, channel, before: query.before };
}

function cursorFor(row, query) {
  return encodeCursor({ v: 1, kind: 'message-search', q: query.q, c: query.channel, id: row.id, ts: row.ts });
}

function cursorEdge(raw, query) {
  const cursor = decodeCursor(raw);
  if (!cursor || cursor.v !== 1 || cursor.kind !== 'message-search' || cursor.q !== query.q
    || cursor.c !== query.channel || !Number.isSafeInteger(cursor.id) || cursor.id < 1
    || typeof cursor.ts !== 'string') invalid('invalid_before');
  return { id: cursor.id, ts: cursor.ts };
}

function boundary(db, query) {
  if (query.before === undefined) return null;
  const cursor = cursorEdge(query.before, query);
  const row = db.prepare('SELECT channel, CAST(content AS BLOB) AS content, ts FROM message_search WHERE id = ?').get(cursor.id);
  if (!row || row.ts !== cursor.ts || query.channel !== null && row.channel !== query.channel
    || !asciiLower(Buffer.from(row.content).toString('utf8')).includes(asciiLower(query.q))) invalid('invalid_before');
  return cursor;
}

function selection(from, clauses, params, id) {
  const where = clauses.join(' AND ');
  return { from, where, params: [...params], ids: `SELECT ${id} AS id FROM ${from} WHERE ${where}` };
}

function matchSql(query) {
  const params = [], clauses = [];
  const phrase = asciiLower(query.q).split('\0').sort((a, b) => b.length - a.length)[0];
  const indexed = Array.from(phrase).length >= 3;
  const verify = !indexed || query.q.includes('\0');
  const from = indexed ? 'message_search_fts' + (verify ? ' JOIN message_search s ON s.id = message_search_fts.rowid' : '') : 'message_search s';
  if (indexed) {
    let match = `folded_content:"${phrase.replace(/"/g, '""')}"`;
    if (query.channel !== null) match += ` AND encoded_channel:"[${Buffer.from(query.channel).toString('hex').toUpperCase()}]"`;
    clauses.push('message_search_fts MATCH ?');
    params.push(match);
  }
  const indexOnly = indexed ? selection('message_search_fts', clauses, params, 'message_search_fts.rowid') : null;
  if (verify) {
    clauses.push('instr(lower(s.content), ?) > 0');
    params.push(asciiLower(query.q));
  }
  if (!indexed && query.channel !== null) { clauses.push('s.channel = ?'); params.push(query.channel); }
  return { ...selection(from, clauses, params, indexed ? 'message_search_fts.rowid' : 's.id'), indexed, indexOnly };
}

function page(db, query, edge, match, count, limit, exclusion) {
  const clauses = [], params = [];
  let from = 'message_search s';
  if (match.indexed) {
    const extent = db.prepare('SELECT max(id) AS n FROM message_search').get().n;
    if (count !== null && count * count <= (limit + 1) * extent) from += ` JOIN (${match.ids}) h ON h.id = s.id`;
    else {
      from += ` INDEXED BY ${query.channel === null ? 'idx_message_search_time' : 'idx_message_search_channel'}`;
      clauses.push(`s.id IN (${match.ids})`);
    }
    params.push(...match.params);
    if (query.channel !== null) { clauses.push('s.channel = ?'); params.push(query.channel); }
  } else {
    clauses.push(match.where);
    params.push(...match.params);
  }
  if (edge) { clauses.push('(s.ts, s.id) < (?, ?)'); params.push(edge.ts, edge.id); }
  if (exclusion) { clauses.push(exclusion.sql); params.push(...exclusion.params); }
  const where = clauses.length ? ` WHERE ${clauses.join(' AND ')}` : '';
  return db.prepare(`SELECT s.id FROM ${from}${where} ORDER BY s.ts DESC, s.id DESC LIMIT ?`).all(...params, limit + 1);
}

function snippet(content, q) {
  const lowered = asciiLower(content), needle = asciiLower(q);
  const at = lowered.indexOf(needle);
  const prefix = Array.from(content.slice(0, at));
  const start = Math.max(0, prefix.length - 20);
  const text = Array.from(content).slice(start, start + 80).join('');
  const folded = asciiLower(text), marks = [];
  for (let index = folded.indexOf(needle); index !== -1; index = folded.indexOf(needle, index + 1)) {
    marks.push([index, q.length]);
  }
  if (!marks.length && at >= 0) {
    const index = prefix.slice(start).join('').length;
    marks.push([index, Math.min(q.length, text.length - index)]);
  }
  return { snippet: text, marks };
}

function hit(row, query) {
  let metadata;
  try { metadata = JSON.parse(row.metadata); } catch { metadata = null; }
  const kind = row.channel === 'group' ? 'group' : row.channel.startsWith('meeting-') ? 'meeting' : 'window';
  return {
    id: row.id, cursor: cursorFor(row, query), kind,
    windowId: kind === 'window' ? row.channel.slice(3) : null,
    meetingId: kind === 'meeting' ? row.channel.slice(8) : null,
    windowName: null, role: row.role,
    sender: kind !== 'window' && typeof metadata?.sender === 'string' ? metadata.sender : null,
    localSessionId: typeof metadata?.localSessionId === 'string' ? metadata.localSessionId : null,
    ts: row.ts, ...snippet(Buffer.from(row.content).toString('utf8'), query.q),
  };
}

function readRows(db, positions) {
  if (!positions.length) return [];
  // node:sqlite 的 TEXT 读回在 NUL 处截断；BLOB 按实际字节长度取回完整正文。
  const rows = db.prepare(`SELECT id, channel, role, CAST(content AS BLOB) AS content, ts, metadata
    FROM messages WHERE id IN (SELECT value FROM json_each(?))`).all(JSON.stringify(positions.map(row => row.id)));
  const byId = new Map(rows.map(row => [row.id, { ...row, content: Buffer.from(row.content).toString('utf8') }]));
  return positions.filter(point => byId.has(point.id)).map(point => ({ ...byId.get(point.id),
    ...(Object.hasOwn(point, 'ts') ? { ts: point.ts } : {}),
    ...(Object.hasOwn(point, 'sourceId') ? { sourceId: point.sourceId } : {}) }));
}

function indexing(db) {
  const state = progress(db);
  return state.last_id < state.cutoff;
}

function references(db, rows, device) {
  const ids = rows.map(row => row.id), pairs = MessagePairIndex.references(db, ids);
  const sources = MovedHistory.sourceIds(db, device, ids);
  return { watermark: MessagePairIndex.watermark(db), references: rows.map(row => ({ id: row.id,
    key: pairs.get(row.id)?.key ?? null, pairGeneration: pairs.get(row.id)?.generation ?? null,
    sourceId: row.sourceId ?? sources.get(row.id) ?? null, archiveId: MovedHistory.originalId(row) })) };
}

function sourceCursor(query, scope) {
  return encodeCursor({ v: 2, kind: 'message-search', q: query.q, c: query.channel, p: scope });
}

function sourceQuery(query, device) {
  const cursor = decodeCursor(query.before);
  if (cursor?.v !== 2) return query;
  if (Object.keys(cursor).sort().join(',') !== 'c,kind,p,q,v' || cursor.kind !== 'message-search'
    || cursor.q !== query.q || cursor.c !== query.channel || cursor.p?.r !== 'before'
    || !validSourceCursor(cursor.p, query.channel, device)) invalid('invalid_before');
  return { ...query, source: cursor.p };
}

function sourceSearch(db, query) {
  const scope = query.source, match = matchSql(query);
  const options = { device: scope.d, windowId: scope.w, channel: query.channel, before: scope.b,
    limit: PAGE_SIZE, after: scope.x, native: scope.n, forward: false,
    match: { sql: `m.id IN (${match.ids})`, params: match.params } };
  const view = scope.q === 'native' ? MovedHistory.nativePage(db, options) : MovedHistory.sourcePage(db, options);
  if (!view) invalid('invalid_before');
  const rows = readRows(db, [...view.messages].reverse());
  const hits = rows.map(row => ({ ...hit(row, query), cursor: sourceCursor(query, { ...scope,
    b: scope.q === 'native' ? { id: row.id, ts: row.ts } : sourceAnchor(row.ts, row.sourceId, row.id) }) }));
  return { hits, more: view.older !== null, total: null, indexing: indexing(db),
    ...references(db, rows, query.memberDevice) };
}

function search(db, query) {
  if (query.source) return sourceSearch(db, query);
  const edge = boundary(db, query), sql = matchSql(query);
  const count = db.prepare(`SELECT count(*) AS n FROM ${sql.from} WHERE ${sql.where}`).get(...sql.params).n;
  const positions = count ? page(db, query, edge, sql, count, PAGE_SIZE, null) : [];
  const rows = readRows(db, positions.slice(0, PAGE_SIZE));
  return { hits: rows.map(row => hit(row, query)), more: positions.length > PAGE_SIZE,
    total: edge ? null : count, indexing: indexing(db),
    ...(query.memberDevice ? references(db, rows, query.memberDevice) : {}) };
}

function candidates(db, query) {
  const edge = Object.hasOwn(query, 'edge') ? query.edge : boundary(db, query);
  const exclusion = query.delivered ? HomeDeliveryIndex.exclusion(query.delivered) : null;
  const positions = page(db, query, edge, matchSql(query), null, query.limit, exclusion);
  const rows = readRows(db, positions.slice(0, query.limit));
  return { rows, hits: rows.map(row => hit(row, query)), more: positions.length > query.limit, indexing: indexing(db) };
}

module.exports = { parseQuery, search, candidates, sourceCursor, sourceQuery, cursorFor, cursorEdge, matchSql, asciiLower };
