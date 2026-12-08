// mentions.js — resolve "@someone" mentions in a message to roster names.
// Every "@" counts: the longest name matching right after it wins, so
// "@饭团 · 压缩和换窗" addresses that window only and no longer wakes "饭团".

function mentionsIn(content, names, { caseSensitive = false } = {}) {
  const body = String(content == null ? '' : content);
  const entries = [];
  for (const name of names) {
    const text = String(name == null ? '' : name);
    if (!text) continue;
    entries.push({ text, key: caseSensitive ? text : text.toLowerCase() });
  }
  entries.sort((left, right) => right.text.length - left.text.length);

  const scan = caseSensitive ? body : body.toLowerCase();
  const hits = new Set();
  const result = [];
  let at = scan.indexOf('@');
  while (at !== -1) {
    const rest = scan.slice(at + 1);
    const hit = entries.find((entry) => rest.startsWith(entry.key));
    if (hit && !hits.has(hit.key)) {
      hits.add(hit.key);
      result.push(hit.key);
    }
    at = scan.indexOf('@', at + 1);
  }
  return result;
}

// The one shared answer to "who can be @'d in this group": every roster name
// plus every workspace display name. Callers that deliver (dispatch, the sidecar,
// the empty-workspace notice) all resolve against this universe first and only
// then pick their own recipients out of it.
function groupMentionUniverse(identity, workspaces) {
  const universe = [...identity.names];
  for (const workspace of workspaces || []) universe.push(workspace.displayName);
  return universe;
}

module.exports = { mentionsIn, groupMentionUniverse };
