const test = require('node:test');
const assert = require('node:assert/strict');
const { bootV1, pair, openFeed } = require('./api-v1-fixture.cjs');

test('三条 v1 SSE 照常推事件、内部地址拒绝，收回手机钥匙后三条流都断', { timeout: 60000 }, async t => {
  const h = await bootV1(t, undefined, { homeBridge: { kind: 'mousecrew', privateUrl: 'http://127.0.0.1:1',
    group: { room: 'fixture-group', name: 'Fixture group', members: [] } } });
  const phone = await pair(h);
  const streams = [];
  for (const route of ['/api/agents/events', '/api/group/events', '/api/home-group/events']) {
    await t.test(`${route}：旧地址 403，v1 连上并收到首事件`, async () => {
      assert.deepEqual(await h.call('GET', route, undefined, { token: phone.token }),
        { status: 403, body: { error: 'forbidden' } });
      const outside = await openFeed(t, h.base, route.replace('/api/', '/api/v1/'), phone.token);
      streams.push(outside);
      assert.equal(outside.status, 200);
      assert.equal(typeof (await outside.next()).type, 'string');
    });
  }
  await t.test('通过真实收钥匙入口收回后，三条 v1 开流全部关闭', async () => {
    const revoked = await h.call('DELETE', `/api/phone/phones/${phone.phone.id}`);
    assert.equal(revoked.status, 200);
    assert.equal(h.ctx.phoneKeys.authenticate(phone.token), null);
    await Promise.all(streams.map(stream => stream.closed));
    assert.equal((await h.call('GET', '/api/v1/agents/status', undefined, { token: phone.token })).status, 401);
  });
});
