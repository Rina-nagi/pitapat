'use strict';

const fs = require('node:fs');
const { washProfileFor } = require('./runners');

const BACKGROUND_HOLD_CALLER = 'auto-wash:background-hold';
const WASH_LOCK_CALLERS = new Set(['dm', 'dm:telegram', 'dm:command', 'dm:home', 'wash', BACKGROUND_HOLD_CALLER]);
const holdNotice = job => job.opts?.caller === BACKGROUND_HOLD_CALLER;

class SessionChangeLock {
  constructor({ runner, workDir, id, fsImpl = fs, ledger, ensureSessionState, saveSession,
    currentSessionHasContent, say }) {
    this.token = null;
    this.say = say;
    const { WashStop, WashReminder } = washProfileFor({ runner });
    this.piWashStop = WashStop ? new WashStop(workDir, id, fsImpl, { say }) : null;
    this.washReminder = WashReminder ? new WashReminder(workDir, id, fsImpl) : null;
    this.ledger = ledger;
    this.ensureSessionState = ensureSessionState;
    this.saveSession = saveSession;
    this.currentSessionHasContent = currentSessionHasContent;
  }

  active() { return !!this.token; }
  isGreeting() { return !!this.token && this.greeting; }
  isCurrent(token) { return !!token && token === this.token; }
  accepts(token) { return this.token ? token === this.token : !token; }
  blocks(token) { return !!this.token && token !== this.token; }
  acceptsJob(opts = {}) { return !opts.sessionChangeToken || this.isCurrent(opts.sessionChangeToken); }
  allowsWhileWashLocked(opts = {}) {
    return !!opts.sessionChangeToken || WASH_LOCK_CALLERS.has(opts.caller);
  }

  canArchive(queue) {
    if (this.washLocked()) {
      return this.washStopPending()
        || !queue.some(job => this.allowsWhileWashLocked(job.opts));
    }
    return this.piWashStop ? this.piWashStop.canArchive(queue.length) : queue.length === 0;
  }

  begin(localSessionId, sessionId, { greeting = false } = {}) {
    const token = Symbol('session-change');
    this.clearReminder();
    this.token = token;
    this.greeting = greeting;
    this.piWashStop?.beginSessionChange(token, localSessionId, sessionId);
    return token;
  }

  end(token, localSessionId, sessionId, { opening = false } = {}) {
    if (!this.isCurrent(token)) return false;
    this.ledger.autoWashAttempt.end();
    this.piWashStop?.endSessionChange(token, localSessionId, sessionId, { opening });
    this.token = null;
    return true;
  }

  armWashStop({ mode, state, activeTurn, sessionId }) {
    const entry = this.ledger.currentEntry();
    if (!this.piWashStop || state !== 'busy' || !activeTurn
        || !sessionId || entry?.autoWashAttempted) return false;
    return this.piWashStop.arm(sessionId, mode);
  }

  armWashLine({ tokens, sessionId, reminderDue }) {
    this.washReminder?.reconcile(!this.token && reminderDue ? sessionId : null);
    if (!this.piWashStop) return false;
    const entry = this.ledger.currentEntry();
    if (tokens === null || entry?.autoWashAttempted) {
      this.piWashStop.clearLine();
      return false;
    }
    return this.piWashStop.armLine(sessionId, tokens);
  }

  washStopPending() { return !!this.piWashStop?.pending(); }
  washFailure() { return this.ledger.readWashFailure(); }
  washLocked() { return !!this.washFailure(); }

  claimAutoWash(token) {
    if (!this.isCurrent(token)) return { ok: false, reason: 'busy' };
    this.ensureSessionState();
    const entry = this.ledger.currentEntry();
    if (!entry || !this.currentSessionHasContent()) return { ok: false, reason: 'empty_session' };
    if (entry.autoWashAttempted) return { ok: false, reason: 'already_attempted' };
    this.ledger.markAutoWashAttempted();
    if (!this.ledger.autoWashAttempt.begin(entry) || !this.saveSession()) return { ok: false, reason: 'state_save_failed' };
    return { ok: true };
  }

  markWashFailure(value) {
    this.ensureSessionState();
    return this.ledger.markWashFailure(value) && this.saveSession();
  }

  beginWashFallback(token) {
    return this.isCurrent(token)
      && this.ledger.setWashFailureStage('fallback_running') && this.saveSession();
  }

  failWashFallback(reason) {
    return this.ledger.setWashFailureStage('fallback_failed', reason) && this.saveSession();
  }

  prepareWashRetry() { return this.ledger.prepareWashRetry() && this.saveSession(); }
  receiveWashStop(sessionId) { return !!this.piWashStop?.receive(sessionId); }
  finishWashStopTurn() { return !!this.piWashStop?.finishTurn(); }
  clearWashStopGate() { this.piWashStop?.clearGate(); }
  clearReminder() {
    try { this.washReminder?.clear(); }
    catch (error) { this.say('warn', `automatic wash reminder cleanup failed: ${error.message}`); }
  }
  releaseWashStop({ destructive = false } = {}) {
    this.clearReminder();
    return !!this.piWashStop?.release({ destructive });
  }
  holdingQueue() { return !!this.piWashStop?.holdingQueue(); }
  holdsQueue(queue) {
    return !this.token && this.holdingQueue()
      && !(this.washStopPending() && queue.some(holdNotice));
  }
  held() { return this.washLocked() || this.holdingQueue(); }

  enqueuePi(queue, job) {
    if (!this.piWashStop) return false;
    this.piWashStop.enqueue(queue, job);
    return true;
  }

  nextJobIndex(queue) {
    if (this.token) return queue.findIndex(job => job.opts.sessionChangeToken === this.token);
    if (this.holdingQueue()) return queue.findIndex(holdNotice);
    if (this.washLocked()) {
      return queue.findIndex(job => this.allowsWhileWashLocked(job.opts));
    }
    return 0;
  }
}

module.exports = { SessionChangeLock, BACKGROUND_HOLD_CALLER };
