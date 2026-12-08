'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { relayRig, direct, untilDone } = require('./fixtures/mouse-relay-rig.cjs');
const { MEMBER_LEASE_MS } = require('../src/lib/mouse-relay');

test('after a 121-second blip the same member window keeps its session when the home active record never changed', async t => {
  const h = await relayRig(t);
  await h.enable(true);
  await direct(h, h.body, 'b1', 'UNCHANGED-ACTIVE-FIRST');
  await h.reply('b1');
  const session = h.body.ctx.manager.runtime('b1').sessionId;
  await direct(h, h.body, 'b1', 'UNCHANGED-ACTIVE-CONTROL');
  await h.reply('b1');
  assert.equal(h.body.ctx.manager.runtime('b1').sessionId, session);
  const active = await h.active();
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  t.after(() => t.mock.timers.reset());
  t.mock.timers.tick(MEMBER_LEASE_MS + 1000);
  assert.equal(h.body.bridge.rosterPush.relayFor(h.mouse).expired, true);
  assert.equal(h.body.ctx.identity.originalStatus(h.body.ctx.manager.get('b1'), h.body.ctx.manager), false);
  assert.deepEqual(await h.active(), active, 'home retained this exact active device and window');
  await h.body.push();
  assert.equal(h.body.bridge.rosterPush.relayFor(h.mouse).expired, false);
  await direct(h, h.body, 'b1', 'UNCHANGED-ACTIVE-AFTER-BLIP');
  await h.reply('b1');
  assert.equal(h.body.ctx.manager.runtime('b1').sessionId, session,
    'same-window next message keeps the session after an unchanged home record');
});

test('a home active record that changed away and back between projections still requires a new member session', async t => {
  const h = await relayRig(t, { bodyCommandHandlers: {} });
  await h.enable(true);
  await direct(h, h.body, 'b1', 'CHANGED-AWAY-FIRST');
  await h.reply('b1');
  const session = h.body.ctx.manager.runtime('b1').sessionId;
  await h.body.push();
  const before = structuredClone(h.body.bridge.rosterPush.relayFor(h.mouse));
  const push = t.mock.method(h.body.bridge.rosterPush, 'push', async () => null);
  await direct(h, h.home, 'h1', 'CHANGED-AWAY-HOME');
  await h.reply('h1');
  assert.equal((await h.active()).device, null);
  assert.deepEqual(h.body.bridge.rosterPush.relayFor(h.mouse), before, 'the member has not received the intermediate home projection');
  assert.equal((await h.body.call('POST', '/api/agent/b1/chat', { message: 'CHANGED-AWAY-RETURN' })).status, 200);
  assert.deepEqual(await h.active(), before.active, 'home returned to the original device and window');
  assert.equal(h.body.ctx.manager.runtime('b1').sessionId, session, 'lost stop commands and suspended projections have not changed the member session');
  push.mock.restore();
  await h.body.push();
  await h.poll();
  await untilDone(() => h.prompts.some(row => row.id === 'b1' && row.text.includes('CHANGED-AWAY-RETURN')), 'the returned private line reaches the member');
  await h.reply('b1');
  const returned = h.body.ctx.manager.runtime('b1').sessionId;
  assert.notEqual(returned, session, 'real intervening home changes require a new session even when the final target matches');
  await direct(h, h.body, 'b1', 'CHANGED-AWAY-STABLE-AFTER');
  await h.reply('b1');
  assert.equal(h.body.ctx.manager.runtime('b1').sessionId, returned, 'the next unchanged projection cannot request a second handoff');
});
