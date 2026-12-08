'use strict';

function selectHooks(manifest, event) {
  const query = event.tool_name ?? event.source ?? '';
  return manifest.supported.filter(entry => {
    if (entry.event !== event.hook_event_name) return false;
    return !entry.matcher || entry.matcher === '*' || new RegExp(`^(?:${entry.matcher})$`).test(query);
  }).map(entry => entry.hook);
}

module.exports = selectHooks;
