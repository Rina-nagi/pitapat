'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { relayRig, untilDone } = require('./fixtures/mouse-relay-rig.cjs');
const { MEMBER_LEASE_MS } = require('../src/lib/mouse-relay');

async function dispatchAndReply(h, id, marker) {
  const pending = h.body.ctx.dispatcher.dispatchTo(id, marker, 'system');
  await untilDone(() => h.prompts.some(row => row.id === 'b1' && row.text.includes(marker)), 'explicit local window receives the control');
  await h.reply('b1');
  return pending;
}

test('expired workspace and mouse dispatch keep the original error names and never write local stdin', async t => {
  const h = await relayRig(t);
  const cfg = h.body.ctx.manager.get('b1');
  await assert.rejects(h.body.ctx.dispatcher.dispatchTo(cfg.workspace, 'CLOSED-WORKSPACE', 'system'),
    { message: `unknown agent "${cfg.workspace}"` });
  await h.enable(true);
  await dispatchAndReply(h, 'b1', 'EXPLICIT-STDIN-CONTROL');
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  t.after(() => t.mock.timers.reset());
  t.mock.timers.tick(MEMBER_LEASE_MS + 1);
  assert.equal(h.body.bridge.rosterPush.relayFor(h.mouse).expired, true);
  for (const id of [cfg.workspace, h.mouse]) {
    assert.equal(h.body.ctx.identity.recipientIdOf(id, h.body.ctx.manager, null, null), null);
    await assert.rejects(h.body.ctx.dispatcher.dispatchTo(id, `EXPIRED-REJECT-${id}`, 'system'),
      { message: `unknown agent "${id}"` }, 'a null recipient reports the original address');
  }
  assert.deepEqual(h.prompts.filter(row => row.text.includes('EXPIRED-REJECT-')), []);
});

test('expired order dispatch returns the closed workspace shape without routing or waking any local window', async t => {
  const h = await relayRig(t);
  const cfg = h.body.ctx.manager.get('b1'), dispatcher = h.body.ctx.dispatcher;
  const closed = await dispatcher.dispatchTo(cfg.workspace, 'CLOSED-ORDER-SHAPE', 'system', { orderRef: { id: 'TEST-0' } });
  assert.equal(closed, '');
  await untilDone(() => h.prompts.some(row => row.id === 'b1' && row.text.includes('CLOSED-ORDER-SHAPE')), 'the existing closed order failure route has delivered its fallback');
  await h.reply('b1');
  await h.enable(true);
  await dispatchAndReply(h, 'b1', 'ORDER-STDIN-CONTROL');
  const routes = [];
  dispatcher.setSideRouter({ routeWorkspace: async (...args) => { routes.push(args); return { id: 'b1' }; } });
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  t.after(() => t.mock.timers.reset());
  t.mock.timers.tick(MEMBER_LEASE_MS + 1);
  assert.equal(h.body.ctx.identity.recipientIdOf(cfg.workspace, h.body.ctx.manager, null, null), null);
  const result = await dispatcher.dispatchTo(cfg.workspace, 'EXPIRED-ORDER-MUST-NOT-WAKE', 'system', { orderRef: { id: 'TEST-0' } });
  assert.equal(result, closed, 'unavailable recipient keeps the closed workspace return shape');
  assert.deepEqual(routes, [], 'a known null recipient cannot start local side-window routing');
  assert.deepEqual(h.prompts.filter(row => row.text.includes('EXPIRED-ORDER-MUST-NOT-WAKE')), []);
});
