const test = require('node:test');
const assert = require('node:assert/strict');
const { createRequireToken } = require('../src/lib/require-token');
const { TOKEN } = require('./routes-helpers.cjs');
const { bootV1, pair, rawRequest, openFeed } = require('./api-v1-fixture.cjs');

const forbidden = { status: 403, body: { error: 'forbidden' } };

test('手机读、写、实时流只走 v1；旧地址 403 后配对仍有效', async t => {
  const h = await bootV1(t);
  const phone = await pair(h, '/api');
  const call = (method, route, body) => h.call(method, route, body, { token: phone.token });
  for (const [method, route, body] of [
    ['GET', '/api/agents'],
    ['POST', '/api/agent/backend/chat', { message: '只写一次' }],
    ['GET', '/api/agents/events'],
  ]) assert.deepEqual(await call(method, route, body), forbidden, `${method} ${route}`);
  assert.equal(h.ctx.phoneKeys.authenticate(phone.token).id, phone.phone.id);
  assert.equal((await call('GET', '/api/v1/agents/status')).status, 200);
  const before = await call('GET', '/api/v1/agent/backend/history');
  assert.equal(before.status, 200);
  assert.equal(before.body.messages.some(row => row.content === '只写一次'), false);
  assert.equal((await call('POST', '/api/v1/agent/backend/chat', { message: '只写一次' })).status, 200);
  const after = await call('GET', '/api/v1/agent/backend/history');
  assert.equal(after.body.messages.filter(row => row.content === '只写一次').length, 1);
  const stream = await openFeed(t, h.base, '/api/v1/agents/events', phone.token);
  assert.equal(stream.status, 200);
  assert.equal((await stream.next()).type, 'hello');
  stream.cancel();
});

test('手机只认挂载记号，多斜杠、编码斜杠和未被挂载识别的混合写法不能伪装 v1', async t => {
  const h = await bootV1(t);
  const phone = await pair(h);
  const good = await rawRequest(h.base, '/API/v1/AGENTS/status', phone.token);
  assert.equal(good.status, 200);
  for (const route of ['/api//v1/agents/status', '/api%2Fv1/agents/status', '/API//V1/agents/status']) {
    assert.deepEqual(await rawRequest(h.base, route, phone.token), forbidden, route);
  }
});

test('新挂的内部口子不进名单就默认拒绝手机，桌面正对照可到达', async t => {
  const h = await bootV1(t);
  const phone = await pair(h);
  const guard = createRequireToken({ loadToken: () => TOKEN, phoneKeys: h.ctx.phoneKeys });
  let calls = 0;
  h.ctx.app.get('/api/future-internal', (req, res) => {
    if (!guard(req, res)) return;
    calls += 1;
    res.json({ ok: true });
  });
  assert.equal((await h.call('GET', '/api/future-internal')).status, 200);
  const before = calls;
  assert.deepEqual(await h.call('GET', '/api/future-internal', undefined, { token: phone.token }), forbidden);
  assert.equal(calls, before);
  assert.deepEqual(await h.call('GET', '/api/v1/future-internal', undefined, { token: phone.token }),
    { status: 404, body: { error: 'not in api v1' } });
});
