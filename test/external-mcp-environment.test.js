'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { once } = require('node:events');
const { Client } = require('@modelcontextprotocol/sdk/client/index.js');
const { StreamableHTTPClientTransport } = require('@modelcontextprotocol/sdk/client/streamableHttp.js');
const { AgentManager } = require('../src/lib/agent-manager');
const { normalizeAgent } = require('../src/config');
const { createWindowsCommand, createWindowsProcessTracker } = require('./windows-fake-command');
const { fixture, addCommand, KEY } = require('./fixtures/external-mcp-harness.cjs');

test('中转继承实际窗口spawn环境，撤销令牌即释放读口', async t => {
  const h = await fixture(t);
  const names = ['CONNECTION_LAYER_MARKER', 'WINDOW_ONLY', 'HOME', 'OVERRIDE_PROBE', 'MOUSECREW_TOKEN'];
  await addCommand(h, { env: {
    EXTERNAL_MCP_KEY: KEY, EXTERNAL_MCP_LOG: h.log,
    EXTERNAL_MCP_REPORT_ENV: JSON.stringify(names), OVERRIDE_PROBE: 'entry-wins',
  } });
  const report = path.join(h.root, 'window-environment.json');
  const wire = path.join(h.root, 'wire.jsonl');
  const home = path.join(h.root, 'cli-home');
  fs.mkdirSync(home);
  const source = path.join(__dirname, 'fixtures', 'fake-acp-agent.js');
  const body = `const names = ${JSON.stringify(names)};
require('node:fs').writeFileSync(${JSON.stringify(report)}, JSON.stringify({
  environment: Object.fromEntries(names.map(name => [name, process.env[name] ?? null])),
  appVariables: Object.keys(process.env).filter(name => name.toUpperCase().startsWith('MOUSECREW_')),
}), { mode: 0o600 });
require(${JSON.stringify(source)});`;
  let command;
  if (process.platform === 'win32') command = createWindowsCommand(h.root, 'fake-acp', body);
  else {
    command = path.join(h.root, 'fake-acp');
    fs.writeFileSync(command, `#!/usr/bin/env node\n${body}\n`, { mode: 0o700 });
  }
  const workspace = { id: 'desk', workDir: h.work,
    env: { CONNECTION_LAYER_MARKER: 'cfg-base', WINDOW_ONLY: 'ordinary-value', OVERRIDE_PROBE: 'window-value' },
  };
  Object.assign(h.cfg, normalizeAgent({
    ...h.cfg, runner: 'acp', permissions: 'ask', idleTimeoutMs: 60000,
    acp: { provider: 'kiro', command, env: {
      HOME: home, USERPROFILE: home, ACP_FIXTURE_LOG: wire, CONNECTION_LAYER_MARKER: 'actual-connection',
    } },
  }, [workspace], { browserMcp: null }));
  const children = [];
  const tracking = createWindowsProcessTracker(t, command);
  const manager = new AgentManager([h.cfg], {
    dataDir: h.root, scopedTokens: h.scopedTokens, logbook: null,
    acpQuotas: { kiro: { get: async () => null } },
    createMcpConfig: h.external.createMcpConfig,
    spawn: (...args) => {
      const child = spawn(...args);
      children.push(child);
      return tracking.track(child, 'external MCP environment fake ACP window');
    },
  });
  const client = new Client({ name: 'window-environment-consumer', version: '1.0.0' }, { capabilities: {} });
  h.cleanups.push(async () => {
    await client.close();
    const waits = children.filter(child => child.exitCode === null && child.signalCode === null).map(child => once(child, 'close'));
    await tracking.wait(() => manager.destroyAll());
    await Promise.all(waits);
  });
  const rt = manager.runtime(h.cfg.id);
  assert.equal((await rt.send('environment-ready')).text, 'environment-ready');
  const windowReport = JSON.parse(fs.readFileSync(report, 'utf8'));
  assert.equal(windowReport.environment.CONNECTION_LAYER_MARKER, 'actual-connection');
  assert.equal(windowReport.environment.WINDOW_ONLY, 'ordinary-value');
  assert.equal(windowReport.environment.OVERRIDE_PROBE, 'window-value');
  assert.ok(windowReport.appVariables.includes('MOUSECREW_TOKEN'));
  const request = fs.readFileSync(wire, 'utf8').trim().split('\n').map(JSON.parse)
    .find(row => row.direction === 'in' && row.value.method === 'session/new').value;
  const server = request.params.mcpServers.find(server => server.name === 'fake');
  const headers = Object.fromEntries(server.headers.map(header => [header.name, header.value]));
  const token = headers.Authorization.slice('Bearer '.length);
  assert.equal(windowReport.environment.MOUSECREW_TOKEN, token);
  await client.connect(new StreamableHTTPClientTransport(new URL(server.url), { requestInit: { headers } }));
  assert.ok((await client.listTools()).tools.length);
  const externalReport = fs.readFileSync(h.log, 'utf8').trim().split('\n').map(JSON.parse).find(row => row.kind === 'start');
  assert.equal(externalReport.environment.CONNECTION_LAYER_MARKER, windowReport.environment.CONNECTION_LAYER_MARKER);
  assert.equal(externalReport.environment.HOME, windowReport.environment.HOME);
  assert.equal(externalReport.environment.WINDOW_ONLY, windowReport.environment.WINDOW_ONLY);
  assert.equal(externalReport.environment.OVERRIDE_PROBE, 'entry-wins');
  assert.equal(externalReport.environment.MOUSECREW_TOKEN, null, '实际窗口的App令牌不能传给外部进程');
  assert.equal(h.scopedTokens.processEnvironment(token).CONNECTION_LAYER_MARKER, windowReport.environment.CONNECTION_LAYER_MARKER);
  const closed = once(children.at(-1), 'close');
  rt.stop();
  await closed;
  assert.equal(h.scopedTokens.processEnvironment(token), null);
});
