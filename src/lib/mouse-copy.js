'use strict';

const path = require('node:path');
const { randomUUID } = require('node:crypto');
const WorkspaceCreate = require('./workspace-create');
const MouseCopyLedger = require('./mouse-copy-ledger');
const MouseCopyMembers = require('./mouse-copy-members');
const MouseCopyPlan = require('./mouse-copy-plan');
const MouseCopySessions = require('./mouse-copy-sessions');
const MouseCopyAdoption = require('./mouse-copy-adoption');
const MouseCopyToMember = require('./mouse-copy-to-member');

class MouseCopy {
  constructor(deps) {
    Object.assign(this, deps);
    this.controller = new AbortController();
    this.ledger = new MouseCopyLedger(path.dirname(deps.config.dbPath), deps.say);
    this.members = new MouseCopyMembers(deps.commands, this.controller.signal);
    this.sessions = new MouseCopySessions(deps.manager);
    this.adoption = new MouseCopyAdoption(deps, this.sessions);
    this.plan = new MouseCopyPlan({ ...deps, adoption: this.adoption });
    this.creator = new WorkspaceCreate(deps);
    this.toMember = new MouseCopyToMember(deps, { ledger: this.ledger, members: this.members,
      adoption: this.adoption, signal: this.controller.signal });
    this.running = new Map();
    this.destroy = () => { this.controller.abort(); };
    deps.manager.once('manager:destroy', this.destroy);
    if (!deps.homeBridge && !this.ledger.unavailable) queueMicrotask(() => {
      for (const job of this.ledger.all().filter(row => row.state === 'running')) this.kick(job.id);
    });
  }

  candidates(device, direction, maxBytes) {
    this.assertMember(device);
    const list = direction === 'to_member' ? this.toMember.candidates(device) : this.members.candidates(device);
    if (list === null) return null;
    const candidates = [];
    let bytes = Buffer.byteLength(JSON.stringify({ candidates }));
    for (const source of list) {
      const candidate = direction === 'to_member' ? source : this.plan.candidate(device, source);
      bytes += Buffer.byteLength(JSON.stringify(candidate)) + (candidates.length ? 1 : 0);
      if (bytes > maxBytes) throw MouseCopyMembers.tooLarge();
      candidates.push(candidate);
    }
    return { candidates };
  }

  assertMember(device) {
    if (!this.bindings().some(row => row.binding?.device === device)) {
      throw Object.assign(new Error('这台设备还没有加入这个 mousecrew 的家。'), { statusCode: 409 });
    }
  }

  start(request) {
    this.assertMember(request.device);
    const jobs = this.ledger.all();
    if (jobs.some(job => job.state === 'running' && (request.direction === 'to_member'
      ? job.direction === 'to_home' && job.mode === 'overwrite' && job.target === request.workspace
      : request.mode === 'overwrite' && job.direction === 'to_member' && job.workspace === request.target))) {
      throw Object.assign(new Error('这个家本机工作区正在另一笔拷贝里，等它做完。'), { statusCode: 409 });
    }
    const held = jobs.find(job => job.state === 'running' && job.direction === request.direction
      && (request.direction === 'to_member' ? job.workspace === request.workspace && job.device === request.device : job.mouse === request.mouse));
    if (held) {
      if (['direction', 'workspace', 'device', 'mode', 'target', ...(request.direction === 'to_home' ? ['mouse'] : [])]
        .some(key => held[key] !== request[key])) {
        throw Object.assign(new Error('这只鼠已经有另一笔拷贝在进行，等它做完。'), { statusCode: 409 });
      }
      this.kick(held.id);
      return MouseCopyLedger.visible(held);
    }
    const job = this.ledger.create(request);
    this.kick(job.id);
    return MouseCopyLedger.visible(job);
  }

  read(id) {
    const job = this.ledger.read(id);
    return job && MouseCopyLedger.visible(job);
  }

  kick(id) {
    if (this.running.has(id) || this.controller.signal.aborted) return;
    const work = Promise.resolve().then(() => this.run(id)).catch(() => {
      this.say('warn', '拷工作区的补做记录写不了，原数据和记录保留，请修复后重启后台。');
    }).finally(() => this.running.delete(id));
    this.running.set(id, work);
  }

  async checked(job) {
    const source = await this.members.workspace(job.device, job.mouse);
    const displayName = this.plan.check(job, source);
    if (job.mode === 'overwrite' && this.ledger.all().some(row => row.id !== job.id
      && row.direction === 'to_home' && row.state === 'running' && row.mode === 'overwrite' && row.target === job.target && row.step !== 'check')) {
      throw MouseCopyPlan.failure('target_busy');
    }
    const locks = job.mode === 'overwrite' ? this.sessions.lock(job.target) : [];
    try {
      job = this.ledger.update(job.id, { source, displayName, sessions: this.sessions.snapshot(locks),
        workspaceId: job.mode === 'overwrite' ? job.target : randomUUID(), step: 'register' });
      return { job, locks };
    } catch (error) { this.sessions.release(locks); throw error; }
  }

  async push(job) {
    if (!job.commandId) job = this.ledger.update(job.id, { commandId: this.members.issue(job.device, 'mouse-copy-push', { mouse: job.mouse }) });
    const result = await this.members.result(job.commandId, this.controller.signal);
    if (!Number.isInteger(result?.conflicts) || !Number.isInteger(result?.issues)) {
      throw MouseCopyMembers.failure('invalid_member', '那台电脑没有回文件同步的份数。');
    }
    if (result.conflicts) throw MouseCopyMembers.failure('files_conflict', `有 ${result.conflicts} 份文件两边都改过，请先处理冲突。`);
    if (result.issues) throw MouseCopyMembers.failure('files_unavailable', `有 ${result.issues} 份文件暂时读写不了，请修复后再拷。`);
    return this.ledger.update(job.id, { step: 'create' });
  }

  create(job) {
    if (job.mode === 'overwrite') return this.ledger.update(job.id, { step: 'adopt' });
    if (!this.rosterStore.workspaces.some(space => space.id === job.workspaceId)) {
      if (!job.directory) job = this.ledger.update(job.id, { directory: this.creator.directory(this.config.workspaceRoot, job.mouse) });
      const settings = { id: job.workspaceId, displayName: job.displayName, workDir: job.directory,
        companion: job.source.companion, ...(job.source.conversationRelay ? { conversationRelay: job.source.conversationRelay } : {}) };
      if (job.mode === 'new') settings.homeIdentity = job.source.homeIdentity;
      this.creator.commitEmpty(settings, this.config.workspaceRoot);
    }
    return this.ledger.update(job.id, { step: job.mode === 'keep_both' ? 'sync' : 'adopt' });
  }

  adopt(job, locks, homeDevice) {
    if (job.mode === 'overwrite') {
      const claim = this.adoption.propose(job.workspaceId, job.source.homeIdentity, job.source.homeIdentity.name || job.source.displayName);
      this.adoption.validate(claim, 'bad_target');
      this.adoption.apply({ direction: 'to_home', workspaceId: job.workspaceId, homeIdentity: job.source.homeIdentity,
        homeDevice, snapshots: job.sessions, retiredAt: job.retiredAt }, locks, claim,
        () => this.origins.change(job.mouse, job.workspaceId, job.device));
    } else this.origins.change(job.mouse, job.workspaceId, job.device);
    return this.ledger.update(job.id, { step: 'sync' });
  }

  async sync(job) {
    const signal = this.controller.signal;
    if (job.mode === 'keep_both') return this.homeFilesSync.copyFiles(job.workspaceId, job.mouse, signal);
    return this.homeFilesSync.copySync(job.workspaceId, signal);
  }

  async run(id) {
    let job = this.ledger.read(id), locks = [];
    if (job.direction === 'to_member') return this.toMember.run(id);
    try {
      if (job.step === 'check') ({ job, locks } = await this.checked(job));
      else if (job.mode === 'overwrite' && job.step !== 'sync') locks = this.sessions.lock(job.target);
      this.controller.signal.throwIfAborted();
      if (job.step === 'register') {
        this.bodies.registerOrigin(job.mouse, job.device);
        job = this.ledger.update(id, { step: 'push' });
      }
      if (job.step === 'push') job = await this.push(job);
      this.controller.signal.throwIfAborted();
      if (job.step === 'create') job = this.create(job);
      if (job.step === 'adopt') {
        const { homeDevice } = await this.files.list(job.mouse);
        this.controller.signal.throwIfAborted();
        job = this.adopt(job, locks, homeDevice);
      }
      if (job.step === 'sync') {
        const result = await this.sync(job);
        if (result.total || result.issues.length) throw MouseCopyMembers.failure('files_unavailable', '家本机仍有文件冲突或读写问题，记录保留，修好后重启后台继续。');
        this.ledger.update(id, { state: 'done', step: 'done', error: null });
      }
    } catch (error) {
      if (this.controller.signal.aborted) return;
      const retry = !error.code || ['create', 'adopt', 'sync'].includes(this.ledger.read(id).step);
      this.ledger.update(id, { state: retry ? 'running' : 'failed', error: {
        code: error.code || 'copy_unavailable', message: error.statusCode ? error.message : '拷贝暂时读写不了，记录保留，修好后重启后台继续。' } });
    } finally { this.sessions.release(locks); }
  }
}

module.exports = MouseCopy;
