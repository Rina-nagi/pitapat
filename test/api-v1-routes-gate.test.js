const test = require('node:test');
const assert = require('node:assert/strict');
const { readRoutes } = require('../src/lib/api-v1');
const { bootV1 } = require('./api-v1-fixture.cjs');
const { EXCEPTIONS, MODES, routesOf, phoneErrors, routeErrors } = require('./api-v1-routes-gate-fixture.cjs');

for (const [mode, config] of MODES) {
  test(`v1 名单在 ${mode} 逐行对方法和字面路径；例外不能过期`, async t => {
    const h = await bootV1(t, undefined, config);
    const routes = routesOf(h.ctx.app._router.stack), rows = readRoutes();
    assert.ok(routes.has('GET /api/agents/status'), '注册栈确实列到了真实路由');
    assert.deepEqual(routeErrors(rows, routes, mode), []);

    const added = { method: 'GET', path: '/api/not-a-real-route', line: rows.length + 2 };
    assert.deepEqual(routeErrors([...rows, added], routes, mode), [
      `line ${added.line}: unregistered (${mode}): GET /api/not-a-real-route`,
    ]);
    const stale = [...EXCEPTIONS, { mode, key: 'GET /api/agents/status', reason: '故意过期的对照' }];
    const line = rows.find(row => row.path === '/api/agents/status').line;
    assert.deepEqual(routeErrors(rows, routes, mode, stale), [
      `line ${line}: expired exception (${mode}): GET /api/agents/status`,
    ]);
    const wrongMethod = rows.map(row => row.path === '/api/agents/status' ? { ...row, method: 'PUT' } : row);
    assert.deepEqual(routeErrors(wrongMethod, routes, mode), [
      `line ${line}: unregistered (${mode}): PUT /api/agents/status`,
    ]);
  });
}

test('v1 名单逐行查手机黑名单；工作区七条例外仍放，混入 env 报那一行', () => {
  const rows = readRoutes();
  assert.equal(rows.length, 111);
  assert.deepEqual(phoneErrors(rows), []);
  for (const path of ['/api/agents/:id/env', '/API/agents/:id/env/']) {
    const forbidden = { method: 'GET', path, line: rows.length + 2 };
    assert.deepEqual(phoneErrors([...rows, forbidden]), [`line ${forbidden.line}: phone forbidden: GET ${path}`]);
  }
});
