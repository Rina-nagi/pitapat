'use strict';

const fs = require('node:fs');
const path = require('node:path');
const washDirectories = require('../../kit/core/wash-dirs/washDirectories');
const { summaryBeforeDetails } = require('./handoff-file');
const { pageLimit, encodeCursor, decodeCursor } = require('./list-page');

const TITLE_HEADING = '## 标题';
const SEARCH_BATCH_SIZE = 50;
const SEARCH_SCAN_LIMIT = 4 * SEARCH_BATCH_SIZE;

// The line the compact and wash skills ask the model to write: one line of
// names right under the heading, names split by ' / '.
function titleNames(content) {
  if (typeof content !== 'string' || !content) return [];
  const lines = content.split('\n');
  const index = lines.findIndex(line => line.replace(/\r$/, '').trim() === TITLE_HEADING);
  if (index === -1) return [];
  for (let i = index + 1; i < lines.length; i += 1) {
    const line = lines[i].replace(/\r$/, '').trim();
    if (!line) continue;
    // 标题行缺了：下一行已经是下一个节名 ⇒ 认不出，返回空走兜底。
    if (line.startsWith('##')) return [];
    return line.split('/').map(part => part.trim()).filter(Boolean);
  }
  return [];
}

function titleNamesFromFile(fsImpl, file) {
  try {
    return titleNames(fsImpl.readFileSync(file, 'utf8'));
  } catch {
    return null;
  }
}

// Compaction blocks belong to the session they were written during: the mtime
// rule the wash uses. The enumeration and the bound live here
// once — the wash prewrite filters by session start the same way — and the
// walk is recursive so a retired/ tree still resolves for sessions that
// closed without a wash.
function* compactFilesUnder(fsImpl, directory) {
  let entries;
  try {
    entries = fsImpl.readdirSync(directory, { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries) {
    const file = path.join(directory, entry.name);
    if (entry.isDirectory()) {
      yield* compactFilesUnder(fsImpl, file);
    } else if (entry.isFile() && entry.name.endsWith('.md')) {
      try {
        yield { file, name: entry.name, mtimeMs: fsImpl.statSync(file).mtimeMs };
      } catch { /* gone between listing and stat */ }
    }
  }
}

// The compaction blocks of one session: written after `sinceMs` (its startedAt)
// and before `untilMs` (the next session's startedAt — null for the open one),
// newest first. Half-open on both ends is the existing rule: a block landing
// exactly at a session start belongs to that session.
function compactBlocks(fsImpl, workDir, id, { sinceMs = null, untilMs = null } = {}) {
  if (typeof workDir !== 'string' || !workDir) return [];
  return [...compactFilesUnder(fsImpl, washDirectories(workDir, id).compact)]
    .filter(item => (!Number.isFinite(sinceMs) || item.mtimeMs > sinceMs)
      && (!Number.isFinite(untilMs) || item.mtimeMs < untilMs))
    .sort((a, b) => b.mtimeMs - a.mtimeMs || b.file.localeCompare(a.file));
}

function compactFilesBySession(fsImpl, { workDir, id }, sessions) {
  const started = sessions.map(entry => ({ entry, at: Date.parse(entry.startedAt) }))
    .filter(row => Number.isFinite(row.at)).sort((a, b) => a.at - b.at);
  const buckets = new Map();
  let i = started.length - 1;
  for (const block of compactBlocks(fsImpl, workDir, id)) {
    while (i >= 0 && block.mtimeMs <= started[i].at) i--;
    if (i < 0) break;
    if (block.mtimeMs === started[i + 1]?.at) continue;
    const { entry } = started[i];
    if (!buckets.has(entry)) buckets.set(entry, []);
    buckets.get(entry).push(block.file);
  }
  for (const files of buckets.values()) files.reverse();
  return buckets;
}

function readHandoffFile(fsImpl, entry) {
  const file = entry?.handoffFile;
  if (typeof file !== 'string' || !path.isAbsolute(file)) return null;
  try { return fsImpl.statSync(file).isFile() ? fsImpl.readFileSync(file, 'utf8') : null; }
  catch { return null; }
}

function readHandoffText(fsImpl, entry) {
  const source = readHandoffFile(fsImpl, entry);
  return source === null ? { status: 'none' } : { status: 'written', text: summaryBeforeDetails(source) };
}

// Title fallback chain (contract order): model-written names → whatever title
// the session already carries → the first order's name → the time range.
function resolveTitle({ entry, titleParts, orderTitles, onlyReceived }) {
  const names = [];
  for (const part of titleParts) {
    if (part && !names.includes(part)) names.push(part);
  }
  if (names.length) return names.join(' / ');
  if (entry.title) return entry.title;
  const order = orderTitles.find(Boolean);
  if (order) return order;
  const started = String(entry.startedAt || '').slice(0, 16).replace('T', ' ');
  const ended = String(entry.lastActiveAt || '').slice(0, 16).replace('T', ' ');
  const suffix = onlyReceived ? `（只收过${onlyReceived}）` : '';
  return started && ended ? `${started} ～ ${ended}${suffix}` : null;
}

// What the session only ever received: '心跳' for lifetick deliveries, '群消息'
// for group deliveries, null when a person or anything else wrote to it.
function onlyReceivedKind(rows) {
  const markers = new Set();
  for (const row of rows) {
    let metadata = {};
    try { metadata = row.metadata ? JSON.parse(row.metadata) : {}; } catch { continue; }
    if (metadata.type !== 'delivery') return null;
    if (metadata.delivery === 'lifetick') markers.add('心跳');
    else if (metadata.delivery === 'group') markers.add('群消息');
    else return null;
  }
  if (!markers.size) return null;
  return [...markers].join('和');
}

function sessionRowsById(db, id, localIds) {
  const bySession = new Map();
  if (!db || !localIds.length) return bySession;
  const rows = db.prepare(
    `SELECT json_extract(metadata, '$.localSessionId') AS localSessionId, metadata
      FROM messages WHERE channel = ? AND role != 'assistant'
      AND CASE WHEN json_valid(metadata) THEN json_extract(metadata, '$.localSessionId') END
        IN (SELECT value FROM json_each(?))
      ORDER BY +ts, id`,
  ).all(`dm-${id}`, JSON.stringify(localIds));
  for (const row of rows) {
    if (!bySession.has(row.localSessionId)) bySession.set(row.localSessionId, []);
    bySession.get(row.localSessionId).push(row);
  }
  return bySession;
}

function orderIdsOf(entry) {
  return Array.isArray(entry.orderIds) ? entry.orderIds : [];
}

function enrichSession(entry, { active, query, titles, rowsBySession, compactFiles, fsImpl }) {
  const isCurrent = entry === active;
  const handoffSource = !isCurrent || query ? readHandoffFile(fsImpl, entry) : null;
  const titleParts = entry.titleParts || [];
  const names = entry.handoffTitleFromParts ? titleParts : [
    ...(compactFiles.get(entry) || []).flatMap(file => titleNamesFromFile(fsImpl, file) || []),
    ...titleParts, ...titleNames(isCurrent ? null : handoffSource),
  ];
  const orders = orderIdsOf(entry).map(id => ({ id, title: titles.get(id) }));
  const title = resolveTitle({ entry, titleParts: names, orderTitles: orders.map(o => o.title || o.id),
    onlyReceived: onlyReceivedKind(rowsBySession.get(entry.localSessionId) || []) });
  return {
    row: {
      ...(entry.localSessionId ? { localSessionId: entry.localSessionId } : {}),
      sessionId: entry.sessionId, title: title || '', startedAt: entry.startedAt,
      lastActiveAt: entry.lastActiveAt, runner: entry.runner, orders,
      handoff: isCurrent ? 'open' : handoffSource === null ? 'none' : 'written',
    },
    handoffSource,
  };
}

function matches({ row, handoffSource }, query) {
  if (!query) return true;
  const haystack = [row.title, ...row.orders.flatMap(o => [o.id, o.title || ''])].join('\n').toLowerCase();
  return haystack.includes(query) || (handoffSource !== null && summaryBeforeDetails(handoffSource).toLowerCase().includes(query));
}

function sessionKey(entry) {
  return { at: Date.parse(entry.lastActiveAt) || 0, id: entry.localSessionId || entry.sessionId };
}

function newestFirst(a, b) {
  return b.at - a.at || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
}

function sessionCursor(raw, window, query) {
  const p = decodeCursor(raw);
  return p?.v === 1 && p.window === window && p.q === query && Number.isSafeInteger(p.at)
    && typeof p.id === 'string' && p.id.length ? p : null;
}

async function enrichBatch(batch, context, { orderTitles, db, id }) {
  const ids = batch.flatMap(orderIdsOf);
  const titles = ids.length ? await orderTitles(ids) : new Map();
  const rowsBySession = sessionRowsById(db, id, batch.map(entry => entry.localSessionId).filter(Boolean));
  return { ...context, titles, rowsBySession };
}

async function scanPage(ordered, limit, context, sources) {
  const rows = [];
  const batchSize = context.query ? SEARCH_BATCH_SIZE : limit;
  const take = Math.min(ordered.length, context.query ? SEARCH_SCAN_LIMIT : limit);
  let scanned = 0, currentTitle = null;
  while (scanned < take && rows.length < limit) {
    const batch = ordered.slice(scanned, Math.min(scanned + batchSize, take)).map(item => item.entry);
    const metadata = await enrichBatch(batch, context, sources);
    for (const entry of batch) {
      const item = enrichSession(entry, metadata);
      scanned++;
      if (entry === context.active) currentTitle = item.row.title;
      if (matches(item, context.query)) rows.push(item.row);
      if (rows.length === limit) break;
    }
  }
  return { rows, scanned, currentTitle };
}

async function listSessions({ listed, current, currentLocalSessionId, config, orderTitles, db, fsImpl = fs, q, limit, cursor }) {
  const query = typeof q === 'string' ? q.trim().toLowerCase() : '';
  const boundary = cursor === undefined ? null : sessionCursor(cursor, config.id, query);
  if (cursor !== undefined && !boundary) return null;
  const active = listed.find(entry => currentLocalSessionId ? entry.localSessionId === currentLocalSessionId
    : current && entry.sessionId === current);
  const ordered = listed.map(entry => ({ ...sessionKey(entry), entry })).sort(newestFirst);
  const eligible = boundary ? ordered.filter(item => newestFirst(item, boundary) > 0) : ordered;
  const compactFiles = eligible.length || active ? compactFilesBySession(fsImpl, config, listed) : new Map();
  const context = { active, query, fsImpl, compactFiles };
  const sources = { orderTitles, db, id: config.id };
  const result = await scanPage(eligible, pageLimit(limit), context, sources);
  const edge = eligible[result.scanned - 1];
  const nextCursor = result.scanned < eligible.length
    ? encodeCursor({ v: 1, window: config.id, q: query, at: edge.at, id: edge.id }) : null;
  const currentTitle = result.currentTitle ?? (active
    ? enrichSession(active, await enrichBatch([active], { ...context, query: '' }, sources)).row.title : null);
  return { current, currentLocalSessionId, currentTitle, total: listed.length, sessions: result.rows, nextCursor };
}

async function sessionPage(runtime, { q, limit, cursor }, orderTitles, db) {
  const result = await listSessions({ listed: runtime.sessions,
    current: runtime.sessionId, currentLocalSessionId: runtime.localSessionId, config: runtime.cfg, orderTitles, db, q, limit, cursor });
  return result ? { status: 200, body: result }
    : { status: 400, body: { code: 'invalid_cursor', error: 'invalid session cursor' } };
}

module.exports = { TITLE_HEADING, titleNames, titleNamesFromFile, compactBlocks, readHandoffText, resolveTitle, listSessions, sessionPage };
