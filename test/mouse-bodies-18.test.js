'use strict';

const { assert, test } = require('./routes-helpers.cjs');
const path = require('node:path');
const DeviceKeyStore = require('../src/lib/device-keys');
const { MOUSE, BODY, home } = require('./mouse-bodies-fixture.cjs');

test('mouse bodies: C-016 binding write failure leaves registration live and mouse authorization intact', async t => {
  const h = await home(t, 'member');
  assert.equal((await h.add()).status, 200);
  assert.deepEqual((await h.push('device-b', [BODY], h.b.key)).body.accepted, [BODY.id]);
  assert.equal((await h.call('POST', '/api/threads', { name: 'failed-remove-before', owner: MOUSE }, { token: h.b.key })).status, 200);
  const before = (await h.call('GET', '/api/mouse-bodies')).body;
  const keys = new DeviceKeyStore({ file: path.join(h.dir, 'device-keys.json') });
  const bound = keys.bindings();
  const failure = t.mock.method(DeviceKeyStore.prototype, 'bindRoster', () => { throw new Error('模拟绑定写口失败'); });
  const removed = await h.remove();
  assert.equal(removed.status, 500);
  assert.equal(failure.mock.callCount(), 1, '真删除入口到达绑定写口');
  failure.mock.restore();
  assert.deepEqual((await h.call('GET', '/api/mouse-bodies')).body, before, '登记还在');
  assert.deepEqual(keys.bindings(), bound);
  assert.ok(h.ctx.manager.get(BODY.id));
  assert.equal((await h.call('POST', '/api/threads', { name: 'failed-remove-after', owner: MOUSE }, { token: h.b.key })).status, 200);
});
