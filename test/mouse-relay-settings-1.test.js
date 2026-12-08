'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { relayRig } = require('./fixtures/mouse-relay-rig.cjs');
const { keysRig } = require('./fixtures/mouse-relay-keys-rig.cjs');

test('the member App reads the home switch but cannot write it, and an unreachable home is reported unavailable', async t => {
  const h = await relayRig(t);
  await h.enable(true);
  const shown = await h.body.call('GET', h.endpoint);
  assert.equal(shown.status, 200);
  assert.equal(shown.body.available, true);
  assert.equal(shown.body.writable, false);
  assert.equal(shown.body.enabled, true);
  assert.equal(shown.body.copied, true);
  assert.equal((await h.body.call('PATCH', h.endpoint, { enabled: false })).status, 403);
  assert.equal((await h.home.call('GET', h.endpoint)).body.enabled, true);
  h.body.bridge.destroy();
  const unavailable = await h.body.call('GET', h.endpoint);
  assert.equal(unavailable.status, 200);
  assert.equal(unavailable.body.available, false);
  assert.equal(unavailable.body.writable, false);
});

test('switch input is strict and a workspace with no remaining copy cannot be enabled', async t => {
  const h = await keysRig(t);
  for (const value of [{ enabled: 'true' }, { enabled: true, local: true }]) {
    assert.equal((await h.call('PATCH', h.endpoint, value)).status, 400);
  }
  assert.equal((await h.call('GET', h.endpoint)).body.enabled, true);
  assert.equal((await h.call('PATCH', h.endpoint, { enabled: false })).status, 200);
  for (const device of ['relay-body', 'relay-remote']) {
    assert.equal((await h.call('DELETE', `/api/mouse-bodies/${h.mouse}/${device}`)).status, 200);
  }
  const empty = await h.call('GET', h.endpoint);
  assert.equal(empty.body.copied, false);
  assert.equal(empty.body.enabled, false);
  assert.equal((await h.call('PATCH', h.endpoint, { enabled: true })).status, 409);
  assert.equal((await h.call('GET', h.endpoint)).body.enabled, false);
});
