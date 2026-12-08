'use strict';

// The part of a window row that belongs to a claude brain: which keys are its own, where
// the model and the account live, and how to build them from a request body, from another
// window row, or from a workspace brain. What each brain can do is ../runner-capabilities.

const path = require('node:path');

module.exports = Object.freeze({
  // The brain's own top-level keys in a window row; picking another brain replaces them.
  keys: ['claudeHome', 'cliCommand'],
  request(brain, { claudeAccountsDir }) {
    return {
      model: brain.model,
      ...(brain.account ? { claudeHome: path.join(claudeAccountsDir, brain.account) } : {}),
    };
  },
  row(source) {
    return {
      ...(source.claudeHome !== undefined ? { claudeHome: path.resolve(source.claudeHome) } : {}),
      ...(source.cliCommand !== undefined ? { cliCommand: source.cliCommand } : {}),
    };
  },
  brain(row) {
    return {
      runner: 'claude',
      provider: 'claude',
      model: row.model || null,
      ...(row.claudeHome ? { account: path.basename(row.claudeHome) } : {}),
    };
  },
  seat(row) {
    return { claudeHome: row.claudeHome, claudeHomeExplicit: row.claudeHomeExplicit };
  },
  modelPatch() { return {}; },
  modelFailure(row, runner) {
    return { key: [row.runner, row.model], label: `Claude / ${row.model || runner?.mainModel || '默认模型'}`,
      truncated: 'stop_reason: max_tokens' };
  },
  restore(row, { defaultClaudeHome }) {
    const explicit = row.claudeHomeExplicit
      && path.resolve(row.claudeHome) !== path.resolve(defaultClaudeHome());
    return { ...(explicit ? { claudeHome: row.claudeHome } : {}),
      ...(row.cliCommand ? { cliCommand: row.cliCommand } : {}) };
  },
});