'use strict';

// side-capacity.js — per-workspace side-window capacity: how many are awake
// (plus the ones being resumed), and the workspace's limit. One fact, one
// place — side-window's open/resume gate and its workspaceState read it.

const { uncollectedWindows } = require('./uncollected-windows');

const DEFAULT_SIDE_LIMIT = 3;

function sideLimitFor(workspace) {
  return Number.isSafeInteger(workspace?.sideLimit) ? workspace.sideLimit : DEFAULT_SIDE_LIMIT;
}

function isSideRow(raw) {
  return raw && raw.side && typeof raw.side === 'object';
}

function awakeSides(roster, workspaceId) {
  return uncollectedWindows(roster || []).filter((agent) => isSideRow(agent) && agent.workspace === workspaceId);
}

// One capacity fact, per workspace: awake sides plus ids being resumed into it.
function capacityTaken(roster, resuming, sideCfg, workspaceId) {
  const taken = new Set(awakeSides(roster, workspaceId).map((agent) => agent.id));
  for (const id of resuming) {
    const cfg = sideCfg(id);
    if (cfg && cfg.workspace === workspaceId) taken.add(id);
  }
  return taken.size;
}

module.exports = { sideLimitFor, isSideRow, capacityTaken };
