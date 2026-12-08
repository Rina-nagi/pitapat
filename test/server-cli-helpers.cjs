// 这几份测试共用的帮手；一条测试正文都别放这里。
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const { spawn, spawnSync } = require('node:child_process');
require('./clean-caller-env');

const ROOT = path.join(__dirname, '..');
const SERVER_CLI = path.join(ROOT, 'bin', 'mousecrew-server.js');
const SERVER_ENTRY = path.join(ROOT, 'src', 'server.js');
const CLIENT_CLI = path.join(ROOT, 'bin', 'mousecrew.js');
const {
  START_FAILURE_MAX_BYTES, failureFile, writeStartFailure,
} = require('../src/lib/start-failure');
const parseStartFailure = require('../desktop/main/startFailure');
const assertPrivateFile = require('./assert-private-file');
const fixture = require('./server-cli-fixture.cjs');

const { cleanEnv, temporaryRoot, collect, endServer, waitFor, waitForStartup, notReady, runToExit, startServer, writeConfig } = fixture;
const perms = require('./permission-fixture');

function runAppToExit(home, configFile, agentsFile) {
  return runToExit(home, [], { MOUSECREW_CONFIG: configFile, MOUSECREW_AGENTS: agentsFile }, undefined,
    { entry: SERVER_ENTRY, cwd: path.dirname(configFile) });
}

const validAgent = { id: 'worker', transport: 'local', workDir: '/tmp/worker' };

const configFailureCases = [
  ['telegram path configured empty', { telegramFile: '' }, { agents: [validAgent] }, null, 'unknown'],
  ['pi runner missing config', {}, { agents: [{ ...validAgent, runner: 'pi' }] }, null, 'config_invalid'],
  ['config file permission', {}, { agents: [validAgent] }, 'unreadable_config', 'config_invalid'],
  ['home bridge invalid JSON', {}, { agents: [validAgent] }, '{', 'config_invalid'],
  ['home bridge unknown field', {}, { agents: [validAgent] }, '{"extra":true}', 'config_invalid'],
  ['project config invalid', { projects: {} }, { agents: [validAgent] }, null, 'config_invalid'],
  ['delivery quiet time invalid', { delivery: { draftQuietMs: 0 } }, { agents: [validAgent] }, null, 'unknown'],
  ['mobile directory empty', { mobileDir: '' }, { agents: [validAgent] }, null, 'unknown'],
  ['agent id missing', {}, { agents: [{ transport: 'local', workDir: '/tmp/worker' }] }, null, 'unknown'],
  ['token file wrong type', { tokenFile: 5 }, { agents: [validAgent] }, null, 'unknown'],
];

// 一条里先后起两份后台（独立、App），各自最多等 runToExit 的 20 秒；慢机器上起一份后台就要十几秒
const configFailureTestOptions = { timeout: 60_000 };

function configFailureTestName(row) {
  return `real standalone and App config failures share one classification: ${row[0]}`;
}

async function assertConfigFailure(row, t) {
  const [name, configPatch, agents, homeBridge, expected] = row;
  const { root, home } = temporaryRoot(t);
  const dataDir = path.join(root, name.replaceAll(' ', '-'));
  const configFile = path.join(dataDir, 'config.json');
  const agentsFile = path.join(dataDir, 'agents.json');
  writeConfig(dataDir, {
    host: '127.0.0.1', port: 0, tokenFile: path.join(dataDir, 'auth.json'), ...configPatch,
  });
  fs.writeFileSync(agentsFile, `${JSON.stringify(agents, null, 2)}\n`);
  if (homeBridge && homeBridge !== 'unreadable_config') {
    const bridgeDir = path.join(dataDir, 'data');
    fs.mkdirSync(bridgeDir);
    fs.writeFileSync(path.join(bridgeDir, 'home-bridge.json'), homeBridge);
  }
  if (homeBridge === 'unreadable_config') perms.restrict(configFile, 0o000);

  try {
    const standaloneResult = await runToExit(home, ['run', '--data-dir', dataDir]);
    const appResult = await runAppToExit(home, configFile, agentsFile);
    assert.equal(standaloneResult.code, 1, standaloneResult.stderr);
    assert.equal(appResult.code, 1, appResult.stderr);
    const source = fs.readFileSync(failureFile(dataDir), 'utf8');
    const record = JSON.parse(source);
    const standalone = parseStartFailure(source);
    assert.equal(appResult.stderr.includes(record.message), true, appResult.stderr);
    assert.equal(standalone.kind, expected, `${name} standalone: ${record.message}`);
    assert.equal(parseStartFailure.classify(appResult.stderr), expected, `${name} App: ${appResult.stderr}`);
  } finally {
    if (homeBridge === 'unreadable_config') perms.allow(configFile, 0o600);
  }
}

module.exports = {
  CLIENT_CLI,
  ROOT,
  SERVER_CLI,
  SERVER_ENTRY,
  START_FAILURE_MAX_BYTES,
  assert,
  assertPrivateFile,
  cleanEnv,
  collect,
  endServer,
  failureFile,
  notReady,
  waitForStartup,
  fs,
  http,
  parseStartFailure,
  path,
  perms,
  runAppToExit,
  runToExit,
  spawn,
  spawnSync,
  startServer,
  temporaryRoot,
  assertConfigFailure,
  configFailureCases,
  configFailureTestName,
  configFailureTestOptions,
  test,
  waitFor,
  writeConfig,
  writeStartFailure,
};
