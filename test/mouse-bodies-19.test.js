'use strict';

const { assert, crypto, test } = require('./routes-helpers.cjs');
const path = require('node:path');
const DeviceKeyStore = require('../src/lib/device-keys');
const MouseBodies = require('../src/lib/mouse-bodies');
const { MOUSE, BODY, home } = require('./mouse-bodies-fixture.cjs');

for (const state of ['active', 'revoked', 'replacement']) {
  test(`mouse bodies: C-016 deletion only notifies and sweeps a still-active registration (${state})`, async t => {
    const events = [];
    const onRemoved = MouseBodies.prototype.onRemoved;
    t.mock.method(MouseBodies.prototype, 'onRemoved', function(listener) {
      return onRemoved.call(this, (...args) => { events.push('notify'); listener(...args); });
    });
    const h = await home(t, 'member');
    assert.equal((await h.add()).status, 200);
    let entry = BODY;
    let key = h.b.key;
    if (state !== 'active') {
      assert.equal((await h.call('DELETE', `/api/device-keys/${h.b.id}`)).status, 200);
      assert.equal((await h.push('device-a', [], h.a.key)).status, 200);
      key = undefined;
      if (state === 'replacement') {
        const issued = await h.call('POST', '/api/device-keys', { name: '独立的新成员', issueId: crypto.randomUUID() });
        assert.equal(issued.status, 200);
        key = issued.body.key;
      }
      entry = { ...BODY, id: 'independent-window', name: '普通成员窗', mouseName: '普通成员鼠', mouseAliases: [] };
    }
    const pushed = await h.push('device-b', [entry], key);
    assert.deepEqual(pushed.body.accepted, [entry.id], '普通窗按原有规则收下，不借用已失效的身体登记');
    const keys = new DeviceKeyStore({ file: path.join(h.dir, 'device-keys.json') });
    const before = keys.bindings();
    const write = t.mock.method(DeviceKeyStore.prototype, 'bindRoster');
    const unregister = h.ctx.manager.unregisterBridged.bind(h.ctx.manager);
    t.mock.method(h.ctx.manager, 'unregisterBridged', id => {
      if (id === entry.id) {
        assert.ok(h.ctx.manager.get(id), '撤窗时该窗仍在');
        events.push('unregister');
      }
      return unregister(id);
    });
    assert.equal((await h.remove()).status, 200);
    assert.equal(write.mock.callCount(), state === 'active' ? 1 : 0, '失效登记不写任何钥匙绑定');
    assert.equal((await h.call('GET', '/api/roster?group=app')).body.roster.some(row => row.id === entry.id), state !== 'active',
      state === 'active' ? '有效登记删除后已撤窗' : '失效登记删除后，那扇还在');
    assert.equal(Boolean(h.ctx.manager.get(entry.id)), state !== 'active');
    assert.equal(events.includes('notify'), state === 'active', '只有有效登记通知删除消费者');
    assert.deepEqual(events.filter(event => event === 'unregister'), state === 'active' ? ['unregister'] : [], '只有有效登记撤窗一次');
    if (state === 'active') assert.ok(events.indexOf('notify') < events.indexOf('unregister'), '先通知再撤窗');
    if (state !== 'active') assert.deepEqual(keys.bindings(), before, '权威读口确认全部绑定未改');
    const restored = new MouseBodies({ file: path.join(h.dir, 'mouse-bodies.json'), workspaces: () => h.workspaces,
      bindings: () => keys.bindings(), writeBinding: (id, binding) => keys.bindRoster(id, binding), say: () => {} });
    assert.deepEqual(restored.list({}).mice, [{ mouse: MOUSE, origin: { workspaceId: MOUSE, device: 'device-a' }, devices: [] }]);
    assert.deepEqual((await h.call('GET', '/api/mouse-bodies')).body, restored.list({}), '磁盘与HTTP权威登记读口一致');
  });
}
