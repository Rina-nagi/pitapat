'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const express = require('express');
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { createRequireToken, ScopedTokenRegistry, phonePathForbidden } = require('../src/lib/require-token');
const deviceKeyAllowed = require('../src/lib/device-key-scope');
const homeRouter = require('../src/routes/home-memory');
const memberRouter = require('../src/routes/memory-move');
const MachineIdentity = require('../src/lib/machine-identity');
const conversationScope = require('../kit/core/conversationArchive/conversationScope');
const { database, entry } = require('./memory-move-fixture.cjs');

function req(route, token) {
  return { method: 'POST', url: route, originalUrl: route, body: {}, query: {},
    headers: { authorization: `Bearer ${token}` }, get() { return null; } };
}
function response() {
  return { statusCode: 200, status(code) { this.statusCode = code; return this; }, json(body) { this.body = body; return this; } };
}
function gate() {
  const scopedTokens = new ScopedTokenRegistry();
  const processToken = scopedTokens.create('window');
  return { processToken, delegated: scopedTokens.delegate(processToken), auth: createRequireToken({ loadToken: () => 'server', scopedTokens,
    phoneKeys: { authenticate: token => token === 'phone' ? { id: 'phone' } : null, trackConnection() {} },
    deviceKeys: { authenticate: token => token === 'device' ? { id: 'key' } : null,
      authenticateView: token => token === 'view' ? { id: 'key' } : null, trackConnection() {} } }) };
}

for (const action of ['export', 'commit']) {
  const route = `/api/memory-move/${action}`;
  test(`成员 ${action} 手机禁区独立拦截`, () => {
    const h = gate();
    assert.equal(h.auth(req(route, 'server'), response()), true);
    assert.equal(phonePathForbidden(req('/api/workspaces', 'phone')), false, '手机确有允许的路径');
    assert.equal(phonePathForbidden(req(route, 'phone')), true);
    const res = response();
    assert.equal(h.auth(req(route, 'phone'), res), false);
    assert.equal(res.statusCode, 403);
  });
  test(`成员 ${action} 设备钥匙白名单独立拦截`, () => {
    const h = gate();
    assert.equal(deviceKeyAllowed('POST', '/api/agent/window/memory/move'), true);
    assert.equal(deviceKeyAllowed('POST', route), false);
    for (const token of ['device', 'view', h.processToken, h.delegated]) {
      const res = response();
      assert.equal(h.auth(req(route, token), res), false);
      assert.equal(res.statusCode, 403);
    }
  });
}

async function router(t) {
  const h = database(t), access = gate(), binding = { device: 'member-device', entries: [{ id: 'home-window' }] };
  const window = { id: 'window', workspace: 'seat', transport: 'local', homeIdentity: { id: 'home-window' } };
  const homeWindow = { id: 'home-window', bridged: true, bridgedDevice: 'member-device', workspaceIdentity: { id: 'home-seat' } };
  const windows = [window, homeWindow], manager = { list: () => windows, get: id => windows.find(row => row.id === id) };
  const app = express();
  app.use(express.json(), (request, res, next) => {
    if (request.get('X-Fixture-Kind')) request.mousecrewAuth = { kind: request.get('X-Fixture-Kind') };
    request.deviceBindings = () => [{ id: 'key', binding }];
    request.deviceLocalNames = () => [];
    next();
  });
  const requireToken = (request, res, next) => {
    if (request.mousecrewAuth || access.auth(request, res)) next();
  };
  app.use(memberRouter({ manager, memory: h.memory, homeBridge: { config: { kind: 'mousecrew' } }, requireToken }));
  app.use(homeRouter({ manager, memory: h.memory, requireToken, directory: h.root }));
  const server = http.createServer(app);
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(async () => { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); });
  const send = async (route, body, token = 'server', kind) => {
    const res = await fetch(`http://127.0.0.1:${server.address().port}${route}`, { method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json', ...(kind ? { 'X-Fixture-Kind': kind } : {}) },
      body: JSON.stringify(body) });
    return { status: res.status, body: await res.json() };
  };
  return { ...h, ...access, binding, window, homeWindow, send, ownDevice: new MachineIdentity({ directory: h.root }).read() };
}

for (const action of ['export', 'commit']) test(`成员 ${action} handler 只认后台钥匙，独立拦设备钥匙`, async t => {
  const h = await router(t), route = `/api/memory-move/${action}`;
  const body = action === 'export' ? {} : { windowId: 'window', ...h.repository.moveManifest({ partition: '', workspaceId: 'seat' }) };
  assert.equal((await h.send(route, body)).status, 200);
  for (const kind of ['device', 'phone', 'scoped', 'view']) assert.equal((await h.send(route, body, 'ignored', kind)).status, 403);
});

test('家共用门：设备只能代自己的窗，后台能收；本机窗409、外带范围400，手机/看/小机钥匙403', async t => {
  const h = await router(t), route = '/api/agent/home-window/memory/move';
  const body = { phase: 'receive', batch: 'a'.repeat(64), items: [entry(1)] };
  const accepted = await h.send(route, body, 'device');
  assert.equal(accepted.status, 200);
  assert.equal((await h.send(route, body)).status, 200, '后台令牌也过同一道门');
  h.binding.entries = [];
  assert.equal((await h.send(route, body, 'device')).status, 403, '别台的窗 403');
  h.binding.entries = [{ id: 'home-window' }];
  h.homeWindow.bridgedDevice = 'other-device';
  assert.equal((await h.send(route, body, 'device')).status, 403);
  h.homeWindow.bridgedDevice = 'member-device';
  for (const token of ['phone', 'view', h.processToken, h.delegated]) assert.equal((await h.send(route, body, token)).status, 403);
  assert.equal((await h.send('/api/agent/window/memory/move', body)).status, 409);
  for (const field of ['partition', 'workspaceId']) assert.equal((await h.send(route, { ...body, [field]: 'foreign' })).status, 400);
  assert.equal((await h.send(route, { ...body, device: 'member-device' })).status, 200, '后台可代存已登记设备');
  const other = { ...body, items: [entry(2)], device: 'foreign' };
  assert.deepEqual(await h.send(route, other), { status: 409, body: { code: 'not_registered' } });
  for (const device of ['foreign', 'member-device']) {
    assert.deepEqual(await h.send(route, { ...other, device }, 'device'),
      { status: 409, body: { code: 'not_registered' } }, '设备钥匙不能自报代存来源');
  }
  assert.equal(h.store.db.prepare('SELECT COUNT(*) n FROM memory_entries').get().n, 1, '被拒的代存没有写入');
  for (const malformed of [{ ...body, items: [{ ...entry(1), device: 'foreign' }] }, { ...body, items: [entry(1, { status: 'unknown' })] }])
    assert.equal((await h.send(route, malformed)).status, 400);
});

test('代存来源只由后台声明，设备不可冒领；来源格式不合法不落库', async t => {
  const h = await router(t), route = '/api/agent/home-window/memory/move';
  const body = { phase: 'receive', batch: 'a'.repeat(64), items: [entry(1)] };
  assert.equal((await h.send(route, body, 'device')).status, 200, '原设备自迁仍可用');
  const origin = { device: 'former-home', epoch: randomUUID() };
  const forwarded = { ...body, device: 'member-device', origin, items: [entry(1, { content: '另一库存的独立记忆' })] };
  assert.deepEqual(await h.send(route, forwarded, 'device'), { status: 403, body: { code: 'forbidden' } });
  for (const malformed of [null, { ...origin, epoch: [origin.epoch] }, { ...origin, extra: true }])
    assert.deepEqual(await h.send(route, { ...forwarded, origin: malformed }), { status: 400, body: { code: 'invalid_request' } });
  assert.equal(h.store.db.prepare('SELECT COUNT(*) n FROM memory_entries').get().n, 1, '被拒的来源声明没有写入');
  assert.equal((await h.send(route, forwarded)).status, 200, '后台可声明真实代存来源');
  assert.equal((await h.send(route, { ...forwarded, phase: 'resolve' })).status, 200);
  assert.equal(h.store.db.prepare('SELECT COUNT(*) n FROM memory_entries').get().n, 2);
});

test('后台搬回本机必须认本机台号及合法代存来源，普通记忆动作和设备自报不能借路', async t => {
  const h = await router(t), route = '/api/agent/window/memory/move';
  h.binding.entries.push({ id: 'window' });
  const body = { phase: 'receive', batch: 'b'.repeat(64), items: [entry(4)], device: h.ownDevice,
    origin: { device: 'former-home', epoch: randomUUID() } };
  assert.equal((await h.send(route, body, 'device')).status, 409, '设备钥匙即使绑定同 id 也不许写本机');
  assert.equal((await h.send(route, { ...body, device: 'other-device' })).status, 409);
  assert.equal((await h.send('/api/agent/window/memory/list', {})).status, 409, '平时动作仍不向本机放开');
  assert.equal(h.store.db.prepare('SELECT COUNT(*) n FROM memory_entries').get().n, 0);
  assert.equal((await h.send(route, body)).status, 200);
  assert.equal((await h.send(route, { ...body, phase: 'resolve' })).status, 200);
  assert.equal(h.memory.list({ partition: '', workspaceId: 'seat' }).length, 1, '进入本机那只记忆的范围');
  fs.writeFileSync(path.join(h.root, 'machine-id'), 'broken\n');
  assert.equal((await h.send(route, { ...body, items: [entry(5)] })).status, 500, '台号读坏仍回失败，不挂住请求');
  assert.equal(h.memory.list({ partition: '', workspaceId: 'seat' }).length, 1, '台号读坏不写本机记忆');
  assert.equal((await h.send('/api/agent/home-window/memory/move', { ...body, device: 'member-device', items: [entry(5)] })).status,
    200, '既有远端接收不依赖本机台号文件');
  assert.equal(h.memory.list(conversationScope(h.homeWindow)).length, 1, '远端记忆仍从其权威范围读回');
});
