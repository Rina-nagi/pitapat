// agent-manager.js — the registry. Knows every crew member; runs the local ones.
//
// Three transports, one interface:
//   local    — a CLI process on this machine, managed by AgentRuntime
//   remote   — a CLI on another machine, reached over the WebSocket bridge
//   terminal — an interactive window, reached by the terminal adapter (batch 2)
//
// Callers ask "send this to `backend`" and never learn which of the three it was. That
// separation is the reason a crew member can move house without anything upstream
// changing.

const path = require('node:path');
const { EventEmitter } = require('events');
const { AgentRuntime, unspawnedStatus } = require('./agent-runtime');
const { readPersistedSessionStatus } = require('./session-ledger-file');
const { saveSessionForArchive, destroySessions, requireSessionSaves } = require('./session-save');
const sendBackgroundMessage = require('./background-message');
const AutoWashScheduler = require('./auto-wash-scheduler');
const { handoffPrewriteFor, ensureHandoffPrewrite, retryHandoffPrewrite } = require('./handoff-prewrites');
const runners = require('./runners');
const { capabilitiesFor } = runners;
const { packageDirectoryForCommand } = require('./PiPackage');
const { readReserveTokens } = require('./pi-compaction-reserve');
const { autoWashSettings } = require('./auto-wash');
const { callAvailability } = require('./agent-status');
const { createSay } = require('./logbook');
const { refreshQuotas, refreshProvider } = require('./quota-refresh');
const { waitForRemote } = require('./remote-wait');
const waitForExternalMcpShutdown = require('./external-mcp-shutdown');
const WindowProcesses = require('./window-processes'), { acpQuotaSources } = require('./acp-providers');

class AgentManager extends EventEmitter {
  constructor(agents, deps = {}) {
    super();
    this.registry = new Map(agents.map((a) => [a.id, a]));
    this.instances = new Map();   // id -> AgentRuntime (local only)
    this.remotes = new Map();     // id -> { online, sendFn, registeredAt }
    this.deps = { ...deps, acpQuotas: acpQuotaSources(deps), windowProcesses: new WindowProcesses(deps.dataDir, {
      say: createSay({ logbook: deps.logbook || null, kind: 'window-processes' }),
    }) };
    this._say = createSay({ logbook: deps.logbook || null, kind: 'manager' });
    this._autoWashScheduler = new AutoWashScheduler(this);
    this._brainSwitch = null;
    this._handoffPrewrites = new Map();
    this._handoffAttempts = new Map();
    this._handoffThreadRows = null;
    this._compactThreadsProvider = null;
    this._piCompactionReserves = new Map();
    for (const cfg of agents) this._syncHandoffPrewrite(cfg, { invalidate: false });
  }

  get(id) { return this.registry.get(id) || null; }
  list() { return [...this.registry.values()]; }
  setCompanionActive(service) { this._companionActive = service; }
  companionActive() { return this._companionActive || null; }
  activeCompanionWindow(windows) { return this._companionActive?.selected(windows) || null; }
  /** Start nothing; just hand back (creating if needed) the runtime for a local agent. */
  runtime(id) {
    const cfg = this.registry.get(id);
    if (!cfg || cfg.transport !== 'local') return null;
    if (!this.instances.has(id)) {
      const rt = new AgentRuntime(cfg, { ...this.deps,
        compactThreads: this._compactThreadsProvider ? this._compactThreadsProvider(cfg) : null,
        onSessionChange: () => this.emit('session:change', { agent: id }), onMessageTaken: (opts) => this.onSideDelivery?.(id, opts),
        backgroundDeliver: (message, options) => sendBackgroundMessage(this, id, message, options) });
      rt.runner.bindBackend?.(this);
      for (const ev of ['delta', 'text:end', 'done', 'state', 'activity', 'thinking', 'tool', 'flow', 'context', 'compaction', 'self-compaction', 'quota', 'todo', 'background-task', 'queue:update', 'log', 'usage', 'speed', 'session:new', 'session:reset', 'session', 'approval', 'approval:resolved', 'shell:start', 'shell:output', 'shell:done', 'watchdog', 'gave-up', 'start-retrying', 'abort']) {
        rt.on(ev, (payload) => this.emit(ev, this._withAgent(id, ev, payload)));
      }
      this.instances.set(id, rt);
      this._autoWashScheduler.watch(id, rt);
    }
    return this.instances.get(id);
  }
  /** Runtime log events carry no agent id; attach it here, in exactly one place. */
  _withAgent(id, event, payload) { if (event !== 'log' || !payload || typeof payload !== 'object'
      || payload.agent !== undefined) return payload; return { agent: id, ...payload }; }
  setBrainSwitch(service) { this._brainSwitch = service; }
  _scheduleAutoWash(id, rt) {
    this._brainSwitch?.checkpoint(id, rt);
    this._autoWashScheduler.schedule(id, rt);
  }

  _createHandoffPrewrite(cfg) {
    const attempted = this._handoffAttempts.get(cfg.id) || new Set();
    this._handoffAttempts.set(cfg.id, attempted);
    const HandoffPrewrite = handoffPrewriteFor(cfg.runner);
    return new HandoffPrewrite(cfg, {
      attempted,
      getRelayHandoffs: this.deps.getRelayHandoffs,
      dataDir: this.deps.dataDir,
      store: this.deps.store,
      spawn: this.deps.spawn,
      scopedTokens: this.deps.scopedTokens,
      createMcpConfig: this.deps.createMcpConfig,
      readSessionTail: this.deps.readSessionTail,
      openThreadRows: () => this._handoffThreadRows?.(),
      packageDirectoryForCommand: this.deps.packageDirectoryForCommand,
      fs: this.deps.fs,
      now: this.deps.now,
      onReady: () => {
        if (this.registry.get(cfg.id)?.autoWash?.by !== 'compactions') return;
        const runtime = this.instances.get(cfg.id);
        if (runtime) this._scheduleAutoWash(cfg.id, runtime);
      },
      onFailure: failure => this.emit('handoff-prewrite:failure', { agent: cfg.id, ...failure }),
      log: message => {
        this._say('info', message, { agent: cfg.id });
        this.emit('log', { kind: 'log', agent: cfg.id, message, pairedWithFlow: true });
      },
    });
  }

  _syncHandoffPrewrite(cfg, { invalidate = true } = {}) {
    this._piCompactionReserves.delete(cfg.id);
    const current = this._handoffPrewrites.get(cfg.id);
    const capabilities = cfg.transport === 'local' && capabilitiesFor(cfg.runner, cfg.acp?.provider);
    const enabled = capabilities && capabilities.handoffPrewrite
      && cfg.autoWash?.enabled === true
      && (cfg.autoWash.by === 'tokens'
        || (capabilities.compactionCount && cfg.autoWash.by === 'compactions'));
    if (enabled) {
      const HandoffPrewrite = handoffPrewriteFor(cfg.runner);
      if (current instanceof HandoffPrewrite) current.updateConfig(cfg, { invalidate });
      else {
        current?.destroy();
        this._handoffPrewrites.set(cfg.id, this._createHandoffPrewrite(cfg));
      }
    } else if (current) {
      current.destroy();
      this._handoffPrewrites.delete(cfg.id);
    }
  }

  _compactionReserveTokens(cfg) {
    if (this._piCompactionReserves.has(cfg.id)) return this._piCompactionReserves.get(cfg.id);
    let reserveTokens = null;
    try {
      reserveTokens = readReserveTokens(cfg, this.deps);
    } catch (error) {
      reserveTokens = null;
      const message = `Pi 压缩线读取失败：name=${error?.name || 'Error'} code=${error?.code || 'INVALID_SETTINGS'}`;
      this._say('warn', message, { agent: cfg.id });
      this.emit('log', { kind: 'log', agent: cfg.id, message, pairedWithFlow: true });
    }
    this._piCompactionReserves.set(cfg.id, reserveTokens);
    return reserveTokens;
  }

  setHandoffThreadRows(openRows) { if (typeof openRows !== 'function') throw new TypeError('openRows must be a function');
    this._handoffThreadRows = openRows; }

  // 压缩归线的名单/写线口：routes 接线时给（它才知道 side-threads 在哪）。
  // 后建的 runtime 才拿得到——建在这之前的 pi 窗压缩不附名单，跟合同一致。
  setCompactThreadsProvider(provider) {
    if (provider !== null && typeof provider !== 'function') throw new TypeError('provider must be a function');
    this._compactThreadsProvider = provider;
  }

  readyHandoffPrewrite(id, runtime) { return this._handoffPrewrites.get(id)?.availableForSwitch(runtime) || false; }
  takeHandoffPrewrite(id, runtime, deadline) { return this._handoffPrewrites.get(id)?.take(runtime, deadline) || null; }
  _ensureHandoffPrewrite(id) {
    return ensureHandoffPrewrite(id, this.get(id), this._handoffPrewrites, cfg => this._createHandoffPrewrite(cfg));
  }
  retryHandoffPrewrite(id, runtime) { return retryHandoffPrewrite(this._ensureHandoffPrewrite(id), runtime); }
  startQuotaHandoff(id, runtime) { return this._ensureHandoffPrewrite(id)?.startForQuota(runtime); }
  scheduleAutoWash(id) { const runtime = this.instances.get(id); if (runtime) this._scheduleAutoWash(id, runtime); }
  commitHandoffPrewrite(id, record, target) {
    return this._handoffPrewrites.get(id)?.commit(record, target);
  }

  useHandoffPrewrite(id, record) {
    return this._handoffPrewrites.get(id)?.used(record) || false;
  }
  discardHandoffPrewrite(id, reason, options) {
    return this._handoffPrewrites.get(id)?.discard(reason, options) || false;
  }

  canReplace(id, { backgroundTasks = true } = {}) {
    const cfg = this.registry.get(id);
    if (!cfg || cfg.transport !== 'local') return false;
    const rt = this.instances.get(id);
    return !rt || (!rt.currentJob && rt.queue.length === 0
      && !rt.sessionChangeActive
      && !(backgroundTasks && rt.backgroundTaskCount()) && !rt._backgroundWakePending && !rt._backgroundTurn
      && rt.state !== 'busy' && rt.state !== 'starting');
  }

  prepareReplace(id) {
    if (!this.canReplace(id)) return false;
    if (!this.instances.has(id)) this.runtime(id);
    return this.canReplace(id);
  }

  replace(id, cfg) {
    if (!this.canReplace(id)) return false;
    return this._replace(id, cfg);
  }
  replaceForSessionChange(id, cfg, token) {
    if (!this.instances.get(id)?.ownsSessionChange(token)) return false;
    return this._replace(id, cfg);
  }
  _replace(id, cfg) {
    const rt = this.instances.get(id);
    if (rt) {
      // A different working directory starts a fresh context; saved history remains.
      if (!rt.stop() || !rt.prepareRunnerChange(
        path.resolve(rt.cfg.workDir) === path.resolve(cfg.workDir) ? cfg.runner : null)) return false;
      rt.destroyStopped();
    }
    this.instances.delete(id);
    this.registry.set(id, cfg);
    this._syncHandoffPrewrite(cfg);
    if ((cfg.transport || 'local') === 'local') this.emit('roster:local', { agent: id });
    return true;
  }

  add(cfg) {
    if (this.registry.has(cfg.id)) return false;
    this.registry.set(cfg.id, cfg);
    this._syncHandoffPrewrite(cfg);
    if ((cfg.transport || 'local') === 'local') this.emit('roster:local', { agent: cfg.id });
    return true;
  }

  rename(id, cfg) {
    if (!this.registry.has(id) || cfg.id !== id) return false;
    this.registry.set(id, cfg);
    if ((cfg.transport || 'local') === 'local') this.emit('roster:local', { agent: id });
    const rt = this.instances.get(id);
    if (rt) rt.cfg = cfg;
    return true;
  }

  configRestartBlocked(id) { return this.instances.get(id)?.configRestartBlocked() || false; }

  updateConfig(id, cfg, restartRuntime) {
    if (!this.registry.has(id) || cfg.id !== id) return false;
    this.registry.set(id, cfg);
    this._syncHandoffPrewrite(cfg, { invalidate: restartRuntime });
    if ((cfg.transport || 'local') === 'local') this.emit('roster:local', { agent: id });
    const rt = this.instances.get(id);
    if (!rt) return { queued: false };
    if (restartRuntime) return rt.updateConfig(cfg);
    const refreshIdleTimer = rt.cfg.idleShutdown !== cfg.idleShutdown
      || rt.cfg.idleTimeoutMs !== cfg.idleTimeoutMs;
    rt.cfg = cfg;
    rt.runner.cfg = cfg;
    this._scheduleAutoWash(id, rt);
    if (refreshIdleTimer) rt.keepAlive();
    return { queued: false };
  }

  sendBackgroundMessage(id, message, options) {
    return sendBackgroundMessage(this, id, message, options);
  }

  prepareOrderResume(id) { this.runtime(id)._sessionLedger.prepareOrderResume(); }

  // 记单：这扇窗接过了这张单（负责人或审理人），记进当前会话的 orderIds——
  // 单号不写成会话标题。
  recordOrder(id, orderId) {
    const rt = this.instances.get(id);
    if (rt && rt._sessionLedger.recordOrder(orderId)) rt._saveSessionLater();
  }

  /** A side window's session takes its main thread's name; a title already there wins. */
  nameThread(id, threadName) {
    const rt = this.instances.get(id);
    if (rt && rt._sessionLedger.setCurrentTitle(threadName, { clip: false })) rt._saveSessionLater();
  }

  prepareRemove(id) {
    const rt = this.runtime(id);
    if (!rt || !rt.canArchive()) return { ok: false, code: 'agent_busy' };
    return saveSessionForArchive(rt);
  }

  remove(id) {
    const rt = this.instances.get(id);
    if (!rt || !rt.canArchive()) return false;
    rt.remove();
    this._handoffPrewrites.get(id)?.destroy();
    for (const records of [this._handoffPrewrites, this._handoffAttempts, this.instances, this.remotes, this.registry]) {
      records.delete(id);
    }
    this.emit('agent:removed', { agent: id });
    return true;
  }

  registerRemote(id, meta = {}) {
    if (!this.registry.has(id)) {
      this._say('warn', `remote "${id}" is not in the roster — refusing registration`);
      return false;
    }
    this.remotes.set(id, { online: true, registeredAt: new Date().toISOString(), ...meta });
    this.emit('remote:online', { agent: id });
    return true;
  }

  // A bridged window lives on another device and pulls over the bridge. Its cfg
  // is terminal-shaped so dispatch, DM queuing, and presence treat it like a
  // hand-written terminal window; unlike those it never lands in agents.json —
  // the pushing device owns it, and a fresh push (or a restart) replaces it.
  registerBridged(cfg) {
    if (this.registry.has(cfg.id) || cfg.transport !== 'terminal') return false;
    this.registry.set(cfg.id, cfg);
    this._syncHandoffPrewrite(cfg);
    return true;
  }

  unregisterBridged(id) {
    const cfg = this.registry.get(id);
    if (!cfg?.bridged) return false;
    this._handoffPrewrites.get(id)?.destroy();
    this._handoffPrewrites.delete(id);
    this._handoffAttempts.delete(id);
    this.registry.delete(id);
    return true;
  }

  unregisterRemote(id) {
    const r = this.remotes.get(id);
    if (r) { r.online = false; r.sendFn = null; }
    this.emit('remote:offline', { agent: id });
  }

  /** Wait (briefly) for a remote to come back rather than failing the moment it blips. */
  waitForRemote(id, timeoutMs) {
    return waitForRemote(this, this.remotes, id, timeoutMs);
  }

  refreshQuotas() {
    return refreshQuotas(this.list(), this.instances, this.deps, {
      quotaProfileFor: runners.quotaProfileFor,
      onQuota: event => this.emit('quota', event),
      onError: event => this.emit('log', event),
    });
  }

  refreshProviderQuota(provider) {
    return refreshProvider(provider, this.deps, { onError: event => this.emit('log', event) });
  }

  status(ids) {
    const out = {};
    for (const [id, cfg] of ids === undefined ? this.registry : ids.map(id => [id, this.registry.get(id)])) {
      if (cfg.transport === 'local' && this.instances.has(id)) {
        out[id] = { ...this.instances.get(id).status(), lastBrainSwitch: this._brainSwitch?.lastFor(id) || null };
      } else if (cfg.transport === 'local') {
        const persisted = readPersistedSessionStatus(
          path.join(this.deps.dataDir || path.join(process.cwd(), 'data'), `session_${id}.json`),
          cfg.runner,
        );
        out[id] = {
          id, transport: 'local', runner: cfg.runner, state: 'unspawned',
          ...(this.deps.quotaStore ? { quota: this.deps.quotaStore.forWindow(runners.quotaProfileFor(cfg)) } : {}),
          queueLength: 0, processAlive: false, sessionId: null,
          localSessionId: null, shell: null, login: null,
          context: { tokens: 0, limit: cfg.contextLimit }, sessionMessages: 0,
          compactions: persisted.compactions, washLocked: !!persisted.washFailure, washFailure: persisted.washFailure,
          lastRotate: null, rotationStatus: null, rotationWaitMs: null, rotateQueued: false,
          lastBrainSwitch: this._brainSwitch?.lastFor(id) || null,
          approvals: [], ...unspawnedStatus(cfg),
        };
      } else if (cfg.transport === 'remote') {
        const r = this.remotes.get(id);
        out[id] = {
          id, transport: 'remote',
          state: r && r.online ? 'idle' : 'offline',
          online: !!(r && r.online),
          registeredAt: r ? r.registeredAt : null,
        };
      } else {
        // Terminal agents report themselves through the presence endpoint; the manager
        // has no process to inspect. Saying "unknown" is honest — claiming idle is not.
        out[id] = { id, transport: 'terminal', state: 'unknown', online: false };
      }
      Object.assign(out[id], autoWashSettings(cfg), callAvailability(cfg));
    }
    return out;
  }

  async destroyAll() {
    return waitForExternalMcpShutdown(this, this._say, async waitForExternalMcp => {
      const runtimes = [...this.instances];
      const saves = destroySessions(runtimes);
      for (const prewrite of this._handoffPrewrites.values()) prewrite.destroy();
      this._handoffPrewrites.clear();
      const results = await Promise.all([...saves, this.deps.windowProcesses.waitForClose(), waitForExternalMcp()]);
      requireSessionSaves(results);
      for (const [id, runtime] of runtimes) {
        if (this.instances.get(id) === runtime) this.instances.delete(id);
      }
      return results;
    });
  }
}

module.exports = { AgentManager };
