'use strict';

const fs = require('node:fs');
const { atomicWrite } = require('./atomic-file');

class AutoWashAttempt {
  constructor(sessionFile, say) {
    this.file = `${sessionFile}.auto-wash`;
    this.say = say;
    this.recovered = false;
  }

  begin(entry) {
    try {
      atomicWrite(fs, this.file, JSON.stringify({ localSessionId: entry.localSessionId, sessionId: entry.sessionId }));
      return true;
    } catch (error) {
      this.say('error', `automatic wash attempt save failed: ${error.code || 'WRITE_FAILED'}`);
      return false;
    }
  }

  end() {
    try { fs.unlinkSync(this.file); return true; }
    catch (error) {
      if (error.code === 'ENOENT') return true;
      this.say('error', `automatic wash attempt cleanup failed: ${error.code || 'REMOVE_FAILED'}`);
      return false;
    }
  }

  /** Removes this record and returns rollback(cause) for a later cleanup failure. */
  remove() {
    let content = null;
    try { content = fs.readFileSync(this.file); }
    catch (error) {
      if (error.code !== 'ENOENT') {
        this.say('error', `automatic wash attempt removal read failed: ${error.code || 'READ_FAILED'}`);
        throw new Error('automatic wash attempt record could not be read for removal');
      }
    }
    if (!this.end()) throw new Error('automatic wash attempt record could not be removed');
    return cause => {
      if (content === null) return;
      try { atomicWrite(fs, this.file, content); }
      catch (error) {
        this.say('error', `automatic wash attempt removal rollback failed: ${error.code || 'WRITE_FAILED'}`);
        throw new AggregateError([cause, error], 'automatic wash attempt record could not be restored');
      }
    };
  }

  recover(entry) {
    if (entry.washFailure) {
      this.end();
      if (entry.washFailure.stage === 'fallback_failed') return false;
      entry.washFailure = { ...entry.washFailure, stage: 'fallback_failed', fallbackReason: 'backend_restart' };
      entry.autoWashAttempted = true;
      return true;
    }
    let attempt;
    try {
      attempt = JSON.parse(fs.readFileSync(this.file, 'utf8'));
      if (!attempt || typeof attempt.localSessionId !== 'string' || !attempt.localSessionId) throw new Error('invalid record');
    } catch (error) {
      if (error.code !== 'ENOENT') this.say('error', `automatic wash attempt read failed: ${error.code || 'INVALID_RECORD'}`);
      return false;
    }
    if (attempt.localSessionId !== entry.localSessionId || attempt.sessionId !== entry.sessionId) {
      this.end();
      return false;
    }
    entry.autoWashAttempted = false;
    this.recovered = true;
    return true;
  }

  saved(method, result) {
    if (this.recovered && method === 'write' && result && this.end()) {
      this.recovered = false;
      this.say('info', '这扇窗的自动换窗被后台重起打断，下一次按线重来。');
    }
    return result;
  }
}

module.exports = AutoWashAttempt;
