'use strict';

const TOOL_KEYS = new Set(['type', 'id', 'name', 'status', 'display', 'durationMs']);

function retainTurnText(original) {
  let metadata;
  try { metadata = JSON.parse(original); } catch { return original; }
  const items = metadata?.turn?.items;
  if (!Array.isArray(items)) return original;
  let changed = false;
  const retained = [];
  for (const item of items) {
    if (item?.type === 'thought') {
      changed = true;
      continue;
    }
    if (item?.type !== 'tool') {
      retained.push(item);
      continue;
    }
    const entries = Object.entries(item);
    const kept = entries.filter(([key]) => TOOL_KEYS.has(key));
    if (kept.length !== entries.length) changed = true;
    retained.push(Object.fromEntries(kept));
  }
  if (!changed) return original;
  metadata.turn.items = retained;
  return JSON.stringify(metadata);
}

module.exports = { retainTurnText };
