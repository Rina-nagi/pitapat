'use strict';

const path = require('node:path');
const runCommand = require('./run-command');
const ExecutableLocator = require('./ExecutableLocator');
const acpTerminalCommand = require('./acp-terminal-command');
const { acpNotInstalled, acpModelsUnavailable } = require('./acp-login-table');

const INSTALL_URL = 'https://antigravity.google/docs/getting-started';
const MODELS_ARGS = ['models'];

function modelsFromList(text) {
  const models = [];
  for (const rawLine of String(text).split(/\r?\n/)) {
    const line = rawLine.replace(/\r$/, '');
    if (line.trim() === '') continue;
    const tab = line.indexOf('\t');
    if (tab === -1) throw new Error('model line has no tab');
    const id = line.slice(0, tab);
    if (!id.trim()) throw new Error('model line has an empty id');
    const display = line.slice(tab + 1);
    models.push({ id, name: display.trim() ? display : id, thinkingLevels: [], contextWindow: null });
  }
  if (models.length === 0) throw new Error('model list is empty');
  return models;
}

class AntigravityLogin {
  constructor({
    locator,
    runCommand: run = runCommand,
    statusTimeoutMs = 10_000,
    modelsTimeoutMs = 20_000,
    description = {},
  } = {}) {
    if (!description || typeof description.command !== 'string' || !description.command.trim()) {
      throw new TypeError('Antigravity command is required');
    }
    this.description = description;
    this.providerId = description.id;
    this.providerName = description.name;
    this.commandName = description.command;
    this.env = description.env || {};
    this.run = run;
    this.statusTimeoutMs = statusTimeoutMs;
    this.modelsTimeoutMs = modelsTimeoutMs;
    this.lifetime = new AbortController();
    this.closed = false;
    this.command = null;
    this.locator = locator || new ExecutableLocator(this.commandName, {
      fallbacks: description.installPaths[process.platform === 'win32' ? 'win32' : 'posix'],
    });
    if (!this.locator || typeof this.locator.locate !== 'function') {
      throw new TypeError('Antigravity locator is required');
    }
    this.locating = this._locate(this.lifetime.signal);
    this.locating.catch(() => {});
  }

  _cancelled() {
    return Object.assign(new Error('Login cancelled.'), { code: 'login_cancelled' });
  }

  _throwIfStopped(signal) {
    if (this.closed || signal?.aborted) throw this._cancelled();
  }

  async _run(command, args, timeoutMs) {
    const signal = this.lifetime.signal;
    this._throwIfStopped(signal);
    try {
      const result = await this.run(command, args, {
        timeout: timeoutMs, signal, env: { ...process.env, ...this.env },
      });
      return result.stdout;
    } catch (error) {
      if (this.closed || signal.aborted || error?.code === 'ABORT_ERR' || error?.name === 'AbortError') {
        throw this._cancelled();
      }
      throw error;
    }
  }

  async _locate(signal) {
    this.command = null;
    const command = await this.locator.locate(signal);
    this._throwIfStopped(signal);
    this.command = command && path.isAbsolute(command) ? command : null;
    return this.command;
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
        await this._run(command, MODELS_ARGS, this.statusTimeoutMs);
        loggedIn = true;
      } catch (error) {
        if (error?.code === 'login_cancelled') throw error;
        loggedIn = false;
      }
    }
    this._throwIfStopped(signal);
    return {
      id: this.providerId,
      name: this.providerName,
      authTypes: ['oauth'],
      installed: Boolean(command),
      loggedIn,
      credential: this.providerId,
      ...(command ? { command, terminalLoginCommand: acpTerminalCommand(command, this.description) } : { installUrl: INSTALL_URL }),
    };
  }

  async listModels() {
    const signal = this.lifetime.signal;
    const command = await this._locate(signal);
    this._throwIfStopped(signal);
    if (!command) throw this._notInstalled();
    let stdout;
    try {
      stdout = await this._run(command, MODELS_ARGS, this.modelsTimeoutMs);
    } catch (error) {
      if (error?.code === 'login_cancelled') throw error;
      throw this._modelsUnavailable(error);
    }
    try {
      return modelsFromList(stdout);
    } catch (error) {
      throw this._modelsUnavailable(error);
    }
  }

  destroy() {
    if (this.closed) return;
    this.closed = true;
    this.lifetime.abort();
    this.locator.destroy?.();
  }
}

module.exports = AntigravityLogin;
