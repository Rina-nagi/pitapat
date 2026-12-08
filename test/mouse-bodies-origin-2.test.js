'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { originHome, originRegistration, originChange, MOUSE } = require('./mouse-bodies-fixture.cjs');

test('origin: rejects a local workspace without the claimed mouse identity without changing data', async t => {
  const h = await originHome(t, { claim: false });
  const before = h.snapshot(), registration = originRegistration(h);
  const reply = await h.swap();
  assert.equal(reply.status, 409);
  assert.match(reply.body.error, /认领/);
  assert.deepEqual(h.snapshot(), before);
  assert.deepEqual((await h.call('GET', '/api/mouse-bodies')).body.mice, []);
  assert.equal(originRegistration(h), registration);
  assert.equal(originChange(h.db), null);
  assert.equal((await h.call('POST', '/api/mouse-bodies', { mouse: MOUSE, device: 'device-b' })).status, 200);
});

test('origin: rejects a source already registered as a body without changing data', async t => {
  const h = await originHome(t);
  assert.equal((await h.call('POST', '/api/mouse-bodies', { mouse: MOUSE, device: 'device-a' })).status, 200);
  const before = h.snapshot(), bodies = (await h.call('GET', '/api/mouse-bodies')).body, registration = originRegistration(h);
  const reply = await h.swap();
  assert.equal(reply.status, 409);
  assert.match(reply.body.error, /已是.*身体/);
  assert.deepEqual(h.snapshot(), before);
  assert.deepEqual((await h.call('GET', '/api/mouse-bodies')).body, bodies);
  assert.equal(originRegistration(h), registration);
  assert.equal(originChange(h.db), null);
  assert.equal((await h.call('POST', '/api/mouse-bodies', { mouse: MOUSE, device: 'device-b' })).status, 200);
});

test('origin: rejects a source that is not a member without changing data', async t => {
  const h = await originHome(t);
  const before = h.snapshot(), registration = originRegistration(h);
  const reply = await h.swap({ mouse: MOUSE, workspaceId: 'origin-local', device: 'not-a-member' });
  assert.equal(reply.status, 409);
  assert.match(reply.body.error, /不是.*成员/);
  assert.deepEqual(h.snapshot(), before);
  assert.deepEqual((await h.call('GET', '/api/mouse-bodies')).body.mice, []);
  assert.equal(originRegistration(h), registration);
  assert.equal(originChange(h.db), null);
  assert.equal((await h.call('POST', '/api/mouse-bodies', { mouse: MOUSE, device: 'device-b' })).status, 200);
});
