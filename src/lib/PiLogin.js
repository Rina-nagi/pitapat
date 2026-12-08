const { launchOptions } = require('../../kit/launch-options.mjs');
const PiModelCatalog = require('./PiModelCatalog');
const literalPiSecret = require('./login-key');
const LocalMagpie = require('./LocalMagpie');
const ProviderModelProbe = require('./ProviderModelProbe');
const { piWindowStartup } = require('./PiPackage');
const { createSay } = require('./logbook');

const DEFAULT_MODELS = Object.freeze({ openai: 'gpt-6-astra', 'openai-codex': 'gpt-6-astra',
  'kimi-coding': 'kimi-for-coding', deepseek: 'deepseek-v4-pro' });

// One smallest real request to find out whether a key works, capped at 20 seconds.
const KEY_CHECK_TIMEOUT_MS = 20_000;

function cancelledLogin() {
  return Object.assign(new Error('Login cancelled.'), { code: 'login_cancelled' });
}

// What went wrong with the check, told by kind and HTTP status only — never by the
// provider's error text, which may quote a piece of the key back at us.
const TIMEOUT_FAILURE = Object.freeze({ auth: false, label: '20 秒没回应' });

function checkFailure(status) {
  if (status === 401 || status === 403) return { auth: true, label: `服务商不收这把钥匙（HTTP ${status}）` };
  if (status === 429) return { auth: false, label: '被限流了（HTTP 429）' };
  if (status === 402) return { auth: false, label: '余额不够（HTTP 402）' };
  if (status === 400) return { auth: false, label: '服务商不收这个请求（HTTP 400）' };
  if (typeof status === 'number') return { auth: false, label: `服务商那边出错了（HTTP ${status}）` };
  return { auth: false, label: '连不上这台服务商' };
}

function nonEmpty(value, name) {
  if (typeof value !== 'string' || !value.trim()) throw new TypeError(`${name} must be a non-empty string`);
  return value;
}

function piUnavailable() {
  return Object.assign(new Error('Pi is not installed.'), { code: 'pi_not_found' });
}

class PiLogin {
  constructor({
    source, importModule = specifier => import(specifier), keyCheckTimeoutMs = KEY_CHECK_TIMEOUT_MS,
    fetchImpl = globalThis.fetch, providerIdFactory, catalogBaseUrl, catalogOptions,
    localMagpie = null, say = createSay({ kind: 'local-magpie' }),
  }) {
    if (!source || typeof source.locate !== 'function') throw new TypeError('Pi package source is required');
    this.source = source;
    this.keyCheckTimeoutMs = keyCheckTimeoutMs;
    this.modelProbe = new ProviderModelProbe({ fetchImpl });
    this.catalog = new PiModelCatalog({ source, importModule, providerIdFactory, catalogBaseUrl, ...catalogOptions });
    this.localMagpie = localMagpie
      ? new LocalMagpie({ fetch: fetchImpl, ...(localMagpie === true ? {} : localMagpie) }) : null;
    this.say = say;
    this.writeChain = Promise.resolve();
    void this.catalog.start();
  }

  _context() { return this.catalog.context(); }
  destroy() { this.catalog.destroy(); }

  // One smallest completion against the provider with the offered key. A wrapper fetch
  // captures the HTTP status because Pi turns provider errors into a result whose
  // errorMessage quotes the provider's raw text (and can contain part of the key) — we
  // classify by status alone and never read that text. Two result kinds are failures:
  // 'error' (provider said no) and 'aborted' (our own timeout cut the stream — real Pi
  // resolves normally with 'aborted' in that case, it does not throw).
  async _checkKey(runtime, providerId, modelId, key, signal) {
    const model = runtime.getModels(providerId).find(item => item.id === modelId);
    if (!model) return { ok: false, ...checkFailure(400) };
    let status = null;
    const spyFetch = async (url, init) => {
      const response = await fetch(url, init);
      if (status === null) status = response.status;
      return response;
    };
    const timeout = AbortSignal.timeout(this.keyCheckTimeoutMs);
    let result;
    try {
      result = await runtime.completeSimple(model, {
        messages: [{ role: 'user', content: [{ type: 'text', text: 'ping' }] }],
      }, {
        apiKey: key,
        maxTokens: 1,
        fetch: spyFetch,
        signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
      });
    } catch (error) {
      if (signal?.aborted) throw error;
      result = { stopReason: 'error' };
    }
    if (result?.stopReason === 'aborted') return { ok: false, ...TIMEOUT_FAILURE };
    if (result?.stopReason !== 'error') return { ok: true };
    // A refusal the provider already sent back stands even when the timer ran out while
    // Pi was still wrapping it up; only a failure that carries none is the timer's to explain.
    const refused = typeof status === 'number' && (status < 200 || status >= 300);
    if (!refused && timeout.aborted) return { ok: false, ...TIMEOUT_FAILURE };
    return { ok: false, ...checkFailure(status) };
  }

  // Ask for a key and check it before anything is stored. Wrong key (401/403): ask again
  // with the reason in the question. Anything else: offer retry / store anyway / cancel.
  // Returns the key only once it passed or she chose to store it unchecked.
  async _askUsableKey(runtime, provider, modelId, interaction) {
    let reason = null;
    for (;;) {
      interaction.signal?.throwIfAborted?.();
      const answer = await interaction.prompt({
        type: 'secret',
        message: reason
          ? `这把钥匙不通：${reason}。再填一次。`
          : `Enter ${provider.auth?.apiKey?.name || 'API key'}`,
      });
      interaction.notify?.({ type: 'progress', message: '正在测这把钥匙…' });
      // check the key exactly as she typed it — that is the form requests will carry
      const verdict = await this._checkKey(runtime, provider.id, modelId, answer, interaction.signal);
      if (verdict.ok) return answer;
      if (verdict.auth) { reason = verdict.label; continue; }
      const choice = await interaction.prompt({
        type: 'select',
        message: `这把钥匙没测通：${verdict.label}。`,
        options: [
          { id: 'retry', label: '再填一次' },
          { id: 'store', label: '先存着（没测通）' },
          { id: 'cancel', label: '不登了' },
        ],
      });
      if (choice === 'retry') { reason = null; continue; }
      if (choice === 'store') return answer;
      throw cancelledLogin();
    }
  }

  _authTypes(provider) {
    return ['api_key', 'oauth'].filter(type => (
      type === 'api_key'
        ? provider.auth?.apiKey
        : provider.id !== 'anthropic' && provider.auth?.oauth
    ));
  }

  _providerView(runtime, customIds, credentials, provider, magpieId) {
    const status = runtime.getProviderAuthStatus(provider.id);
    const authSource = status.configured && ['stored', 'environment'].includes(status.source)
      ? status.source : null;
    const models = runtime.getModels(provider.id);
    const baseUrls = new Set(models.map(model => model.baseUrl).filter(Boolean));
    const apis = new Set(models.map(model => model.api).filter(Boolean));
    const magpie = provider.id === magpieId;
    return {
      id: provider.id,
      name: magpie ? LocalMagpie.PROVIDER_NAME : provider.name,
      authTypes: this._authTypes(provider),
      loggedIn: Boolean(status.configured),
      authSource,
      credential: authSource === 'environment' ? 'environment' : authSource === 'stored'
        ? (credentials.get(provider.id) || null) : null,
      ...(authSource === 'environment' && typeof status.label === 'string'
        ? { authLabel: status.label } : {}),
      custom: customIds.has(provider.id),
      ...(magpie ? { magpie: true } : {}),
      baseUrl: provider.baseUrl || (baseUrls.size === 1 ? [...baseUrls][0] : null),
      api: apis.size === 1 ? [...apis][0] : null,
    };
  }

  async _providerViews(context) {
    await this._readConfig(context);
    const { runtime, customProviders } = context;
    const credentials = new Map((await runtime.listCredentials()).map(({ providerId, type }) =>
      [providerId, type === 'api_key' ? 'key' : type === 'oauth' ? 'oauth' : null]));
    const customIds = customProviders ? customProviders.managedIds() : new Set();
    const magpieId = customProviders?.magpieTarget()?.id ?? null;
    const entries = this.catalog.entries(context);
    return runtime.getProviders().map(provider => ({
      ...this._providerView(runtime, customIds, credentials, provider, magpieId),
      catalogCheckedAt: entries?.[provider.id]?.checkedAt ?? null,
    }));
  }

  windowStartup() { return piWindowStartup(this.source.locate()); }

  async listProviders() {
    const context = await this._context();
    if (!context) return { pi: { available: false }, providers: [] };
    await this._ensureMagpie(context);
    const { located } = context;
    const providers = await this._providerViews(context);
    return { pi: { available: true, version: located.version }, providers };
  }

  async _ensureMagpie(context) {
    if (!this.localMagpie || !context.customProviders || context.customProviders.magpieTarget()) return;
    try {
      await this._syncMagpie(context);
    } catch (error) {
      if (error.step !== 'identify') this.say('warn', LocalMagpie.failureLine(error));
    }
  }

  async _syncMagpie(context) {
    const pulled = await this.localMagpie.pull();
    return this._runWrite(async () => {
      const managed = context.customProviders.magpieManaged();
      const snapshot = context.customProviders.syncMagpie(pulled, {
        placeholderKey: managed && context.runtime.getProviderAuthStatus(managed.id).configured
          ? null : LocalMagpie.PLACEHOLDER_KEY,
      });
      if (snapshot.changed) await this._refreshCustom(context, snapshot);
      return { ...pulled, id: snapshot.id };
    });
  }

  async _magpieSuppliers(context, providerId) {
    if (!this.localMagpie || context.customProviders?.magpieTarget()?.id !== providerId) return null;
    try {
      return { suppliers: (await this._syncMagpie(context)).suppliers };
    } catch (error) {
      this.say('warn', LocalMagpie.failureLine(error));
      return { suppliers: null };
    }
  }

  async listModels(providerId) {
    nonEmpty(providerId, 'provider');
    const context = await this._context();
    if (!context) throw piUnavailable();
    await this._readConfig(context);
    if (!context.runtime.getProvider(providerId)) {
      throw new TypeError('unknown provider');
    }
    const magpie = await this._magpieSuppliers(context, providerId);
    const { getSupportedThinkingLevels } = await this.catalog.tools(context);
    return context.runtime.getModels(providerId).map(model => ({
      id: model.id,
      name: model.name,
      provider: model.provider,
      reasoning: Boolean(model.reasoning),
      input: Array.isArray(model.input) && model.input.includes('image') ? ['text', 'image'] : ['text'],
      thinkingLevels: getSupportedThinkingLevels(model),
      contextWindow: model.contextWindow,
      ...(magpie ? LocalMagpie.supplierFields(model.id, magpie.suppliers) : {}),
    }));
  }

  async modelContextWindow(providerId, modelId) {
    try {
      const context = await this._context();
      if (!context) return null;
      const model = context.runtime.getModels(providerId).find(item => item.id === modelId);
      return Number.isFinite(model?.contextWindow) && model.contextWindow > 0 ? model.contextWindow : null;
    } catch {
      return null;
    }
  }

  async login(providerId, authType, interaction, modelId, options = {}) {
    return this._withWrite(async () => {
      nonEmpty(providerId, 'provider');
      if (!['api_key', 'oauth'].includes(authType)) throw new TypeError('authType must be api_key or oauth');
      const context = await this._context();
      if (!context) throw piUnavailable();
      await this._refreshConfig(context);
      const { runtime, located } = context;
      const provider = runtime.getProvider(providerId);
      const authTypes = provider && this._authTypes(provider);
      if (!provider || !authTypes.includes(authType)) {
        throw new TypeError('provider does not support that login type');
      }
      const requested = launchOptions({ model: modelId === undefined ? '' : modelId }).model;
      const models = runtime.getModels(providerId);
      if (requested && !models.some(item => item.id === requested)) throw Object.assign(new TypeError(`型号目录里没有「${requested}」，请从列表里选一个；刚出的型号要等目录更新以后才选得到。`), { code: 'pi_model_unknown' });
      const selected = requested || models.find(item => item.id === DEFAULT_MODELS[providerId])?.id || models[0]?.id;
      if (!selected) throw new TypeError('No default model is available for this provider');
      const status = runtime.getProviderAuthStatus(providerId);
      const credentials = status.configured && status.source === 'stored' && typeof runtime.listCredentials === 'function' ? await runtime.listCredentials().catch(() => []) : [];
      const currentAuthType = status.source === 'environment' ? 'api_key' : credentials.find(item => item.providerId === providerId)?.type || null;
      let shouldLogin = !status.configured || options.replace === true;
      if (status.configured && options.replace !== true && currentAuthType && currentAuthType !== authType) {
        const choice = await interaction.prompt({ type: 'select', message: `现在用的是 ${currentAuthType === 'oauth' ? '订阅登录' : 'API key'}，要换成 ${authType === 'oauth' ? '订阅登录' : 'API key'} 吗？`, options: [{ id: 'replace', label: '换登录方式' }, { id: 'cancel', label: '不换' }] });
        if (choice !== 'replace') throw cancelledLogin();
        shouldLogin = true;
      }
      if (authType === 'api_key') {
        if (shouldLogin) {
          // fill a new one or replace the current one: ask → check → only then store.
          // Storing goes through pi's own login (its prompt is answered with the key that
          // just passed), so the old credential stays untouched until the new one lands.
          const answer = await this._askUsableKey(runtime, provider, selected, interaction);
          await runtime.login(providerId, 'api_key', {
            ...interaction,
            prompt: async (prompt) => (prompt?.type === 'secret' ? literalPiSecret(answer) : interaction.prompt(prompt)),
          });
          if (status.configured && status.source === 'environment') {
            interaction.notify?.({ type: 'info', message: '以后用填的这把，不用环境里那把了。' });
          }
        }
      } else if (shouldLogin) {
        // oauth: re-run the flow when asked to replace; no probe (it would spend her quota)
        const settings = providerId === 'openai' ? (context.settingsManager ||= context.module.SettingsManager.create(process.cwd(), located.authDir)) : null;
        await runtime.login(providerId, authType, {
          ...interaction,
          prompt: async (prompt) => {
            const answer = await interaction.prompt(prompt);
            return prompt?.type === 'secret' ? literalPiSecret(answer) : answer;
          },
        }, settings ? { getDeviceId: () => settings.getOrCreateDeviceId(), agentName: 'mousecrew' } : undefined);
      }
      return {
        runner: 'pi',
        pi: {
          provider: providerId,
          model: selected,
          ...piWindowStartup(located),
        },
      };
    });
  }

  async _withWrite(action) {
    this.catalog.writes += 1;
    try { return await action(); }
    finally { this.catalog.writes -= 1; }
  }

  _runWrite(action) {
    const run = this.writeChain.then(() => this._withWrite(action));
    this.writeChain = run.then(() => undefined, () => undefined);
    return run;
  }

  async _refreshCustom(context, snapshot) {
    try {
      await this.catalog.settledRefresh(context);
      if (context.runtime.config?.getError?.()) throw new Error('models.json refresh failed');
    } catch (error) {
      context.customProviders.restore(snapshot);
      await this.catalog.settledRefresh(context).catch(() => {});
      throw error;
    }
  }

  async _readConfig(context) {
    this.catalog.refresh(context);
    if (!this.catalog.refreshing) await this._refreshConfig(context);
  }

  async _refreshConfig(context) {
    this.catalog.interrupt();
    await this.catalog.readConfig(context);
    if (context.runtime.config?.getError?.()) {
      throw Object.assign(new Error('models.json is invalid'), { code: 'invalid_models_file' });
    }
  }

  async addProvider(input) {
    return this._runWrite(async () => {
      const context = await this._context();
      if (!context?.customProviders) throw piUnavailable();
      await this._refreshConfig(context);
      const snapshot = context.customProviders.add(
        input, context.runtime.getProviders().map(provider => provider.id),
      );
      await this._refreshCustom(context, snapshot);
      return (await this._providerViews(context)).find(provider => provider.id === snapshot.id);
    });
  }

  async updateProvider(providerId, input) {
    return this._runWrite(async () => {
      nonEmpty(providerId, 'provider');
      const context = await this._context();
      if (!context?.customProviders) throw piUnavailable();
      await this._refreshConfig(context);
      const snapshot = context.customProviders.update(providerId, input);
      await this._refreshCustom(context, snapshot);
      return (await this._providerViews(context)).find(provider => provider.id === providerId);
    });
  }

  async deleteProvider(providerId, windows = []) {
    return this._runWrite(async () => {
      nonEmpty(providerId, 'provider');
      const context = await this._context();
      if (!context?.customProviders) throw piUnavailable();
      await this._refreshConfig(context);
      if (!context.runtime.getProvider(providerId)) throw Object.assign(new Error('provider not found'), { code: 'unknown_provider' });
      if (windows.length) throw Object.assign(new Error('provider is in use'), { code: 'provider_in_use', windows });
      const credential = await context.runtime.credentials.read(providerId);
      const snapshot = context.customProviders.remove(providerId);
      try {
        await context.runtime.logout(providerId);
        if (snapshot) {
          await this.catalog.settledRefresh(context);
          if (context.runtime.config?.getError?.()) throw new Error('models.json refresh failed');
        }
      }
      catch (error) {
        if (snapshot) {
          context.customProviders.restore(snapshot);
          await this.catalog.settledRefresh(context).catch(() => {});
          if (credential?.type === 'api_key' && typeof credential.key === 'string') {
            const listed = await context.runtime.listCredentials().catch(() => []);
            if (!listed.some(item => item.providerId === providerId)) {
              await context.runtime.login(providerId, 'api_key', {
                prompt: async () => literalPiSecret(credential.key),
              }).catch(() => {});
            }
          }
        }
        throw error;
      }
      return { id: providerId, custom: Boolean(snapshot) };
    });
  }

  async probeModels(input) {
    if (!input || typeof input !== 'object' || Array.isArray(input)) throw new TypeError('probe settings are required');
    if (Object.hasOwn(input, 'providerId')) {
      if (Object.keys(input).length !== 1) throw new TypeError('providerId cannot be combined with endpoint settings');
      const context = await this._context();
      if (!context) throw piUnavailable();
      const providerId = nonEmpty(input.providerId, 'providerId');
      const provider = (await this._providerViews(context)).find(item => item.id === providerId);
      if (!provider || !provider.baseUrl || !provider.api) throw new TypeError('provider has no single model endpoint');
      const listed = await context.runtime.listCredentials();
      if (!listed.some(item => item.providerId === providerId && item.type === 'api_key')) {
        throw new TypeError('provider has no stored API key');
      }
      const credential = await context.runtime.credentials.read(providerId);
      if (credential?.type !== 'api_key' || typeof credential.key !== 'string') {
        throw new TypeError('provider has no stored API key');
      }
      return this.modelProbe.probe({ baseUrl: provider.baseUrl, api: provider.api, key: credential.key });
    }
    if (Object.keys(input).some(key => !['baseUrl', 'api', 'key'].includes(key))) {
      throw new TypeError('probe settings are invalid');
    }
    return this.modelProbe.probe(input);
  }
}

module.exports = PiLogin;
