const { test, assert } = require('./routes-helpers.cjs');
const { commandHome } = require('./mouse-bodies-fixture.cjs');

test('device commands: an unpulled expired first command is skipped in the same next request', async t => {
  const h = await commandHome(t);
  let now = Date.now();
  t.mock.method(Date, 'now', () => now);
  const first = h.issue('device-a', { ttlMs: 1000 });
  const second = h.issue('device-a', { ttlMs: 10000 });
  assert.equal(h.ctx.deviceCommands.read(first).status, 'waiting');
  now += 1001;
  assert.equal((await h.next(h.a.key)).body.command.id, second);
  assert.equal(h.ctx.deviceCommands.read(first).status, 'expired');
});

test('device commands: a lost first command is skipped only after timeout plus sixty seconds', async t => {
  const h = await commandHome(t);
  let now = Date.now();
  t.mock.method(Date, 'now', () => now);
  const first = h.issue('device-a', { ttlMs: 120000 });
  const second = h.issue('device-a', { ttlMs: 120000 });
  assert.equal((await h.next(h.a.key)).body.command.id, first);
  now += 60999;
  assert.equal((await h.next(h.a.key)).body.command.id, first);
  now += 2;
  assert.equal((await h.next(h.a.key)).body.command.id, second);
  assert.equal(h.ctx.deviceCommands.read(first).status, 'lost');
});
