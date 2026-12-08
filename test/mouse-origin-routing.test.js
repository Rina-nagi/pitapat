'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { rig, direct, group } = require('./fixtures/mouse-origin-routing-rig.cjs');
const { untilDone } = require('./routes-helpers.cjs');

test('origin-only calls keep direct body turns intact', async t => {
  const h = await rig(t);
  await direct(h, h.body, 'b1', 'DIRECT-BODY');
  for (const name of ['梅', 'M梅', h.mouse]) {
    const marker = `ORIGINAL-${name}`;
    const response = await group(h, name, marker);
    assert.ok(response.body.mentions.every(id => id !== 'mouse-m-b1'));
    await untilDone(() => h.prompts.some(row => row.id === 'o1' && row.text.includes(marker)), 'the original actually reads stdin');
    assert.deepEqual(h.prompts.filter(row => row.text.includes(marker)).map(row => row.id), ['o1']);
    assert.equal(h.prompts.filter(row => row.id === 'b1').length, 1, 'the running body receives no interjection');
    assert.equal(h.body.bridge.delivery.hasPending('b1'), false, 'the group call is not queued for the body either');
    assert.ok(h.body.ctx.manager.runtime('b1').currentJob, 'the direct body turn stays alive');
    await h.reply('o1');
  }
  await h.reply('b1');
  h.original.bridge.destroy();
  const offline = await group(h, '梅', 'ORIGINAL-OFFLINE');
  assert.ok(offline.body.mentions.every(id => id !== 'mouse-m-b1'));
  assert.equal(h.prompts.some(row => row.text.includes('ORIGINAL-OFFLINE')), false, 'offline original never transfers to its body');
  assert.equal(h.body.bridge.delivery.hasPending('b1'), false, 'offline original leaves no deferred body wake');
});
