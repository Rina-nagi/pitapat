'use strict';

const { applyHomeIdentityClaim } = require('./home-identity');

class MouseCopyAdoption {
  constructor({ rosterStore, manager, validateConfig, homeFilesSync }, sessions) {
    Object.assign(this, { rosterStore, manager, validateConfig, homeFilesSync, sessions });
  }

  propose(workspaceId, homeIdentity, mouseName) {
    return applyHomeIdentityClaim({ roster: this.rosterStore.roster, workspaces: this.rosterStore.workspaces,
      workspaceId, homeIdentity, mouseName });
  }

  validate(claim, code) {
    const previous = new Set(this.validateConfig(this.rosterStore.roster, this.rosterStore.workspaces).errors);
    if (claim.errors.length
      || this.validateConfig(claim.nextRoster, claim.nextWorkspaces).errors.some(error => !previous.has(error))) {
      throw Object.assign(new Error('认领这个身份会让工作区名册冲突，名册没有改。'), { code, statusCode: 409 });
    }
  }

  commit(workspaceId, claim) {
    this.rosterStore.commitRoster(claim.nextRoster, claim.nextWorkspaces, agents => {
      for (const agent of agents.filter(agent => agent.workspace === workspaceId)) {
        if (!this.manager.updateConfig(agent.id, agent, false)) throw new Error('window disappeared');
      }
    });
  }

  claim(workspaceId, homeIdentity) {
    const source = this.rosterStore.workspaces.find(space => space.id === workspaceId);
    if (!source || source.mouse || source.bridged || (source.homeIdentity && source.homeIdentity.id !== homeIdentity.id)) {
      throw Object.assign(new Error('来源工作区已改变，不能认领这个身份。'), { code: 'bad_source', statusCode: 409 });
    }
    if (source.homeIdentity?.id === homeIdentity.id) return;
    const claim = this.propose(workspaceId, homeIdentity, source.displayName);
    this.validate(claim, 'bad_source');
    this.commit(workspaceId, claim);
  }

  apply({ direction, workspaceId, homeIdentity, homeDevice, snapshots, retiredAt }, locks, claim, afterClaim) {
    const resuming = direction === 'to_member';
    if (!resuming || !this.homeFilesSync.preparedFor(workspaceId, homeIdentity.id, homeDevice)) {
      this.homeFilesSync.prepareOverwrite(workspaceId, homeIdentity.id, homeDevice);
    }
    if (!resuming || this.rosterStore.workspaces.find(space => space.id === workspaceId).homeIdentity?.id !== homeIdentity.id) {
      this.commit(workspaceId, claim);
    }
    afterClaim?.();
    this.sessions.reset(locks, snapshots, retiredAt);
  }
}

module.exports = MouseCopyAdoption;
