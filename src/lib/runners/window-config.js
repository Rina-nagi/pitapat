'use strict';

// The part of a window row (one line of agents.json) that belongs to its brain. Each brain
// says its own in its own file (claude-window.js, pi-window.js, exec-window.js), attached
// to its class in the one "name → implementation" registry; this file only dispatches, so
// no brain name appears here. What each brain can do is ../runner-capabilities.

const { capabilitiesFor, runnerOf } = require('./index');

function windowOf(name) {
  return runnerOf(name).window;
}

// The window-row keys that belong to this brain; choosing another brain replaces them.
function windowConfigKeys(name) {
  return [...windowOf(name).keys];
}

// This brain's part of a window row, built from a request body or another window row.
// `inherited` marks the source as an existing row carried over, not a request.
function windowRowFor(name, { body, workDir, id, inherited }) {
  const source = body || {};
  return {
    ...windowOf(name).row(source, { workDir, id, inherited }),
    ...(capabilitiesFor(name).wakeItems && source.wakeItems !== undefined
      ? { wakeItems: source.wakeItems } : {}),
  };
}

// This brain's part of a POST body, built from a workspace brain.
function windowRequestFor(name, brain, context) {
  return windowOf(name).request(brain, context);
}

// The brain a window row is running, as order-brain and /seat describe it.
function brainOfRow(cfg) {
  return windowOf(cfg.runner).brain(cfg);
}

// The extra /seat fields this brain reports (the field names never change).
function seatOfWindow(cfg) {
  return {
    ...windowOf(cfg.runner).seat(cfg),
    ...(capabilitiesFor(cfg.runner).wakeItems ? { wakeItems: cfg.wakeItems } : {}),
  };
}

// The window-row keys to patch when a setting writes a new model.
function modelPatch(name, cfg, model) {
  return windowOf(name).modelPatch(cfg, model);
}

function windowModelFailure(cfg, runner) {
  return windowOf(cfg.runner).modelFailure(cfg, runner);
}

function windowRestoreConfig(cfg, context) {
  return windowOf(cfg.runner).restore(cfg, context);
}

module.exports = {
  brainOfRow, modelPatch, seatOfWindow, windowConfigKeys, windowRequestFor, windowRowFor,
  windowModelFailure, windowRestoreConfig,
};