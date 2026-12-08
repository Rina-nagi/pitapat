'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { atomicWrite } = require('./atomic-file');

const FILE_NAME = 'main-thread-stall.json';

class StallRecord {
  constructor(directory) {
    this.file = path.join(directory, FILE_NAME);
  }

  read() {
    try {
      const record = JSON.parse(fs.readFileSync(this.file, 'utf8'));
      if (!record || typeof record.id !== 'string' || !Number.isInteger(record.pid)
          || typeof record.startedAt !== 'string' || !Number.isFinite(record.lagMs)
          || (record.frames !== undefined && (!Array.isArray(record.frames) || !record.frames.every(frame => typeof frame === 'string')))) {
        throw new Error('main-thread-stall.json: invalid record');
      }
      return record;
    } catch (error) { if (error.code === 'ENOENT') return null; throw error; }
  }

  write(record) {
    atomicWrite(fs, this.file, JSON.stringify(record));
  }

  remove(id) {
    if (this.read()?.id === id) fs.unlinkSync(this.file);
  }
}

function textFor(record, previous) {
  const source = `${previous ? '上一个后台' : '后台'} pid ${record.pid} · ${record.startedAt} · stall ${record.id}`;
  const elapsed = `卡了至少 ${record.lagMs}ms`;
  if (record.error) return `${source} · ${elapsed} · 取栈失败 ${record.error}`;
  if (!record.frames) return `${source} · ${elapsed}，主线程一直没回到 JS，栈没取到`;
  return `${source} · ${elapsed} · 从要停到真停下 ${record.pauseMs}ms · ${record.frames.join(' ← ')}`;
}

function recordInBook(book, record, previous = false) {
  const marker = `stall ${record.id} ·`;
  const text = textFor(record, previous);
  if (book.query({ q: marker, limit: 1 }).entries.length) return false;
  book.append({ level: 'warn', kind: 'main-thread-stall', text });
  return true;
}

module.exports = { StallRecord, recordInBook, FILE_NAME };
