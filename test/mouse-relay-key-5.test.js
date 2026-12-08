'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { TOKEN } = require('./routes-helpers.cjs');
const { keysRig } = require('./fixtures/mouse-relay-keys-rig.cjs');

test('a same-mouse side window stays forbidden for history, matches and attachment', async t => {
  const h = await keysRig(t);
  for (const kind of ['history', 'matches', 'attachment']) {
    await h.allowed('key-home', kind);
    await h.allowed('key-side', kind, TOKEN);
  }
  await h.denied('key-side');
});

test('removing the body immediately revokes all three extra history reads', async t => {
  const h = await keysRig(t);
  for (const kind of ['history', 'matches', 'attachment']) await h.allowed('key-home', kind);
  assert.equal((await h.call('DELETE', `/api/mouse-bodies/${h.mouse}/relay-body`)).status, 200);
  await h.denied('key-home');
});
