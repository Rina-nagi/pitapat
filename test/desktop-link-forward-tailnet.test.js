const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const LinkForward = require('../desktop/main/LinkForward');

const NAME = 'mousecrew-main.tail1234.ts.net';

async function listen(t, handler) {
  const server = http.createServer(handler);
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(async () => { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); });
  return { port: server.address().port, origin: `http://127.0.0.1:${server.address().port}` };
}

// 让系统的 DNS 把 tailnet 名字指到本机这个假主设备：这样「问不到就不发」才是真断言——
// 名字本来解析不到，按名字照发也到不了它，那种断言是空的。
function routeSystemResolverToLocalhost(t) {
  const dns = require('node:dns');
  const original = dns.lookup;
  const calls = { count: 0 };
  dns.lookup = function (hostname, options, callback) {
    if (typeof options === 'function') { callback = options; options = {}; }
    if (hostname !== NAME) return original.call(dns, hostname, options, callback);
    calls.count += 1;
    if (options && options.all) return process.nextTick(() => callback(null, [{ address: '127.0.0.1', family: 4 }]));
    return process.nextTick(() => callback(null, '127.0.0.1', 4));
  };
  t.after(() => { dns.lookup = original; });
  return calls;
}

function resolver(answer) {
  const asked = [];
  return { asked, tailnet: { async resolve(hostname) { asked.push(hostname); return answer; }, forget() {} } };
}

test('the forward reaches the address Tailscale gave; the request keeps its Host and the target name stays in the URL', async t => {
  const seen = [];
  const upstream = await listen(t, (req, res) => { seen.push(req.headers.host); res.end('answer'); });
  const r = resolver({ address: '127.0.0.1', family: 4 });
  const forward = new LinkForward(`http://${NAME}:${upstream.port}`, { tailnet: r.tailnet });
  const port = await forward.start();
  t.after(() => forward.stop());
  const response = await fetch(`http://127.0.0.1:${port}/api/x`, { headers: { Authorization: 'Bearer view' } });
  assert.equal(response.status, 200);
  assert.equal(await response.text(), 'answer');
  assert.deepEqual(r.asked, [NAME]);
  // ⑤a C-023：这条口转的是 App 发来的请求头，Host 照旧（127.0.0.1:<转发口>）。
  assert.deepEqual(seen, [`127.0.0.1:${port}`]);
});

for (const code of ['tailnet_not_installed', 'tailnet_not_running', 'tailnet_not_found', 'tailnet_offline', 'tailnet_error']) {
  test(`${code}: the forward answers 502 with that code and never opens a connection`, async t => {
    let upstreamRequests = 0;
    const upstream = await listen(t, (_req, res) => { upstreamRequests += 1; res.end('answer'); });
    const r = resolver({ code });
    const forward = new LinkForward(`http://${NAME}:${upstream.port}`, { tailnet: r.tailnet });
    const port = await forward.start();
    t.after(() => forward.stop());
    const response = await fetch(`http://127.0.0.1:${port}/api/x`);
    assert.equal(response.status, 502);
    assert.equal(response.headers.get('x-mousecrew-link-error'), code);
    await response.text();
    assert.deepEqual(r.asked, [NAME]);
    assert.equal(upstreamRequests, 0);
  });
}

test('a resolved address that refuses the connection drops the answer', async t => {
  const forgotten = [];
  const forward = new LinkForward(`http://${NAME}:1`, { tailnet: {
    async resolve() { return { address: '127.0.0.1', family: 4 }; },
    forget(hostname) { forgotten.push(hostname); },
  } });
  const port = await forward.start();
  t.after(() => forward.stop());
  const response = await fetch(`http://127.0.0.1:${port}/api/x`);
  assert.equal(response.status, 502);
  await response.text();
  assert.equal(response.headers.get('x-mousecrew-link-error'), null);
  assert.deepEqual(forgotten, [NAME]);
});

test('a resolve still in flight after stop writes nothing', async t => {
  const forward = new LinkForward(`http://${NAME}:1`, { tailnet: {
    async resolve() { await new Promise(resolve => setTimeout(resolve, 30)); return { address: '127.0.0.1', family: 4 }; },
    forget() {},
  } });
  const port = await forward.start();
  const pending = fetch(`http://127.0.0.1:${port}/api/x`).then(async response => response.text(), () => 'closed');
  await forward.stop();
  assert.equal(await pending, 'closed');
});
test('every code refuses before connecting, even when the system resolver would reach the master', async t => {
  let connections = 0;
  const upstream = await listen(t, (_req, res) => res.end('answer'));
  const server = http.createServer(() => {});
  server.close();
  const lookups = routeSystemResolverToLocalhost(t);
  const master = http.createServer((_req, res) => res.end('answer'));
  master.on('connection', () => { connections += 1; });
  await new Promise(resolve => master.listen(0, '127.0.0.1', resolve));
  t.after(async () => { master.closeAllConnections(); await new Promise(resolve => master.close(resolve)); });
  const masterPort = master.address().port;

  const control = await new Promise(resolve => {
    http.get({ host: NAME, port: masterPort, path: '/api/x', agent: false }, response => {
      response.resume(); response.on('end', () => resolve(response.statusCode));
    }).on('error', error => resolve(error.code));
  });
  assert.equal(control, 200);
  assert.ok(connections >= 1);
  assert.ok(lookups.count >= 1);
  master.closeAllConnections();
  connections = 0;
  lookups.count = 0;

  for (const code of ['tailnet_not_installed', 'tailnet_not_running', 'tailnet_not_found', 'tailnet_offline', 'tailnet_error']) {
    const r = resolver({ code });
    const forward = new LinkForward(`http://${NAME}:${masterPort}`, { tailnet: r.tailnet });
    const port = await forward.start();
    const response = await fetch(`http://127.0.0.1:${port}/api/x`);
    assert.equal(response.status, 502);
    assert.equal(response.headers.get('x-mousecrew-link-error'), code);
    await response.text();
    await forward.stop();
  }
  assert.equal(connections, 0, '问不到地址时一个连接都不该开');
  assert.equal(lookups.count, 0, '问不到地址时一次系统解析都不该发生');
});
