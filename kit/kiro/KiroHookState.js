'use strict';

const fs = require('node:fs');
const crypto = require('node:crypto');
const atomicWrite = require('../core/private-file/atomicWrite');
const kiroStatePaths = require('./kiroStatePaths');

class KiroHookState {
  constructor(options, assertWritePath) {
    this.paths = kiroStatePaths(options);
    this.assertWritePath = assertWritePath;
  }

  read(file) {
    this.assertWritePath();
    try {
      const stat = fs.lstatSync(file);
      if (!stat.isFile() || stat.isSymbolicLink()) throw new Error('workspace hooks: Kiro state is not a plain file');
      return fs.readFileSync(file, 'utf8');
    } catch (error) {
      if (error.code === 'ENOENT') return null;
      throw error;
    }
  }

  cancelledAfter(startedAt) {
    const text = this.read(this.paths.cancellation);
    if (text === null) return false;
    const at = Number(text);
    if (!text.trim() || !Number.isSafeInteger(at) || at < 0) {
      throw new Error('workspace hooks: invalid Kiro cancellation time');
    }
    return at > startedAt;
  }

  stored(sessionId) {
    const text = this.read(this.paths.counter);
    if (text === null) return { count: 0, turn: null };
    let state;
    try { state = JSON.parse(text); } catch { throw new Error('workspace hooks: invalid Kiro stop state'); }
    if (!state || typeof state.sessionId !== 'string' || !Number.isInteger(state.count)
        || state.count < 0 || state.count > 3 || !(state.turn == null || typeof state.turn === 'string')
        || !(state.epoch == null || typeof state.epoch === 'string')) {
      throw new Error('workspace hooks: invalid Kiro stop state');
    }
    if (state.sessionId !== sessionId) return { count: 0, turn: null };
    if (!state.turn || !state.epoch) return { count: state.count, turn: null };
    return { count: state.count, turn: state.epoch === this.epoch() ? state.turn : null };
  }

  setCount(sessionId, count, turn = null) {
    this.assertWritePath();
    const epoch = turn ? this.epoch() : null;
    atomicWrite(fs, this.paths.counter, JSON.stringify({ sessionId, count, turn, epoch }));
  }

  epoch() {
    return this.read(this.paths.epoch) || null;
  }

  endTurn() {
    this.assertWritePath();
    atomicWrite(fs, this.paths.epoch, crypto.randomUUID());
  }

  context() {
    return this.read(this.paths.context) ?? '';
  }

  deleteContext() {
    this.assertWritePath();
    try { fs.unlinkSync(this.paths.context); } catch (error) { if (error.code !== 'ENOENT') throw error; }
  }
}

module.exports = KiroHookState;
