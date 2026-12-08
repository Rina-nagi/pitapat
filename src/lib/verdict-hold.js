'use strict';

// Only the model's own safety verdicts count; a quota hold says nothing about the work.
const VERDICT_REASONS = new Set(['cybersecurity', 'session_rejected']);

function heldByVerdict(hold) {
  return VERDICT_REASONS.has(hold?.reason);
}

module.exports = { heldByVerdict };
