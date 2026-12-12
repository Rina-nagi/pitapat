'use strict';

class TurnWatchdogs {
  constructor(runtime) {
    this.runtime = runtime;
    this.turn = null;
    this.idle = { timer: null, deadline: null, remaining: null };
    this.hard = { timer: null, deadline: null, remaining: null };
    this.reasons = new Set();
    this.waitTimer = null;
  }

  start(turn) {
    this.clear();
    this.turn = turn;
    this.arm('idle', this.runtime.cfg.turnIdleMs);
    this.arm('hard', this.runtime.cfg.turnHardMs);
  }

  arm(kind, delay) {
    const clock = this[kind], turn = this.turn;
    this.stop(clock);
    clock.remaining = null;
    if (kind === 'idle' && this.runtime._compacting) return;
    clock.deadline = Date.now() + delay;
    clock.timer = setTimeout(() => {
      if (this.turn !== turn || this.runtime._activeTurn() !== turn) return;
      if (kind === 'idle') this.runtime._watchdog(turn);
      else {
        const minutes = Math.round(this.runtime.cfg.turnHardMs / 60000);
        this.runtime._killAndRestart(`no step finished for ${minutes}min`, { said: `${minutes} 分钟没走完一步` });
      }
    }, delay);
    clock.timer.unref?.();
  }

  resetIdle() {
    if (!this.idle.timer || this.reasons.size || this.runtime._compacting) return;
    if (this.runtime._activeTurn() !== this.turn) return;
    this.arm('idle', this.runtime.cfg.turnIdleMs);
  }

  resetHard() {
    if (!this.hard.timer || this.reasons.size) return;
    if (this.runtime._activeTurn() !== this.turn) return;
    this.arm('hard', this.runtime.cfg.turnHardMs);
  }

  pause(reason) {
    if (!this.turn || this.reasons.has(reason)) return;
    this.reasons.add(reason);
    if (this.reasons.size !== 1) return;
    for (const clock of [this.idle, this.hard]) {
      clock.remaining = clock.deadline === null ? null : Math.max(0, clock.deadline - Date.now());
      this.stop(clock);
    }
  }

  resume(reason) {
    if (!this.reasons.delete(reason) || this.reasons.size) return;
    if (this.runtime._activeTurn() !== this.turn) return this.clear();
    for (const kind of ['idle', 'hard']) {
      const remaining = this[kind].remaining;
      if (remaining !== null) this.arm(kind, remaining);
    }
  }

  wait(ms) {
    const turn = this.turn;
    if (!turn) return;
    if (this.waitTimer) clearTimeout(this.waitTimer);
    this.pause('runner');
    this.waitTimer = setTimeout(() => {
      if (this.turn !== turn || this.runtime._activeTurn() !== turn) return;
      this.waitTimer = null;
      this.resume('runner');
    }, ms);
    this.waitTimer.unref?.();
  }

  suspendIdle() {
    this.stop(this.idle);
  }

  resumeIdle() {
    if (!this.turn || this.runtime._activeTurn() !== this.turn || this.reasons.size) return;
    this.arm('idle', this.runtime.cfg.turnIdleMs);
  }

  stop(clock) {
    if (clock.timer) clearTimeout(clock.timer);
    clock.timer = null;
    clock.deadline = null;
  }

  clear() {
    if (this.waitTimer) clearTimeout(this.waitTimer);
    this.waitTimer = null;
    this.reasons.clear();
    this.turn = null;
    for (const clock of [this.idle, this.hard]) {
      this.stop(clock);
      clock.remaining = null;
    }
  }
}

module.exports = TurnWatchdogs;
