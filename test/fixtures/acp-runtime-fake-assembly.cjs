'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { registerHooks } = require('node:module');
const { pathToFileURL } = require('node:url');
const { EventEmitter } = require('node:events');
const root = path.join(__dirname, '../..');
const kit = path.join(root, 'kit/acp-providers.mjs');
const backend = path.join(root, 'src/lib/acp-providers.js');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'acp-runtime-assembly-'));
try {
  const description = { name: 'Bramble', command: 'bramble-cli', args: ['pipe', '--separate'], neverArgs: ['--trust'],
    loginArgs: ['sign-in'], env: { BRAMBLE_UPDATE: 'off' }, modelAtSpawn: false, reportsQuota: false,
    capabilities: { directImages: false, interjectMode: 'none' }, billing: 'none', efforts: [] };
  const kitFile = path.join(tmp, 'families.mjs'), backendFile = path.join(tmp, 'families.cjs');
  fs.writeFileSync(kitFile, `export const ACP_PROVIDERS = { bramble: ${JSON.stringify(description)} };`);
  fs.writeFileSync(backendFile, `const description = ${JSON.stringify(description)};
module.exports = { bramble: { description, login: class {}, runtime: {
  prepare: () => ({args: [], tailArgs: []}), translate: () => null, permission: () => ({}), toolName: () => null,
  silent: [], quotaProfile: () => ({identity:null,billing:'unknown',reportsQuota:false}),
} } };`);
  registerHooks({ resolve(specifier, context, next) {
    const resolved = next(specifier, context);
    if (resolved.url === pathToFileURL(kit).href) return { url: pathToFileURL(kitFile).href, shortCircuit: true };
    if (resolved.url === pathToFileURL(backend).href) return { url: pathToFileURL(backendFile).href, shortCircuit: true };
    return resolved;
  } });
  const Runner = require(path.join(root, 'src/lib/runners/acp'));
  const cfg = { runner: 'acp', id: 'bramble', workDir: tmp, permissions: 'never', acp: { provider: 'bramble', env: {} } };
  const runner = new Runner(cfg, { childEnvironment: env => env, createMcpConfig: () => ({ acp: () => [] }) });
  assert.deepEqual(runner.buildSpawnArgs(null, false, {}, {}), { command: 'bramble-cli', args: ['pipe', '--separate', '--trust'], env: { BRAMBLE_UPDATE: 'off' } });
  const proc = new EventEmitter(), sent = [];
  proc.stdin = { writable: true, write: text => sent.push(JSON.parse(text)) };
  runner.initialize(proc);
  runner.translate({ id: sent.at(-1).id, result: {} });
  const blocked = runner.translate({ id: sent.at(-1).id, error: { code: -32000, message: 'login' } });
  assert.equal(blocked[0].message, 'Bramble 没登录：在终端里跑 bramble-cli sign-in，登好以后把这只窗口停了再开');
  runner.currentSessionId = 'session'; runner.write(proc, 'hold');
  const approval = runner.translate({ method: 'session/request_permission', id: 'bramble:req', params: { toolCall: {rawInput:{}}, options: [] } })[0];
  assert.equal(approval.tool, 'Bramble'); assert.equal(approval.instantAllow, false);
  runner.translate({ method: '_kiro.dev/metadata', params: { meteringUsage: [{value:88,unit:'credit'}] } });
  assert.equal(runner.takeCredits(), null);
  assert.equal(require(path.join(root, 'src/lib/runners/acp-window')).modelFailure(cfg).label, 'Bramble / 默认模型');
  proc.emit('close', 0);
  console.log('OK');
} finally { fs.rmSync(tmp, { recursive: true, force: true }); }
