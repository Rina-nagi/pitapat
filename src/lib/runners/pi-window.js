'use strict';

// The part of a window row that belongs to a pi brain: which keys are its own, where the
// provider and the model live, and how to build them from a request body, from another
// window row, or from a workspace brain. What each brain can do is ../runner-capabilities.

const path = require('node:path');
const expandTilde = require('../expand-tilde');

module.exports = Object.freeze({
  // The brain's own top-level keys in a window row; picking another brain replaces them.
  keys: ['pi'],
  request(brain, { login }) {
    return { pi: { provider: brain.provider, model: brain.model, ...login.piWindowStartup() } };
  },
  // `inherited` says the source is an existing window row being carried over (a side
  // window's template); a request body is never inherited, so its extras are reset the
  // way they always were.
  row(source, { workDir, id, inherited }) {
    if (!source.pi) return {};
    return {
      pi: {
        provider: source.pi.provider,
        model: source.pi.model,
        ...(id ? { sessionDir: path.join(expandTilde(workDir), '.mousecrew', 'sessions', id) } : {}),
        extensions: inherited ? (source.pi.extensions || []) : [],
        args: inherited ? (source.pi.args || []) : [],
        ...(source.pi.command !== undefined ? { command: source.pi.command } : {}),
        ...(source.pi.env !== undefined ? { env: source.pi.env } : {}),
      },
    };
  },
  brain(row) {
    return { runner: 'pi', provider: row.pi?.provider || null, model: row.pi?.model || null };
  },
  seat(row) {
    return {
      pi: { sessionDir: row.pi.sessionDir, provider: row.pi.provider, model: row.pi.model },
    };
  },
  modelPatch(row, model) {
    return { pi: { ...row.pi, model } };
  },
  modelFailure(row) {
    return { key: [row.runner, row.pi.provider, row.pi.model],
      label: `${row.pi.provider} / ${row.pi.model}`, truncated: 'stopReason: length' };
  },
  restore(row) {
    return { pi: { provider: row.pi.provider, model: row.pi.model } };
  },
});