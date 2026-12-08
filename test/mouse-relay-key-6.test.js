'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { keysRig } = require('./fixtures/mouse-relay-keys-rig.cjs');

test('a case-folded roster name clash is rejected and cannot read the actual home-local window', async t => {
  const h = await keysRig(t);
  for (const kind of ['history', 'matches', 'attachment']) await h.allowed('key-home', kind);
  const push = await h.push('relay-body', [{ ...h.entry('key-clash'), name: 'KEY-OTHER' }], h.keys.body.key);
  assert.deepEqual(push.accepted, []);
  assert.ok(push.rejected.some(row => row.reason === 'taken'));
  await h.denied('key-other');
});

test('a bound device that is neither origin nor body cannot use the extra history reads', async t => {
  const h = await keysRig(t);
  for (const kind of ['history', 'matches', 'attachment']) await h.allowed('key-home', kind);
  await h.denied('key-home', h.keys.foreign.key);
});
