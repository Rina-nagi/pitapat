const { EventEmitter, assert, boot, test } = require('./routes-helpers.cjs');

const PUBLIC = new Map([
  ['GET /healthz', '健康检查，回版本和启动时刻'],
  ['GET /oauth/mcp/callback', '浏览器回调不能带 App 令牌，路由按十分钟内一次性随机 state 自行验门'],
  ['GET /m', '手机页面的壳，静态'],
  ['GET /m/', '手机页面的壳，静态'],
  ['GET /m/*', '手机页面的静态文件，src/routes/mobile.js 自己挡跳出目录'],
  ['GET /preview/:id', '预览地址本身就是钥匙（src/routes/preview.js）'],
]);
const SELF_CHECKED = new Map([
  ['GET /mcp/memory', 403],
  ['POST /mcp/memory', 403],
  ['DELETE /mcp/memory', 403],
]);
const MCP = { crewMcp: true, todoMcp: true, replyAttachmentMcp: true, imageMcp: true };
const MODES = [
  ['自己当家', {}],
  ['接在家里的桥上', { homeBridge: { kind: 'mousecrew', privateUrl: 'http://127.0.0.1:1' } }],
];
const WITH_BODY = new Set(['POST', 'PUT', 'PATCH']);

function routesOf(stack, found = { routes: new Set(), odd: [] }) {
  for (const layer of stack) {
    if (layer.route) {
      const paths = Array.isArray(layer.route.path) ? layer.route.path : [layer.route.path];
      for (const route of paths) {
        for (const method of Object.keys(layer.route.methods)) {
          const name = method === '_all' ? 'ALL' : method.toUpperCase();
          if (typeof route === 'string') found.routes.add(`${name} ${route}`);
          else found.odd.push(`${name} ${route}`);
        }
      }
    } else if (Array.isArray(layer.handle?.stack)) {
      routesOf(layer.handle.stack, found);
    }
  }
  return found;
}

const fill = (route) => route.replace(/:\w+(\([^)]*\))?\??/g, 'probe').replace(/\*/g, 'probe');

async function firstHopStatus(base, method, route, token) {
  try {
    const response = await fetch(base + route, {
      method,
      headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) },
      body: WITH_BODY.has(method) ? '{}' : undefined,
      redirect: 'manual',
      signal: AbortSignal.timeout(5_000),
    });
    await response.body?.cancel();
    return response.status;
  } catch (error) {
    return `没回（${error.name}）`;
  }
}

for (const [mode, extra] of MODES) {
  test(`${mode}：不带钥匙的请求只有名单里的口子进得去`, { timeout: 60_000 }, async (t) => {
    const parentPort = Object.assign(new EventEmitter(), { postMessage() {} });
    const { base, ctx } = await boot(t, undefined, { ...MCP, ...extra }, undefined, { parentPort });
    const stack = ctx.app._router?.stack;
    assert.ok(Array.isArray(stack), '认不出 Express 的路由栈（app._router 没了，换了 Express 大版本？）');
    const { routes, odd } = routesOf(stack);
    assert.deepEqual(odd, [], '路径不是字符串的路由门认不出，写成字符串路径');
    assert.ok(routes.size >= 250, `只列出 ${routes.size} 条路由，遍历坏了`);
    assert.ok(routes.has('GET /api/orders'), '列出来的路由里没有 GET /api/orders，遍历坏了');
    const stale = [...PUBLIC.keys(), ...SELF_CHECKED.keys()].filter((key) => !routes.has(key));
    assert.deepEqual(stale, [], '名单里的口子路由里已经没有了，从本文件的名单删掉');

    const wrong = [];
    for (const key of routes) {
      if (PUBLIC.has(key)) continue;
      const [method, route] = key.split(' ');
      const verb = method === 'ALL' ? 'GET' : method;
      const status = await firstHopStatus(base, verb, fill(route));
      const expected = SELF_CHECKED.get(key) ?? 401;
      if (status !== expected) wrong.push(`${key} 不带钥匙回了 ${status}（该回 ${expected}）`);
    }
    assert.deepEqual(wrong, [], '新口子默认要钥匙，确实要公开就加进本文件的名单并写为什么');

    assert.equal(await firstHopStatus(base, 'GET', '/api/orders', 'wrong-token-same-length!!'), 401, '错的钥匙也进不去');
  });
}
