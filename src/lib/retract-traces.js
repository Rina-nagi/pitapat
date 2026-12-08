'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { sweepPartials } = require('./db-backup');
const RetractBackupQueue = require('./retract-backup-queue');
const { removePiHandoffFailureRecords } = require('./pi-handoff-failure-record');

function code(error) {
  return typeof error?.code === 'string' && /^[A-Za-z0-9_.-]{1,64}$/.test(error.code) ? error.code : 'UNKNOWN';
}

class RetractTraces {
  constructor({ manager, store, dbPath, logbook, userReports, say }) {
    this.manager = manager;
    this.store = store;
    this.dbPath = dbPath;
    this.logbook = logbook;
    this.userReports = userReports;
    this.say = say;
    this.backups = new RetractBackupQueue(dbPath, (stage, error) => this._notice(stage, error));
  }

  _notice(stage, error) {
    const count = Number.isSafeInteger(error?.count) && error.count > 0 ? error.count : 1;
    try { this.say('warn', `撤回清理 ${stage} 失败：code=${code(error)} count=${count}`); } catch {}
  }

  _step(stage, run) {
    try { run(); } catch (error) { this._notice(stage, error); }
  }

  idle() {
    return this.backups.idle();
  }

  clean(windowId, cfg, manifest) {
    this._step('backup-partial', () => {
      const result = sweepPartials(path.dirname(this.dbPath), path.basename(this.dbPath));
      if (result.count) throw Object.assign(new Error('partial cleanup failed'), result);
    });
    this._step('backup', () => this.backups.enqueue(windowId, manifest));
    this._step('wal', () => {
      const result = this.store.db.prepare('PRAGMA wal_checkpoint(TRUNCATE)').get();
      if (result.busy) throw Object.assign(new Error('checkpoint busy'), { code: 'BUSY' });
    });
    this._step('server-log', () => this.logbook?.removeRetracted(windowId, manifest.startedAt, manifest.endedAt));
    this._step('user-reports', () => this.userReports?.removeRetracted(windowId, manifest.startedAt, manifest.endedAt));
    this._step('handoff-prewrite', () => {
      if (manifest.prewriteCleanupIncomplete) this.manager.discardHandoffPrewrite(windowId, '对话已撤回', { clearPrivateRoot: true });
    });
    this._step('handoff-failed', () => {
      if (cfg.runner === 'pi') removePiHandoffFailureRecords(fs, cfg.pi.sessionDir, windowId, manifest.startedAt);
    });
  }
}

module.exports = RetractTraces;
