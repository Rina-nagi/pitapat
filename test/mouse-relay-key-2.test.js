'use strict';
const test = require('node:test');
const { keysRig } = require('./fixtures/mouse-relay-keys-rig.cjs');

test('a registered enabled body reads another device main pair matches through the real HTTP gate', async t => {
  const h = await keysRig(t);
  await h.allowed('key-remote', 'matches');
});

test('a registered enabled body reads home-local main pair matches through the real HTTP gate', async t => {
  const h = await keysRig(t);
  await h.allowed('key-home', 'matches');
});
