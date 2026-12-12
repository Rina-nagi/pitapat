const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const { bootV1, pair } = require('./api-v1-fixture.cjs');

test('接 mousecrew 家时 v1 orders 和 threads 转发内部地址及原查询串，手机旧地址不外发', async t => {
  const home = await bootV1(t);
  const received = [];
  const server = http.createServer((req, res) => {
    received.push(req.url);
    home.ctx.app(req, res);
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(async () => {
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
  });
  const config = { homeBridge: { kind: 'mousecrew', privateUrl: `http://127.0.0.1:${server.address().port}`,
    tokenFile: home.ctx.config.tokenFile } };
  const v1 = await bootV1(t, undefined, config);
  const internal = await bootV1(t, undefined, config);
  const v1Phone = await pair(v1), internalPhone = await pair(internal);
  for (const route of ['/api/orders?limit=2', '/api/threads?limit=50']) {
    const before = received.length;
    const outside = await v1.call('GET', route.replace('/api/', '/api/v1/'), undefined, { token: v1Phone.token });
    assert.equal(outside.status, 200);
    assert.deepEqual(received.slice(before), [route], 'v1 真实家桥发送内部地址，家后台收到同一个查询串');
    const inside = await internal.call('GET', route, undefined, { token: internalPhone.token });
    assert.deepEqual(inside, { status: 403, body: { error: 'forbidden' } });
    assert.deepEqual(received.slice(before), [route], '手机旧地址在本机门口被拒，不发到家里');
  }
});
