'use strict';

const fs = require('node:fs');
const path = require('node:path');
const AcpProbe = require('../../kit/AcpProbe');
const { ACP_PROVIDERS } = require('../../kit/acp-providers.mjs');
const { atomicWrite } = require('./atomic-file');
const probeEnvironment = require('../../kit/acpProbeEnvironment');
const runCommand = require('./run-command');
const modelsFromCatalog = require('./acp-kiro-catalog');

async function queryKiroModels({ command, models, directory, timeoutMs, signal }) {
  if (!models) {
    const result = await runCommand(command, ['chat', '--list-models', '--format', 'json'], { timeout: timeoutMs, signal, env: probeEnvironment(ACP_PROVIDERS.kiro.env) });
    models = modelsFromCatalog(result.stdout);
  }
  if (!models.length) return [];
  const agentDirectory = path.join(directory, '.kiro', 'agents'), cwd = path.join(directory, 'empty');
  fs.mkdirSync(agentDirectory, { recursive: true, mode: 0o700 });
  fs.mkdirSync(cwd, { recursive: true, mode: 0o700 });
  const name = 'mousecrew-model-catalog';
  atomicWrite(fs, path.join(agentDirectory, `${name}.json`), `${JSON.stringify({ name, description: 'Model catalog', prompt: '', tools: [], allowedTools: [], hooks: {} })}\n`);
  return AcpProbe.run({ command, args: [...ACP_PROVIDERS.kiro.args, '--model', models[0].id, '--agent', name], cwd: directory,
    env: probeEnvironment(ACP_PROVIDERS.kiro.env), timeoutMs, signal }, async rpc => {
    await rpc.request('initialize', { protocolVersion: 1, clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false } });
    const first = rpc.next('_kiro.dev/metadata', params => !!params?.reasoning);
    const session = await rpc.request('session/new', { cwd, mcpServers: [] });
    const result = [];
    for (const model of models) {
      let metadata = first;
      if (result.length) {
        metadata = rpc.next('_kiro.dev/metadata', params => !!params?.reasoning);
        await rpc.request('session/set_model', { sessionId: session.sessionId, modelId: model.id });
      }
      const reported = await metadata;
      const levels = reported?.reasoning?.effortLevels;
      if (levels !== undefined && !Array.isArray(levels)) throw new Error('Kiro model query returned invalid effort levels.');
      result.push({ ...model, thinkingLevels: levels || [] });
    }
    return result;
  });
}

module.exports = queryKiroModels;
