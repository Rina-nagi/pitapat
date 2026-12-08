'use strict';

const { randomUUID } = require('node:crypto');
const MouseCopyToMemberPlan = require('./mouse-copy-to-member-plan');
const MouseCopyMembers = require('./mouse-copy-members');
const Rejection = require('./mouse-copy-to-member-error');

class MouseCopyToMember {
  constructor(deps, { ledger, members, adoption, signal }) {
    Object.assign(this, deps, { ledger, members, adoption, signal });
    this.plan = new MouseCopyToMemberPlan({ ...deps, ledger, adoption });
  }

  candidates(device) {
    const list = this.members.details(device);
    return list === null ? null : this.rosterStore.workspaces.filter(space => !space.bridged)
      .map(space => this.plan.candidate(space, device, list));
  }

  async checked(job) {
    const source = this.plan.check(job, await this.members.list(job.device));
    return this.ledger.update(job.id, { source, mouse: source.homeIdentity.id, displayName: source.displayName,
      workspaceId: job.mode === 'overwrite' ? job.target : randomUUID(), sessions: [], step: 'claim' });
  }

  register(job) {
    if (job.mode === 'keep_both') this.bodies.registerOrigin(job.mouse, job.device);
    else this.bodies.add(job.mouse, job.device);
    return this.ledger.update(job.id, { step: 'sync' });
  }

  async sync(job) {
    if (job.mode === 'keep_both') await this.homeFilesSync.publishCopy(job.workspace, job.mouse, this.signal);
    else {
      const status = await this.homeFilesSync.copySync(job.workspace, this.signal);
      if (status.total) throw MouseCopyMembers.failure('files_conflict', `有 ${status.total} 份文件两边都改过，请先处理冲突。`);
      if (status.issues.length) throw MouseCopyMembers.failure('files_unavailable', `有 ${status.issues.length} 份文件暂时读写不了，没有拷到那台。`);
    }
    return this.ledger.update(job.id, { step: 'member' });
  }

  async member(job) {
    if (!job.commandId) {
      const params = job.mode === 'overwrite' ? { target: job.target, homeIdentity: job.source.homeIdentity,
        homeDevice: (await this.files.list(job.mouse)).homeDevice, retiredAt: job.retiredAt }
        : { workspaceId: job.workspaceId, displayName: job.displayName, homeIdentity: job.source.homeIdentity,
          companion: job.source.companion, conversationRelay: job.source.conversationRelay };
      this.signal.throwIfAborted();
      job = this.ledger.update(job.id, { commandId: this.members.issue(job.device,
        job.mode === 'overwrite' ? 'mouse-copy-adopt' : 'mouse-copy-create', params) });
    }
    const result = await this.members.result(job.commandId, this.signal);
    if (result?.workspaceId !== job.workspaceId || !Number.isInteger(result?.conflicts) || result.conflicts < 0
      || !Number.isInteger(result?.issues) || result.issues < 0) throw MouseCopyMembers.failure('invalid_member', '那台没有回正确的工作区和同步份数。');
    if (result.conflicts) throw MouseCopyMembers.failure('files_conflict', `那台有 ${result.conflicts} 份文件冲突，拷贝没有完成。`);
    if (result.issues) throw MouseCopyMembers.failure('files_unavailable', `那台有 ${result.issues} 份文件读写不了，拷贝没有完成。`);
    return this.ledger.update(job.id, { state: 'done', step: 'done', error: null });
  }

  async run(id) {
    let job = this.ledger.read(id);
    try {
      this.signal.throwIfAborted();
      if (job.step === 'check') job = await this.checked(job);
      this.signal.throwIfAborted();
      if (job.step === 'claim') {
        if (job.mode !== 'keep_both') this.adoption.claim(job.workspace, job.source.homeIdentity);
        job = this.ledger.update(id, { step: 'register' });
      }
      if (job.step === 'register') job = this.register(job);
      if (job.step === 'sync') job = await this.sync(job);
      this.signal.throwIfAborted();
      if (job.step === 'member') await this.member(job);
    } catch (error) {
      if (this.signal.aborted) return;
      job = this.ledger.read(id);
      const retryCommand = job.step === 'member' && error.code === 'member_offline';
      const failed = Rejection.known(error.code) || ['files_conflict', 'files_unavailable', 'invalid_member'].includes(error.code);
      this.ledger.update(id, { state: failed ? 'failed' : 'running', commandId: retryCommand ? null : job.commandId,
        error: { code: error.code || 'copy_unavailable', message: error.statusCode ? error.message
          : '拷贝暂时读写不了，记录保留，修好后重新提交同一笔继续。' } });
    }
  }
}

module.exports = MouseCopyToMember;
