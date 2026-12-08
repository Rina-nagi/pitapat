const { test, assert } = require('./routes-helpers.cjs');
const { commandHome } = require('./mouse-bodies-fixture.cjs');

test('device commands: settled records survive six days and are removed after seven days', async t => {
  const h = await commandHome(t);
  let now = Date.now();
  t.mock.method(Date, 'now', () => now);
  const id = h.issue('device-a', {});
  await h.next(h.a.key);
  assert.equal((await h.result(h.a.key, id, { status: 'done' })).status, 200);
  now += 6 * 86400000;
  assert.equal(h.ctx.deviceCommands.read(id).status, 'done');
  now += 86400001;
  assert.equal(h.ctx.deviceCommands.read(id), null);
});

test('device commands: revoking a key does not clean commands outside their home-clock expiry rules', async t => {
  const h = await commandHome(t);
  let now = Date.now();
  t.mock.method(Date, 'now', () => now);
  const waiting = h.issue('device-a', { ttlMs: 1000 });
  const pulled = h.issue('device-b', {});
  await h.next(h.b.key);
  assert.equal((await h.call('DELETE', `/api/device-keys/${h.a.id}`)).status, 200);
  assert.equal((await h.call('DELETE', `/api/device-keys/${h.b.id}`)).status, 200);
  assert.equal(h.ctx.deviceCommands.read(waiting).status, 'waiting');
  assert.equal(h.ctx.deviceCommands.read(pulled).status, 'pulled');
  now += 1001;
  assert.equal(h.ctx.deviceCommands.read(waiting).status, 'expired');
  now += 60000;
  assert.equal(h.ctx.deviceCommands.read(pulled).status, 'lost');
});
