const fs = require('node:fs');
const path = require('node:path');
const { setTimeout: delay } = require('node:timers/promises');
const { once } = require('node:events');
const { atomicWrite } = require('./atomic-file');
const { createSay } = require('./logbook');
const CompanionCarry = require('./companion-carry');
const CompanionRelayStop = require('./companion-relay-stop');
const { isCompanionWorkspace } = require('./workspace-validation');

class CompanionActive {
  constructor({ manager, workspace = null, telegram = null, directory, lifetick, logbook, conversationArchive, historyPager, windowSize }) {
    this.manager = manager;
    this.workspace = workspace;
    this.telegram = telegram;
    this.lifetick = lifetick;
    this.file = path.join(directory, 'companion-active.json');
    this.say = createSay({ logbook, kind: 'companion-active' });
    this.carry = new CompanionCarry({ manager, workspace, conversationArchive, historyPager, windowSize,
      say: this.say, notice: (id, text, extra) => this.notice(id, text, extra) });
    this.states = new Map();
    this.read();
    this.shutdown = new AbortController();
    this.cancellations = new Map();
    this.onAbort = ({ agent }) => {
      for (const controller of this.cancellations.get(agent) || []) controller.abort();
    };
    manager.on('abort', this.onAbort);
    this.relayStop = new CompanionRelayStop({ manager, companion: this, lifetick, say: this.say });
    manager.setCompanionActive(this);
    workspace?.setCompanionActive?.(this);
    manager.once('manager:destroy', () => {
      this.shutdown.abort();
      this.relayStop.destroy();
      manager.off('abort', this.onAbort);
    });
  }

  state(workspaceId) {
    if (!this.states.has(workspaceId)) {
      this.states.set(workspaceId, { activeId: null, lastTgId: null, lastTgChat: null, tail: null, relay: null });
    }
    return this.states.get(workspaceId);
  }

  read() {
    try {
      const record = JSON.parse(fs.readFileSync(this.file, 'utf8'));
      let active = record?.workspaces;
      if (typeof record?.windowId === 'string') {
        const window = this.manager.get(record.windowId);
        active = window ? { [window.workspace]: record.windowId } : {};
      }
      if (!active || typeof active !== 'object' || Array.isArray(active)
        || Object.values(active).some(id => typeof id !== 'string')) throw new Error('invalid_record');
      if (record.stoppedWorkspaces !== undefined && (!Array.isArray(record.stoppedWorkspaces)
        || record.stoppedWorkspaces.some(id => typeof id !== 'string' || !id))) throw new Error('invalid_record');
      for (const [workspaceId, id] of Object.entries(active)) {
        if (this.handles(id) && this.manager.get(id).workspace === workspaceId) this.state(workspaceId).activeId = id;
      }
      for (const workspaceId of record.stoppedWorkspaces || []) this.state(workspaceId).relayStopped = true;
    } catch (error) {
      if (error.code !== 'ENOENT') this.say('warn', '活跃主窗记录读不了，按未记录处理');
    }
  }

  write() {
    const workspaces = Object.fromEntries([...this.states].flatMap(([id, state]) => (
      state.activeId ? [[id, state.activeId]] : []
    )));
    const stoppedWorkspaces = [...this.states].filter(([, state]) => state.relayStopped).map(([id]) => id);
    atomicWrite(fs, this.file, `${JSON.stringify({ workspaces,
      ...(stoppedWorkspaces.length ? { stoppedWorkspaces } : {}) })}\n`);
  }

  clear(workspaceId, { relay = false } = {}) {
    const state = this.state(workspaceId);
    Object.assign(state, { activeId: null, lastTgId: null, lastTgChat: null, relayStopped: relay });
    try {
      this.write();
    } catch {
      this.say('warn', '活跃主窗记录写不了，本次仍照常关闭陪伴');
    }
  }

  handles(id) {
    const window = this.manager.get(id);
    const workspace = this.workspace?.workspaces().find(row => row.id === window?.workspace);
    return isCompanionWorkspace(workspace) && window.transport === 'local' && !window.side;
  }

  selected(windows) {
    const given = new Map(windows.map(window => [window.id, window]));
    const mains = this.manager.list().map(window => given.get(window.id))
      .filter(window => window && this.handles(window.id));
    const activeId = this.states.get(mains[0]?.workspace)?.activeId;
    return mains.find(window => window.id === activeId) || mains[0] || null;
  }

  tgInbox(windowId) {
    if (!this.handles(windowId)) return windowId;
    const workspaceId = this.manager.get(windowId).workspace;
    const state = this.state(workspaceId);
    state.lastTgId = windowId;
    state.lastTgChat = this.boundChat(windowId);
    return this.current(workspaceId)?.id || windowId;
  }

  ongoingRelay(windowId) {
    return this.handles(windowId) ? this.states.get(this.manager.get(windowId).workspace)?.relay || null : null;
  }

  inbox(windowId) {
    const relay = this.ongoingRelay(windowId);
    return relay?.from === windowId ? relay.to : windowId;
  }

  relaying(id) {
    const relay = this.ongoingRelay(id);
    return relay?.from === id || relay?.to === id;
  }

  relayFor(id) {
    return this.handles(id) && this.carry.enabled(id) ? this.carry : null;
  }

  tgOutbox(windowId) {
    if (!this.handles(windowId)) return windowId;
    const workspaceId = this.manager.get(windowId).workspace;
    const state = this.state(workspaceId);
    const bound = id => this.telegram?.status?.(id)?.bound === true;
    if (state.lastTgId && !(this.handles(state.lastTgId) && bound(state.lastTgId)
      && this.manager.get(state.lastTgId).workspace === workspaceId
      && this.boundChat(state.lastTgId) === state.lastTgChat)) {
      state.lastTgId = null;
      state.lastTgChat = null;
    }
    if (state.lastTgId) return state.lastTgId;
    return this.manager.list().filter(window => window.workspace === workspaceId && this.handles(window.id))
      .find(window => bound(window.id))?.id || windowId;
  }

  boundChat(id) {
    const chat = this.telegram?.boundChat?.(id);
    return chat === undefined || chat === null ? null : String(chat);
  }

  current(workspaceId) { return this.selected(this.manager.list().filter(window => window.workspace === workspaceId)); }

  pendingPreparation(workspaceId) { return this.states.get(workspaceId)?.tail || null; }

  requireCarry(mouse) {
    for (const window of this.manager.list().filter(window => !window.side && window.workspaceIdentity?.id === mouse)) {
      if (this.handles(window.id)) this.state(window.workspace).relayStopped = true;
    }
    try { this.write(); }
    catch { this.say('warn', '跨设备接力准备标记保存失败，本次仍会重新带原话。'); }
  }

  prepare(id, preparation, isPending, message) {
    if (!this.handles(id)) return null;
    const workspaceId = this.manager.get(id).workspace;
    const state = this.state(workspaceId);
    const bridge = this.manager.deps?.getHomeBridge?.();
    const relaying = this.manager.deps?.identity?.relayFor(this.manager.get(id).workspaceIdentity?.id, this.manager);
    if (relaying && message?.messageRowId?.homeDmId && bridge?.config?.kind === 'mousecrew') {
      preparation = Promise.all([preparation, bridge.rosterPush.refresh()]).then(([prepared]) => prepared);
    }
    if (relaying && !state.activeId) state.relayStopped = true;
    if (!state.tail && !preparation && !state.relayStopped && this.current(workspaceId)?.id === id) {
      this.lifetick?.humanMessage(id);
      return null;
    }
    const cancellation = new AbortController();
    const pending = this.cancellations.get(id) || new Set();
    pending.add(cancellation);
    this.cancellations.set(id, pending);
    let release;
    const completed = new Promise(resolve => { release = resolve; });
    const finish = () => {
      pending.delete(cancellation);
      if (!pending.size) this.cancellations.delete(id);
      release();
    };
    const previous = state.tail;
    state.tail = completed;
    completed.then(() => { if (state.tail === completed) state.tail = null; });
    const ready = Promise.all([previous, preparation]).then(async ([, prepared]) => {
      if (await this.activate(id, () => !cancellation.signal.aborted && isPending(), message)) this.lifetick?.humanMessage(id);
      return prepared;
    });
    return { ready, signal: cancellation.signal, releaseAfter: dispatched => dispatched.then(finish, finish) };
  }

  async activate(id, isPending, message) {
    this.shutdown.signal.throwIfAborted();
    if (!isPending()) return false;
    const workspaceId = this.manager.get(id)?.workspace;
    const state = this.state(workspaceId), previous = this.current(workspaceId);
    const relaying = this.manager.deps?.identity?.relayFor(this.manager.get(id)?.workspaceIdentity?.id, this.manager);
    if (relaying && !state.activeId) state.relayStopped = true;
    if (!state.relayStopped && previous?.id === id) return true;
    if (!this.carry.enabled(id)) return this.switchTo(id, isPending, message, null);
    const relay = { workspace: workspaceId, from: previous?.id || null, to: id };
    state.relay = relay;
    this.carry.announce(id, 'start', relay);
    let carried = { ok: false, count: 0, reason: '已取消' };
    try {
      const contextWindow = await this.carry.capacity(this.manager.get(id));
      this.shutdown.signal.throwIfAborted();
      return await this.switchTo(id, isPending, message, contextWindow, result => { carried = result; });
    } catch (error) {
      if (this.shutdown.signal.aborted) carried = { ok: false, count: 0, reason: '后台已关闭' };
      throw error;
    } finally {
      state.relay = null;
      this.carry.announce(id, 'end', { ...relay, ...carried });
    }
  }

  async switchTo(id, isPending, message, contextWindow, settled = () => {}) {
    const workspaceId = this.manager.get(id).workspace;
    const announced = new Set();
    while (this.handles(id) && isPending()) {
      const runtime = this.manager.runtime(id);
      if (runtime.retractionActive()) {
        await once(runtime, 'session-change:end', { signal: this.shutdown.signal });
        continue;
      }
      const others = this.manager.list().filter(window => window.workspace === workspaceId
        && window.id !== id && this.handles(window.id));
      const busy = others.find(window => !this.manager.canReplace(window.id, { backgroundTasks: false }));
      if (!busy) {
        const previous = this.current(workspaceId);
        this.commit(id, others);
        if (contextWindow !== null) settled(await this.carry.run(id, contextWindow, message.messageRowId, previous, this.shutdown.signal));
        return true;
      }
      if (!announced.has(busy.id)) {
        announced.add(busy.id);
        this.notice(id, `等 ${busy.displayName} 这一轮跑完就换过来`);
      }
      await delay(25, undefined, { ref: false, signal: this.shutdown.signal });
    }
    return false;
  }

  commit(id, others) {
    Object.assign(this.state(this.manager.get(id).workspace), { activeId: id, relayStopped: false });
    try {
      this.write();
    } catch {
      this.say('warn', '活跃主窗记录写不了，本次仍照常切换', { agent: id });
    }
    for (const window of others) {
      this.lifetick?.cancel(window.id);
      this.stop(window, id);
    }
  }

  stop(window, target) {
    const runtime = this.manager.instances.get(window.id);
    if (!runtime) return;
    const count = runtime.backgroundTaskCount();
    try {
      runtime.stop();
      if (count) this.notice(window.id, `换到 ${this.manager.get(target).displayName} 了，停了 ${count} 个后台任务`);
    } catch {
      this.say('warn', '旧主窗停止失败，本次消息仍照常递送', { agent: window.id });
    }
  }

  notice(id, text, extra = {}) {
    this.manager.emit('flow', { agent: id, kind: 'log', text, ...extra,
      turn: false, showInConversation: true, ts: new Date().toISOString() });
  }
}

module.exports = CompanionActive;
