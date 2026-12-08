'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { atomicWrite } = require('./atomic-file');
const judgeMousecrewWritePath = require('../../kit/core/mousecrew-write/judgeMousecrewWritePath');
const describeMousecrewWriteRefusal = require('../../kit/core/mousecrew-write/describeMousecrewWriteRefusal');

class ClaudeWashReminder {
  constructor(workDir, id, fsImpl = fs) {
    this.fs = fsImpl;
    this.workDir = path.resolve(workDir);
    this.file = ClaudeWashReminder.file(this.workDir, id);
  }

  static file(workDir, id) {
    return path.join(path.resolve(workDir), '.mousecrew', 'wash-reminder', id, 'reminder.json');
  }

  assertWritePath() {
    const relative = path.relative(path.join(this.workDir, '.mousecrew', 'wash-reminder'), path.dirname(this.file));
    if (relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) {
      throw new Error('automatic wash reminder path refused: window id leaves wash-reminder');
    }
    const verdict = judgeMousecrewWritePath(this.workDir, {
      levels: ['wash-reminder', ...relative.split(path.sep).filter(Boolean)], fs: this.fs,
    });
    if (!verdict.ok) {
      const error = new Error(`automatic wash reminder path refused: ${verdict.at} ${describeMousecrewWriteRefusal(verdict)}`);
      if (verdict.why === 'not-directory') error.code = 'ENOTDIR';
      throw error;
    }
  }

  reconcile(session) {
    if (typeof session !== 'string' || !session) return this.clear();
    this.assertWritePath();
    this.fs.mkdirSync(path.dirname(this.file), { recursive: true, mode: 0o700 });
    atomicWrite(this.fs, this.file, `${JSON.stringify({ session })}\n`);
  }

  clear() {
    try {
      this.assertWritePath();
      this.fs.rmSync(this.file, { force: true });
    } catch (error) { if (!['ENOENT', 'ENOTDIR'].includes(error.code)) throw error; }
  }
}

module.exports = ClaudeWashReminder;
