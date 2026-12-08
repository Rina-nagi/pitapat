'use strict';

const {
  locate, openVerified, readFrom, pieceOf, problemsOf, shapeEntry,
  MAX_ENTRY_LINES, MAX_ENTRY_BYTES, MAX_LINE_BYTES, TOO_LONG,
} = require('./external-memory-files');
const { entryLine } = require('./external-memory-shapes');
const { encodeCursor, decodeCursor, pageLimit } = require('./list-page');

const NEWLINE = 0x0a;
const CHUNK_BYTES = MAX_LINE_BYTES + 1;
const CHUNK_START = 4096;
const DUPLICATE = 'id 和前面某一行重复了，只认头一行。';
const INVALID = '这不是这份列表的分页游标，请从第一页开始读取。';
const CHANGED = '这份文件换过或者不在了，请从第一页重新读。';

function failure(code, message) {
  return Object.assign(new Error(message), { code });
}

function positionOf(raw, workspaceId) {
  const at = decodeCursor(raw);
  const valid = at && typeof at === 'object' && !Array.isArray(at) && at.v === 1
    && at.workspace === workspaceId
    && Number.isFinite(at.ino) && Number.isSafeInteger(at.line) && at.line >= 1
    && Number.isSafeInteger(at.offset) && at.offset >= 0
    && typeof at.size === 'number' && Number.isFinite(at.size) && at.offset <= at.size
    && typeof at.mtimeMs === 'number' && Number.isFinite(at.mtimeMs);
  if (!valid) throw failure('invalid_cursor', INVALID);
  return at;
}

function completeLine(state) {
  const cut = state.pending.indexOf(NEWLINE);
  if (cut < 0) return null;
  const piece = pieceOf(state.pending.subarray(0, cut), state.head && state.lineStart === 0);
  state.pending = state.pending.subarray(cut + 1);
  const end = state.lineStart + cut + 1;
  state.lineStart = end;
  return { piece, end };
}

function tailOf(state, end, keepTail) {
  if (state.readAt < end) return null;
  if (state.over) {
    state.over = false;
    return keepTail ? { item: { piece: { tooLong: true }, end: state.readAt } } : { done: true };
  }
  if (!keepTail || !state.pending.length) return { done: true };
  const endAt = state.lineStart + state.pending.length;
  const piece = pieceOf(state.pending, state.head && state.lineStart === 0);
  state.pending = Buffer.alloc(0);
  state.lineStart = endAt;
  return { item: { piece, end: endAt } };
}

function absorbChunk(state, chunk, chunkStart) {
  if (!state.over) {
    state.pending = state.pending.length ? Buffer.concat([state.pending, chunk]) : chunk;
    return null;
  }
  const cut = chunk.indexOf(NEWLINE);
  if (cut < 0) return null;
  state.pending = chunk.subarray(cut + 1);
  state.lineStart = chunkStart + cut + 1;
  state.over = false;
  return { piece: { tooLong: true }, end: state.lineStart };
}

async function* scanLines(handle, start, end, keepTail) {
  const state = { lineStart: start, readAt: start, pending: Buffer.alloc(0), over: false, chunk: CHUNK_START, head: start === 0 };
  for (;;) {
    const line = state.over ? null : completeLine(state);
    if (line) { state.chunk = CHUNK_START; yield line; continue; }
    if (!state.over && state.pending.length > MAX_LINE_BYTES) { state.over = true; state.pending = Buffer.alloc(0); continue; }
    const tail = tailOf(state, end, keepTail);
    if (tail) { if (tail.done) return; yield tail.item; continue; }
    const want = Math.min(state.chunk, end - state.readAt);
    const chunk = await readFrom(handle, state.readAt, want);
    if (chunk.length === 0) return;
    const chunkStart = state.readAt;
    state.readAt += chunk.length;
    const piece = absorbChunk(state, chunk, chunkStart);
    if (piece) { state.chunk = CHUNK_START; yield piece; continue; }
    if (!state.over && chunk.length === want && state.pending.indexOf(NEWLINE) < 0) state.chunk = Math.min(state.chunk * 2, CHUNK_BYTES);
  }
}

function entryAt(item, line, seen, report) {
  if (item.piece.tooLong) {
    report.add(line, TOO_LONG);
    return null;
  }
  const result = entryLine(item.piece.text);
  if (result.why) {
    report.add(line, result.why);
    return null;
  }
  if (seen.has(result.entry.id)) {
    report.add(line, DUPLICATE);
    return null;
  }
  seen.add(result.entry.id);
  return result.entry;
}

async function pageOf(opened, workspaceId, after, limit) {
  const start = after ? after.offset : 0;
  const end = Math.min(opened.size, MAX_ENTRY_BYTES);
  const report = problemsOf();
  const entries = [];
  const seen = new Set();
  const identity = { v: 1, workspace: workspaceId, ino: opened.ino, size: opened.size, mtimeMs: opened.mtimeMs };
  let skipped = 0;
  let line = after ? after.line : 1;
  let last = start;
  let reason = 'end';
  for await (const item of scanLines(opened.handle, start, end, opened.size <= end)) {
    if (line > MAX_ENTRY_LINES) {
      reason = 'lines';
      break;
    }
    const entry = entryAt(item, line, seen, report);
    if (entry) entries.push(entry);
    else skipped += 1;
    last = item.end;
    if (entries.length < limit) {
      line += 1;
      continue;
    }
    reason = 'full';
    break;
  }
  const capped = opened.size > end;
  const more = reason === 'full' && last < end;
  const truncated = reason === 'lines' || (more ? line >= MAX_ENTRY_LINES : capped);
  return {
    entries: entries.map((entry) => shapeEntry(entry, workspaceId, entry.links)),
    nextCursor: more && !truncated ? encodeCursor({ ...identity, offset: last, line: line + 1 }) : null,
    skipped,
    problems: report.problems,
    truncated,
    updatedAt: opened.updatedAt,
  };
}

async function readEntryPage(workDir, workspaceId, { cursor = null, limit } = {}) {
  const size = pageLimit(limit);
  const after = cursor === null ? null : positionOf(cursor, workspaceId);
  const located = locate(workDir).entries;
  const empty = { entries: [], nextCursor: null, skipped: 0, problems: [], truncated: false, updatedAt: located.updatedAt };
  if (located.state !== 'present') {
    if (!after) return empty;
    if (located.state === 'unreadable') throw new Error('external unreadable');
    throw failure('snapshot_changed', CHANGED);
  }
  const opened = await openVerified(located.file);
  if (opened.state === 'missing' || opened.state === 'refused') {
    if (!after) return empty;
    throw failure('snapshot_changed', CHANGED);
  }
  if (opened.state !== 'present') throw new Error('external unreadable');
  try {
    if (after && (opened.ino !== after.ino || opened.size !== after.size || opened.mtimeMs !== after.mtimeMs)) {
      throw failure('snapshot_changed', CHANGED);
    }
    return await pageOf(opened, workspaceId, after, size);
  } finally {
    await opened.handle.close();
  }
}

module.exports = { readEntryPage };