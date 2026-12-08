const { test, assert } = require('./routes-helpers.cjs');
const { commandHome } = require('./mouse-bodies-fixture.cjs');

test('device commands: invalid status oversized result or reason returns 400 without settling', async t => {
  const h = await commandHome(t);
  const id = h.issue('device-a', {});
  await h.next(h.a.key);
  const pulled = h.ctx.deviceCommands.read(id);
  for (const reply of [{ status: 'waiting' }, { status: 'done', result: 'x'.repeat(64 * 1024) },
    { status: 'failed', reason: '字'.repeat(501) }, { status: 'done', extra: true }]) {
    assert.equal((await h.result(h.a.key, id, reply)).status, 400);
    assert.deepEqual(h.ctx.deviceCommands.read(id), pulled);
  }
  assert.equal((await h.result(h.a.key, id, { status: 'failed', reason: '字'.repeat(500) })).status, 200);
});

test('device commands: expired and lost commands keep their state when a late result arrives', async t => {
  const h = await commandHome(t);
  let now = Date.now();
  t.mock.method(Date, 'now', () => now);
  const expired = h.issue('device-a', { ttlMs: 1000 });
  now += 1001;
  assert.deepEqual(await h.result(h.a.key, expired, { status: 'done' }), { status: 409, body: { error: 'expired' } });
  assert.equal(h.ctx.deviceCommands.read(expired).status, 'expired');
  const lost = h.issue('device-a', {});
  assert.equal((await h.next(h.a.key)).body.command.id, lost);
  now += 61001;
  assert.deepEqual(await h.result(h.a.key, lost, { status: 'done' }), { status: 409, body: { error: 'lost' } });
  assert.equal(h.ctx.deviceCommands.read(lost).status, 'lost');
});
