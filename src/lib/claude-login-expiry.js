const path = require('node:path');

const DEFAULT_ACCOUNT = 'default';
const PROBE_INTERVAL_MS = 5 * 60 * 1000;

class ClaudeLoginExpiry {
  constructor({ provider, notify, log = () => {}, now = () => new Date(),
    clock = { setTimeout, clearTimeout }, probeIntervalMs = PROBE_INTERVAL_MS } = {}) {
    if (typeof provider !== 'function') throw new TypeError('Claude login provider is required');
    if (typeof notify !== 'function') throw new TypeError('Claude login notifier is required');
    this.provider = provider;
    this.notify = notify;
    this.log = log;
    this.now = now;
    this.clock = clock;
    this.probeIntervalMs = probeIntervalMs;
    this.windows = new Map();
    this.accounts = new Map();
  }

  register(config, onChange) {
    if (!config || config.runner !== 'claude') return null;
    if (typeof onChange !== 'function') throw new TypeError('Claude login change listener is required');
    const window = { config, onChange, login: null, account: null };
    this.windows.set(config.id, window);
    return {
      required: message => this._required(window, message),
      locked: () => window.login !== null,
      status: () => window.login ? { ...window.login } : null,
      retry: job => this._retry(job),
      updateConfig: updated => { window.config = updated; },
      close: () => this._close(window),
    };
  }

  complete(configDir = null) {
    return this._release(this._accountKey(configDir));
  }

  configDir(config) {
    if (!config || config.runner !== 'claude') throw new TypeError('Claude window config is required');
    return config.claudeHomeExplicit ? path.resolve(config.claudeHome) : null;
  }

  _required(window, message) {
    if (window.login) return false;
    const configDir = this.configDir(window.config);
    const key = this._accountKey(configDir);
    let account = this.accounts.get(key);
    if (!account) {
      account = { key, configDir, windows: new Set(), timer: null };
      this.accounts.set(key, account);
      this._schedule(account);
      void Promise.resolve(this.notify(
        'login', window.config.id, window.config.displayName || window.config.id,
      )).catch(error => this.log(`Claude login push failed: ${error.message}`));
    }
    window.account = key;
    window.login = {
      needed: true,
      provider: 'claude',
      since: new Date(this.now()).toISOString(),
      message,
    };
    account.windows.add(window.config.id);
    window.onChange(true);
    return true;
  }

  _retry(job) {
    const { onStart: _onStart, freshness: _freshness, ...opts } = job.opts;
    return { message: job.message, opts, resolve: job.resolve, reject: job.reject, _chunks: [] };
  }

  _schedule(account) {
    account.timer = this.clock.setTimeout(() => {
      account.timer = null;
      if (this.accounts.get(account.key) !== account) return;
      Promise.resolve(this.provider(account.configDir)).then(status => {
        if (this.accounts.get(account.key) !== account) return;
        if (status?.loggedIn) this._release(account.key);
        else this._schedule(account);
      }).catch(error => {
        if (this.accounts.get(account.key) !== account) return;
        this.log(`Claude login probe failed: ${error.message}`);
        this._schedule(account);
      });
    }, this.probeIntervalMs);
    account.timer?.unref?.();
  }

  _release(key) {
    const account = this.accounts.get(key);
    if (!account) return 0;
    this.accounts.delete(key);
    if (account.timer) this.clock.clearTimeout(account.timer);
    let released = 0;
    for (const id of account.windows) {
      const window = this.windows.get(id);
      if (!window || window.account !== key || !window.login) continue;
      window.account = null;
      window.login = null;
      released++;
      window.onChange(false);
    }
    return released;
  }

  _close(window) {
    if (this.windows.get(window.config.id) !== window) return;
    this.windows.delete(window.config.id);
    const account = this.accounts.get(window.account);
    if (!account) return;
    account.windows.delete(window.config.id);
    if (account.windows.size) return;
    this.accounts.delete(account.key);
    if (account.timer) this.clock.clearTimeout(account.timer);
  }

  _accountKey(configDir) {
    return configDir ? `explicit:${path.resolve(configDir)}` : DEFAULT_ACCOUNT;
  }
}

module.exports = ClaudeLoginExpiry;
