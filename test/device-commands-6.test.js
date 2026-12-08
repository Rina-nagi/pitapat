const { test, assert, TOKEN } = require('./routes-helpers.cjs');
const { commandHome } = require('./mouse-bodies-fixture.cjs');

for (const kind of ['server', 'phone']) {
  test(`device commands: a genuine ${kind} credential is forbidden from both command endpoints`, async t => {
    const h = await commandHome(t);
    let token = TOKEN;
    if (kind === 'phone') token = h.ctx.phoneKeys.pair(h.ctx.phoneKeys.createCode().code, '命令测试手机').token;
    assert.equal((await h.call('GET', `${kind === 'phone' ? '/api/v1' : '/api'}/agents/status`, undefined, { token })).status, 200, 'the real credential is recognized on its ordinary read door');
    const id = h.issue('device-a', {});
    assert.equal((await h.next(h.a.key)).body.command.id, id, 'a real owning device can pull before testing the refusal');
    const before = h.ctx.deviceCommands.read(id);
    assert.equal((await h.next(token)).status, 403);
    assert.equal((await h.result(token, id, { status: 'done' })).status, 403);
    assert.deepEqual(h.ctx.deviceCommands.read(id), before);
    assert.equal((await h.result(h.a.key, id, { status: 'done' })).status, 200);
  });
}
