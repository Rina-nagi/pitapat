'use strict';

const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const assert = require('node:assert/strict');
const { setTimeout: delay } = require('node:timers/promises');
const { AgentManager } = require('../../src/lib/agent-manager');
const { normalizeAgent } = require('../../src/config');
const { createLoginService } = require('../../src/lib/claude-login-runtime');
const ACP = require('../../src/lib/acp-providers');
const ExecutableLocator = require('../../src/lib/ExecutableLocator');
const { ScopedTokenRegistry } = require('../../src/lib/require-token');
const homeEnvironment = require('./acp-home-env.cjs');
const { createWindowsCommand, createWindowsProcessTracker, normalCommandTimeoutMs } = require('../windows-fake-command');

async function until(read, accept, timeout = normalCommandTimeoutMs(5000)) {
  const deadline = Date.now() + timeout;
  for (;;) {
    const value = await read();
    if (accept(value)) return value;
    if (Date.now() >= deadline) assert.fail('ACP effort fixture did not reach the expected state');
    await delay(10);
  }
}

function rig(t, provider, settings = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'acp-effort-'));
  const bin = path.join(root, 'bin 中文 with space'); fs.mkdirSync(bin);
  const control = path.join(root, 'control.json'), log = path.join(root, 'calls.jsonl');
  fs.writeFileSync(control, JSON.stringify(settings));
  const { login: Owner, description } = ACP[provider];
  const source = `#!${process.execPath}\nconst fs=require('node:fs');
process.env.HOME=${JSON.stringify(root)};process.env.USERPROFILE=${JSON.stringify(root)};
process.env.ACP_FIXTURE_CONTROL=${JSON.stringify(control)};process.env.ACP_FIXTURE_LOG=${JSON.stringify(log)};
if(process.argv[2]==='whoami') console.log(JSON.stringify({provider:'fixture'}));
else if(process.argv[2]==='models') console.log('legacy-id\\tLegacy model');
else require(${JSON.stringify(path.join(__dirname, 'fake-acp-agent.js'))});\n`;
  const command = process.platform === 'win32' ? createWindowsCommand(bin, description.command, source) : path.join(bin, description.command);
  if (process.platform !== 'win32') fs.writeFileSync(command, source, { mode: 0o700 });
  const tracker = createWindowsProcessTracker(t, command);
  const manager = new AgentManager([], { dataDir: root, scopedTokens: new ScopedTokenRegistry(), acpQuotas: { kiro: { get: async () => null } } });
  const owners = [];
  let connection = null;
  function openService() {
    const owner = new Owner({ description: { id: provider, ...description }, dataDir: root,
      locator: new ExecutableLocator(description.command, { env: { PATH: bin }, homeDir: root, cwd: root }),
      modelsTimeoutMs: normalCommandTimeoutMs(3000) });
    owners.push(owner);
    return createLoginService({
      pi: { async listProviders() { return { pi: { available: false }, providers: [] }; } },
      claudeLogin: { async provider() { return { id: 'claude', name: 'Claude', loggedIn: false }; } },
      claudeAccountsDir: path.join(root, 'claude-accounts'), acpLogins: { [provider]: owner }, manager, connection: () => connection,
    });
  }
  const login = openService();
  const readLog = () => fs.existsSync(log) ? fs.readFileSync(log, 'utf8').trim().split('\n').filter(Boolean).map(line => JSON.parse(line)) : [];
  const update = patch => fs.writeFileSync(control, JSON.stringify({ ...JSON.parse(fs.readFileSync(control, 'utf8')), ...patch }));
  t.after(async () => {
    await tracker.wait(async () => { await Promise.all(owners.map(owner => owner.destroy())); await manager.destroyAll(); });
    fs.rmSync(root, { recursive: true, force: true });
  });
  async function start({ model = 'model-a', effort, id = `window-${manager.list().length}`, resume, command: executable = command } = {}) {
    const cfg = normalizeAgent({ id, transport: 'local', runner: 'acp', workDir: root, ...(effort !== undefined ? { effort } : {}),
      acp: { provider, model, command: executable, env: homeEnvironment(root) } });
    manager.add(cfg);
    const runtime = manager.runtime(id), flows = [];
    runtime.on('flow', flow => flows.push(flow));
    if (resume) runtime.adoptSession(resume, 'fixture', 'acp');
    runtime.start();
    await until(() => runtime.state, value => value === 'idle');
    return { runtime, flows, cfg };
  }
  return { root, bin, command, control, source, login, manager, openService, readLog, update, start, until,
    connect(value) { connection = value; } };
}

module.exports = { rig, until };
