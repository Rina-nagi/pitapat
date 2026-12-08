'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const { seed, saved, metadata, unreadableCut } = require('./fixtures/relay-handoff-network.cjs');
const { direct, carried, untilDone } = require('./fixtures/mouse-relay-rig.cjs');
const { write } = require('./fixtures/relay-handoff-write.cjs');

test('an unreadable local cut is not supplemented and still carries the good home handoff or the legacy local one (legacy empty window)', async t => {
  for (const hasHome of [true, false]) await t.test(`legacy empty window, ${hasHome ? 'home available' : 'home empty'}`, t => unreadableCut(t, 'legacy empty window', hasHome));
});

test('an over-limit real local opening never reaches the relay wire and is still used in full by a sufficiently large real carry plan', async t => {
  const h = await seed(t);
  const positive = await write(h, h.body, 'b1', 'SMALL-BODY-CONTROL');
  await untilDone(() => metadata(positive).sent, 'the normal-size sender has received the real successful publish response');
  assert.equal(saved(h).text, 'SMALL-BODY-CONTROL');
  assert.ok(h.wire.events.some(row => row.method === 'POST' && row.status === 200));
  h.wire.events.length = 0;
  t.mock.method(h.body.ctx.manager.companionActive().carry, 'windowSize', () => 2000000);
  const text = 'OVERSIZE-BODY-BEGIN\n' + 'x'.repeat(512 * 1024) + '\nOVERSIZE-BODY-END';
  const file = await write(h, h.body, 'b1', text);
  assert.ok(fs.readFileSync(file, 'utf8').includes(text));
  assert.equal(h.wire.events.length, 0);
  assert.equal(metadata(file).sent, false);
  await direct(h, h.body, 'b2', 'CURRENT-WITH-LARGE-LOCAL');
  const context = await carried(h.body, 'b2');
  assert.ok(context.includes(text), 'the actual forged model session retains the complete large local handoff');
  assert.doesNotMatch(context, /SMALL-BODY-CONTROL|OLD-HOME-SUMMARY|BODY-BEFORE-CUT|CURRENT-WITH-LARGE-LOCAL/);
  assert.equal(h.wire.events.length, 0);
  assert.equal(saved(h).text, 'SMALL-BODY-CONTROL');
  await h.reply('b2');
});
