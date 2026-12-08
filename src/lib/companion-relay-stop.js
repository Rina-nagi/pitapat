'use strict';

const MouseBodies = require('./mouse-bodies');

class CompanionRelayStop {
  constructor({ manager, companion, lifetick, say }) {
    this.manager = manager;
    this.companion = companion;
    this.lifetick = lifetick;
    this.say = say;
    this.pending = new Map();
    this.commands = new Set();
    this.shutdown = new AbortController();
    const relay = manager.deps?.identity?.relay;
    if (relay) relay.changed = (mouse, previous, target) => this.transfer(mouse, previous.device, target);
    this.timer = setInterval(() => this.tick(), 20000);
    this.timer.unref();
  }

  destroy() {
    this.shutdown.abort();
    clearInterval(this.timer);
    this.manager.deps?.identity?.relay?.detach();
  }

  bridge() { return this.manager.deps?.getHomeBridge?.(); }

  transfer(mouse, device, target) {
    if (target.device === null) this.companion.requireCarry(mouse);
    if (device === null) {
      void this.stop({ mouse }).catch(() => this.say('warn', '跨设备旧主窗停止失败，等待下次对账。'));
      return;
    }
    try {
      const id = this.manager.deps.relayCommands.issue({ device, name: 'mouse-relay-stop', params: { mouse },
        ttlMs: 120000, timeoutMs: 600000 });
      this.commands.add(id);
    } catch {
      this.say('warn', '跨设备停窗命令没能发出，旧设备回来对账时会停止。');
    }
  }

  tick() {
    const relay = this.manager.deps?.identity?.relay;
    try {
      if (this.bridge()?.config?.kind !== 'mousecrew') {
        relay?.tick();
      }
      for (const id of this.commands) {
        const record = this.manager.deps.relayCommands.read(id);
        if (record && ['waiting', 'pulled'].includes(record.status)) continue;
        this.commands.delete(id);
        if (record?.status === 'unsupported') this.say('warn', '旧设备不支持跨设备停窗命令，未重发。');
      }
    } catch { this.say('warn', '跨设备租约或停窗回执暂时读不了。'); }
  }

  windows(mouse) {
    return this.manager.list().filter(window => window.transport === 'local' && !window.side
      && window.workspaceIdentity?.id === mouse);
  }

  reconcile(transferred) {
    const bridge = this.bridge();
    if (bridge?.config?.kind !== 'mousecrew') return;
    for (const mouse of new Set(this.manager.list().map(window => window.workspaceIdentity?.id))) {
      const relay = bridge.rosterPush.relayFor(mouse);
      if (!relay) continue;
      if (!relay.expired && relay.active.device === bridge.rosterDevice()) {
        if (transferred.includes(mouse)) this.companion.requireCarry(mouse);
        continue;
      }
      if (!this.windows(mouse).some(window => this.manager.instances.get(window.id)?.proc)) continue;
      void this.stop({ mouse }).catch(() => this.say('warn', '跨设备对账停窗失败，稍后重新对账。'));
    }
  }

  stop(params, { signal } = {}) {
    if (!params || Object.keys(params).join(',') !== 'mouse' || !MouseBodies.validMouse(params.mouse)) {
      return Promise.reject(Object.assign(new Error('请只提供鼠的家里身份。'), { code: 'invalid_params' }));
    }
    if (this.pending.has(params.mouse)) return this.pending.get(params.mouse);
    const combined = signal ? AbortSignal.any([signal, this.shutdown.signal]) : this.shutdown.signal;
    const work = this.finish(params.mouse, combined).finally(() => this.pending.delete(params.mouse));
    this.pending.set(params.mouse, work);
    return work;
  }

  wait(signal) {
    return new Promise((resolve, reject) => {
      const events = ['state', 'queue:update', 'done'];
      const clear = () => {
        for (const event of events) this.manager.off(event, ready);
        signal.removeEventListener('abort', abort);
      };
      const ready = () => { clear(); resolve(); };
      const abort = () => { clear(); reject(signal.reason); };
      for (const event of events) this.manager.on(event, ready);
      signal.addEventListener('abort', abort, { once: true });
      if (signal.aborted) abort();
    });
  }

  async current(mouse) {
    const bridge = this.bridge();
    if (bridge?.config?.kind !== 'mousecrew') {
      const relay = this.manager.deps?.identity?.relay;
      return relay?.enabled(mouse) ? { enabled: true, active: relay.active(mouse), device: null } : { enabled: false };
    }
    const result = await bridge.rosterPush.refresh();
    if (!result) throw new Error('home_unavailable');
    const projection = bridge.rosterPush.relayFor(mouse);
    return projection ? { enabled: true, active: projection.active, device: bridge.rosterDevice(), expired: projection.expired } : { enabled: false };
  }

  busy(mouse) {
    return this.windows(mouse).some(window => this.companion.pendingPreparation(window.workspace)
      || !this.manager.canReplace(window.id, { backgroundTasks: false }));
  }

  async finish(mouse, signal) {
    signal.throwIfAborted();
    while (this.busy(mouse)) {
      const preparing = this.windows(mouse).map(window => this.companion.pendingPreparation(window.workspace)).filter(Boolean);
      if (preparing.length) await Promise.all(preparing);
      else await this.wait(signal);
      signal.throwIfAborted();
    }
    let current;
    try { current = await this.current(mouse); }
    catch { current = null; }
    signal.throwIfAborted();
    if (current && (!current.enabled || !current.expired && current.active.device === current.device)) {
      return { stopped: false, reason: current.enabled ? '这台又是当前接力设备，没有停窗。' : '跨设备接力已关闭，没有停窗。' };
    }
    if (this.busy(mouse)) return this.finish(mouse, signal);
    for (const window of this.windows(mouse)) {
      this.lifetick?.cancel(window.id);
      this.manager.instances.get(window.id)?.stop();
      this.companion.clear(window.workspace, { relay: true });
    }
    this.bridge()?.heartbeat?.cancelMouse(mouse);
    return { stopped: true, reason: current ? '已换到别台，这台主窗已停。' : '家暂时问不到，按停窗命令停止。' };
  }
}

module.exports = CompanionRelayStop;
