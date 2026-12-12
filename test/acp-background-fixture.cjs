'use strict';

const fs = require('node:fs');
const path = require('node:path');
const assert = require('node:assert/strict');
const { setTimeout: delay } = require('node:timers/promises');
const { boot } = require('./routes-helpers.cjs');
const { normalizeAgent } = require('../src/config');
const { AgentManager } = require('../src/lib/agent-manager');
const { shellQuote } = require('./shell-quote');
const { createWindowsProcessTracker } = require('./windows-fake-command');
const createFixtureCommand = require('./fixture-command.cjs');
const { temporaryRoot, removeTempRoot } = require('./server-cli-fixture.cjs');
const cleanupBackgroundLedger = require('../kit/core/background/cleanup');
const acpHomeEnv = require('./fixtures/acp-home-env.cjs');
const backgroundPaths = require('../kit/core/background/backgroundPaths');
const BackgroundLedger = require('../kit/core/background/ledger');

class AcpBackgroundFixture {
  static async until(read, label, timeout = 15000) {
    const deadline = Date.now() + timeout;
    do {
      const value = read();
      if (value) return value;
      await delay(10);
    } while (Date.now() < deadline);
    assert.fail(`waiting for ${label}`);
  }

  static readPid(file) {
    if (!fs.existsSync(file)) return null;
    const text = fs.readFileSync(file, 'utf8');
    return text ? JSON.parse(text).pid : null;
  }

  static prepare(t, { permissions = 'never', provider = 'kiro', count = 1, side } = {}) {
    const { root: parentRoot, home } = temporaryRoot(t);
    const root = path.join(parentRoot, "acp background O'Reilly 工作区");
    fs.mkdirSync(root);
    const control = path.join(root, 'control.json'), wire = path.join(root, 'wire.jsonl');
    fs.writeFileSync(control, JSON.stringify({ backgroundTools: true }));
    const fixture = path.join(__dirname, 'fixtures/fake-acp-agent.js');
    const command = createFixtureCommand(root, 'kiro-cli', fixture);
    const agents = Array.from({ length: count }, (_, index) => {
      const workDir = path.join(root, `work-${index}`);
      fs.mkdirSync(workDir);
      return normalizeAgent({ id: `window-${index}`, runner: 'acp', transport: 'local', workDir,
        permissions, localMcp: false, kimiCu: false, idleTimeoutMs: 120000, turnIdleMs: 60000, turnHardMs: 120000,
        ...(side ? { workspace: 'background-workspace', side } : {}),
        acp: { provider, command, env: { ...acpHomeEnv(home), ACP_FIXTURE_CONTROL: control, ACP_FIXTURE_LOG: wire,
          ACP_FIXTURE_BACKGROUND_CLIENT: path.join(__dirname, 'fixtures/acp-background-client.cjs') } },
      });
    });
    return { parentRoot, root, home, control, wire, agents, tracker: createWindowsProcessTracker(t, command) };
  }

  static async setup(t, options) {
    const { parentRoot, root, home, control, wire, agents, tracker } = this.prepare(t, options);
    const quotaSources = { kiro: { get: async () => null } };
    const createRuntime = AgentManager.prototype.runtime;
    t.mock.method(AgentManager.prototype, 'runtime', function (id) {
      this.deps.acpQuotas = quotaSources;
      return createRuntime.call(this, id);
    });
    const workspaces = options?.side ? [{ id: 'background-workspace', displayName: '后台副窗', workDir: root }] : [];
    const { call: httpCall, ...h } = await boot(t, agents, { crewMcp: true }, { agents, workspaces });
    for (const cfg of h.ctx.manager.list()) cfg.crewMcp = { url: h.base + '/mcp/crew' };
    const runtimes = agents.map(agent => h.ctx.manager.runtime(agent.id));
    t.after(async () => {
      await tracker.wait(async () => {
        await h.close();
        await Promise.all(runtimes.map(runtime => runtime.runner.waitForBackground()));
        const stops = [];
        for (const runtime of runtimes) {
          cleanupBackgroundLedger(backgroundPaths(runtime.cfg.workDir, runtime.cfg.id).ledgerPath,
            undefined, closing => stops.push(closing));
        }
        await Promise.all(stops);
      });
      removeTempRoot(parentRoot);
    });
    const r = new AcpBackgroundFixture();
    Object.assign(r, h, { httpCall, root, home, control, wire, runtimes, runtime: runtimes[0] });
    r.runtime.start();
    await this.until(() => r.runtime.runner.currentSessionId, 'real ACP ready');
    return r;
  }

  rows() {
    return fs.existsSync(this.wire) ? fs.readFileSync(this.wire, 'utf8').split('\n').filter(Boolean).map(JSON.parse) : [];
  }

  configure(value) { fs.writeFileSync(this.control, JSON.stringify({ backgroundTools: true, ...value })); }

  send(name, args, runtime = this.runtime) {
    const promise = runtime.send('background:' + JSON.stringify({ name, arguments: args }), { source: 'human', caller: 'dm' });
    promise.catch(() => {});
    return promise;
  }

  async client(runtime = this.runtime) {
    const { Client } = require('@modelcontextprotocol/sdk/client/index.js');
    const { StreamableHTTPClientTransport } = require('@modelcontextprotocol/sdk/client/streamableHttp.js');
    const client = new Client({ name: 'authorized-ACP-fixture', version: '1.0.0' });
    await client.connect(new StreamableHTTPClientTransport(new URL(this.base + '/mcp/background'), {
      requestInit: { headers: { Authorization: `Bearer ${runtime.runner.token}`, 'X-Mousecrew-Agent': runtime.cfg.id } },
    }));
    return client;
  }

  async call(name, args, runtime = this.runtime) {
    const before = this.rows().filter(row => row.kind === 'background-result').length;
    await this.send(name, args, runtime);
    const rows = this.rows().filter(row => row.kind === 'background-result');
    assert.equal(rows.length, before + 1, JSON.stringify({
      errors: this.rows().filter(row => row.kind === 'background-error').map(row => row.message),
      actualPrompt: this.prompts().at(-1)?.value.params.prompt,
    }));
    return rows.at(-1).result;
  }

  decode(result) {
    assert.notEqual(result.isError, true, result.content?.[0]?.text);
    return JSON.parse(result.content[0].text);
  }

  command(name, source) {
    const file = path.join(this.root, `${name}.cjs`);
    fs.writeFileSync(file, source);
    return `${shellQuote(process.execPath.replaceAll('\\', '/'))} ${shellQuote(file.replaceAll('\\', '/'))}`;
  }

  detachedPipe(pidFile) {
    const descendant = `require('node:fs').writeFileSync(${JSON.stringify(pidFile)},JSON.stringify({pid:process.pid}));setTimeout(()=>{},25000);`;
    return this.command('detached-pipe', `require('node:child_process').spawn(process.execPath,['-e',${JSON.stringify(descendant)}],{detached:true,stdio:['ignore',1,2]}).unref();setInterval(()=>{},1000);`);
  }

  paths(runtime = this.runtime) { return backgroundPaths(runtime.cfg.workDir, runtime.cfg.id); }
  ledger(runtime = this.runtime) { return new BackgroundLedger(this.paths(runtime).ledgerPath).read(); }
  prompts() { return this.rows().filter(row => row.direction === 'in' && row.value.method === 'session/prompt'); }
}

module.exports = AcpBackgroundFixture;
