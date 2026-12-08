'use strict';

const crypto = require('node:crypto');
const { encodeCursor, decodeCursor } = require('./list-page');
const { matchSql, asciiLower } = require('./message-search-query');
const { progress } = require('./message-search-index');
const archiveMessage = require('../../kit/core/conversationArchive/ArchiveMessage');
const { MAX_HITS } = require('../../kit/core/recall/RecallSearch');

const RECALL_SCAN_ROWS = 5000;
const RECALL_CANDIDATE_ROWS = 200;
const RECALL_MATCH_ROWS = 5000;
const JUDGE_BATCH = MAX_HITS * 2;
const NEWEST_FIRST = 'ORDER BY o.original_time DESC, o.message_id DESC';
const ROW = `SELECT m.id, m.channel, m.role, CAST(m.content AS BLOB) AS content, m.ts, m.metadata,
  o.workspace_id, o.window_json, o.original_time AS at
  FROM conversation_message_origins o JOIN messages m ON m.id = o.message_id`;

function binding(query) {
  return crypto.createHash('sha256')
    .update(JSON.stringify([query.term, query.partition, query.workspaceId, query.channel, query.window]))
    .digest('base64url').slice(0, 16);
}

function recallCursor(query, point) {
  return encodeCursor({ v: 1, kind: 'recall', b: binding(query), at: point.at, id: point.id });
}

function recallEdge(raw, query) {
  const cursor = decodeCursor(raw);
  if (!cursor || typeof cursor !== 'object' || Object.keys(cursor).sort().join(',') !== 'at,b,id,kind,v'
    || cursor.v !== 1 || cursor.kind !== 'recall' || cursor.b !== binding(query)
    || !Number.isSafeInteger(cursor.at) || !Number.isSafeInteger(cursor.id) || cursor.id < 1) return null;
  return { at: cursor.at, id: cursor.id };
}

function scopeSql(query) {
  const params = [query.partition, query.workspaceId];
  let sql = 'o.partition = ? AND o.workspace_id = ?';
  if (query.edge) {
    sql += ' AND (o.original_time, o.message_id) < (?, ?)';
    params.push(query.edge.at, query.edge.id);
  }
  return { sql, params };
}

function manyMatches(db, match) {
  return db.prepare(`SELECT count(*) AS n FROM (${match.ids} LIMIT ?)`).get(...match.params, RECALL_MATCH_ROWS + 1).n
    > RECALL_MATCH_ROWS;
}

function windowCandidates(db, query, test) {
  const scope = scopeSql(query);
  const window = `SELECT o.message_id AS id, o.original_time AS at
    FROM conversation_message_origins o
    WHERE ${scope.sql} ${NEWEST_FIRST} LIMIT ${RECALL_SCAN_ROWS}`;
  const rows = db.prepare(`SELECT w.id, w.at FROM (${window}) w ${test.join ?? ''}
    WHERE ${test.where} ORDER BY w.at DESC, w.id DESC LIMIT ?`)
    .all(...scope.params, ...test.params, RECALL_CANDIDATE_ROWS);
  const oldest = db.prepare(`SELECT w.id, w.at, m.ts, count(*) OVER () AS scanned
    FROM (${window}) w LEFT JOIN messages m ON m.id = w.id ORDER BY w.at, w.id LIMIT 1`).get(...scope.params);
  return { rows, scan: oldest ?? { id: null, at: null, ts: null, scanned: 0 } };
}

function indexCandidates(db, query, match) {
  // 命中多时不把命中集整个建出来：沿 (partition, workspace_id, 时间) 索引取一窗，逐行按 rowid 回问 FTS。
  if (manyMatches(db, match)) {
    return windowCandidates(db, query,
      { where: `EXISTS (SELECT 1 FROM ${match.from} WHERE ${match.where} AND message_search_fts.rowid = w.id)`, params: match.params });
  }
  const scope = scopeSql(query);
  // CROSS JOIN 钉住先走命中（此时不超过 RECALL_MATCH_ROWS 条）再按主键查 origins；交给规划器会沿整个工作区的时间索引走。
  const rows = db.prepare(`SELECT o.message_id AS id, o.original_time AS at FROM (${match.ids}) h
    CROSS JOIN conversation_message_origins o ON o.message_id = h.id
    WHERE ${scope.sql} ${NEWEST_FIRST} LIMIT ?`)
    .all(...match.params, ...scope.params, RECALL_CANDIDATE_ROWS);
  return { rows, scan: null };
}

function scanCandidates(db, query) {
  const channel = query.channel === null ? '' : ' AND m.channel = ?';
  return windowCandidates(db, query, { join: 'JOIN messages m ON m.id = w.id',
    where: `instr(lower(m.content), lower(?)) > 0${channel}`,
    params: [query.term, ...(query.channel === null ? [] : [query.channel])] });
}

function entryOf(row) {
  let window;
  try { window = { ...JSON.parse(row.window_json), workspace: row.workspace_id }; }
  catch { return null; }
  return archiveMessage({ ...row, content: Buffer.from(row.content).toString('utf8') }, window).entry;
}

function hitOf(row, term) {
  const entry = entryOf(row);
  if (!entry) return null;
  const column = asciiLower(entry.content).indexOf(asciiLower(term));
  return { id: row.id, at: row.at, ts: entry.at, speaker: entry.speaker, source: entry.source, text: entry.content, column };
}

function judge(db, term, candidates) {
  const hits = [];
  let judged = 0;
  const read = db.prepare(`${ROW} WHERE o.message_id IN (SELECT value FROM json_each(?))`);
  while (judged < candidates.length && hits.length < MAX_HITS) {
    const batch = candidates.slice(judged, judged + JUDGE_BATCH);
    const byId = new Map(read.all(JSON.stringify(batch.map(point => point.id))).map(row => [row.id, row]));
    for (const point of batch) {
      judged += 1;
      const hit = byId.has(point.id) ? hitOf(byId.get(point.id), term) : null;
      if (hit && hit.column >= 0) hits.push(hit);
      if (hits.length === MAX_HITS) break;
    }
  }
  return { hits, judged };
}

function nextEdge(found, judged) {
  const candidatesFull = found.rows.length === RECALL_CANDIDATE_ROWS;
  const windowFull = found.scan !== null && found.scan.scanned === RECALL_SCAN_ROWS;
  if (judged.hits.length === MAX_HITS && (judged.judged < found.rows.length || candidatesFull || windowFull)) {
    return judged.hits.at(-1);
  }
  if (candidatesFull) return found.rows.at(-1);
  return windowFull ? found.scan : null;
}

function indexing(db) {
  const state = progress(db);
  return state.last_id < state.cutoff;
}

function unreadable(read) {
  return (db, query) => {
    try { return read(db, query); }
    catch (cause) { throw Object.assign(new Error('recall_unreadable'), { code: 'recall_unreadable', cause }); }
  };
}

function emptyScope(db, query) {
  return !db.prepare('SELECT 1 FROM conversation_message_origins o WHERE o.partition = ? AND o.workspace_id = ? LIMIT 1')
    .get(query.partition, query.workspaceId);
}

function recallPage(db, query) {
  const match = matchSql({ q: query.term, channel: query.channel });
  const indexed = query.indexed && match.indexed;
  // 整个词由 judge 在每页候选上核；SQL 里核会对片段的全部命中逐条读正文，读量跟着库涨。
  const found = indexed ? indexCandidates(db, query, match.indexOnly) : scanCandidates(db, query);
  const judged = judge(db, query.term, found.rows);
  const next = nextEdge(found, judged);
  return {
    hits: judged.hits,
    next: next ? { at: next.at, id: next.id } : null,
    scan: indexed ? null : { reason: match.indexed ? 'unavailable' : 'short', rows: found.scan.scanned, oldest: found.scan.ts },
    indexing: query.indexed ? indexing(db) : false,
    empty: !query.edge && !judged.hits.length && emptyScope(db, query),
  };
}

function openOne(db, query) {
  const channel = query.channel === null ? '' : ' AND m.channel = ?';
  const row = db.prepare(`${ROW} WHERE o.message_id = ? AND o.partition = ? AND o.workspace_id = ?${channel}`)
    .get(query.id, query.partition, query.workspaceId, ...(query.channel === null ? [] : [query.channel]));
  return row ? hitOf(row, query.term) : null;
}

module.exports = { RECALL_SCAN_ROWS, RECALL_CANDIDATE_ROWS, RECALL_MATCH_ROWS, recall: unreadable(recallPage), recallOpen: unreadable(openOne),
  recallCursor, recallEdge };
