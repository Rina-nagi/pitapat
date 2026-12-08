const { test, assert } = require('./routes-helpers.cjs');
const { commandHome } = require('./mouse-bodies-fixture.cjs');

for (const status of ['unsupported', 'interrupted']) {
  test(`device commands: the owning member settles a pulled command as ${status}`, async t => {
    const h = await commandHome(t);
    const id = h.issue('device-a', {});
    await h.next(h.a.key);
    const result = { private: 'result-private-marker', nested: [1, true, null] };
    const reason = 'reason-private-marker';
    assert.deepEqual(await h.result(h.a.key, id, { status, result, reason }), { status: 200, body: { ok: true } });
    const row = h.ctx.deviceCommands.read(id);
    assert.equal(row.status, status);
    assert.deepEqual(row.result, result);
    assert.equal(row.reason, reason);
    assert.equal((await h.next(h.a.key)).body.command, null);
  });
}
