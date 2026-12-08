'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { seed, saved, metadata, offlineWrite } = require('./fixtures/relay-handoff-network.cjs');
const { direct, carried, untilDone } = require('./fixtures/mouse-relay-rig.cjs');
const { write } = require('./fixtures/relay-handoff-write.cjs');

for (const newerAtHome of [false, true]) test(`offline handoffs are supplemented before reading home${newerAtHome ? ' without overwriting a newer home cut' : ' and their real model input includes the later original'}`, async t => {
  const h = await seed(t), file = await offlineWrite(h);
  await direct(h, h.home, 'h1', 'HOME-AFTER-CUT');
  await h.reply('h1');
  if (newerAtHome) {
    await write(h, h.home, 'h1', 'NEW-HOME-SUMMARY');
    await untilDone(() => saved(h)?.text === 'NEW-HOME-SUMMARY', 'the home has saved its later cut');
  }
  h.wire.offline = false;
  h.wire.events.length = 0;
  await direct(h, h.body, 'b2', 'CURRENT-AFTER-RECONNECT');
  const context = await carried(h.body, 'b2');
  assert.deepEqual(h.wire.events.map(row => row.method), ['POST', 'GET']);
  assert.equal(metadata(file).sent, true);
  assert.equal(saved(h).text, newerAtHome ? 'NEW-HOME-SUMMARY' : 'BODY-OFFLINE-SUMMARY');
  if (newerAtHome) {
    assert.match(context, /NEW-HOME-SUMMARY/);
    assert.doesNotMatch(context, /BODY-OFFLINE-SUMMARY|HOME-AFTER-CUT/);
  } else {
    assert.match(context, /BODY-OFFLINE-SUMMARY/);
    assert.match(context, /HOME-AFTER-CUT/);
  }
  assert.doesNotMatch(context, /OLD-HOME-SUMMARY|BODY-BEFORE-CUT|CURRENT-AFTER-RECONNECT/);
  await h.reply('b2');
});

test('an in-flight older member POST leaves the previous home handoff and original visible, then cannot replace a newer home write', async t => {
  const h = await seed(t), gate = h.wire.hold('POST', 'before');
  const file = await write(h, h.body, 'b1', 'INFLIGHT-BODY-SUMMARY');
  await untilDone(() => gate.arrived, 'the complete member POST is actually held before reaching home');
  assert.equal(saved(h).text, 'OLD-HOME-SUMMARY');
  await direct(h, h.home, 'h1', 'HOME-AFTER-INFLIGHT');
  const homeContext = await carried(h.home, 'h1');
  assert.match(homeContext, /OLD-HOME-SUMMARY/);
  assert.match(homeContext, /BODY-BEFORE-CUT/);
  assert.doesNotMatch(homeContext, /INFLIGHT-BODY-SUMMARY|HOME-AFTER-INFLIGHT/);
  await h.reply('h1');
  await write(h, h.home, 'h1', 'NEW-HOME-SUMMARY');
  await untilDone(() => saved(h)?.text === 'NEW-HOME-SUMMARY', 'the later home write has committed');
  gate.release();
  await untilDone(() => metadata(file).sent, 'the old POST has received its actual newer-at-home response');
  assert.equal(saved(h).text, 'NEW-HOME-SUMMARY');
  await direct(h, h.body, 'b2', 'CURRENT-AFTER-OLD-SEND');
  const context = await carried(h.body, 'b2');
  assert.match(context, /NEW-HOME-SUMMARY/);
  assert.doesNotMatch(context, /INFLIGHT-BODY-SUMMARY|BODY-BEFORE-CUT|CURRENT-AFTER-OLD-SEND/);
  await h.reply('b2');
});
