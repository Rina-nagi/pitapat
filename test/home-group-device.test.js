const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const { EventEmitter } = require('node:events');
const express = require('express');
const HomeBridge = require('../src/lib/HomeBridge');
const { LogBook } = require('../src/lib/logbook');
const { createHomeGroupRouter } = require('../src/routes/home-group');
const { createHealthRouter } = require('../src/routes/health');

async function fixture(t, kind, broken) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'home-group-device-')), calls = [];
  const upstream = http.createServer(async (req, res) => {
    let body = ''; for await (const chunk of req) body += chunk;
    calls.push({ path: req.url, body: body ? JSON.parse(body) : null });
    if (req.url.includes('/events')) { res.writeHead(200, { 'Content-Type': 'text/event-stream' }); res.write(': connected\n\n'); }
    else { res.setHeader('Content-Type', 'application/json'); res.end(JSON.stringify(req.url.startsWith('/api/group/history') ? { messages: [] } : { ok: true })); }
  });
  await new Promise(resolve => upstream.listen(0, '127.0.0.1', resolve));
  const tokenFile = path.join(directory, 'token.json'); fs.writeFileSync(tokenFile, JSON.stringify({ token: 'fixture-home-device' }), { mode: 0o600 });
  if (broken) fs.writeFileSync(path.join(directory, 'machine-id'), 'invalid-identity', { mode: 0o600 });
  const manager = Object.assign(new EventEmitter(), { list: () => [], status: () => ({}) }), logbook = new LogBook(directory);
  const url = `http://127.0.0.1:${upstream.address().port}`;
  const bridge = kind === 'none' ? null : new HomeBridge({ directory, logbook, manager,
    config: { kind, privateUrl: url, publicUrl: url, tokenFile, group: { room: 'all', name: 'Fixture Home', members: [] } },
    timing: { poll: 60, presence: 30, retry: 30, request: 3000 } });
  const app = express();
  const requireToken = (req, res, next) => req.headers.authorization === 'Bearer fixture-desktop-device' ? next() : res.sendStatus(401);
  app.use(createHealthRouter({ manager, serverManifest: { version: 'fixture', protocol: 1, capabilities: [] }, serverStartedAt: new Date().toISOString(), homeBridge: bridge, requireToken, getBrowserMcp: () => null }));
  app.use(createHomeGroupRouter({ group: bridge?.group, requireToken, device: () => bridge?.rosterDevice() ?? null }));
  const local = http.createServer(app); await new Promise(resolve => local.listen(0, '127.0.0.1', resolve));
  t.after(async () => {
    bridge?.destroy(); local.closeAllConnections(); upstream.closeAllConnections();
    await Promise.all([new Promise(resolve => local.close(resolve)), new Promise(resolve => upstream.close(resolve))]);
    logbook.close(); fs.rmSync(directory, { recursive: true, force: true });
  });
  return { bridge, calls, async get(route, authenticated) { return fetch(`http://127.0.0.1:${local.address().port}${route}`, { headers: authenticated ? { Authorization: 'Bearer fixture-desktop-device' } : {} }); } };
}

test('authenticated home-group device equals the actual roster push identity, never the public health response', async t => {
  const h = await fixture(t, 'mousecrew', false); h.bridge.start();
  for (let n = 0; n < 500 && !h.calls.some(call => call.path === '/api/group/roster'); n++) await new Promise(resolve => setTimeout(resolve, 10));
  const push = h.calls.find(call => call.path === '/api/group/roster'); assert.ok(push);
  const response = await h.get('/api/home-group', true); assert.equal(response.status, 200);
  const snapshot = await response.json(); assert.match(snapshot.device, /^[a-f0-9-]{36}$/); assert.equal(snapshot.device, push.body.device);
  assert.equal((await h.get('/api/home-group', false)).status, 401);
  const health = await (await h.get('/healthz', false)).json();
  assert.equal(Object.hasOwn(health, 'device'), false); assert.equal(Object.hasOwn(health.homeBridge, 'device'), false);
});

for (const [kind, broken] of [['none', false], ['external', false], ['mousecrew', true]]) test(`home-group device is null for ${kind}, unreadable=${broken}`, async t => {
  const h = await fixture(t, kind, broken), response = await h.get('/api/home-group', true);
  assert.equal(response.status, 200); assert.equal((await response.json()).device, null);
});
