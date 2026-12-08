'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { relayRig } = require('./fixtures/mouse-relay-rig.cjs');
const { keysRig } = require('./fixtures/mouse-relay-keys-rig.cjs');
const { MouseRelay, HANDOFF_LIMIT } = require('../src/lib/mouse-relay');

async function state(t, options) {
  const h = await relayRig(t, options);
  await h.enable(true);
  const id = h.body.ctx.manager.get('b1').homeIdentity.id;
  const endpoint = `/api/agent/${id}/relay-handoff`;
  const get = () => h.body.bridge.requestData('get', endpoint);
  const send = value => h.body.bridge.requestData('post', endpoint, value);
  return { ...h, id, endpoint, get, send, ...(await get()) };
}

test('home handoffs use the original owner, keep only the greater cut and persist the complete record', async t => {
  const h = await state(t);
  assert.deepEqual(await h.get(), { epoch: h.epoch, scope: h.scope, handoff: null });
  const value = { epoch: h.epoch, sinceId: 10, text: 'MEMBER-HANDOFF' };
  assert.deepEqual(await h.send(value), { stored: true, reason: null });
  const expected = { ...value, device: h.body.device, windowId: h.id };
  assert.deepEqual((await h.get()).handoff, expected);
  assert.deepEqual(await h.send(value), { stored: false, reason: 'newer_at_home' });
  assert.deepEqual(await h.send({ ...value, sinceId: 9, text: 'OLD-OFFLINE-HANDOFF' }), { stored: false, reason: 'newer_at_home' });
  assert.deepEqual((await h.get()).handoff, expected);
  const relay = h.home.ctx.identity.relay;
  assert.deepEqual(relay.saveHandoff(h.mouse, { epoch: h.epoch, sinceId: 11, text: 'HOME-HANDOFF', device: null, windowId: 'h1' }),
    { stored: true, reason: null });
  const held = (await h.get()).handoff;
  assert.equal(held.text, 'HOME-HANDOFF');
  assert.equal(held.device, null);
  assert.equal(held.sinceId, 11);
  const raw = h.home.ctx.store.db.prepare('SELECT handoff FROM mouse_relay_active WHERE mouse = ?').get(h.mouse).handoff;
  assert.deepEqual(JSON.parse(raw), held);
  const reopened = new MouseRelay(relay.bodies, h.home.ctx.store);
  t.after(() => reopened.detach());
  assert.deepEqual(reopened.latestHandoff(h.mouse), held);
  assert.equal(reopened.handoffState(h.mouse).scope, h.scope);
  assert.deepEqual(await h.send({ ...value, text: 'OLDER-ARRIVING-AFTER-HOME' }), { stored: false, reason: 'newer_at_home' });
  assert.equal((await h.get()).handoff.text, 'HOME-HANDOFF');
});

test('closing clears the saved handoff and reopening rejects the previous generation still in flight', async t => {
  const h = await state(t);
  const value = { epoch: h.epoch, sinceId: 20, text: 'BEFORE-CLOSE' };
  assert.equal((await h.send(value)).stored, true);
  await h.enable(false);
  assert.equal(h.home.ctx.store.db.prepare('SELECT handoff FROM mouse_relay_active WHERE mouse = ?').get(h.mouse).handoff, null);
  assert.equal((await h.home.call('GET', h.endpoint, undefined, { token: h.body.key })).status, 403);
  assert.equal((await h.home.call('POST', h.endpoint, value, { token: h.body.key })).status, 403);
  await h.enable(true);
  const fresh = await h.get();
  assert.equal(fresh.handoff, null);
  assert.notEqual(fresh.epoch, h.epoch);
  assert.equal(fresh.scope, h.scope, '同一家关开不重编号历史命名空间');
  assert.deepEqual(await h.send(value), { stored: false, reason: 'stale_epoch' });
  assert.equal((await h.get()).handoff, null);
  assert.equal((await h.send({ ...value, epoch: fresh.epoch, text: 'AFTER-REOPEN' })).stored, true);
  assert.equal((await h.get()).handoff.text, 'AFTER-REOPEN');
});

test('a valid handoff replaces unreadable saved data while oversize and invalid writes still preserve the current handoff', async t => {
  const h = await state(t);
  const value = { epoch: h.epoch, sinceId: 30, text: '\u0001'.repeat(HANDOFF_LIMIT) };
  assert.equal((await h.send(value)).stored, true);
  assert.equal((await h.get()).handoff.text.length, HANDOFF_LIMIT);
  for (const invalid of [{ ...value, text: value.text + 'x' }, { ...value, sinceId: -1 },
    { ...value, sinceId: '30' }, { ...value, epoch: '' }, { ...value, extra: true }]) {
    assert.equal((await h.home.call('POST', h.endpoint, invalid, { token: h.body.key })).status, 400);
  }
  assert.equal((await h.get()).handoff.text, value.text);
  for (const bad of ['{unreadable', JSON.stringify({ ...value, sinceId: 999, device: h.body.device })]) {
    h.home.ctx.store.db.prepare('UPDATE mouse_relay_active SET handoff = ? WHERE mouse = ?').run(bad, h.mouse);
    assert.equal((await h.get()).handoff, null);
    assert.equal((await h.home.call('POST', h.endpoint, { ...value, sinceId: 31 }, { token: h.body.key })).status, 200);
    assert.deepEqual((await h.get()).handoff, { ...value, sinceId: 31, device: h.body.device, windowId: h.id });
  }
});

test('handoff endpoints reject other mice, removed bodies and server or process tokens', async t => {
  const h = await state(t);
  const value = { epoch: h.epoch, sinceId: 1, text: 'MUST-NOT-LAND' };
  const processToken = h.home.ctx.scopedTokens.create('h1');
  for (const method of ['GET', 'POST']) {
    const body = method === 'POST' ? value : undefined;
    assert.equal((await h.home.call(method, h.endpoint, body)).status, 403);
    assert.equal((await h.home.call(method, h.endpoint, body, { token: processToken })).status, 403);
  }
  assert.equal((await h.home.call('DELETE', `/api/mouse-bodies/${h.mouse}/${h.body.device}`)).status, 200);
  for (const method of ['GET', 'POST']) {
    assert.equal((await h.home.call(method, h.endpoint, method === 'POST' ? value : undefined, { token: h.body.key })).status, 403);
  }
  assert.equal(h.home.ctx.identity.relay.latestHandoff(h.mouse), null);
});

test('handoff gates reject a different enabled mouse through the shared relay membership check', async t => {
  const h = await keysRig(t);
  const get = (id, key) => h.call('GET', `/api/agent/${id}/relay-handoff`, undefined, { token: key });
  assert.equal((await get('key-remote', h.keys.body.key)).status, 200);
  const own = await get('key-body', h.keys.body.key);
  assert.equal(own.status, 200);
  const value = { epoch: own.body.epoch, sinceId: 1, text: 'OWN-MOUSE' };
  assert.equal((await h.call('POST', '/api/agent/key-body/relay-handoff', value, { token: h.keys.body.key })).status, 200);
  for (const method of ['GET', 'POST']) {
    await t.test(method + ' another enabled mouse', async () => {
      const body = method === 'POST' ? value : undefined;
      for (const id of ['key-other', 'other-key-remote']) {
        assert.equal((await h.call(method, `/api/agent/${id}/relay-handoff`, body, { token: h.keys.body.key })).status, 403);
      }
      assert.equal((await h.call(method, '/api/agent/key-body/relay-handoff', body, { token: h.keys.foreign.key })).status, 403);
    });
  }
});
