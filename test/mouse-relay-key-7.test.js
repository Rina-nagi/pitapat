'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { keysRig } = require('./fixtures/mouse-relay-keys-rig.cjs');

test('pending private mail remains restricted to the body own bound window even while it may read other windows history', async t => {
  const h = await keysRig(t);
  for (const id of ['key-body', 'key-remote']) assert.equal((await h.call('POST', `/api/agent/${id}/chat`,
    { message: `pending-${id}` })).status, 200);
  await h.allowed('key-remote', 'history');
  const all = await h.call('GET', '/api/dm/pending');
  assert.ok(all.body.pending.some(row => row.target === 'key-remote'), 'positive control: another device really has pending private mail');
  const reply = await h.call('GET', '/api/dm/pending', undefined, { token: h.keys.body.key });
  assert.equal(reply.status, 200);
  assert.ok(reply.body.pending.some(row => row.target === 'key-body'));
  assert.equal(reply.body.pending.some(row => row.target === 'key-remote'), false);
});

test('the new relay route only accepts the server App token, never a scoped or device key', async t => {
  const h = await keysRig(t);
  const scoped = h.ctx.scopedTokens.create('key-home');
  for (const token of [scoped, h.keys.body.key]) {
    assert.equal((await h.call('GET', h.endpoint, undefined, { token })).status, 403);
    assert.equal((await h.call('PATCH', h.endpoint, { enabled: false }, { token })).status, 403);
  }
  assert.equal((await h.call('PATCH', h.endpoint, { enabled: false })).status, 200);
  assert.equal((await h.call('GET', h.endpoint)).body.enabled, false);
});
