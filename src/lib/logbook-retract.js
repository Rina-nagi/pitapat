'use strict';

const fs = require('node:fs');
const crypto = require('node:crypto');

function readFullOrNull(fd, bytes, offset) {
  const chunk = Buffer.allocUnsafe(bytes);
  let read = 0;
  while (read < bytes) {
    const n = fs.readSync(fd, chunk, read, bytes - read, offset + read);
    if (n === 0) return null;   // the file ends first: never spin
    read += n;
  }
  return chunk;
}

function rewrite(file, agent, startedAt, endedAt, tailKeep) {
  const start = Date.parse(startedAt), end = Date.parse(endedAt);
  const lines = fs.readFileSync(file, 'utf8').split('\n');
  const index = [], tail = [], output = [];
  let size = 0, count = 0;
  for (const line of lines.slice(0, -1)) {
    let entry;
    try { entry = JSON.parse(line); } catch { entry = null; }
    let text = line;
    if (entry && entry.agent === agent && entry.kind !== 'retract'
        && Date.parse(entry.ts) >= start && Date.parse(entry.ts) <= end) {
      entry.text = '（这一轮已撤回）';
      text = JSON.stringify(entry);
      count++;
    }
    const bytes = Buffer.byteLength(text) + 1;
    if (entry && Number.isFinite(entry.seq)) {
      index.push({ seq: entry.seq, offset: size, bytes, level: entry.level,
        agent: entry.agent ?? null, kind: entry.kind });
      tail.push(entry);
    }
    output.push(`${text}\n`);
    size += bytes;
  }
  if (!count) return null;
  const temporary = `${file}.retract-${process.pid}-${crypto.randomUUID()}`;
  try {
    fs.writeFileSync(temporary, output.join(''), { mode: 0o600, flag: 'wx' });
    fs.renameSync(temporary, file);
  } catch (error) {
    try { fs.unlinkSync(temporary); } catch {}
    throw error;
  }
  return { index, tail: tail.slice(-tailKeep), size, count };
}

module.exports = { readFullOrNull, rewrite };
