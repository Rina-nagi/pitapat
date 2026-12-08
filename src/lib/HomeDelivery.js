const { withOpening, sendResumeRound } = require('./resume-round');
const { randomUUID } = require('node:crypto');
const HomeQueue = require('./HomeQueue');
const HomeAttachments = require('./HomeAttachments');
const HomeEnvelope = require('./HomeEnvelope');
const HomeDeliveryDecision = require('./home-delivery-decision');
const { createWakeLog } = require('./side-timing');
const recoverHomeDelivery = require('./home-delivery-recovery');
const { workOrderIds } = require('./order-notice-record');
const { pickBatch } = require('./home-delivery-pick');
const HomeDeliveryTargets = require('./home-delivery-targets');
const { selectMouseWindow } = require('./mouse-window-target');
const { createHomeSideSignals } = require('./home-side-signal');
const INTERJECTION_REMINDER = require('node:fs').readFileSync(
  require('node:path').join(__dirname, '../../kit/seat/home-interjection-message.md'), 'utf8',
).trim();
const FIRST_BACKGROUND_RETRY_MS = 2000;
const MAX_BACKGROUND_RETRY_MS = 60000;

class HomeDelivery {
  constructor({ manager, directory, kind, dmReplyHint, connected, get, post, download, say, dmSent, onDmStart = null,
    onGroupStart = null, onGroupInterject = null, groupSettings = null, timing = null, getMemoryRecall }) {
    this.manager = manager;
    this.connected = connected;
    this.post = post;
    this.say = say;
    this.getMemoryRecall = getMemoryRecall;
    this.preparedRecalls = new WeakMap();
    // Whether the home is a shell: the one place this file decides it, passed on
    // as a plain value (the runtime never reads the home bridge config).
    this.shellHome = kind === 'mousecrew';
    this.onDmStart = onDmStart;
    this.targets = new HomeDeliveryTargets({ manager, dmSent, say });
    this.onGroupStart = onGroupStart;
    // Late-bound in production (the reply-home layer is assembled after the
    // bridge): roles of an interjected group batch for its own followup turn.
    this.onGroupInterject = onGroupInterject;
    this.decision = new HomeDeliveryDecision({ manager, groupSettings, shellHome: this.shellHome,
      notice: (key, text, windowId) => this._notice(key, text, windowId),
      clearNotice: key => this.notices.delete(key) });
    this.queue = new HomeQueue(directory, { say: this.say });
    this.attachments = new HomeAttachments(directory, download, kind);
    this.envelope = new HomeEnvelope({ directory, attachments: this.attachments, get, kind, dmReplyHint });
    this.selected = new Map();
    this.sideSignals = createHomeSideSignals({ manager, routeSide: (...args) => this.sideRouter?.routeSide?.(...args) });
    this.backgroundRetries = new Map();
    this.notices = new Map();
    this.active = false;
    this.acking = false;
    this.prunedAt = null;
    // The side-dispatch layer is bound late (it is assembled with the routes,
    // after the bridge exists). Unset = no side opening or resuming.
    this.sideRouter = null;
    // 这一条待递替哪一趟叫回递话（分窗那头开的头，这里接着记）。
    this.wakes = createWakeLog(timing);
  }

  start() {
    if (this.active) return;
    this.active = true;
    for (const item of this.queue.diverting()) {
      const rerouted = recoverHomeDelivery({
        item,
        sideRouter: this.sideRouter,
        manager: this.manager,
        divertTarget: (...args) => this._divertTarget(...args),
        say: this.say,
      });
      if (!rerouted) this.queue.retarget(item.id, item.windowId, item.target);
    }
  }
  destroy() {
    this.active = false;
    this.sideSignals.destroy();
  }

  hasPending(windowId) {
    return this.selected.has(windowId) || this.queue.pending(windowId).length > 0;
  }

  hasQueuedSignal(windowId, kind) { return this.sideSignals.hasQueued(windowId, kind); }

  coverage(windowId, scope) {
    return this.queue.coverage(windowId, this.manager.get(windowId)?.homeIdentity?.id, scope);
  }

  prepareWindow(windowId, text, signal) { return this.sideSignals.prepare(windowId, text, signal); }

  receive(record) {
    const { windowTargets } = record;
    const mouseGroups = this.targets.group(record);
    const planned = new Set();
    for (const windows of mouseGroups.values()) {
      const identity = record.kind === 'group' ? this.manager.deps?.identity : null;
      const windowId = ((record.kind === 'dm' ? this._dmWindow(windows, record.message?.ask) : null)
        || (identity ? identity.pickWindow(windows, this.manager) : selectMouseWindow(windows, this.manager)))?.id;
      if (!windowId || (record.kind === 'group'
        && this.manager.get(windowId)?.homeIdentity?.id === record.message?.sender)) continue;
      this._route(record, windowId, 'divertMouse');
      planned.add(windowId);
    }
    for (const windowId of windowTargets) {
      if (!record.message?.orderRef?.id && planned.has(windowId)) continue;
      if (!this.manager.get(windowId)) continue;
      this._route(record, windowId, 'divertWindow');
      planned.add(windowId);
    }
  }

  _dmWindow(windows, ask) {
    return this.targets.dmWindow(windows, ask);
  }

  _route(record, windowId, method) {
    const diverted = this.sideRouter?.[method]?.(record, windowId, (run) => {
      const itemId = this._enqueueItem(record, windowId, method, null, null, run);
      return this._divertTarget(record, itemId, windowId, run);
    });
    if (!diverted) this._enqueueItem(record, windowId);
  }

  _divertTarget(record, itemId, sourceId, run = null) {
    const mouseTarget = this.manager.get(sourceId)?.workspaceIdentity?.id;
    const enqueue = itemId ? (destId, failure, opening) => this._retarget(itemId, destId, mouseTarget, failure, opening, run)
      : (destId, failure, opening) => this._enqueueItem(record, destId, false, failure, opening, run);
    return enqueue;
  }

  _enqueueItem(record, windowId, diverting = false, deliveryFailure = null, opening = null, run = null) {
    const window = this.manager.get(windowId);
    if (!window?.homeIdentity || !window.workspaceIdentity) {
      this.say('warn', '窗口没有家里地址，这条没排进待递', { agent: windowId, kind: 'home-delivery' });
      return null;
    }
    const { receiptTarget: _receiptTarget, ...message } = record.message;
    const item = { ...message, kind: record.kind, windowId,
      target: window.homeIdentity.id,
      ...(record.kind === 'dm' && record.message.target
        ? { receiptTarget: record.message.target } : {}),
      queuedAt: new Date().toISOString(), id: randomUUID(),
      ...(diverting ? { diverting: true, ...(typeof diverting === 'string' ? { divertMethod: diverting } : {}) } : {}),
      ...(deliveryFailure ? { deliveryFailure } : {}), opening };
    const dropped = this.queue.enqueue([item]);
    // The row just written may itself be the drop; only then is there nothing
    // to retarget (the queue-cap warning below already covered it).
    const kept = !dropped.some((row) => row.id === item.id);
    this.wakes.queued(item.id, run, kept);
    for (const row of dropped) {
      this.say('warn', '待递超过200条，已丢弃最早一条', { agent: row.windowId, kind: 'home-delivery' });
    }
    return kept ? item.id : null;
  }

  _retarget(itemId, destId, mouseTarget, deliveryFailure = null, opening = null, run = null) {
    const window = this.manager.get(destId);
    if (!window?.homeIdentity || window.side?.collected === true
        || window.workspaceIdentity?.id !== mouseTarget) return false;
    const ok = this.queue.retarget(itemId, destId, window.homeIdentity.id,
      { ...(opening ? { opening } : {}), ...(deliveryFailure ? { deliveryFailure } : {}) });
    this.wakes.queued(itemId, run, ok);
    return ok;
  }

  tick() {
    if (!this.active) return;
    this.sideSignals.prune();
    if (this.prunedAt === null || Date.now() - this.prunedAt >= 60 * 60 * 1000) {
      try { this.attachments.prune(); this.prunedAt = Date.now(); }
      catch { this._notice('attachments', '附件清理失败'); }
    }
    if (!this.connected()) return;
    // 连上了就交给分窗再试一趟（多久一次由分窗管）。
    this.sideRouter?.retryDeferred?.();
    void this._ack();
    let statuses;
    try { statuses = this.manager.status(); }
    catch { this._notice('status', '窗口状态读取失败，待递保留'); return; }
    this.notices.delete('status');
    const queuedWindows = new Set(this.queue.windows());
    for (const windowId of this.backgroundRetries.keys()) {
      if (!queuedWindows.has(windowId)) this.backgroundRetries.delete(windowId);
    }
    for (const windowId of queuedWindows) {
      const status = statuses[windowId];
      const picked = pickBatch({
        pending: this.queue.pending(windowId),
        selected: this.selected.get(windowId),
        status,
        decide: item => this.decision.decide(item, status),
      });
      if (!picked) continue;
      if (picked.mode === 'background' && Date.now() < this.backgroundRetries.get(windowId)?.retryAt) continue;
      this._select(windowId, picked.mode, picked.batch);
      if (picked.mode === 'interject') void this._interject(windowId, picked.batch, picked.reason);
      else void this._deliver(windowId, picked.batch);
    }
  }

  _select(windowId, mode, batch) {
    const selected = this.selected.get(windowId) || { background: null, interject: null };
    if (selected[mode]) return false;
    selected[mode] = batch;
    this.selected.set(windowId, selected);
    return true;
  }

  _release(windowId, mode, batch) {
    const selected = this.selected.get(windowId);
    if (!selected || selected[mode] !== batch) return;
    selected[mode] = null;
    if (!selected.background && !selected.interject) this.selected.delete(windowId);
  }

  _fresh(windowId, batch) {
    try {
      if (!this.active || !this.connected() || !this.queue.contains(batch.map(item => item.id))) return false;
      const config = this.manager.get(windowId);
      return config?.transport === 'local' && !!config.homeIdentity
        && batch.every(item => config.homeIdentity.id === item.target);
    } catch { return false; }
  }

  _backoffBackground(windowId) {
    if (!this.active) return;
    const previous = this.backgroundRetries.get(windowId);
    const delay = previous ? Math.min(MAX_BACKGROUND_RETRY_MS, previous.delay * 2) : FIRST_BACKGROUND_RETRY_MS;
    this.backgroundRetries.set(windowId, { delay, retryAt: Date.now() + delay });
  }

  _deliver(windowId, batch) {
    const companion = batch[0].kind === 'dm' ? this.manager.companionActive?.() : null;
    const preparation = companion?.prepare(windowId, null, () => this._fresh(windowId, batch),
      { messageRowId: { homeDmId: batch[0].dmId } });
    const dispatched = Promise.resolve(preparation?.ready).then(() => this._deliverBatch(windowId, batch));
    preparation?.releaseAfter(dispatched);
    return dispatched.catch(() => {
      this._release(windowId, 'background', batch);
      this._notice(`send:${windowId}`, '投递准备失败，未开始的待递保留', windowId);
    });
  }

  async _deliverBatch(windowId, batch) {
    let started = false;
    const wake = this.wakes.take(batch[0].id), render = wake?.station('render');
    try {
      const message = withOpening(batch[0].opening, await this.envelope.render(batch)); render?.({});
      const memoryRecall = this.shellHome && batch[0].kind === 'dm' ? this.getMemoryRecall?.() : null;
      const recall = memoryRecall ? { runtime: this.manager.runtime(windowId), caller: 'dm:home',
        message: batch.map(item => item.content).join('\n'), homeDmId: batch[0].dmId } : null;
      const prepared = this.preparedRecalls.get(batch[0]) ?? await memoryRecall?.prepare(recall);
      if (typeof prepared?.homePrefix === 'string') this.preparedRecalls.set(batch[0], prepared);
      if (!this._fresh(windowId, batch) || !this.decision.eligible(batch[0], this.manager.status()[windowId])) return;
      const sideConfig = this.manager.get(windowId);
      const send = wake?.station('send');
      const result = await sendResumeRound(this.manager, sideConfig, (memoryRecall?.prefix(recall, prepared) || '') + message, {
        showReply: true,
        // Where this turn's reply goes, for a shell home: its group or its private
        // conversation. An external home never gets its reply from here, so it gets neither.
        ...(batch[0].kind === 'group'
          ? { delivery: 'group', caller: 'group:bridge', ...(this.shellHome ? { homeReply: 'group' } : {}) }
          : { delivery: null, caller: 'dm:home', ...(this.shellHome ? { homeReply: 'dm' } : {}) }),
        // Side windows record the orders a message touches —
        // 和记单同一张表：知会（dispatcher-*）不记。
        ...(sideConfig?.side ? { orderRefs: workOrderIds(batch) } : {}),
        // 记单：这批里真有活的几张（家里的 kind 过滤派单人通知）记进会话索引。
        orderRecordIds: workOrderIds(batch),
        freshness: () => this._fresh(windowId, batch) ? null : { skip: true, reason: 'home_batch_invalid' },
        onPromptAccepted: () => this.queue.accepted(batch),
        onStart: () => {
          this.queue.started(batch.map(item => item.id));
          started = true;
          this.backgroundRetries.delete(windowId);
          send?.({});
          wake?.done();
          if (batch[0].kind === 'dm') {
            this.onDmStart?.(batch[0].receiptTarget || batch[0].target, new Date().toISOString());
          } else {
            // The reply-home layer marks a turn by the roles of exactly the
            // batch that woke it. An interjected batch never passes through
            // here, so it never re-marks the running turn.
            this.onGroupStart?.(windowId, batch.map(item => typeof item.role === 'string' ? item.role : null));
          }
          this._release(windowId, 'background', batch);
          this.say('info', `轮次已开始，结算${batch.length}条待递`, { agent: windowId, kind: 'home-delivery' });
          void this._ack();
        },
      });
      if (result?.skipped) return;
      if (!started) {
        this._backoffBackground(windowId);
        this._notice(`send:${windowId}`, '未收到轮次开始，待递保留', windowId);
      } else this.notices.delete(`send:${windowId}`);
    } catch {
      if (!started) this._backoffBackground(windowId);
      this._notice(`send:${windowId}`, started ? '轮次已开始后执行失败，不重复投递' : '投递失败，未开始的待递保留', windowId);
    } finally {
      this._release(windowId, 'background', batch);
    }
  }

  async _interject(windowId, batch, reason) {
    const group = batch[0].kind === 'group';
    let started = false;
    let session = null;
    const markStarted = (localSessionId = null, groupFollowup = false, turnId = null) => {
      if (started) return;
      if (localSessionId) session = localSessionId;
      this.queue.started(batch.map(item => item.id));
      started = true;
      // A batch that earned a followup turn of its own (Claude's followup, or
      // pi's run after the settle) hands its roles to exactly that turn. An
      // absorbed mid-turn batch queues nothing: a leftover would mark a later
      // batch's reply with the wrong roles.
      const cfg = this.manager.get(windowId);
      if (group && groupFollowup && cfg?.transport === 'local') {
        this.onGroupInterject?.(windowId, batch.map(item => typeof item.role === 'string' ? item.role : null));
      }
      // Side windows name the session by the orders an interjected message
      // touches — 和记单同一张表（workOrderIds），知会不拿单号当标题也不记单。
      // 记单和 _deliver 同一张表：插进来的这批里有活的单记进会话索引
      // （主窗副窗一样；单号不写成会话标题）。
      for (const orderId of workOrderIds(batch)) {
        this.manager.recordOrder?.(windowId, orderId);
      }
      this.manager.emit('delivery', {
        agent: windowId, delivery: group ? 'group' : 'dm',
        ...(session ? { localSessionId: session } : {}), ...(turnId ? { turnId } : {}),
      });
      // A private conversation joins a turn already replying to it; the receipt goes
      // out now, and the heartbeats think of this conversation as started, exactly as
      // they do for a batch that opened the turn itself.
      if (!group) this.onDmStart?.(batch[0].receiptTarget || batch[0].target, new Date().toISOString());
      this._release(windowId, 'interject', batch);
      this.say('info', JSON.stringify({ window: windowId, count: batch.length, mode: reason,
        waitedMs: Math.max(0, Date.now() - Date.parse(batch[0].queuedAt)) }),
      { agent: windowId, kind: 'home-interjection' });
      void this._ack();
    };
    try {
      // A group line joins a turn that is answering the group, so it carries the
      // group's reminder; a private message joins as the home sent it.
      const message = group
        ? `${INTERJECTION_REMINDER}\n\n${await this.envelope.render(batch)}`
        : await this.envelope.render(batch);
      const memoryRecall = this.shellHome && !group ? this.getMemoryRecall?.() : null;
      const recall = memoryRecall ? { runtime: this.manager.runtime(windowId), caller: 'dm:home',
        message: batch.map(item => item.content).join('\n'), homeDmId: batch[0].dmId } : null;
      const prepared = this.preparedRecalls.get(batch[0]) ?? await memoryRecall?.prepare(recall);
      if (typeof prepared?.homePrefix === 'string') this.preparedRecalls.set(batch[0], prepared);
      if (!this._fresh(windowId, batch)) return;
      const runtime = this.manager.runtime?.(windowId);
      const work = runtime?.interject((memoryRecall?.prefix(recall, prepared) || '') + message, {
        // A private ticket that has to fall back to the queue runs as one turn of
        // its own: a background turn of the home's dm, whose reply goes home and
        // posts on this machine (source 'background' + showReply, as _deliver does).
        source: group ? 'home-group' : 'background',
        caller: group ? 'group:bridge' : 'dm:home',
        ...(group ? {} : { showReply: true }),
        ...(this.shellHome ? { homeReply: group ? 'group' : 'dm' } : {}),
        onStart: (localSessionId, turnId) => markStarted(localSessionId, false, turnId),
        onPromptAccepted: () => this.queue.accepted(batch),
        onInterjectionStart(localSessionId) {
          session = localSessionId;
        },
        onInterjectionStatus: (status, localSessionId, followup, turnId) => {
          if (localSessionId) session = localSessionId;
          if (status !== 'delivered') return;
          markStarted(localSessionId, followup === true, turnId);
          this.queue.accepted(batch);
        },
      });
      if (!work) return;
      const result = await work;
      if (result?.delivered && !started) {
        markStarted(result.localSessionId || null, result.followup === true, result.turnId || null);
        this.queue.accepted(batch);
      }
      if (!started && result?.status === 'undelivered') this._notice(`interject:${windowId}`, '插话未送达，待递保留', windowId);
    } catch {
      this._notice(`interject:${windowId}`, started ? '插话已开始后执行失败，不重复投递' : '插话失败，待递保留', windowId);
    } finally {
      this._release(windowId, 'interject', batch);
    }
  }

  async _ack() {
    if (this.acking || !this.active || !this.connected()) return;
    const receipt = this.queue.receipts()[0];
    if (!receipt) return;
    this.acking = true;
    try {
      await this.post(`/api/dm/${encodeURIComponent(receipt.target)}/ack`, { dmId: receipt.dmId, status: receipt.status });
      if (!this.active) return;
      this.queue.acknowledged(receipt);
      this.notices.delete('ack');
    } catch { this._notice('ack', '私聊回执失败，稍后重试'); }
    finally { this.acking = false; }
  }

  _notice(key, text, windowId = null) {
    if (!this.active || this.notices.get(key) === text) return;
    this.notices.set(key, text);
    this.say('warn', text, { agent: windowId, kind: 'home-delivery' });
  }
}

module.exports = HomeDelivery;
