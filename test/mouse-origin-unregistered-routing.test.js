'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { rig, direct, group } = require('./fixtures/mouse-origin-routing-rig.cjs');
const { untilDone } = require('./routes-helpers.cjs');

test('without a body registration the previous mouse call and explicit window DM still work', async t => {
  const h = await rig(t, { registered: false });
  await direct(h, h.body, 'b1', 'SEPARATE-DIRECT');
  await h.reply('b1');
  await group(h, '梅', 'UNREGISTERED-ORIGINAL');
  await untilDone(() => h.prompts.some(row => row.id === 'o1' && row.text.includes('UNREGISTERED-ORIGINAL')), 'the existing mouse name still reaches its original window');
  assert.deepEqual(h.prompts.filter(row => row.text.includes('UNREGISTERED-ORIGINAL')).map(row => row.id), ['o1']);
  await h.reply('o1');
});
