const { app } = require('electron');

class BackendStartup {
  static SAMPLE_INTERVAL_MS = 1_000;
  static IDLE_TIMEOUT_MS = 15_000;
  static MAX_WAIT_MS = 60_000;
  static MIN_CPU_SECONDS = 0.1;

  constructor(child, probe) {
    this.child = child;
    this.probe = probe;
    this.controller = new AbortController();
    this.samples = [];
    this.sampleTimer = null;
  }

  async wait() {
    const deadline = performance.now() + BackendStartup.MAX_WAIT_MS;
    const stop = () => this.controller.abort();
    const spawned = () => this.scheduleSample();
    const deadlineTimer = setTimeout(stop, BackendStartup.MAX_WAIT_MS);
    this.child.once('exit', stop);
    this.child.once('spawn', spawned);
    try {
      while (!this.controller.signal.aborted && performance.now() < deadline) {
        try {
          const health = await this.readHealth();
          if (health && !this.controller.signal.aborted && performance.now() < deadline) return health;
        } catch { /* the backend may not be listening yet */ }
        if (!this.controller.signal.aborted && performance.now() < deadline) await this.pause();
      }
      return null;
    } finally {
      stop();
      clearTimeout(deadlineTimer);
      clearTimeout(this.sampleTimer);
      this.child.removeListener('exit', stop);
      this.child.removeListener('spawn', spawned);
    }
  }

  async readHealth() {
    const response = await this.probe(this.controller.signal);
    if (!response.ok) return null;
    const health = await response.json();
    return health && typeof health === 'object' && health.ok !== false ? health : null;
  }

  scheduleSample() {
    this.sampleTimer = setTimeout(() => this.sample(), BackendStartup.SAMPLE_INTERVAL_MS);
  }

  sample() {
    if (this.controller.signal.aborted) return;
    let cpu;
    try {
      const pid = this.child.pid;
      if (!Number.isInteger(pid) || pid <= 0) return;
      cpu = app.getAppMetrics().find(metric => metric.pid === pid)?.cpu?.cumulativeCPUUsage;
    } catch { return; }
    if (typeof cpu !== 'number' || !Number.isFinite(cpu) || cpu < 0) return;
    const now = performance.now();
    this.samples.push({ at: now, cpu });
    const cutoff = now - BackendStartup.IDLE_TIMEOUT_MS;
    while (this.samples.length > 1 && this.samples[1].at <= cutoff) this.samples.shift();
    const [baseline] = this.samples;
    if (baseline.at <= cutoff && cpu - baseline.cpu < BackendStartup.MIN_CPU_SECONDS) {
      this.controller.abort();
      return;
    }
    this.scheduleSample();
  }

  pause() {
    return new Promise(resolve => {
      const finish = () => {
        clearTimeout(timer);
        this.controller.signal.removeEventListener('abort', finish);
        resolve();
      };
      const timer = setTimeout(finish, 150);
      this.controller.signal.addEventListener('abort', finish, { once: true });
    });
  }
}

module.exports = BackendStartup;
