'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const { once } = require('node:events');
const { WebSocketServer } = require('ws');
const { webSocket } = require('../src/lib/outbound-request');

async function listener(t, onUpgrade) {
  const server = http.createServer();
  const sockets = new Set();
  server.on('connection', socket => { sockets.add(socket); socket.on('close', () => sockets.delete(socket)); });
  server.on('upgrade', onUpgrade);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(async () => { for (const socket of sockets) socket.destroy(); await new Promise(resolve => server.close(resolve)); });
  return `ws://127.0.0.1:${server.address().port}`;
}

test('WS 真握手：头、路径、PCM 和主动关线', async t => {
  const wss = new WebSocketServer({ noServer: true });
  const serverClosed = Promise.withResolvers();
  let seen;
  const url = await listener(t, (req, socket, head) => {
    seen = { path: req.url, key: req.headers['xi-api-key'] };
    wss.handleUpgrade(req, socket, head, peer => {
      peer.on('message', data => peer.send(data));
      peer.on('close', () => serverClosed.resolve());
    });
  });
  const client = await webSocket({ url: url + '/voice?model_id=fake', headers: { 'xi-api-key': 'fake-key' }, timeoutMs: 5000, maxBytes: 1024 });
  t.after(() => client.terminate());
  assert.deepEqual(seen, { path: '/voice?model_id=fake', key: 'fake-key' });
  const reply = once(client, 'message');
  client.send(Buffer.from([1, 2, 3, 4]));
  assert.deepEqual((await reply)[0], Buffer.from([1, 2, 3, 4]));
  client.close();
  await serverClosed.promise;
});

test('WS 握手拒绝回状态码，断口回 unreachable', async t => {
  const closed = Promise.withResolvers();
  const url = await listener(t, (_req, socket) => {
    socket.on('close', () => closed.resolve());
    socket.end('HTTP/1.1 401 Unauthorized\r\nContent-Length: 0\r\n\r\n');
  });
  await assert.rejects(webSocket({ url, timeoutMs: 5000, maxBytes: 1024 }), error => error.code === 'handshake_rejected' && error.status === 401);
  await closed.promise;
  await assert.rejects(webSocket({ url: 'ws://127.0.0.1:1', timeoutMs: 5000, maxBytes: 1024 }), error => error.code === 'unreachable');
});

test('WS 握手不回，到点真断；取消也断；提前取消不连接', async t => {
  const upgrades = [];
  const closed = [];
  let reportUpgrade;
  const url = await listener(t, (req, socket) => {
    upgrades.push(req.url);
    socket.on('close', () => closed.push(req.url));
    socket.on('end', () => socket.end());
    socket.resume();
    reportUpgrade();
  });
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let reached = Promise.withResolvers();
  reportUpgrade = () => reached.resolve();
  const slow = webSocket({ url: url + '/slow', timeoutMs: 1000, maxBytes: 1024 });
  const slowFailed = assert.rejects(slow, error => error.code === 'timeout');
  await reached.promise;
  t.mock.timers.tick(1000);
  await slowFailed;
  while (!closed.includes('/slow')) await new Promise(resolve => setImmediate(resolve));
  const abort = new AbortController();
  reached = Promise.withResolvers();
  reportUpgrade = () => reached.resolve();
  const pending = webSocket({ url: url + '/cancel', timeoutMs: 1000, maxBytes: 1024, signal: abort.signal });
  const cancelled = assert.rejects(pending, error => error.code === 'cancelled');
  await reached.promise;
  abort.abort();
  await cancelled;
  while (!closed.includes('/cancel')) await new Promise(resolve => setImmediate(resolve));
  await assert.rejects(webSocket({ url: url + '/early', timeoutMs: 1000, maxBytes: 1024, signal: abort.signal }), error => error.code === 'cancelled');
  assert.deepEqual(upgrades, ['/slow', '/cancel']);
  assert.deepEqual(closed, ['/slow', '/cancel']);
});

test('WS 限时和消息上限必填，缺了不打开', async () => {
  for (const options of [{}, { timeoutMs: 0, maxBytes: 100 }, { timeoutMs: 100 }, { timeoutMs: 100, maxBytes: 0 }]) {
    await assert.rejects(webSocket({ url: 'ws://127.0.0.1:1', ...options }), error => error.code === 'bad_timeout');
  }
});
