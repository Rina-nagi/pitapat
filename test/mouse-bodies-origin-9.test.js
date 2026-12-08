'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const DeviceKeys = require('../src/lib/device-keys');
const { home, originHome, pendingOrigin, originRegistration, originChange, MOUSE, BODY } = require('./mouse-bodies-fixture.cjs');

test('origin: an add retry repairs the failed roster write before reporting success', async t => {
  const h = await home(t, 'local');
  assert.deepEqual((await h.push('device-b', [BODY], h.b.key)).body.accepted, []);
  const deny = t.mock.method(DeviceKeys.prototype, 'bindRoster', () => { throw new Error('fixture_roster_denied'); });
  assert.equal((await h.add()).status, 500);
  assert.equal(h.ctx.manager.get(BODY.id), null);
  const saved = (await h.call('GET', '/api/mouse-bodies')).body;
  assert.deepEqual(saved.mice[0].devices, ['device-b']);
  deny.mock.restore();
  assert.equal((await h.add()).status, 200);
  assert.ok(h.ctx.manager.get(BODY.id));
  const keys = new DeviceKeys({ file: path.join(h.dir, 'device-keys.json') });
  assert.deepEqual(keys.bindings().find(row => row.id === h.b.id).binding.entries.map(entry => entry.id), [BODY.id]);
  assert.equal((await h.add()).status, 200);
  assert.deepEqual((await h.call('GET', '/api/mouse-bodies')).body, saved);
  assert.deepEqual(keys.bindings().find(row => row.id === h.b.id).binding.entries.map(entry => entry.id), [BODY.id]);
});

test('origin: a pending retry restores the previous registration when the target loses its identity', async t => {
  const h = await originHome(t, { registered: true }), registration = originRegistration(h);
  await pendingOrigin(h);
  const before = h.snapshot();
  assert.equal((await h.claimIdentity(null)).status, 200);
  const retry = await h.swap();
  assert.equal(retry.status, 409);
  assert.match(retry.body.error, /认领/);
  assert.deepEqual(h.snapshot(), before);
  assert.equal(originRegistration(h), registration);
  assert.equal(originChange(h.db), null);
  assert.equal((await h.call('POST', '/api/mouse-bodies', { mouse: MOUSE, device: 'device-b' })).status, 200);
  assert.equal((await h.claimIdentity(MOUSE)).status, 200);
  assert.equal((await h.swap()).status, 200);
  assert.notDeepEqual(h.snapshot(), before, '同一权威快照在合法迁移时确实发生变化');
  assert.equal((await h.exportLocal()).body.entries.length, 3);
});

test('origin: a pending retry rejects a replaced source binding and releases its registration lock', async t => {
  const h = await originHome(t, { registered: true }), registration = originRegistration(h);
  await pendingOrigin(h);
  const before = h.snapshot();
  assert.equal((await h.call('DELETE', `/api/device-keys/${h.a.id}`)).status, 200);
  const replacement = await h.call('POST', '/api/device-keys', { name: '替代成员A', issueId: randomUUID() });
  assert.equal(replacement.status, 200);
  assert.equal((await h.push('device-a', [], replacement.body.key)).status, 200);
  const retry = await h.swap();
  assert.equal(retry.status, 409);
  assert.match(retry.body.error, /绑定已改变/);
  assert.deepEqual(h.snapshot(), before);
  assert.equal(originRegistration(h), registration);
  assert.equal(originChange(h.db), null);
  assert.equal((await h.call('POST', '/api/mouse-bodies', { mouse: MOUSE, device: 'device-b' })).status, 200);
});
