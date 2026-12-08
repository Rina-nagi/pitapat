'use strict';

// workspace-empty-notices.js — when a group message @s a workspace that has
// no window at all, post the "no windows yet" notice for each such workspace.
// Split out of dispatch.js to keep that file under the line budget; the
// behavior (which workspaces qualify, the exact text) is unchanged.

const { mentionsIn, groupMentionUniverse } = require('./mentions');

function createEmptyWorkspaceNotices({ manager, identity, config, hub }) {
  const listedAgents = () => (typeof manager.list === 'function'
    ? manager.list()
    : (manager.registry ? [...manager.registry.values()] : []));

  return function postEmptyWorkspaceNotices(content) {
    const occupied = new Set(listedAgents().map((agent) => agent.workspace).filter(Boolean));
    const mentioned = new Set(mentionsIn(content, groupMentionUniverse(identity, config.workspaces)));
    for (const workspace of config.workspaces || []) {
      if (occupied.has(workspace.id)) continue;
      const names = [workspace.id, workspace.displayName, workspace.homeIdentity?.id,
        workspace.homeIdentity?.name, ...(workspace.homeIdentity?.aliases || [])]
        .filter(Boolean).map(name => name.toLowerCase());
      if (!names.some(name => mentioned.has(name))) continue;
      hub.post({
        role: 'system', sender: 'system', extraMeta: { mentions: [] },
        content: `The ${workspace.displayName} workspace does not have any windows yet.`,
      });
    }
  };
}

module.exports = { createEmptyWorkspaceNotices };
