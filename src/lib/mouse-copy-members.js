'use strict';

const { setTimeout: delay } = require('node:timers/promises');
const MouseCopyToMemberError = require('./mouse-copy-to-member-error');

class MouseCopyMembers {
  constructor(commands, signal) {
    this.commands = commands;
    this.signal = signal;
    this.lists = new Map();
  }

  issue(device, name, params) {
    return this.commands.issue({ device, name, params, ttlMs: 60000, timeoutMs: 600000 });
  }

  static failure(code, message) { return Object.assign(new Error(message), { code, statusCode: 409 }); }

  static tooLarge() {
    return Object.assign(new Error('那台工作区太多，这一版一次列不下。'), { code: 'copy_list_too_large', statusCode: 413 });
  }

  async result(id, signal) {
    const deadline = Date.now() + 720000;
    let row;
    for (;;) {
      signal.throwIfAborted();
      if (Date.now() >= deadline) throw MouseCopyMembers.failure('member_offline', `等待成员命令 ${id} 超时，最后状态 ${row?.status || 'missing'}。`);
      row = this.commands.read(id);
      if (!row || ['expired', 'lost', 'interrupted'].includes(row.status)) {
        throw MouseCopyMembers.failure('member_offline', '那台电脑离线或命令已中断，连上后重新拷。');
      }
      if (row.status === 'unsupported') throw MouseCopyMembers.failure('member_outdated', '那台的 App 版本太旧，先更新。');
      if (row.status === 'failed' && row.reason === 'copy_list_too_large') throw MouseCopyMembers.tooLarge();
      if (row.status === 'failed' && row.reason === 'files_unavailable') {
        throw MouseCopyMembers.failure('files_unavailable', '那台这轮说明书同步失败，拷贝没有完成。');
      }
      if (row.status === 'failed' && MouseCopyToMemberError.fromMember(row.reason)) throw new MouseCopyToMemberError(row.reason);
      if (row.status === 'done') return row.result;
      if (row.status === 'failed') throw MouseCopyMembers.failure('member_offline', '那台电脑没有完成命令，请连上后重试。');
      await delay(250, undefined, { signal, ref: false });
    }
  }

  listing(device) {
    const held = this.lists.get(device);
    if (held && (held.pending || Date.now() - held.at < 30000)) return held;
    const next = { pending: true, at: Date.now(), value: null, error: null };
    const id = this.issue(device, 'mouse-copy-list', {});
    next.work = this.result(id, this.signal).then(reply => {
      if (!Array.isArray(reply?.workspaces) || reply.workspaces.some(space => !space
        || typeof space.workspaceId !== 'string' || !space.workspaceId.trim()
        || typeof space.displayName !== 'string' || !space.displayName.trim()
        || typeof space.companion !== 'boolean' || typeof space.locked !== 'boolean')) throw MouseCopyMembers.failure('invalid_member', '那台电脑的工作区列表不完整。');
      next.value = reply;
      next.at = Date.now();
      return reply;
    }).catch(error => {
      next.error = error;
      throw error;
    }).finally(() => { next.pending = false; });
    next.work.catch(() => {});
    this.lists.set(device, next);
    return next;
  }

  candidates(device) {
    const reply = this.details(device);
    return reply === null ? null : reply.workspaces;
  }

  details(device) {
    const held = this.listing(device);
    if (held.pending) return null;
    if (held.error) throw held.error;
    return held.value;
  }

  async list(device) {
    const held = this.listing(device);
    return held.pending ? held.work : held.error ? Promise.reject(held.error) : held.value;
  }

  async workspace(device, mouse) {
    const { workspaces } = await this.list(device);
    const source = workspaces.find(space => (space.homeIdentity?.id || space.workspaceId) === mouse);
    if (!source) throw MouseCopyMembers.failure('no_identity', '那台电脑没有这个带家里身份的工作区。');
    return source;
  }
}

module.exports = MouseCopyMembers;
