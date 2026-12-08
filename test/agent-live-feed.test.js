const { TOKEN, assert, boot, crypto, normalizeAgent, openAgentFeed, os, test } = require('./routes-helpers.cjs');
const net = require('node:net');
const { URL } = require('node:url');

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

function rawFeed(base, query = '') {
  const socket = net.connect(Number(new URL(base).port), '127.0.0.1');
  const frames = [];
  let buffered = '';
  socket.on('error', () => {});
  socket.on('data', chunk => {
    buffered += chunk.toString('latin1');
    for (;;) {
      const boundary = buffered.indexOf('\n\n');
      if (boundary === -1) return;
      const raw = buffered.slice(0, boundary + 2);
      buffered = buffered.slice(boundary + 2);
      const lines = raw.split('\n');
      const idLine = lines.find(line => line.startsWith('id: '));
      const dataLine = lines.find(line => line.startsWith('data: '));
      if (!dataLine) continue;
      frames.push({ id: idLine ? Number(idLine.slice(4)) : null, data: JSON.parse(dataLine.slice(6)) });
    }
  });
  socket.write(`GET /api/agents/events${query} HTTP/1.1\r\nHost: 127.0.0.1\r\nAuthorization: Bearer ${TOKEN}\r\n\r\n`);
  return { socket, frames };
}

test('the machine-wide feed opens with hello and one turn record per window already running one', async (t) => {
  const crew = [
    normalizeAgent({ id: 'running', transport: 'local', runner: 'claude', workDir: os.tmpdir() }),
    normalizeAgent({ id: 'idle', transport: 'local', runner: 'claude', workDir: os.tmpdir() }),
    normalizeAgent({ id: 'never-used', transport: 'local', runner: 'claude', workDir: os.tmpdir() }),
  ];
  const { ctx, base, call } = await boot(t, crew);
  ctx.manager.emit('state', { agent: 'running', state: 'busy' });
  const snapshot = { version: 1, id: 'turn-1', startedAt: '2026-01-01T00:00:00.000Z', items: [] };
  ctx.manager.runtime('running').readTurnSnapshot = () => snapshot;
  ctx.manager.runtime('idle');
  const instances = ctx.manager.instances.size;

  const feed = await openAgentFeed(base);
  t.after(() => feed.cancel());
  const hello = await feed.next();
  const health = (await call('GET', '/healthz', undefined, { token: null })).body;
  assert.equal(hello.id, null);
  assert.deepEqual(hello.data, { type: 'hello', server: health.startedAt, seq: 1, reset: true });
  const turn = await feed.next();
  assert.deepEqual(turn.data, { type: 'turn', windowId: 'running', turn: snapshot });
  assert.equal(ctx.manager.instances.has('never-used'), false, 'opening the feed never spawns a window runtime');
  assert.equal(ctx.manager.instances.size, instances);
});

test('a reconnect gets exactly the gap, then keeps going without a repeat', async (t) => {
  const { ctx, base } = await boot(t);
  const first = await openAgentFeed(base);
  const hello = await first.next();
  const seen = [];
  for (const state of ['one', 'two', 'three', 'four', 'five']) {
    ctx.manager.emit('state', { agent: 'backend', state });
    seen.push(await first.next());
  }
  await first.cancel();
  assert.deepEqual(seen.map(({ id }) => id), [1, 2, 3, 4, 5]);

  const again = await openAgentFeed(base, { server: hello.data.server, since: 2 });
  const resumed = await again.next();
  assert.deepEqual(resumed.data, { type: 'hello', server: hello.data.server, seq: 5, reset: false });
  const replayed = [await again.next(), await again.next(), await again.next()];
  assert.deepEqual(replayed.map(({ id }) => id), [3, 4, 5]);
  for (const event of replayed) {
    const before = seen.find(({ id }) => id === event.id);
    assert.deepEqual(event.data, before.data, 'a replayed event is the event itself');
  }
  ctx.manager.emit('state', { agent: 'backend', state: 'six' });
  const after = await again.next();
  await again.cancel();
  assert.equal(after.id, 6, 'nothing was sent twice and nothing was skipped');
  assert.equal(after.data.state, 'six');
});

test('a window whose events left the buffer gets one stale record; a window still in it gets its gap', async (t) => {
  const { ctx, base } = await boot(t);
  for (let index = 0; index < 20_001; index += 1) {
    ctx.manager.emit('state', { agent: 'backend', state: 'busy' });
  }
  ctx.manager.emit('state', { agent: 'auditor', state: 'one' });
  ctx.manager.emit('state', { agent: 'auditor', state: 'two' });

  const first = await openAgentFeed(base);
  const hello = await first.next();
  await first.cancel();
  assert.equal(hello.data.seq, 20_003);

  const again = await openAgentFeed(base, { server: hello.data.server, since: 0 });
  const resumed = await again.next();
  assert.deepEqual(resumed.data, { type: 'hello', server: hello.data.server, seq: 20_003, reset: false });
  const stale = await again.next();
  assert.deepEqual(stale.data, { type: 'stale', windowId: 'backend', turn: null });
  const kept = [await again.next(), await again.next()];
  await again.cancel();
  assert.deepEqual(kept.map(({ data }) => [data.windowId, data.state]), [['auditor', 'one'], ['auditor', 'two']]);
  assert.deepEqual(kept.map(({ id }) => id), [20_002, 20_003]);
});

test('text for one turn goes out as one event, and another event in between flushes it first', async (t) => {
  const { ctx, base } = await boot(t);
  const feed = await openAgentFeed(base);
  t.after(() => feed.cancel());
  await feed.next();
  const delta = (text, extra, ts) => ctx.manager.emit('thinking', {
    agent: 'backend', phase: 'delta', id: 'thought-1', text, showInConversation: true, ts, extra,
  });

  delta('half', { a: 1 }, '2026-01-01T00:00:00.000Z');
  delta(' a sentence', { a: 1 }, '2026-01-01T00:00:00.010Z');
  const merged = await feed.next();
  assert.equal(merged.data.type, 'thinking');
  assert.equal(merged.data.text, 'half a sentence');
  assert.equal(merged.data.ts, '2026-01-01T00:00:00.000Z', 'the merged event keeps the first piece’s ts');
  assert.deepEqual(merged.data.extra, { a: 1 });
  assert.equal(merged.id, 1);

  delta('left', { a: 1 }, '2026-01-01T00:00:01.000Z');
  delta('right', { a: 2 }, '2026-01-01T00:00:01.010Z');
  const split = [await feed.next(), await feed.next()];
  assert.deepEqual(split.map(({ data }) => [data.text, data.extra.a]), [['left', 1], ['right', 2]]);

  delta('before the tool', {}, '2026-01-01T00:00:02.000Z');
  ctx.manager.emit('tool', { agent: 'backend', phase: 'start', id: 'tool-1', name: 'read', input: '{}' });
  const flushed = [await feed.next(), await feed.next()];
  assert.deepEqual(flushed.map(({ data }) => data.type), ['thinking', 'tool']);
  assert.equal(flushed[0].data.text, 'before the tool');

  delta('on the timer', {}, '2026-01-01T00:00:03.000Z');
  const onTimer = await feed.next();
  assert.equal(onTimer.data.text, 'on the timer', '50 ms alone sends the held text');
  delta('after the timer', {}, '2026-01-01T00:00:04.000Z');
  const next = await feed.next();
  assert.equal(next.data.text, 'after the timer');
  assert.equal(next.id, onTimer.id + 1);

  ctx.manager.emit('flow', {
    agent: 'backend', id: 'flow-1', kind: 'progress', text: 'a step', turn: true,
    showInConversation: true, extra: { b: [1, 2] },
  });
  const flow = await feed.next();
  const { windowId, seq, ...payload } = flow.data;
  assert.deepEqual({ ...payload, ts: undefined }, {
    type: 'flow', id: 'flow-1', kind: 'progress', text: 'a step', turn: true, extra: { b: [1, 2] }, ts: undefined,
  });
  assert.ok(payload.ts, 'the backend stamps an event that came without ts');
  assert.equal(windowId, 'backend');
  assert.equal(seq, flow.id);
});

test('device keys and a window’s own scoped token are refused; phone keys may connect', async (t) => {
  const { ctx, base, call } = await boot(t);
  const device = (await call('POST', '/api/device-keys', { name: 'member device', issueId: crypto.randomUUID() })).body;
  const status = async token => (await fetch(`${base}/api/agents/events`, {
    headers: { Authorization: `Bearer ${token}` },
  })).status;
  assert.equal(await status(device.key), 403);
  assert.equal(await status(ctx.scopedTokens.create('backend')), 403);
  assert.equal((await fetch(`${base}/api/agents/events`)).status, 401);

  const code = (await call('POST', '/api/phone/codes')).body;
  const phone = await (await fetch(`${base}/api/phone/pair`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ code: code.code }),
  })).json();
  const feed = await openAgentFeed(base, {}, phone.token, '/api/v1/agents/events');
  const hello = await feed.next();
  await feed.cancel();
  assert.equal(hello.data.type, 'hello');
});

test('a reconnect that keeps reading gets the whole gap, even when it is larger than the old write limit', async (t) => {
  const { ctx, base } = await boot(t);
  const count = 7;
  for (let index = 0; index < count; index += 1) {
    ctx.manager.emit('flow', {
      agent: 'backend', id: `big-${index}`, kind: 'progress', text: 'x'.repeat(1024 * 1024),
      showInConversation: true, turn: true,
    });
  }
  const first = await openAgentFeed(base);
  const hello = await first.next();
  await first.cancel();
  assert.equal(hello.data.seq, count);

  const again = await openAgentFeed(base, { server: hello.data.server, since: 0 });
  const resumed = await again.next();
  assert.deepEqual(resumed.data, { type: 'hello', server: hello.data.server, seq: count, reset: false });
  const replayed = [];
  for (let index = 0; index < count; index += 1) replayed.push(await again.next());
  await again.cancel();
  assert.deepEqual(replayed.map(({ id }) => id), [1, 2, 3, 4, 5, 6, 7]);
  assert.deepEqual(replayed.map(({ data }) => data.id), [
    'big-0', 'big-1', 'big-2', 'big-3', 'big-4', 'big-5', 'big-6',
  ]);
});

test('one event bigger than the whole buffer is evicted, and its window reconnects into one stale record', async (t) => {
  const { ctx, base, call } = await boot(t);
  ctx.manager.emit('flow', {
    agent: 'backend', id: 'huge', kind: 'progress', text: 'x'.repeat(9 * 1024 * 1024),
    showInConversation: true, turn: true,
  });
  const health = (await call('GET', '/healthz', undefined, { token: null })).body;
  const feed = await openAgentFeed(base, { server: health.startedAt, since: 0 });
  t.after(() => feed.cancel());
  const hello = await feed.next();
  assert.deepEqual(hello.data, { type: 'hello', server: health.startedAt, seq: 1, reset: false });
  const stale = await feed.next();
  assert.deepEqual(stale.data, { type: 'stale', windowId: 'backend', turn: null });
});

test('an event that arrives while the gap is still going out lands after the gap', async (t) => {
  const { ctx, base, call } = await boot(t);
  const health = (await call('GET', '/healthz', undefined, { token: null })).body;
  const count = 7;
  for (let index = 0; index < count; index += 1) {
    ctx.manager.emit('flow', {
      agent: 'backend', id: `gap-${index}`, kind: 'progress', text: 'x'.repeat(1024 * 1024),
      showInConversation: true, turn: true,
    });
  }
  const { socket, frames } = rawFeed(base, `?server=${health.startedAt}&since=0`);
  t.after(() => socket.destroy());
  for (let attempt = 0; attempt < 100 && !frames.length; attempt += 1) await sleep(20);
  assert.equal(frames[0].data.type, 'hello');
  socket.pause();
  await sleep(50);
  ctx.manager.emit('flow', {
    agent: 'backend', id: 'late', kind: 'progress', text: 'late', showInConversation: true, turn: true,
  });
  socket.resume();
  for (let attempt = 0; attempt < 300 && frames.length < count + 2; attempt += 1) await sleep(20);
  const seen = frames.slice(1);
  assert.deepEqual(seen.map(({ id }) => id), [1, 2, 3, 4, 5, 6, 7, 8]);
  assert.deepEqual(seen.slice(0, count).map(({ data }) => data.id), [
    'gap-0', 'gap-1', 'gap-2', 'gap-3', 'gap-4', 'gap-5', 'gap-6',
  ]);
  assert.equal(seen.at(-1).data.id, 'late');
});

test('a connection that never reads is dropped, and its reconnect gets stale plus the rest', async (t) => {
  const { ctx, base, call } = await boot(t);
  const health = (await call('GET', '/healthz', undefined, { token: null })).body;
  const { socket, frames } = rawFeed(base);
  t.after(() => socket.destroy());
  let closed = false;
  socket.on('close', () => { closed = true; });
  for (let attempt = 0; attempt < 100 && !frames.length; attempt += 1) await sleep(20);
  assert.equal(frames[0].data.type, 'hello');
  socket.pause();
  for (let index = 0; index < 12; index += 1) {
    ctx.manager.emit('flow', {
      agent: 'backend', id: `big-${index}`, kind: 'progress', text: 'x'.repeat(1024 * 1024),
      showInConversation: true, turn: true,
    });
  }
  ctx.manager.emit('state', { agent: 'auditor', state: 'one' });
  ctx.manager.emit('state', { agent: 'auditor', state: 'two' });
  for (let attempt = 0; attempt < 200 && !closed; attempt += 1) await sleep(20);
  assert.equal(closed, true, 'the server dropped the connection instead of buffering forever');

  const feed = await openAgentFeed(base, { server: health.startedAt, since: 0 });
  t.after(() => feed.cancel());
  const hello = await feed.next();
  assert.deepEqual(hello.data, { type: 'hello', server: health.startedAt, seq: 14, reset: false });
  const stale = await feed.next();
  assert.deepEqual(stale.data, { type: 'stale', windowId: 'backend', turn: null });
  const kept = [await feed.next(), await feed.next()];
  assert.deepEqual(kept.map(({ id }) => id), [13, 14]);
  assert.deepEqual(kept.map(({ data }) => data.state), ['one', 'two']);
});
test('a frame evicted after the cut drops the connection instead of skipping it', async (t) => {
  const { ctx, base, call } = await boot(t);
  const health = (await call('GET', '/healthz', undefined, { token: null })).body;
  const text = 'x'.repeat(1024 * 1024);
  const big = id => ctx.manager.emit('flow', {
    agent: 'backend', id, kind: 'progress', text, showInConversation: true, turn: true,
  });
  for (let index = 0; index < 12; index += 1) big(`old-${index}`);
  const cut = 12;

  const { socket } = rawFeed(base, `?server=${health.startedAt}&since=0`);
  t.after(() => socket.destroy());
  let closed = false;
  socket.on('close', () => { closed = true; });
  socket.pause();
  await sleep(300);

  let newest = cut;
  for (let index = 0; index < 40 && !closed; index += 1) {
    newest += 1;
    big(`new-${index}`);
  }
  await sleep(200);
  socket.removeAllListeners('data');
  socket.resume();
  for (let attempt = 0; attempt < 400 && !closed; attempt += 1) await sleep(20);
  assert.equal(closed, true, 'a frame that was still owed after the cut left the buffer, so the connection is dropped');

  const again = await openAgentFeed(base, { server: health.startedAt, since: cut });
  t.after(() => again.cancel());
  const hello = await again.next();
  assert.deepEqual(hello.data, { type: 'hello', server: health.startedAt, seq: newest, reset: false });
  const stale = await again.next();
  assert.deepEqual(stale.data, { type: 'stale', windowId: 'backend', turn: null });
});

test('一条别的入口写进窗口的 user 行从总通道出来，和读历史拿到的是同一行', async t => {
  const crew = [normalizeAgent({ id: 'term', transport: 'terminal', terminal: { adapter: 'none' } })];
  const { base, call } = await boot(t, crew);
  const feed = await openAgentFeed(base);
  t.after(() => feed.cancel());
  const hello = await feed.next();
  assert.equal(hello.data.type, 'hello');

  const sent = await call('POST', '/api/agent/term/chat', { message: 'from another entry' });
  assert.equal(sent.status, 200);

  let frame = null;
  for (let index = 0; index < 20 && !frame; index += 1) {
    const next = await feed.next();
    if (next.data.type === 'message:stored') frame = next.data;
  }
  assert.ok(frame, 'the feed carries the row it just stored');
  assert.equal(frame.windowId, 'term');
  assert.equal(frame.message.role, 'user');
  assert.equal(frame.message.content, 'from another entry');

  const history = await call('GET', '/api/agent/term/history?limit=10');
  const row = history.body.messages.find(message => message.content === 'from another entry');
  assert.deepEqual({ id: frame.message.id, ts: frame.message.ts, metadata: frame.message.metadata },
    { id: row.id, ts: row.ts, metadata: row.metadata });
});

test('交付把 session 写进那一行的 metadata 后，同一行从总通道再来一次', async t => {
  const crew = [normalizeAgent({ id: 'local-one', transport: 'local', runner: 'exec',
    exec: { command: '/bin/echo' }, workDir: os.tmpdir() })];
  const { base, call } = await boot(t, crew);
  const feed = await openAgentFeed(base);
  t.after(() => feed.cancel());
  await feed.next();

  const sent = await call('POST', '/api/agent/local-one/chat', { message: 'hello' });
  assert.equal(sent.status, 200);

  const rows = [];
  for (let index = 0; index < 40 && rows.length < 2; index += 1) {
    const frame = await feed.next();
    if (frame.data.type === 'message:stored') rows.push(frame.data.message);
  }
  assert.equal(rows.length, 2, '先写行、后补 session，各来一次');
  assert.equal(rows[0].id, rows[1].id);
  assert.notEqual(rows[0].metadata, rows[1].metadata, '第二次带的是补好 session 的整行');
  assert.equal(JSON.parse(rows[1].metadata).localSessionId, null, '这份现场没有会话可补');
});
