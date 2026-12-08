const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { createAgentLiveFeed } = require('../src/lib/agent-live-feed');

// 后台真实的 open() 产帧交给界面那条总通道的客户端（desktop/renderer/src/liveFeed.js）：
// 客户端断线很久再回来时，后台给 hello（切点）、给被淘汰窗口的 stale，其它窗口还能补到的
// 帧照序补。这些帧的序号不连续是协议允许的，客户端必须把它应用掉，不能当漏包反复重连。
test('the renderer live feed applies what the backend real open() replays after a long gap', async () => {
  const { createLiveFeed } = await import('../desktop/renderer/src/liveFeed.js');
  const manager = new EventEmitter();
  manager.instances = new Map();
  const server = createAgentLiveFeed({ manager, serverStartedAt: 's1', backgroundPrefixes: new Map() });
  const open = query => {
    const res = new EventEmitter(), req = new EventEmitter(), out = [];
    req.query = query;
    res.writeHead = () => {};
    res.write = text => {
      const data = text.match(/^data: (.*)$/m);
      if (data) out.push([JSON.parse(data[1]), text.match(/^id: (.*)$/m)?.[1]]);
      return true;
    };
    server.open(req, res);
    req.emit('close');
    return out;
  };
  const seen = [], routes = [];
  let wire, reconnects = 0;
  createLiveFeed({
    subscribe: options => {
      wire = options;
      routes.push(typeof options.route === 'function' ? options.route() : options.route);
      return { close() {}, reconnect() { reconnects += 1; } };
    },
    onOpen() {}, onClose() {}, onReset() {}, onTurn() {}, onStale() {}, onEvent: (id, event) => seen.push([id, event.type, event.seq]),
  });
  wire.onState('connected');
  open({}).forEach(([data, id]) => wire.onEvent(data, id));
  wire.onState('reconnecting', 'gone');
  for (let i = 0; i < 20_000; i += 1) server.publish('a', { type: 'state', state: 'busy' });
  server.publish('b', { type: 'state', state: 'busy' });
  const since = new URL(wire.route(), 'http://local.invalid').searchParams;
  const replay = open(Object.fromEntries(since));
  replay.forEach(([data, id]) => wire.onEvent(data, id));
  assert.deepEqual(replay.map(([data]) => data.type), ['hello', 'stale', 'state']);
  assert.equal(reconnects, 0, 'the cut is the replay the backend promised, not a hole');
  assert.deepEqual(seen.map(([id, type, seq]) => [id, type, seq]), [['b', 'state', 20001]]);
  assert.equal(since.get('since'), '0');
  assert.equal(since.get('server'), 's1');
});
// 后台缓冲装得下的事件，界面的解析器必须收得下：收不下的那条会在每次重连时从同一个游标原样补发，
// 整台设备的总通道永远卡在它上面（11-26 05:17 真场：一条 reply 带整轮快照 1,087,085 字）。
test('the renderer parser accepts every event the backend buffer can keep', async () => {
  const { SSE_EVENT_LIMIT } = await import('../desktop/renderer/src/sse.js');
  const { BUFFER_BYTES } = require('../src/lib/agent-live-feed');
  assert.ok(Number.isSafeInteger(BUFFER_BYTES) && BUFFER_BYTES > 0);
  assert.ok(SSE_EVENT_LIMIT >= BUFFER_BYTES,
    `renderer SSE_EVENT_LIMIT ${SSE_EVENT_LIMIT} is below backend BUFFER_BYTES ${BUFFER_BYTES}`);
});

test('a reply larger than a million characters goes through the real parser once and the feed keeps going', async () => {
  const { subscribeSSE } = await import('../desktop/renderer/src/sse.js');
  const { createLiveFeed } = await import('../desktop/renderer/src/liveFeed.js');
  const manager = new EventEmitter();
  manager.instances = new Map();
  const server = createAgentLiveFeed({ manager, serverStartedAt: 's1', backgroundPrefixes: new Map() });
  const encoder = new TextEncoder();
  const routes = [];
  // 后台真的 open() 写出来的字，按 64 KB 一段（会切开多字节字）喂给界面真用的 subscribeSSE。
  const fetchImpl = async (url, { signal }) => {
    const target = new URL(url);
    routes.push(target.pathname + target.search);
    const req = new EventEmitter(), res = new EventEmitter();
    req.query = Object.fromEntries(target.searchParams);
    let controller;
    const body = new ReadableStream({ start(c) { controller = c; }, cancel() { req.emit('close'); } });
    res.writeHead = () => {};
    res.write = text => {
      const bytes = encoder.encode(text);
      for (let at = 0; at < bytes.length; at += 65536) controller.enqueue(bytes.slice(at, at + 65536));
      return true;
    };
    res.destroy = () => controller.error(new Error('destroyed'));
    signal.addEventListener('abort', () => { req.emit('close'); try { controller.error(new Error('aborted')); } catch { /* closed */ } });
    server.open(req, res);
    return { ok: true, status: 200, headers: { get: () => 'text/event-stream' }, body };
  };
  const cursor = { server: null, last: -1 };
  const seen = [];
  let sub, opened;
  const openedOnce = new Promise(resolve => { opened = resolve; });
  const feed = createLiveFeed({
    cursor,
    subscribe: options => (sub = subscribeSSE({
      ...options, getConnection: async () => ({ baseUrl: 'http://127.0.0.1:1', token: 't' }), fetchImpl, retryMs: 5,
    })),
    onOpen: () => opened(), onClose() {}, onReset() {}, onTurn() {}, onStale() {},
    onEvent: (id, event) => seen.push([id, event.type, event.seq, event.text?.length]),
  });
  try {
    await openedOnce;
    const text = '字'.repeat(1_100_000);
    server.publish('big', { type: 'reply', text });
    for (let i = 0; i < 3; i += 1) server.publish('other', { type: 'state', state: i === 2 ? 'idle' : 'busy' });
    const deadline = Date.now() + 5000;
    while (seen.length < 4 && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 20));
    assert.equal(routes.length, 1, `the feed connected once, not a reconnect loop: ${routes.slice(0, 3).join(' | ')}`);
    assert.equal(cursor.last, 4, 'the cursor walked past the large reply to the last event');
    assert.deepEqual(seen, [['big', 'reply', 1, 1_100_000], ['other', 'state', 2, undefined], ['other', 'state', 3, undefined], ['other', 'state', 4, undefined]]);
  } finally {
    feed.close();
    await sub.done;
  }
});
