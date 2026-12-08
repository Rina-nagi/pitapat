const fs = require('node:fs');
const path = require('node:path');
const pageSessionFiles = require('./pageSessionFiles');

const HEAD_BYTES = 256 * 1024;
const TAIL_BYTES = 64 * 1024;

function filesUnder(home) {
  const projects = path.join(home, 'projects');
  let directories;
  try {
    directories = fs.readdirSync(projects, { withFileTypes: true });
  } catch {
    return [];
  }

  const files = [];
  for (const directory of directories) {
    if (!directory.isDirectory()) continue;
    const project = path.join(projects, directory.name);
    let entries;
    try {
      entries = fs.readdirSync(project, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (entry.isFile() && entry.name.endsWith('.jsonl')) files.push(path.join(project, entry.name));
    }
  }
  return files;
}

function distinctHomes(homes) {
  const seen = new Set();
  const distinct = [];
  for (const home of homes) {
    let real;
    try {
      real = fs.realpathSync(home);
    } catch {
      continue;
    }
    if (seen.has(real)) continue;
    seen.add(real);
    distinct.push(home);
  }
  return distinct;
}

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

function messageText(content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content
    .filter((block) => block && block.type === 'text' && typeof block.text === 'string')
    .map((block) => block.text)
    .join('\n');
}

function userTitle(row) {
  if (row.type !== 'user' || row.message?.role !== 'user' || row.isMeta || row.toolUseResult !== undefined) {
    return null;
  }
  if (Array.isArray(row.message.content)
    && row.message.content.some((block) => block && block.type === 'tool_result')) return null;

  const text = messageText(row.message.content).trim();
  if (!text || /^<(?:system-reminder|command-name|command-message|local-command-)/.test(text)) return null;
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
      if ((row.type === 'user' || row.type === 'assistant')
        && (row.message?.role === 'user' || row.message?.role === 'assistant')) conversationRows += 1;
      if (!isTail && !sessionId && typeof row.sessionId === 'string' && row.sessionId) {
        sessionId = row.sessionId;
      }
      if (typeof row.cwd === 'string' && row.cwd) {
        if (isTail) tailCwd = row.cwd;
        else headCwd = row.cwd;
      }
      if (!isTail && !title) title = userTitle(row);
      if (sample.complete || isTail) updatedAt = timestamp(row.timestamp);
    }
  }

  if (parsedRows === 0) return undefined;
  if (conversationRows === 0) return null;
  return {
    source: 'claude-code',
    sessionId: sessionId || path.basename(file, '.jsonl'),
    cwd: tailCwd || headCwd,
    title,
    updatedAt: updatedAt || stat.mtime.toISOString(),
    messageCount: null,
    sizeBytes: stat.size,
    path: file,
  };
}

module.exports = function listClaudeCodeSessions(claudeHomes, { cursor = null, limit = 10 } = {}) {
  if (!Array.isArray(claudeHomes)) throw new TypeError('claudeHomes must be an array');
  for (const home of claudeHomes) {
    if (typeof home !== 'string' || home.length === 0) {
      throw new TypeError('each claude home must be a non-empty string');
    }
  }
  const files = distinctHomes(claudeHomes).flatMap(filesUnder).sort();
  return pageSessionFiles(files, inspect, { cursor, limit });
};
