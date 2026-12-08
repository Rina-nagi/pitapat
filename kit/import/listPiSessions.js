const fs = require('node:fs');
const path = require('node:path');
const pageSessionFiles = require('./pageSessionFiles');

const HEAD_BYTES = 256 * 1024;
const TAIL_BYTES = 64 * 1024;
const NAME_BLOCK_BYTES = 64 * 1024;
const SESSION_INFO = Buffer.from('"session_info"');

function filesUnder(directory) {
  let children;
  try {
    children = fs.readdirSync(directory, { withFileTypes: true });
  } catch {
    return [];
  }

  const files = [];
  for (const child of children) {
    if (!child.isDirectory()) continue;
    const sessionDir = path.join(directory, child.name);
    let entries;
    try {
      entries = fs.readdirSync(sessionDir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (entry.isFile() && entry.name.endsWith('.jsonl')) files.push(path.join(sessionDir, entry.name));
    }
  }
  return files;
}

function distinctDirectories(directories) {
  const seen = new Set();
  const distinct = [];
  for (const directory of directories) {
    let real;
    try {
      real = fs.realpathSync(directory);
    } catch {
      continue;
    }
    if (seen.has(real)) continue;
    seen.add(real);
    distinct.push(directory);
  }
  return distinct;
}

function readPart(fd, start, length) {
  return readBytes(fd, start, length).toString('utf8');
}

function readBytes(fd, start, length) {
  const buffer = Buffer.alloc(length);
  const bytesRead = fs.readSync(fd, buffer, 0, length, start);
  return buffer.subarray(0, bytesRead);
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

function messageText(content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content
    .filter((block) => block && block.type === 'text' && typeof block.text === 'string')
    .map((block) => block.text)
    .join('\n');
}

function userTitle(row) {
  if (row.type !== 'message' || row.message?.role !== 'user') return null;
  const text = messageText(row.message.content).trim();
  if (!text) return null;
  return Array.from(text.replace(/\s+/g, ' ')).slice(0, 40).join('');
}

function sessionInfoName(line) {
  let row;
  try {
    row = JSON.parse(line);
  } catch {
    return undefined;
  }
  if (!row || typeof row !== 'object' || Array.isArray(row) || row.type !== 'session_info') return undefined;
  return typeof row.name === 'string' ? row.name.trim() : '';
}

function lastSessionInfoIn(segments, lastLine, restsAtFileStart) {
  const candidates = segments.slice(restsAtFileStart ? 0 : 1);
  if (restsAtFileStart) candidates.push(lastLine);
  for (let index = candidates.length - 1; index >= 0; index -= 1) {
    const name = sessionInfoName(candidates[index].toString('utf8'));
    if (name !== undefined) return name || null;
  }
  return undefined;
}

function scanBlock(chunk, restsAtFileStart) {
  const segments = [];
  let from = 0;
  for (let newline = chunk.indexOf(0x0a); newline !== -1; newline = chunk.indexOf(0x0a, from)) {
    segments.push(chunk.subarray(from, newline));
    from = newline + 1;
  }
  const lastLine = chunk.subarray(from);
  const name = chunk.includes(SESSION_INFO) ? lastSessionInfoIn(segments, lastLine, restsAtFileStart) : undefined;
  const rest = restsAtFileStart ? null : segments.length > 0 ? segments[0] : chunk;
  return { name, rest };
}

function lastSessionInfoName(file, size) {
  const fd = fs.openSync(file, 'r');
  try {
    let end = size;
    let carry = null;
    while (end > 0) {
      const start = Math.max(0, end - NAME_BLOCK_BYTES);
      const block = readBytes(fd, start, end - start);
      const { name, rest } = scanBlock(carry ? Buffer.concat([block, carry]) : block, start === 0);
      if (name !== undefined) return name;
      carry = rest;
      end = start;
    }
    return null;
  } finally {
    fs.closeSync(fd);
  }
}

function summarize(sample) {
  const seen = {
    parsedRows: 0, conversationRows: 0, sessionId: null, headCwd: null, tailCwd: null,
    firstUserTitle: null, updatedAt: null,
  };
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
      seen.parsedRows += 1;
      if (row.type === 'message' && (row.message?.role === 'user' || row.message?.role === 'assistant')) {
        seen.conversationRows += 1;
      }
      if (!isTail && !seen.sessionId && row.type === 'session' && typeof row.id === 'string' && row.id) {
        seen.sessionId = row.id;
      }
      if (typeof row.cwd === 'string' && row.cwd) {
        if (isTail) seen.tailCwd = row.cwd;
        else seen.headCwd = row.cwd;
      }
      if (!isTail && !seen.firstUserTitle) seen.firstUserTitle = userTitle(row);
      if (sample.complete || isTail) seen.updatedAt = timestamp(row.timestamp);
    }
  }
  return seen;
}

function inspect(file) {
  const stat = fs.statSync(file);
  const seen = summarize(sampledLines(file, stat.size));
  if (seen.parsedRows === 0) return undefined;
  if (seen.conversationRows === 0) return null;
  const name = lastSessionInfoName(file, stat.size);
  return {
    source: 'pi',
    sessionId: seen.sessionId || path.basename(file, '.jsonl'),
    cwd: seen.tailCwd || seen.headCwd,
    title: name || seen.firstUserTitle,
    updatedAt: seen.updatedAt || stat.mtime.toISOString(),
    messageCount: null,
    sizeBytes: stat.size,
    path: file,
  };
}

module.exports = function listPiSessions(sessionDirectories, { cursor = null, limit = 10 } = {}) {
  if (!Array.isArray(sessionDirectories)) throw new TypeError('sessionDirectories must be an array');
  for (const directory of sessionDirectories) {
    if (typeof directory !== 'string' || directory.length === 0) {
      throw new TypeError('each session directory must be a non-empty string');
    }
  }
  const files = distinctDirectories(sessionDirectories).flatMap(filesUnder).sort();
  return pageSessionFiles(files, inspect, { cursor, limit });
};