'use strict';

const { assert, crypto, test } = require('./routes-helpers.cjs');
const { MOUSE, BODY, home } = require('./mouse-bodies-fixture.cjs');

test('mouse bodies: C-015 a new key reporting a revoked body device cannot inherit its registration', async t => {
  const h = await home(t, 'local');
  assert.equal((await h.add()).status, 200);
  assert.equal((await h.call('POST', '/api/threads', { name: 'key-before', owner: MOUSE }, { token: h.b.key })).status, 200);
  const before = (await h.call('GET', '/api/mouse-bodies')).body;
  assert.equal((await h.call('DELETE', `/api/device-keys/${h.b.id}`)).status, 200);
  const replacement = await h.call('POST', '/api/device-keys', { name: '新钥匙C', issueId: crypto.randomUUID() });
  assert.equal(replacement.status, 200);
  const key = replacement.body.key;
  const pushed = await h.push('device-b', [BODY], key);
  assert.deepEqual(pushed.body.accepted, []);
  assert.equal(pushed.body.rejected[0].reason, 'taken');
  assert.equal((await h.call('POST', '/api/threads', { name: 'key-after', owner: MOUSE }, { token: key })).status, 403);
  assert.deepEqual((await h.call('GET', '/api/mouse-bodies')).body, before, '旧钥匙失效不抹掉后台可删的登记');
});
