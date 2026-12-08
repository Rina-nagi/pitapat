'use strict';

const { createSay } = require('./logbook');
const { archiveReceipt } = require('./HomeDelivered');
const LinkedMemoryMove = require('./LinkedMemoryMove');

const REASONS = Object.freeze({
  not_registered: '家里还没认这扇窗口（名册还没推上去，或被另一台占着），原话留在本机，稍后再试',
  import_conflict: '家里已收下的原话有变化，本机原件保留着',
  row_too_large: '一条原话超过搬迁上限，本机原件保留着',
  no_workspace: '这扇窗口还没有可用的工作区，本机原件保留着',
  not_a_home_window: '这扇窗口的私聊不住家，没有搬动',
  archive_not_ready: '原话库还没准备好，稍后再试',
  count_changed: '本机原话数量或内容有变化，没有挪开，稍后再试',
  count_mismatch: '家收下的条数和送出的条数不一致，没有挪开，稍后再试',
  total_mismatch: '送出的总条数和开始时不一致，没有挪开，稍后再试',
  files_changed: '关联资料暂时读不了，本机原件保留着，稍后再试',
  not_linked: '这台已经不是关联成员，本机原件没有动',
  association_changed: '这台换过关联的家，重开后台以后才接着搬，本机原件没有动',
  disconnected: '家桥已经断开，本机原件保留着，重连后再试',
  archive_move_failed: '原话暂时搬不了，本机原件保留着，稍后再试',
});
const REFUSED = new Set(['import_conflict', 'row_too_large', 'no_workspace', 'not_a_home_window']);

class LinkedArchiveMove {
  constructor({ link, member, memoryMember, homeBridge, logbook }) {
    this.link = link;
    this.member = member;
    this.memoryMove = new LinkedMemoryMove({ member: memoryMember, worker: this, logbook });
    this.bridge = homeBridge;
    this.say = createSay({ logbook, kind: 'archive-move' });
    this.reasons = new Map();
    this.running = null;
    this.controller = null;
    this.timer = null;
    this.retryMs = 60000;
    this.stopped = false;
    this.requested = false;
    this.onConnection = ({ connected }) => {
      this.cancel();
      if (connected) {
        this.retryMs = 60000;
        this.requested = true;
        void this.run();
      }
    };
    this.onClose = () => this.destroy();
    if (homeBridge?.config?.kind !== 'mousecrew' || !homeBridge.group) return;
    try {
      const { linked, deviceId, createdAt } = link.status();
      this.generation = linked ? { deviceId, createdAt } : null;
    } catch {
      this.stopped = true;
      this.say('warn', '启动时关联资料读不了，重开后台后再搬，本机原件保留着', { agent: null });
      return;
    }
    if (!this.generation) return this.destroy();
    homeBridge.group.on('connection', this.onConnection);
    homeBridge.group.once('close', this.onClose);
    if (homeBridge.connected) void this.run();
  }

  cancel() {
    clearTimeout(this.timer);
    this.timer = null;
    this.controller?.abort();
    this.requested = false;
  }

  destroy() {
    this.stopped = true;
    this.cancel();
    this.bridge?.group?.off('connection', this.onConnection);
    this.bridge?.group?.off('close', this.onClose);
  }

  current(controller) {
    if (this.stopped || controller.signal.aborted || !this.bridge.connected) this.fail('disconnected');
    const status = this.link.status();
    if (!this.generation || !status.linked) this.fail('not_linked');
    if (status.deviceId !== this.generation.deviceId || status.createdAt !== this.generation.createdAt)
      this.fail('association_changed');
  }

  fail(code) {
    throw Object.assign(new Error(code), { code });
  }

  note(id, code, count) {
    if (code !== 'moved' && this.reasons.get(id) === code) return;
    this.reasons.set(id, code);
    this.say(code === 'moved' ? 'info' : 'warn', code === 'moved'
      ? `原话已搬进家，本机已备份并挪开 ${count} 条`
      : REASONS[code] || REASONS.archive_move_failed, { agent: id });
  }

  reason(error) {
    const code = error.upstreamBody?.code || error.code;
    return Object.hasOwn(REASONS, code) ? code : 'archive_move_failed';
  }

  run() {
    if (this.running) return this.running;
    if (this.stopped || this.bridge?.config?.kind !== 'mousecrew' || !this.bridge.group || !this.bridge.connected)
      return Promise.resolve();
    clearTimeout(this.timer);
    this.timer = null;
    this.requested = false;
    const controller = new AbortController();
    this.controller = controller;
    this.running = Promise.resolve().then(() => this.attempt(controller)).catch(error => {
      const code = this.reason(error);
      if (code === 'association_changed') this.destroy();
      this.note(null, code);
      return code !== 'not_linked' && code !== 'association_changed';
    }).then(retry => {
      if (retry && !this.stopped && !controller.signal.aborted && this.bridge.connected) this.schedule();
    }).finally(() => {
      this.running = null;
      if (this.requested) void this.run();
    });
    return this.running;
  }

  schedule() {
    this.timer = setTimeout(() => { this.timer = null; void this.run(); }, this.retryMs);
    this.timer.unref?.();
    this.retryMs = Math.min(this.retryMs * 2, 30 * 60000);
  }

  async stage(manifest, controller) {
    let after = 0, sent = 0;
    for (;;) {
      this.current(controller);
      const page = this.member.page(manifest.windowId, after, { rows: [] });
      if (page.rows.length) {
        const receipt = archiveReceipt(this.bridge, page.rows);
        const result = await this.bridge.requestData('post', '/api/archive-move/import', { rows: page.rows },
          undefined, { signal: controller.signal });
        this.current(controller);
        if (!Number.isSafeInteger(result?.imported) || result.imported < 0
            || !Number.isSafeInteger(result?.duplicate) || result.duplicate < 0
            || result.imported + result.duplicate !== page.rows.length) this.fail('count_mismatch');
        receipt?.(result);
        sent += page.rows.length;
      }
      if (page.done) break;
      after = page.after;
    }
    if (sent !== manifest.count) this.fail('total_mismatch');
  }

  async attempt(controller) {
    const retry = await this.archiveAttempt(controller);
    this.current(controller);
    return await this.memoryMove.run(controller) || retry;
  }

  async archiveAttempt(controller) {
    this.current(controller);
    const ready = [];
    let retry = false;
    for (const window of this.member.windows()) {
      try {
        this.current(controller);
        const manifest = this.member.manifest(window.id);
        if (!manifest.count) continue;
        await this.stage(manifest, controller);
        ready.push(manifest);
      } catch (error) {
        this.current(controller);
        const code = this.reason(error);
        if (!error.statusCode && !Object.hasOwn(REASONS, error.code)) throw error;
        if (error.statusCode && ![400, 409, 413].includes(error.statusCode)) throw error;
        this.note(window.id, code);
        if (!REFUSED.has(code)) retry = true;
      }
    }
    for (const manifest of ready) {
      this.current(controller);
      try {
        const result = this.member.commit(manifest.windowId, manifest);
        this.note(manifest.windowId, 'moved', result.moved);
      } catch (error) {
        this.note(manifest.windowId, this.reason(error));
        retry = true;
      }
    }
    return retry;
  }
}

module.exports = LinkedArchiveMove;
