'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const sessions = require('./runners/retract-sessions');

class RetractSessionFile {
  constructor(file, runner, marker) {
    const stat = fs.lstatSync(file);
    if (!stat.isFile() || stat.isSymbolicLink() || fs.realpathSync(file) !== file) {
      throw new Error('session file unavailable');
    }
    this.file = file;
    this.mode = stat.mode;
    this.original = fs.readFileSync(file);
    this.cut = sessions[runner].locate(this.original, marker);
    this.removeWhenEmpty = runner === 'claude' && this.cut === 0;
    this.applied = false;
  }

  _replace(bytes) {
    const temporary = path.join(path.dirname(this.file), `.${path.basename(this.file)}.${crypto.randomUUID()}.tmp`);
    let fd = null;
    try {
      fd = fs.openSync(temporary, 'wx', this.mode);
      fs.writeFileSync(fd, bytes);
      const closing = fd;
      fd = null;
      fs.closeSync(closing);
      fs.renameSync(temporary, this.file);
    } catch (error) {
      if (fd !== null) { try { fs.closeSync(fd); } catch {} }
      try { fs.unlinkSync(temporary); } catch (cleanup) { if (cleanup.code !== 'ENOENT') error.cleanupFailed = true; }
      throw error;
    }
  }

  apply() {
    if (this.removeWhenEmpty) fs.unlinkSync(this.file);
    else this._replace(this.original.subarray(0, this.cut));
    this.applied = true;
  }

  restore() {
    if (!this.applied) return;
    this._replace(this.original);
    this.applied = false;
  }
}

module.exports = RetractSessionFile;
