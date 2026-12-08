'use strict';

const path = require('node:path');

const HEADER_LIMIT = 64 * 1024;

function sessionHeader(fsImpl, file) {
  const descriptor = fsImpl.openSync(file, 'r');
  try {
    const buffer = Buffer.alloc(HEADER_LIMIT);
    const bytes = fsImpl.readSync(descriptor, buffer, 0, buffer.length, 0);
    const newline = buffer.indexOf(0x0a, 0);
    if (newline < 0 && bytes === buffer.length) return null;
    const text = buffer.subarray(0, newline < 0 ? bytes : newline).toString('utf8')
      .replace(/^\uFEFF/, '').trim();
    return text ? JSON.parse(text) : null;
  } finally {
    fsImpl.closeSync(descriptor);
  }
}

function findPiSessionFile(fsImpl, sessionDir, sessionId) {
  if (typeof sessionDir !== 'string' || typeof sessionId !== 'string' || !sessionId) return null;
  const matches = [];
  try {
    for (const entry of fsImpl.readdirSync(path.resolve(sessionDir), { withFileTypes: true })) {
      if (!entry.isFile() || !entry.name.endsWith('.jsonl')) continue;
      const file = path.join(path.resolve(sessionDir), entry.name);
      let header;
      try { header = sessionHeader(fsImpl, file); } catch { continue; }
      if (header?.type === 'session' && header.id === sessionId) matches.push(file);
      if (matches.length > 1) return null;
    }
  } catch {
    return null;
  }
  return matches.length === 1 ? matches[0] : null;
}

module.exports = findPiSessionFile;
