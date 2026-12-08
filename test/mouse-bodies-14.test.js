'use strict';

const { assert, test } = require('./routes-helpers.cjs');
const path = require('node:path');
const DeviceKeyStore = require('../src/lib/device-keys');
const { MOUSE, BODY, home } = require('./mouse-bodies-fixture.cjs');

test('mouse bodies: C-014 member-origin deletion revokes persisted mouse and window grants', async t => {
  const h = await home(t, 'member');
  assert.equal((await h.add()).status, 200);
  assert.deepEqual((await h.push('device-b', [BODY], h.b.key)).body.accepted, [BODY.id]);
  assert.equal((await h.call('POST', '/api/threads', { name: 'member-before', owner: MOUSE }, { token: h.b.key })).status, 200);
  const keys = new DeviceKeyStore({ file: path.join(h.dir, 'device-keys.json') });
  assert.ok(keys.bindings().find(row => row.id === h.b.id).binding.entries.some(entry => entry.mouse === MOUSE));
  assert.equal((await h.remove()).status, 200);
  assert.equal((await h.call('POST', '/api/threads', { name: 'member-after', owner: MOUSE }, { token: h.b.key })).status, 403);
  assert.ok(!keys.bindings().find(row => row.id === h.b.id).binding.entries.some(entry => entry.mouse === MOUSE || entry.id === BODY.id));
  const repush = await h.push('device-b', [BODY], h.b.key);
  assert.deepEqual(repush.body.accepted, []);
  assert.equal(repush.body.rejected[0].reason, 'taken');
});
