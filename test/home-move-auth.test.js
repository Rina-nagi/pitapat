'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const express = require('express');
const { createRequireToken, ScopedTokenRegistry, scopedRoute } = require('../src/lib/require-token');
const deviceKeyAllowed = require('../src/lib/device-key-scope');
const createRouter = require('../src/routes/home-move');
const ConversationRepository = require('../src/lib/ConversationRepository');
const { database } = require('./memory-move-fixture.cjs');

const ROUTES = ['board/export', 'board/import', 'board/finish', 'board/maps', 'board/mapping', 'board/commit',
  'group/export', 'group/import', 'group/commit', 'group/file', 'group/file-import', 'custody/export', 'custody/commit', 'custody/target']
  .map(route => `/api/home-move/${route}`);
const request = (url, token) => ({ method: 'POST', url, originalUrl: url, body: {}, query: {},
  headers: { authorization: `Bearer ${token}` }, get: () => null });
const response = () => ({ statusCode: 200, status(code) { this.statusCode = code; return this; }, json(body) { this.body = body; return this; } });

for (const route of ROUTES) test(`换家门禁 ${route}：后台钥匙过，手机、看的、设备、小机、关联成员全拒`, () => {
  const scopedTokens = new ScopedTokenRegistry(), processToken = scopedTokens.create('window');
  const gate = createRequireToken({ loadToken: () => 'server', scopedTokens,
    phoneKeys: { authenticate: token => token === 'phone' ? { id: 'phone' } : null, trackConnection() {} },
    deviceKeys: { authenticate: token => token === 'device' ? { id: 'device' } : null,
      authenticateView: token => token === 'view' ? { id: 'view' } : null, trackConnection() {} },
    link: { authenticateMember: token => token === 'linked', trackConnection() {} } });
  assert.equal(gate(request(route, 'server'), response()), true, '后台钥匙正对照');
  assert.equal(deviceKeyAllowed('POST', '/api/group/roster'), true, '设备白名单正对照');
  assert.equal(deviceKeyAllowed('POST', route), false, '设备钥匙路由白名单独立拦');
  assert.equal(scopedRoute(request(route, processToken)), null);
  for (const token of ['phone', 'view', 'device', 'linked', processToken, scopedTokens.delegate(processToken)]) {
    const res = response();
    assert.equal(gate(request(route, token), res), false, token);
    assert.equal(res.statusCode, 403, '设备钥匙 403');
  }
});

test('每个 handler 的后台身份门独立拦设备钥匙，不依赖外层白名单', async t => {
  const h = database(t), app = express();
  const manager = { list: () => [], get: () => null };
  const requireToken = (req, res, next) => { req.mousecrewAuth = { kind: req.get('X-Kind') }; next(); };
  app.use(express.json(), createRouter({ store: h.store, memory: h.memory, projects: {}, directory: h.root,
    manager, rosterStore: { roster: [] }, conversationArchive: { repository: new ConversationRepository(h.store) }, requireToken }));
  const server = http.createServer(app);
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(async () => { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); });
  const send = (route, kind) => fetch(`http://127.0.0.1:${server.address().port}${route}`, {
    method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Kind': kind }, body: '{}' });
  const positive = await send('/api/home-move/group/export', 'server');
  assert.equal(positive.status, 200);
  const exported = await positive.json();
  assert.equal(exported.manifest.messages.count, 0);
  for (const [route, body] of [
    ['group/import', { device: 'source', epoch: [exported.epoch], items: [] }],
    ['group/file-import', { device: 'source', epoch: exported.epoch, source: 1, attachment: 0, offset: 0, digest: ['a'.repeat(64)], data: '' }],
    ['board/import', { device: 'source', epoch: exported.epoch, batch: ['a'.repeat(64)], table: 'work_orders', items: [] }],
    ['group/commit', { epoch: exported.epoch, manifest: { messages: { count: 0, digest: ['a'.repeat(64)] } } }],
  ]) {
    const malformed = await fetch(`http://127.0.0.1:${server.address().port}/api/home-move/${route}`, {
      method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Kind': 'server' }, body: JSON.stringify(body) });
    assert.equal(malformed.status, 400, '不能把单元素数组当成字符串');
    assert.equal((await malformed.json()).code, 'invalid_request');
  }
  for (const route of ROUTES) for (const kind of ['device', 'phone', 'view', 'scoped', 'linked-member']) {
    const result = await send(route, kind);
    assert.equal(result.status, 403, `${route} ${kind}：设备钥匙 403，handler 独立守门`);
    assert.equal((await result.json()).code, 'forbidden');
  }
});
