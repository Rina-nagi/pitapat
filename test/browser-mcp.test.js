const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const { EventEmitter } = require('node:events');
const express = require('express');
const { Client } = require('@modelcontextprotocol/sdk/client/index.js');
const { StreamableHTTPClientTransport } = require('@modelcontextprotocol/sdk/client/streamableHttp.js');
const BrowserMcp = require('../src/lib/BrowserMcp');
const BrowserCommandClient = require('../src/lib/BrowserCommandClient');
const { createBrowserMcpRouter } = require('../src/routes/browser-mcp');

function managerFixture() {
  const manager = new EventEmitter();
  const agents = new Map([
    ['claude-window', { displayName: 'Claude mouse' }],
    ['pi-window', { displayName: 'Pi mouse' }],
  ]);
  manager.get = (id) => agents.get(id) || null;
  return manager;
}

test('browser command client correlates utility-process replies', async (t) => {
  const port = new EventEmitter();
  const sent = [];
  port.postMessage = (message) => sent.push(message);
  const client = new BrowserCommandClient(port);
  t.after(() => client.destroy());

  const pending = client.request('fill', { ref: 'e4', value: 'hello' });
  assert.equal(sent.length, 1);
  assert.equal(sent[0].type, 'browser:request');
  assert.equal(sent[0].command, 'fill');
  port.emit('message', {
    data: { type: 'browser:response', requestId: sent[0].requestId, result: { title: 'Done' } },
  });
  assert.deepEqual(await pending, { title: 'Done' });
});

test('browser MCP maps protocol tools to the main-process command client and requires Bearer auth', async (t) => {
  const calls = [];
  const manager = managerFixture();
  const browser = new BrowserMcp({
    manager,
    publishOwner: () => {},
    client: {
      async request(command, args) {
        calls.push([command, args]);
        if (command === 'snapshot') {
          return {
            visible: true,
            url: 'https://example.test/',
            title: 'Example',
            canGoBack: false,
            bounds: { x: 1, y: 2, width: 3, height: 4 },
            text: '- button "Open" [ref=e1]',
          };
        }
        if (command === 'screenshot') return { mimeType: 'image/png', data: 'cG5n' };
        return { url: args.url || 'https://example.test/', title: 'Example' };
      },
    },
  });
  t.after(() => browser.destroy());

  const app = express();
  app.use(express.json());
  const requireToken = (req, res, next) => {
    if (req.get('Authorization') !== 'Bearer fake-browser-token') {
      res.status(401).json({ error: 'unauthorized' });
      return;
    }
    next();
  };
  app.use(createBrowserMcpRouter({ browser, requireToken }));
  const server = http.createServer(app);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const url = new URL(`http://127.0.0.1:${server.address().port}/mcp/browser`);

  const unauthorized = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' },
    body: JSON.stringify({
      jsonrpc: '2.0', id: 1, method: 'initialize',
      params: { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'test', version: '1' } },
    }),
  });
  assert.equal(unauthorized.status, 401);

  const client = new Client({ name: 'browser-mcp-test', version: '1.0.0' });
  const transport = new StreamableHTTPClientTransport(url, {
    requestInit: {
      headers: {
        Authorization: 'Bearer fake-browser-token',
        'X-Mousecrew-Agent': 'claude-window',
      },
    },
  });
  await client.connect(transport);
  t.after(() => client.close());
  const listed = await client.listTools();
  assert.deepEqual(listed.tools.map(({ name }) => name), [
    'navigate', 'back', 'snapshot', 'click', 'fill', 'type', 'press', 'screenshot', 'state',
  ]);
  const opened = await client.callTool({ name: 'navigate', arguments: { url: 'https://example.test/' } });
  assert.equal(opened.content[0].text, JSON.stringify({ url: 'https://example.test/', title: 'Example' }));
  assert.equal(opened.structuredContent, undefined);
  const snapshot = await client.callTool({ name: 'snapshot', arguments: {} });
  assert.equal(snapshot.structuredContent, undefined);
  assert.equal(snapshot.content[0].text, [
    'visible: true',
    'url: https://example.test/',
    'title: Example',
    'canGoBack: false',
    'bounds: {"x":1,"y":2,"width":3,"height":4}',
    '',
    '- button "Open" [ref=e1]',
  ].join('\n'));
  await client.callTool({ name: 'back', arguments: {} });
  await client.callTool({ name: 'click', arguments: { ref: 'e1' } });
  await client.callTool({ name: 'fill', arguments: { ref: 'e2', value: 'new' } });
  await client.callTool({ name: 'type', arguments: { ref: 'e2', value: ' more' } });
  await client.callTool({ name: 'press', arguments: { key: 'Enter' } });
  const screenshot = await client.callTool({ name: 'screenshot', arguments: {} });
  assert.deepEqual(screenshot.content[0], { type: 'image', mimeType: 'image/png', data: 'cG5n' });
  await client.callTool({ name: 'state', arguments: {} });
  assert.deepEqual(calls, [
    ['navigate', { url: 'https://example.test/' }],
    ['snapshot', {}],
    ['back', {}],
    ['click', { ref: 'e1' }],
    ['fill', { ref: 'e2', value: 'new' }],
    ['type', { ref: 'e2', value: ' more' }],
    ['press', { key: 'Enter' }],
    ['screenshot', {}],
    ['state', {}],
  ]);
});

test('browser lease refuses a second mouse immediately and releases at turn end', async (t) => {
  const manager = managerFixture();
  const calls = [];
  const browser = new BrowserMcp({
    manager,
    publishOwner: () => {},
    client: { request: async (tool, args) => { calls.push([tool, args]); return { ok: true }; } },
  });
  t.after(() => browser.destroy());

  await browser.call('claude-window', 'state');
  await assert.rejects(browser.call('pi-window', 'snapshot'), /Browser is being used by Claude mouse/);
  assert.deepEqual(calls, [['state', {}]]);

  manager.emit('state', { agent: 'claude-window', state: 'waiting_approval' });
  await assert.rejects(browser.call('pi-window', 'snapshot'), /Browser is being used/);
  manager.emit('state', { agent: 'claude-window', state: 'idle' });
  await browser.call('pi-window', 'snapshot');
  assert.deepEqual(calls.at(-1), ['snapshot', {}]);
});

test('browser lease waits for an in-flight main-process command after its turn ends', async (t) => {
  const manager = managerFixture();
  const pending = [];
  const browser = new BrowserMcp({
    manager,
    publishOwner: () => {},
    client: {
      request(tool) {
        return new Promise((resolve) => pending.push({ tool, resolve }));
      },
    },
  });
  t.after(() => browser.destroy());

  const first = browser.call('claude-window', 'fill', { ref: 'e1', value: 'first' });
  manager.emit('state', { agent: 'claude-window', state: 'error' });
  await assert.rejects(browser.call('pi-window', 'navigate', {
    url: 'https://example.test/',
  }), /Browser is being used by Claude mouse/);
  await assert.rejects(browser.call('claude-window', 'snapshot'), /Browser is being used/);
  assert.deepEqual(pending.map(({ tool }) => tool), ['fill']);

  pending[0].resolve({ ok: true });
  await first;
  const second = browser.call('pi-window', 'navigate', { url: 'https://example.test/' });
  assert.deepEqual(pending.map(({ tool }) => tool), ['fill', 'navigate']);
  pending[1].resolve({ ok: true });
  await second;
});

test('browser owner changes publish once and expose the authoritative lease state', async () => {
  const manager = managerFixture();
  const events = [];
  const browser = new BrowserMcp({
    manager,
    publishOwner: (event) => events.push(event),
    client: { request: async () => ({ ok: true }) },
  });

  await browser.call('claude-window', 'state');
  await browser.call('claude-window', 'snapshot');
  assert.deepEqual(browser.ownerState(), {
    owner: 'claude-window', displayName: 'Claude mouse', releasePending: false,
  });
  manager.emit('state', { agent: 'claude-window', state: 'idle' });
  assert.deepEqual(browser.ownerState(), { owner: null, releasePending: false });

  await browser.call('pi-window', 'state');
  browser.destroy();
  assert.deepEqual(events, [
    { type: 'browser_owner', agent: 'claude-window', displayName: 'Claude mouse' },
    { type: 'browser_owner', agent: null },
    { type: 'browser_owner', agent: 'pi-window', displayName: 'Pi mouse' },
    { type: 'browser_owner', agent: null },
  ]);
});
