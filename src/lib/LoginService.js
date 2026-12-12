const crypto = require('node:crypto');
const { launchOptions, providerRunner } = require('../../kit/launch-options.mjs');
const { validateAcpOwners, acpProviderFallback, acpProviderName } = require('./acp-login-table');
const authorizeLoginWindow = require('./login-authorization');
const { validateWakeItems } = require('../config');
const providerWindows = require('./ProviderUsage');
const ClaudeAccountStore = require('./claude-account-store');
const { createLoginWindowSetup, isWindowFailure } = require('./login-window');
const { isHandoffMode, modeDescription } = require('./window-validation');

function nonEmpty(value, name) {
  if (typeof value !== 'string' || !value.trim()) throw new TypeError(`${name} must be a non-empty string`);
  return value;
}

function cancelledError(message = 'Login cancelled.') {
  return Object.assign(new Error(message), { code: 'login_cancelled' });
}

function clone(value) {
  return JSON.parse(JSON.stringify(value));
}

class LoginService {
  constructor({
    pi, claude, acp, connection, fetchImpl = globalThis.fetch, idFactory = crypto.randomUUID,
    claudeAccountsDir = null, accountIdFactory = crypto.randomUUID,
    completed = () => {}, windowConfig = () => null, configDirForWindow = () => null,
  }) {
    validateAcpOwners(pi, claude, acp);
    if (typeof connection !== 'function') throw new TypeError('login connection is required');
    if (typeof fetchImpl !== 'function') throw new TypeError('fetch is required');
    if (typeof completed !== 'function') throw new TypeError('login completion listener is required');
    if (typeof windowConfig !== 'function') throw new TypeError('window config reader is required');
    if (typeof configDirForWindow !== 'function') throw new TypeError('Claude config directory reader is required');
    this.pi = pi;
    this.claude = claude;
    this.acp = acp;
    this.idFactory = idFactory;
    this.claudeAccounts = new ClaudeAccountStore({ claudeAccountsDir, accountIdFactory, claude });
    this.completed = completed;
    this.windows = createLoginWindowSetup({ connection, fetchImpl });
    this.windowConfig = windowConfig;
    this.configDirForWindow = configDirForWindow;
    this.active = null;
    this.last = null;
    this.links = new Set();
    this.prompts = new Map();
    this.listeners = new Set();
    this.nextPromptId = 0;
    this.destroyed = false;
  }

  async listProviders() {
    const [piListed, claude, accounts, ...acp] = await Promise.all([
      this.pi.listProviders(), this.claude.provider(), this.claudeAccounts.list(),
      ...Object.entries(this.acp).map(([provider, owner]) => owner.provider().catch(() => acpProviderFallback(provider))),
    ]);
    return { pi: piListed.pi, providers: [...piListed.providers, { ...claude, credential: 'claude', accounts }, ...acp] };
  }

  async listModels(provider) {
    nonEmpty(provider, 'provider');
    if (provider === 'claude') return [];
    if (Object.hasOwn(this.acp, provider)) return this.acp[provider].listModels();
    return this.pi.listModels(provider);
  }

  piWindowStartup() { return this.pi.windowStartup(); }
  acpWindowStartup(provider) { return this.acp[provider].windowStartup(); }
  addProvider(input) { return this.pi.addProvider(input); }
  updateProvider(provider, input) { return this.pi.updateProvider(provider, input); }
  probeModels(input) { return this.pi.probeModels(input); }
  async deleteProvider(provider) {
    return this.pi.deleteProvider(provider, await providerWindows(this.windows.request.bind(null, null), provider));
  }

  onEvent(listener) {
    if (typeof listener !== 'function') throw new TypeError('login event listener must be a function');
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  _broadcast(event) {
    const safe = clone(event);
    for (const listener of this.listeners) {
      try { listener(safe); } catch { /* one disconnected client cannot stop login */ }
    }
  }

  state() {
    const active = this.active ? {
      loginId: this.active.loginId,
      ...(this.active.keyOnly
        ? { keyOnly: true }
        : this.active.relogin
          ? { relogin: true }
          : { workspaceId: this.active.workspaceId }),
      ...(this.active.windowId ? { windowId: this.active.windowId } : {}),
      ...(this.active.provider ? { provider: this.active.provider } : {}),
      startedAt: this.active.startedAt,
      ...(this.active.phase ? { phase: this.active.phase } : {}),
      notifications: clone(this.active.notifications),
      prompts: [...this.prompts.entries()]
        .filter(([, prompt]) => prompt.loginId === this.active.loginId)
        .map(([promptId, prompt]) => ({ promptId, prompt: clone(prompt.prompt) })),
    } : null;
    return {
      active,
      last: this.last ? clone(this.last) : null,
      links: [...this.links],
    };
  }

  _safeNotification(event) {
    if (event?.type === 'info') {
      const safe = { type: 'info', message: String(event.message || '') };
      if (Array.isArray(event.links)) {
        safe.links = event.links.map(({ url, label }) => ({
          url: String(url), label: String(label || ''),
        }));
      }
      return safe;
    }
    if (event?.type === 'auth_url') {
      return {
        type: 'auth_url', url: String(event.url || ''),
        ...(event.instructions === undefined ? {} : { instructions: String(event.instructions) }),
      };
    }
    if (event?.type === 'device_code') {
      const safe = {
        type: 'device_code',
        userCode: String(event.userCode || ''),
        verificationUri: String(event.verificationUri || ''),
      };
      for (const key of ['intervalSeconds', 'expiresInSeconds']) {
        if (Number.isFinite(event[key])) safe[key] = event[key];
      }
      return safe;
    }
    if (event?.type === 'progress') {
      return { type: 'progress', message: String(event.message || '') };
    }
    throw new TypeError('unknown login notification');
  }

  _notify(loginId, event) {
    if (this.active?.loginId !== loginId) return;
    const notification = this._safeNotification(event);
    this.active.notifications.push(notification);
    if (notification.type === 'auth_url') this.links.add(notification.url);
    if (notification.type === 'device_code') this.links.add(notification.verificationUri);
    this._broadcast({ type: 'login_notification', loginId, notification });
  }

  _safePrompt(prompt) {
    const safe = { type: prompt?.type, message: String(prompt?.message || '') };
    if (prompt?.placeholder !== undefined) safe.placeholder = String(prompt.placeholder);
    if (prompt?.type === 'select') {
      if (!Array.isArray(prompt.options)) throw new TypeError('select login prompt needs options');
      safe.options = prompt.options.map(({ id, label, description }) => ({
        id: String(id), label: String(label),
        ...(description === undefined ? {} : { description: String(description) }),
      }));
    }
    return safe;
  }

  _prompt(loginId, prompt) {
    if (this.active?.loginId !== loginId) return Promise.reject(cancelledError());
    const promptId = `login-prompt-${++this.nextPromptId}`;
    const safe = this._safePrompt(prompt);
    return new Promise((resolve, reject) => {
      const close = (error, value) => {
        if (!this.prompts.delete(promptId)) return;
        prompt.signal?.removeEventListener('abort', abort);
        this._broadcast({ type: 'login_prompt_closed', loginId, promptId });
        if (error) reject(error);
        else resolve(value);
      };
      const abort = () => close(cancelledError('Login prompt closed.'));
      this.prompts.set(promptId, { loginId, prompt: safe, close });
      this._broadcast({ type: 'login_prompt', loginId, promptId, prompt: safe });
      if (prompt.signal?.aborted) abort();
      else prompt.signal?.addEventListener('abort', abort, { once: true });
    });
  }

  respondPrompt(promptId, value) {
    nonEmpty(promptId, 'promptId');
    if (typeof value !== 'string') throw new TypeError('prompt value must be a string');
    const pending = this.prompts.get(promptId);
    if (!pending) return false;
    pending.close(null, value);
    return true;
  }

  cancelPrompt(promptId) {
    nonEmpty(promptId, 'promptId');
    const pending = this.prompts.get(promptId);
    if (!pending) return false;
    pending.close(Object.assign(new Error('Login prompt cancelled.'), { code: 'prompt_cancelled' }));
    return true;
  }

  cancelLogin(loginId) {
    nonEmpty(loginId, 'loginId');
    if (!this.active || this.active.loginId !== loginId) return false;
    this.active.controller.abort();
    for (const pending of [...this.prompts.values()]) {
      if (pending.loginId === loginId) pending.close(cancelledError());
    }
    this.active.inheriting || this._finish(loginId, { type: 'login_cancelled' });
    return true;
  }

  _validate(args) {
    if (!args || typeof args !== 'object' || Array.isArray(args)) {
      throw new TypeError('login arguments must be an object');
    }
    const { workspaceId, windowId, displayName, provider, authType, claudeAccountId } = args;
    if (Object.hasOwn(args, 'wakeItems')) {
      if (windowId !== undefined || args.keyOnly === true || Object.keys(args).every(key => ['workspaceId', 'wakeItems'].includes(key))) throw new TypeError('wakeItems require a new unlocked window');
      const errors = validateWakeItems(args.wakeItems);
      if (errors.length) throw Object.assign(new TypeError(errors[0]), { code: 'invalid_wake_items', errors });
    }
    if (Object.hasOwn(args, 'compactKind')) {
      if (!isHandoffMode(args.compactKind)) {
        throw Object.assign(new TypeError(`compactKind must be ${modeDescription}`), { code: 'invalid_compact_kind' });
      }
      if (windowId !== undefined || args.keyOnly === true || args.topic !== undefined
          || Object.keys(args).every(key => ['workspaceId', 'compactKind'].includes(key))) {
        throw new TypeError('compactKind requires a new unlocked main window');
      }
    }
    const accountSpecified = Object.hasOwn(args, 'claudeAccountId');
    if (accountSpecified && claudeAccountId !== null
        && (typeof claudeAccountId !== 'string' || !claudeAccountId.trim())) {
      throw new TypeError('claudeAccountId must be a non-empty string or null');
    }
    if (args.keyOnly !== undefined && typeof args.keyOnly !== 'boolean') throw new TypeError('keyOnly must be a boolean');
    if (args.keyOnly === true) {
      nonEmpty(provider, 'provider');
      if (provider === 'claude' || authType !== 'api_key'
          || Object.keys(args).some(key => !['provider', 'authType', 'keyOnly'].includes(key))) {
        throw new TypeError('keyOnly requires an API-key provider without window options');
      }
      return { keyOnly: true };
    }
    nonEmpty(workspaceId, 'workspaceId');
    const lockedCreate = Object.keys(args).length === 1;
    if (lockedCreate && accountSpecified) throw new TypeError('Claude account needs a provider');
    if (!lockedCreate) {
      if (windowId !== undefined) nonEmpty(windowId, 'windowId');
      if (displayName !== undefined) nonEmpty(displayName, 'displayName');
      nonEmpty(provider, 'provider');
      nonEmpty(authType, 'authType');
      if (provider === 'claude' && authType !== 'oauth') throw new TypeError('Claude login requires oauth');
      if (providerRunner(provider) === 'acp' && authType !== 'oauth') throw new TypeError(`${acpProviderName(provider)} login requires oauth`);
      if (provider === 'anthropic' && authType !== 'api_key') throw new TypeError('Anthropic login requires an API key');
      if (provider !== 'claude' && accountSpecified) throw new TypeError('Claude account requires Claude');
      if (args.replace !== undefined && typeof args.replace !== 'boolean') throw new TypeError('replace must be a boolean');
      if (args.topic !== undefined) nonEmpty(args.topic, 'topic');
      if (args.project !== undefined) nonEmpty(args.project, 'project');
      if (args.project !== undefined && args.topic === undefined) {
        throw new TypeError('project requires a topic');
      }
      if (args.topic !== undefined && args.windowId !== undefined) {
        throw new TypeError('a topic opens a side window; windowId replaces a window');
      }
    }
    return {
      lockedCreate,
      claudeAccountId: accountSpecified ? claudeAccountId : undefined,
      options: lockedCreate ? {} : launchOptions(args),
      ...require('./claude-account-inherit').inheritOption(args),
    };
  }

  _assertIdle() {
    if (this.destroyed) throw new Error('login service is closed');
    if (this.active) {
      const error = new Error('Login is already in progress.');
      error.code = 'login_in_progress';
      error.loginId = this.active.loginId;
      throw error;
    }
  }

  async startLogin(args) {
    const validated = this._validate(args);
    this._assertIdle();
    if (Object.hasOwn(args, 'wakeItems') || Object.hasOwn(args, 'compactKind')) {
      const { workspaces } = await this.windows.request(undefined, '/api/workspaces');
      const workspace = workspaces.find(item => item.id === args.workspaceId);
      if (!workspace || workspace.lockedMouse) {
        if (Object.hasOwn(args, 'compactKind')) throw new TypeError('compactKind requires a new unlocked main window');
        throw new TypeError('wakeItems require a new unlocked window');
      }
      this._assertIdle();
    }
    if (validated.keyOnly) {
      const { providers } = await this.pi.listProviders();
      if (!providers.some(provider => provider.id === args.provider && provider.authTypes.includes('api_key'))) {
        throw new TypeError('provider does not support API keys');
      }
      this._assertIdle();
    }
    return this._startLogin(args, validated);
  }

  startRelogin(args) {
    if (!args || typeof args !== 'object' || Array.isArray(args)
        || Object.keys(args).some(key => key !== 'windowId')) {
      throw new TypeError('relogin arguments require only windowId');
    }
    const windowId = nonEmpty(args.windowId, 'windowId');
    const config = this.windowConfig(windowId);
    if (!config || config.transport !== 'local' || config.runner !== 'claude') {
      throw new TypeError('relogin requires a local Claude window');
    }
    this._assertIdle();
    return this._startLogin(
      { windowId, provider: 'claude', relogin: true },
      { relogin: true, configDir: this.configDirForWindow(config) },
    );
  }

  _startLogin(args, validated) {
    const loginId = this.idFactory();
    const controller = new AbortController();
    this.links.clear();
    this.active = {
      loginId,
      ...(validated.keyOnly
        ? { keyOnly: true }
        : validated.relogin
          ? { relogin: true }
          : { workspaceId: args.workspaceId }),
      ...(args.windowId ? { windowId: args.windowId } : {}),
      ...(validated.lockedCreate ? {} : { provider: args.provider }),
      startedAt: new Date().toISOString(),
      notifications: [],
      controller,
    };
    this._broadcast({
      type: 'login_started', loginId,
      ...(validated.keyOnly
        ? { keyOnly: true }
        : validated.relogin
          ? { relogin: true }
          : { workspaceId: args.workspaceId }),
      ...(args.windowId ? { windowId: args.windowId } : {}),
      ...(validated.lockedCreate ? {} : { provider: args.provider }),
    });
    Promise.resolve().then(() => this._run(loginId, args, validated, controller)).catch(() => {});
    return loginId;
  }

  _signal(loginId) {
    return this.active?.loginId === loginId ? this.active.controller.signal : undefined;
  }

  _finish(loginId, event) {
    if (this.active?.loginId !== loginId) return;
    const final = { ...event, loginId };
    if (final.type === 'login_error' && final.installUrl) this.links.add(final.installUrl);
    this.last = clone(final);
    this.active = null;
    this._broadcast(final);
  }

  async _run(loginId, args, {
    lockedCreate, keyOnly, claudeAccountId, options, relogin, configDir, inheritClaudeSettings,
  }, controller) {
    const interaction = {
      signal: controller.signal,
      notify: event => this._notify(loginId, event),
      prompt: prompt => this._prompt(loginId, prompt),
    };
    try {
      if (controller.signal.aborted) throw cancelledError();
      let provider = args.provider;
      if (keyOnly) {
        await this.pi.login(provider, 'api_key', interaction, undefined, { replace: true });
        if (controller.signal.aborted) throw cancelledError();
        this._finish(loginId, { type: 'login_completed', ok: true, keyOnly: true, provider });
        return;
      }
      if (relogin) {
        await this.claude.login(interaction, configDir);
        this.completed({ provider: 'claude', configDir });
        this._finish(loginId, {
          type: 'login_completed', ok: true, windowId: args.windowId, relogin: true,
        });
        return;
      }
      let targetWindowId, claudeConfigDir = null;
      if (lockedCreate) {
        targetWindowId = (await this.windows.createWindow(this._signal(loginId), args.workspaceId, undefined, {})).windowId;
      } else {
        const account = provider === 'claude' ? this.claudeAccounts.resolve(claudeAccountId) : null;
        claudeConfigDir = account?.directory || null;
        const runner = providerRunner(provider);
        const body = await authorizeLoginWindow({
          pi: this.pi, claude: this.claude, acp: this.acp,
          windowStartup: provider => this.acp[provider].windowStartup(),
        }, args, { runner, interaction, claudeConfigDir, options });
        if (controller.signal.aborted) throw cancelledError();
        if (provider === 'claude') (this.active && (this.active.inheriting = true), args.inheritWarning = await require('./claude-account-inherit').inheritClaudeSettings({ inherit: inheritClaudeSettings, targetDirectory: claudeConfigDir, signal: controller.signal }), this.active && (this.active.inheriting = false), this.completed({ provider, configDir: claudeConfigDir }));
        if (controller.signal.aborted) throw Object.assign(cancelledError(), args.inheritWarning ? { inheritWarning: args.inheritWarning } : {});
        Object.assign(body, runner === 'acp' ? Object.fromEntries(Object.entries(options).filter(([key]) => ['workDir', 'permissions', 'effort'].includes(key))) : options);
        if (provider !== 'claude' && options.model && body.pi) body.pi.model = options.model;
        if (args.windowId) {
          this.active.phase = 'switching';
          this.active.notifications = [];
          this._broadcast({ type: 'login_state', ...this.state() });
          targetWindowId = await this.windows.replaceWindow(this._signal(loginId), args.windowId, body, args.carry);
        } else {
          for (const key of ['wakeItems', 'compactKind'].filter(name => Object.hasOwn(args, name))) body[key] = args[key];
          const created = await this.windows.createWindow(
            this._signal(loginId), args.workspaceId, args.displayName?.trim(), body,
            { topic: args.topic, project: args.project },
          );
          if (created.queued) {
            if (controller.signal.aborted) throw cancelledError();
            this._finish(loginId, {
              type: 'login_completed', ok: true, queued: true,
              workspaceId: args.workspaceId, thread: created.thread,
              ...(args.inheritWarning ? { inheritWarning: args.inheritWarning } : {}),
            });
            return;
          }
          targetWindowId = created.windowId;
        }
      }
      if (controller.signal.aborted) throw cancelledError();
      this._finish(loginId, {
        type: 'login_completed', ok: true, workspaceId: args.workspaceId,
        windowId: targetWindowId, ...(lockedCreate ? {} : { provider }),
        ...(args.inheritWarning ? { inheritWarning: args.inheritWarning } : {}),
      });
    } catch (error) {
      if (controller.signal.aborted || error?.code === 'login_cancelled' || error?.code === 'prompt_cancelled') {
        this._finish(loginId, { type: 'login_cancelled', ...(error?.inheritWarning ? { inheritWarning: error.inheritWarning } : {}) });
        return;
      }
      if (error?.code === 'claude_not_installed') {
        this._finish(loginId, {
          type: 'login_error', code: error.code,
          message: 'Claude Code is not installed.', installUrl: error.installUrl,
        });
        return;
      }
      if (['acp_not_installed', 'acp_not_logged_in', 'acp_models_unavailable', 'acp_model_unknown', 'pi_model_unknown'].includes(error?.code)) {
        this._finish(loginId, { type: 'login_error', code: error.code, message: error.message, ...(error.installUrl ? { installUrl: error.installUrl } : {}), ...(error.provider ? { provider: error.provider } : {}) });
        return;
      }
      if (error?.code === 'pi_not_found') {
        this._finish(loginId, {
          type: 'login_error', code: error.code, message: 'Pi is not installed.',
        });
        return;
      }
      if (isWindowFailure(error)) {
        this._finish(loginId, {
          type: 'login_error', code: error.code, message: error.message,
          window: error.windowError,
        });
        return;
      }
      const category = error instanceof TypeError ? 'TypeError' : 'Error';
      this._finish(loginId, {
        type: 'login_error', code: 'login_failed', message: `Login failed: ${category}`,
      });
    }
  }

  destroy() {
    if (this.destroyed) return;
    this.destroyed = true;
    if (this.active) {
      this.active.controller.abort();
      for (const pending of [...this.prompts.values()]) pending.close(cancelledError());
    }
    this.pi.destroy?.();
    this.claude.destroy?.();
    this.listeners.clear();
    return Promise.all(Object.values(this.acp).map(owner => owner.destroy?.()));
  }
}

module.exports = LoginService;
