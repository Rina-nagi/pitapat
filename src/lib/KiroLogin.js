const { execFile } = require('node:child_process');
const path = require('node:path');
const KiroExecutable = require('./KiroExecutable');
const { ACP_PROVIDERS } = require('../../kit/acp-providers.mjs');
const acpTerminalCommand = require('./acp-terminal-command');
const { acpNotInstalled, acpModelsUnavailable } = require('./acp-login-table');

const INSTALL_URL = 'https://kiro.dev/docs/cli/';

function loggedInFromWhoami(text) {
  let parsed;
  try { parsed = JSON.parse(text); } catch { return false; }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return false;
  return typeof parsed.provider === 'string' && parsed.provider.trim() !== '';
}

function modelsFromCatalog(text) {
  let parsed;
  try { parsed = JSON.parse(text); } catch { throw new Error('Kiro model list is not JSON.'); }
  if (!parsed || typeof parsed !== 'object' || !Array.isArray(parsed.models)) {
    throw new Error('Kiro model list has no models array.');
  }
  return parsed.models.map((model) => {
    if (!model || typeof model !== 'object'
        || typeof model.model_id !== 'string' || !model.model_id.trim()) {
      throw new Error('Kiro model entry has no model_id.');
    }
    return {
      id: model.model_id,
      name: typeof model.model_name === 'string' && model.model_name.trim()
        ? model.model_name : model.model_id,
      thinkingLevels: [],
      contextWindow: Number.isFinite(model.context_window_tokens) ? model.context_window_tokens : null,
    };
  });
}

class KiroLogin {
  constructor({
    locator = new KiroExecutable(),
    execFileImpl = execFile,
    statusTimeoutMs = 10_000,
    modelsTimeoutMs = 20_000,
    description = ACP_PROVIDERS.kiro,
  } = {}) {
    this.description = description;
    this.providerId = description.id || 'kiro';
    this.providerName = description.name || 'Kiro';
    this.commandName = description.command || 'kiro-cli';
    if (!locator || typeof locator.locate !== 'function') throw new TypeError('Kiro locator is required');
    this.locator = locator;
    this.execFile = execFileImpl;
    this.statusTimeoutMs = statusTimeoutMs;
    this.modelsTimeoutMs = modelsTimeoutMs;
    this.children = new Set();
    this.forceTimers = new Map();
    this.lifetime = new AbortController();
    this.closed = false;
    this.command = null;
    this.locating = this._locate(this.lifetime.signal);
    this.locating.catch(() => {});
  }

  _cancelled() {
    return Object.assign(new Error('Login cancelled.'), { code: 'login_cancelled' });
  }

  _throwIfStopped(signal) {
    if (this.closed || signal?.aborted) throw this._cancelled();
  }

  _releaseChild(child) {
    this.children.delete(child);
    const timer = this.forceTimers.get(child);
    if (timer) clearTimeout(timer);
    this.forceTimers.delete(child);
  }

  _trackChild(child) {
    if (!child?.once) return;
    this.children.add(child);
    child.once('close', () => this._releaseChild(child));
  }

  _terminateChild(child) {
    if (!this.children.has(child) || this.forceTimers.has(child)) return;
    try { child.kill('SIGTERM'); } catch { /* already gone */ }
    const timer = setTimeout(() => {
      if (!this.children.has(child)) return;
      try { child.kill('SIGKILL'); } catch { /* already gone */ }
    }, 500);
    if (timer.unref) timer.unref();
    this.forceTimers.set(child, timer);
  }

  _forceKillChild(child) {
    if (!this.children.has(child)) return;
    const timer = this.forceTimers.get(child);
    if (timer) clearTimeout(timer);
    this.forceTimers.delete(child);
    try { child.kill('SIGKILL'); } catch { /* already gone */ }
  }

  _run(command, args, { timeoutMs, signal }) {
    this._throwIfStopped(signal);
    return new Promise((resolve, reject) => {
      const signals = new Set([signal, this.lifetime.signal].filter(Boolean));
      let child;
      let timer = null;
      let settled = false;
      const finish = (error, value) => {
        if (settled) return;
        settled = true;
        if (timer) clearTimeout(timer);
        for (const item of signals) item.removeEventListener('abort', abort);
        if (error) reject(error);
        else resolve(value);
      };
      const abort = () => {
        this._terminateChild(child);
        finish(this._cancelled());
      };
      child = this.execFile(
        command,
        args,
        { encoding: 'utf8', timeout: timeoutMs },
        (error, stdout) => {
          if (this.closed || signal?.aborted) return finish(this._cancelled());
          if (error) {
            return finish(Object.assign(new Error('Kiro command failed.'), {
              code: 'kiro_command_failed', cause: error,
            }));
          }
          return finish(null, String(stdout || ''));
        },
      );
      this._trackChild(child);
      timer = setTimeout(() => {
        this._terminateChild(child);
        finish(Object.assign(new Error('Kiro command timed out.'), { code: 'kiro_timeout' }));
      }, timeoutMs);
      if (timer.unref) timer.unref();
      if (this.closed || [...signals].some((item) => item.aborted)) abort();
      else for (const item of signals) item.addEventListener('abort', abort, { once: true });
    });
  }

  _notInstalled() {
    return acpNotInstalled({
      provider: this.providerId, command: this.commandName, name: this.providerName, installUrl: INSTALL_URL,
    });
  }

  _modelsUnavailable(cause) {
    return acpModelsUnavailable({
      provider: this.providerId, command: this.commandName, name: this.providerName, cause,
    });
  }

  async _locate(signal) {
    this.command = null;
    const command = await this.locator.locate(signal);
    this._throwIfStopped(signal);
    this.command = command && path.isAbsolute(command) ? command : null;
    return this.command;
  }

  windowStartup() {
    if (!this.command) throw this._notInstalled();
    return { command: this.command };
  }

  async provider() {
    const signal = this.lifetime.signal;
    const command = await this._locate(signal);
    this._throwIfStopped(signal);
    let loggedIn = false;
    if (command) {
      try {
        const output = await this._run(command, ['whoami', '--format', 'json'], {
          timeoutMs: this.statusTimeoutMs, signal,
        });
        loggedIn = loggedInFromWhoami(output);
      } catch {
        loggedIn = false;
      }
    }
    this._throwIfStopped(signal);
    return {
      id: 'kiro',
      name: 'Kiro',
      authTypes: ['oauth'],
      installed: Boolean(command),
      loggedIn,
      credential: 'kiro',
      ...(command ? { command, terminalLoginCommand: acpTerminalCommand(command, this.description) } : { installUrl: INSTALL_URL }),
    };
  }

  async listModels() {
    const signal = this.lifetime.signal;
    const command = await this._locate(signal);
    this._throwIfStopped(signal);
    if (!command) throw this._notInstalled();
    let output;
    try {
      output = await this._run(command, ['chat', '--list-models', '--format', 'json'], {
        timeoutMs: this.modelsTimeoutMs, signal,
      });
    } catch (error) {
      if (error?.code === 'login_cancelled') throw error;
      throw this._modelsUnavailable(error);
    }
    try {
      return modelsFromCatalog(output);
    } catch (error) {
      throw this._modelsUnavailable(error);
    }
  }

  destroy() {
    if (this.closed) return;
    this.closed = true;
    this.lifetime.abort();
    for (const child of this.children) this._forceKillChild(child);
    this.locator.destroy?.();
  }
}

module.exports = KiroLogin;