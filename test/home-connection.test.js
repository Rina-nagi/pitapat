const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const HomeConnection = require('../src/lib/HomeConnection');
const HomeBridge = require('../src/lib/HomeBridge');
const { LogBook } = require('../src/lib/logbook');

const timeoutMs = 200;
const token = 'home-connection-fixture-not-a-real-token';
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
async function bounded(operation) {
  let timer;
  try {
    return await Promise.race([operation, new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error('test deadline: request did not settle')), 3000);
    })]);
  } finally { clearTimeout(timer); }
}
async function openHome(handler) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'home-connection-'));
  const tokenFile = path.join(directory, 'token.json');
  fs.writeFileSync(tokenFile, JSON.stringify({ token }), { mode: 0o600 });
  const controller = new AbortController();
  const server = http.createServer((req, res) => {
    req.resume();
    assert.equal(req.headers.authorization, `Bearer ${token}`);
    handler(req, res);
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  return { directory, tokenFile, signal: controller.signal,
    url: `http://127.0.0.1:${server.address().port}`,
    connection: new HomeConnection({ tokenFile, timeoutMs }),
    close: async () => {
      controller.abort();
      server.closeAllConnections();
      await new Promise(resolve => server.close(resolve));
      fs.rmSync(directory, { recursive: true, force: true });
    } };
}
async function fixture(t, handler) {
  const h = await openHome(handler);
  t.after(h.close);
  return h;
}
// 进程里头一次 http 收发有冷启动，负载高时会吃满各格 200ms 的头期限，所以先用长期限付掉。
test.before(async () => {
  const h = await openHome((_req, res) => { res.writeHead(200); res.end('{"pending":[]}'); });
  try { await h.connection.get(h.url, '/api/dm/pending', h.signal, { timeoutMs: 10_000 }); } finally { await h.close(); }
});
function slowly(res, bytes, status = 200) {
  res.writeHead(status);
  res.flushHeaders();
  let part = 0;
  const write = () => {
    res.write(bytes.subarray(Math.floor(part * bytes.length / 12), Math.floor(++part * bytes.length / 12)));
    if (part === 12) { clearInterval(timer); res.end(); }
  };
  const timer = setInterval(write, 60);
  res.on('close', () => clearInterval(timer));
  write();
}

for (const [method, endpoint] of [
  ['get', '/api/group/history?room=all&limit=200'],
  ['get', '/api/group/history?room=all&limit=200&paged=1'],
  ['get', '/api/dm/pending'],
  ['post', '/api/agents/presence'],
  ['post', '/api/group/chat'],
]) {
  test(`HomeConnection ${method} ${endpoint} reads a continuously arriving body beyond the header deadline`, async t => {
    const expected = { text: 'slow response '.repeat(40) };
    const h = await fixture(t, (req, res) => {
      assert.equal(req.method, method.toUpperCase());
      assert.equal(req.url, endpoint);
      slowly(res, Buffer.from(JSON.stringify(expected)));
    });
    const started = Date.now();
    const actual = await bounded(h.connection[method](h.url, endpoint, h.signal, method === 'post' ? { sample: true } : undefined));
    assert.deepEqual(actual, expected);
    assert.ok(Date.now() - started >= timeoutMs * 3);
  });
}

test('HomeConnection times out when response headers never arrive', async t => {
  const h = await fixture(t, () => {});
  await assert.rejects(bounded(h.connection.get(h.url, '/api/dm/pending', h.signal)), { code: 'timeout' });
});

test('HomeConnection times out when a partial response stops arriving', async t => {
  const h = await fixture(t, (_req, res) => {
    res.writeHead(200); res.flushHeaders(); res.write('{"pending":[');
  });
  await assert.rejects(bounded(h.connection.get(h.url, '/api/dm/pending', h.signal)), { code: 'timeout' });
});

test('HomeConnection download keeps every byte beyond the header deadline', async t => {
  const expected = Buffer.from(Array.from({ length: 4096 }, (_, i) => i % 256));
  const h = await fixture(t, (_req, res) => slowly(res, expected));
  const started = Date.now();
  assert.deepEqual(await bounded(h.connection.download(h.url, '/uploads/sample.bin', h.signal)), expected);
  assert.ok(Date.now() - started >= timeoutMs * 3);
});

test('HomeConnection SSE can stay silent beyond the request timeout', async t => {
  const h = await fixture(t, (_req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    res.write('data: {"sample":true}\n\n');
    const timer = setTimeout(() => res.end(), timeoutMs * 3);
    res.on('close', () => clearTimeout(timer));
  });
  const events = [], started = Date.now();
  await assert.rejects(bounded(h.connection.get(h.url, '/api/dm/events', h.signal, {
    onEvent: event => events.push(event),
  })), { code: 'disconnected' });
  assert.deepEqual(events, [{ sample: true }]);
  assert.ok(Date.now() - started >= timeoutMs * 3);
});

test('HomeConnection chat reads a slow rejection body without losing the upstream error', async t => {
  const expected = 'slow rejection '.repeat(10);
  const h = await fixture(t, (_req, res) => slowly(res, Buffer.from(JSON.stringify({ error: expected })), 422));
  await assert.rejects(bounded(h.connection.post(h.url, '/api/group/chat', h.signal, { message: 'sample' })), {
    code: 'http_422', statusCode: 422, upstreamError: expected,
  });
});

test('HomeConnection allows only the exact home data families and verbs', async t => {
  const requests = [];
  const h = await fixture(t, (req, res) => {
    requests.push([req.method, req.url]);
    res.setHeader('Content-Type', 'application/json');
    res.end('{"ok":true}');
  });
  const calls = [
    ['get', '/api/threads?include_archived=1&kind=%E4%B8%BB%E7%BA%BF'],
    ['get', '/api/threads/%E4%B8%BB%E7%BA%BF%20%C2%B7%20%E4%B8%80'],
    ['post', '/api/threads/%E4%B8%BB%E7%BA%BF%20%C2%B7%20%E4%B8%80/asks', { who: 'mouse', text: 'decide' }],
    ['get', '/api/asks?state=open%2Creplied&project=app&thread=main&space=%E5%B7%A5%E4%BD%9C&include_archived=1'],
    ['get', '/api/asks/recipients'],
    ['post', '/api/asks/ask-1/reply', { to: 'mouse', cc: [], text: 'answer' }],
    ['post', '/api/asks/ask-1/close', { who: 'mouse', decision: 'done' }],
    ['post', '/api/threads', {}],
    ['post', '/api/group/post', { sender: 'mouse', content: '@main report', reDispatch: true }],
    ['post', '/api/group/roster', { entries: [{ id: 'mouse', kind: 'main', mouse: 'mouse' }] }],
    ['patch', '/api/threads/%E4%B8%BB%E7%BA%BF%20%C2%B7%20%E4%B8%80', { next: 'x' }],
    ['put', '/api/threads/%E4%B8%BB%E7%BA%BF%20%C2%B7%20%E4%B8%80/plan', { items: ['x'] }],
    ['delete', '/api/map-items/7', undefined],
    ['get', '/api/map-items?project=app'],
    ['get', '/api/projects'],
    ['get', '/api/projects/prefix-suggestion?name=%E6%96%B0'],
    ['post', '/api/projects', { name: '新项目', prefix: 'NEW' }],
    ['get', '/api/orders?brief=1&status=in_progress'],
    ['get', '/api/orders/APP-1?since=7&full=1'],
    ['post', '/api/agent/kimi-s9/chat', { message: '转发私聊', clientMessageId: 'y' }],
  ];
  for (const [method, endpoint, body] of calls) {
    if (method === 'get') await h.connection.get(h.url, endpoint, h.signal);
    else await h.connection[method](h.url, endpoint, h.signal, body);
  }
  assert.equal(requests.length, calls.length);
  await assert.rejects(h.connection.get(h.url, '/api/agents', h.signal), { code: 'unsupported_endpoint' });
  await assert.rejects(h.connection.post(h.url, '/api/orders', h.signal, {}), { code: 'unsupported_endpoint' });
  await assert.rejects(h.connection.post(h.url, '/api/threads/%E4%B8%BB%E7%BA%BF%20%C2%B7%20%E4%B8%80/plan/1/check', h.signal, {}), { code: 'unsupported_endpoint' });
  await assert.rejects(h.connection.get(h.url, '/api/asks?unexpected=1', h.signal), { code: 'unsupported_endpoint' });
  await assert.rejects(h.connection.put(h.url, '/api/asks/ask-1/reply', h.signal, {}), { code: 'unsupported_endpoint' });
  await assert.rejects(h.connection.post(h.url, '/api/asks/recipients', h.signal, {}), { code: 'unsupported_endpoint' });
  await assert.rejects(h.connection.get(h.url, '/api/asks/recipients?all=1', h.signal), { code: 'unsupported_endpoint' });
  await assert.rejects(h.connection.get(h.url, '/api/projects/prefix-suggestion', h.signal), { code: 'unsupported_endpoint' });
  await assert.rejects(h.connection.get(h.url, '/api/projects/prefix-suggestion?name=x&extra=1', h.signal), { code: 'unsupported_endpoint' });
  await assert.rejects(h.connection.post(h.url, '/api/projects?sort=1', h.signal, {}), { code: 'unsupported_endpoint' });
  await assert.rejects(h.connection.delete(h.url, '/api/projects', h.signal, {}), { code: 'unsupported_endpoint' });
  await assert.rejects(h.connection.get(h.url, '/api/projects?sort=1', h.signal), { code: 'unsupported_endpoint' });
  await assert.rejects(h.connection.get(h.url, '/api/orders/APP-1?unexpected=1', h.signal), { code: 'unsupported_endpoint' });
  await assert.rejects(h.connection.get(h.url, '/api/orders/APP-1/audit-state?full=1', h.signal), { code: 'unsupported_endpoint' });
  await assert.rejects(h.connection.post(h.url, '/api/group/post?x=1', h.signal, {}), { code: 'unsupported_endpoint' });
  await assert.rejects(h.connection.post(h.url, '/api/agent/kimi/chat?x=1', h.signal, {}), { code: 'unsupported_endpoint' });
  await assert.rejects(h.connection.post(h.url, '/api/group/other', h.signal, {}), { code: 'unsupported_endpoint' });
  await assert.rejects(h.connection.get(h.url, '//example.invalid/api/threads', h.signal), { code: 'unsupported_endpoint' });
  assert.equal(requests.length, calls.length);
});

test('HomeConnection dismiss is native-home only; any other home kind refuses it before sending', async t => {
  const received = [];
  const h = await fixture(t, (req, res) => {
    received.push(req.url);
    res.setHeader('Content-Type', 'application/json');
    res.end('{"ask":{"state":"closed"},"order":null}');
  });
  const native = new HomeConnection({ tokenFile: h.tokenFile, timeoutMs, kind: 'mousecrew' });
  assert.equal((await native.post(h.url, '/api/asks/7/dismiss', h.signal)).ask.state, 'closed');
  await assert.rejects(h.connection.post(h.url, '/api/asks/7/dismiss', h.signal), { code: 'unsupported_endpoint' });
  assert.deepEqual(received, ['/api/asks/7/dismiss']);
});

test('HomeConnection native history admits one bounded direction and rejects conflicting or extra parameters before sending', async t => {
  const received = [];
  const h = await fixture(t, (req, res) => { received.push(req.url); res.end('{"ok":true}'); });
  const connection = new HomeConnection({ tokenFile: h.tokenFile, timeoutMs, kind: 'mousecrew' });
  const cursor = Buffer.from(JSON.stringify({ v: 1, c: 'dm-own', s: null, ts: '2026-12-03', id: 1 })).toString('base64url');
  const routes = ['/api/agent/own/history?limit=200', `/api/agent/own/history?before=${cursor}&limit=200`,
    '/api/agent/own/history?around=1&limit=100', `/api/agent/own/history?after=${cursor}&limit=100`];
  for (const route of routes) assert.equal((await connection.get(h.url, route, h.signal)).ok, true);
  for (const query of ['around=1&after=' + cursor, 'around=1&before=' + cursor, 'after=' + cursor + '&localSessionId=x',
    'around=1&limit=101', 'after=broken!', 'around=', 'before=' + cursor + '&after=' + cursor, 'before=' + cursor + '&unknown=1']) {
    await assert.rejects(connection.get(h.url, '/api/agent/own/history?' + query, h.signal), { code: 'unsupported_endpoint' });
  }
  await assert.rejects(h.connection.get(h.url, routes[2], h.signal), { code: 'unsupported_endpoint' });
  assert.deepEqual(received, routes);
});

test('HomeConnection native search only sends q, window and before, with the production query value rules', async t => {
  const received = [];
  const h = await fixture(t, (req, res) => { received.push(req.url); res.end('{"ok":true}'); });
  const connection = new HomeConnection({ tokenFile: h.tokenFile, timeoutMs, kind: 'mousecrew' });
  const route = '/api/messages/search?' + new URLSearchParams({ q: '字面 * 词', window: 'own', before: 'opaque-cursor' });
  assert.equal((await connection.get(h.url, route, h.signal)).ok, true);
  for (const query of ['q=word', 'q=word&window=', 'q=&window=own', 'q=' + '字'.repeat(101) + '&window=own',
    'q=word&window=own&group=1', 'q=word&window=own&meeting=x', 'q=word&window=own&limit=20',
    'q=word&window=own&window=foreign', 'q=word&q=other&window=own', 'q=word&window=own&unknown=1']) {
    await assert.rejects(connection.get(h.url, '/api/messages/search?' + query, h.signal), { code: 'unsupported_endpoint' });
  }
  await assert.rejects(h.connection.get(h.url, route, h.signal), { code: 'unsupported_endpoint' });
  await assert.rejects(connection.post(h.url, route, h.signal, {}), { code: 'unsupported_endpoint' });
  assert.deepEqual(received, [route]);
});

test('HomeConnection keeps main codes and only adds whether the socket ever connected', async t => {
  // 家读完请求体就掐断：码还是 main 那三个里挑（掐的方式不同，network / timeout 都可能），
  // 新加的只有 connected 这个字段。
  const taken = await fixture(t, (req, res) => {
    req.on('end', () => req.socket.destroy());
  });
  await assert.rejects(taken.connection.post(taken.url, '/api/projects', taken.signal, { name: 'x' }), error => {
    assert.ok(['network', 'timeout'].includes(error.code), '码跟 main 一样，不另造');
    assert.equal(error.connected, true, '连上过：这一发可能已经落到那头');
    return true;
  });
  // 连接被拒：连都没连上，connected 是 false。
  const neverLeft = await fixture(t, () => {});
  await neverLeft.connection.post('http://127.0.0.1:1', '/api/projects', neverLeft.signal, { name: 'x' })
    .then(() => assert.fail('connection refused must reject'), error => {
      assert.equal(error.code, 'network', '连不上还是 network，码没变');
      assert.equal(error.connected, false, '没连上：这一发根本没出去');
    });
});

test('HomeConnection reads a reply that really started as network with connected', async t => {
  // 头和一截 body 真到了客户端以后那头才掐（隔一拍再 destroy）：这条才走到 incoming.on('error')。
  // 同一拍里 writeHead + write + destroy 走的是 request.on('error')，压根读不到头（C-011 B）。
  const h = await fixture(t, (req, res) => {
    res.writeHead(200, { 'Content-Type': 'application/json', 'Content-Length': '500' });
    res.write('{"id":"half');
    setTimeout(() => req.socket.destroy(), 50);
  });
  await assert.rejects(h.connection.post(h.url, '/api/projects', h.signal, { name: 'x' }), error => {
    assert.equal(error.code, 'network', '码跟 main 一样：读到一半断是 network，不是 disconnected');
    assert.equal(error.connected, true, '连上过、头都收到了：这一发可能已经落到那头');
    return true;
  });
});

test('HomeConnection calls it network when the socket never connects, and timeout once it did', async t => {
  // 连都没连上就到点：用替身让 socket 永远等不到 connect（⛔ 靠连一个不可达地址，
  // 换台机器同样的代码结果就不一样了）。
  const stalled = await fixture(t, () => {});
  const original = http.request;
  const net = require('node:net');
  http.request = () => {
    const req = new (require('node:events').EventEmitter)();
    req.end = () => { const socket = new net.Socket(); setImmediate(() => req.emit('socket', socket)); };
    req.destroy = () => {};
    return req;
  };
  t.after(() => { http.request = original; });
  await stalled.connection.post(stalled.url, '/api/projects', stalled.signal, { name: 'x' })
    .then(() => assert.fail('a stalled connect must reject'), error => {
      assert.equal(error.code, 'timeout', '码跟 main 一样：连都没连上就到点，main 上也叫 timeout');
      assert.equal(error.connected, false, '没连上');
    });
  http.request = original;

  // 连上了、那头只收不应：握手过得去，就是等不到回话 ⇒ timeout，且带 connected。
  const accepted = new Set();
  const silent = net.createServer(socket => { accepted.add(socket); });
  await new Promise(resolve => silent.listen(0, '127.0.0.1', resolve));
  t.after(async () => {
    for (const socket of accepted) socket.destroy();
    await new Promise(resolve => silent.close(resolve));
  });
  const quiet = await fixture(t, () => {});
  await quiet.connection.post(`http://127.0.0.1:${silent.address().port}`, '/api/projects', quiet.signal, { name: 'x' })
    .then(() => assert.fail('an accepted but silent home must reject'), error => {
      assert.equal(error.code, 'timeout', '码跟 main 一样');
      assert.equal(error.connected, true, '连上了：这一发可能已经发出去了');
    });
});

test('HomeConnection native brief order reads reach home as an array without widening query access', async t => {
  const rows = [{ id: 'APP-1', thread: 'Main', status: 'assigned', assignee: 'member' }], requests = [];
  const h = await fixture(t, (req, res) => {
    requests.push(req.url);
    res.setHeader('Content-Type', 'application/json');
    res.end(JSON.stringify(rows));
  });
  const connection = new HomeConnection({ tokenFile: h.tokenFile, timeoutMs, kind: 'mousecrew' });
  assert.deepEqual(await connection.get(h.url, '/api/orders?brief=1', h.signal), rows);
  assert.deepEqual(requests, ['/api/orders?brief=1']);
  await assert.rejects(connection.get(h.url, '/api/orders?brief=1&unknown=1', h.signal), { code: 'unsupported_endpoint' });
  assert.equal(requests.length, 1);
});

test('the batched order-title read passes both allow-lists; a home that refuses it with 400 is read one order at a time', async t => {
  const { createSideThreads } = require('../src/lib/side-threads');
  for (const kind of [undefined, 'mousecrew']) {
    for (const refuses of [false, true]) {
      const requests = [];
      const h = await fixture(t, (req, res) => {
        requests.push(req.url);
        res.setHeader('Content-Type', 'application/json');
        const url = new URL(req.url, 'http://home');
        if (url.pathname === '/api/orders') {
          if (refuses) {
            res.statusCode = 400;
            return res.end(JSON.stringify({ error: 'brief 只认 1（不带 = 全量），收到 "title"' }));
          }
          return res.end(JSON.stringify(url.searchParams.get('ids').split(',').map(id => ({ id, title: `一次 ${id}` }))));
        }
        const id = url.pathname.slice('/api/orders/'.length);
        return res.end(JSON.stringify({ id, title: `逐张 ${id}`, status: 'closed' }));
      });
      const connection = new HomeConnection({ tokenFile: h.tokenFile, timeoutMs, kind });
      const homeBridge = { requestData: (method, endpoint) => connection.get(h.url, endpoint, h.signal) };
      const titles = await createSideThreads({ store: null, homeBridge }).orderTitles(['APP-1', 'APP-2', 'APP-1']);
      const how = refuses ? '逐张' : '一次';
      assert.deepEqual([...titles.entries()], [['APP-1', `${how} APP-1`], ['APP-2', `${how} APP-2`]], `${kind} ${refuses}`);
      assert.equal(requests[0], '/api/orders?ids=APP-1%2CAPP-2&brief=title');
      assert.deepEqual(requests.slice(1).sort(), refuses ? ['/api/orders/APP-1', '/api/orders/APP-2'] : []);
    }
  }
});

test('the by-thread order read and the open filter pass both allow-lists', async t => {
  const { createSideThreads } = require('../src/lib/side-threads');
  const rows = [{ id: 'APP-1', thread: '甲 · 主线', status: 'assigned', title: '一', assignee: 'member' },
    { id: 'APP-2', thread: '乙', status: 'closed', title: '二', assignee: 'member' }];
  for (const kind of [undefined, 'mousecrew']) {
    const requests = [];
    const h = await fixture(t, (req, res) => {
      requests.push(req.url);
      res.setHeader('Content-Type', 'application/json');
      const query = new URL(req.url, 'http://home').searchParams;
      res.end(JSON.stringify(rows.filter(row => (!query.has('thread') || row.thread === query.get('thread'))
        && (!query.has('open') || row.status !== 'closed'))));
    });
    const connection = new HomeConnection({ tokenFile: h.tokenFile, timeoutMs, kind });
    const homeBridge = { requestData: (method, endpoint) => connection.get(h.url, endpoint, h.signal) };
    const orders = await createSideThreads({ store: null, homeBridge }).threadOrders('甲 · 主线');
    assert.deepEqual(orders.map(order => order.id), ['APP-1'], String(kind));
    assert.deepEqual(await connection.get(h.url, '/api/orders?brief=1&open=1', h.signal), [rows[0]], String(kind));
    assert.deepEqual(requests, ['/api/orders?brief=1&thread=%E7%94%B2+%C2%B7+%E4%B8%BB%E7%BA%BF', '/api/orders?brief=1&open=1'], String(kind));
  }
});

test('the page and detail cursor parameters pass both allow-lists, and an unknown one still fails', async t => {
  const h = await fixture(t, (req, res) => {
    res.setHeader('Content-Type', 'application/json');
    res.end('{"ok":true}');
  });
  for (const kind of [undefined, 'mousecrew']) {
    const connection = new HomeConnection({ tokenFile: h.tokenFile, timeoutMs, kind });
    await bounded(connection.get(h.url, '/api/orders?brief=1&limit=50&q=x&status=closed&open=1', h.signal));
    await bounded(connection.get(h.url, '/api/orders?cursor=abc_-1', h.signal));
      await bounded(connection.get(h.url, `/api/orders/APP-1?logs_cursor=abc&timeline_cursor=def&full=1${kind ? '' : '&paged=1'}`, h.signal));
    await assert.rejects(bounded(connection.get(h.url, '/api/orders?brief=1&limit=50&nope=1', h.signal)), { code: 'unsupported_endpoint' }, String(kind));
    await assert.rejects(bounded(connection.get(h.url, '/api/orders/APP-1?logs_cursor=abc&nope=1', h.signal)), { code: 'unsupported_endpoint' }, String(kind));
  }
});

test('HomeBridge posts a group report with the exact sender, content, and dispatch choice', async t => {
  let received;
  const h = await fixture(t, (req, res) => {
    assert.equal(req.method, 'POST');
    assert.equal(req.url, '/api/group/post');
    let body = '';
    req.on('data', chunk => { body += chunk; });
    req.on('end', () => {
      received = JSON.parse(body);
      res.end('{"ok":true}');
    });
  });
  const logbook = new LogBook(h.directory);
  const bridge = new HomeBridge({ directory: h.directory, logbook,
    config: { privateUrl: h.url, publicUrl: h.url, tokenFile: h.tokenFile,
      mainAgentMention: 'main-agent' },
    manager: { list: () => [], status: () => ({}) } });
  bridge.controller = new AbortController();
  bridge.connected = true;
  t.after(() => { bridge.destroy(); logbook.close(); });

  await bridge.reportGroup('mouse-home', '@main-agent 窗口换窗失败', true);
  assert.deepEqual(received, {
    sender: 'mouse-home', content: '@main-agent 窗口换窗失败', reDispatch: true,
  });
});

test('HomeBridge posts a DM reply home with the window\'s own home address', async t => {
  let received;
  const h = await fixture(t, (req, res) => {
    let body = '';
    req.on('data', chunk => { body += chunk; });
    req.on('end', () => {
      received = { method: req.method, path: req.url, body: JSON.parse(body || '{}') };
      res.end('{"ok":true}');
    });
  });
  const logbook = new LogBook(h.directory);
  const bridge = new HomeBridge({ directory: h.directory, logbook,
    config: { privateUrl: h.url, publicUrl: h.url, tokenFile: h.tokenFile },
    manager: { list: () => [], status: () => ({}) } });
  bridge.controller = new AbortController();
  bridge.connected = true;
  t.after(() => { bridge.destroy(); logbook.close(); });

  await bridge.reportDm('kimi-s12345678', '回一句私聊');
  assert.deepEqual(received, { method: 'POST', path: '/api/dm/kimi-s12345678/post',
    body: { content: '回一句私聊' } });
});

test('HomeConnection rejects cross-origin endpoints and wrong legacy methods before sending', async t => {
  const intended = [];
  const h = await fixture(t, (req, res) => {
    intended.push(req.url);
    res.end('{"ok":true}');
  });
  const other = [];
  const server = http.createServer((req, res) => {
    other.push({ path: req.url, authorization: req.headers.authorization });
    res.end('{"ok":true}');
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(async () => {
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
  });
  const crossOrigin = `/\\127.0.0.1:${server.address().port}/api/threads`;
  await assert.rejects(h.connection.get(h.url, crossOrigin, h.signal), { code: 'unsupported_endpoint' });
  await assert.rejects(h.connection.delete(h.url, '/api/dm/pending', h.signal), { code: 'unsupported_endpoint' });
  assert.deepEqual(intended, []);
  assert.deepEqual(other, []);
});

test('HomeBridge connects and polls slow 200-row history without reopening its streams', async t => {
  const rows = Array.from({ length: 200 }, (_, n) => ({
    room: 'fixture-room', ts: `time-${n}`, content: 'x'.repeat(1800), metadata: '{"sender":"fixture-sender"}',
  }));
  let histories = 0, pending = 0, opened = 0;
  const h = await fixture(t, (req, res) => {
    if (req.url.includes('/events')) {
      opened++;
      res.writeHead(200, { 'Content-Type': 'text/event-stream' }); res.write(': connected\n\n');
    } else if (req.url.includes('/history')) {
      histories++;
      slowly(res, Buffer.from(JSON.stringify({ messages: rows })));
    } else if (req.url === '/api/dm/pending') {
      pending++; res.end('{"pending":[]}');
    } else res.end('{"ok":true}');
  });
  const logbook = new LogBook(h.directory);
  const bridge = new HomeBridge({ directory: h.directory, logbook,
    config: { privateUrl: h.url, publicUrl: h.url, tokenFile: h.tokenFile },
    manager: { list: () => [], status: () => ({}) },
    timing: { request: timeoutMs, poll: 40 } });
  t.after(() => { bridge.destroy(); logbook.close(); });
  bridge.start();
  await bounded((async () => {
    while (!h.signal.aborted && pending < 2) await sleep(10);
  })());
  assert.equal(bridge.status().connected, true);
  assert.equal(bridge.status().baselineCount, 200);
  assert.equal(bridge.status().error, null);
  assert.equal(histories, 2);
  assert.equal(opened, 2);
  assert.equal(logbook.query({ q: '已连家' }).entries.length, 1);
  bridge.destroy();
});

test('a rejected roster POST keeps the upstream error verbatim', async t => {
  const h = await fixture(t, (_req, res) => {
    res.writeHead(400, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: 'invalid_roster: 最多 200 条' }));
  });
  await assert.rejects(bounded(h.connection.post(h.url, '/api/group/roster', h.signal, { entries: [] })), {
    code: 'http_400', statusCode: 400, upstreamError: 'invalid_roster: 最多 200 条',
  });
});

test('another rejected POST still answers only the status code', async t => {
  const h = await fixture(t, (_req, res) => {
    res.writeHead(400, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: 'bad_dm: 说清楚了' }));
  });
  const error = await h.connection.post(h.url, '/api/dm/someone/post', h.signal, { content: 'x' })
    .catch(err => err);
  assert.equal(error.code, 'http_400');
  assert.equal(error.upstreamError, undefined, 'non-roster POSTs do not read the rejection body');
});
