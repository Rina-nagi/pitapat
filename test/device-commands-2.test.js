const { test, assert } = require('./routes-helpers.cjs');
const { commandHome } = require('./mouse-bodies-fixture.cjs');

test('device commands: pulling again returns the same first command without changing pulledAt', async t => {
  const h = await commandHome(t);
  let now = Date.now();
  t.mock.method(Date, 'now', () => now);
  const id = h.issue('device-a', {});
  const first = await h.next(h.a.key);
  assert.equal(first.status, 200);
  assert.equal(first.body.command.id, id);
  assert.deepEqual(Object.keys(first.body.command).sort(), ['id', 'name', 'params', 'timeoutMs']);
  assert.equal(h.ctx.deviceCommands.read(id).pulledAt, now);
  const pulledAt = now;
  now += 50;
  assert.deepEqual(await h.next(h.a.key), first);
  assert.equal(h.ctx.deviceCommands.read(id).pulledAt, pulledAt);
});

test('device commands: a pulled unfinished first command holds the next one back', async t => {
  const h = await commandHome(t);
  const first = h.issue('device-a', {});
  const second = h.issue('device-a', {});
  assert.equal((await h.next(h.a.key)).body.command.id, first);
  assert.equal((await h.next(h.a.key)).body.command.id, first);
  assert.equal(h.ctx.deviceCommands.read(second).status, 'waiting');
  assert.equal((await h.result(h.a.key, first, { status: 'done' })).status, 200);
  assert.equal((await h.next(h.a.key)).body.command.id, second);
});
