'use strict';

const fs = require('node:fs');
const path = require('node:path');
const AcpProbe = require('../../kit/AcpProbe');
const { ACP_PROVIDERS } = require('../../kit/acp-providers.mjs');
const probeEnvironment = require('../../kit/acpProbeEnvironment');

function option(result, category) {
  return result?.configOptions?.find(item => item.category === category);
}

async function queryAntigravityModels({ command, directory, timeoutMs, signal }) {
  const cwd = path.join(directory, 'empty');
  fs.mkdirSync(cwd, { recursive: true, mode: 0o700 });
  return AcpProbe.run({ command, args: [...ACP_PROVIDERS.antigravity.args], cwd,
    env: probeEnvironment(ACP_PROVIDERS.antigravity.env), timeoutMs, signal }, async rpc => {
    await rpc.request('initialize', { protocolVersion: 1, clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false } });
    const session = await rpc.request('session/new', { cwd, mcpServers: [] });
    const offered = option(session, 'model')?.options;
    if (!Array.isArray(offered) || !offered.length) throw new Error('Antigravity session returned no model options.');
    const models = [];
    for (const item of offered) {
      const configured = option(session, 'model').currentValue === item.value ? session
        : await rpc.request('session/set_config_option', { sessionId: session.sessionId, configId: option(session, 'model').id, value: item.value });
      const levels = option(configured, 'thought_level')?.options;
      if (levels !== undefined && !Array.isArray(levels)) throw new Error('Antigravity session returned invalid effort options.');
      models.push({ id: item.value, name: item.name || item.value, thinkingLevels: (levels || []).map(level => level.value), contextWindow: null });
    }
    return models;
  });
}

module.exports = queryAntigravityModels;
