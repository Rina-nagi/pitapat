'use strict';

// group-recipients.js — the single rule for "who receives a group message".
// A non-empty string array `to` names the recipients explicitly and replaces
// mention parsing entirely; anything else hands the message back to the
// caller's own mention logic. dispatch.js (local + remote windows) and
// sidecar-core.js (terminal windows) both call this — there is no second copy.

function deliverToTargets(to, senderId) {
  if (!Array.isArray(to) || !to.length) return null;
  const strings = to.filter(id => typeof id === 'string' && id);
  if (!strings.length) return null;
  // A list with at least one string decides by itself — including after the
  // sender is dropped. Picking only yourself means "deliver to nobody": the
  // text's @s stay display-only, never a fallback.
  return { ids: [...new Set(strings.filter(id => id !== senderId))] };
}

// Which windows a message @-mentions, and whether each was addressed as a
// window or as a mouse — the field a shell home stores on the row, which
// bridged members read back instead of re-parsing the text with different
// names. One copy for both the dispatch pass (a reply's one-hop wakes) and
// the group routes (chat/post), so the stored field and the actual wakes
// share this computation. Deps arrive as params; this file
// never requires dispatch.js or the routes.
function mentionDetails({ identity, manager, activity = () => ({}) }, content, sender, to = null) {
  const senderId = identity.normalizeAgentId(sender);
  const explicit = to ? deliverToTargets(to, senderId) : null;
  if (explicit) {
    const targets = [...new Set(explicit.ids.map(id => identity.recipientIdOf(id, manager, null, senderId))
      .filter(id => id && id !== senderId))];
    return { targets, meta: targets.map(id => ({ id, mouseTarget: false })) };
  }
  const resolved = new Map();
  const targets = identity.computeMentionTargets(content, sender, activity(), [], manager, (name, id) => {
    if (!resolved.has(id)) resolved.set(id, []);
    resolved.get(id).push(name);
  });
  const meta = targets.map(id => {
    const cfg = manager?.get(id);
    const mouseNames = new Set([cfg?.workspaceIdentity?.id, cfg?.workspaceIdentity?.name,
      ...(cfg?.workspaceIdentity?.aliases || []),
      ...(cfg?.workspace ? [cfg.workspace, cfg.mouseName, identity.displayNames?.[cfg.workspace]] : [])].filter(Boolean)
      .map(name => name.toLowerCase()));
    const windowNames = new Set([cfg?.id, cfg?.displayName, ...(cfg?.aliases || []), cfg?.homeIdentity?.id,
      cfg?.homeIdentity?.name, ...(cfg?.homeIdentity?.aliases || [])].filter(Boolean)
      .map(name => name.toLowerCase()));
    const windowTarget = resolved.get(id).some(name => windowNames.has(name) && !mouseNames.has(name));
    return { id, mouseTarget: !windowTarget };
  });
  return { targets, meta };
}

module.exports = { deliverToTargets, mentionDetails };
