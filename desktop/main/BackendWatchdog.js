const { performance } = require('node:perf_hooks');

const PROBE_TIMEOUT_MS = 5_000;
const PROBE_DELAY_MS = 5_000;
const STUCK_MS = 60_000;
const MIN_FAILURES = 4;

class BackendWatchdog {
  constructor({ probe, onStuck, now = () => performance.now(), wallNow = Date.now,
    setTimer = setTimeout, clearTimer = clearTimeout, probeTimeoutMs = PROBE_TIMEOUT_MS,
    probeDelayMs = PROBE_DELAY_MS, stuckMs = STUCK_MS, minFailures = MIN_FAILURES }) {
    this.probe = probe;
    this.onStuck = onStuck;
    this.now = now;
    this.wallNow = wallNow;
    this.setTimer = setTimer;
    this.clearTimer = clearTimer;
    this.probeTimeoutMs = probeTimeoutMs;
    this.probeDelayMs = probeDelayMs;
    this.stuckMs = stuckMs;
    this.minFailures = minFailures;
    this.generation = 0;
    this.timer = null;
    this.controller = null;
    this.running = false;
    this._resetFailures();
  }

  start() {
    this.stop();
    this.running = true;
    this.lastHealthyAt = this.wallNow();
    const generation = this.generation;
    this._schedule(generation, 0);
  }

  stop() {
    this.running = false;
    this.generation += 1;
    if (this.timer) this.clearTimer(this.timer);
    this.timer = null;
    if (this.controller) this.controller.abort();
    this.controller = null;
    this._resetFailures();
  }

  _resetFailures() {
    this.firstFailureAt = null;
    this.firstFailureWallAt = null;
    this.failures = 0;
  }

  _schedule(generation, delay) {
    if (!this.running || generation !== this.generation) return;
    this.timer = this.setTimer(() => {
      this.timer = null;
      void this._check(generation);
    }, delay);
    this.timer?.unref?.();
  }

  async _check(generation) {
    if (!this.running || generation !== this.generation) return;
    const startedAt = this.now();
    const startedWallAt = this.wallNow();
    if (this._isStuck(startedAt)) {
      this._fireStuck(startedAt);
      return;
    }
    const controller = new AbortController();
    this.controller = controller;
    const timeout = this.setTimer(() => controller.abort(), this.probeTimeoutMs);
    timeout?.unref?.();
    let answered = false;
    try {
      await this.probe(controller.signal);
      answered = true;
    } catch { /* no HTTP response */ }
    this.clearTimer(timeout);
    if (this.controller === controller) this.controller = null;
    if (!this.running || generation !== this.generation) return;

    if (answered) {
      this.lastHealthyAt = this.wallNow();
      this._resetFailures();
    } else {
      if (this.firstFailureAt === null) {
        this.firstFailureAt = startedAt;
        this.firstFailureWallAt = startedWallAt;
      }
      this.failures += 1;
      const now = this.now();
      if (this._isStuck(now)) {
        this._fireStuck(now);
        return;
      }
    }
    this._schedule(generation, this.probeDelayMs);
  }

  _isStuck(now) {
    return this.firstFailureAt !== null && this.failures >= this.minFailures
      && now - this.firstFailureAt >= this.stuckMs;
  }

  _fireStuck(now) {
    this.running = false;
    this.onStuck({
      lastHealthyAt: new Date(this.lastHealthyAt).toISOString(),
      firstFailureAt: new Date(this.firstFailureWallAt).toISOString(),
      detectedAt: new Date(this.wallNow()).toISOString(),
      stuckForMs: now - this.firstFailureAt,
      failures: this.failures,
    });
  }
}

module.exports = BackendWatchdog;
