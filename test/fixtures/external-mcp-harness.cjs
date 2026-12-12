'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const express = require('express');
const { Client } = require('@modelcontextprotocol/sdk/client/index.js');
const { StreamableHTTPClientTransport } = require('@modelcontextprotocol/sdk/client/streamableHttp.js');
const { createRequireToken, ScopedTokenRegistry } = require('../../src/lib/require-token');
const { createExternalMcp } = require('../../src/lib/external-mcp-mount');
const { windowChildEnvironment } = require('../../src/lib/window-env');

const TOKEN = 'server-token';
const KEY = ['sk', 'external', '0123456789abcdef'].join('-');
const FIXTURE = path.join(__dirname, 'fake-external-mcp.js');

async function fixture(t, { workspaces = ['desk'], agent = 'window-a', logbook = null, windows = () => [] } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'external-mcp-'));
  const work = path.join(root, 'work');
  fs.mkdirSync(work);
  const tokenFile = path.join(root, 'auth.json');
  fs.writeFileSync(tokenFile, JSON.stringify({ token: TOKEN }), { mode: 0o600 });
  const cfg = { id: agent, transport: 'local', runner: 'claude', workspace: 'desk', workDir: work,
    claudeHome: path.join(root, 'claude'), localMcp: false, kimiCu: false };
  const configs = new Map([[agent, cfg], ...windows(root).map(window => [window.id, window])]);
  const manager = { deps: { logbook }, get: id => configs.get(id) || null, list: () => [...configs.values()] };
  const scopedTokens = new ScopedTokenRegistry();
  const requireToken = createRequireToken({
    loadToken: () => TOKEN,
    scopedTokens,
    phoneKeys: {
      authenticate: token => (token === 'phone-key' ? { id: 'phone', name: '手机' } : null),
      trackConnection() {},
    },
    deviceKeys: {
      authenticate: token => (token === 'device-key' ? { id: 'device' } : null),
      authenticateView: token => (token === 'view-key' ? { id: 'view' } : null),
      trackConnection() {},
    },
    link: {
      authenticateMember: token => (token === 'linked-key' ? { id: 'linked' } : null),
      trackConnection() {},
    },
  });
  const gate = (req, res, next) => { if (requireToken(req, res)) next(); };
  const app = express();
  app.use(express.json());
  const server = http.createServer(app);
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  const external = createExternalMcp({
    config: { tokenFile, port: server.address().port, crewMcp: { url: `${base}/mcp/crew` }, workspaces: workspaces.map(id => ({ id })) },
    manager, scopedTokens, requireToken: gate,
  });
  const { store, hub } = external;
  app.use(external.settingsRouter);
  app.use(external.authorizationRouter);
  app.use(external.relayRouter);
  const cleanups = [];
  t.after(async () => {
    for (const cleanup of cleanups) await cleanup();
    await external.close();
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
    fs.rmSync(root, { recursive: true, force: true });
  });
  const token = scopedTokens.create(agent);
  const sessions = new Map();
  const openSession = (processToken = token) => {
    if (!sessions.has(processToken)) {
      const sessionCfg = manager.get(scopedTokens.authenticate(processToken)?.agent) || cfg;
      if (!scopedTokens.processEnvironment(processToken)) {
        scopedTokens.bindProcessEnvironment(processToken, windowChildEnvironment(sessionCfg));
      }
      const mcp = external.createMcpConfig(sessionCfg, {
        processAccess: { token: processToken, configDirectory: path.join(root, 'mcp', processToken) },
      });
      mcp.pi();
      sessions.set(processToken, mcp);
    }
    return sessions.get(processToken);
  };
  return { root, work, log: path.join(work, 'calls.jsonl'), store, hub, external,
    scopedTokens, token, base, cfg, cleanups, openSession,
    createWindow(id) {
      configs.set(id, { ...cfg, id });
      return scopedTokens.create(id);
    },
  };
}

async function call(h, method, route, body, token = TOKEN) {
  const response = await fetch(h.base + route, {
    method,
    headers: {
      authorization: `Bearer ${token}`,
      ...(body === undefined ? {} : { 'content-type': 'application/json' }),
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const text = await response.text();
  let json = null;
  try { json = text ? JSON.parse(text) : null; } catch { /* 非 JSON */ }
  return { status: response.status, text, json };
}

async function addCommand(h, extra = {}) {
  const { env, ...rest } = extra;
  return call(h, 'POST', '/api/mcp/external', {
    name: 'fake', type: 'command', command: process.execPath, args: [FIXTURE],
    env: env || { EXTERNAL_MCP_KEY: KEY, EXTERNAL_MCP_LOG: h.log },
    workspaceId: 'desk', ...rest,
  });
}

async function connect(h, token = h.token, id = h.id, agent = 'window-a') {
  h.openSession(token);
  const transport = new StreamableHTTPClientTransport(new URL(`${h.base}/mcp/ext/${id}`), {
    requestInit: { headers: { Authorization: `Bearer ${token}`, 'X-Mousecrew-Agent': agent } },
  });
  const client = new Client({ name: 'test-client', version: '1.0.0' }, { capabilities: {} });
  await client.connect(transport);
  return { client, transport };
}

function rpc(h, id, body, token = h.token, agent = 'window-a') {
  if (h.scopedTokens.authenticate(token)?.agent === h.cfg.id) h.openSession(token);
  return fetch(`${h.base}/mcp/ext/${id}`, {
    method: 'POST',
    headers: {
      authorization: `Bearer ${token}`, 'x-mousecrew-agent': agent,
      'content-type': 'application/json', accept: 'application/json, text/event-stream',
    },
    body: JSON.stringify(body),
  });
}

function initializeBody() {
  return {
    jsonrpc: '2.0', id: 1, method: 'initialize',
    params: {
      protocolVersion: '2025-06-18', capabilities: {},
      clientInfo: { name: 'gate-test', version: '1.0.0' },
    },
  };
}

module.exports = { TOKEN, KEY, FIXTURE, fixture, call, addCommand, connect, rpc, initializeBody };
