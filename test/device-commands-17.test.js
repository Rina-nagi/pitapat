const { test, assert } = require('./routes-helpers.cjs');
const { commandHome } = require('./mouse-bodies-fixture.cjs');

for (const kind of ['view', 'scoped']) {
  test(`device commands: a genuine ${kind} credential is forbidden from both command endpoints`, async t => {
    const h = await commandHome(t);
    let token;
    if (kind === 'scoped') token = h.ctx.scopedTokens.create('local-other');
    if (kind === 'view') {
      const code = await h.call('POST', '/api/device-pair/codes');
      const paired = await h.call('POST', '/api/device-pair/pair', { code: code.body.code, name: '看的钥匙' }, { token: null });
      assert.equal(paired.status, 200);
      token = paired.body.viewKey;
    }
    assert.equal((await h.call('GET', '/api/agents/status', undefined, { token })).status, 200, 'the real credential is recognized on its ordinary read door');
    const id = h.issue('device-a', {});
    assert.equal((await h.next(h.a.key)).body.command.id, id, 'a real owning device can pull before testing the refusal');
    const before = h.ctx.deviceCommands.read(id);
    assert.equal((await h.next(token)).status, 403);
    assert.equal((await h.result(token, id, { status: 'done' })).status, 403);
    assert.deepEqual(h.ctx.deviceCommands.read(id), before);
    assert.equal((await h.result(h.a.key, id, { status: 'done' })).status, 200);
  });
}
