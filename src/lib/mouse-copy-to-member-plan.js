'use strict';

const MouseBodies = require('./mouse-bodies');
const MouseCopyPlan = require('./mouse-copy-plan');
const WorkspaceCreate = require('./workspace-create');
const { homeIdentityValid } = require('./identity');
const { deriveWorkspaceIdentity, takenHomeIdentityNames } = require('./home-identity');
const { isCompanionWorkspace, conversationRelay } = require('./workspace-validation');
const Rejection = require('./mouse-copy-to-member-error');

class MouseCopyToMemberPlan {
  constructor({ bodies, bindings, rosterStore, adoption, ledger }) {
    Object.assign(this, { bodies, bindings, rosterStore, adoption, ledger });
  }

  source(id) {
    return this.rosterStore.workspaces.find(space => space.id === id);
  }

  sourceError(source, device, list) {
    if (!source || source.mouse || source.bridged) return 'bad_source';
    const mouse = source.homeIdentity?.id;
    const record = mouse ? this.bodies.registration(mouse) : null;
    if (record && (record.origin.device !== null || record.origin.workspaceId !== source.id)) return 'other_origin';
    if (mouse && this.bindings().some(row => row.binding?.entries.some(entry => entry.mouse === mouse)
      && !record?.devices.some(body => body.device === row.binding.device))) return 'other_origin';
    if (record?.devices.some(body => body.device === device) && list.workspaces.some(space => space.homeIdentity?.id === mouse)) return 'already_body';
    return null;
  }

  clashes(source, list) {
    return list.workspaces.filter(space => MouseBodies.sameName(space.displayName, source.displayName)
      || (source.homeIdentity && space.homeIdentity?.id === source.homeIdentity.id));
  }

  candidate(source, device, list) {
    const code = typeof list.workspaceRoot !== 'boolean' ? 'member_outdated' : this.sourceError(source, device, list);
    const clashes = this.clashes(source, list);
    return { workspaceId: source.id, mouse: source.homeIdentity?.id || null, displayName: source.displayName,
      companion: isCompanionWorkspace(source), state: code === 'already_body' ? 'there' : code ? 'blocked' : clashes.length ? 'clash' : 'new',
      clashes: clashes.map(space => ({ workspaceId: space.workspaceId, displayName: space.displayName })),
      reason: code ? new Rejection(code).message : null };
  }

  registeredNames(taken) {
    let cursor;
    do {
      const page = this.bodies.list({ limit: 200, ...(cursor ? { cursor } : {}) });
      for (const record of page.mice) taken.add(record.mouse);
      cursor = page.nextCursor;
    } while (cursor);
  }

  identity(source, mode, list) {
    if (mode !== 'keep_both' && source.homeIdentity) return structuredClone(source.homeIdentity);
    const chosen = this.ledger.all().find(job => job.direction === 'to_member' && job.workspace === source.id
      && job.mode !== 'keep_both' && job.state === 'running' && job.source?.homeIdentity);
    if (mode !== 'keep_both' && chosen) return chosen.source.homeIdentity;
    const taken = takenHomeIdentityNames([...this.rosterStore.workspaces,
      ...list.workspaces.map(space => ({ homeIdentity: space.homeIdentity }))], this.rosterStore.roster);
    for (const row of this.bindings()) for (const entry of row.binding?.entries || []) {
      for (const name of [entry.id, entry.mouse, entry.mouseName, ...(entry.aliases || []), ...(entry.mouseAliases || [])].filter(Boolean)) taken.add(name);
    }
    for (const job of this.ledger.all()) if (job.mouse) taken.add(job.mouse);
    this.registeredNames(taken);
    const derived = deriveWorkspaceIdentity(source, taken);
    return mode === 'keep_both' ? { id: derived.id, aliases: [] } : derived;
  }

  target(job, list) {
    const target = list.workspaces.find(space => space.workspaceId === job.target);
    if (!target || target.locked) throw new Rejection('bad_target');
    const record = target.homeIdentity ? this.bodies.registration(target.homeIdentity.id) : null;
    if (record && (record.origin.device === job.device || record.devices.some(body => body.device === job.device))) {
      throw new Rejection('bad_target');
    }
    return target;
  }

  check(job, list) {
    if (typeof list.workspaceRoot !== 'boolean') throw new Rejection('member_outdated');
    const source = this.source(job.workspace);
    const code = this.sourceError(source, job.device, list);
    if (code) throw new Rejection(code);
    if (job.mode === 'new' && this.clashes(source, list).length) throw new Rejection('name_taken');
    if (job.mode === 'overwrite') this.target(job, list);
    else if (!list.workspaceRoot) throw new Rejection('no_workspace_root');
    const homeIdentity = this.identity(source, job.mode, list);
    if (!homeIdentityValid(homeIdentity)) throw new Rejection('bad_source');
    if (job.mode === 'new' && this.clashes({ ...source, homeIdentity }, list).length) throw new Rejection('name_taken');
    if (job.mode !== 'keep_both' && !source.homeIdentity) {
      this.adoption.validate(this.adoption.propose(source.id, homeIdentity, source.displayName), 'bad_source');
    }
    const displayName = job.mode === 'keep_both' ? MouseCopyPlan.availableName(source.displayName, list.workspaces)
      : MouseCopyPlan.shorten(source.displayName, WorkspaceCreate.MAX_DISPLAY_NAME_LENGTH);
    return { workspaceId: source.id, homeIdentity, displayName, companion: isCompanionWorkspace(source), conversationRelay: conversationRelay(source) };
  }
}

module.exports = MouseCopyToMemberPlan;
