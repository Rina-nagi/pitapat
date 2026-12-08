'use strict';

const path = require('node:path');
const WorkspaceCreate = require('./workspace-create');
const MouseCopyReceiverState = require('./mouse-copy-receiver-state');
const MouseCopyAdoption = require('./mouse-copy-adoption');
const MouseCopySessions = require('./mouse-copy-sessions');
const { homeIdentityValid } = require('./identity');
const { conversationRelayPatchError } = require('./workspace-validation');
const Rejection = require('./mouse-copy-to-member-error');

class MouseCopyReceiver {
  constructor(deps) {
    Object.assign(this, deps);
    this.creator = new WorkspaceCreate(deps);
    this.sessions = new MouseCopySessions(deps.manager);
    this.adoption = new MouseCopyAdoption(deps, this.sessions);
    this.state = new MouseCopyReceiverState(path.dirname(deps.config.dbPath), deps.say);
  }

  static params(params, keys) {
    return params && typeof params === 'object' && !Array.isArray(params)
      && Object.keys(params).sort().join(',') === keys;
  }

  target(id) {
    const space = this.rosterStore.workspaces.find(item => item.id === id);
    if (!space || space.mouse || space.bridged) throw new Rejection('bad_target');
    return space;
  }

  async sync(id, signal) {
    const status = await this.homeFilesSync.copySync(id, signal);
    return { workspaceId: id, conflicts: status.total, issues: status.issues.length };
  }

  async create(params, { signal }) {
    if (!MouseCopyReceiver.params(params, 'companion,conversationRelay,displayName,homeIdentity,workspaceId')
      || typeof params.workspaceId !== 'string' || !params.workspaceId.trim() || !homeIdentityValid(params.homeIdentity)
      || !WorkspaceCreate.validDisplayName(params.displayName) || typeof params.companion !== 'boolean'
      || (params.companion ? !params.conversationRelay || conversationRelayPatchError({ companion: true }, params.conversationRelay)
        : params.conversationRelay !== null)) {
      throw Object.assign(new Error('新建拷贝工作区的参数不完整。'), { code: 'invalid_params' });
    }
    signal.throwIfAborted();
    const saved = this.state.readCreation(params.workspaceId);
    if (saved && saved.mouse !== params.homeIdentity.id) throw new Rejection('bad_target');
    const existing = this.rosterStore.workspaces.find(space => space.id === params.workspaceId);
    if (existing) {
      if (this.target(existing.id).homeIdentity?.id !== params.homeIdentity.id) throw new Rejection('bad_target');
      this.state.clearCreation(existing.id);
      return this.sync(existing.id, signal);
    }
    if (!this.config.workspaceRoot) throw new Rejection('no_workspace_root');
    if (this.rosterStore.workspaces.some(space => space.homeIdentity?.id === params.homeIdentity.id
      || require('./mouse-bodies').sameName(space.displayName, params.displayName))) throw new Rejection('name_taken');
    const directory = saved && this.creator.reusableDirectory(this.config.workspaceRoot, saved.directory) ? saved.directory
      : this.creator.reserveDirectory(this.config.workspaceRoot, params.homeIdentity.id,
        value => this.state.prepareCreation(params.workspaceId, params.homeIdentity.id, value));
    const settings = { id: params.workspaceId, displayName: params.displayName, homeIdentity: params.homeIdentity,
      companion: params.companion, ...(params.conversationRelay ? { conversationRelay: params.conversationRelay } : {}),
      workDir: this.creator.resumeEmptyDirectory(this.config.workspaceRoot, directory) };
    this.creator.commitEmpty(settings, this.config.workspaceRoot);
    this.state.clearCreation(settings.id);
    return this.sync(settings.id, signal);
  }

  async adopt(params, { signal }) {
    if (!MouseCopyReceiver.params(params, 'homeDevice,homeIdentity,retiredAt,target') || !homeIdentityValid(params.homeIdentity)
      || typeof params.target !== 'string' || !params.target.trim() || typeof params.homeDevice !== 'string' || !params.homeDevice.trim()
      || typeof params.retiredAt !== 'string' || !/^\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}\.\d{3}Z$/.test(params.retiredAt)) {
      throw Object.assign(new Error('接管拷贝工作区的参数不完整。'), { code: 'invalid_params' });
    }
    signal.throwIfAborted();
    const before = this.target(params.target);
    const saved = this.state.read(before.id);
    if (saved && saved.workDir !== before.workDir) throw new Rejection('bad_target');
    if (saved && (saved.mouse !== params.homeIdentity.id || saved.homeDevice !== params.homeDevice || saved.retiredAt !== params.retiredAt)) {
      throw new Rejection('target_busy');
    }
    if (!saved && before.homeIdentity?.id === params.homeIdentity.id
      && this.homeFilesSync.preparedFor(before.id, params.homeIdentity.id, params.homeDevice)) return this.sync(before.id, signal);
    if (before.homeIdentity?.id !== params.homeIdentity.id && await this.homeFilesSync.registered(before.id, signal)) throw new Rejection('bad_target');
    signal.throwIfAborted();
    const current = this.target(params.target);
    if (current.workDir !== before.workDir || current.homeIdentity?.id !== before.homeIdentity?.id) throw new Rejection('bad_target');
    const locks = this.sessions.lock(current.id);
    try {
      const claim = this.adoption.propose(current.id, params.homeIdentity, params.homeIdentity.name || current.displayName);
      this.adoption.validate(claim, 'bad_target');
      const record = saved || this.state.prepare(current, params, this.sessions.snapshot(locks));
      this.adoption.apply({ direction: 'to_member', workspaceId: current.id, homeIdentity: params.homeIdentity, homeDevice: params.homeDevice,
        snapshots: record.sessions, retiredAt: record.retiredAt }, locks, claim, null);
      this.state.clear(current.id);
    } finally { this.sessions.release(locks); }
    return this.sync(current.id, signal);
  }
}

module.exports = MouseCopyReceiver;
