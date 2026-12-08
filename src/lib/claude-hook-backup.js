'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { atomicWrite } = require('./atomic-file');
const judgeMousecrewWritePath = require('../../kit/core/mousecrew-write/judgeMousecrewWritePath');
const ClaudeHookMoveError = require('./claude-hook-move-error');

const BACKUP_DIRECTORY = 'hooks-backup';

class ClaudeHookBackup {
  constructor(files) {
    this.files = files;
    this.directory = path.join(files.root, '.mousecrew', BACKUP_DIRECTORY);
    this.stamp = new Date().toISOString().replace(/[-:]/g, '').slice(0, 15).replace('T', '-');
    this.backups = [];
  }

  assertWritePath() {
    if (!this.files.safe() || !judgeMousecrewWritePath(this.files.root, { levels: [BACKUP_DIRECTORY] }).ok) {
      throw new ClaudeHookMoveError('symlink_refused');
    }
  }

  target(record) {
    const base = path.join(this.directory, `${path.basename(record.absolutePath)}.${this.stamp}`);
    let target = base;
    for (let suffix = 2; ; suffix += 1) {
      try { fs.lstatSync(target); }
      catch (error) {
        if (error.code === 'ENOENT') return target;
        throw error;
      }
      target = `${base}-${suffix}`;
    }
  }

  create(records) {
    this.assertWritePath();
    fs.mkdirSync(this.directory, { recursive: true, mode: 0o700 });
    this.assertWritePath();
    for (const record of records) {
      if (record.bytes === null) continue;
      const target = this.target(record);
      this.assertWritePath();
      atomicWrite(fs, target, record.bytes, record.mode);
      this.backups.push({ of: record.path, path: `.mousecrew/${BACKUP_DIRECTORY}/${path.basename(target)}`, absolutePath: target });
      fs.chmodSync(target, record.mode);
    }
    return this.backups;
  }
}

module.exports = ClaudeHookBackup;
