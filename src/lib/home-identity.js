'use strict';

// home-identity.js — a workspace's home identity. Claimed by hand through the
// settings route, or derived automatically when the home is another mousecrew
// backend. The claim math (name fill, the addressless main window's copy, the
// roster write) lives here once; every caller goes through it.

const { validateAgents } = require('../config');
const { homeIdentityValid, mouseNameOf, isCompanionWorkspace } = require('./identity');
const { mainHomeIdentityFor, rederivedHomeIdentity } = require('./side-window');
const { withWorkspaceMouseName } = require('./mouse-name');

const HOME_ID = /^[a-z][a-z0-9_-]{0,63}$/;

/**
 * The roster/workspaces pair with one workspace's home-identity claim applied.
 * Window addresses derived from the identity being replaced are re-derived from
 * the new one (`renamed` lists them); any other address is left as it is.
 * `errors` is non-empty when the claim would hand one window's address to another.
 */
function applyHomeIdentityClaim({ roster: current, workspaces, workspaceId, homeIdentity, mouseName }) {
  const previous = workspaces.find(item => item.id === workspaceId)?.homeIdentity;
  const named = homeIdentity && !homeIdentity.name
    ? { ...homeIdentity, name: previous?.name || mouseName }
    : homeIdentity;
  const renamed = [];
  const roster = current.map(agent => {
    const next = agent.workspace === workspaceId && rederivedHomeIdentity(agent, previous, named);
    if (!next) return agent;
    if (next.id !== agent.homeIdentity.id) renamed.push({ windowId: agent.id, from: agent.homeIdentity.id, to: next.id });
    return { ...agent, homeIdentity: next };
  });
  const mains = roster.filter(agent => agent.workspace === workspaceId && !agent.side);
  const addressless = named && mains.length === 1 && !mains[0].homeIdentity ? mains[0].id : null;
  const nextWorkspaces = workspaces.map(item => (item.id !== workspaceId ? item
    : named ? withWorkspaceMouseName({ ...item, homeIdentity: named }, named.name)
      : { ...item, homeIdentity: named }));
  const assigned = mains.filter(agent => agent.homeIdentity);
  const eligible = named && (mains.length === 1
    || isCompanionWorkspace(workspaces.find(item => item.id === workspaceId)));
  const nextRoster = roster.map(agent => {
    if (!eligible || !mains.includes(agent) || agent.homeIdentity) return agent;
    const next = { ...agent, homeIdentity: mainHomeIdentityFor(named, agent.id, assigned) };
    assigned.push(next);
    return next;
  });
  // A window may not take an address another window held before this claim, even
  // one that window gives up in the same claim: what the home still holds for that
  // address would be handed to the new holder.
  const held = new Map(current.filter(agent => agent.homeIdentity).map(agent => [agent.homeIdentity.id, agent.id]));
  const errors = nextRoster
    .filter(agent => agent.homeIdentity && (held.get(agent.homeIdentity.id) ?? agent.id) !== agent.id)
    .map(({ id, homeIdentity: { id: address } }) =>
      `window "${id}": homeIdentity "${address}" is the address window "${held.get(address)}" held before this claim`);
  return { named, addressless, nextRoster, nextWorkspaces, renamed, errors };
}

/**
 * Once a claim is on disk: home messages still queued for a renamed window's
 * old address follow it, every rename of the claim at once. A queue that will
 * not write keeps them held (one log line); the claim itself already stands.
 * Returns the claimed identity.
 */
function settleHomeIdentityClaim(claim, queue, say = () => {}) {
  try {
    queue?.follow(claim.renamed);
  } catch {
    say('warn', '身份认领了，但排着的话没改投成：发给旧地址的那几条照旧留着');
  }
  return claim.named;
}

// Derivation: lowercase the display name, keep [a-z0-9], fold every other run
// into one '-', trim dashes, cap at 64. Empty or not starting with a letter ⇒
// the workspace id itself when it is a valid home id, else `w` + its first 8
// hex digits (a UUID's first segment).
function deriveBaseId(workspace) {
  const fromName = String(workspace?.displayName || '').toLowerCase()
    .replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 64);
  if (/^[a-z]/.test(fromName)) return fromName;
  const id = String(workspace?.id || '');
  if (HOME_ID.test(id)) return id;
  return `w${id.toLowerCase().replace(/[^0-9a-f]/g, '').slice(0, 8)}`;
}

// The names a derived id must not collide with: every home identity (id, name,
// aliases) already claimed on this device, by workspace or by window.
function takenHomeIdentityNames(workspaces, roster) {
  const taken = new Set();
  for (const space of workspaces) {
    for (const name of [space.homeIdentity?.id, space.homeIdentity?.name,
      ...(space.homeIdentity?.aliases || [])].filter(Boolean)) taken.add(name);
  }
  for (const window of roster) {
    for (const name of [window.homeIdentity?.id,
      ...(window.homeIdentity?.aliases || [])].filter(Boolean)) taken.add(name);
  }
  return taken;
}

function deriveWorkspaceIdentity(workspace, taken) {
  const base = deriveBaseId(workspace);
  for (let n = 1; ; n += 1) {
    const suffix = n === 1 ? '' : `-${n}`;
    const id = `${base.slice(0, 64 - suffix.length)}${suffix}`;
    if (!taken.has(id)) return { id, name: mouseNameOf(workspace), aliases: [] };
  }
}

// Fill every eligible workspace with a derived identity. One commit for all of
// them; a workspace whose claim fails validation is skipped (one log line) and
// does not stop the rest. Returns the ids that got one.
function deriveMissingHomeIdentities({ rosterStore, manager, say = () => {} }) {
  let roster = rosterStore.roster.map(agent => ({ ...agent }));
  let workspaces = rosterStore.workspaces.map(item => ({ ...item }));
  const changed = new Set();
  for (const space of workspaces) {
    if (space.mouse || space.homeIdentity) continue;
    const claim = applyHomeIdentityClaim({
      roster, workspaces, workspaceId: space.id,
      homeIdentity: deriveWorkspaceIdentity(space, takenHomeIdentityNames(workspaces, roster)),
      mouseName: mouseNameOf(space),
    });
    const { errors } = validateAgents(claim.nextRoster, claim.nextWorkspaces);
    if (errors.length) {
      say('warn', `工作区 ${space.id} 派生家里身份写不进名册，这次跳过：${errors[0]}`);
      continue;
    }
    roster = claim.nextRoster;
    workspaces = claim.nextWorkspaces;
    changed.add(space.id);
  }
  if (!changed.size) return [];
  rosterStore.commitRoster(roster, workspaces, (agents) => {
    for (const agent of agents) {
      if (changed.has(agent.workspace) && !manager.updateConfig(agent.id, agent, false)) {
        throw new Error(`window disappeared: ${agent.id}`);
      }
    }
  });
  return [...changed];
}

module.exports = {
  applyHomeIdentityClaim, settleHomeIdentityClaim, deriveMissingHomeIdentities, deriveWorkspaceIdentity,
  takenHomeIdentityNames, homeIdentityValid,
};
