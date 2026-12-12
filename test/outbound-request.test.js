'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const outboundRequest = require('../src/lib/outbound-request');

async function peer(t, handler) {
  const closed = [];
  const server = http.createServer((req, res) => {
    req.resume();
    res.on('close', () => closed.push(req.url));
    handler(req, res);
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(async () => {
    server.closeAllConnections?.();
    await new Promise((resolve) => server.close(resolve));
  });
  return { base: `http://127.0.0.1:${server.address().port}`, closed };
}

test('正常回：状态、头、正文都拿得到，读完了再 close 也不炸', async (t) => {
  const { base } = await peer(t, (req, res) => {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end('{"ok":true}');
  });
  const reply = await outboundRequest({ url: `${base}/x`, timeoutMs: 1000, maxBytes: 1024 });
  try {
    assert.equal(reply.status, 200);
    assert.equal(reply.ok, true);
    assert.equal(reply.headers.get('content-type'), 'application/json');
    assert.equal(await reply.text(), '{"ok":true}');
    assert.equal(await reply.text(), '{"ok":true}');
  } finally {
    await reply.close();
  }
});

test('不回到点：读回 timeout，对面那头真断了', async (t) => {
  const { base, closed } = await peer(t, () => { /* 接了不说 */ });
  await assert.rejects(
    outboundRequest({ url: `${base}/slow`, timeoutMs: 60 }),
    (error) => error.code === 'timeout' && error instanceof Error,
  );
  for (let i = 0; i < 40 && closed.length === 0; i += 1) await new Promise((resolve) => setTimeout(resolve, 25));
  assert.deepEqual(closed, ['/slow']);
});

test('回一半就断：读回 broken_body，带对面给的状态码', async (t) => {
  const { base } = await peer(t, (req, res) => {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.write('{"half":');
    setTimeout(() => res.destroy(), 20);
  });
  const reply = await outboundRequest({ url: `${base}/half`, timeoutMs: 2000 });
  try {
    await assert.rejects(reply.text(), (error) => error.code === 'broken_body' && error.status === 200);
  } finally {
    await reply.close();
  }
});

test('超过体积上限：声明的大了不读就断，读着超了也断', async (t) => {
  const declared = await peer(t, (req, res) => {
    res.writeHead(200, { 'content-length': '100000' });
    res.write('x');
  });
  const big = await outboundRequest({ url: `${declared.base}/declared`, timeoutMs: 1000, maxBytes: 100 });
  try {
    await assert.rejects(big.text(), (error) => error.code === 'too_large' && error.status === 200);
  } finally {
    await big.close();
  }
  for (let i = 0; i < 40 && declared.closed.length === 0; i += 1) await new Promise((resolve) => setTimeout(resolve, 25));
  assert.deepEqual(declared.closed, ['/declared']);

  const streamed = await peer(t, (req, res) => {
    res.writeHead(200);
    const timer = setInterval(() => res.write(Buffer.alloc(80, 32)), 5);
    res.on('close', () => clearInterval(timer));
  });
  const reply = await outboundRequest({ url: `${streamed.base}/chunks`, timeoutMs: 2000, maxBytes: 100 });
  try {
    await assert.rejects(reply.text(), (error) => error.code === 'too_large' && error.status === 200);
  } finally {
    await reply.close();
  }
});

test('外面先撤、撤在半路：都读回 cancelled', async (t) => {
  const { base } = await peer(t, () => { /* 接了不说 */ });
  const early = new AbortController();
  early.abort();
  await assert.rejects(
    outboundRequest({ url: `${base}/early`, timeoutMs: 1000, signal: early.signal }),
    (error) => error.code === 'cancelled',
  );
  const midway = new AbortController();
  const pending = outboundRequest({ url: `${base}/midway`, timeoutMs: 1000, signal: midway.signal });
  setTimeout(() => midway.abort(), 40);
  await assert.rejects(pending, (error) => error.code === 'cancelled');
});

test('先取消再收到对面回话：读回 cancelled，不带上游状态', async () => {
  const controller = new AbortController();
  const fakeFetch = async () => {
    controller.abort();
    return new Response('nope', { status: 401 });
  };
  await assert.rejects(
    outboundRequest({ url: 'http://127.0.0.1:1/x', timeoutMs: 1000, signal: controller.signal, fetch: fakeFetch }),
    (error) => error.code === 'cancelled' && error.status === undefined,
  );
});

test('没读完就 close()：正文收掉，对面那头收到 close', async (t) => {
  const { base, closed } = await peer(t, (req, res) => {
    res.writeHead(200);
    const timer = setInterval(() => res.write(Buffer.alloc(10, 32)), 5);
    res.on('close', () => clearInterval(timer));
  });
  const reply = await outboundRequest({ url: `${base}/unread`, timeoutMs: 5000 });
  await reply.close();
  await reply.close();
  for (let i = 0; i < 40 && closed.length === 0; i += 1) await new Promise((resolve) => setTimeout(resolve, 25));
  assert.deepEqual(closed, ['/unread']);
});

test('限时必填，缺了抛带 code 的错', async () => {
  await assert.rejects(outboundRequest({ url: 'http://127.0.0.1:1/x' }),
    (error) => error instanceof TypeError && error.code === 'bad_timeout');
  await assert.rejects(outboundRequest({ url: 'http://127.0.0.1:1/x', timeoutMs: 0 }),
    (error) => error instanceof TypeError && error.code === 'bad_timeout');
});

test('连不上：读回 unreachable，底下的错误挂在 cause 上', async () => {
  await assert.rejects(
    outboundRequest({ url: 'http://127.0.0.1:1/x', timeoutMs: 500 }),
    (error) => error.code === 'unreachable' && error.cause instanceof Error && error.cause.message.length > 0,
  );
});

test('流式下载只限空闲：持续有字节即使整份慢也成功，停住则真断', async t => {
  const { base, closed } = await peer(t, (req, res) => {
    res.writeHead(200);
    let count = 0;
    res.write('a');
    if (req.url === '/idle') return;
    const timer = setInterval(() => {
      res.write('b');
      if (++count === 8) { clearInterval(timer); res.end(); }
    }, 15);
    res.on('close', () => clearInterval(timer));
  });
  const slow = await outboundRequest({ url: base + '/active', idleTimeoutMs: 100, maxBytes: 50 });
  const chunks = [];
  for await (const chunk of slow.stream()) chunks.push(chunk);
  assert.equal(Buffer.concat(chunks).toString(), 'abbbbbbbb');
  const idle = await outboundRequest({ url: base + '/idle', idleTimeoutMs: 60 });
  await assert.rejects(async () => { for await (const chunk of idle.stream()) assert.equal(chunk.toString(), 'a'); }, error => error.code === 'timeout');
  for (let i = 0; i < 40 && !closed.includes('/idle'); i++) await new Promise(resolve => setTimeout(resolve, 25));
  assert.ok(closed.includes('/idle'));
});

test('正文读完了外面才撤：也读回 cancelled', async (t) => {
  const { base } = await peer(t, (req, res) => {
    res.writeHead(200, { 'content-type': 'text/plain' });
    res.end('whole body');
  });
  const controller = new AbortController();
  const reply = await outboundRequest({ url: `${base}/done`, timeoutMs: 2000, signal: controller.signal });
  try {
    controller.abort();
    await assert.rejects(reply.text(), (error) => error.code === 'cancelled');
  } finally {
    await reply.close();
  }
});