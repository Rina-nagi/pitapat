'use strict';

const { assert, test } = require('./routes-helpers.cjs');
const conversationScope = require('../kit/core/conversationArchive/conversationScope');
const { MOUSE, BODY, ORIGIN, home } = require('./mouse-bodies-fixture.cjs');

for (const origin of ['local', 'member']) {
  test(`mouse bodies: first registration locks ${origin} origin; same names and aliases are accepted`, async t => {
    const h = await home(t, origin);
    const added = await h.add();
    assert.equal(added.status, 200);
    assert.deepEqual(added.body.mouse.origin, { workspaceId: origin === 'local' ? 'space-m' : MOUSE,
      device: origin === 'local' ? null : 'device-a' });
    assert.deepEqual((await h.add()).body, added.body, '重复加不会重复登记');
    const pushed = await h.push('device-b', [BODY], h.b.key);
    assert.equal(pushed.status, 200);
    assert.deepEqual(pushed.body, { ok: true, accepted: [BODY.id], rejected: [], origins: { [MOUSE]: added.body.mouse.origin } });
    const roster = (await h.call('GET', '/api/roster?group=app')).body.roster;
    assert.ok(roster.some(row => row.id === BODY.id));
    assert.ok(h.ctx.manager.get(BODY.id).workspaceIdentity.aliases.includes('M梅'), '同鼠的别名保留');
    assert.deepEqual(conversationScope(h.ctx.manager.get(BODY.id)),
      conversationScope(h.ctx.manager.get(origin === 'local' ? 'local-m' : ORIGIN.id)));
    assert.equal(h.ctx.manager.get(BODY.id).bridgedDevice, 'device-b', '真实来源仍是B');
    const original = origin === 'local' ? 'local-m' : ORIGIN.id;
    for (const name of [MOUSE, original, ...(origin === 'local' ? ['space-m'] : [])]) {
      assert.equal(h.ctx.identity.sameMouse(name, BODY.id), true, `${name}与B是同鼠`);
    }
    assert.equal(h.ctx.identity.sameMouse('mouse-other', BODY.id), false, '别的鼠不并');
    assert.deepEqual(new Set(h.ctx.identity.triggers.find(row => row.text === '梅').ids), new Set([original, BODY.id]));
    const windows = h.ctx.manager.list();
    assert.deepEqual(h.ctx.identity.computeMentionTargets('@梅 来了', windows), [original], '按鼠名只挑登记的原身');
    assert.equal(h.ctx.identity.computeMentionTargets('@梅 来了', windows).length, 1);
    const listed = (await h.call('GET', '/api/mouse-bodies')).body.mice;
    assert.deepEqual(listed, [added.body.mouse], '权威列表只登记一次');
    const separate = { ...BODY, id: 'unregistered-c', name: '独立窗名', mouseName: '未登记窗' };
    assert.deepEqual((await h.push('device-c', [separate])).body,
      { ok: true, accepted: [separate.id], rejected: [], origins: { [MOUSE]: null } });
    for (const name of [MOUSE, original, BODY.id]) {
      assert.equal(h.ctx.identity.sameMouse(name, BODY.id), true, '登记鼠的稳定身份不被第三台拖成歧义');
      assert.equal(h.ctx.identity.sameMouse(name, separate.id), false, '未登记第三台不能并入原居或身体');
    }
  });
}

test('mouse bodies: C-002 unregistered backend-token window stays a different mouse from the local workspace', async t => {
  const h = await home(t, 'local');
  const separate = { ...BODY, id: 'unregistered-c', name: '独立窗名', mouseName: '未登记窗' };
  const pushed = await h.push('device-c', [separate]);
  assert.deepEqual(pushed.body, { ok: true, accepted: [separate.id], rejected: [], origins: { [MOUSE]: null } });
  assert.ok((await h.call('GET', '/api/roster?group=app')).body.roster.some(row => row.id === separate.id));
  assert.equal(h.ctx.identity.sameMouse('space-m', separate.id), false, '未登记窗不能只因workspaceIdentity.id相等就并到本机');
});
