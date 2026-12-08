const { execFile } = require('node:child_process');

const WINDOW_MINUTES = new Map([
  ['limit_5h', 300],
  ['limit_7d', 10_080],
]);

function finiteNumber(value) {
  if ((typeof value !== 'number' && typeof value !== 'string')
      || (typeof value === 'string' && value.trim() === '')) return null;
  const number = Number(value);
  return Number.isFinite(number) ? number : null;
}

class KimiQuota {
  constructor({ run = execFile, request = globalThis.fetch, now = Date.now, intervalMs = 60_000 } = {}) {
    this.run = run;
    this.request = request;
    this.now = now;
    this.intervalMs = intervalMs;
    this.sources = new Map();
  }

  get(command, prefixArgs = [], env) {
    const key = JSON.stringify([
      command,
      prefixArgs,
      Object.entries(env || {}).sort(([left], [right]) => left.localeCompare(right)),
    ]);
    let source = this.sources.get(key);
    if (!source) {
      source = { lastAttemptAt: -Infinity, cached: null, pending: null };
      this.sources.set(key, source);
    }
    if (source.pending) return source.pending;
    if (this.now() - source.lastAttemptAt < this.intervalMs) return Promise.resolve(source.cached);
    source.lastAttemptAt = this.now();
    source.pending = this._load(command, prefixArgs, env)
      .then((quota) => {
        if (quota) source.cached = { ...quota, observedAt: new Date(this.now()).toISOString() };
        return source.cached;
      })
      .finally(() => { source.pending = null; });
    return source.pending;
  }

  _credential(command, prefixArgs, env) {
    return new Promise((resolve, reject) => {
      const options = { encoding: 'utf8', timeout: 10_000, maxBuffer: 64 * 1024 };
      if (env) options.env = { ...process.env, ...env };
      this.run(command, [
        ...prefixArgs,
        'auth', 'check', '--provider', 'kimi-coding', '--credentials', '--json',
      ], options, (error, stdout) => {
        const exitCode = error && error.code !== undefined ? error.code : 0;
        if (error) return reject(new Error(`credential unavailable (exit ${exitCode})`));
        try {
          const result = JSON.parse(stdout);
          if (result.status !== 'ready' || typeof result.credentials !== 'string' || !result.credentials) {
            throw new Error('missing credential');
          }
          resolve(result.credentials);
        } catch {
          reject(new Error('credential unavailable (exit 0)'));
        }
      });
    });
  }

  async _load(command, prefixArgs, env) {
    const credential = await this._credential(command, prefixArgs, env);
    let response;
    try {
      response = await this.request('https://api.kimi.com/coding/v1/usages', {
        headers: { Authorization: `Bearer ${credential}` },
      });
    } catch {
      throw new Error('quota request unavailable');
    }
    if (!response.ok) throw new Error(`quota request unavailable (status ${response.status})`);

    let body;
    try { body = await response.json(); }
    catch { throw new Error('quota response unavailable'); }
    const usages = body && body.usages;
    const windows = [];
    for (const [key, minutes] of WINDOW_MINUTES) {
      const usage = usages && usages[key];
      if (!usage || typeof usage !== 'object') continue;
      const ratio = finiteNumber(usage.used_ratio);
      const reset = Date.parse(usage.reset_time);
      if (ratio === null || ratio < 0 || ratio > 1 || !Number.isFinite(reset)) continue;
      windows.push({ minutes, usedPercent: ratio * 100, resetsAt: new Date(reset).toISOString() });
    }
    return windows.length ? { type: 'quota', provider: 'kimi', windows } : null;
  }
}

function getKimiQuota(pi, source) {
  if (pi.provider !== 'kimi-coding') return null;
  return source.get(pi.command[0], pi.command.slice(1), pi.env);
}

module.exports = { KimiQuota, kimiQuota: new KimiQuota(), getKimiQuota };
