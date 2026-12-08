'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { TOKEN } = require('./routes-helpers.cjs');
const { keysRig } = require('./fixtures/mouse-relay-keys-rig.cjs');

test('disabled relay denies another device history, matches and attachment with the same previously valid body key', async t => {
  const h = await keysRig(t);
  for (const kind of ['history', 'matches', 'attachment']) await h.allowed('key-home', kind);
  assert.equal((await h.call('PATCH', h.endpoint, { enabled: false })).status, 200);
  await h.denied('key-home');
});

test('an enabled body key cannot read a different mouse history, matches or attachment', async t => {
  const h = await keysRig(t);
  for (const kind of ['history', 'matches', 'attachment']) {
    await h.allowed('key-home', kind);
    await h.allowed('key-other', kind, TOKEN);
  }
  await h.denied('key-other');
});
