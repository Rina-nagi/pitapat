'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { once } = require('node:events');
const { AgentManager } = require('../src/lib/agent-manager');
const McpConfig = require('../src/lib/McpConfig');
const { normalizeAgent } = require('../src/config');
const { createExternalMcp } = require('../src/lib/external-mcp-mount');
const { createWindowsCommand, createWindowsProcessTracker } = require('./windows-fake-command');
const { PI_APPROVAL_POLICY } = require('../src/lib/pi-approval-policy');
const { fixture, call, addCommand, KEY, FIXTURE } = require('./fixtures/external-mcp-harness.cjs');

for (const [provider, cli] of [['kiro', 'fake-acp-agent.js'], ['antigravity', 'fake-antigravity-acp.js']]) {
  test(`${provider} 真窗口：session/new 和 session/load 都带中转及进程令牌，能聊、不提前起外面`, async t => {
    const h = await fixture(t);
    await addCommand(h, { args: ['-e', 'setInterval(() => {}, 1000)'] });
    const outside = 'https://outside-fixture.example/mcp';
    await call(h, 'POST', '/api/mcp/external', {
      name: 'remote', type: 'url', url: outside, headers: { Authorization: KEY }, workspaceId: 'desk',
    });
    const home = path.join(h.root, 'cli-home');
    fs.mkdirSync(home);
    const wire = path.join(h.root, 'wire.jsonl');
    const source = path.join(__dirname, 'fixtures', cli);
    let command;
    if (process.platform === 'win32') command = createWindowsCommand(h.root, 'fake-acp', `require(${JSON.stringify(source)});`);
    else {
      command = path.join(h.root, 'fake-acp');
      fs.writeFileSync(command, `#!/usr/bin/env node\nrequire(${JSON.stringify(source)});\n`, { mode: 0o700 });
    }
    Object.assign(h.cfg, normalizeAgent({
      ...h.cfg, runner: 'acp', permissions: 'ask',
      acp: { provider, command, env: { HOME: home, USERPROFILE: home, ACP_FIXTURE_LOG: wire } },
      idleTimeoutMs: 60000,
    }, [], { browserMcp: null }));
    const children = [];
    const tracking = createWindowsProcessTracker(t, command);
    const manager = new AgentManager([h.cfg], {
      dataDir: h.root, scopedTokens: h.scopedTokens, logbook: null,
      acpQuotas: { kiro: { get: async () => null } },
      spawn: (...args) => {
        const child = spawn(...args);
        children.push(child);
        return tracking.track(child, 'external MCP fake ACP window');
      },
    });
    const external = createExternalMcp({
      config: { tokenFile: path.join(h.root, 'auth.json'), crewMcp: { url: `${h.base}/mcp/crew` } },
      manager, scopedTokens: h.scopedTokens, requireToken: () => {},
    });
    manager.deps.createMcpConfig = external.createMcpConfig;
    h.cleanups.push(async () => {
      const waits = children.filter(child => child.exitCode === null && child.signalCode === null).map(child => once(child, 'close'));
      await tracking.wait(() => manager.destroyAll());
      await Promise.all(waits);
      await external.hub.close();
    });
    const rt = manager.runtime(h.cfg.id);
    assert.equal((await rt.send('WORD-FOR-LOAD')).text, 'WORD-FOR-LOAD');
    const newToken = rt._processAccess.token;
    const closed = once(children.at(-1), 'close');
    rt.stop();
    await closed;
    assert.equal((await rt.send('remember')).text, 'WORD-FOR-LOAD');
    const loadToken = rt._processAccess.token;
    assert.notEqual(loadToken, newToken);
    assert.equal(h.hub.records.size, 0, '拼配置和开窗不去连外面');
    const incoming = fs.readFileSync(wire, 'utf8').trim().split('\n').map(JSON.parse)
      .filter(row => row.direction === 'in').map(row => row.value);
    for (const [method, token] of [['session/new', newToken], ['session/load', loadToken]]) {
      const request = incoming.find(row => row.method === method);
      assert.ok(request, method);
      const servers = request.params.mcpServers;
      assert.deepEqual(servers.map(server => server.name).sort(), ['fake', 'remote']);
      for (const server of servers) {
        assert.match(server.url, new RegExp(`^${h.base}/mcp/ext/`));
        const headers = Object.fromEntries(server.headers.map(header => [header.name, header.value]));
        assert.equal(headers['X-Mousecrew-Agent'], h.cfg.id);
        assert.equal(headers.Authorization, `Bearer ${token}`);
      }
      const text = JSON.stringify(request);
      for (const secret of [KEY, outside, FIXTURE, process.execPath]) assert.equal(text.includes(secret), false);
    }
    assert.equal(Object.hasOwn(PI_APPROVAL_POLICY.safeMcpTools, 'fake'), false);
  });
}

test('pi 问模式：外部工具走真实审批扩展，App 安全工具正对照不弹', async t => {
  const h = await fixture(t);
  const mcp = new McpConfig({
    ...h.cfg, claudeHome: path.join(h.root, 'claude'), localMcp: false, kimiCu: false,
    todoMcp: { url: `${h.base}/mcp/todo` },
  }, {
    processAccess: { token: h.token, configDirectory: path.join(h.root, 'pi-mcp') },
    externalMcp: [{ name: 'weather', url: `${h.base}/mcp/ext/weather` }],
  }).pi();
  const hooks = new Map();
  const events = new Map();
  const extension = require('../kit/pi/approval');
  const adapter = '/fixture/mcp-adapter.js';
  const policy = {
    ...PI_APPROVAL_POLICY, mcpServers: mcp.serverNames, appMcpServers: mcp.appServerNames, mcpExtension: adapter,
  };
  assert.equal(policy.appMcpServers.includes('weather'), false, '外部名字不进 pi 免问名单');
  let cards = 0;
  extension({
    registerFlag() {}, on: (name, handler) => hooks.set(name, handler),
    getFlag: () => JSON.stringify(policy),
    getAllTools: () => [{ name: 'mcp', sourceInfo: { source: 'extension', path: adapter } }],
    events: { on: (name, handler) => events.set(name, handler) },
  });
  events.get('pi-mcp-adapter/status/v1')({ version: 1, servers: policy.mcpServers.map(name => ({ name })) });
  const ctx = { ui: { select: async () => { cards++; return 'Deny'; } } };
  const allowed = await hooks.get('tool_call')({ toolName: 'mcp', input: { server: 'mousecrew_todo', tool: 'todo_list', args: {} } }, ctx);
  assert.equal(allowed, undefined);
  assert.equal(cards, 0);
  const refused = await hooks.get('tool_call')({ toolName: 'mcp', input: { server: 'weather', tool: 'echo', args: {} } }, ctx);
  assert.equal(cards, 1);
  assert.equal(refused.block, true);
});
