'use strict';

const { assert, crypto, test } = require('./routes-helpers.cjs');
const path = require('node:path');
const DeviceKeyStore = require('../src/lib/device-keys');
const MouseBodies = require('../src/lib/mouse-bodies');
const { MOUSE, BODY, home } = require('./mouse-bodies-fixture.cjs');

test('mouse bodies: C-015 only backend registration renews the body key and persists the new reference', async t => {
  const h = await home(t, 'local');
  const initial = await h.add();
  assert.equal(initial.status, 200);
  assert.equal((await h.call('DELETE', `/api/device-keys/${h.b.id}`)).status, 200);
  const issued = await h.call('POST', '/api/device-keys', { name: '重新登记的身体', issueId: crypto.randomUUID() });
  assert.equal(issued.status, 200);
  const key = issued.body.key;
  assert.deepEqual((await h.push('device-b', [], key)).body.accepted, []);
  assert.equal((await h.call('POST', '/api/threads', { name: 'renew-before', owner: MOUSE }, { token: key })).status, 403);
  assert.deepEqual((await h.add()).body.mouse, initial.body.mouse, '换钥匙仍只有一个设备、原居不变');
  assert.deepEqual((await h.push('device-b', [BODY], key)).body.accepted, [BODY.id]);
  assert.equal((await h.call('POST', '/api/threads', { name: 'renew-after', owner: MOUSE }, { token: key })).status, 200);
  const keys = new DeviceKeyStore({ file: path.join(h.dir, 'device-keys.json') });
  const restored = new MouseBodies({ file: path.join(h.dir, 'mouse-bodies.json'), workspaces: () => h.workspaces,
    bindings: () => keys.bindings(), writeBinding: (id, binding) => keys.bindRoster(id, binding), say: () => {} });
  assert.equal(restored.view().contains(MOUSE, 'device-b'), true, '新实例从权威登记和钥匙读口认新引用');
  assert.deepEqual(restored.list({}).mice, [initial.body.mouse]);
});
