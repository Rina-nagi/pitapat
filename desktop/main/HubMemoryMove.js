'use strict';

const MemoryMoveTransfer = require('../../kit/core/memory/MemoryMoveTransfer');
const memoryMoveReason = require('../../kit/core/memory/memoryMoveReason');
const { fail } = MemoryMoveTransfer;

async function HubMemoryMove(hub, id, homeId, generation) {
  const active = () => { if (!hub._active(homeId, generation)) fail('disconnected'); };
  const record = (status, reason) => hub._record(id, homeId, generation, status, reason, undefined, 'memory');
  try {
    const exported = await hub.request(id, 'POST', '/api/memory-move/export', {});
    active();
    if (exported.kind !== 'mousecrew') return false;
    const refused = [], ready = [];
    for (const window of exported.windows) {
      if (!window.count) continue;
      try {
        await new MemoryMoveTransfer({ manifest: window, current: active,
          page: after => hub.request(id, 'POST', '/api/memory-move/export', { windowId: window.windowId, after }),
          send: body => hub.request(homeId, 'POST', `/api/agent/${encodeURIComponent(window.homeWindowId)}/memory/move`, body) }).run();
        ready.push(window);
      } catch (error) {
        active();
        const code = error.backendCode || error.code;
        if (error.status === 404 || ['not_registered', 'not_a_bridged_window', 'import_conflict', 'invalid_window_scope'].includes(code)) {
          refused.push(error.status === 404 ? 'not_registered' : code);
        } else throw error;
      }
    }
    for (const window of ready) {
      active();
      const result = await hub.request(id, 'POST', '/api/memory-move/commit',
        { windowId: window.windowId, count: window.count, digest: window.digest });
      if (result.moved !== window.count) fail('count_mismatch');
    }
    const reason = refused[0] ?? null;
    if (record(reason ? 'partial' : 'done', reason) && reason)
      hub.logger(`记忆搬迁还没完成：${memoryMoveReason(reason)}`);
    return true;
  } catch (error) {
    if (!hub._active(homeId, generation)) return false;
    const reason = [error.backendCode, error.code].find(code => typeof code === 'string') || 'home_unreachable';
    if (record('blocked', reason)) hub.logger(`记忆搬迁卡住了：${memoryMoveReason(reason)}`);
    return false;
  }
}

module.exports = HubMemoryMove;
