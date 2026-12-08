const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const HomeConnection = require('../src/lib/HomeConnection');

const NAME = 'mousecrew-main.tail1234.ts.net';
const token = 'home-connection-tailnet-fixture-token';

async function fixture(t, handler) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'home-connection-tailnet-'));
  const tokenFile = path.join(directory, 'token.json');
  fs.writeFileSync(tokenFile, JSON.stringify({ token }), { mode: 0o600 });
  const seen = [];
  const server = http.createServer((req, res) => {
    req.resume();
    seen.push({ url: req.url, host: req.headers.host });
    handler(req, res);
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(async () => {
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
    fs.rmSync(directory, { recursive: true, force: true });
  });
  return { tokenFile, seen, server, port: server.address().port, signal: new AbortController().signal };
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

function resolver(t, answer) {
  const asked = [], forgotten = [];
  return {
    asked, forgotten,
    tailnet: {
      async resolve(hostname) { asked.push(hostname); return answer; },
      forget(hostname) { forgotten.push(hostname); },
    },
  };
}

test('the request reaches the address Tailscale gave while Host and the name stay', async t => {
  const h = await fixture(t, (_req, res) => res.end(JSON.stringify([])));
  const r = resolver(t, { address: '127.0.0.1', family: 4 });
  const connection = new HomeConnection({ tokenFile: h.tokenFile, kind: 'mousecrew', timeoutMs: 2000, tailnet: r.tailnet });
  assert.deepEqual(await connection.get(`http://${NAME}:${h.port}`, '/api/threads', h.signal), []);
  assert.deepEqual(r.asked, [NAME]);
  assert.deepEqual(h.seen, [{ url: '/api/threads', host: `${NAME}:${h.port}` }]);
});

test('an ordinary address is never asked about and carries no lookup', async t => {
  const h = await fixture(t, (_req, res) => res.end(JSON.stringify([])));
  const r = resolver(t, { address: null });
  const connection = new HomeConnection({ tokenFile: h.tokenFile, kind: 'mousecrew', timeoutMs: 2000, tailnet: r.tailnet });
  await connection.get(`http://127.0.0.1:${h.port}`, '/api/threads', h.signal);
  assert.deepEqual(r.asked, ['127.0.0.1']);
  assert.equal(h.seen.length, 1);
});

for (const code of ['tailnet_not_installed', 'tailnet_not_running', 'tailnet_not_found', 'tailnet_offline', 'tailnet_error']) {
  test(`${code}: the request is refused before it leaves and the home bridge sees that code`, async t => {
    const h = await fixture(t, (_req, res) => res.end('{}'));
    const r = resolver(t, { code });
    const connection = new HomeConnection({ tokenFile: h.tokenFile, kind: 'mousecrew', timeoutMs: 2000, tailnet: r.tailnet });
    const error = await connection.get(`http://${NAME}:${h.port}`, '/api/threads', h.signal).then(() => null, reason => reason);
    assert.equal(error?.code, code);
    assert.equal(String(error?.message).includes(token), false);
    assert.deepEqual(h.seen, []);
  });
}

test('a connection failure drops the answered address so the next request asks again', async t => {
  const h = await fixture(t, (_req, res) => res.end('{}'));
  const r = resolver(t, { address: '127.0.0.1', family: 4 });
  const connection = new HomeConnection({ tokenFile: h.tokenFile, kind: 'mousecrew', timeoutMs: 1000, tailnet: r.tailnet });
  // 1 号口：没人听 ⇒ 请求走 network 那条，地址作废。
  await assert.rejects(connection.get(`http://${NAME}:1`, '/api/threads', h.signal), { code: 'network' });
  assert.deepEqual(r.forgotten, [NAME]);
});
test('every code refuses before connecting, even when the system resolver would reach the master', async t => {
  const h = await fixture(t, (_req, res) => res.end('{}'));
  const lookups = routeSystemResolverToLocalhost(t);
  let connections = 0;
  h.server?.on?.('connection', () => { connections += 1; });
  // 对照：同一个名字，按名字连确实到得了这个假主设备。
  const control = await new Promise(resolve => {
    http.get({ host: NAME, port: h.port, path: '/api/threads', agent: false }, response => {
      response.resume(); response.on('end', () => resolve(response.statusCode));
    }).on('error', error => resolve(error.code));
  });
  assert.equal(control, 200);
  assert.ok(connections >= 1);
  assert.ok(lookups.count >= 1);
  h.server.closeAllConnections?.();
  connections = 0;
  lookups.count = 0;

  const seenBefore = h.seen.length;
  for (const code of ['tailnet_not_installed', 'tailnet_not_running', 'tailnet_not_found', 'tailnet_offline', 'tailnet_error']) {
    const r = resolver(t, { code });
    const connection = new HomeConnection({ tokenFile: h.tokenFile, kind: 'mousecrew', timeoutMs: 2000, tailnet: r.tailnet });
    const error = await connection.get(`http://${NAME}:${h.port}`, '/api/threads', h.signal).then(() => null, reason => reason);
    assert.equal(error?.code, code);
  }
  assert.equal(connections, 0, '问不到地址时一个连接都不该开');
  assert.equal(lookups.count, 0, '问不到地址时一次系统解析都不该发生');
  assert.equal(h.seen.length, seenBefore, '问不到地址时一个请求都不该到主设备');
});
