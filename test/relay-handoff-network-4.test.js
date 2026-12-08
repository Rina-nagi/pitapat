'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { seed, saved, metadata, unreadableCut } = require('./fixtures/relay-handoff-network.cjs');
const { direct, untilDone } = require('./fixtures/mouse-relay-rig.cjs');
const { write } = require('./fixtures/relay-handoff-write.cjs');

test('an unreadable local cut is not supplemented and still carries the good home handoff or the legacy local one (invalid JSON)', async t => {
  for (const hasHome of [true, false]) await t.test(`invalid JSON, ${hasHome ? 'home available' : 'home empty'}`, t => unreadableCut(t, 'invalid JSON', hasHome));
});

test('closed mice, side windows and another workspace write locally without sending or fetching relay handoffs, using the same wire observer positive control', async t => {
  const h = await seed(t, { bodyExtras: true });
  const positive = await write(h, h.body, 'b1', 'WIRE-POSITIVE-SUMMARY');
  await untilDone(() => metadata(positive).sent, 'the positive sender has received the real successful publish response');
  assert.equal(saved(h).text, 'WIRE-POSITIVE-SUMMARY');
  assert.ok(h.wire.events.some(row => row.method === 'POST' && row.status === 200));
  h.wire.events.length = 0;
  await h.enable(false);
  await direct(h, h.body, 'b1', 'CLOSED-MAIN');
  await h.reply('b1');
  await write(h, h.body, 'b1', 'CLOSED-LOCAL-SUMMARY');
  assert.equal(h.wire.events.length, 0);
  await h.enable(true);
  for (const id of ['b-side', 'z-other']) {
    await direct(h, h.body, id, `LOCAL-${id}`);
    await h.reply(id);
    await write(h, h.body, id, `SUMMARY-${id}`);
    assert.equal(h.wire.events.length, 0);
  }
  assert.equal(saved(h), null);
});
