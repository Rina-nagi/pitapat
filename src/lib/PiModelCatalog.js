const fs = require('node:fs');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const { createRequire } = require('node:module');
const CustomPiProviders = require('./CustomPiProviders');
const { createSay } = require('./logbook');

class PiModelCatalog {
  constructor({ source, importModule, providerIdFactory, catalogBaseUrl,
    intervalMs = 60_000, timeoutMs = 15_000, now = Date.now,
    say = createSay({ kind: 'model-catalog' }),
  }) {
    this.source = source;
    this.importModule = importModule;
    this.providerIdFactory = providerIdFactory;
    this.catalogBaseUrl = catalogBaseUrl;
    this.intervalMs = intervalMs;
    this.timeoutMs = timeoutMs;
    this.now = now;
    this.say = say;
    this.contextPromise = null;
    this.toolsPromise = null;
    this.active = null;
    this.finishedAt = null;
    this.destroyed = false;
    this.entriesFailed = false;
    this._writes = 0;
    this.writeSegment = null;
    this.configChain = Promise.resolve();
  }

  get writes() { return this._writes; }

  set writes(value) {
    if (this._writes === 0 && value > 0) this.writeSegment = { logged: false };
    this._writes = value;
  }

  async context() {
    if (!this.contextPromise) {
      this.contextPromise = Promise.resolve(this.source.locate()).then(async (located) => {
        if (!located) return null;
        const module = await this.importModule(pathToFileURL(located.entry).href);
        if (!module || !module.ModelRuntime || typeof module.ModelRuntime.create !== 'function') return null;
        let runtime;
        if (located.appContext) {
          fs.mkdirSync(located.authDir, { recursive: true });
          runtime = await module.ModelRuntime.create({
            authPath: path.join(located.authDir, 'auth.json'),
            modelsPath: path.join(located.authDir, 'models.json'),
            ...(this.catalogBaseUrl ? { catalogBaseUrl: this.catalogBaseUrl } : {}),
          });
        } else {
          runtime = await module.ModelRuntime.create();
        }
        const modelsPath = runtime.modelsPath
          || (located.authDir ? path.join(located.authDir, 'models.json') : null);
        return {
          located, runtime, module,
          customProviders: modelsPath ? new CustomPiProviders({
            modelsPath,
            ...(this.providerIdFactory ? { idFactory: this.providerIdFactory } : {}),
            say: this.say,
          }) : null,
        };
      }).catch(() => null);
    }
    return this.contextPromise;
  }

  async tools(context) {
    if (!this.toolsPromise) {
      this.toolsPromise = (async () => {
        const roots = createRequire(context.located.entry).resolve.paths('@earendil-works/pi-ai') || [];
        const directory = roots.map(root => path.join(root, '@earendil-works/pi-ai'))
          .find(root => fs.existsSync(path.join(root, 'package.json')));
        if (!directory) throw new Error('Pi model tools are not installed');
        const metadata = JSON.parse(fs.readFileSync(path.join(directory, 'package.json'), 'utf8'));
        const [ai, providers] = await Promise.all([
          import(pathToFileURL(path.resolve(directory, metadata.exports['.'].import)).href),
          import(pathToFileURL(path.resolve(directory, metadata.exports['./providers/*'].import.replace('*', 'all'))).href),
        ]);
        if (typeof ai.getSupportedThinkingLevels !== 'function') throw new Error('Pi thinking levels unavailable');
        return { getSupportedThinkingLevels: ai.getSupportedThinkingLevels,
          builtinIds: new Set(providers.getBuiltinProviders()) };
      })().catch(() => {
        this.say('warn', 'Pi 思考档位解析不到，列表档位为空，这次也没联网刷');
        return { getSupportedThinkingLevels: () => [], builtinIds: new Set() };
      });
    }
    return this.toolsPromise;
  }

  entries(context) {
    const modelsPath = context.customProviders?.modelsPath;
    if (!modelsPath) return {};
    try {
      const entries = JSON.parse(fs.readFileSync(path.join(path.dirname(modelsPath), 'models-store.json'), 'utf8').replace(/^\uFEFF/u, ''));
      this.entriesFailed = false;
      return entries;
    } catch (error) {
      if (error.code === 'ENOENT') return {};
      if (!this.entriesFailed) this.say('warn', 'Pi models-store 读不出来，这次目录时刻为空');
      this.entriesFailed = true;
      return null;
    }
  }

  async start() {
    try {
      if (!this.source.locate()?.appContext) return;
      const context = await this.context();
      if (context) this.refresh(context);
    } catch { this.say('warn', 'Pi 模型目录初始化失败'); }
  }

  get refreshing() { return Boolean(this.active); }

  refresh(context) {
    if (!context.located.appContext || this.destroyed || this.active
        || (this.finishedAt !== null && this.now() - this.finishedAt < this.intervalMs)) return;
    const run = { controller: new AbortController(), interrupted: false, timedOut: false,
      overlappedWrite: this.writes > 0, writeSegment: this.writeSegment };
    this.active = run;
    const timer = setTimeout(() => { run.timedOut = true; run.controller.abort(); }, this.timeoutMs);
    timer.unref?.();
    run.done = this._refresh(context, run).finally(() => {
      clearTimeout(timer);
      this.finishedAt = this.now();
      if (this.active === run) this.active = null;
    }).catch(() => {});
  }

  async settle() {
    this.interrupt();
    while (this.active) await this.active.done;
  }

  readConfig(context) {
    const run = this.configChain.then(() => context.runtime.refresh({ allowNetwork: false }));
    this.configChain = run.then(() => undefined, () => undefined);
    return run;
  }

  async settledRefresh(context) {
    await this.settle();
    return this.readConfig(context);
  }

  async _refresh(context, run) {
    const { runtime } = context;
    const signal = run.controller.signal;
    let before = {}, providers = [], result, failure;
    try {
      const { builtinIds } = await this.tools(context);
      signal.throwIfAborted();
      await runtime.refresh({ allowNetwork: false, signal });
      signal.throwIfAborted();
      providers = runtime.getProviders().filter(provider => builtinIds.has(provider.id)
        && runtime.getProviderAuthStatus(provider.id).configured).map(provider => provider.id);
      if (!providers.length) return;
      before = this.entries(context);
      result = await runtime.refresh({ allowNetwork: true, providers, signal });
    } catch (error) { failure = error; }
    finally {
      if (run.interrupted) {
        this.say('info', '模型目录：被登录 / 改服务商打断，这次没刷成');
      } else {
        const after = this.entries(context);
        let succeeded = 0;
        const details = [];
        const collisionLogged = run.writeSegment?.logged;
        if (run.timedOut) details.push('超时');
        for (const id of providers) {
          const changed = after?.[id]?.checkedAt !== undefined && after[id].checkedAt !== before?.[id]?.checkedAt;
          const error = failure || result?.errors?.get(id);
          const collided = before && after && run.overlappedWrite && !changed && !error;
          if (collided && collisionLogged) continue;
          if (before && after && !changed && !collided && (run.timedOut || this.destroyed || !error)) continue;
          let reason;
          if (error) {
            const status = /^Model catalog request failed for [^:]+: (\d{3})$/u.exec(error.message);
            reason = status ? `HTTP ${status[1]}` : error.name === 'TimeoutError' ? '超时' : '断网或目录不可用';
          }
          if (!before || !after) reason = [reason, '读不到 pi 的目录记录，这次没法判'].filter(Boolean).join('，');
          else if (collided) {
            run.writeSegment.logged = true;
            reason = '和登录 / 改服务商撞上，这次没刷成';
          }
          else if (!error) {
            if (after[id]?.lastModified === 0) reason = '目录没给能用的，用出厂表';
            else if (after[id]?.lastModified > 0) { succeeded++; reason = '成了'; }
            else reason = '目录记录已更新';
          }
          details.push(`${id}：${reason}`);
        }
        if (details.length) this.say('info', `模型目录：成了 ${succeeded} 家；${details.join('；')}`);
      }
    }
  }

  interrupt() {
    if (!this.active) return;
    this.active.interrupted = true;
    this.active.controller.abort();
  }

  destroy() {
    this.destroyed = true;
    this.active?.controller.abort();
  }
}

module.exports = PiModelCatalog;
