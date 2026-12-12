'use strict';

const HEARTBEAT_MS = 15_000;
const PROBE_MS = 3_000;

// 手机锁屏后连接可能已经死了却一直没发 close：只认 close 会把这通一直当成「正在通话」。
class CallLine {
  constructor(socket) {
    this.socket = socket;
    this.answered = true;
    this.waiters = new Set();
    socket.on('pong', () => this.pong());
    this.timer = setInterval(() => this.beat(), HEARTBEAT_MS);
    this.timer.unref?.();
  }

  pong() {
    this.answered = true;
    for (const resolve of [...this.waiters]) resolve(true);
  }

  ping() {
    try { this.socket.ping(); return true; } catch { return false; }
  }

  beat() {
    if (!this.answered) { this.socket.terminate(); return; }
    this.answered = false;
    this.ping();
  }

  probe() {
    if (this.socket.readyState !== this.socket.OPEN) return Promise.resolve(false);
    return new Promise(resolve => {
      const done = alive => {
        clearTimeout(timer);
        this.waiters.delete(done);
        resolve(alive);
      };
      const timer = setTimeout(() => done(false), PROBE_MS);
      this.waiters.add(done);
      if (!this.ping()) done(true);
    });
  }

  stop() {
    clearInterval(this.timer);
    for (const resolve of [...this.waiters]) resolve(false);
  }
}

module.exports = { CallLine, HEARTBEAT_MS, PROBE_MS };
