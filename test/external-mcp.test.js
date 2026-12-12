'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const express = require('express');
const { Client } = require('@modelcontextprotocol/sdk/client/index.js');
const { StreamableHTTPClientTransport } = require('@modelcontextprotocol/sdk/client/streamableHttp.js');
const { Server } = require('@modelcontextprotocol/sdk/server/index.js');
const { StreamableHTTPServerTransport } = require('@modelcontextprotocol/sdk/server/streamableHttp.js');
const { SSEServerTransport } = require('@modelcontextprotocol/sdk/server/sse.js');
const { CallToolRequestSchema, ListToolsRequestSchema } = require('@modelcontextprotocol/sdk/types.js');
const { ScopedTokenRegistry } = require('../src/lib/require-token');
const ExternalMcpStore = require('../src/lib/ExternalMcpStore');
const { createExternalMcp, externalServersFor } = require('../src/lib/external-mcp-mount');
const connectExternalUrl = require('../src/lib/ExternalMcpUrlClient');
const { PI_APPROVAL_POLICY } = require('../src/lib/pi-approval-policy');
const CommandProcesses = require('./command-processes');

const { KEY, FIXTURE, fixture, call, addCommand, connect } = require('./fixtures/external-mcp-harness.cjs');
const posix = process.platform !== 'win32';

test('命令型外部 MCP：设置接口不回 key，窗口令牌经中转列工具、调工具', async (t) => {
  const h = await fixture(t);
  const added = await addCommand(h);
  assert.equal(added.status, 200, added.text);
  h.id = added.json.entries[0].id;
  assert.equal(added.text.includes(KEY), false);
  assert.deepEqual(added.json.entries[0].env, [
    { name: 'EXTERNAL_MCP_KEY', filled: true },
    { name: 'EXTERNAL_MCP_LOG', filled: true },
  ]);
  if (posix) assert.equal(fs.statSync(h.store.file).mode & 0o777, 0o600);
  const saved = JSON.parse(fs.readFileSync(h.store.file, 'utf8'));
  assert.equal(saved.entries[0].env.EXTERNAL_MCP_KEY, KEY);

  const { client } = await connect(h);
  const tools = await client.listTools();
  assert.deepEqual(tools.tools.map(tool => tool.name), ['echo', 'picture', 'die']);
  const result = await client.callTool({ name: 'echo', arguments: { text: 'hi' } });
  assert.deepEqual(result.content, [{ type: 'text', text: `echo:hi:${KEY}` }]);
  const picture = await client.callTool({ name: 'picture', arguments: {} });
  assert.equal(picture.content[0].type, 'image');
  await client.close();
  const calls = fs.readFileSync(h.log, 'utf8').trim().split('\n').map(JSON.parse);
  assert.equal(calls[0].kind, 'start');
  assert.equal(calls[0].cwd, h.work);
  assert.equal(calls[0].key, KEY);
  assert.deepEqual(calls.filter(row => row.kind === 'call').map(row => row.name), ['echo', 'picture']);
});
test('窗口进程退了：命令型子进程连同孙子一起收', async (t) => {
  const h = await fixture(t);
  const log = path.join(h.root, 'calls.jsonl');
  const grandchild = path.join(h.root, 'grandchild.pid');
  const added = await addCommand(h, {
    env: {
      EXTERNAL_MCP_KEY: KEY,
      EXTERNAL_MCP_LOG: log,
      EXTERNAL_MCP_GRANDCHILD: grandchild,
    },
  });
  h.id = added.json.entries[0].id;
  const { client } = await connect(h);
  await client.listTools();
  await client.close();
  await CommandProcesses.waitFor(() => fs.existsSync(grandchild), 5000);
  const rows = fs.readFileSync(log, 'utf8').trim().split('\n').map(JSON.parse);
  const childPid = rows.find(row => row.kind === 'start').pid;
  const grandchildPid = Number(fs.readFileSync(grandchild, 'utf8'));
  const alive = pid => {
    try { process.kill(pid, 0); return true; } catch (error) {
      if (error.code === 'ESRCH') return false;
      throw error;
    }
  };
  h.scopedTokens.revoke(h.token);
  await CommandProcesses.waitFor(() => !alive(childPid) && !alive(grandchildPid), 10000);
});
test('外面挂着不回：10 秒后这一项工具表空、状态记起不来', async (t) => {
  const h = await fixture(t);
  const entry = {
    id: 'slow', name: 'slow', enabled: true, workspaceIds: ['desk'], type: 'command',
    command: process.execPath, args: ['-e', 'setInterval(() => {}, 1000)'],
    env: {}, url: '', headers: {},
  };
  h.store.update(entries => [...entries, entry]);
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let settled = false;
  h.openSession();
  const pending = h.hub.listTools(entry.id, h.token).then(
    tools => { settled = true; return { tools }; },
    error => { settled = true; return { error }; },
  );
  for (let i = 0; i < 20 && !h.hub.records.size; i++) {
    await new Promise(resolve => setImmediate(resolve));
  }
  t.mock.timers.tick(10_000);
  for (let i = 0; i < 2000 && !settled; i++) {
    await new Promise(resolve => setImmediate(resolve));
  }
  assert.equal(settled, true, '10 秒到了还没有把连接收掉');
  const result = await pending;
  assert.ok(result.error);
  assert.deepEqual(h.hub.statusFor('slow'), { state: 'failed', reason: '10 秒没回' });
});
async function urlMcpServer(t, { sseOnly = false } = {}) {
  const seen = { headers: [], calls: [] };
  const makeServer = () => {
    const server = new Server({ name: 'remote-fake', version: '1.0.0' }, { capabilities: { tools: {} } });
    server.setRequestHandler(ListToolsRequestSchema, async () => ({
      tools: [{ name: 'remote_echo', inputSchema: { type: 'object', properties: { text: { type: 'string' } } } }],
    }));
    server.setRequestHandler(CallToolRequestSchema, async request => {
      seen.calls.push(request.params);
      return { content: [{ type: 'text', text: `remote:${request.params.arguments?.text || ''}` }] };
    });
    return server;
  };
  const app = express();
  app.use(express.json());
  let sseTransport = null;
  let sseServer = null;
  if (sseOnly) {
    app.get('/sse', async (req, res) => {
      seen.headers.push(req.headers);
      sseServer = makeServer();
      sseTransport = new SSEServerTransport('/messages', res);
      await sseServer.connect(sseTransport);
    });
    app.post('/messages', async (req, res) => {
      seen.headers.push(req.headers);
      await sseTransport.handlePostMessage(req, res, req.body);
    });
  } else {
    app.post('/mcp', async (req, res) => {
      seen.headers.push(req.headers);
      const server = makeServer();
      const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
      res.on('close', () => { transport.close(); server.close(); });
      await server.connect(transport);
      await transport.handleRequest(req, res, req.body);
    });
  }
  const server = http.createServer(app);
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(async () => {
    if (sseTransport) await sseTransport.close().catch(() => {});
    if (sseServer) await sseServer.close().catch(() => {});
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
  });
  return {
    seen,
    url: `http://127.0.0.1:${server.address().port}${sseOnly ? '/sse' : '/mcp'}`,
  };
}
test('网址型外部 MCP：后台带请求头去连，设置回包不带 key', async (t) => {
  const h = await fixture(t);
  const remote = await urlMcpServer(t);
  const added = await call(h, 'POST', '/api/mcp/external', {
    name: 'remote', type: 'url', url: remote.url,
    headers: { Authorization: `Bearer ${KEY}`, 'X-API-Key': KEY },
    workspaceId: 'desk',
  });
  assert.equal(added.status, 200, added.text);
  assert.equal(added.text.includes(KEY), false);
  h.id = added.json.entries.find(entry => entry.name === 'remote').id;
  const { client } = await connect(h);
  const tools = await client.listTools();
  assert.deepEqual(tools.tools.map(tool => tool.name), ['remote_echo']);
  const result = await client.callTool({ name: 'remote_echo', arguments: { text: 'url' } });
  assert.deepEqual(result.content, [{ type: 'text', text: 'remote:url' }]);
  await client.close();
  assert.equal(remote.seen.headers.length > 0, true);
  for (const headers of remote.seen.headers) {
    assert.equal(headers.authorization, `Bearer ${KEY}`);
    assert.equal(headers['x-api-key'], KEY);
  }
  assert.deepEqual(remote.seen.calls[0].arguments, { text: 'url' });

  const withQuery = await call(h, 'POST', '/api/mcp/external', {
    name: 'query', type: 'url', url: `${remote.url}?api_key=${encodeURIComponent(KEY)}`,
    headers: {}, workspaceId: 'desk',
  });
  assert.equal(withQuery.status, 200, withQuery.text);
  assert.equal(withQuery.text.includes(KEY), false);
  assert.equal(withQuery.json.entries.find(entry => entry.name === 'query').url.includes('***'), true);
});

test('网址型连不上 Streamable HTTP 时回退旧 SSE', async (t) => {
  const remote = await urlMcpServer(t, { sseOnly: true });
  const { client } = await connectExternalUrl({ url: remote.url });
  const tools = await client.listTools();
  assert.deepEqual(tools.tools.map(tool => tool.name), ['remote_echo']);
  await client.close();
  assert.equal(remote.seen.headers.length > 0, true);
});
test('四种窗口：同步拼出中转条目，交接预写和非本机窗口不带，免问名单不收外部名字', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'external-config-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const configDirectory = path.join(root, 'process-mcp');
  const config = {
    tokenFile: path.join(root, 'auth.json'),
    crewMcp: { url: 'http://127.0.0.1:4567/mcp/crew' },
    workspaces: [{ id: 'desk' }],
  };
  const manager = { get: () => null, list: () => [] };
  const external = createExternalMcp({ config, manager, requireToken: () => {}, scopedTokens: new ScopedTokenRegistry() });
  t.after(() => external.hub.close());
  const command = '/secret/bin/mcp';
  const target = 'https://secret.example/mcp';
  external.store.write([
    {
      id: 'ext1', name: 'weather', enabled: true, workspaceIds: ['desk'], type: 'command',
      command, args: ['--key', KEY], env: { API_KEY: KEY }, url: '', headers: {},
    },
    {
      id: 'ext2', name: 'remote', enabled: true, workspaceIds: ['desk'], type: 'url',
      command: '', args: [], env: {}, url: `${target}?api_key=${KEY}`, headers: { Authorization: KEY },
    },
  ]);
  const cfg = {
    id: 'window-a', transport: 'local', runner: 'claude', workspace: 'desk',
    workDir: root, claudeHome: path.join(root, 'claude'), localMcp: false, kimiCu: false,
  };
  const access = { token: 'process-token', configDirectory };
  const materializer = external.createMcpConfig(cfg, { processAccess: access });

  const claudeArgs = materializer.claude({}, false).args;
  const claudeText = fs.readFileSync(claudeArgs[claudeArgs.indexOf('--mcp-config') + 1], 'utf8');
  const claude = JSON.parse(claudeText).mcpServers;
  assert.deepEqual(Object.keys(claude).sort(), ['remote', 'weather']);
  for (const [name, id] of [['weather', 'ext1'], ['remote', 'ext2']]) {
    assert.deepEqual(claude[name], {
      type: 'http',
      url: `http://127.0.0.1:4567/mcp/ext/${id}`,
      headers: { Authorization: 'Bearer process-token', 'X-Mousecrew-Agent': 'window-a' },
    });
  }
  assert.equal(claudeText.includes(KEY), false);
  assert.equal(claudeText.includes(command), false);
  assert.equal(claudeText.includes(target), false);
  assert.equal(claudeArgs.includes('--settings'), false, '外部名字不进 Claude 免问名单');

  const pi = materializer.pi(false);
  const piText = fs.readFileSync(pi.path, 'utf8');
  const piServers = JSON.parse(piText).mcpServers;
  assert.deepEqual(Object.keys(piServers).sort(), ['remote', 'weather']);
  assert.equal(piServers.weather.directTools, false);
  assert.equal(pi.serverNames.includes('weather'), true);
  assert.equal(pi.appServerNames.includes('weather'), false, '外部名字不进 pi 免问名单');
  assert.equal(piText.includes(KEY), false);
  assert.equal(piText.includes(command), false);
  assert.equal(piText.includes(target), false);
  assert.equal(Object.hasOwn(PI_APPROVAL_POLICY.safeMcpTools, 'weather'), false);

  const acp = materializer.acp(false);
  assert.deepEqual(acp.map(server => server.name).sort(), ['remote', 'weather']);
  for (const server of acp) {
    assert.deepEqual(server.headers, [
      { name: 'Authorization', value: 'Bearer process-token' },
      { name: 'X-Mousecrew-Agent', value: 'window-a' },
    ]);
  }
  assert.equal(JSON.stringify(acp).includes(KEY), false);
  assert.equal(JSON.stringify(acp).includes(command), false);
  assert.equal(JSON.stringify(acp).includes(target), false);

  assert.equal(materializer.claude({}, true).args.includes('--mcp-config'), false);
  assert.equal(materializer.pi(true).serverNames.includes('weather'), false);
  assert.deepEqual(materializer.acp(true), []);
  assert.deepEqual(externalServersFor(external.store.read(), { ...cfg, transport: 'remote' }, config.crewMcp.url), []);
  assert.deepEqual(externalServersFor(external.store.read(), { ...cfg, workspace: 'other' }, config.crewMcp.url), []);
  assert.deepEqual(externalServersFor(external.store.read(), { ...cfg, runner: 'exec' }, config.crewMcp.url), []);
});
test('命令起不来：工具表空、状态原因不含 key', async (t) => {
  const h = await fixture(t);
  const entry = {
    id: 'missing', name: 'missing', enabled: true, workspaceIds: ['desk'], type: 'command',
    command: 'definitely-not-a-real-mcp-command', args: [], env: { API_KEY: KEY }, url: '', headers: {},
  };
  h.store.update(entries => [...entries, entry]);
  h.openSession();
  await assert.rejects(h.hub.listTools(entry.id, h.token));
  const status = h.hub.statusFor('missing');
  assert.equal(status.state, 'failed');
  assert.equal(status.reason, '启动命令找不到');
  assert.equal(status.reason.includes(KEY), false);
});

test('真实挂载层把清单读口接进窗口，不需要改 server.js 启动句', async (t) => {
  const mountAgentMcp = require('../src/lib/mountAgentMcp');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'external-mount-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const config = {
    tokenFile: path.join(root, 'auth.json'),
    host: '127.0.0.1', port: 4567,
    crewMcp: { url: 'http://127.0.0.1:4567/mcp/crew' },
    workspaces: [{ id: 'desk' }],
  };
  const manager = { deps: {}, instances: new Map(), get: () => null, list: () => [] };
  Object.defineProperty(manager, '_handoffPrewrites', {
    get() { throw new Error('外部 MCP 挂载不能读取私有预写缓存'); },
  });
  const app = express();
  const scopedTokens = new ScopedTokenRegistry();
  mountAgentMcp(app, { config, manager, requireToken: (_req, _res, next) => next(), scopedTokens });
  assert.equal(typeof manager.deps.createMcpConfig, 'function');
  const store = new ExternalMcpStore({ file: path.join(root, 'external-mcp.json') });
  store.write([{
    id: 'ext1', name: 'weather', enabled: true, workspaceIds: ['desk'], type: 'command',
    command: process.execPath, args: [], env: {}, url: '', headers: {},
  }]);
  const mcp = manager.deps.createMcpConfig({
    id: 'window-a', transport: 'local', runner: 'claude', workspace: 'desk',
    workDir: root, claudeHome: path.join(root, 'claude'), localMcp: false, kimiCu: false,
  }, { processAccess: { token: 'process-token', configDirectory: path.join(root, 'mcp') } });
  const args = mcp.claude({}, false).args;
  const configText = fs.readFileSync(args[args.indexOf('--mcp-config') + 1], 'utf8');
  assert.equal(configText.includes('"weather"'), true);
  assert.equal(configText.includes('http://127.0.0.1:4567/mcp/ext/ext1'), true);
});
test('叠一格：同一窗口一项起不来，另一项照样能列工具、调工具', async (t) => {
  const h = await fixture(t);
  const good = await addCommand(h, { name: 'good' });
  const bad = await addCommand(h, {
    name: 'bad', command: 'definitely-not-a-real-mcp-command', env: {}, args: [],
  });
  const goodId = good.json.entries.find(entry => entry.name === 'good').id;
  const badId = bad.json.entries.find(entry => entry.name === 'bad').id;
  h.openSession();
  h.hub.prepareWindow(h.token);
  await CommandProcesses.waitFor(() => h.hub.statusFor(badId).state === 'failed', 5000);
  const tools = await h.hub.listTools(goodId, h.token);
  assert.deepEqual(tools.map(tool => tool.name), ['echo', 'picture', 'die']);
  assert.equal(h.hub.statusFor(goodId).state, 'connected');
});
test('真鉴权：AgentManager 发出的进程令牌配上真实 McpConfig 能穿过 requireToken', async (t) => {
  const { AgentManager } = require('../src/lib/agent-manager');
  const h = await fixture(t);
  const remote = await urlMcpServer(t);
  const added = await addCommand(h);
  h.id = added.json.entries[0].id;
  await call(h, 'POST', '/api/mcp/external', {
    name: 'remote', type: 'url', url: remote.url, headers: { Authorization: KEY }, workspaceId: 'desk',
  });
  const manager = new AgentManager([h.cfg], {
    dataDir: h.root, scopedTokens: h.scopedTokens, logbook: null,
  });
  const runtime = manager.runtime('window-a');
  const access = runtime._prepareProcessAccess();
  h.scopedTokens.activate(access.token);
  const materializer = h.openSession(access.token);
  const args = materializer.claude({}, false).args;
  const claude = JSON.parse(fs.readFileSync(args[args.indexOf('--mcp-config') + 1], 'utf8')).mcpServers;
  assert.equal(claude.fake.headers.Authorization, `Bearer ${access.token}`);
  const transport = new StreamableHTTPClientTransport(new URL(claude.fake.url), {
    requestInit: { headers: claude.fake.headers },
  });
  const client = new Client({ name: 'real-token-test', version: '1.0.0' }, { capabilities: {} });
  await client.connect(transport);
  const tools = await client.listTools();
  assert.deepEqual(tools.tools.map(tool => tool.name), ['echo', 'picture', 'die']);
  await client.callTool({ name: 'echo', arguments: { text: 'real-process-token' } });
  await client.close();
  const commandCalls = fs.readFileSync(h.log, 'utf8').trim().split('\n').map(JSON.parse);
  assert.equal(commandCalls.find(row => row.kind === 'start').key, KEY);
  assert.deepEqual(commandCalls.find(row => row.kind === 'call').args, { text: 'real-process-token' });
  const remoteClient = new Client({ name: 'real-url-token-test', version: '1.0.0' }, { capabilities: {} });
  await remoteClient.connect(new StreamableHTTPClientTransport(new URL(claude.remote.url), {
    requestInit: { headers: claude.remote.headers },
  }));
  assert.deepEqual((await remoteClient.listTools()).tools.map(tool => tool.name), ['remote_echo']);
  await remoteClient.callTool({ name: 'remote_echo', arguments: { text: 'real-url-token' } });
  assert.deepEqual(remote.seen.calls[0].arguments, { text: 'real-url-token' });
  assert.ok(remote.seen.headers.length > 0);
  assert.ok(remote.seen.headers.every(headers => headers.authorization === KEY));
  await remoteClient.close();
  runtime._revokeProcessAccess();
});
test('子进程还没起好窗口就退：起好的那份也收掉', async (t) => {
  const h = await fixture(t);
  const log = path.join(h.root, 'slow-start.jsonl');
  const added = await addCommand(h, {
    env: { EXTERNAL_MCP_LOG: log, EXTERNAL_MCP_DELAY_MS: '5000' },
  });
  h.id = added.json.entries[0].id;
  h.openSession();
  h.hub.prepareWindow(h.token);
  await CommandProcesses.waitFor(() => fs.existsSync(log) && fs.readFileSync(log, 'utf8').includes('"start"'), 5000);
  const childPid = JSON.parse(fs.readFileSync(log, 'utf8').trim().split('\n')[0]).pid;
  h.scopedTokens.revoke(h.token);
  const alive = pid => {
    try { process.kill(pid, 0); return true; } catch (error) {
      if (error.code === 'ESRCH') return false;
      throw error;
    }
  };
  await CommandProcesses.waitFor(() => !alive(childPid), 10000);
});