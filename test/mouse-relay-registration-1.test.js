'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { relayRig, direct } = require('./fixtures/mouse-relay-rig.cjs');
const { originHome, MOUSE } = require('./mouse-bodies-fixture.cjs');

test('deleting the active body clears its home claim and returns named ownership to the origin', async t => {
  const h = await relayRig(t);
  await h.enable(true);
  await direct(h, h.body, 'b1', 'BODY-BEFORE-REGISTRATION-REMOVAL');
  await h.reply('b1');
  assert.equal((await h.active()).device, h.body.device);
  assert.equal((await h.home.call('DELETE', `/api/mouse-bodies/${h.mouse}/${h.body.device}`)).status, 200);
  assert.deepEqual(await h.active(), { device: null, workspaceId: 'home-space', windowId: null });
  assert.equal(h.home.ctx.identity.resolveWindow('梅', h.home.ctx.manager)?.id, 'h1');
  assert.equal(h.home.ctx.store.db.prepare('SELECT target FROM mouse_relay_active WHERE mouse = ?').get(h.mouse).target, null);
});

test('changing the origin preserves the enabled switch and a still-valid body claim, then reopening without a claim uses the new origin', async t => {
  const h = await originHome(t, { registered: true, localCount: 0, sourceCount: 0, claim: false });
  const endpoint = `/api/mouse-bodies/${MOUSE}/relay`;
  assert.equal((await h.call('PATCH', endpoint, { enabled: true })).status, 200);
  assert.equal((await h.call('POST', '/api/agent/body-b/chat', { message: 'BODY-BEFORE-ORIGIN-CHANGE' })).status, 200);
  const before = (await h.call('GET', endpoint)).body.active;
  assert.equal(before.device, 'device-b');
  assert.equal((await h.claimIdentity(MOUSE)).status, 200);
  const changed = await h.swap();
  assert.equal(changed.status, 200);
  const after = await h.call('GET', endpoint);
  assert.equal(after.body.enabled, true);
  assert.deepEqual(after.body.active, before);
  assert.equal((await h.call('PATCH', endpoint, { enabled: false })).status, 200);
  assert.equal((await h.call('PATCH', endpoint, { enabled: true })).status, 200);
  assert.deepEqual((await h.call('GET', endpoint)).body.active,
    { device: null, workspaceId: h.targetScope.workspaceId, windowId: null });
});
