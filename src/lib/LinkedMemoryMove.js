'use strict';

const MemoryMoveTransfer = require('../../kit/core/memory/MemoryMoveTransfer');
const { createSay } = require('./logbook');
const memoryMoveReason = require('../../kit/core/memory/memoryMoveReason');

class LinkedMemoryMove {
  constructor({ member, worker, logbook }) {
    Object.assign(this, { member, worker, reasons: new Map(), say: createSay({ logbook, kind: 'memory-move' }) });
  }

  note(id, code, moved) {
    if (this.reasons.get(id) === code) return;
    this.reasons.set(id, code);
    this.say(code === 'moved' ? 'info' : 'warn', code === 'moved'
      ? `记忆已搬进家，本机已备份并挪开 ${moved} 条`
      : memoryMoveReason(code), { agent: id });
  }

  async run(controller) {
    const current = () => this.worker.current(controller);
    let retry = false;
    const ready = [];
    for (const window of this.member.windows()) {
      try {
        current();
        const manifest = this.member.manifest(window.id);
        if (!manifest.count) continue;
        await new MemoryMoveTransfer({ manifest, current, page: after => this.member.page(window.id, after),
          send: body => this.worker.bridge.requestData('post',
            `/api/agent/${encodeURIComponent(manifest.homeWindowId)}/memory/move`, body, undefined, { signal: controller.signal }) }).run();
        ready.push(manifest);
      } catch (error) {
        current();
        const code = error.statusCode === 404 ? 'not_registered' : error.upstreamBody?.code || error.code || 'memory_move_failed';
        this.note(window.id, code);
        retry = true;
        if (error.statusCode && ![400, 404, 409, 413].includes(error.statusCode)) return true;
        if (!error.statusCode && !['count_changed', 'count_mismatch'].includes(code)) return true;
      }
    }
    for (const manifest of ready) {
      current();
      try {
        const result = this.member.commit(manifest.windowId, manifest);
        this.note(manifest.windowId, 'moved', result.moved);
      } catch (error) {
        current();
        this.note(manifest.windowId, error.code || 'memory_move_failed');
        retry = true;
      }
    }
    return retry;
  }
}

module.exports = LinkedMemoryMove;
