'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const express = require('express');
const { createRequireToken } = require('../src/lib/require-token');
const createMessagesRouter = require('../src/routes/messages');

const DEVICE_TOKEN = 'search-gate-fixture-device-token';

test('device authentication independently permits GET search, not HEAD or another verb; window ownership is a separate gate', () => {
  const gate = createRequireToken({ loadToken: () => 'search-gate-fixture-server-token', deviceKeys: {
    authenticate: token => token === DEVICE_TOKEN ? { id: 'device-key', name: 'Member' } : null,
    trackConnection() {},
  } });
  for (const [method, route, allowed] of [['GET', '/api/messages/search?q=word&window=own', true],
    ['GET', '/api/messages/search?q=word', true], ['GET', '/API/messages/search/?q=word&window=foreign', true],
    ['HEAD', '/api/messages/search?q=word&window=own', false], ['POST', '/api/messages/search?q=word&window=own', false]]) {
    const req = { method, originalUrl: route, headers: { authorization: `Bearer ${DEVICE_TOKEN}` } };
    const res = { status(code) { this.code = code; return this; }, json(body) { this.body = body; } };
    assert.equal(gate(req, res), allowed, `${method} ${route}`);
    if (allowed) assert.equal(req.mousecrewAuth.kind, 'device');
    else { assert.equal(res.code, 403); assert.deepEqual(res.body, { error: 'forbidden' }); }
  }
});

test('search handler independently checks the same device window ownership as history, before reading the search index', async t => {
  const queries = [];
  const app = express();
  app.use(createMessagesRouter({ manager: { get: () => null }, store: { search: {
    start: async () => {}, search: async query => { queries.push(query); return { hits: [], more: false, total: 0, indexing: false }; },
  } }, requireToken: (req, _res, next) => {
    req.mousecrewAuth = { kind: 'device', deviceKeyId: 'device-key' };
    req.deviceBindings = () => [{ id: 'device-key', binding: { device: 'member', entries: [{ id: 'own' }] } }];
    req.deviceLocalNames = () => ['local-home'];
    next();
  } }));
  const server = app.listen(0, '127.0.0.1');
  await new Promise(resolve => server.once('listening', resolve));
  t.after(async () => { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); });
  const base = `http://127.0.0.1:${server.address().port}`;
  const own = await fetch(base + '/api/messages/search?q=word&window=own');
  assert.equal(own.status, 200);
  assert.deepEqual(queries, [{ q: 'word', channel: 'dm-own', before: undefined }]);
  for (const query of ['q=word', 'q=word&group=1', 'q=word&meeting=x', 'q=word&window=foreign',
    'q=word&window=local-home', 'q=word&window=own&group=1', 'q=word&window=own&meeting=x',
    'q=word&window=own&window=foreign']) {
    for (const route of ['/api/messages/search', '/API/messages/search/']) {
      const denied = await fetch(base + route + '?' + query);
      assert.equal(denied.status, 403, query);
      assert.deepEqual(await denied.json(), { error: 'forbidden' });
      assert.equal(queries.length, 1, '拒绝在索引读口之前；所属窗口是计数正对照');
    }
  }
});
