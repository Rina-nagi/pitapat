'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const HomeBridge = require('../src/lib/HomeBridge');
const HomeConnection = require('../src/lib/HomeConnection');

async function fixture(t, handler) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'home-memory-connection-'));
  const tokenFile = path.join(directory, 'key.json');
  fs.writeFileSync(tokenFile, JSON.stringify({ token: 'home-memory-connection-fixture' }), { mode: 0o600 });
  const requests = [];
  const server = http.createServer((req, res) => {
    requests.push({ method: req.method, path: req.url, agent: req.headers['x-mousecrew-agent'] });
    req.resume();
    handler(req, res);
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const url = `http://127.0.0.1:${server.address().port}`;
  const bridge = new HomeBridge({ directory,
    config: { kind: 'mousecrew', privateUrl: url, publicUrl: url, tokenFile },
    manager: { list: () => [], status: () => ({}) }, timing: { data: 10000 } });
  t.after(async () => {
    bridge.destroy();
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
    fs.rmSync(directory, { recursive: true, force: true });
  });
  return { bridge, requests, url, tokenFile };
}

for (const action of ['add', 'search', 'recall', 'list', 'recall-log', 'update', 'remove', 'approve', 'import', 'move']) {
  test(`家记忆${action}仅mousecrew的精确POST无查询串过出站门`, async t => {
    const h = await fixture(t, (_req, res) => res.end('{"ok":true}'));
    const endpoint = `/api/agent/home-window/memory/${action}`;
    assert.deepEqual(await h.bridge.requestData('post', endpoint, {}, 'member-window'), { ok: true });
    assert.deepEqual(h.requests, [{ method: 'POST', path: endpoint, agent: 'member-window' }]);
    const controller = new AbortController();
    const external = new HomeConnection({ tokenFile: h.tokenFile });
    await assert.rejects(external.post(h.url, endpoint, controller.signal, {}), { code: 'unsupported_endpoint' });
    await assert.rejects(h.bridge.requestData('get', endpoint, undefined, 'member-window'), { code: 'unsupported_endpoint' });
    await assert.rejects(h.bridge.requestData('post', `${endpoint}?partition=forged`, {}, 'member-window'), { code: 'unsupported_endpoint' });
    assert.equal(h.requests.length, 1, '有本次成功POST作对照，拒绝格都没有发往家');
  });
}

test('requestData外部signal能断开家已接住但不结束的响应', async t => {
  const received = Promise.withResolvers(), closed = Promise.withResolvers();
  const h = await fixture(t, (req, res) => {
    req.on('end', () => {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.write('{"prefix":');
      res.once('close', closed.resolve);
      received.resolve();
    });
  });
  const controller = new AbortController();
  const work = h.bridge.requestData('post', '/api/agent/home-window/memory/recall', {}, 'member-window',
    { signal: controller.signal, timeoutMs: 10000 });
  const rejected = assert.rejects(work, { code: 'aborted' });
  await received.promise;
  controller.abort();
  await rejected;
  await closed.promise;
  assert.equal(h.requests.length, 1, '真家端已观察这条连接关闭，不只是客户端race返回');
});

test('requestData每次timeout覆盖默认数据预算，不给新参数的旧调用仍能读回', async t => {
  const closed = Promise.withResolvers();
  const h = await fixture(t, (req, res) => {
    if (req.url.endsWith('/search')) return res.end('{"entries":[]}');
    res.once('close', closed.resolve);
  });
  assert.deepEqual(await h.bridge.requestData('post', '/api/agent/home-window/memory/search', {}, 'member-window'), { entries: [] });
  const controller = new AbortController();
  const watchdog = setTimeout(() => controller.abort(), 1000);
  try {
    await assert.rejects(h.bridge.requestData('post', '/api/agent/home-window/memory/recall', {}, 'member-window',
      { signal: controller.signal, timeoutMs: 50 }), { code: 'timeout' });
    await closed.promise;
  } finally {
    clearTimeout(watchdog);
  }
  assert.deepEqual(h.requests.map(row => row.path), ['/api/agent/home-window/memory/search', '/api/agent/home-window/memory/recall']);
});
