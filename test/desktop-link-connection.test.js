const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const LinkConnection = require('../desktop/main/LinkConnection');

async function waitFor(check, attempts = 200) {
  for (let i = 0; i < attempts; i += 1) {
    if (check()) return;
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  assert.fail('state did not arrive');
}

test('connection detects ready, revoked without retry, and closes its local port', async t => {
  let authorized = true, healthCalls = 0;
  const server = http.createServer((req, res) => {
    if (req.url === '/healthz') { healthCalls += 1; return res.end(JSON.stringify({ ok: true, version: '1', capabilities: [] })); }
    if (req.url === '/api/home-group') return res.writeHead(authorized && req.headers.authorization === 'Bearer viewing-secret' ? 200 : 401).end('{}');
    res.writeHead(404).end();
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const events = [];
  const link = new LinkConnection({ id: 'link-id', name: 'main', address: `http://127.0.0.1:${server.address().port}`,
    viewKey: 'viewing-secret', onChange: () => events.push(link.device()), monitorMs: 25, retryBaseMs: 20 });
  t.after(async () => { await link.stop(); server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); });
  await link.start();
  await waitFor(() => link.device().state === 'ready');
  const connection = link.connection();
  assert.match(connection.baseUrl, /^http:\/\/127\.0\.0\.1:\d+$/);
  assert.equal(connection.token, 'viewing-secret');
  assert.equal(JSON.stringify(events).includes('viewing-secret'), false);
  authorized = false;
  await waitFor(() => link.device().reason === 'revoked');
  assert.equal(link.device().detail, '已取消关联');
  assert.throws(() => link.connection(), { code: 'device_offline' });
  const count = healthCalls;
  await link.retry();
  await new Promise(resolve => setTimeout(resolve, 100));
  assert.equal(healthCalls, count);
  await link.stop();
  await assert.rejects(fetch(`${connection.baseUrl}/healthz`));
});

test('connecting exposes the forward and ready reports the backend capability assessment', async t => {
  let respond, arrived;
  const requested = new Promise(resolve => { arrived = resolve; });
  const server = http.createServer((req, res) => {
    if (req.url === '/healthz') { respond = res; arrived(); return; }
    res.end('{}');
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const link = new LinkConnection({ id: 'link-id', name: 'main', address: `http://127.0.0.1:${server.address().port}`,
    viewKey: 'viewing-secret', onChange() {} });
  t.after(async () => { await link.stop(); server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); });
  await link.start();
  await requested;
  assert.equal(link.device().state, 'connecting');
  assert.match(link.connection().baseUrl, /^http:\/\/127\.0\.0\.1:\d+$/);
  assert.equal(link.connection().token, 'viewing-secret');
  respond.end(JSON.stringify({ ok: true, version: '1', protocol: 1, capabilities: ['files'] }));
  await waitFor(() => link.device().state === 'ready');
  assert.deepEqual(link.device().missing, ['standalone-tools', 'logs', 'agent-status-detail', 'agent-restart-wake']);
  assert.equal(link.device().backendProtocol, 1);
});

test('a failed local listener retries and becomes ready', async t => {
  const server = http.createServer((req, res) => {
    if (req.url === '/healthz') return res.end(JSON.stringify({ ok: true, version: '1', capabilities: [] }));
    return res.end('{}');
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const link = new LinkConnection({ id: 'link-id', name: 'main', address: `http://127.0.0.1:${server.address().port}`,
    viewKey: 'viewing-secret', onChange() {}, retryBaseMs: 20 });
  const start = link.forward.start.bind(link.forward);
  let calls = 0;
  link.forward.start = () => ++calls === 1 ? Promise.reject(new Error('listener unavailable')) : start();
  t.after(async () => { await link.stop(); server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); });
  await link.start();
  assert.equal(link.device().reason, 'unreachable');
  await waitFor(() => link.device().state === 'ready');
  assert.equal(calls, 2);
});

test('a health request that times out becomes unreachable', async t => {
  let calls = 0;
  const server = http.createServer(() => { calls += 1; });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const link = new LinkConnection({ id: 'link-id', name: 'main', address: `http://127.0.0.1:${server.address().port}`,
    viewKey: 'viewing-secret', onChange() {}, retryBaseMs: 100, probeMs: 300 });
  t.after(async () => { await link.stop(); server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); });
  await link.start();
  await waitFor(() => link.device().reason === 'unreachable', 700);
  assert.equal(link.device().state, 'offline');
  await waitFor(() => calls >= 2);
});

test('a refused upstream connection becomes unreachable and retries with backoff', async t => {
  const server = http.createServer();
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  await new Promise(resolve => server.close(resolve));
  let calls = 0;
  const link = new LinkConnection({ id: 'link-id', name: 'main', address: `http://127.0.0.1:${port}`,
    viewKey: 'viewing-secret', onChange() {}, retryBaseMs: 20,
    fetch: (...args) => { calls += 1; return fetch(...args); } });
  t.after(() => link.stop());
  await link.start();
  await waitFor(() => link.device().reason === 'unreachable');
  assert.equal(link.device().state, 'offline');
  const retryAt = link.device().retryAt;
  await waitFor(() => link.device().retryAt > retryAt);
  assert.ok(calls >= 2);
});

test('unreachable connection retries and recovers', async t => {
  let healthy = false, calls = 0;
  const server = http.createServer((req, res) => {
    calls += 1;
    if (!healthy) return res.writeHead(503).end();
    if (req.url === '/healthz') return res.end(JSON.stringify({ ok: true, version: '1', capabilities: [] }));
    return res.end('{}');
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const link = new LinkConnection({ id: 'link-id', name: 'main', address: `http://127.0.0.1:${server.address().port}`,
    viewKey: 'viewing-secret', onChange() {}, retryBaseMs: 20 });
  t.after(async () => { await link.stop(); server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); });
  await link.start();
  await waitFor(() => link.device().reason === 'unreachable');
  assert.equal(link.device().detail, '连不上');
  healthy = true;
  await waitFor(() => link.device().state === 'ready');
  assert.ok(calls >= 3);
});

test('an address that is not a tailnet name keeps the 5 second probe deadline', async t => {
  const server = http.createServer(() => {});
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const link = new LinkConnection({ id: 'link-id', name: 'main', address: `http://127.0.0.1:${server.address().port}`,
    viewKey: 'viewing-secret', onChange() {}, retryBaseMs: 60 * 60_000 });
  t.after(async () => { await link.stop(); server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); });
  await link.start();
  await waitFor(() => link.device().reason === 'unreachable', 800);
  assert.equal(link.device().state, 'offline');
});
