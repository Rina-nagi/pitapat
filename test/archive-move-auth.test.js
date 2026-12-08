'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const express = require('express');
const { createRequireToken, ScopedTokenRegistry, scopedRoute } = require('../src/lib/require-token');
const deviceKeyAllowed = require('../src/lib/device-key-scope');
const createArchiveMoveRouter = require('../src/routes/archive-move');
const MachineIdentity = require('../src/lib/machine-identity');
const { temporaryRoot } = require('./server-cli-fixture.cjs');

const ROUTES = ['export', 'import', 'commit'].map(name => `/api/archive-move/${name}`);

function request(path, token) {
  return { method: 'POST', url: path, originalUrl: path, body: {}, query: {},
    headers: { authorization: `Bearer ${token}` }, get: () => null };
}

function response() {
  return { statusCode: 200, status(code) { this.statusCode = code; return this; }, json(body) { this.body = body; return this; } };
}

for (const path of ROUTES) {
  test(`archive move auth capability allowlists protect ${path} before its router`, () => {
    const scopedTokens = new ScopedTokenRegistry();
    const processToken = scopedTokens.create('window'), delegated = scopedTokens.delegate(processToken);
    const gate = createRequireToken({ loadToken: () => 'fixture-server', scopedTokens,
      phoneKeys: { authenticate: token => token === 'fixture-phone' ? { id: 'phone' } : null, trackConnection() {} },
      deviceKeys: { authenticate: token => token === 'fixture-device' ? { id: 'device' } : null,
        authenticateView: token => token === 'fixture-view' ? { id: 'view' } : null, trackConnection() {} },
      link: { authenticateMember: token => token === 'fixture-linked', trackConnection() {} } });
    assert.equal(gate(request(path, 'fixture-server'), response()), true, 'server-token positive control');
    assert.equal(scopedRoute(request(path, processToken)), null);
    const permitsDevice = path.endsWith('/import');
    assert.equal(deviceKeyAllowed('POST', path), permitsDevice);
    for (const token of [processToken, delegated, 'fixture-device', 'fixture-phone', 'fixture-view', 'fixture-linked']) {
      const res = response();
      if (permitsDevice && token === 'fixture-device') {
        assert.equal(gate(request(path, token), res), true);
      } else {
        assert.equal(gate(request(path, token), res), false);
        assert.equal(res.statusCode, 403);
      }
    }
  });
}

test('device and scoped allowlist tests have real allowed-route positive controls', () => {
  assert.equal(deviceKeyAllowed('POST', '/api/group/roster'), true);
  assert.ok(scopedRoute(request('/mcp/crew', 'fixture-process')));
});

async function router(t) {
  const { root } = temporaryRoot(t), ownDevice = new MachineIdentity({ directory: root }).read();
  let calls = 0;
  const window = { id: 'window', workspace: 'seat', transport: 'local', homeIdentity: { id: 'home-window' } };
  const manager = { list: () => [window], get: id => id === window.id ? window : null };
  const repository = {
    validMove() { return true; },
    moveManifest() { calls += 1; return { count: 0, digest: 'a'.repeat(64) }; },
    importMoved() { calls += 1; return { imported: 0, duplicate: 0 }; },
    moveWindow() { calls += 1; return { moved: 0 }; },
  };
  const binding = { device: 'member-device', entries: [{ id: 'window' }] };
  const requireToken = (req, res, next) => {
    req.mousecrewAuth = { kind: req.get('X-Fixture-Kind'), deviceKeyId: 'member-key' };
    req.deviceBindings = () => [{ id: 'member-key', binding }];
    next();
  };
  const app = express();
  app.use(express.json());
  app.use(createArchiveMoveRouter({ manager, homeBridge: { config: { kind: 'mousecrew' }, rosterDevice: () => 'member-device' },
    conversationArchive: { repository, ready: true }, requireToken, directory: root }));
  const server = http.createServer(app);
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(async () => { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); });
  return { window, binding, ownDevice, get calls() { return calls; }, send: (path, body, kind) => fetch(`http://127.0.0.1:${server.address().port}${path}`, {
    method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Fixture-Kind': kind }, body: JSON.stringify(body),
  }) };
}

for (const path of ROUTES) test(`final kind gate independently protects ${path}`, async t => {
  const h = await router(t);
  const body = path.endsWith('/import') ? { device: 'member-device', rows: [] }
    : path.endsWith('/commit') ? { windowId: 'window', count: 0, digest: 'a'.repeat(64) } : {};
  const control = await h.send(path, body, 'server');
  assert.equal(control.status, 200); await control.json();
  assert.equal(h.calls, 1, 'positive control reached the protected capability');
  for (const kind of ['scoped', 'device', 'phone', 'view', 'linked-member']) {
    if (kind === 'device' && path.endsWith('/import')) continue;
    const res = await h.send(path, body, kind);
    assert.equal(res.status, 403); assert.equal((await res.json()).code, 'forbidden');
    assert.equal(h.calls, 1, 'refused before any protected capability call');
  }
  if (path.endsWith('/import')) {
    const res = await h.send(path, { rows: [] }, 'device');
    assert.equal(res.status, 200); await res.json();
    assert.equal(h.calls, 2, 'device import reaches the capability through the independent kind gate');
  }
});

test('home target with null conversationScope rejects before writing, while the same registered window with scope passes', async t => {
  const h = await router(t);
  Object.assign(h.window, { bridged: true, bridgedDevice: 'member-device', transport: 'terminal' });
  const body = { device: 'member-device', rows: [{ homeIdentityId: 'window', pairKey: null,
    entry: { messageId: 1, windowId: 'original-window', at: '2026-11-01T00:00:00.000Z',
      speaker: '她', source: 'App', content: 'scope-guard-original', localSessionId: null } }] };
  const denied = await h.send('/api/archive-move/import', body, 'server');
  assert.equal(denied.status, 409); assert.equal((await denied.json()).code, 'no_workspace');
  assert.equal(h.calls, 0);
  h.window.workspaceIdentity = { id: 'home-owned-workspace' };
  const accepted = await h.send('/api/archive-move/import', body, 'server');
  assert.equal(accepted.status, 200); await accepted.json();
  assert.equal(h.calls, 1, 'same target and input reach import when the authority supplies the missing scope');
});

function movedLine() {
  return { homeIdentityId: 'window', pairKey: null,
    entry: { messageId: 1, windowId: 'original-window', at: '2026-11-01T00:00:00.000Z',
      speaker: '她', source: 'App', content: 'device-original', localSessionId: null } };
}

function register(h) {
  Object.assign(h.window, { bridged: true, bridgedDevice: 'member-device',
    workspaceIdentity: { id: 'home-owned-workspace' } });
}

test('device import takes its device only from the key binding and refuses any extra body field', async t => {
  const h = await router(t);
  register(h);
  const rows = [movedLine()];
  const control = await h.send('/api/archive-move/import', { rows }, 'device');
  assert.equal(control.status, 200); await control.json();
  assert.equal(h.calls, 1);
  for (const extra of [{ device: 'member-device' }, { device: 'other-device' }, { unexpected: true }]) {
    const res = await h.send('/api/archive-move/import', { rows, ...extra }, 'device');
    assert.equal(res.status, 400); assert.equal((await res.json()).code, 'invalid_request');
    assert.equal(h.calls, 1, 'invalid envelope never reaches import');
  }
});

test('device import validates every row against both binding entries and bridgedDevice before writing', async t => {
  const h = await router(t);
  register(h);
  const rows = [movedLine()];
  const control = await h.send('/api/archive-move/import', { rows }, 'device');
  assert.equal(control.status, 200); await control.json();
  assert.equal(h.calls, 1);
  h.window.bridgedDevice = 'other-device';
  const otherDevice = await h.send('/api/archive-move/import', { rows }, 'device');
  assert.equal(otherDevice.status, 409); assert.equal((await otherDevice.json()).code, 'not_registered');
  assert.equal(h.calls, 1);
  h.window.bridgedDevice = 'member-device';
  h.binding.entries = [];
  const unbound = await h.send('/api/archive-move/import', { rows }, 'device');
  assert.equal(unbound.status, 409); assert.equal((await unbound.json()).code, 'not_registered');
  assert.equal(h.calls, 1);
  h.binding.entries = [{ id: 'window' }];
  const mixed = await h.send('/api/archive-move/import', { rows: [...rows,
    { ...movedLine(), homeIdentityId: 'missing-window' }] }, 'device');
  assert.equal(mixed.status, 409); assert.equal((await mixed.json()).code, 'not_registered');
  assert.equal(h.calls, 1, 'a valid first row does not write before an unregistered later row is rejected');
});

test('搬回本机只准后台：设备自报本机或绑定冒领本机409，无本机窗终止且不写', async t => {
  const h = await router(t), rows = [movedLine()], body = { device: h.ownDevice, rows };
  const control = await h.send('/api/archive-move/import', body, 'server');
  assert.equal(control.status, 200); await control.json();
  assert.equal(h.calls, 1, '后台确认本机台号后可落同 id 本机窗');
  const forged = await h.send('/api/archive-move/import', body, 'device');
  assert.equal(forged.status, 409); assert.equal((await forged.json()).code, 'not_registered');
  h.binding.device = h.ownDevice;
  const rebound = await h.send('/api/archive-move/import', { rows }, 'device');
  assert.equal(rebound.status, 409); await rebound.json();
  const missing = await h.send('/api/archive-move/import', { ...body, rows: [{ ...movedLine(), homeIdentityId: 'missing' }] }, 'server');
  assert.equal(missing.status, 409); assert.equal((await missing.json()).code, 'local_window_missing');
  assert.equal(h.calls, 1, '被拒的请求均未写入');
});
