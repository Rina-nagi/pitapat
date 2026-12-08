'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const path = require('node:path');
const { EventEmitter } = require('node:events');
const { randomBytes, randomUUID } = require('node:crypto');
const { temporaryRoot } = require('./server-cli-fixture.cjs');
const { seed } = require('./fixtures/relay-handoff-network.cjs');
const { direct, carried, untilDone } = require('./fixtures/mouse-relay-rig.cjs');
const { allowedDataPath } = require('../src/lib/HomeDataPath');
const deviceKeyAllowed = require('../src/lib/device-key-scope');
const DeviceKeyStore = require('../src/lib/device-keys');
const PhoneKeyStore = require('../src/lib/phone-keys');
const { createApiV1 } = require('../src/lib/api-v1');
const { createRequireToken, ScopedTokenRegistry, phonePathForbidden } = require('../src/lib/require-token');

test('independent relay-handoff path gates permit only native GET and POST and explicitly forbid phone access', () => {
  const endpoint = '/api/agent/main/relay-handoff';
  assert.equal(phonePathForbidden({ method: 'GET', url: '/api/login/models' }, true), false);
  for (const method of ['GET', 'POST']) {
    assert.equal(allowedDataPath(method, new URL(endpoint, 'http://localhost'), null, 'mousecrew'), true);
    assert.equal(deviceKeyAllowed(method, endpoint), true);
    assert.equal(allowedDataPath(method, new URL(endpoint, 'http://localhost'), null, 'external'), false);
    assert.equal(allowedDataPath(method, new URL(`${endpoint}?extra=1`, 'http://localhost'), null, 'mousecrew'), false);
    for (const route of [endpoint, endpoint.toUpperCase(), `${endpoint}/`]) {
      assert.equal(phonePathForbidden({ method, url: route }, true), true);
    }
  }
  for (const method of ['DELETE', 'PUT', 'PATCH']) {
    assert.equal(allowedDataPath(method, new URL(endpoint, 'http://localhost'), null, 'mousecrew'), false);
    assert.equal(deviceKeyAllowed(method, endpoint), false);
  }
});

test('real phone, viewing and process credentials are rejected by authentication itself rather than hidden behind relay membership', t => {
  const { root } = temporaryRoot(t);
  const deviceKeys = new DeviceKeyStore({ file: path.join(root, 'device-keys.json') });
  const viewKey = randomBytes(32).toString('base64url');
  const device = deviceKeys.issue('scope fixture', randomUUID(), viewKey);
  const phoneKeys = new PhoneKeyStore({ file: path.join(root, 'phone-keys.json') });
  const phoneKey = phoneKeys.pair(phoneKeys.createCode().code, 'scope fixture').token;
  const scopedTokens = new ScopedTokenRegistry(), processKey = scopedTokens.create('main');
  const guard = createRequireToken({ loadToken: () => 'server-fixture', deviceKeys, phoneKeys, scopedTokens });
  const apiV1 = createApiV1();
  const allowed = (method, url, key) => {
    const req = { method, url, originalUrl: url, headers: { authorization: `Bearer ${key}` } };
    const response = Object.assign(new EventEmitter(), { statusCode: 200,
      status(code) { this.statusCode = code; return this; },
      json(body) { this.body = body; return this; }, destroy() { this.emit('close'); } });
    apiV1(req, response, () => {});
    const result = guard(req, response);
    response.emit('finish');
    return { allowed: result, status: response.statusCode };
  };
  for (const key of [device.key, viewKey]) assert.deepEqual(allowed('GET', '/api/group/history', key), { allowed: true, status: 200 });
  assert.deepEqual(allowed('GET', '/api/agents/status', processKey), { allowed: true, status: 200 });
  assert.deepEqual(allowed('GET', '/api/v1/login/models', phoneKey), { allowed: true, status: 200 });
  for (const method of ['GET', 'POST']) {
    for (const route of ['/api/agent/main/relay-handoff', '/API/AGENT/MAIN/RELAY-HANDOFF/']) {
      assert.deepEqual(allowed(method, route, device.key), { allowed: true, status: 200 });
      for (const key of [phoneKey, viewKey, processKey]) assert.deepEqual(allowed(method, route, key), { allowed: false, status: 403 });
    }
  }
});

test('a half-body POST really received by the home parser cannot replace the complete handoff later used by the model', async t => {
  const h = await seed(t), endpoint = `/api/agent/${h.body.ctx.manager.get('b1').homeIdentity.id}/relay-handoff`;
  const owner = h.home.ctx.identity.relay;
  let received = 0;
  const handle = h.home.ctx.app.handle;
  t.mock.method(h.home.ctx.app, 'handle', function (request, ...args) {
    if (request.method === 'POST' && request.url === endpoint) request.on('data', chunk => { received += chunk.length; });
    return handle.call(this, request, ...args);
  });
  const earlier = h.home.ctx.store.msg.all.all(`dm-${h.body.ctx.manager.get('b1').homeIdentity.id}`)
    .find(row => row.content === 'BODY-BEFORE-CUT');
  const epoch = owner.handoffState(h.mouse).epoch;
  assert.equal((await h.body.bridge.requestData('post', endpoint, { epoch, sinceId: earlier.id, text: 'COMPLETE-HOME-SUMMARY' })).stored, true);
  assert.ok(received > 0, 'the same raw observer sees a complete accepted request');
  const previous = owner.latestHandoff(h.mouse);
  assert.equal(previous.text, 'COMPLETE-HOME-SUMMARY');
  await direct(h, h.home, 'h1', 'HOME-AFTER-COMPLETE-CUT');
  await h.reply('h1');
  const later = h.home.ctx.store.msg.all.all('dm-h1').find(row => row.content === 'HOME-AFTER-COMPLETE-CUT');
  assert.ok(later.id > earlier.id);
  const body = Buffer.from(JSON.stringify({ epoch, sinceId: later.id, text: 'PARTIAL-MUST-NOT-LAND'.repeat(256) }));
  const half = body.subarray(0, Math.floor(body.length / 2));
  received = 0;
  const request = http.request(new URL(endpoint, h.home.base), { method: 'POST', headers: {
    Authorization: `Bearer ${h.body.key}`, 'Content-Type': 'application/json', 'Content-Length': body.length } });
  request.on('error', () => {});
  t.after(() => request.destroy());
  const closed = new Promise(resolve => request.once('close', resolve));
  request.write(half);
  await untilDone(() => received === half.length, 'the actual home parser has received the partial body before disconnect');
  request.destroy();
  await closed;
  assert.deepEqual(owner.latestHandoff(h.mouse), previous);
  await direct(h, h.body, 'b2', 'CURRENT-AFTER-HALF-BODY');
  const context = await carried(h.body, 'b2');
  assert.match(context, /COMPLETE-HOME-SUMMARY/);
  assert.match(context, /HOME-AFTER-COMPLETE-CUT/);
  assert.doesNotMatch(context, /PARTIAL-MUST-NOT-LAND|BODY-BEFORE-CUT|CURRENT-AFTER-HALF-BODY/);
  await h.reply('b2');
});
