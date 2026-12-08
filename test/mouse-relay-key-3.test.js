'use strict';
const test = require('node:test');
const { keysRig } = require('./fixtures/mouse-relay-keys-rig.cjs');

test('a registered enabled body reads another device main attachment through the shared real HTTP gate', async t => {
  const h = await keysRig(t);
  await h.allowed('key-remote', 'attachment');
});

test('a registered enabled body reads home-local main attachment through the shared real HTTP gate', async t => {
  const h = await keysRig(t);
  await h.allowed('key-home', 'attachment');
});
