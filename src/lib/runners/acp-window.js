'use strict';

const { ACP_PROVIDERS } = require('../../../kit/acp-providers.mjs');

module.exports = Object.freeze({
  keys: ['acp'],
  request(brain, { login }) {
    return { acp: { provider: brain.provider, ...(brain.model ? { model: brain.model } : {}), ...login.acpWindowStartup(brain.provider) } };
  },
  row(source) {
    return source.acp === undefined ? {} : { acp: { ...source.acp } };
  },
  brain(row) {
    return { runner: 'acp', provider: row.acp?.provider || null, model: row.acp?.model || null };
  },
  seat(row) {
    return { acp: { provider: row.acp.provider, model: row.acp.model } };
  },
  modelPatch(row, model) {
    return { acp: { ...row.acp, model } };
  },
  modelFailure(row) {
    return { key: [row.runner, row.acp.provider, row.acp.model],
      label: `${ACP_PROVIDERS[row.acp.provider].name} / ${row.acp.model || '默认模型'}`, truncated: 'stopReason: max_tokens' };
  },
  restore(row) {
    return { acp: { provider: row.acp.provider, model: row.acp.model,
      ...(row.acp.command !== undefined ? { command: row.acp.command } : {}) } };
  },
});
