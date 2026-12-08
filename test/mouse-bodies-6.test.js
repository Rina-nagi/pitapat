'use strict';

const { assert, test } = require('./routes-helpers.cjs');
const { MOUSE, BODY, ORIGIN, home } = require('./mouse-bodies-fixture.cjs');

test('mouse bodies: device key may act for its registered mouse despite a local namesake, without changing window access', async t => {
  const h = await home(t, 'local');
  const create = (name, owner) => h.call('POST', '/api/threads', { name, owner }, { token: h.b.key });
  assert.equal((await create('before-body', MOUSE)).status, 403);
  assert.equal((await h.add()).status, 200);
  assert.deepEqual((await h.push('device-b', [BODY], h.b.key)).body.accepted, [BODY.id]);
  const allowed = await create('body-thread', MOUSE);
  assert.equal(allowed.status, 200);
  assert.equal(allowed.body.data.owner, MOUSE, '从线程权威读口保留鼠id');
  assert.equal((await h.call('GET', '/api/threads/body-thread')).body.owner, MOUSE);
  assert.equal((await h.call('GET', '/api/agent/local-m/history', undefined, { token: h.b.key })).status, 403, '按窗不能动本机窗');
  assert.equal((await h.call('GET', `/api/agent/${BODY.id}/history`, undefined, { token: h.b.key })).status, 200, '自己的桥窗仍能读');
});

test('mouse bodies: a body key cannot act for another mouse', async t => {
  const h = await home(t, 'local');
  assert.equal((await h.add()).status, 200);
  assert.deepEqual((await h.push('device-b', [BODY], h.b.key)).body.accepted, [BODY.id]);
  const create = owner => h.call('POST', '/api/threads', { name: `owner-${owner}`, owner }, { token: h.b.key });
  assert.equal((await create(MOUSE)).status, 200, '自己的鼠已获准');
  assert.equal((await create('mouse-other')).status, 403, '不能代别的鼠');
});

test('mouse bodies: a body key cannot operate the original member window', async t => {
  const h = await home(t, 'member');
  assert.equal((await h.add()).status, 200);
  assert.deepEqual((await h.push('device-b', [BODY], h.b.key)).body.accepted, [BODY.id]);
  assert.equal((await h.call('GET', `/api/agent/${ORIGIN.id}/history`, undefined, { token: h.a.key })).status, 200);
  assert.equal((await h.call('GET', `/api/agent/${ORIGIN.id}/history`, undefined, { token: h.b.key })).status, 403);
});
