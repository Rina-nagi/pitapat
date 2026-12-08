'use strict';

function workspaceHookMatch(entry, brand, platform) {
  if (!brand.events.includes(entry.event)) return 'never';
  if (brand.platforms.includes(platform)) return 'not_on_platform';
  const matcher = entry.matcher;
  if (['PreToolUse', 'PostToolUse'].includes(entry.event) && matcher && matcher !== '*' && brand.toolNames !== null) {
    const pattern = new RegExp(`^(?:${matcher})$`);
    if (!brand.toolNames.some(name => pattern.test(name)) && !(brand.mcp && matcher.includes('mcp__'))) return 'never';
  }
  return entry.event === 'PostToolUse' && !brand.postToolUseContext ? 'runs_no_context' : 'runs';
}

module.exports = workspaceHookMatch;
