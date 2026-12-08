'use strict';

const { assert, test } = require('./routes-helpers.cjs');
const { MOUSE, BODY, home } = require('./mouse-bodies-fixture.cjs');

test('mouse bodies: origin does not change when its member no longer publishes windows', async t => {
  const h = await home(t, 'member');
  const first = await h.add();
  assert.equal(first.status, 200);
  assert.deepEqual((await h.push('device-a', [], h.a.key)).body.accepted, []);
  assert.equal((await h.add(MOUSE, 'device-a')).status, 409);
  assert.deepEqual((await h.call('GET', '/api/mouse-bodies')).body.mice[0].origin, first.body.mouse.origin);
});

test('mouse bodies: conversationOrigins keeps real device B even when its original partition is A', async t => {
  const h = await home(t, 'member');
  assert.equal((await h.add()).status, 200);
  assert.deepEqual((await h.push('device-b', [BODY], h.b.key)).body.accepted, [BODY.id]);
  h.ctx.conversationArchive.backfill({ created: true });
  assert.equal((await h.call('POST', `/api/dm/${BODY.id}/post`, { content: '从身体B来的原话。' }, { token: h.b.key })).status, 200);
  const origins = h.ctx.conversationArchive.getOrigins().filter(window => window.id === BODY.id);
  assert.ok(origins.length > 0, '实际来源读口包含B窗');
  assert.ok(origins.every(window => window.bridgedDevice === 'device-b'), '来源记B，不能拿A伪装真实台号');
});
