'use strict';

// roster-row.js — one window becomes one roster row, in both rosters. The home
// bridge's roster (homeRoster.js, 外面的线) and the App group's roster
// (appRoster here) share the fields a window derives the same way; what
// differs — which windows qualify, the id, the mouse — lives with each roster.

function rosterRow(window, fallbackName = window.id) {
  const side = window.side;
  const mouse = window.workspaceIdentity;
  return {
    name: window.displayName || fallbackName,
    kind: side ? 'side' : 'main',
    thread: side?.parentThread ?? null,
    collected: side?.collected === true,
    window: window.id,
    ...(mouse?.id ? {
      mouseName: mouse.name || mouse.id,
      mouseAliases: (mouse.aliases || []).filter(name => typeof name === 'string' && name),
    } : {}),
  };
}

/** The App group roster: every window is addressable by its window id —
 *  transport does not matter, and the mouse is the workspace. */
function appRoster(windows) {
  const roster = [];
  for (const window of windows) {
    roster.push({
      id: window.id,
      mouse: window.workspace ?? window.workspaceIdentity?.id ?? null,
      ...rosterRow(window),
    });
  }
  return roster;
}

/**
 * Resolve an `id`-or-exact-`name` list against a roster. Ids win first; an
 * exact display-name match resolves only when it names exactly one row.
 */
function resolveRecipients(roster, wanted, {
  windowIdOf = () => null, workspaceIdOf = () => null, windowForWorkspace = () => null,
} = {}) {
  const unknown = [];
  const emptyWorkspaces = [];
  // A Map, not an object literal: display names are external input, and a
  // name like '__proto__' must stay a real entry — on a plain object it would
  // set the prototype and read back as "no conflicts".
  const ambiguous = new Map();
  const ids = [];
  for (const item of wanted) {
    if (roster.some(row => row.id === item)) { ids.push(item); continue; }
    const matches = roster.filter(row => row.name === item);
    if (matches.length > 1) ambiguous.set(item, matches.map(row => row.id));
    else if (matches.length === 1) ids.push(matches[0].id);
    else {
      const exactWindow = windowIdOf(item);
      const workspaceId = exactWindow ? null : workspaceIdOf(item);
      const windowId = exactWindow || (workspaceId && windowForWorkspace(workspaceId));
      if (windowId) ids.push(windowId);
      else {
        unknown.push(item);
        if (workspaceId) emptyWorkspaces.push(item);
      }
    }
  }
  return { ids, unknown, ambiguous, emptyWorkspaces };
}

/** The roster rows an error report lists — enough to name a different pick. */
function recipientChoices(roster) {
  return roster.filter(row => !row.collected).map(row => ({
    id: row.id, name: row.name, kind: row.kind, thread: row.thread,
  }));
}

module.exports = { rosterRow, appRoster, resolveRecipients, recipientChoices };
