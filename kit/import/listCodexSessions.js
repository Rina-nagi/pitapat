const fs = require('node:fs');
const isCodexInjectedText = require('./isCodexInjectedText');
const listCodexSessionFiles = require('./listCodexSessionFiles');
const pageSessionFiles = require('./pageSessionFiles');

const HEAD_BYTES = 256 * 1024;
const TAIL_BYTES = 64 * 1024;

function readPart(fd, start, length) {
  const buffer = Buffer.alloc(length);
  const bytesRead = fs.readSync(fd, buffer, 0, length, start);
  return buffer.subarray(0, bytesRead).toString('utf8');
}

function sampledLines(file, size) {
  const fd = fs.openSync(file, 'r');
  try {
    if (size <= HEAD_BYTES + TAIL_BYTES) {
      return { head: readPart(fd, 0, size).split('\n'), tail: [], complete: true };
    }

    const head = readPart(fd, 0, HEAD_BYTES).split('\n');
    head.pop();
    const tailStart = size - TAIL_BYTES;
    const tail = readPart(fd, tailStart, size - tailStart).split('\n');
    if (tailStart > 0 && readPart(fd, tailStart - 1, 1) !== '\n') tail.shift();
    return { head, tail, complete: false };
  } finally {
    fs.closeSync(fd);
  }
}

function timestamp(value) {
  if (typeof value !== 'string' && typeof value !== 'number') return null;
  const parsed = new Date(value);
  return Number.isNaN(parsed.getTime()) ? null : parsed.toISOString();
}

function userTitle(row) {
  if (row.type !== 'response_item' || row.payload?.type !== 'message' || row.payload.role !== 'user') {
    return null;
  }
  const text = (Array.isArray(row.payload.content) ? row.payload.content : [])
    .filter((block) => block && block.type === 'input_text' && typeof block.text === 'string' && block.text.trim())
    .filter((block) => !isCodexInjectedText(block.text))
    .map((block) => block.text)
    .join('\n')
    .trim();
  if (!text) return null;
  return Array.from(text.replace(/\s+/g, ' ')).slice(0, 40).join('');
}

function inspect(file) {
  const stat = fs.statSync(file);
  let parsedRows = 0;
  let conversationRows = 0;
  let sessionId = null;
  let headCwd = null;
  let tailCwd = null;
  let title = null;
  let updatedAt = null;

  const sample = sampledLines(file, stat.size);
  for (const [lines, isTail] of [[sample.head, false], [sample.tail, true]]) {
    for (const line of lines) {
      if (!line.trim()) continue;
      let row;
      try {
        row = JSON.parse(line);
      } catch {
        continue;
      }
      if (!row || typeof row !== 'object' || Array.isArray(row)) continue;
      parsedRows += 1;
      if (row.type === 'response_item' && row.payload?.type === 'message'
        && (row.payload.role === 'user' || row.payload.role === 'assistant')) conversationRows += 1;
      if (!isTail && row.type === 'session_meta' && !sessionId) {
        const candidate = row.payload?.id || row.payload?.session_id;
        if (typeof candidate === 'string' && candidate) sessionId = candidate;
      }
      if (typeof row.payload?.cwd === 'string' && row.payload.cwd) {
        if (isTail) tailCwd = row.payload.cwd;
        else headCwd = row.payload.cwd;
      }
      if (!isTail && !title) title = userTitle(row);
      if (sample.complete || isTail) updatedAt = timestamp(row.timestamp);
    }
  }

  if (parsedRows === 0) return undefined;
  if (conversationRows === 0) return null;
  return {
    source: 'codex',
    sessionId,
    cwd: tailCwd || headCwd,
    title,
    updatedAt: updatedAt || stat.mtime.toISOString(),
    messageCount: null,
    sizeBytes: stat.size,
    path: file,
  };
}

module.exports = function listCodexSessions(codexHome, { cursor = null, limit = 10 } = {}) {
  if (typeof codexHome !== 'string' || codexHome.length === 0) {
    throw new TypeError('codexHome must be a non-empty string');
  }
  return pageSessionFiles(listCodexSessionFiles(codexHome), inspect, { cursor, limit });
};
