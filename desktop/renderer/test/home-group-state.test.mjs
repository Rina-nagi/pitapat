import test from 'node:test';
import assert from 'node:assert/strict';
import { createHomeGroupState } from '../src/homeGroupState.js';
import { createDeviceClient } from '../src/deviceClient.js';
import { homeDelivery, homeMessagePreview } from '../src/homeGroupMessage.js';
import { messageTime } from '../src/timeText.js';

const flush = async () => { for (let i = 0; i < 60; i++) await Promise.resolve(); };
const message = (id, extra = {}) => ({ id, sender: 'pilot', displayName: 'Pilot', content: id, time: '2026-01-02T03:04:00Z', timeSource: 'home', system: false, attachments: [], ...extra });
const data = (messages = []) => ({ enabled: true, connected: true, name: 'Example Crew', members: ['Pilot', 'Builder'], messages });

async function fixture(t, initial = data()) {
  const calls = [], streams = [], listeners = new Set(), timers = new Map();
  let current = initial, snapshotRead, sendError, sendWait, time = Date.parse('2026-01-02T03:04:00Z'), next = 0, timerId = 0, historyReply, historyFn;
  let device = { id: 'test-device', kind: 'local', state: 'ready' }, historyHold = null;
  const source = { devices: () => [device], subscribe: listener => { listeners.add(listener); return () => listeners.delete(listener); }, localBridge: () => undefined,
    connection: async () => ({ baseUrl: 'http://127.0.0.1:41000', token: 'fixture-key' }) };
  const client = createDeviceClient(source, device.id, async (url, options) => {
    const route = new URL(url); calls.push({ route: route.pathname, search: route.search, options });
    assert.equal(options.headers.Authorization, 'Bearer fixture-key');
    if (route.pathname === '/api/home-group' && !options.method) {
      if (snapshotRead) return snapshotRead();
      return Number.isInteger(current) ? Response.json({}, { status: current }) : Response.json(current);
    }
    if (route.pathname === '/api/home-group/chat') {
      if (sendWait) return sendWait(JSON.parse(options.body));
      if (sendError instanceof Error) throw sendError;
      if (sendError) return Response.json(sendError.body || {}, { status: sendError.status });
      return Response.json({ ok: true, clientMessageId: JSON.parse(options.body).clientMessageId });
    }
    if (route.pathname === '/api/home-group/history') {
      if (historyHold) { const reply = await historyHold; return Response.json(reply); }
      if (historyFn) { const reply = await historyFn(new URLSearchParams(route.search).get('before')); return reply instanceof Response ? reply : Response.json(reply); }
      if (historyReply) return historyReply instanceof Response ? historyReply : Response.json(historyReply);
      return Response.json({ messages: [], older: null });
    }
    if (route.pathname === '/api/home-group/attachment') return new Response(new Uint8Array([137, 80, 78, 71]), { headers: { 'Content-Type': 'application/octet-stream' } });
    throw new Error(`Unexpected route ${route.pathname}`);
  });
  const store = createHomeGroupState(client, () => {}, { stream(options) { const entry = { ...options, closed: false }; streams.push(entry); options.onState('connected'); return { close() { entry.closed = true; } }; },
    now: () => time, uuid: () => `send-${++next}`,
    schedule(fn, delay) { const id = ++timerId; timers.set(id, { at: time + delay, fn }); return id; }, cancel: id => timers.delete(id) });
  store.setLocalReady(true); await flush();
  t.after(() => { store.close(); client.dispose(); });
  return { store, client, calls, streams, state: store.snapshot,
    event: event => streams.at(-1).onEvent(event),
    setData: value => { current = value; },
    setHistory: value => { historyReply = value; },
    setHistoryFn: fn => { historyFn = fn; },   // 按 before 记号逐页回包（同步回对象，⛔ 回 Promise——会被序列化成 {}）
    holdHistory() { let yes; historyHold = new Promise(resolve => { yes = resolve; }); return { resolve: value => { historyHold = null; yes(value); } }; },   // 挂住在飞的 before 请求，补值落地
    read: fn => { snapshotRead = fn; },
    sendError: error => { sendError = error; },
    sendWait: fn => { sendWait = fn; },
    async tick(ms) { time += ms; for (const [id, item] of [...timers]) if (item.at <= time) { timers.delete(id); item.fn(); } await flush(); },
    async deviceState(state) { device = { ...device, state }; listeners.forEach(listener => listener()); await flush(); },
  };
}

test('mousecrew home group sends an attachment-only row and keeps it on rejection', async t => {
  for (const error of ['第 1 个文件有 4.0 MB，单个最多 4 MB。', '这几样加起来 12.0 MB，一条最多 12 MB，分几条发吧。']) {
    const h = await fixture(t, { ...data(), kind: 'mousecrew' });
    h.sendError({ status: 400, body: { error } });
    const attachment = { name: 'note.txt', type: 'text/plain', data: 'aGVsbG8=' };
    assert.equal(h.store.send([attachment]), true);
    await flush();
    const request = h.calls.find(call => call.route === '/api/home-group/chat');
    assert.deepEqual(JSON.parse(request.options.body).attachments, [attachment]);
    assert.equal(h.state().outbox[0].attachments[0].name, 'note.txt');
    assert.equal(h.state().outbox[0].delivery, 'failed');
    assert.equal(h.state().outbox[0].error, error);
  }
});

test('disabled and old backends expose no home group and never subscribe', async t => {
  for (const initial of [{ enabled: false, messages: [], members: [] }, 404]) {
    const h = await fixture(t, initial);
    assert.equal(h.state().enabled, false); assert.equal(h.streams.length, 0);
    assert.equal(h.store.send(), false);
  }
});

test('initial history is read, unread excludes system and clears on opening, reconnect replaces snapshot', async t => {
  const h = await fixture(t, data([message('history')]));
  assert.equal(h.state().unread, 0); assert.equal(h.streams[0].route, '/api/home-group/events');
  h.event({ type: 'message', message: message('system', { system: true }) });
  h.event({ type: 'message', message: message('new') });
  h.event({ type: 'message', message: message('new') });
  assert.equal(h.state().unread, 1);
  h.store.setVisible(true); assert.equal(h.state().unread, 0);
  h.event({ type: 'message', message: message('open') }); assert.equal(h.state().unread, 0);
  h.store.setVisible(false);
  h.streams[0].onState('reconnecting'); assert.equal(h.state().connected, false);
  const since = h.state().disconnectedAt; assert.ok(since);
  h.event({ type: 'snapshot', ...data([message('open'), message('catchup')]) });
  assert.equal(h.state().connected, true); assert.equal(h.state().disconnectedAt, null);
  assert.deepEqual(h.state().messages.map(item => item.id), ['open', 'catchup']); assert.equal(h.state().unread, 1);
  h.store.setLocalReady(false); assert.equal(h.state().connected, false);
  h.store.setDraft('not sent'); assert.equal(h.store.send(), false);
});

test('snapshot reads cannot erase concurrent events or override a newer SSE snapshot or disconnect', async t => {
  const h = await fixture(t);
  let release;
  h.read(() => new Promise(resolve => { release = resolve; }));
  h.event({ type: 'connection', connected: true }); await flush();
  h.event({ type: 'message', message: message('late') });
  release(Response.json(data([message('old')]))); await flush();
  assert.deepEqual(h.state().messages.map(item => item.id), ['old', 'late']);
  h.event({ type: 'connection', connected: true }); await flush();
  h.event({ type: 'snapshot', ...data([message('fresh')]) });
  release(Response.json(data([message('stale')]))); await flush();
  assert.deepEqual(h.state().messages.map(item => item.id), ['fresh']);
  h.event({ type: 'connection', connected: true }); await flush();
  h.event({ type: 'connection', connected: false });
  release(Response.json(data([message('stale-again')]))); await flush();
  assert.equal(h.state().connected, false); assert.deepEqual(h.state().messages.map(item => item.id), ['fresh']);
});

test('live home roster changes preserve drafts and messages and beat an older in-flight snapshot', async t => {
  const h = await fixture(t, { ...data([message('kept')]), roster: [{ id: 'home-main', name: '梅', kind: 'main', mouse: 'mouse' }] });
  h.store.setDraft('still writing');
  let release;
  h.read(() => new Promise(resolve => { release = resolve; }));
  h.event({ type: 'connection', connected: true }); await flush();
  const roster = [{ id: 'home-side', name: '梅 · 线', kind: 'side', mouse: 'mouse', collected: false }];
  h.event({ type: 'roster', members: ['远端鼠'], roster });
  assert.deepEqual(h.state().roster, roster); assert.deepEqual(h.state().members, ['远端鼠']);
  assert.equal(h.state().draft, 'still writing'); assert.equal(h.state().messages[0].id, 'kept');
  release(Response.json(data([message('kept')]))); await flush();
  assert.deepEqual(h.state().roster, roster); assert.deepEqual(h.state().members, ['远端鼠']);
  h.event({ type: 'roster', members: ['远端鼠'], roster: [{ ...roster[0], collected: true }] });
  assert.equal(h.state().roster[0].collected, true);
  const old = h.streams.at(-1); await h.deviceState('offline');
  old.onEvent({ type: 'roster', members: ['wrong'], roster: [] });
  assert.deepEqual(h.state().members, ['远端鼠']); assert.equal(h.state().roster[0].collected, true);
});

test('text-only send registers before POST, clears its own draft, and live or snapshot echoes replace pending', async t => {
  for (const kind of ['message', 'snapshot']) {
    const h = await fixture(t);
    h.store.setDraft('hello'); assert.equal(h.store.send(), true); assert.equal(h.store.send(), false);
    assert.equal(h.state().draft, ''); assert.equal(h.state().outbox.length, 1);
    const id = h.state().outbox[0].clientMessageId;
    await flush();
    const sent = h.calls.filter(call => call.route.endsWith('/chat'));
    assert.equal(sent.length, 1); assert.deepEqual(JSON.parse(sent[0].options.body), { message: 'hello', clientMessageId: id });
    assert.equal(h.state().outbox[0].delivery, 'sending', 'HTTP 200 is not an echo');
    const echo = message('echo', { clientMessageId: id, content: 'hello' });
    h.event(kind === 'message' ? { type: kind, message: echo } : { type: kind, ...data([echo]) });
    assert.equal(h.state().outbox.length, 0); assert.equal(h.state().messages.length, 1);
    await h.tick(60_000); assert.equal(h.state().outbox.length, 0);
  }
});

test('an echo before the failed HTTP result is authoritative and never revives a failed local row', async t => {
  const h = await fixture(t);
  let finish;
  h.sendWait(body => { h.event({ type: 'message', message: message('echo-first', { clientMessageId: body.clientMessageId }) }); return new Promise(resolve => { finish = resolve; }); });
  h.store.setDraft('echo first'); h.store.send(); await flush();
  assert.equal(h.state().outbox.length, 0);
  finish(Response.json({ error: 'unknown' }, { status: 502 })); await flush();
  assert.equal(h.state().outbox.length, 0);
});

test('uncertain 502 or network failure never auto-retries; manual resend waits 60 seconds and gets a new id', async t => {
  for (const error of [{ status: 502 }, new Error('network')]) {
    const h = await fixture(t); h.sendError(error);
    h.store.setDraft('maybe'); h.store.send(); await flush();
    const first = h.state().outbox[0]; assert.equal(homeDelivery(first), '没确认送到');
    assert.equal(h.store.retry(first.clientMessageId), false);
    await h.tick(59_999); assert.equal(h.store.retry(first.clientMessageId), false);
    await h.tick(1); assert.match(homeDelivery(h.state().outbox[0]), /再发可能重复/);
    assert.equal(h.calls.filter(call => call.route.endsWith('/chat')).length, 1);
    assert.equal(h.store.retry(first.clientMessageId), true); assert.equal(h.store.retry(first.clientMessageId), false);
    await flush(); assert.notEqual(h.state().outbox[0].clientMessageId, first.clientMessageId);
    assert.equal(h.calls.filter(call => call.route.endsWith('/chat')).length, 2);
  }
});

test('late uncertain result starts the echo wait when the request ends', async t => {
  const h = await fixture(t, { ...data(), kind: 'mousecrew' });
  let finish;
  h.sendWait(() => new Promise(resolve => { finish = resolve; }));
  h.store.send([{ name: 'note.txt', type: 'text/plain', data: 'YQ==' }]); await flush();
  const id = h.state().outbox[0].clientMessageId;
  await h.tick(100_000);
  assert.equal(h.state().outbox[0].delivery, 'sending');
  assert.equal(h.store.retry(id), false);
  finish(Response.json({}, { status: 502 })); await flush();
  assert.equal(h.state().outbox[0].delivery, 'unconfirmed');
  await h.tick(59_999); assert.equal(h.store.retry(id), false);
  await h.tick(1); assert.equal(h.state().outbox[0].delivery, 'unconfirmed-expired');
});

test('external home keeps expired state when an uncertain result arrives late', async t => {
  const h = await fixture(t);
  let finish;
  h.sendWait(() => new Promise(resolve => { finish = resolve; }));
  h.store.setDraft('hello'); h.store.send(); await flush();
  await h.tick(60_000);
  assert.equal(h.state().outbox[0].delivery, 'unconfirmed-expired');
  finish(Response.json({}, { status: 502 })); await flush();
  assert.equal(h.state().outbox[0].delivery, 'unconfirmed-expired');
  await h.tick(60_000);
  assert.equal(h.state().outbox[0].delivery, 'unconfirmed-expired');
});

test('uncertain send is reconciled by an echo within sixty seconds', async t => {
  const h = await fixture(t); h.sendError({ status: 502 }); h.store.setDraft('delayed'); h.store.send(); await flush();
  const clientMessageId = h.state().outbox[0].clientMessageId;
  await h.tick(59_000); h.event({ type: 'message', message: message('arrived', { clientMessageId }) });
  await h.tick(1000); assert.equal(h.state().outbox.length, 0); assert.equal(h.state().messages[0].id, 'arrived');
});

test('explicit rejections display home reason, including 401 without invalidating the device connection', async t => {
  for (const status of [400, 401, 409, 429, 503]) {
    const h = await fixture(t); h.sendError({ status, body: { error: `home denied ${status}` } });
    h.store.setDraft('rejected'); h.store.send(); await flush();
    assert.equal(h.state().outbox[0].delivery, 'failed');
    assert.match(homeDelivery(h.state().outbox[0]), new RegExp(`没发出去：home denied ${status}`));
    assert.equal(h.state().connected, true); assert.equal(h.client.revision(), 0);
  }
  const h = await fixture(t); h.sendError({ status: 400 }); h.store.setDraft('no reason'); h.store.send(); await flush();
  assert.match(homeDelivery(h.state().outbox[0]), /HTTP 400/);
});

test('attachment route is authenticated, encoded and read only on explicit request', async t => {
  const h = await fixture(t, data([message('file', { attachments: [{ name: 'picture.png', url: '/uploads/picture.png' }] })]));
  assert.equal(h.calls.filter(call => call.route.endsWith('/attachment')).length, 0);
  await h.client.readHomeAttachment('/uploads/picture.png');
  const request = h.calls.find(call => call.route.endsWith('/attachment'));
  assert.equal(request.search, '?path=%2Fuploads%2Fpicture.png'); assert.equal(request.options.redirect, 'error');
});

test('device generation discards old reads and old stream events; close cancels stream and timers', async t => {
  const h = await fixture(t); const old = h.streams[0];
  await h.deviceState('offline'); old.onEvent({ type: 'message', message: message('wrong-generation') });
  assert.equal(h.state().messages.length, 0); assert.equal(old.closed, true);
  h.setData(data([message('current')])); await h.deviceState('ready');
  assert.equal(h.state().messages[0].id, 'current');
  h.store.close(); h.streams.at(-1).onEvent({ type: 'message', message: message('after-close') });
  assert.equal(h.state().messages.length, 1); assert.equal(h.streams.at(-1).closed, true);
});

test('message times show only the clock today, then yesterday, then the day, and the year only when it differs', () => {
  const at = (...parts) => new Date(...parts).toISOString();
  assert.deepEqual([at(2026, 10, 30, 7, 20, 29), at(2026, 10, 29, 23, 5), at(2026, 10, 28, 7, 20), at(2025, 11, 31, 9, 0)].map(value => messageTime(value, new Date(2026, 10, 30, 8, 0))), ['07:20', '昨天 23:05', '11月28日 07:20', '2025年12月31日 09:00']);
  assert.equal(messageTime(at(2025, 11, 31, 9, 0), new Date(2026, 0, 1, 8, 0)), '昨天 09:00');
});

test('home and local timestamps use the same local clock and long text folds at six lines or 600 characters', () => {
  const now = new Date('2026-01-02T03:05:00Z');
  const sent = new Date('2026-01-02T03:04:00Z'), expected = [sent.getHours(), sent.getMinutes()].map(value => String(value).padStart(2, '0')).join(':');
  for (const source of ['home', 'local']) assert.equal(messageTime(message('time', { timeSource: source }).time, now), expected);
  assert.equal(messageTime(null, now), null);
  assert.equal(homeMessagePreview('a\nb\nc\nd\ne\nf\ng').preview, 'a\nb\nc\nd\ne\nf');
  assert.equal(homeMessagePreview('字'.repeat(601)).preview.length, 600);
});

// —— ⑧c-2 往前读更早（h）——
const hrow = hid => message('m' + hid, { homeMessageId: String(hid), before: String(hid) });   // 行记号：这一家拿行号当 before

test('往前读一页：地址带快照的 older，按 homeMessageId 并上不重；刷新后翻出的页还在、没缺口', async t => {
  const initial = { ...data([hrow(6), hrow(7), hrow(8), hrow(9), hrow(10)]), older: 'h6' };
  const f = await fixture(t, initial);
  f.setHistory({ messages: [hrow(4), hrow(5)], older: 'h4' });
  await f.store.loadOlder(); await flush();
  const call = f.calls.find(c => c.route === '/api/home-group/history');
  assert.equal(call.search, '?before=h6&limit=200');
  assert.deepEqual(f.state().messages.map(m => m.homeMessageId), ['4', '5', '6', '7', '8', '9', '10']);
  assert.equal(f.state().paging.older, 'h4');
  // 连回来（来了 h11，最近页 7..11）⇒ 翻出的 4/5 还活着、接缝 6 不丢、深记号留着
  f.setData({ ...data([hrow(7), hrow(8), hrow(9), hrow(10), hrow(11)]), older: 'h7' });
  f.event({ type: 'connection', connected: true }); await flush();
  assert.deepEqual(f.state().messages.map(m => m.homeMessageId), ['4', '5', '6', '7', '8', '9', '10', '11']);
  assert.equal(f.state().paging.older, 'h4');
});

// C-002 一/二·家里群：读更早那一路不裁（读多少拿多少）；快照刷新才裁，裁完 older 跟着改、接得上没缺口
const hpage = (b, count = 200) => ({ messages: Array.from({ length: count }, (_, i) => hrow(b - count + i + 1)), older: b - count > 0 ? 'h' + (b - count) : null });   // before=hB ⇒ B 之前的 200 行
test('读更早不裁：连读 5 页拿 1200 行；快照刷新裁回上限，older 指最老那条之前，再读接得上', async t => {
  const f = await fixture(t, { ...data(hpage(1800).messages), older: 'h1601' });   // 最近页 1601..1800
  for (let b = 1600; b > 600; b -= 200) { f.setHistory(hpage(b)); await f.store.loadOlder(); await flush(); }
  assert.equal(f.state().messages.length, 1200, '读那一路不裁');
  assert.equal(f.state().paging.older, 'h600');
  // 快照刷新（来了一条 h1801，最近页 1602..1801）⇒ 裁回上限
  f.setData({ ...data(hpage(1801, 200).messages.filter(m => Number(m.homeMessageId) >= 1602)), older: 'h1602' });
  f.event({ type: 'connection', connected: true }); await flush();
  const ids = f.state().messages.map(m => Number(m.homeMessageId));
  assert.ok(ids.length <= 1000, `裁回上限：${ids.length}`);
  assert.ok(f.state().paging.older != null, '裁完还有更早的记号');
  for (let i = 1; i < ids.length; i++) assert.equal(ids[i], ids[i - 1] + 1, '没缺口');
  // 再往前读一页：正好接回被裁掉的那截（older 指着拿着的最老那条之前）
  f.setHistory(hpage(ids[0] - 1)); await f.store.loadOlder(); await flush();
  const after = f.state().messages.map(m => Number(m.homeMessageId));
  assert.equal(after[after.length - 1], ids[ids.length - 1]);
  assert.ok(after[0] < ids[0], '读回更老的一页');
  for (let i = 1; i < after.length; i++) assert.equal(after[i], after[i - 1] + 1, '接得上、没缺口');
});

test('501 ⇒ unsupported：不再读、不当失败重试；400 ⇒ failed 可重试、屏上一条不丢', async t => {
  const f = await fixture(t, { ...data([hrow(1), hrow(2)]), older: 'h1' });
  f.setHistory(Response.json({ error: 'home_paging_unsupported' }, { status: 501 }));
  await f.store.loadOlder(); await flush();
  assert.equal(f.state().paging.unsupported, true);
  assert.equal(f.state().paging.failed, false);
  await f.store.loadOlder(); await flush();
  assert.equal(f.calls.filter(c => c.route === '/api/home-group/history').length, 1);   // 不再发

  const g = await fixture(t, { ...data([hrow(1), hrow(2)]), older: 'h1' });
  g.setHistory(Response.json({ error: 'invalid_before' }, { status: 400 }));
  await g.store.loadOlder(); await flush();
  assert.equal(g.state().paging.failed, true);
  assert.equal(g.state().messages.length, 2);   // 屏上一条不丢
  g.setHistory({ messages: [hrow(0)], older: null });
  await g.store.loadOlder(); await flush();     // 点一下再试 ⇒ 读出来
  assert.deepEqual(g.state().messages.map(m => m.homeMessageId), ['0', '1', '2']);
  assert.equal(g.state().paging.older, null);
  assert.equal(g.state().paging.failed, false);
});

// B1（rev2 退回）·家里群：在飞的往前读失败跨换代 ⇒ 放掉「正在读」，再读发得出去。
// 这条夹具里在飞的请求死在 deviceClient 自己的换代闸（expired()），到不了 handler，
// 所以服务端只见过一次 history；「失败从服务端回来跨换代」同一条 catch 由状态探针直接驱动 createHomeGroupState 核过。
test('在飞的往前读失败跨换代：放掉「正在读」，再读发得出去（B1）', async t => {
  const f = await fixture(t, { ...data([hrow(201), hrow(202)]), older: 'h201' });
  f.setHistory(Response.json({ error: 'invalid_before' }, { status: 400 }));
  const inflight = f.store.loadOlder();
  assert.equal(f.state().paging.reading, true);
  f.deviceState('connecting');                // 不等：listener 同步换代（restart）
  await inflight; await flush();              // 在飞的失败落地 ⇒ 陈旧 ⇒ 只放「正在读」
  assert.equal(f.state().paging.reading, false, '失败跨换代也放掉了正在读');
  assert.equal(f.state().paging.failed, false, '陈旧的失败不记 failed');
  await f.deviceState('ready');
  f.setHistory({ messages: [hrow(199), hrow(200)], older: 'h199' });
  await f.store.loadOlder(); await flush();
  assert.equal(f.calls.filter(c => c.route === '/api/home-group/history').length, 1, '再读发得出去（在飞那次死在换代闸，没到服务端）');
  assert.deepEqual(f.state().messages.slice(0, 2).map(m => m.homeMessageId), ['199', '200']);
});

// B2（rev2 退回）·家里群：在飞时快照整串换成接不上的 ⇒ 迟到的更早页不拼回去，没有缺口
test('在飞时快照整串换成接不上的 ⇒ 迟到的更早页不拼回去，没有缺口（B2）', async t => {
  const f = await fixture(t, { ...data([hrow(201), hrow(202)]), older: 'h201' });
  let job; f.setHistory(new Promise(yes => { job = yes; }));
  const inflight = f.store.loadOlder();
  f.event({ type: 'snapshot', enabled: true, connected: true, name: 'Example Crew', members: [], messages: [hrow(1001), hrow(1002)], older: 'h1001' });
  await flush();
  job({ messages: [hrow(199), hrow(200)], older: 'h199' });
  await inflight; await flush();
  assert.deepEqual(f.state().messages.map(m => m.homeMessageId), ['1001', '1002'], '迟到的页没拼回去');
  assert.equal(f.state().paging.older, 'h1001');
  assert.equal(f.state().paging.reading, false, '正在读放掉了');
});

// B3（rev2 退回）·家里群：直播一行一行来也照同一个上限裁，没缺口（旧 base 的 slice(-500) 硬顶的接棒者）
test('直播来 2000 条：拿着的不超上限、没缺口（B3：直播入口同一个盖）', async t => {
  const f = await fixture(t, data([hrow(1), hrow(2)]));
  for (let id = 3; id <= 2002; id++) f.event({ type: 'message', message: hrow(id) });
  await flush();
  const ids = f.state().messages.map(m => Number(m.homeMessageId));
  assert.ok(ids.length <= 1000, `拿着的不超上限：${ids.length}`);
  assert.equal(ids[ids.length - 1], 2002, '最新的在');
  for (let i = 1; i < ids.length; i++) assert.equal(ids[i], ids[i - 1] + 1, '没缺口');
});

// R3-B1（rev3 退回）·真实家群直播入口：裁完再往前读必须能接回被裁区。
// 服务端的记号就是 String(最老 homeMessageId)（snapshot 的 older、history 路由只收正整数），夹具照同一合同回包。
const historyBefore = pages => before => pages[before] ?? { messages: [], older: null };
// before=<b+1> ⇒ b 之前连续的最多 200 行；older = 这一页最老那行的记号（再前面没有了就是 null）——服务端的铸法
const pageBefore = (b, count = 200) => {
  const from = Math.max(1, b - count + 1);
  return { messages: Array.from({ length: b - from + 1 }, (_, i) => hrow(from + i)), older: from > 1 ? String(from) : null };
};

test('裁完再往前读接回被裁区：非空 older（R3-B1 真实入口）', async t => {
  const f = await fixture(t, { ...data(Array.from({ length: 200 }, (_, i) => hrow(201 + i))), older: '201' });   // 最近页 201..400
  for (let id = 401; id <= 1401; id++) f.event({ type: 'message', message: hrow(id) });   // 直播顶到 1401 ⇒ 裁成 402..1401
  await flush();
  assert.equal(f.state().messages.length, 1000);
  assert.equal(f.state().messages[0].homeMessageId, '402');
  assert.equal(f.state().paging.older, '402', '裁完 older 指着拿着的最老那条之前');
  f.setHistoryFn(historyBefore({ 402: pageBefore(401), 202: pageBefore(201), 2: pageBefore(1) }));
  await f.store.loadOlder(); await flush();
  let ids = f.state().messages.map(m => Number(m.homeMessageId));
  assert.deepEqual([ids[0], ids.at(-1)], [202, 1401], '第一页正好接回被裁掉的那截');
  for (let i = 1; i < ids.length; i++) assert.equal(ids[i], ids[i - 1] + 1, '没缺口');
  await f.store.loadOlder(); await flush();   // 一路读回 1，记号到 null 才停
  await f.store.loadOlder(); await flush();
  ids = f.state().messages.map(m => Number(m.homeMessageId));
  assert.equal(ids[0], 1, '被裁掉的 1..201 全部读得回来');
  assert.equal(f.state().paging.older, null);
  const requests = f.calls.filter(c => c.route === '/api/home-group/history').map(c => c.search);
  assert.deepEqual(requests, ['?before=402&limit=200', '?before=202&limit=200', '?before=2&limit=200']);
});

// 壳子家形状的记号：这家铸的是不透明串（家签发的 base64url），不是行号。
// 这一层不拼不铸：裁完 older 就是新串头那行带来的那串，往前读发的 before 就是它，读回来接上被裁的那截。
test('裁头以后 older 改用新串头那行带来的不透明记号（壳子家形状）', async t => {
  const opaque = n => 'cur_' + String(n).padStart(6, '0') + '_' + 'x'.repeat(20);   // 形状同家签发的游标，里面是什么这一层不看
  const orow = n => message('m' + n, { homeMessageId: String(n), before: opaque(n) });
  const f = await fixture(t, { ...data(Array.from({ length: 200 }, (_, i) => orow(201 + i))), older: opaque(201) });
  for (let id = 401; id <= 1401; id++) f.event({ type: 'message', message: orow(id) });
  await flush();
  assert.equal(f.state().messages.length, 1000);
  assert.equal(f.state().messages[0].before, opaque(402), '串头是 402 那行');
  assert.equal(f.state().paging.older, opaque(402), '裁完 older 就是新串头那行带来的那串');
  // 家的规矩：拿一行的 before 翻回的正好是这一行之前那一页（200 行，older=那一页最老那行的记号）
  const page = n => ({ messages: Array.from({ length: 200 }, (_, i) => orow(n - 200 + i)), older: n - 200 > 1 ? opaque(n - 200) : null });
  f.setHistoryFn(before => page(parseInt(before.slice(4), 10)));
  await f.store.loadOlder(); await flush();
  const call = f.calls.filter(c => c.route === '/api/home-group/history').at(-1);
  assert.equal(call.search, `?before=${encodeURIComponent(opaque(402))}&limit=200`, '往前读发的 before 就是那串');
  const ids = f.state().messages.map(m => Number(m.homeMessageId));
  assert.deepEqual([ids[0], ids.at(-1)], [202, 1401], '读回来正好接上被裁掉的那截、没缺口');
  for (let i = 1; i < ids.length; i++) assert.equal(ids[i], ids[i - 1] + 1, '没缺口');
});

test('裁完再往前读接回被裁区：读穿过头后整段裁+按行裁接力，记号照样跟上（R3-B1 真实入口）', async t => {
  // 先翻到底（拿着 1..400、older=null），再直播顶破上限：先整段裁（退到快照段的 olderAfter '201'）再按行裁（记号跟到新串头）
  // 「改记号那一下原来 older 是 null 也改」那一支这条测不到（整段裁先把记号换成了 '201'，合后预验看到的）——真 null 支在「空快照起直播 2000 条」（:368 直播路）和「连回来快照按行裁了头上几行」（复现格，快照路）
  const f = await fixture(t, { ...data(Array.from({ length: 200 }, (_, i) => hrow(201 + i))), older: '201' });
  f.setHistoryFn(historyBefore({ 201: { messages: Array.from({ length: 200 }, (_, i) => hrow(1 + i)), older: null } }));
  await f.store.loadOlder(); await flush();
  assert.equal(f.state().messages.length, 400);
  assert.equal(f.state().paging.older, null, '翻到头了');
  for (let id = 401; id <= 1401; id++) f.event({ type: 'message', message: hrow(id) });
  await flush();
  assert.equal(f.state().messages.length, 1000);
  assert.equal(f.state().messages[0].homeMessageId, '402');
  assert.equal(f.state().paging.older, '402', '裁完记号不许还是 null（1..201 再也翻不回 ⇒ 红）');
  f.setHistoryFn(historyBefore({ 402: pageBefore(401) }));
  await f.store.loadOlder(); await flush();
  const ids = f.state().messages.map(m => Number(m.homeMessageId));
  assert.deepEqual([ids[0], ids.at(-1)], [202, 1401], '裁掉的接得回来');
  for (let i = 1; i < ids.length; i++) assert.equal(ids[i], ids[i - 1] + 1, '没缺口');
  assert.equal(f.calls.filter(c => c.route === '/api/home-group/history').length, 2, '裁完真的发得出请求');
});

test('裁的时候碰到要保的行就停：保护行和封顶两格照旧（R3-B1 保留回归）', async t => {
  const f = await fixture(t, { ...data(Array.from({ length: 200 }, (_, i) => hrow(201 + i))), older: '201' });
  f.store.noteKeep(['201']);   // 组件报：最老那行露着
  for (let id = 401; id <= 1401; id++) f.event({ type: 'message', message: hrow(id) });
  await flush();
  assert.equal(f.state().messages[0].homeMessageId, '201', '要保的最老一行在 ⇒ 一行不裁');
  assert.equal(f.state().messages.length, 1201, '宁可超上限');
  assert.equal(f.state().paging.older, '201', '没裁 ⇒ 记号不动');
});

// C-004 五·老家桥的行（没有 homeMessageId）：照样封顶、older 置 null（本来就翻不了）
test('老家桥直播 2000 条：照样封顶、older 是 null（C-004 五）', async t => {
  const old = n => message('m' + n);   // 没有 homeMessageId 的行
  const f = await fixture(t, data([old(1), old(2)]));
  for (let id = 3; id <= 2002; id++) f.event({ type: 'message', message: old(id) });
  await flush();
  assert.equal(f.state().messages.length, 1000, `老家桥也照样封顶：${f.state().messages.length}`);
  assert.equal(f.state().messages.at(-1).id, 'm2002', '最新的在');
  assert.equal(f.state().paging.older, null, '一条有 homeMessageId 的都没有 ⇒ 记号置 null（本来就翻不了）');
});

// C-004 五·空快照起：直播追加成的串也照样封顶；裁完记号跟着新串头，再往前读接得上
test('空快照起直播 2000 条：照样封顶，裁完再往前读接得上（C-004 五）', async t => {
  const f = await fixture(t, { ...data([]), older: null });
  for (let id = 1; id <= 1300; id++) f.event({ type: 'message', message: hrow(id) });
  await flush();
  assert.equal(f.state().messages.length, 1000, `空快照起也照样封顶：${f.state().messages.length}`);
  assert.equal(f.state().messages[0].homeMessageId, '301');
  assert.equal(f.state().paging.older, '301', '裁完记号跟着新串头');
  f.setHistoryFn(historyBefore({ 301: pageBefore(300) }));
  await f.store.loadOlder(); await flush();
  const ids = f.state().messages.map(m => Number(m.homeMessageId));
  assert.deepEqual([ids[0], ids.at(-1)], [101, 1300], '接回被裁掉的那截');
  for (let i = 1; i < ids.length; i++) assert.equal(ids[i], ids[i - 1] + 1, '没缺口');
});

// 快照那一路按行裁以后，older 也要跟着新串头（C-004 一扩到快照路；原来只接在直播路 ⇒ 缺一段）
// 复现格（合后预验格 6）：空快照起 → 直播 1..1100 → 断线期间又来 50 条 → 连回来快照 651..1150
test('连回来快照按行裁了头上几行：older 跟到新串头，往前读没缺口（复现格）', async t => {
  const f = await fixture(t, { ...data([]), older: null });
  for (let id = 1; id <= 1100; id++) f.event({ type: 'message', message: hrow(id) });
  await flush();
  assert.equal(f.state().messages.length, 1000);
  assert.equal(f.state().messages[0].homeMessageId, '101');
  assert.equal(f.state().paging.older, '101', '直播裁完（rev4 已对的这步）');
  f.setData({ ...data(Array.from({ length: 500 }, (_, i) => hrow(651 + i))), older: '651' });   // 断线期间又来 50 条，快照是最近 500 条
  f.event({ type: 'connection', connected: true }); await flush();
  assert.equal(f.state().messages.length, 1000);
  assert.deepEqual([f.state().messages[0].homeMessageId, f.state().messages.at(-1).homeMessageId], ['151', '1150'], '并上快照、按行裁了 50 行');
  assert.equal(f.state().paging.older, '151', '快照那一路裁完，older 也要指新串头（e9864d0 上这里还是 101 ⇒ 红）');
  f.setHistoryFn(historyBefore({ 151: pageBefore(150) }));
  await f.store.loadOlder(); await flush();
  const ids = f.state().messages.map(m => Number(m.homeMessageId));
  assert.deepEqual([ids[0], ids.at(-1)], [1, 1150], '往前读一页接回 1..150');
  for (let i = 1; i < ids.length; i++) assert.equal(ids[i], ids[i - 1] + 1, '没缺口（缺 100→151 ⇒ 红）');
  assert.deepEqual(f.calls.filter(c => c.route === '/api/home-group/history').map(c => c.search), ['?before=151&limit=200']);
});

// 对照一·老家桥行起（没有 homeMessageId）两小格：没裁的并进来 ⇒ 没 id 的头几行必须还在（⛔ 没裁也改）；
// 快照路按行裁裁进没 id 的区 ⇒ 往后裁到第一条有 id 的、older 跟上（C-004 一扩到快照路）。
test('老家桥行起·没裁就不改：并进来不到上限，没 id 的头几行还在、older 不动（对照）', async t => {
  const old = n => message('old' + n);   // 没 homeMessageId 的行（id 形状跟 hrow 分开，⛔ 撞上原位换）
  const f = await fixture(t, { ...data([...Array.from({ length: 300 }, (_, i) => old(i + 1)), ...Array.from({ length: 200 }, (_, i) => hrow(i + 1))]), older: null });
  for (let id = 201; id <= 400; id++) f.event({ type: 'message', message: hrow(id) });
  await flush();
  f.setData({ ...data(Array.from({ length: 300 }, (_, i) => hrow(301 + i))), older: '301' });
  f.event({ type: 'connection', connected: true }); await flush();
  assert.equal(f.state().messages.length, 900, '并进来还没到上限，一行不裁');
  assert.deepEqual(f.state().messages.slice(0, 300).map(m => m.id), Array.from({ length: 300 }, (_, i) => 'old' + (i + 1)), '没裁 ⇒ 没 id 的头几行必须还在（没裁也改 ⇒ 红）');
  assert.equal(f.state().paging.older, null, '没裁 ⇒ 记号不动（还是 null）');
});

test('老家桥行起·快照路裁进没 id 的区：往后裁到第一条有 id 的、older 跟上（对照）', async t => {
  const old = n => message('old' + n);
  const f = await fixture(t, { ...data([...Array.from({ length: 500 }, (_, i) => old(i + 1)), ...Array.from({ length: 500 }, (_, i) => hrow(i + 1))]), older: null });
  f.setData({ ...data(Array.from({ length: 700 }, (_, i) => hrow(251 + i))), older: '251' });
  f.event({ type: 'connection', connected: true }); await flush();
  assert.equal(f.state().messages.length, 950, '按行裁 450 到上限，再往后裁掉没 id 的 50 行');
  assert.equal(f.state().messages[0].homeMessageId, '1', '按行裁停在没 id 的区里 ⇒ 往后裁到第一条有 id 的（e9864d0 上停在 old451 ⇒ 红）');
  assert.ok(!f.state().messages.some(m => m.homeMessageId == null), '没 id 的都裁掉了');
  assert.equal(f.state().paging.older, '1', '记号指到第一条有 id 的那行（e9864d0 上还是 null ⇒ 红）');
  f.setHistoryFn(historyBefore({ 1: pageBefore(0) }));
  await f.store.loadOlder(); await flush();
  assert.equal(f.state().paging.older, null, '第一条之前没有了 ⇒ 读到头');
  const ids = f.state().messages.map(m => Number(m.homeMessageId));
  for (let i = 1; i < ids.length; i++) assert.equal(ids[i], ids[i - 1] + 1, '没缺口');
});

// 对照二·有快照起：501..1000 → 直播到 1600 → 连回来快照 1151..1650 ⇒ 走整段裁，older 照现在的走（不动改记号那一下）
test('有快照起：连回来走整段裁，older 照段头记号走（对照，合后预验格 7）', async t => {
  const f = await fixture(t, { ...data(Array.from({ length: 500 }, (_, i) => hrow(501 + i))), older: '501' });
  for (let id = 1001; id <= 1600; id++) f.event({ type: 'message', message: hrow(id) });
  await flush();
  assert.equal(f.state().paging.older, '601', '直播裁完（rev4 直播路）');
  f.setData({ ...data(Array.from({ length: 500 }, (_, i) => hrow(1151 + i))), older: '1151' });
  f.event({ type: 'connection', connected: true }); await flush();
  assert.equal(f.state().messages.length, 500, '整段裁：最老那段整个让位');
  assert.deepEqual([f.state().messages[0].homeMessageId, f.state().messages.at(-1).homeMessageId], ['1151', '1650']);
  assert.equal(f.state().paging.older, '1151', '整段裁由段头 olderAfter 接住，照现在的走');
  f.setHistoryFn(historyBefore({ 1151: pageBefore(1150), 951: pageBefore(950) }));
  await f.store.loadOlder(); await flush();
  const ids = f.state().messages.map(m => Number(m.homeMessageId));
  assert.deepEqual([ids[0], ids.at(-1)], [951, 1650]);
  for (let i = 1; i < ids.length; i++) assert.equal(ids[i], ids[i - 1] + 1, '没缺口');
  assert.deepEqual(f.calls.filter(c => c.route === '/api/home-group/history').map(c => c.search), ['?before=1151&limit=200']);
});

// 补格一（【是什么】第 1 处）：在飞的往前读落地时串头已经被裁 ⇒ 这页接不上、扔掉、没缺口（接缝核 homeGroupState.js）
test('在飞的往前读落地时串头已被直播裁走 ⇒ 页扔掉、没缺口、再读发得出（补格）', async t => {
  const f = await fixture(t, { ...data(Array.from({ length: 500 }, (_, i) => hrow(501 + i))), older: '501' });
  for (let id = 1001; id <= 2000; id++) f.event({ type: 'message', message: hrow(id) });
  await flush();
  assert.equal(f.state().paging.older, '1001');
  const job = f.holdHistory();
  const inflight = f.store.loadOlder();   // before=1001 在飞
  f.event({ type: 'message', message: hrow(2001) });   // 直播又来一条 ⇒ 串头 1001 裁成 1002
  await flush();
  assert.equal(f.state().messages[0].homeMessageId, '1002');
  job.resolve(pageBefore(1000)); await inflight; await flush();
  const ids = f.state().messages.map(m => Number(m.homeMessageId));
  assert.equal(ids[0], 1002, '在飞那页（801..1000）接不上此刻的串头 ⇒ 扔掉');
  assert.equal(ids.length, 1000, '一条不多');
  for (let i = 1; i < ids.length; i++) assert.equal(ids[i], ids[i - 1] + 1, '没缺口（缺 1000→1002 ⇒ 接缝核被拿掉）');
  assert.equal(f.state().paging.reading, false, '正在读放掉了');
  f.setHistoryFn(historyBefore({ 1002: pageBefore(1001) }));
  await f.store.loadOlder(); await flush();
  const after = f.state().messages.map(m => Number(m.homeMessageId));
  assert.equal(after[0], 802, '再读按新记号发得出、接得上');
  for (let i = 1; i < after.length; i++) assert.equal(after[i], after[i - 1] + 1, '没缺口');
});
