'use strict';

// home-roster.js — the roster every home channel reads: one entry per window
// that can receive group mail. A window keeps its own delivery address, while
// every row names its mouse from the workspace's one identity.
//
// The fields a window derives the same way (name/kind/thread/collected/window)
// come from roster-row.js, shared with the App group roster — one derivation,
// never two. What qualifies (local + home identity) and the two ids stay here.

const { rosterRow } = require('./roster-row');

module.exports = function homeRoster(windows) {
  const roster = [];
  for (const window of windows) {
    const identity = window.homeIdentity;
    const mouse = window.workspaceIdentity?.id;
    if (!identity?.id || !mouse || window.transport !== 'local') continue;
    roster.push({
      id: identity.id,
      mouse,
      ...rosterRow(window, identity.id),
    });
  }
  return roster;
};
