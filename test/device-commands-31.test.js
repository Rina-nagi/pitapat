const { test, assert, crypto } = require('./routes-helpers.cjs');
const { commandHome } = require('./mouse-bodies-fixture.cjs');

test('device commands: reporting before the first pull returns not_pulled', async t => {
  const h = await commandHome(t);
  const id = h.issue('device-a', {});
  assert.deepEqual(await h.result(h.a.key, id, { status: 'done' }), { status: 409, body: { error: 'not_pulled' } });
  assert.equal(h.ctx.deviceCommands.read(id).status, 'waiting');
  assert.equal((await h.next(h.a.key)).body.command.id, id);
  assert.equal((await h.result(h.a.key, id, { status: 'done' })).status, 200);
});

test('device commands: another member and an unknown id get the same 404 without touching the owner state', async t => {
  const h = await commandHome(t);
  const id = h.issue('device-b', {});
  await h.next(h.b.key);
  const first = h.ctx.deviceCommands.read(id);
  const wrong = await h.result(h.a.key, id, { status: 'done' });
  assert.deepEqual(wrong, { status: 404, body: { error: 'not_found' } });
  assert.deepEqual(await h.result(h.a.key, crypto.randomUUID(), { status: 'done' }), wrong);
  assert.deepEqual(h.ctx.deviceCommands.read(id), first);
  assert.equal((await h.result(h.b.key, id, { status: 'done' })).status, 200);
});
