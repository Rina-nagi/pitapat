'use strict';

function validWindow(row) {
  const value = row && row.contextWindow;
  return Number.isSafeInteger(value) && value > 0 ? value : null;
}

// modelUsage accumulates over the whole session, so a subagent on another
// model adds its own row; the main model's row is picked by the name
// system/init reported (Claude Code uses the same key in both places).
function reportedWindow(modelUsage, model) {
  if (!modelUsage || typeof modelUsage !== 'object') return null;
  const own = model && Object.hasOwn(modelUsage, model) ? validWindow(modelUsage[model]) : null;
  if (own !== null) return own;
  const windows = Object.values(modelUsage).map(validWindow).filter(value => value !== null);
  return windows.length === 1 ? windows[0] : null;
}

function finalContextSignal(modelUsage, { tokens, model, fallback, sessionBytes }) {
  return {
    type: 'context',
    tokens,
    window: reportedWindow(modelUsage, model) ?? (Number.isFinite(fallback) ? fallback : null),
    sessionBytes,
    final: true,
  };
}

module.exports = { finalContextSignal };
