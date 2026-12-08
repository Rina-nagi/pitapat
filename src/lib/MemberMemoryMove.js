'use strict';

const dmLivesAtHome = require('./dm-lives-at-home');
const { fail } = require('../../kit/core/memory/MemoryMoveTransfer');

class MemberMemoryMove {
  constructor({ manager, homeBridge, memory }) {
    Object.assign(this, { manager, homeBridge, repository: memory.repository });
  }

  windows() {
    const seen = new Set();
    return this.manager.list().filter(window => {
      if (!dmLivesAtHome(this.homeBridge?.config?.kind, window) || !window.workspace || seen.has(window.workspace)) return false;
      seen.add(window.workspace);
      return true;
    });
  }

  scope(id) {
    const window = this.manager.get(id);
    if (!dmLivesAtHome(this.homeBridge?.config?.kind, window)) fail('not_a_home_window');
    if (!window.workspace) fail('no_workspace');
    return { partition: '', workspaceId: window.workspace };
  }

  manifest(id) {
    const window = this.manager.get(id);
    return { windowId: id, homeWindowId: window?.homeIdentity?.id,
      name: window?.displayName || id, ...this.repository.moveManifest(this.scope(id)) };
  }

  page(id, after) {
    return this.repository.movePage(this.scope(id), after);
  }

  commit(id, expected) {
    return this.repository.moveAway(this.scope(id), expected);
  }
}

module.exports = MemberMemoryMove;
