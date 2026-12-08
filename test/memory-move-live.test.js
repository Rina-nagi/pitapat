'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { connected, backfill } = require('./archive-move-fixture.cjs');
const { seedThreeMemories, verifyMovedMemories } = require('./memory-move-fixture.cjs');

test('SSH 两台真后台：三条记忆保真、真设备钥匙收下，成员备份挪开且不再发送', async t => {
  const h = await connected(t);
  backfill(h.home); backfill(h.peer);
  const before = seedThreeMemories(h.peer);
  await h.move.run();
  await verifyMovedMemories(h.home, h.peer, before);
  assert.equal(h.selection.moveProgress('local').categories.memory.status, 'done');
  const sent = h.calls.length;
  await h.move.run();
  assert.equal(h.calls.length, sent);
});
