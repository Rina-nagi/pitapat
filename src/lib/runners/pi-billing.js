// Cached at module load: the billing watchdog's 10s is a real-world budget,
// never the test clock's business (a mocked clock's queue is shared across
// tests and must not see this timer at all).
const { setTimeout: realSetTimeout, clearTimeout: realClearTimeout } = require('node:timers');
const { classifyPiBilling } = require('../usage-billing');

// Ask pi itself whether this window's login is a subscription — once per
// process, never reading auth.json, and always with --no-refresh so an
// expired oauth is never silently refreshed by the ledger. The answer is
// pinned for every row this process records; any failure leaves 'unknown'.
// The probe belongs to the process it was spawned for: a late answer from
// an old process's probe must not overwrite the billing a newer process
// already settled (restart/stop → start replace this._proc first).
module.exports = function detectBilling() {
  const proc = this._proc;
  const provider = this.cfg.pi && this.cfg.pi.provider;
  const command = Array.isArray(this.cfg.pi && this.cfg.pi.command) ? this.cfg.pi.command : null;
  if (!provider || !command || typeof command[0] !== 'string' || !command[0]) return;
  let child;
  try {
    child = this._spawn(command[0],
      [...command.slice(1), 'auth', 'check', '--provider', provider, '--json', '--no-refresh'],
      { env: { ...process.env, ...(this.cfg.pi.env || {}) }, stdio: ['ignore', 'pipe', 'ignore'] });
  } catch { return; }
  let out = '';
  let done = false;
  const finish = (fn) => { if (done) return; done = true; realClearTimeout(timer); fn(); };
  const timer = realSetTimeout(() => finish(() => { try { child.kill('SIGKILL'); } catch {} }), 10_000);
  timer.unref?.();
  child.stdout.on('data', (d) => { out += d; });
  child.on('error', () => finish(() => {}));
  child.on('close', (code) => finish(() => {
    if (proc !== this._proc) return; // probed process is gone — this answer is not the current process's to take
    if (code !== 0) return;
    try {
      const parsed = JSON.parse(out);
      if (parsed && parsed.status === 'ready' && typeof parsed.authType === 'string') {
        this.billing = classifyPiBilling(provider, parsed.authType);
      }
    } catch { /* stays unknown */ }
  }));
};
