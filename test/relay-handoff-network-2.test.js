'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { seed, saved, metadata } = require('./fixtures/relay-handoff-network.cjs');
const { direct, carried, untilDone } = require('./fixtures/mouse-relay-rig.cjs');
const { write } = require('./fixtures/relay-handoff-write.cjs');

test('closing while an old POST is in flight clears home, and reopening uses the local handoff without republishing its retired generation', async t => {
  const h = await seed(t), gate = h.wire.hold('POST', 'before');
  const file = await write(h, h.body, 'b1', 'LOCAL-RETIRED-SUMMARY');
  await untilDone(() => gate.arrived, 'the complete old send is held');
  await h.enable(false);
  assert.equal(saved(h), null);
  gate.release();
  await untilDone(() => gate.event.status === 403, 'the real home rejects the late send while closed');
  await direct(h, h.home, 'h1', 'HOME-WHILE-CLOSED');
  await h.reply('h1');
  await h.enable(true);
  assert.equal(saved(h), null);
  h.wire.events.length = 0;
  await direct(h, h.body, 'b2', 'CURRENT-AFTER-REOPEN');
  const context = await carried(h.body, 'b2');
  assert.match(context, /LOCAL-RETIRED-SUMMARY/);
  assert.match(context, /HOME-WHILE-CLOSED/);
  assert.doesNotMatch(context, /OLD-HOME-SUMMARY|BODY-BEFORE-CUT|CURRENT-AFTER-REOPEN/);
  assert.deepEqual(h.wire.events.map(row => row.method), ['GET']);
  assert.equal(metadata(file).sent, false);
  assert.equal(saved(h), null);
  await h.reply('b2');
});

for (const phase of ['before', 'after']) test(`a home GET held ${phase} home handles it falls back to local carry after closing`, async t => {
  const h = await seed(t);
  await write(h, h.body, 'b1', 'LOCAL-BODY-SUMMARY');
  await untilDone(() => saved(h)?.text === 'LOCAL-BODY-SUMMARY', 'the local handoff was genuinely sent');
  await direct(h, h.home, 'h1', 'HOME-RAW-NOT-LOCAL');
  await h.reply('h1');
  await write(h, h.home, 'h1', 'REMOTE-NOT-LOCAL-SUMMARY');
  await untilDone(() => saved(h)?.text === 'REMOTE-NOT-LOCAL-SUMMARY', 'the home has a different later handoff');
  const gate = h.wire.hold('GET', phase);
  assert.equal((await h.body.call('POST', '/api/agent/b2/chat', { message: 'CURRENT-WHILE-GET-HELD' })).status, 200);
  await h.poll();
  await untilDone(() => phase === 'before' ? gate.arrived : gate.result?.handoff?.text === 'REMOTE-NOT-LOCAL-SUMMARY',
    `the real GET is held ${phase} home handles it`);
  await h.enable(false);
  gate.release();
  await untilDone(() => h.prompts.some(row => row.id === 'b2' && row.text.includes('CURRENT-WHILE-GET-HELD')), 'the local-only round actually reaches model stdin');
  assert.equal(gate.event.status, phase === 'before' ? 403 : 200);
  assert.equal(saved(h), null);
  const context = await carried(h.body, 'b2');
  assert.match(context, /LOCAL-BODY-SUMMARY/);
  assert.doesNotMatch(context, /REMOTE-NOT-LOCAL-SUMMARY|HOME-RAW-NOT-LOCAL|CURRENT-WHILE-GET-HELD/);
  await h.reply('b2');
});
