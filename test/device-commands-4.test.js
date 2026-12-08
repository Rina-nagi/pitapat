const { test, assert } = require('./routes-helpers.cjs');
const { commandHome } = require('./mouse-bodies-fixture.cjs');

test('device commands: the same repeated receipt is idempotent and preserves its original settledAt', async t => {
  const h = await commandHome(t);
  const id = h.issue('device-a', {});
  await h.next(h.a.key);
  const reply = { status: 'done', result: { a: 1, b: 2 }, reason: 'private-receipt-reason' };
  assert.equal((await h.result(h.a.key, id, reply)).status, 200);
  const first = h.ctx.deviceCommands.read(id);
  assert.equal((await h.result(h.a.key, id, { reason: reply.reason, result: { b: 2, a: 1 }, status: 'done' })).status, 200);
  assert.deepEqual(h.ctx.deviceCommands.read(id), first);
});

test('device commands: a different second receipt returns already_settled and cannot replace the first', async t => {
  const h = await commandHome(t);
  const id = h.issue('device-a', {});
  await h.next(h.a.key);
  assert.equal((await h.result(h.a.key, id, { status: 'done', result: 'first' })).status, 200);
  const first = h.ctx.deviceCommands.read(id);
  assert.deepEqual(await h.result(h.a.key, id, { status: 'failed', reason: 'second' }),
    { status: 409, body: { error: 'already_settled' } });
  assert.deepEqual(h.ctx.deviceCommands.read(id), first);
});
