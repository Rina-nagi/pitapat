const { test, assert, crypto } = require('./routes-helpers.cjs');
const { commandHome } = require('./mouse-bodies-fixture.cjs');

test('device commands: member A cannot pull a command for member B', async t => {
  const h = await commandHome(t);
  const id = h.issue('device-b', {});
  assert.deepEqual(await h.next(h.a.key), { status: 200, body: { command: null } });
  assert.equal(h.ctx.deviceCommands.read(id).status, 'waiting');
  assert.equal((await h.next(h.b.key)).body.command.id, id);
});

test('device commands: a real device key without a roster binding pulls null', async t => {
  const h = await commandHome(t);
  const key = (await h.call('POST', '/api/device-keys', { name: '还没推名册', issueId: crypto.randomUUID() })).body.key;
  const id = h.issue('device-b', {});
  assert.deepEqual(await h.next(key), { status: 200, body: { command: null } });
  assert.equal((await h.next(h.b.key)).body.command.id, id);
});
