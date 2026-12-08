const test = require('node:test');
const assert = require('node:assert/strict');
const parseurl = require('parseurl');
const { TOKEN } = require('./routes-helpers.cjs');
const { readRoutes, createApiV1, isApiV1 } = require('../src/lib/api-v1');
const { bootV1, pair, rawRequest } = require('./api-v1-fixture.cjs');

function observeHandlers(t, stack, path, method) {
  return stack.flatMap(layer => {
    if (layer.route?.path === path && layer.route.methods[method]) {
      const handler = layer.route.stack.at(-1), original = handler.handle;
      const mock = t.mock.method(handler, 'handle', function (...args) { return original.apply(this, args); });
      return [mock.mock];
    }
    return layer.handle?.stack ? observeHandlers(t, layer.handle.stack, path, method) : [];
  });
}

test('v1 HTTP 的透传、名单门、配对、预检和版本', { timeout: 60000 }, async t => {
  const h = await bootV1(t);
  const phone = await pair(h, '/api/v1', { origin: 'https://phone.example' });
  const call = (method, route, body) => h.call(method, route, body, { token: phone.token });

  await t.test('手机旧 status 地址拒绝；v1 大小写和尾斜杠都可用', async () => {
    assert.deepEqual(await call('GET', '/api/agents/status'), { status: 403, body: { error: 'forbidden' } });
    const inside = await call('GET', '/api/v1/agents/status');
    assert.equal(inside.status, 200);
    for (const route of ['/api/v1/agents/status', '/API/V1/agents/status',
      '/api/v1/AGENTS/status', '/api/v1/agents/status/']) {
      assert.deepEqual(await call('GET', route), inside);
      assert.equal((await h.call('GET', route)).status, 403);
    }
  });
  await t.test('带正文的 chat 先经 v1 写入并原样读回，内部状态与回包相同', async () => {
    const body = { message: 'v1 内容与空格  原样', clientMessageId: '11111111-1111-4111-8111-111111111111' };
    const v1 = await call('POST', '/api/v1/agent/backend/chat', body);
    assert.equal(v1.status, 200);
    const history = await call('GET', '/api/v1/agent/backend/history');
    assert.equal(history.status, 200);
    const stored = history.body.messages.find(row => JSON.parse(row.metadata)?.dmId === v1.body.dmId);
    assert.equal(stored?.content, body.message);
    assert.deepEqual(await call('POST', '/api/agent/backend/chat', body),
      { status: 403, body: { error: 'forbidden' } });
    assert.deepEqual(await call('POST', '/api/v1/agent/backend/chat', body), v1);
  });
  await t.test('orders 的 limit 查询保留分页形状，旧地址拒绝', async () => {
    assert.deepEqual(await call('GET', '/api/orders?limit=2'), { status: 403, body: { error: 'forbidden' } });
    const inside = await call('GET', '/api/v1/orders?limit=2');
    assert.equal(inside.status, 200);
    assert.ok(Array.isArray(inside.body.orders));
    assert.ok(Object.hasOwn(inside.body, 'nextCursor'));
    assert.deepEqual(await call('GET', '/api/v1/orders?limit=2'), inside);
  });
  await t.test('每条 v1 路由（pair 除外）无钥匙或错钥匙都是 401', async () => {
    for (const row of readRoutes()) {
      if (row.path === '/api/phone/pair') continue;
      const route = row.path.replace(/^\/api/, '/api/v1').replace(/:\w+/g, 'probe');
      for (const token of [null, 'wrong-key']) {
        assert.equal((await h.call(row.method, route, undefined, { token })).status, 401, `${row.method} ${route}`);
      }
    }
  });
  await t.test('名单外和根不论身份均 404，原处理函数不运行；原始点段和编码斜杠不混进来', async () => {
    const env = observeHandlers(t, h.ctx.app._router.stack, '/api/agents/:id/env', 'get');
    const thread = observeHandlers(t, h.ctx.app._router.stack, '/api/threads/:name', 'patch');
    assert.ok(env.length && thread.length);
    const count = () => [env, thread].map(mocks => mocks.reduce((sum, mock) => sum + mock.callCount(), 0));
    await h.call('GET', '/api/agents/backend/env');
    await h.call('PATCH', '/api/threads/probe', { field: 'status', value: 'closed' });
    assert.ok(count().every(value => value > 0), '同一处理函数的正对照确实被调用');
    const counts = count();
    for (const token of [phone.token, TOKEN, null]) {
      for (const [method, route] of [['GET', '/api/v1/agents/backend/env'], ['PATCH', '/api/v1/threads/probe'],
        ['GET', '/api/v1'], ['GET', '/api/v1/'], ['POST', '/api/v1/orders/probe/dispatch']]) {
        assert.deepEqual(await h.call(method, route, undefined, { token }), { status: 404, body: { error: 'not in api v1' } });
      }
    }
    for (const route of ['/api/v1/../agents/backend/env', '/api/v1/agents%2Fstatus']) {
      assert.deepEqual(await rawRequest(h.base, route, phone.token), { status: 404, body: { error: 'not in api v1' } });
    }
    assert.deepEqual(count(), counts);
  });
  await t.test('v1 pair 换到的钥匙从手机权威读口可认证；内部 pair 仍可用', async () => {
    assert.equal(h.ctx.phoneKeys.authenticate(phone.token).id, phone.phone.id);
    const inside = await pair(h, '/api');
    assert.equal((await h.call('GET', '/api/v1/agents/status', undefined, { token: inside.token })).status, 200);
    assert.deepEqual(Object.keys(inside).sort(), Object.keys(phone).sort());
  });
  await t.test('已登记 Origin 的 OPTIONS 和内部一样 204 并带放行头', async () => {
    const headers = { Origin: 'https://phone.example', 'Access-Control-Request-Method': 'GET',
      'Access-Control-Request-Headers': 'authorization' };
    const inside = await fetch(h.base + '/api/agents/status', { method: 'OPTIONS', headers });
    const outside = await fetch(h.base + '/api/v1/agents/status', { method: 'OPTIONS', headers });
    assert.equal(inside.status, 204); assert.equal(outside.status, 204);
    assert.equal(outside.headers.get('access-control-allow-origin'), headers.Origin);
    for (const header of ['access-control-allow-origin', 'access-control-allow-methods', 'access-control-allow-headers']) {
      assert.equal(outside.headers.get(header), inside.headers.get(header));
    }
  });
  await t.test('healthz 免钥匙报 v1，现有 protocol/version/capabilities 照旧', async () => {
    const health = await h.call('GET', '/healthz', undefined, { token: null });
    assert.equal(health.status, 200);
    assert.deepEqual(health.body.apiVersions, ['v1']);
    for (const field of ['version', 'protocol', 'capabilities']) assert.deepEqual(health.body[field], h.ctx.serverManifest[field]);
  });
});

test('originalUrl 已被 parseurl 缓存后，挂载双改写让 parseurl.original 重新解析', () => {
  const req = { method: 'GET', url: '/api/v1/orders?limit=2', originalUrl: '/api/v1/orders?limit=2' };
  const before = parseurl.original(req);
  let called = false;
  createApiV1()(req, {}, () => { called = true; });
  assert.equal(called, true);
  assert.equal(isApiV1(req), true);
  assert.equal(req.url, '/api/orders?limit=2');
  assert.equal(req.originalUrl, req.url);
  const after = parseurl.original(req);
  assert.notEqual(after, before);
  assert.equal(after.pathname, '/api/orders');
  assert.equal(after.search, '?limit=2');
});
