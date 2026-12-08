'use strict';

// turn-recipients.js — the recipients a window picked for the group turn it is
// currently answering. Keyed by a per-turn token that dispatchLocal mints and
// agent-runtime carries on job.opts, so a reply posts with exactly the set the
// mouse chose on that turn — never one a later turn overwrote, and never
// leaking into a turn that asked for nothing. Memory only: a backend restart
// has no turns in flight, so there is nothing to persist.
//
// One instance per dispatcher, held inside createDispatcher. A module-level
// Map would hide the coupling between dispatch.js and the group route and let
// two dispatchers in one process (tests) share selections.

function createTurnRecipients() {
  const selections = new Map(); // turn token -> Set<window id> | null

  function open(token) {
    if (token && !selections.has(token)) selections.set(token, null);
  }

  function active(token) {
    return selections.has(token);
  }

  /** Replace this turn's selection wholesale. False when the turn is gone. */
  function select(token, ids) {
    if (!selections.has(token)) return false;
    selections.set(token, new Set(ids));
    return true;
  }

  /** Read the selection and close the turn — the reply is about to post. */
  function take(token) {
    const picked = selections.get(token);
    selections.delete(token);
    return picked ? [...picked] : null;
  }

  /** Close the turn without a selection — stale, errored, or interrupted. */
  function clear(token) {
    selections.delete(token);
  }

  return { open, active, select, take, clear };
}

module.exports = { createTurnRecipients };
