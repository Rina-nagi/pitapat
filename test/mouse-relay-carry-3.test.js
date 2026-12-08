'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { relayRig, carried, direct, untilDone } = require('./fixtures/mouse-relay-rig.cjs');
const { write } = require('./fixtures/relay-handoff-write.cjs');

test('member carry uses the newer published home handoff instead of its older local handoff', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.parse('2026-12-01T00:00:00Z') });
  t.after(() => t.mock.timers.reset());
  const h = await relayRig(t);
  await h.enable(true);
  await direct(h, h.home, 'h1', 'BEFORE-MEMBER-SUMMARY');
  await h.reply('h1');
  await direct(h, h.body, 'b1', 'OLD-MEMBER-ORIGINAL');
  await h.reply('b1');
  await write(h, h.body, 'b1', 'MEMBER-LOCAL-OLDER-SUMMARY');
  await untilDone(() => h.home.ctx.identity.relay.latestHandoff(h.mouse)?.text === 'MEMBER-LOCAL-OLDER-SUMMARY', 'the older member opening really reached home');
  t.mock.timers.setTime(Date.parse('2026-12-02T12:00:00Z'));
  await direct(h, h.home, 'h1', 'AFTER-MEMBER-BEFORE-HOME-SUMMARY');
  await h.reply('h1');
  t.mock.timers.setTime(Date.parse('2026-12-03T00:00:00Z'));
  await write(h, h.home, 'h1', 'REMOTE-HOME-NEWER-SUMMARY');
  await untilDone(() => h.home.ctx.identity.relay.latestHandoff(h.mouse)?.text === 'REMOTE-HOME-NEWER-SUMMARY', 'the newer home opening is published');
  await direct(h, h.home, 'h1', 'AFTER-HOME-SUMMARY');
  await h.reply('h1');
  await direct(h, h.body, 'b1', 'MEMBER-USES-HOME-SUMMARY');
  assert.equal((await h.active()).device, h.body.device, 'a returning member user claim must not expire before its first renewed presence');
  const context = await carried(h.body, 'b1');
  assert.match(context, /REMOTE-HOME-NEWER-SUMMARY/);
  assert.match(context, /AFTER-HOME-SUMMARY/);
  assert.doesNotMatch(context, /MEMBER-LOCAL-OLDER-SUMMARY|AFTER-MEMBER-BEFORE-HOME-SUMMARY|BEFORE-MEMBER-SUMMARY|OLD-MEMBER-ORIGINAL|MEMBER-USES-HOME-SUMMARY/);
  await h.reply('b1');
});

test('overflowing cross-device originals keep the latest fitting tail using the existing capacity input', async t => {
  const h = await relayRig(t);
  await h.enable(true);
  for (let index = 0; index < 8; index++) {
    await direct(h, h.home, 'h1', `OVERFLOW-${index}:` + '中'.repeat(40));
    await h.reply('h1');
  }
  const carry = h.body.ctx.manager.companionActive().carry;
  t.mock.method(carry, 'windowSize', async () => 140);
  const notices = [];
  h.body.ctx.manager.on('flow', row => { if (row.showInConversation) notices.push(row.text); });
  await direct(h, h.body, 'b1', 'MEMBER-OVERFLOW-CURRENT');
  const context = await carried(h.body, 'b1');
  assert.match(context, /OVERFLOW-7:/);
  assert.doesNotMatch(context, /OVERFLOW-0:/);
  assert.ok(notices.some(text => text.includes('更早的装不下，没带')));
  await h.reply('b1');
});
