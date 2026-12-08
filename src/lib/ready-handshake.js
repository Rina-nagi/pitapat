const READY_TIMEOUT_MS = 60_000;
const SESSION_STARTUP_TIMEOUT_MS = 15 * 60_000;
const READY_FAILURE = '起不来：握手没回';

class ReadyHandshake {
  constructor(runtime, options = {}) {
    this.runtime = runtime;
    this.timeoutMs = options.timeoutMs ?? READY_TIMEOUT_MS;
    this.setTimeout = options.setTimeout || setTimeout;
    this.clearTimeout = options.clearTimeout || clearTimeout;
    this.timer = null;
    this.failures = 0;
    this.reported = false;
  }

  start(proc) {
    this.startedAt = performance.now();
    const waits = typeof this.runtime.runner.initialize === 'function'
      && this.runtime.runner.initialize(proc) !== false;
    if (!waits) {
      this.runtime._setState('idle');
      this.runtime._drain();
      return;
    }
    this.runtime._setState('starting');
    this._arm(this.timeoutMs, 'initialize');
  }

  ready() {
    this.stop();
    // The outage ended: a real handshake clears the once-per-outage marker.
    this.reported = false;
  }

  stop({ preserveFailure = false } = {}) {
    if (this.timer !== null) this.clearTimeout(this.timer);
    this.timer = null;
    if (!preserveFailure) this.failures = 0;
  }

  _arm(delayMs, phase) {
    this.stop({ preserveFailure: true });
    const generation = this.runtime._generation;
    this.timer = this.setTimeout(() => this._timeout(generation, phase), delayMs);
    if (this.timer?.unref) this.timer.unref();
  }

  _timeout(generation, phase) {
    this.timer = null;
    if (generation !== this.runtime._generation || this.runtime.state !== 'starting' || !this.runtime.proc) return;
    const openingSession = phase === 'session' || this.runtime.runner.startupPhase === 'session';
    const timeoutMs = openingSession ? SESSION_STARTUP_TIMEOUT_MS : this.timeoutMs;
    if (phase === 'initialize' && openingSession) {
      const remaining = timeoutMs - (performance.now() - this.startedAt);
      if (remaining > 0) {
        const notice = this.runtime.runner.slowStartNotice;
        if (notice) this.runtime._emitFlow({ kind: 'process', text: notice });
        this._arm(remaining, 'session');
        return;
      }
    }
    this.failures++;
    const waited = timeoutMs % 1000 === 0
      ? `${timeoutMs / 1000} 秒`
      : `${timeoutMs}ms`;
    const hasTurn = this.runtime._activeTurn() ? '有' : '没有';
    this.runtime._say('error', `${READY_FAILURE}（${this.runtime.cfg.id}，等了 ${waited}，当时${hasTurn}一轮）`);
    if (this.failures === 1 && !openingSession) {
      this.runtime._killAndRestart(READY_FAILURE, { readyHandshake: true });
      return;
    }
    const restarted = this.failures > 1;
    this.runtime._noteProcessGone(READY_FAILURE);
    this.runtime.stop();
    this.runtime._setState('error');
    if (restarted) this.runtime._say('error', `${READY_FAILURE}（${this.runtime.cfg.id}，重起后仍未就绪）`);
    if (!this.reported) {
      this.reported = true;
      this.runtime.emit('gave-up', { agent: this.runtime.name, kind: 'handshake', waited });
    }
  }
}

module.exports = ReadyHandshake;
