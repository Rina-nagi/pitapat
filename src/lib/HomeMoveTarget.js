'use strict';

const MachineIdentity = require('./machine-identity');
const conversationScope = require('../../kit/core/conversationArchive/conversationScope');

class HomeMoveTarget {
  constructor({ manager, directory }) {
    this.manager = manager;
    this.identity = directory ? new MachineIdentity({ directory }) : null;
  }

  local(device) {
    return typeof device === 'string' && !!device && this.identity !== null && this.identity.read() === device;
  }

  window(device, id) {
    const cfg = this.manager.get(id);
    if (cfg?.bridged) return cfg.bridgedDevice === device ? cfg : null;
    return this.local(device) ? cfg : null;
  }

  workspace(device, workspaceId) {
    const windows = this.manager.list();
    const remote = windows.find(cfg => cfg.bridged && cfg.bridgedDevice === device
      && conversationScope(cfg)?.workspaceId === workspaceId);
    if (remote) return remote;
    return this.local(device) ? windows.find(cfg => !cfg.bridged
      && (cfg.workspaceIdentity?.id ?? cfg.workspace) === workspaceId && conversationScope(cfg)?.partition === '') : undefined;
  }
}

module.exports = HomeMoveTarget;
