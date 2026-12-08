'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { Worker } = require('node:worker_threads');
const { atomicWrite } = require('./atomic-file');
const wipeBackups = require('./retract-backup-wipe');

function validItem(item) {
  return item && typeof item === 'object' && !Array.isArray(item) &&
    Object.keys(item).sort().join(',') === 'endedAt,messageIds,startedAt,windowId' &&
    typeof item.windowId === 'string' && item.windowId.length > 0 &&
    Array.isArray(item.messageIds) && item.messageIds.every(id => Number.isSafeInteger(id) && id > 0) &&
    typeof item.startedAt === 'string' && Number.isFinite(Date.parse(item.startedAt)) &&
    typeof item.endedAt === 'string' && Number.isFinite(Date.parse(item.endedAt));
}

class RetractBackupQueue {
  constructor(dbPath, notice) {
    this.dbPath = dbPath;
    this.file = path.join(path.dirname(dbPath), 'retract-backup-pending.json');
    this.notice = notice;
    this.items = [];
    this.unsaved = new Set();
    this.active = false;
    this.worker = null;
    this.waiters = [];
    this.corrupt = [];
    this.load();
    this.pump();
  }

  load() {
    const dir = path.dirname(this.file), prefix = `${path.basename(this.file)}.corrupt-`;
    try { this.corrupt = fs.readdirSync(dir).filter(name => name.startsWith(prefix) && name.endsWith('.pending')).map(name => path.join(dir, name)); }
    catch (error) { this.blocked = error; this.notice('backup-list', error); return; }
    let raw;
    try { raw = fs.readFileSync(this.file, 'utf8'); }
    catch (error) { if (error.code !== 'ENOENT') { this.blocked = error; this.notice('backup-list', error); } return; }
    try {
      const items = JSON.parse(raw);
      if (!Array.isArray(items) || !items.every(validItem)) throw new Error('invalid pending list');
      this.items = items;
    } catch {
      const archived = `${this.file}.corrupt-${randomUUID()}.pending`;
      try { fs.renameSync(this.file, archived); this.corrupt.push(archived); }
      catch (error) { this.blocked = error; this.notice('backup-list', error); return; }
      this.notice('backup-list-corrupt', { code: 'INVALID' });
    }
  }

  save() {
    atomicWrite(fs, this.file, JSON.stringify(this.items));
    this.unsaved.clear();
  }

  enqueue(windowId, manifest) {
    const item = { windowId, messageIds: manifest.messageIds, startedAt: manifest.startedAt, endedAt: manifest.endedAt };
    if (!validItem(item)) throw new Error('invalid backup cleanup item');
    this.items.push(item);
    try {
      if (this.blocked) throw this.blocked;
      this.save();
    } catch (error) {
      this.unsaved.add(item);
      this.notice('backup-list-write', error);
    }
    this.pump();
  }

  pump() {
    if (this.active || (!this.corrupt.length && !this.items.length)) return;
    const removeAll = this.corrupt.length > 0;
    const item = removeAll ? null : this.items[0];
    this.active = true;
    let worker;
    try {
      worker = new Worker(path.join(__dirname, 'retract-backup-worker.js'), { workerData: { dbPath: this.dbPath, item, removeAll } });
    } catch (error) {
      this.notice('backup-worker-start', error);
      this.finish(wipeBackups(this.dbPath, item, removeAll), removeAll);
      return;
    }
    this.worker = worker;
    if (!this.waiters.length) worker.unref();
    let result, workerError;
    worker.once('message', message => { result = message; });
    worker.once('error', error => { workerError = error; });
    worker.once('exit', code => {
      this.worker = null;
      if (code !== 0 || !Array.isArray(result) || !result.every(warning => warning && typeof warning === 'object' &&
        (warning.code === undefined || typeof warning.code === 'string'))) {
        this.notice('backup-worker-crash', workerError || { code: code !== 0 ? 'WORKER_EXIT' : 'INVALID_RESULT' });
        this.active = false;
        this.resolveIdle();
        return;
      }
      this.finish(result, removeAll);
    });
  }

  finish(warnings, removeAll) {
    for (const warning of warnings) this.notice('backup', warning);
    try {
      if (removeAll) {
        const pending = this.corrupt[0];
        fs.renameSync(pending, pending.slice(0, -'.pending'.length));
        this.corrupt.shift();
      } else {
        const item = this.items.shift();
        const wasUnsaved = this.unsaved.delete(item);
        if (!wasUnsaved) {
          try { this.save(); } catch (error) { this.notice('backup-list-write', error); }
        }
      }
    } catch (error) {
      this.notice('backup-list', error);
      this.active = false;
      this.resolveIdle();
      return;
    }
    this.active = false;
    this.pump();
    this.resolveIdle();
  }

  resolveIdle() {
    if (this.active) return;
    for (const resolve of this.waiters.splice(0)) resolve();
  }

  idle() {
    if (!this.active) return Promise.resolve();
    this.worker?.ref();
    return new Promise(resolve => this.waiters.push(resolve));
  }
}

module.exports = RetractBackupQueue;
