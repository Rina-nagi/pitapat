const test = require('node:test');
const cleanupDirs = [];
test.after(() => {
  for (const dir of cleanupDirs) fs.rmSync(dir, { recursive: true, force: true });
});
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const { EventEmitter } = require('node:events');
const express = require('express');
const { load } = require('../src/config');
const HomeBridge = require('../src/lib/HomeBridge');
const HomeConnection = require('../src/lib/HomeConnection');
const HomeGroupSettings = require('../src/lib/HomeGroupSettings');
const normalizeHomeGroup = require('../src/lib/normalizeHomeGroup');
const { createHomeGroupRouter } = require('../src/routes/home-group');
const { createRequireToken, ScopedTokenRegistry } = require('../src/lib/require-token');
const { LogBook } = require('../src/lib/logbook');
const { open } = require('../src/db');
const { GroupHub } = require('../src/lib/group-hub');
const assertPrivateFile = require('./assert-private-file');

const homeToken = 'fake-home-secret-for-tests';
const localToken = 'fake-local-secret-for-tests';
const group = { room: 'sample-room', name: 'Example Crew', members: ['Pilot', 'Builder'] };
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const KEY_REJECTED = { error: '家不再认这台设备的钥匙（可能已被收回），暂时读写不了家里的东西。', code: 'home_key_rejected' };
const refuseDeviceKey = (_body, res) => { res.writeHead(401, { 'Content-Type': 'application/json' }); res.end('{"error":"unauthorized"}'); };
async function until(check, cap = 300) {
  for (let i = 0; i < cap; i++) { if (check()) return; await sleep(10); }
  assert.fail('home group condition did not settle');
}
function directory(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'home-group-'));
  cleanupDirs.push(dir);
  return dir;
}
async function listen(t, handler) {
  const server = http.createServer(handler);
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => { server.closeAllConnections(); server.close(); });
  return { server, url: `http://127.0.0.1:${server.address().port}` };
}
function history(n, content = `history-${n}`, sender = 'visitor', extra = {}) {
  return { id: n, room: group.room, content, ts: `opaque-time-${n}`,
    metadata: JSON.stringify({ sender, displayName: 'From Home', ...extra }) };
}
function live(content, sender = 'visitor', role = 'user', extra = {}) {
  return { type: 'message', room: group.room, content, sender, role, displayName: 'From Home', ...extra };
}
async function home(t) {
  const state = { rows: [], streams: new Map(), calls: [], fail: false, failHistory: false, holdNextHistory: false, heldHistory: [], onChat: null, onOther: null };
  Object.assign(state, await listen(t, async (req, res) => {
    let text = '';
    for await (const chunk of req) text += chunk;
    const body = text ? JSON.parse(text) : undefined;
    state.calls.push({ method: req.method, path: req.url, body, authorized: req.headers.authorization === `Bearer ${homeToken}` });
    if (state.fail) { res.writeHead(503); res.end(); return; }
    if (req.url.includes('/events')) {
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      res.write(': opened\n\n');
      const clients = state.streams.get(req.url) || new Set(); clients.add(res); state.streams.set(req.url, clients);
      res.on('close', () => clients.delete(res));
    } else if (req.url.startsWith('/api/group/history')) {
      // failHistory 只坏历史读：直播（SSE）照常进，模拟「补拉一直失败」。
      if (state.failHistory) { res.writeHead(503); res.end(); return; }
      const u = new URL(req.url, 'http://fake-home');
      if (state.hub) {
        // 壳子家形状：真 GroupHub.historyPage（真 createHistoryPager，游标不透明，每行带自己的记号；room/paged 不参与）
        const result = state.hub.historyPage(parseInt(u.searchParams.get('limit'), 10) || 50,
          u.searchParams.get('before') ?? null);
        if (!result) { res.writeHead(400); res.end('{"error":"invalid_before"}'); return; }
        const body = JSON.stringify(result);
        // holdNextHistory：家先把这一页算好，回包压住不发，releaseHeld 才放
        if (state.holdNextHistory) {
          state.holdNextHistory = false;
          state.heldHistory.push({ res, body });
          return;
        }
        res.end(body);
        return;
      }
      // state.legacy simulates a server that predates the paged read: it
      // ignores `paged`/`before` entirely and answers without `older` or ids.
      const paged = u.searchParams.get('paged') === '1' && !state.legacy;
      const limit = Math.min(Math.max(parseInt(u.searchParams.get('limit'), 10) || 50, 1), 200);
      const room = u.searchParams.get('room');
      const before = u.searchParams.get('before');
      let rows = state.rows.filter(r => room === 'all' || r.room === room);
      if (before !== null && !state.legacy) {
        // The real server anchors on a row in the requested room and 400s
        // when no row in that room has the id (bad format, unknown id, or an
        // id that belongs to a different room — it is not a valid cursor here).
        if (!/^\d+$/.test(before) || !rows.some(r => r.id === parseInt(before, 10))) {
          res.writeHead(400); res.end('{"error":"invalid_before"}'); return;
        }
        rows = rows.filter(r => r.id < parseInt(before, 10));
      }
      const take = rows.slice(-limit);
      // Shape rule: only a `paged=1` read numbers rows and returns `older`.
      // An un-paged pull returns the same rows stripped of `id` and no `older`
      // key — a mutant pulling the old URL loses numbering, which the tests
      // that assert homeMessageId/older catch.
      const numbered = take.map(r => ({ ...r }));
      const older = take.length && rows.length > take.length ? String(take[0].id) : null;
      if (!paged) numbered.forEach(r => delete r.id);
      res.end(JSON.stringify(paged ? { messages: numbered, older } : { messages: numbered }));
    }
    else if (req.url === '/api/dm/pending') res.end('{"pending":[]}');
    else if (req.url === '/api/group/chat' && state.onChat) state.onChat(body, res);
    else if (req.url.startsWith('/uploads/')) res.end(Buffer.from([0, 1, 2, 255]));
    else if (state.onOther) state.onOther(req, res);
    else res.end('{"ok":true}');
  }));
  state.emit = message => { for (const res of state.streams.get('/api/group/events?rooms=all') || []) res.write(`data: ${JSON.stringify(message)}\n\n`); };
  state.releaseHeld = () => { for (const held of state.heldHistory.splice(0)) held.res.end(held.body); };
  state.disconnect = () => { state.fail = true; for (const clients of state.streams.values()) for (const res of clients) res.end(); };
  return state;
}
// 壳子家那头的行和推送都从生产代码出：真 GroupHub 读历史（historyPage 每行带自己的行记号）、
// 真 broadcastRecord 推直播。假的只有这台家的 HTTP 外壳；身份照这几条测试一直用的样子
// （显示名都是 From Home）。
function shellHub(store) {
  return GroupHub.room({ store, archive: { append() {} },
    identity: { normalizeAgentId: sender => sender, displayNameOf: () => 'From Home', modelOf: () => null },
    channel: 'group' });
}

async function fixture(t, fake, { enabled = true, kind, timing = {} } = {}) {
  const dir = directory(t), tokenFile = path.join(dir, 'home-token.json');
  fs.writeFileSync(tokenFile, JSON.stringify({ token: homeToken }), { mode: 0o600 });
  const logbook = new LogBook(dir);
  const settings = new HomeGroupSettings(dir);
  const bridge = new HomeBridge({ directory: dir, logbook,
    config: { privateUrl: fake.url, publicUrl: fake.url, tokenFile,
      senderNames: { fallback: 'Configured Name' }, orderPrefixes: ['ABC'],
      ...(kind ? { kind } : {}), ...(enabled ? { group } : {}) },
    manager: Object.assign(new EventEmitter(), { get: () => null, list: () => [], status: () => ({}) }), groupSettings: settings,
    // 非流请求的默认超时给足：全量负载下事件循环能被压住 300 毫秒以上（连家那下同时打 roster 与 dm/pending）
    timing: { poll: 40, probe: 3000, retry: 500, cap: 3000, request: 3000, ...timing } });
  const scoped = new ScopedTokenRegistry(), agentToken = scoped.create('test-agent');
  const gate = createRequireToken({ loadToken: () => localToken, logbook, scopedTokens: scoped });
  const app = express(); app.use(express.json({ limit: require('../src/lib/dm-attachments').REQUEST_BYTES }));
  app.use(createHomeGroupRouter({ group: bridge.group, settings, device: () => bridge.rosterDevice(), requireToken: (req, res, next) => {
    if (gate(req, res)) next();
  } }));
  const local = await listen(t, app);
  t.after(() => { bridge.destroy(); logbook.close(); });
  const request = (endpoint = '', body, token = localToken, method = body === undefined ? 'GET' : 'POST') => fetch(`${local.url}/api/home-group${endpoint}`, {
    method, headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const snapshot = async () => (await request()).json();
  bridge.start(); await until(() => bridge.status().connected);
  return { bridge, dir, tokenFile, logbook, request, snapshot, agentToken, settings };
}
async function stream(t, h) {
  const controller = new AbortController();
  const response = await h.request('/events');
  assert.equal(response.status, 200);
  const reader = response.body.getReader(), events = [];
  let buffer = '';
  const reading = (async () => {
    try {
      while (!controller.signal.aborted) {
        const chunk = await reader.read();
        if (chunk.done) break;
        buffer += Buffer.from(chunk.value).toString();
        let boundary;
        while ((boundary = buffer.indexOf('\n\n')) >= 0) {
          const frame = buffer.slice(0, boundary); buffer = buffer.slice(boundary + 2);
          if (frame.startsWith('data: ')) events.push(JSON.parse(frame.slice(6)));
        }
      }
    } catch (error) { if (!controller.signal.aborted) throw error; }
  })();
  t.after(async () => { controller.abort(); await reader.cancel().catch(() => {}); await reading; });
  await until(() => events.length);
  return events;
}

test('mousecrew group attachments pass through the real bridge and reject foreign handles and oversized input', async t => {
  const fake = await home(t);
  const bytes = Buffer.from('group attachment proof');
  const pathAtHome = '/fake/home/group/proof.txt';
  fake.onOther = (req, res) => {
    if (req.url.startsWith('/api/group/attachment?')) return res.end(bytes);
    res.end('{"ok":true}');
  };
  fake.onChat = (_body, res) => res.end('{"ok":true}');
  const h = await fixture(t, fake, { kind: 'mousecrew' });
  fake.emit(live('attachment row', 'visitor', 'user', { attachments: [{ name: 'proof.txt', type: 'text/plain', path: pathAtHome, size: bytes.length }] }));
  await until(() => h.bridge.group.messages.some(row => row.content === 'attachment row'));
  const row = h.bridge.group.messages.find(item => item.content === 'attachment row');
  assert.equal(row.attachments[0].name, 'proof.txt');
  assert.ok(!row.attachments[0].url.includes(pathAtHome));
  let response = await h.request(`/attachment?path=${encodeURIComponent(row.attachments[0].url)}`);
  assert.equal(response.status, 200);
  assert.deepEqual(Buffer.from(await response.arrayBuffer()), bytes);
  const native = [{ name: 'proof.txt', type: 'text/plain', path: pathAtHome, size: bytes.length }];
  const [received] = await h.bridge.delivery.attachments.prefetch(native, null);
  assert.equal(path.dirname(received.localPath), path.join(h.dir, 'home-attachments'));
  assert.deepEqual(fs.readFileSync(received.localPath), bytes);
  assert.match(h.bridge.delivery.attachments.render([received]), /本地/);
  const downloads = fake.calls.filter(call => call.path.startsWith('/api/group/attachment')).length;
  const [again] = await h.bridge.delivery.attachments.prefetch(native, null);
  assert.equal(again.localPath, received.localPath);
  assert.equal(fake.calls.filter(call => call.path.startsWith('/api/group/attachment')).length, downloads);
  fs.unlinkSync(received.localPath);
  const outside = path.join(h.dir, 'outside-missing'); fs.symlinkSync(outside, received.localPath);
  const [linked] = await h.bridge.delivery.attachments.prefetch(native, null);
  assert.equal(linked.localPath, undefined); assert.match(h.bridge.delivery.attachments.render([linked]), /取件失败/);
  assert.equal(fs.existsSync(outside), false);
  assert.equal(fake.calls.filter(call => call.path.startsWith('/api/group/attachment')).length, downloads);
  const before = fake.calls.filter(call => call.path.startsWith('/api/group/attachment')).length;
  response = await h.request('/attachment?path=home-attachment%3Abad');
  assert.equal(response.status, 400);
  assert.equal(fake.calls.filter(call => call.path.startsWith('/api/group/attachment')).length, before);
  const attachment = { name: 'proof.txt', type: 'text/plain', data: bytes.toString('base64') };
  response = await h.request('/chat', { message: '', clientMessageId: 'send-file', attachments: [attachment] });
  assert.equal(response.status, 200);
  assert.deepEqual(fake.calls.find(call => call.path === '/api/group/chat').body.attachments, [attachment]);
  const chats = fake.calls.filter(call => call.path === '/api/group/chat').length;
  response = await h.request('/chat', { message: 'too many', clientMessageId: 'too-many', attachments: Array(11).fill(attachment) });
  assert.equal(response.status, 400);
  const oversized = { ...attachment, data: Buffer.alloc(4 * 1024 * 1024 + 1).toString('base64') };
  response = await h.request('/chat', { message: '', clientMessageId: 'too-big', attachments: [oversized] });
  assert.equal(response.status, 400);
  assert.match((await response.json()).error, /单个最多/);
  const full = { ...attachment, data: Buffer.alloc(4 * 1024 * 1024).toString('base64') };
  response = await h.request('/chat', { message: '', clientMessageId: 'total-too-big', attachments: [full, full, full, attachment] });
  assert.equal(response.status, 400);
  assert.match((await response.json()).error, /一条最多/);
  response = await h.request('/chat', { message: '', clientMessageId: 'empty', attachments: [{ ...attachment, data: '' }] });
  assert.equal(response.status, 400);
  assert.match((await response.json()).error, /content must be base64/);
  assert.equal(fake.calls.filter(call => call.path === '/api/group/chat').length, chats);
  fake.onChat = (_body, res) => { res.writeHead(403, { 'Content-Type': 'application/json' }); res.end('{"error":"home rejected"}'); };
  response = await h.request('/chat', { message: 'rejected', clientMessageId: 'rejected', attachments: [attachment] });
  assert.equal(response.status, 403); assert.equal((await response.json()).error, 'home rejected');
  fake.onChat = refuseDeviceKey;
  response = await h.request('/chat', { message: 'key gone', clientMessageId: 'key-gone', attachments: [attachment] });
  assert.equal(response.status, 403); assert.deepEqual(await response.json(), KEY_REJECTED);
});

test('mousecrew attachment rows agree across live, history and older pages, including malformed records', async t => {
  const seeded = shellHome(t, 0), fake = await home(t), hub = shellHub(seeded.store);
  fake.hub = hub;
  hub.addClient({ write: line => fake.emit(JSON.parse(line.slice(6))) });
  const files = [{ name: 'proof.txt', path: '/home/group/proof.txt', type: 'text/plain', size: 5 }, { name: 'broken.txt' }, { path: '/home/group/unnamed' }, null];
  hub.postRecord({ role: 'user', content: 'older attachment', sender: 'visitor', ts: seeded.stamp(1), extraMeta: { attachments: files } });
  for (let n = 2; n <= 201; n++) seeded.post(n);
  const h = await fixture(t, fake, { kind: 'mousecrew', timing: { poll: 80 } });
  const snapshot = await h.snapshot();
  const page = await (await h.request(`/history?before=${encodeURIComponent(snapshot.older)}&limit=200`)).json();
  const old = page.messages.find(row => row.content === 'older attachment');
  assert.deepEqual(old.attachments.map(item => item.name), ['proof.txt', 'broken.txt（附件记录坏了）', '附件（附件记录坏了）', '附件（附件记录坏了）']);
  assert.ok(old.attachments[0].url.startsWith('home-group-attachment:'));
  for (const attachment of old.attachments.slice(1)) assert.equal(attachment.url, undefined);
  const historyCalls = () => fake.calls.filter(call => call.path.includes('/api/group/history')).length;
  const beforeLive = historyCalls();
  hub.postRecord({ role: 'user', content: 'live attachment', sender: 'visitor', ts: seeded.stamp(202), extraMeta: { attachments: files } });
  await until(() => h.bridge.group.messages.some(row => row.content === 'live attachment'));
  const liveRow = h.bridge.group.messages.find(row => row.content === 'live attachment');
  assert.deepEqual(liveRow.attachments, old.attachments);
  await until(() => historyCalls() > beforeLive);
  await sleep(120);
  const matched = (await h.snapshot()).messages.filter(row => row.content === 'live attachment');
  assert.equal(matched.length, 1);
  assert.deepEqual(matched[0].attachments, old.attachments);
});

test('mousecrew group partial and missing downloads do not become cache files or complete responses', async t => {
  const fake = await home(t);
  fake.onOther = (req, res) => {
    if (req.url.includes('partial')) { res.writeHead(200, { 'Content-Length': '100' }); res.write('short'); return res.destroy(); }
    if (req.url.includes('forbidden')) { res.writeHead(403); return res.end(); }
    if (req.url.includes('server-error')) { res.writeHead(500); return res.end(); }
    if (req.url.includes('empty')) return res.end();
    if (req.url.includes('valid')) return res.end('valid');
    if (req.url.startsWith('/api/group/attachment?')) { res.writeHead(404); return res.end(); }
    res.end('{"ok":true}');
  };
  const h = await fixture(t, fake, { kind: 'mousecrew' });
  const native = ['partial', 'missing', 'forbidden', 'empty'].map(name => ({ name, type: 'text/plain', path: `/fake/${name}`, size: 100 }));
  const valid = { name: 'valid', type: 'text/plain', path: '/fake/valid', size: 5 };
  const results = await h.bridge.delivery.attachments.prefetch([...native, valid], null);
  assert.equal(results.length, 5);
  for (const item of results.slice(0, 4)) { assert.equal(item.localPath, undefined); assert.match(h.bridge.delivery.attachments.render([item]), /取件失败/); }
  assert.equal(fs.readFileSync(results[4].localPath, 'utf8'), 'valid');
  assert.deepEqual(fs.readdirSync(path.join(h.dir, 'home-attachments')), [path.basename(results[4].localPath)]);
  fake.emit(live('partial row', 'visitor', 'user', { attachments: [native[0]] }));
  await until(() => h.bridge.group.messages.some(row => row.content === 'partial row'));
  const row = h.bridge.group.messages.find(item => item.content === 'partial row');
  let response = await h.request(`/attachment?path=${encodeURIComponent(row.attachments[0].url)}`);
  assert.equal(response.status, 502);
  assert.deepEqual(await response.json(), { error: '附件现在读不到，请稍后再试。' });
  fake.emit(live('empty row', 'visitor', 'user', { attachments: [native[3]] }));
  await until(() => h.bridge.group.messages.some(item => item.content === 'empty row'));
  const empty = h.bridge.group.messages.find(item => item.content === 'empty row');
  response = await h.request(`/attachment?path=${encodeURIComponent(empty.attachments[0].url)}`);
  assert.equal(response.status, 502);
  for (const name of ['forbidden', 'missing', 'server-error']) {
    fake.emit(live(`${name} row`, 'visitor', 'user', { attachments: [{ name, path: `/fake/${name}` }] }));
    await until(() => h.bridge.group.messages.some(item => item.content === `${name} row`));
    const failed = h.bridge.group.messages.find(item => item.content === `${name} row`);
    response = await h.request(`/attachment?path=${encodeURIComponent(failed.attachments[0].url)}`);
    assert.equal(response.status, 502);
    assert.deepEqual(await response.json(), { error: '附件现在读不到，请稍后再试。' });
  }
  fake.disconnect();
  await until(() => !h.bridge.status().connected);
  const [offline, cached] = await h.bridge.delivery.attachments.prefetch([{ name: 'offline', path: '/fake/offline', size: 5 }, valid], null);
  assert.equal(offline.localPath, undefined);
  assert.match(h.bridge.delivery.attachments.render([offline]), /取件失败/);
  assert.equal(fs.readFileSync(cached.localPath, 'utf8'), 'valid');
});

test('home group config is optional and malformed fields refuse the whole bridge without echoing values', t => {
  const dir = directory(t); fs.mkdirSync(path.join(dir, 'data'));
  fs.writeFileSync(path.join(dir, 'agents.json'), JSON.stringify({ agents: [{ id: 'example', workDir: dir }] }));
  const file = path.join(dir, 'data/home-bridge.json');
  const config = { privateUrl: 'http://127.0.0.1:1', publicUrl: 'https://home.example', tokenFile: './home-token.json' };
  fs.writeFileSync(file, JSON.stringify(config));
  assert.equal(load({ root: dir }).config.homeBridge.group, undefined);
  fs.writeFileSync(file, JSON.stringify({ ...config, group }));
  assert.deepEqual(load({ root: dir }).config.homeBridge.group, group);
  for (const [value, field] of [[null, 'group'], [[], 'group'], [{ ...group, extra: homeToken }, 'group'],
    [{ ...group, room: '' }, 'group.room'], [{ ...group, name: 12 }, 'group.name'],
    [{ ...group, members: homeToken }, 'group.members'], [{ ...group, members: [null] }, 'group.members']]) {
    fs.writeFileSync(file, JSON.stringify({ ...config, group: value }));
    assert.throws(() => load({ root: dir }), error => error.message.includes(field) && !error.message.includes(homeToken));
  }
});

test('display metadata preserves pairing while numbered history rows retain distinct identity', () => {
  const raw = { room: group.room, content: 'same words', ts: 'opaque-stamp',
    metadata: JSON.stringify({ sender: 'visitor', displayName: 'New display', attachments: [{ url: '/uploads/a.png' }] }) };
  const row = normalizeHomeGroup(raw, 'history', []);
  assert.equal(row.key, 'bb2712f9f5913d88'); assert.equal(row.matchKey, '83549be18fb7ca15');
  assert.equal(row.displayName, 'New display'); assert.equal(row.ts, 'opaque-stamp'); assert.equal(row.role, null);
  const event = normalizeHomeGroup(live('same words', 'visitor', 'user', { attachments: [{ url: '/uploads/a.png' }] }), 'sse', []);
  assert.equal(event.key, null); assert.equal(event.matchKey, row.matchKey);
  assert.equal(event.role, 'user'); assert.equal(event.ts, null);
  const numberedRow = normalizeHomeGroup({ ...raw, id: 42 }, 'history', []);
  const renamedRow = normalizeHomeGroup({ ...raw, id: 42,
    metadata: JSON.stringify({ ...JSON.parse(raw.metadata), displayName: 'Other display' }) }, 'history', []);
  assert.equal(renamedRow.displayName, 'Other display');
  assert.equal(renamedRow.key, numberedRow.key);
  assert.equal(renamedRow.matchKey, numberedRow.matchKey);
  const otherRow = normalizeHomeGroup({ ...raw, id: 77 }, 'history', []);
  assert.notEqual(otherRow.key, numberedRow.key);
  assert.equal(otherRow.matchKey, numberedRow.matchKey);
  assert.equal(numberedRow.matchKey, '83549be18fb7ca15');
  assert.equal(numberedRow.homeMessageId, 42);
  const numberedEvent = normalizeHomeGroup(live('same words', 'visitor', 'user', { attachments: [{ url: '/uploads/a.png' }], messageId: 77 }), 'sse', []);
  assert.equal(numberedEvent.key, null); // pushes never get a key
  assert.equal(numberedEvent.matchKey, '83549be18fb7ca15');
  assert.equal(numberedEvent.homeMessageId, 77);
  // Bad id shapes mean unnumbered: the row keeps its fingerprints and gets null.
  for (const bad of [0, -3, '42', 'abc', 1.5]) {
    const shaped = normalizeHomeGroup({ ...raw, id: bad }, 'history', []);
    assert.equal(shaped.homeMessageId, null, `id=${bad}`);
    assert.equal(shaped.key, 'bb2712f9f5913d88');
  }
});

test('normalizeHomeGroup：历史行留住 role、两路都带 noDispatch，都不进配对键', () => {
  // 壳子家的历史行：role 在顶层（message-history 的 SQL 本来就 SELECT role）
  const row = normalizeHomeGroup({ id: 5, content: '一句话', ts: 'stamp-1',
    role: 'assistant', metadata: JSON.stringify({ sender: 'othermouse', noDispatch: true }) }, 'history', []);
  assert.equal(row.role, 'assistant', '历史行的 role 留住');
  assert.equal(row.noDispatch, true, '历史行从 metadata 读出记号');
  const event = normalizeHomeGroup({ type: 'message', sender: 'othermouse', content: '一句话',
    role: 'assistant', noDispatch: true, messageId: 5 }, 'sse', []);
  assert.equal(event.noDispatch, true, '实时推的从顶层读出记号');
  assert.equal(event.role, 'assistant');
  assert.equal(event.matchKey, row.matchKey, '同一句两边配成一条');
  const roomed = normalizeHomeGroup({ room: 'group-dev', content: '一句话', ts: 'stamp-2',
    metadata: JSON.stringify({ sender: 'visitor' }) }, 'history', []);
  assert.equal(roomed.room, 'group-dev');
  assert.equal(roomed.noDispatch, false);
});

test('normalizeHomeGroup keeps a structured to on both inputs and never lets it into the pairing key', () => {
  const to = ['kimi-s12345678', 'kimi'];
  const event = normalizeHomeGroup(live('same words', 'visitor', 'user', { to }), 'sse', []);
  assert.deepEqual(event.to, to);
  const row = normalizeHomeGroup({ room: group.room, content: 'same words', ts: 'opaque-stamp',
    metadata: JSON.stringify({ sender: 'visitor', to }) }, 'history', []);
  assert.deepEqual(row.to, to);
  assert.equal(row.matchKey, event.matchKey, 'to never enters the pairing key');
  for (const raw of ['kimi', [], [42], ['kimi', 42], [''], [['kimi']]]) {
    const bad = normalizeHomeGroup(live('other words', 'visitor', 'user', { to: raw }), 'sse', []);
    assert.equal(bad.to, null);
  }
});

test('normalizeHomeGroup：家带 mentions 栏 ⇒ 两路都读出来；栏坏了 ⇒ 空数组（谁也不叫）；没带 ⇒ null（旧家按正文认）', () => {
  const mentions = [{ id: 'w-alpha', mouseTarget: true }, { id: 'w-beta', mouseTarget: false }];
  // 实时推（SSE）：mentions 在顶层
  const event = normalizeHomeGroup(
    live('hey', 'visitor', 'user', { mentions }), 'sse', []);
  assert.deepEqual(event.mentions, mentions);
  // 历史行：mentions 在 metadata 里
  const row = normalizeHomeGroup({ room: group.room, content: 'hey', ts: 's-1',
    metadata: JSON.stringify({ sender: 'visitor', mentions }) }, 'history', []);
  assert.deepEqual(row.mentions, mentions);
  // 栏坏了 ⇒ 空数组（C-002：谁也不叫）；null 也算坏（B5：只有根本没这个键才是旧家）
  for (const bad of ['not-array', [42], [{ id: 42 }], [{ id: 'x' }], [{ mouseTarget: true }], null]) {
    const malformed = normalizeHomeGroup(
      live('hey', 'visitor', 'user', { mentions: bad }), 'sse', []);
    assert.deepEqual(malformed.mentions, [], `bad mentions ${JSON.stringify(bad)}`);
    assert.equal(malformed.mentionsMalformed, true, `bad mentions ${JSON.stringify(bad)}`);
  }
  // 没带这个键 ⇒ null（旧家），不打坏栏记号
  const old = normalizeHomeGroup(live('hey', 'visitor', 'user', {}), 'sse', []);
  assert.equal(old.mentions, null);
  assert.equal(old.mentionsMalformed, false);
  const oldRow = normalizeHomeGroup({ room: group.room, content: 'hey', ts: 's-2',
    metadata: JSON.stringify({ sender: 'visitor' }) }, 'history', []);
  assert.equal(oldRow.mentions, null);
  assert.equal(oldRow.mentionsMalformed, false);
  // 空数组是家说「谁也没叫」，不是坏栏
  const empty = normalizeHomeGroup(live('hey', 'visitor', 'user', { mentions: [] }), 'sse', []);
  assert.deepEqual(empty.mentions, []);
  assert.equal(empty.mentionsMalformed, false);
});

test('disabled group has no send/stream/download; all endpoints require the server token, not an agent token', async t => {
  const fake = await home(t), h = await fixture(t, fake, { enabled: false });
  assert.deepEqual(await h.snapshot(), { enabled: false, connected: false, name: null, members: [], messages: [], device: null });
  for (const [endpoint, body] of [['', undefined], ['/events', undefined], ['/history?before=5', undefined], ['/attachment?path=/uploads/a.png', undefined], ['/chat', { message: 'hello', clientMessageId: 'one' }]]) {
    assert.equal((await h.request(endpoint, body, 'invalid')).status, 401);
    assert.equal((await h.request(endpoint, body, h.agentToken)).status, 403);
    if (endpoint) assert.equal((await h.request(endpoint, body)).status, 409);
  }
  assert.ok(!fake.calls.some(call => (call.method === 'POST' && call.path !== '/api/group/roster')
    || call.path.startsWith('/uploads/')), 'only the roster push may post home');
});

test('home-group interjection settings persist per group with safe defaults and validation', async t => {
  const fake = await home(t), h = await fixture(t, fake, { enabled: false });
  let response = await h.request('/settings');
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { groups: {
    home: { senders: [], fallbackMinutes: 10 },
    app: { senders: ['human'], fallbackMinutes: 10 },
  } });
  response = await h.request('/settings', { group: 'home', senders: ['listed-sender'], fallbackMinutes: null }, localToken, 'PUT');
  assert.equal(response.status, 200);
  assert.deepEqual((await response.json()).groups.home, { senders: ['listed-sender'], fallbackMinutes: null });
  const restored = new HomeGroupSettings(h.dir);
  assert.deepEqual(restored.get('home'), { senders: ['listed-sender'], fallbackMinutes: null });
  assertPrivateFile(path.join(h.dir, 'home-group-settings.json'), () => assert.equal(fs.statSync(path.join(h.dir, 'home-group-settings.json')).mode & 0o077, 0));
  response = await h.request('/settings', { group: 'home', senders: ['listed-sender'], fallbackMinutes: 0 }, localToken, 'PUT');
  assert.equal(response.status, 400);
  response = await h.request('/settings', { group: 'home', senders: ['listed-sender'], fallbackMinutes: 1 }, h.agentToken, 'PUT');
  assert.equal(response.status, 403);
});

test('baseline and observations populate only the selected room, use existing pairing, and keep attachment metadata only', async t => {
  const fake = await home(t);
  // Oldest row is the foreign-room one: the 200-row baseline page drops it,
  // leaving exactly the 200 selected-room rows the view should show.
  fake.rows.push({ ...history(300), room: 'other-room' });
  fake.rows.push(...Array.from({ length: 200 }, (_, n) => history(n)));
  const h = await fixture(t, fake), events = await stream(t, h);
  let snapshot = await h.snapshot();
  assert.equal(snapshot.messages.length, 200); assert.equal(snapshot.name, group.name);
  assert.deepEqual(snapshot.members, group.members); assert.equal(snapshot.messages[0].time, 'opaque-time-0');
  assert.equal(snapshot.messages[0].timeSource, 'home'); assert.equal(snapshot.messages[0].displayName, 'From Home');
  assert.equal(events[0].type, 'snapshot'); assert.equal(events[0].messages.length, 200);
  assert.equal(h.bridge.status().received, 0);
  const attachments = [{ name: 'Picture', url: '/uploads/pic.png', mime: 'image/png', localPath: '/secret' },
    { name: 'External', url: 'https://example.com/private' }, { url: '/uploads/../private' },
    { name: 'Native', path: '/fake/home/group.txt', size: 5 }];
  const before = Date.now();
  fake.emit(live('new message ABC-12', 'system', 'user', { attachments, order_id: 'ABC-12' }));
  fake.rows.push(history(301, 'new message ABC-12', 'system', { attachments, order_id: 'ABC-12' }));
  fake.emit(live('wrong room', 'visitor', 'user', { room: 'other-room' }));
  await until(() => events.some(event => event.message?.system));
  // A foreign-room row delivered mid-run by a poll must be filtered by the
  // view itself (not by the upstream page cut): push it into the pull result,
  // let polls run, then assert it never appears.
  fake.rows.push({ ...history(350), room: 'other-room', content: 'foreign-room-row' });
  const reads = fake.calls.filter(call => call.path.includes('history')).length;
  await until(() => fake.calls.filter(call => call.path.includes('history')).length >= reads + 2);
  snapshot = await h.snapshot();
  assert.equal(snapshot.messages.length, 200);
  assert.ok(!snapshot.messages.some(m => m.content === 'foreign-room-row'));
  const row = snapshot.messages.at(-1);
  assert.equal(row.timeSource, 'local'); assert.ok(Date.parse(row.time) >= before);
  assert.equal(row.system, true); assert.equal(row.orderRef.id, 'ABC-12');
  assert.deepEqual(row.attachments, [{ name: 'Picture', url: '/uploads/pic.png' }]);
  assert.equal(events.filter(event => event.type === 'message').length, 1);
  assert.ok(!fake.calls.some(call => call.path.startsWith('/uploads/')));
  assert.deepEqual(fs.readdirSync(path.join(h.dir, 'home-attachments')), []);
  fake.rows.push(history(302, 'history first', 'fallback', { displayName: '' }));
  await until(() => events.some(event => event.message?.content === 'history first'));
  // A row arriving via the periodic pull is numbered too — the pull asks
  // paged=1 (mutation: dropping paged strips ids and this goes red).
  snapshot = await h.snapshot();
  assert.equal(snapshot.messages.find(m => m.content === 'history first').homeMessageId, 302);
  fake.emit(live('history first', 'fallback', 'assistant', { displayName: '' }));
  fake.emit(live('barrier', 'raw-id', 'assistant', { displayName: '' }));
  await until(() => events.some(event => event.message?.content === 'barrier'));
  snapshot = await h.snapshot();
  assert.equal(snapshot.messages.length, 200);
  assert.equal(snapshot.messages.at(-2).displayName, 'Configured Name'); assert.equal(snapshot.messages.at(-1).displayName, 'raw-id');
});

test('send registers before the home response, posts only text and room, and links only the first eligible echo', async t => {
  const fake = await home(t), h = await fixture(t, fake), events = await stream(t, h);
  let homeResponse;
  fake.onChat = (body, res) => { homeResponse = res;
    fake.emit(live(body.message, 'system', 'user'));
    fake.emit(live(body.message, 'worker', 'assistant'));
    fake.emit(live(body.message));
  };
  const content = 'private words only in messages';
  const sending = h.request('/chat', { message: content, clientMessageId: 'client-one' });
  await until(() => events.some(event => event.message?.clientMessageId === 'client-one'));
  assert.deepEqual(fake.calls.find(call => call.path === '/api/group/chat').body, { message: content, room: group.room });
  assert.ok(fake.calls.every(call => call.authorized));
  homeResponse.end('{"ok":true,"mentions":[]}');
  assert.deepEqual(await (await sending).json(), { ok: true, clientMessageId: 'client-one' });
  fake.emit(live(content)); fake.emit(live('barrier'));
  await until(() => events.some(event => event.message?.content === 'barrier'));
  assert.equal(events.filter(event => event.message?.clientMessageId).length, 1);
  assert.equal(events.find(event => event.message?.clientMessageId).message.sender, 'visitor');
  const logs = JSON.stringify(h.logbook.query({ limit: 200 }));
  assert.ok(!logs.includes(content)); assert.ok(!logs.includes(homeToken)); assert.ok(logs.includes('home-group-send'));
  assert.equal((await h.request('/chat', { message: content, clientMessageId: 'bad', sender: 'spoof' })).status, 400);
  assert.equal((await h.request('/chat', { message: content, clientMessageId: 'bad', attachments: [] })).status, 400);
});

test('家是壳子：推来的话带不带 room 都进这一页；说一句回声认得出', async t => {
  const fake = await home(t), h = await fixture(t, fake, { kind: 'mousecrew' }), events = await stream(t, h);
  // 壳子家只有一个群：推来的话不带 room 照收，带着别的 room 的也一样是家里的话
  fake.emit({ type: 'message', content: '家推来的一句', sender: 'homemouse', role: 'assistant', messageId: 41 });
  await until(() => events.some(event => event.message?.content === '家推来的一句'));
  fake.emit(live('别屋字样的一句', 'homemouse', 'assistant', { room: 'other-room', messageId: 43 }));
  await until(() => events.some(event => event.message?.content === '别屋字样的一句'));
  const snap = await h.snapshot();
  assert.ok(snap.messages.some(m => m.content === '家推来的一句'), '不带 room 的进这一页');
  assert.ok(snap.messages.some(m => m.content === '别屋字样的一句'), '壳子家推来的每一句都认');
  // 这一页说一句：家收到的 body 正文对；推回来的那句被认成自己那句，不多出一条
  fake.onChat = (body, res) => {
    res.end('{"ok":true,"mentions":[]}');
    fake.emit({ type: 'message', content: body.message, sender: 'human', role: 'user', messageId: 42 });
  };
  const sent = await h.request('/chat', { message: '我在家里说一句', clientMessageId: 'shell-one' });
  assert.equal(sent.status, 200);
  await until(() => events.some(event => event.message?.clientMessageId === 'shell-one'));
  assert.equal(fake.calls.find(call => call.path === '/api/group/chat').body.message, '我在家里说一句');
  const after = await h.snapshot();
  assert.equal(after.messages.filter(m => m.content === '我在家里说一句').length, 1, '回声认领，不多出一条');
});

test('外来家：推来的话没带 room 不进这一页，带配置 room 的进', async t => {
  const fake = await home(t), h = await fixture(t, fake), events = await stream(t, h);
  fake.emit({ type: 'message', content: '没挂房间的一句', sender: 'visitor', role: 'user', messageId: 51 });
  fake.emit(live('挂本房间的一句', 'visitor', 'user', { messageId: 52 }));
  await until(() => events.some(event => event.message?.content === '挂本房间的一句'));
  await sleep(60);
  const snap = await h.snapshot();
  assert.ok(!snap.messages.some(m => m.content === '没挂房间的一句'), 'external 按 room 筛，没 room 不收');
  assert.ok(snap.messages.some(m => m.content === '挂本房间的一句'));
});

test('看家的群按 kind 分：append 和 pageOlder 同一个判据', async () => {
  const HomeGroupView = require('../src/lib/HomeGroupView');
  const view = kind => new HomeGroupView({
    config: { room: 'configured-room', name: 'n', members: [] }, kind,
    senderNames: {}, connected: () => true, say: () => {}, getRoster: () => [],
    post: async () => {}, download: async () => {},
    get: async () => ({ older: null, messages: [
      { id: 1, content: '历史没 room', ts: 't1', metadata: JSON.stringify({ sender: 'homemouse' }) },
      { id: 2, content: '历史别 room', room: 'other-room', ts: 't2', metadata: JSON.stringify({ sender: 'homemouse' }) },
      { id: 3, content: '历史本 room', room: 'configured-room', ts: 't3', metadata: JSON.stringify({ sender: 'homemouse' }) },
    ] }),
    normalize: row => normalizeHomeGroup(row, 'history', []),
  });
  const push = (target, extra = {}) => target.append(
    normalizeHomeGroup({ type: 'message', sender: 'homemouse', role: 'assistant', messageId: 9, ...extra }, 'sse', []),
    'sse', Date.now());

  const shell = view('mousecrew');
  push(shell, { content: '实时没 room' });
  push(shell, { content: '实时别 room', room: 'other-room' });
  assert.deepEqual(shell.messages.map(m => m.content), ['实时没 room', '实时别 room'], '壳子家全收');
  // 壳子家的翻页入口是它签发的游标（形状由路由那条链的用例真打；这里给一个够形状的）
  const shellPage = await shell.pageOlder('eyJ2IjoxLCJjIjoiZ3JvdXAiLCJzIjpudWxsfQ');
  assert.deepEqual(shellPage.messages.map(m => m.content), ['历史没 room', '历史别 room', '历史本 room'], '翻页也全收');

  const external = view('external');
  push(external, { content: '实时没 room' });
  push(external, { content: '实时别 room', room: 'other-room' });
  push(external, { content: '实时本 room', room: 'configured-room' });
  assert.deepEqual(external.messages.map(m => m.content), ['实时本 room'], '外来家只收配置 room');
  const externalPage = await external.pageOlder('3');
  assert.deepEqual(externalPage.messages.map(m => m.content), ['历史本 room'], '翻页同一个判据');
});

test('same text sends match FIFO once each, duplicate pending ids refuse, and history echoes use the approved fallback', async t => {
  const fake = await home(t), h = await fixture(t, fake), events = await stream(t, h);
  fake.onChat = (_body, res) => res.end('{"ok":true}');
  assert.equal((await h.request('/chat', { message: 'same', clientMessageId: 'first' })).status, 200);
  assert.equal((await h.request('/chat', { message: 'same', clientMessageId: 'first' })).status, 409);
  assert.equal((await h.request('/chat', { message: 'same', clientMessageId: 'second' })).status, 200);
  fake.rows.push(history(1, 'same', 'system'), history(2, 'same'), history(3, 'same'), history(4, 'same'));
  await until(() => events.filter(event => event.type === 'message').length === 4);
  assert.deepEqual(events.filter(event => event.message?.clientMessageId).map(event => event.message.clientMessageId), ['first', 'second']);
  assert.ok(!events.find(event => event.message?.system).message.clientMessageId);
  assert.equal(fake.calls.filter(call => call.path === '/api/group/chat').length, 2);
});

test('explicit rejection removes the echo claim; timeout keeps it for history; claims expire after one minute', async t => {
  const fake = await home(t), h = await fixture(t, fake, { timing: { request: 300 } }), events = await stream(t, h);
  fake.onChat = (_body, res) => { res.writeHead(422); res.end('{"error":"not accepted"}'); };
  const refused = await h.request('/chat', { message: 'refused text', clientMessageId: 'refused' });
  assert.equal(refused.status, 422); assert.deepEqual(await refused.json(), { error: 'not accepted' });
  fake.emit(live('refused text'));
  fake.onChat = () => {};
  const uncertain = await h.request('/chat', { message: 'uncertain text', clientMessageId: 'uncertain' });
  assert.equal(uncertain.status, 502);
  fake.rows.push(history(10, 'uncertain text'));
  await until(() => events.some(event => event.message?.clientMessageId === 'uncertain'));
  assert.ok(!events.find(event => event.message?.content === 'refused text').message.clientMessageId);
  fake.onChat = (_body, res) => res.end('{"ok":true}');
  await h.request('/chat', { message: 'expired text', clientMessageId: 'expired' });
  const later = Date.now() + 60001; t.mock.method(Date, 'now', () => later);
  fake.emit(live('expired text'));
  await until(() => events.some(event => event.message?.content === 'expired text'));
  assert.ok(!events.find(event => event.message?.content === 'expired text').message.clientMessageId);
  fake.onChat = refuseDeviceKey;
  const keyGone = await h.request('/chat', { message: 'key gone', clientMessageId: 'key-gone' });
  assert.equal(keyGone.status, 403); assert.deepEqual(await keyGone.json(), KEY_REJECTED);
});

test('a chat the home took and then dropped stays a could-not-tell 502, not home is disconnected', async t => {
  const fake = await home(t), h = await fixture(t, fake);
  // 家把消息收下了（body 读完才进 onChat），回话之前把连接掐掉：这一发说不清成没成。
  fake.onChat = (_body, res) => { res.socket.destroy(); };
  const response = await h.request('/chat', { message: 'taken then dropped', clientMessageId: 'taken-dropped' });
  assert.equal(response.status, 502, '别人看这一发是「说不清」，不能报成「家里没连上」');
  assert.deepEqual(await response.json(), { error: 'home request failed; delivery is unconfirmed' });
});

test('disconnect streams connection=false, preserves cache and refuses send; downloads are validated and never stored', async t => {
  const fake = await home(t); fake.rows.push(history(1));
  const h = await fixture(t, fake), events = await stream(t, h);
  for (const invalid of ['https://example.com/a', '/uploads/../secret', '/uploads/%2e%2e', '/uploads/a.png?token=x']) {
    assert.equal((await h.request('/attachment?path=' + encodeURIComponent(invalid))).status, 400);
  }
  assert.ok(!fake.calls.some(call => call.path.startsWith('/uploads/')));
  const downloaded = await h.request('/attachment?path=/uploads/a.png');
  assert.deepEqual(Buffer.from(await downloaded.arrayBuffer()), Buffer.from([0, 1, 2, 255]));
  assert.equal(downloaded.headers.get('x-content-type-options'), 'nosniff');
  assert.deepEqual(fs.readdirSync(path.join(h.dir, 'home-attachments')), []);
  fake.fail = true;
  const failedDownload = await h.request('/attachment?path=/uploads/a.png');
  assert.equal(failedDownload.status, 502);
  assert.deepEqual(await failedDownload.json(), { error: 'home attachment unavailable' });
  fake.fail = false;
  fake.disconnect(); await until(() => events.some(event => event.type === 'connection' && !event.connected));
  assert.equal((await h.snapshot()).connected, false); assert.equal((await h.snapshot()).messages.length, 1);
  const count = fake.calls.filter(call => call.path === '/api/group/chat').length;
  assert.equal((await h.request('/chat', { message: 'offline', clientMessageId: 'offline' })).status, 503);
  assert.equal(fake.calls.filter(call => call.path === '/api/group/chat').length, count);
  fake.fail = false;
  await until(() => events.some(event => event.type === 'connection' && event.connected));
  assert.equal((await h.snapshot()).messages.length, 1);
});

test('message cache evicts oldest rows at 500 without starting another deduplicator', async t => {
  const fake = await home(t), h = await fixture(t, fake), events = await stream(t, h);
  for (let i = 0; i < 505; i++) fake.emit(live(`line-${i}`));
  await until(() => events.some(event => event.message?.content === 'line-504'));
  // 后台手上还是留 500（挤老行不动）；快照只回最新 200 条（更早的走 history）
  assert.equal(h.bridge.group.messages.length, 500);
  assert.equal(h.bridge.group.messages[0].content, 'line-5');
  const snapshot = await h.snapshot();
  assert.equal(snapshot.messages.length, 200);
  assert.equal(snapshot.messages[0].content, 'line-305');
  assert.equal(snapshot.messages.at(-1).content, 'line-504');
  assert.equal(new Set(snapshot.messages.map(row => row.id)).size, 200);
});

test('pending echo capacity refuses new sends without evicting an existing claim', async t => {
  const fake = await home(t), h = await fixture(t, fake), events = await stream(t, h);
  fake.onChat = (_body, res) => res.end('{"ok":true}');
  for (let i = 0; i < 200; i++) {
    assert.equal((await h.request('/chat', { message: `pending-${i}`, clientMessageId: `pending-${i}` })).status, 200);
  }
  assert.equal((await h.request('/chat', { message: 'overflow', clientMessageId: 'overflow' })).status, 429);
  assert.equal(fake.calls.filter(call => call.path === '/api/group/chat').length, 200);
  fake.emit(live('pending-0'));
  await until(() => events.some(event => event.message?.clientMessageId === 'pending-0'));
  assert.equal((await h.request('/chat', { message: 'next', clientMessageId: 'next' })).status, 200);
});

test('chat alone reads bounded non-2xx JSON error, strips secrets, preserves status, and never follows redirects', async t => {
  const fake = await home(t), h = await fixture(t, fake);
  const connection = new HomeConnection({ tokenFile: h.tokenFile, timeoutMs: 300 });
  const request = endpoint => connection.post(fake.url, endpoint, new AbortController().signal, { message: 'sample', room: group.room });
  for (const [status, body, expected] of [[400, JSON.stringify({ error: 'a'.repeat(400), private: homeToken }), 'a'.repeat(300)],
    [401, JSON.stringify({ error: `denied ${homeToken}` }), 'denied [redacted]'],
    [500, 'not-json', undefined], [500, JSON.stringify({ error: 42 }), undefined],
    [413, JSON.stringify({ error: 'b'.repeat(17000) }), undefined], [302, '{"error":"moved"}', 'moved']]) {
    fake.onChat = (_body, res) => { res.writeHead(status, { Location: '/must-not-follow' }); res.end(body); };
    await assert.rejects(request('/api/group/chat'), error => {
      assert.equal(error.statusCode, status); assert.equal(error.upstreamError, expected);
      assert.equal(error.code, status === 401 ? 'unauthorized' : `http_${status}`);
      assert.ok(!JSON.stringify(error).includes(homeToken)); return true;
    });
  }
  fake.onChat = (_body, res) => { res.writeHead(503); res.flushHeaders(); res.write('{"error":"incomplete'); };
  await assert.rejects(request('/api/group/chat'), error => error.statusCode === 503 && error.upstreamError === undefined);
  fake.onOther = (_req, res) => { res.writeHead(418); res.flushHeaders(); /* deliberately no body or end */ };
  await assert.rejects(request('/api/agents/presence'), error => error.code === 'http_418' && error.statusCode === undefined && error.upstreamError === undefined);
  await assert.rejects(request('/api/group/chat?extra=1'), error => error.code === 'unsupported_endpoint');
  assert.ok(!fake.calls.some(call => call.path === '/must-not-follow'));
});

test('home group rows carry the server id and the view pages backwards without joining the buffer', async t => {
  const fake = await home(t);
  // 900 server rows; rows land in same-millisecond groups of 5 (the server
  // orders ties by id — the fake serves rows in array order, so ids ascending
  // inside a same-ts group reproduces it).
  for (let n = 1; n <= 900; n++) {
    fake.rows.push({ id: n, room: group.room, content: `server-${n}`,
      ts: `2026-10-27T07:${String(Math.floor((n - 1) / 300)).padStart(2, '0')}:${String(Math.floor(((n - 1) % 300) / 5)).padStart(2, '0')}.000Z`,
      metadata: JSON.stringify({ sender: 'visitor', displayName: 'From Home' }) });
  }
  const h = await fixture(t, fake), events = await stream(t, h);
  const snapshot = await h.snapshot();
  // Baseline is the newest 200, each row carries the server's row number.
  assert.equal(snapshot.messages.length, 200);
  assert.equal(snapshot.messages[0].homeMessageId, 701);
  assert.equal(snapshot.messages.at(-1).homeMessageId, 900);
  assert.equal(snapshot.older, '701');
  // Pushes keep the number via messageId.
  const push = n => {
    fake.rows.push({ id: n, room: group.room, content: `live-${n}`,
      ts: `2026-10-27T08:${String(n - 900).padStart(2, '0')}:00.000Z`,
      metadata: JSON.stringify({ sender: 'visitor', displayName: 'From Home' }) });
    fake.emit({ type: 'message', room: group.room, content: `live-${n}`, sender: 'visitor',
      role: 'user', displayName: 'From Home', messageId: n });
  };
  for (let n = 901; n <= 920; n++) push(n);
  await until(() => events.filter(e => e.type === 'message').length >= 20);
  const afterPush = await h.snapshot();
  assert.equal(afterPush.messages.length, 200);
  // 切过 200 条以后 older 从这一页自己的行记号来：手上 220 行裁头后头一行是 721
  assert.equal(afterPush.older, '721');
  // Pushed rows carry the server id too (C-001: one pass-through line in
  // HomeInbox._group — removing it turns this assertion red).
  assert.equal(afterPush.messages.at(-1).homeMessageId, 920);
  assert.equal(afterPush.messages.at(-20).homeMessageId, 901);

  const messagesBefore = h.bridge.group.messages.length;
  const messageEventsBefore = events.filter(e => e.type === 'message').length;

  // Page all the way back through the app route. Mid-run pushes keep arriving
  // on the view and must not disturb the paged reads.
  const paged = [];
  let before = afterPush.older;
  let pages = 0;
  while (before) {
    const res = await h.request(`/history?before=${before}&limit=200`);
    assert.equal(res.status, 200);
    const body = await res.json();
    paged.unshift(...body.messages);
    before = body.older;
    pages++;
    if (pages === 2) for (let n = 921; n <= 925; n++) push(n); // mid-paging pushes
  }
  assert.equal(pages, 4); // 700 rows before 701: 200+200+200+100
  await until(() => events.some(e => e.message?.content === 'live-925'));
  // The view kept growing while we paged; the buffer cap was untouched.
  assert.equal(h.bridge.group.messages.length, 225);

  // Stitch: paged pages + the view snapshot, deduped by homeMessageId, must
  // equal the server's full 925-row set row-for-row and in order.
  // 快照只回最新 200 条：翻到底再续上几行，它和手上这串之间会露一截。
  // 这截拿快照当时那页的 older 接着翻到快照头一行——正是界面要干的活
  // （行记号是行自己的，断线期间直播进来的几行靠它翻得到）。
  const finalSnap = await h.snapshot();
  for (let before = finalSnap.older; before;) {
    const body = await (await h.request(`/history?before=${before}&limit=200`)).json();
    if (!body.messages.length) break;
    const last = body.messages.at(-1);
    paged.unshift(...body.messages);
    if (finalSnap.messages.some(row => row.homeMessageId === last.homeMessageId)) break;
    before = body.older;
  }
  // 上面的续翻可能重复了第一遍翻过的页——按 homeMessageId 去重本身就是缝线语义
  const byId = new Map();
  for (const row of paged) byId.set(row.homeMessageId, row);
  for (const row of finalSnap.messages) byId.set(row.homeMessageId, row);
  byId.delete(null); // unnumbered rows cannot stitch
  const stitched = [...byId.values()];
  assert.equal(stitched.length, 925);
  assert.deepEqual(stitched.map(row => row.homeMessageId), Array.from({ length: 925 }, (_, i) => i + 1));
  // Row-for-row equality against the server's own projection — every stable
  // field, not just the first/last few (local UUID and receive time differ by
  // design and are not compared).
  const expected = fake.rows.map(r => ({ homeMessageId: r.id, content: r.content }));
  assert.deepEqual(stitched.map(row => ({ homeMessageId: row.homeMessageId, content: row.content })), expected);

  // Paged rows never joined the view buffer and never emitted.
  assert.equal(events.filter(e => e.type === 'message').length, messageEventsBefore + 5);
  assert.equal(h.bridge.group.messages.length, 225);
});

test('snapshot older skips unnumbered rows, and an old-shape server reports paging unsupported', async t => {
  const fake = await home(t);
  // Old server: rows carry no id, pushes carry no messageId — and the fake
  // still answers paged with an `older` key; cover both shapes below.
  fake.rows.push({ room: group.room, content: 'sys-notice', ts: '2026-10-27T06:00:00.000Z',
    metadata: JSON.stringify({ sender: 'system', displayName: 'System' }) });
  fake.rows.push({ id: 50, room: group.room, content: 'numbered', ts: '2026-10-27T06:01:00.000Z',
    metadata: JSON.stringify({ sender: 'visitor', displayName: 'From Home' }) });
  const h = await fixture(t, fake);
  const snapshot = await h.snapshot();
  // The unnumbered leading row is skipped for the cursor anchor.
  assert.equal(snapshot.messages[0].homeMessageId, null);
  assert.equal(snapshot.messages[1].homeMessageId, 50);
  assert.equal(snapshot.older, '50');

  // Same fake honoring paged answers the read itself.
  const pageRes = await h.request('/history?before=50');
  assert.equal(pageRes.status, 200);

  // An old server that ignores `paged` answers without an `older` key → 501,
  // and rows it never numbered keep homeMessageId null (contract: nothing
  // breaks; paging is simply unavailable).
  const oldFake = await home(t);
  oldFake.legacy = true;
  oldFake.rows.push({ room: group.room, content: 'x', ts: '2026-10-27T06:00:00.000Z',
    metadata: JSON.stringify({ sender: 'visitor', displayName: 'From Home' }) });
  const oldH = await fixture(t, oldFake);
  const oldSnap = await oldH.snapshot();
  assert.equal(oldSnap.messages[0].homeMessageId, null);
  assert.equal(oldSnap.older, null);
  const oldRes = await oldH.request('/history?before=9');
  assert.equal(oldRes.status, 501);
  assert.equal((await oldRes.json()).error, 'home_paging_unsupported');
  // Sending and receiving still work on the legacy shape.
  oldFake.onChat = (_body, res) => res.end('{"ok":true}');
  assert.equal((await oldH.request('/chat', { message: 'hi', clientMessageId: 'm1' })).status, 200);
});

test('history route requires before, validates it, and rejects when disconnected', async t => {
  const fake = await home(t);
  for (let n = 1; n <= 61; n++) {
    fake.rows.push({ id: n, room: group.room, content: `seed-${n}`, ts: `2026-10-27T06:${String(n).padStart(2, '0')}:00.000Z`,
      metadata: JSON.stringify({ sender: 'visitor', displayName: 'From Home' }) });
  }
  const h = await fixture(t, fake);
  assert.equal((await h.request('/history')).status, 400);
  const bad = await h.request('/history?before=abc');
  assert.equal(bad.status, 400);
  assert.equal((await bad.json()).error, 'invalid_before');
  // No limit → default 200, not 50: all 60 rows before the anchor come back.
  const noLimit = await h.request('/history?before=61');
  assert.equal(noLimit.status, 200);
  assert.equal((await noLimit.json()).messages.length, 60);
  assert.equal((await h.request('/history?before=5', undefined, 'invalid')).status, 401);
  assert.equal((await h.request('/history?before=5', undefined, h.agentToken)).status, 403);
  fake.disconnect();
  await until(() => !h.bridge.status().connected);
  const down = await h.request('/history?before=5');
  assert.equal(down.status, 503);
  assert.equal((await down.json()).error, 'disconnected');
});

test('upstream invalid_before passes through as 400, and narrow allowlist blocks every other shape', async t => {
  const fake = await home(t);
  const h = await fixture(t, fake);
  fake.rows.push({ id: 7, room: group.room, content: 'x', ts: '2026-10-27T07:00:00.000Z',
    metadata: JSON.stringify({ sender: 'visitor', displayName: 'From Home' }) });
  // A well-formed positive-int cursor that no row has → the fake (like the
  // real server) answers 400 invalid_before; the route must pass it through.
  const upstream = await h.request('/history?before=9');
  assert.equal(upstream.status, 400);
  assert.equal((await upstream.json()).error, 'invalid_before');
  // A cursor pointing at another room's row is invalid for this room: the
  // server 400s it too, and the route passes that through.
  fake.rows.push({ id: 42, room: 'other-room', content: 'f', ts: '2026-10-27T07:00:00.000Z',
    metadata: JSON.stringify({ sender: 'visitor', displayName: 'From Home' }) });
  const foreign = await h.request('/history?before=42');
  assert.equal(foreign.status, 400);
  assert.equal((await foreign.json()).error, 'invalid_before');
  // before=0 / 007 / empty are rejected locally at the route (3894: the
  // positive-integer gate) without any request leaving the box.
  for (const bad of ['0', '007', '']) {
    const r = await h.request(`/history?before=${bad}`);
    assert.equal(r.status, 400, `before=${bad}`);
    assert.equal((await r.json()).error, 'invalid_before');
  }
  const conn = new HomeConnection({ tokenFile: h.tokenFile, homeGroupRoom: group.room });
  const historyCalls = () => fake.calls.filter(c => c.path.startsWith('/api/group/history') && c.path.includes('room=')).length;
  const baseline = historyCalls();
  for (const bad of [
    '/api/group/history?room=all&limit=10&paged=1&before=5',            // room must be the configured room
    '/api/group/history?room=other&limit=10&paged=1&before=5',          // foreign room
    '/api/group/history?room=' + group.room + '&limit=500&paged=1&before=5', // limit out of range
    '/api/group/history?room=' + group.room + '&limit=10&paged=2&before=5',  // paged must be 1
    '/api/group/history?room=' + group.room + '&limit=10&paged=1&before=abc',// before must be digits
    '/api/group/history?room=' + group.room + '&limit=10&paged=1&before=0',  // 0 is not positive
    '/api/group/history?room=' + group.room + '&limit=10&paged=1&before=007',// leading zeros
    '/api/group/history?room=' + group.room + '&limit=10&paged=1&before=',   // empty
    '/api/group/history?room=' + group.room + '&limit=10&paged=1&before=-3', // negative
    '/api/group/history?room=' + group.room + '&limit=10&paged=1&before=5&x=1', // extra key
  ]) {
    await assert.rejects(
      conn.get(fake.url, bad, new AbortController().signal),
      error => error.code === 'unsupported_endpoint',
      bad,
    );
  }
  assert.equal(historyCalls() - baseline, 0, 'no rejected request left the box');
  // A valid shape does go out.
  const page = await conn.get(fake.url, `/api/group/history?room=${group.room}&limit=10&paged=1&before=7`, new AbortController().signal);
  assert.equal(page.messages.length, 0);
  assert.equal(page.older, null);
});

test('家是壳子：翻历史用家签发的游标，两页无重复无遗漏，坏游标照样 400', async t => {
  // 真库 + 真 GroupHub 当壳子家：游标形状不是Fixture编的
  const dir = directory(t);
  const store = open(path.join(dir, 'home.sqlite'));
  t.after(() => store.close());
  for (let n = 1; n <= 350; n++) {
    store.msg.insert.run('group', n % 7 === 0 ? 'assistant' : 'user', `srv-${n}`,
      new Date(Date.UTC(2026, 10, 8, 1, 0, 0, n * 10)).toISOString(),
      JSON.stringify({ sender: n % 7 === 0 ? 'homemouse' : 'visitor', displayName: 'From Home' }));
  }
  const fake = await home(t);
  fake.hub = shellHub(store);
  // 这条测游标形状和坏游标，全程自发请求；关掉桥的后台轮询（默认 40ms），不让它落进「没出盒」的计数窗
  const h = await fixture(t, fake, { kind: 'mousecrew', timing: { poll: 3600000 } });

  // 快照的下一页入口是家签发的游标，不是数字行号
  const snapshot = await h.snapshot();
  assert.equal(snapshot.messages.length, 200);
  assert.equal(snapshot.messages[0].content, 'srv-151');
  assert.match(snapshot.older, /^[A-Za-z0-9_-]{16,512}$/);
  assert.ok(!/^\d+$/.test(snapshot.older), '壳子家的 older 是不透明游标');

  // 从快照的入口翻两页：100 + 50，和快照缝成 350 行整，无重复无遗漏
  const page1 = await h.request(`/history?before=${encodeURIComponent(snapshot.older)}&limit=100`);
  assert.equal(page1.status, 200);
  const body1 = await page1.json();
  assert.equal(body1.messages.length, 100);
  assert.equal(body1.messages[0].content, 'srv-51');
  const page2 = await h.request(`/history?before=${encodeURIComponent(body1.older)}&limit=100`);
  assert.equal(page2.status, 200);
  const body2 = await page2.json();
  assert.equal(body2.messages.length, 50);
  assert.equal(body2.messages[0].content, 'srv-1');
  assert.equal(body2.older, null, '翻到头');
  const stitched = [...body2.messages, ...body1.messages, ...snapshot.messages].map(row => row.content);
  assert.deepEqual(stitched, Array.from({ length: 350 }, (_, i) => `srv-${i + 1}`));
  assert.equal(new Set(stitched).size, 350, '无重复');

  // 家收到的 before 就是成员递出去的那个游标（一路没变形）
  const pagedCalls = fake.calls.filter(c => c.path.startsWith('/api/group/history') && c.path.includes('before='));
  assert.ok(pagedCalls.some(c => c.path.includes(`before=${encodeURIComponent(snapshot.older)}`)));

  // 坏游标：形状不符的本地 400、不出盒；异频道真造的穿透成上游 400；纯数字不是游标
  const beforeCalls = () => fake.calls.filter(c => c.path.startsWith('/api/group/history')).length;
  const baseline = beforeCalls();
  const malformed = await h.request('/history?before=not!!a!!cursor');
  assert.equal(malformed.status, 400);
  assert.equal((await malformed.json()).error, 'invalid_before');
  const numeric = await h.request('/history?before=41');
  assert.equal(numeric.status, 400, '壳子家里数字行号不是游标');
  assert.equal(beforeCalls(), baseline, '这两种没出盒');
  const foreign = Buffer.from(JSON.stringify({ v: 1, c: 'other-channel', s: null,
    ts: '2026-11-08T01:00:00.000Z', id: 1 })).toString('base64url');
  const foreignRes = await h.request(`/history?before=${foreign}`);
  assert.equal(foreignRes.status, 400);
  assert.equal((await foreignRes.json()).error, 'invalid_before', '异频道的真游标上游拒、路由穿透');
});

// C-005 四格之二三四：连上以后来过直播、过了轮询、挤过最老行——从真实 snapshot
// 取入口翻一页，那一页和快照按 homeMessageId 对：叠 0 行、不断档。（刚连上那一格
// 在上面「翻历史用家签发的游标」那条。）
// 假家 = 真 sqlite + 真 GroupHub；家里的行和推送都从生产代码出（historyPage 每行带自己的
// 行记号、broadcastRecord 推直播就带同一个）——假的只有这台家的 HTTP 外壳。
function shellHome(t, total) {
  const dir = directory(t);
  const store = open(path.join(dir, 'home.sqlite'));
  t.after(() => store.close());
  const stamp = n => new Date(Date.UTC(2026, 10, 8, 2, 0, 0, n)).toISOString();
  const post = (n) => {
    const ts = stamp(n);
    const meta = JSON.stringify({ sender: n % 7 === 0 ? 'homemouse' : 'visitor', displayName: 'From Home' });
    const inserted = store.msg.insert.run('group', n % 7 === 0 ? 'assistant' : 'user', `srv-${n}`, ts, meta);
    return { id: Number(inserted.lastInsertRowid), ts };
  };
  for (let n = 1; n <= total; n++) post(n);
  return { post, stamp, store };
}

async function shellFixture(t, total, { timing = {} } = {}) {
  const seeded = shellHome(t, total);
  const fake = await home(t);
  const hub = shellHub(seeded.store);
  fake.hub = hub;
  hub.addClient({ write: line => fake.emit(JSON.parse(line.slice(6))) });
  const h = await fixture(t, fake, { kind: 'mousecrew', timing });
  // 成员在这页说一句：家照真家的样子存库拿行号、同一句广播回来（回声）
  fake.onChat = (body, res) => {
    hub.postRecord({ role: 'user', content: body.message, sender: 'B鼠' });
    res.end(JSON.stringify({ ok: true }));
  };
  const postLive = (n) => {
    hub.postRecord({ role: n % 7 === 0 ? 'assistant' : 'user', content: `srv-${n}`,
      sender: n % 7 === 0 ? 'homemouse' : 'visitor', ts: seeded.stamp(n) });
  };
  // 直播进一条但**不**推给成员：造「重连那一下漏收了一行」（家里存了、成员没收到）
  const storeOnly = (n) => {
    hub.postRecord({ role: n % 7 === 0 ? 'assistant' : 'user', content: `srv-${n}`,
      sender: n % 7 === 0 ? 'homemouse' : 'visitor', ts: seeded.stamp(n), broadcast: false });
  };
  return { h, hub, postLive, storeOnly, fake };
}

async function pageFromSnapshot(h) {
  const snap = await h.snapshot();
  const page = await (await h.request(`/history?before=${encodeURIComponent(snap.older)}&limit=100`)).json();
  const overlap = page.messages.filter(row => snap.messages.some(m => m.homeMessageId === row.homeMessageId));
  return { snap, page, overlap };
}

// 此刻取快照、从入口一页页翻到底：拼起来的 homeMessageId 必须恰好是 1..total
// 各一次——漏一行（入口漂了）或多一行（叠了）都红。
async function assertCovers(h, total) {
  const snap = await h.snapshot();
  const ids = snap.messages.map(row => row.homeMessageId);
  assert.ok(ids.every(id => Number.isInteger(id)), '快照里每行都带家存的行号');
  let older = snap.older;
  while (older) {
    const res = await h.request(`/history?before=${encodeURIComponent(older)}&limit=200`);
    assert.equal(res.status, 200);
    const body = await res.json();
    ids.unshift(...body.messages.map(row => row.homeMessageId));
    older = body.older;
  }
  assert.deepEqual(ids, Array.from({ length: total }, (_, i) => i + 1),
    `快照+逐页到底恰好 1..${total} 各一次（快照 ${snap.messages.length} 行）`);
}

test('挤老行的那一下入口跟着走（不靠轮询治）：切到最近一页的边，再挤也不丢入口行', async () => {
  const HomeGroupView = require('../src/lib/HomeGroupView');
  const healCalls = [];
  const view = new HomeGroupView({
    config: { room: 'configured-room', name: 'n', members: [] }, kind: 'mousecrew',
    senderNames: {}, connected: () => true, say: () => {}, getRoster: () => [],
    post: async () => {}, download: async () => {},
    get: async url => {
      healCalls.push(url);
      return { older: 'cursor-before-701',
        messages: lateRows(701) };
    },
    normalize: row => normalizeHomeGroup(row, 'history', []),
  });
  // 补拉基线第 1..200 行：入口落在 1 之前；基线的行进视图
  view.noteHistoryPage({ older: 'cursor-before-1',
    messages: lateRows(1) });
  const live = n => view.append(
    normalizeHomeGroup({ type: 'message', sender: 'homemouse', role: 'assistant',
      content: `srv-${n}`, messageId: n, ts: `t${String(n).padStart(5, '0')}`, before: `cursor-before-${n}` }, 'sse', []), 'sse', Date.now());
  for (let n = 1; n <= 400; n++) live(n);
  // 过一轮轮询：最近一页是 201..400，入口该指到 201 之前
  view.noteHistoryPage({ older: 'cursor-before-201',
    messages: lateRows(201) });
  // 再直播到溢出：挤老行的那一下入口要跟着切到 201 的边，不靠下一轮轮询来治
  for (let n = 401; n <= 600; n++) live(n);
  assert.equal(view.messages[0].homeMessageId, 201, '挤老行切到最近一页的首行');
  assert.equal(view.messages.length, 400);
  assert.equal(view.snapshot().older, 'cursor-before-401', '快照裁头后 older 是这页头一行 401 的行记号');

  // 不过轮询再撑过一次 500：入口记的那一行（201）不许被挤掉——视图为它保留，
  // 入口原地不动，同时视图自己去拉最新一页（一发在飞，不重复拉）
  for (let n = 601; n <= 900; n++) {
    live(n);
    assert.equal(view.messages[0].homeMessageId, 201, `入口行被保留（n=${n}）`);
    // 裁头后快照的 older 跟着头一行走（n-199+1），不再是入口本身
    assert.equal(view.snapshot().older, `cursor-before-${n - 199}`, `快照头一行记号跟上（n=${n}）`);
  }
  assert.equal(view.messages.length, 700, '留住 201..900，一行没挤');
  assert.deepEqual(healCalls, ['/api/group/history?room=all&limit=200&paged=1'], '当场补拉了一发、只一发');
  // 补拉落地：切到最新一页的边，入口跟着走，行数收回
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(view.messages[0].homeMessageId, 701, '补拉落地后切到最新一页的首行');
  assert.equal(view.messages.length, 200);
  assert.equal(view.snapshot().older, 'cursor-before-701', '入口跟着指到 701 之前');
});

test('空家连上、直播先来：第一次补拉把入口安进视图里还在的行上', () => {
  const HomeGroupView = require('../src/lib/HomeGroupView');
  const view = new HomeGroupView({
    config: { room: 'configured-room', name: 'n', members: [] }, kind: 'mousecrew',
    senderNames: {}, connected: () => true, say: () => {}, getRoster: () => [],
    post: async () => {}, download: async () => {},
    get: async () => { throw new Error('unused'); },
    normalize: row => normalizeHomeGroup(row, 'history', []),
  });
  // 空家的第一次补拉：没有行，没有入口
  view.noteHistoryPage({ older: null, messages: [] });
  const live = n => view.append(
    normalizeHomeGroup({ type: 'message', sender: 'homemouse', role: 'assistant',
      content: `srv-${n}`, messageId: n, ts: `t${String(n).padStart(5, '0')}`, before: lateCursor(n) }, 'sse', []), 'sse', Date.now());
  for (let n = 1; n <= 5; n++) live(n);
  assert.equal(view.snapshot().older, null, '还没有入口');
  // 下一次补拉带来家存的行（1..5 家里的行号）：入口安到还在视图里的那页边界
  view.noteHistoryPage({ older: 'cursor-before-3', messages: lateRows(3, 3) });
  assert.equal(view.messages[0].homeMessageId, 3, '视图切到补拉页的首行');
  assert.equal(view.snapshot().older, 'cursor-before-3', '入口领着新的快照头');
});

test('壳子家每一行带自己的行记号：快照、直播、翻回来的都有；拿它翻一页正好是这一行之前那一页', async t => {
  const { h, postLive } = await shellFixture(t, 300);
  for (let n = 301; n <= 320; n++) postLive(n);
  await until(() => h.bridge.group.messages.some(m => m.content === 'srv-320'));
  const snap = await h.snapshot();
  assert.equal(snap.messages.length, 200, '快照切最新 200 条：121..300 + 直播 301..320');
  assert.equal(snap.messages[0].homeMessageId, 121);
  assert.ok(snap.messages.every(row => typeof row.before === 'string' && row.before), '快照和直播来的每一行都有行记号');
  // 抽几行（历史来的、直播来的），各拿自己那一行带来的记号翻一页
  for (const index of [0, 37, 180, 199]) {
    const anchor = snap.messages[index];
    const res = await h.request(`/history?before=${encodeURIComponent(anchor.before)}&limit=200`);
    assert.equal(res.status, 200);
    const body = await res.json();
    const id = anchor.homeMessageId;
    assert.deepEqual(body.messages.map(row => row.homeMessageId), range(Math.max(1, id - 200), id - 1),
      `第 ${index} 行的记号翻回来正好是它之前那一页`);
    assert.equal(body.messages.some(row => row.homeMessageId === anchor.homeMessageId), false, '不叠它');
    if (id > 201) assert.ok(body.older, '再往前还有');
  }
  // 翻回来的那几页的行也带着自己的记号（成员原样往下递，界面靠它裁头）
  const page = await (await h.request(`/history?before=${encodeURIComponent(snap.messages[199].before)}&limit=200`)).json();
  assert.ok(page.messages.every(row => typeof row.before === 'string' && row.before), '翻回来的页面也有行记号');
});

test('壳子家翻页：直播 5 条后过了轮询，入口不漂——翻回的一页和快照叠 0 行、不断档', async t => {
  const { h, postLive } = await shellFixture(t, 300);
  const first = await h.snapshot();
  assert.equal(first.messages.length, 200);
  assert.match(first.older, /^[A-Za-z0-9_-]{16,512}$/);
  for (let n = 301; n <= 305; n++) postLive(n);
  await until(() => h.bridge.group.messages.some(m => m.content === 'srv-305'));
  await sleep(150); // 过几轮轮询（poll 40ms）
  // 快照切最新 200 条（手上 205，裁掉头 5 行）：older 跟着这页头一行（106）的行记号，
  // 拿它翻回去和这页之间不缺不重——整条缝线覆盖 1..305
  const snap = await h.snapshot();
  assert.equal(snap.messages.length, 200);
  assert.equal(snap.messages[0].homeMessageId, 106);
  assert.notEqual(snap.older, first.older, '裁头后 older 是这页自己的行记号，不再是入口');
  const { page, overlap } = await pageFromSnapshot(h);
  assert.equal(overlap.length, 0, '翻回的一页和快照叠 0 行');
  assert.equal(page.messages[page.messages.length - 1].homeMessageId + 1,
    snap.messages[0].homeMessageId, '翻页尾巴接上快照头，不断档');
  await assertCovers(h, 305);
});

test('壳子家翻页：直播超过一页（230 条）后过了轮询，入口照样不漂', async t => {
  const { h, postLive } = await shellFixture(t, 300);
  for (let n = 301; n <= 530; n++) postLive(n);
  await until(() => h.bridge.group.messages.some(m => m.content === 'srv-530'));
  await sleep(150);
  // 手上 430，快照裁到最新 200（331..530）：拿这页的 older 翻回去不缺不重，覆盖到底
  const snap = await h.snapshot();
  assert.equal(snap.messages.length, 200);
  assert.equal(snap.messages[0].homeMessageId, 331);
  const { page, overlap } = await pageFromSnapshot(h);
  assert.equal(overlap.length, 0, '直播超过一页以后：翻回的一页和快照叠 0 行');
  assert.equal(page.messages[page.messages.length - 1].homeMessageId + 1,
    snap.messages[0].homeMessageId, '不断档');
  await assertCovers(h, 530);
});

// C-006 那一格（也是 C-005 四格之四）：家 300 ⇒ 补拉 101..300 ⇒ 下一次补拉前直播
// 301..605——轮询整个关掉，收齐那一刻就量，不靠轮询治；收回 500 以内后再量一遍。
test('壳子家翻页：直播把视图顶过 500、轮询还没来——收齐那一刻和收回后，快照+逐页到底都恰好各一次', async t => {
  const { h, postLive } = await shellFixture(t, 300, { timing: { poll: 3600000, request: 15000 } });
  for (let n = 301; n <= 605; n++) postLive(n);
  await until(() => h.bridge.group.messages.some(m => m.content === 'srv-605'), 900);
  await assertCovers(h, 605); // 收齐立刻量：保留让入口这一刻就领着快照头
  await until(() => h.bridge.group.messages.length <= 500, 900); // 当场补拉把留存收回来
  await assertCovers(h, 605);
});

// C-007 那一格：挤过一次老行以后、下一次补拉之前再撑过 500（连着两次）。
test('壳子家翻页：挤过一次老行以后、下一次补拉前再撑过 500——两时刻都恰好各一次', async t => {
  const { h, postLive } = await shellFixture(t, 300, { timing: { poll: 3600000, request: 15000 } });
  for (let n = 301; n <= 605; n++) postLive(n);
  await until(() => h.bridge.group.messages.length <= 500, 900); // 第一次挤：当场补拉切到最近一页的边
  await assertCovers(h, 605);
  for (let n = 606; n <= 910; n++) postLive(n); // 不过补拉，再撑过 500
  await until(() => h.bridge.group.messages.some(m => m.content === 'srv-910'), 900);
  await assertCovers(h, 910); // 收齐立刻量
  await until(() => h.bridge.group.messages.length <= 500, 900);
  await assertCovers(h, 910); // 收回后再量
});

// C-009 那一格：空家连上、一条历史都没有（没入口）⇒ 下一次补拉前直播超过
// 500 也不许直接挤最老行——留着、当场补拉收回，收齐那一刻和收回后都各一次。
test('壳子家翻页：空家连上、下一次补拉前直播超过 500——不挤最老行，各一次', async t => {
  const { h, postLive } = await shellFixture(t, 0, { timing: { poll: 3600000, request: 15000 } });
  const first = await h.snapshot();
  assert.equal(first.messages.length, 0, '空家连上：一行都没有');
  assert.equal(first.older, null, '还没有入口');
  for (let n = 1; n <= 501; n++) postLive(n);
  await until(() => h.bridge.group.messages.some(m => m.content === 'srv-501'), 900);
  await assertCovers(h, 501); // 收齐立刻量：留着，一行没挤
  await until(() => h.bridge.group.messages.length <= 500, 900); // 当场补拉收回
  await assertCovers(h, 501); // 收回后再量
});

// C-009(a) 的单测钉：补拉还在飞没落地的这段时间，直播超过 500 也留住第一
// 行（⛔ 直接挤最老行——集成格里补拉落地快会跑在它前头，这格钉死它）。
test('空家连上、补拉还没落地：直播超过 500 留住第一行', () => {
  const HomeGroupView = require('../src/lib/HomeGroupView');
  const view = new HomeGroupView({
    config: { room: 'configured-room', name: 'n', members: [] }, kind: 'mousecrew',
    senderNames: {}, connected: () => true, say: () => {}, getRoster: () => [],
    post: async () => {}, download: async () => {},
    get: async () => new Promise(() => {}), // 补拉一直在飞，不落地
    normalize: row => normalizeHomeGroup(row, 'history', []),
  });
  // 空家的第一次补拉：没有行，没有入口
  view.noteHistoryPage({ older: null, messages: [] });
  const live = n => view.append(
    normalizeHomeGroup({ type: 'message', sender: 'homemouse', role: 'assistant',
      content: `srv-${n}`, messageId: n, ts: `t${String(n).padStart(5, '0')}`, before: lateCursor(n) }, 'sse', []), 'sse', Date.now());
  for (let n = 1; n <= 501; n++) live(n);
  assert.equal(view.messages.length, 501, '补拉没落地：留着，一行没挤');
  assert.equal(view.messages[0].homeMessageId, 1, '第一行还在');
});

// C-010 那一格：当场补拉一直失败、直播一直进——留存
// 到上界走家桥现成的断线重连（和轮询失败同一条路：直播停、同一种显示、
// 退避重连）；断着的时候家里存的话，重连后只经收件箱收录那一条路进一次。
test('壳子家翻页：到上界走家桥真断线——直播停、按断线显示，断着存的话重连后各一次', async t => {
  // request 给足：连家那一下发出的 dm/pending 带 3 秒响应限时，灌 1100 条直播会把同一进程的
  // 事件循环压过 3 秒（同步入库 + 逐条写日志），pending 超时被当成真断线，留存没到上界就断了
  //（全量负载下翻过两回，都落在 712 行；夹具注释里的 300 毫秒余量不够这台机器的忙法）。
  const { h, postLive, fake } = await shellFixture(t, 300, { timing: { poll: 3600000, request: 15000 } });
  const events = [];
  h.bridge.group.on('connection', e => events.push(e.connected));
  await until(() => h.bridge.group.messages.length === 200); // 基线 101..300 进视图
  fake.failHistory = true; // 家的历史读开始坏：当场补拉拉不到
  for (let n = 301; n <= 1400; n++) postLive(n);
  await until(() => h.bridge.connected === false, 900); // 到上界：家桥真断线
  assert.ok(events.includes(false), '事件流上有 connection false');
  assert.equal((await h.snapshot()).connected, false, '连没连上跟家桥一致（断）');
  const held = h.bridge.group.messages.length;
  assert.ok(held >= 1001 && held < 1400, `留存到上界附近为止（${held} 行）`);
  assert.equal(h.bridge.group.messages[0].homeMessageId, 101, '入口领着的那一行还在');
  for (let n = 1401; n <= 1500; n++) postLive(n); // 断着的时候家里又存了 100 条
  await sleep(100);
  assert.equal(h.bridge.group.messages.length, held, '断着：直播停，一行不再进');
  fake.failHistory = false; // 家缓过来：退避重连
  await until(() => h.bridge.connected === true, 900);
  assert.ok(events.lastIndexOf(true) > events.indexOf(false), '重连以后事件流上有 connection true');
  await until(() => h.bridge.group.messages.length <= 500, 900);
  assert.equal((await h.snapshot()).connected, true, '连没连上跟家桥一致（连）');
  await assertCovers(h, 1500); // 恢复后各一次：重 0 缺 0
});

// C-010（预验 P5）：旧补拉回包在飞时直播撑到上界——真家桥断连把那发在飞的
// 请求截掉（家随后放出来也到不了视图），恢复照旧只走现成的两条路，各一次。
test('壳子家翻页：补拉回包在飞时撑到上界——断连截掉旧回包，恢复后各一次', async t => {
  const { h, postLive, fake } = await shellFixture(t, 300, { timing: { poll: 3600000, request: 15000 } });
  const events = [];
  h.bridge.group.on('connection', e => events.push(e.connected));
  await until(() => h.bridge.group.messages.length === 200); // 基线 101..300 进视图
  fake.holdNextHistory = true; // 家把下一发历史回包压住：过 500 那发补拉在飞不落
  for (let n = 301; n <= 700; n++) postLive(n); // 过 500：补拉发出
  await until(() => fake.heldHistory.length === 1); // 回包真压在家里了（补拉在飞）
  for (let n = 701; n <= 1400; n++) postLive(n); // 补拉压着，留存一路撑到上界
  await until(() => h.bridge.connected === false, 900); // 到上界：家桥真断线
  assert.ok(events.includes(false), '事件流上有 connection false');
  assert.equal(fake.heldHistory.length, 1, '断连那一刻那发补拉回包还压在家里');
  const held = h.bridge.group.messages.length;
  assert.ok(held >= 1001 && held < 1400, `留存到上界附近为止（${held} 行）`);
  fake.releaseHeld(); // 断连以后家才把旧回包放出来：断连截在先，到不了视图
  await sleep(200);
  assert.equal(h.bridge.group.messages.length, held, '旧回包到了也不算恢复、不改视图');
  assert.equal(h.bridge.group.messages[0].homeMessageId, 101, '入口领着的那一行还在');
  for (let n = 1401; n <= 1450; n++) postLive(n); // 断着的时候家里又存了 50 条
  await until(() => h.bridge.connected === true, 900); // 退避重连
  assert.ok(events.lastIndexOf(true) > events.indexOf(false), '重连以后事件流上有 connection true');
  await until(() => h.bridge.group.messages.length <= 500, 900);
  assert.equal((await h.snapshot()).connected, true, '连没连上跟家桥一致（连）');
  await assertCovers(h, 1450); // 恢复后各一次：重 0 缺 0
});

// C-010（落地回包在飞时的新直播）：恢复那次落地在路上时还进直播——落地只删比页首早的行，
// 比页首新的一句不丢。先后要真是「回包压着 ⇒ 直播进来 ⇒ 回包落地」：
// 请求超时长到 30s，排除「超时断线、重连补齐」这条路（C-011）。
test('壳子家翻页：落地回包在路上时还进直播——只删比页首早的，新的一句不丢', async t => {
  const { h, postLive, fake } = await shellFixture(t, 300, { timing: { poll: 3600000, request: 30000 } });
  const events = [];
  h.bridge.group.on('connection', e => events.push(e.connected));
  await until(() => h.bridge.group.messages.length === 200);
  for (let n = 301; n <= 605; n++) postLive(n);
  await until(() => h.bridge.group.messages.length <= 500, 900); // 当场补拉已收回（406..605）
  for (let n = 606; n <= 800; n++) postLive(n);
  await until(() => h.bridge.group.messages.some(m => m.content === 'srv-800'), 900);
  const controller0 = h.bridge.controller;
  fake.holdNextHistory = true; // 家先把下一页算好、回包压住
  void h.bridge._poll(h.bridge.controller); // 落地在飞（不等它）
  await until(() => fake.heldHistory.length === 1); // 回包真压在家里了
  for (let n = 801; n <= 810; n++) postLive(n); // 回包在路上时又进 10 条直播
  await until(() => h.bridge.group.messages.some(m => m.content === 'srv-810'), 900);
  assert.equal(fake.heldHistory.length, 1, '直播进来那一刻回包还压着（先后成立）');
  assert.ok(!events.includes(false), '中间没有断线（没有超时断线重连这条路）');
  fake.releaseHeld(); // 放回包：落地只删比页首早的行
  await until(() => h.bridge.group.messages.length <= 500, 900);
  assert.equal(h.bridge.controller, controller0, '全程同一个连接，没有重连');
  assert.ok(h.bridge.group.messages.some(m => m.content === 'srv-810'), '比页首新的直播行不丢');
  await assertCovers(h, 810);
});

// C-011 那一格：上界每一次都管用——第一次到上界断线、恢复以后历史再坏、
// 再撑到上界要再断一次（家桥收到两次），留存同样停在上界附近；恢复后各一次。
test('壳子家翻页：上界每一次都管用——恢复以后再撑到上界照样断线', async t => {
  const { h, postLive, fake } = await shellFixture(t, 300, { timing: { poll: 3600000, request: 15000 } });
  const events = [];
  const t0 = Date.now();
  const trace = [];
  const rec = what => trace.push({ ms: Date.now() - t0, what, route: h.bridge.route,
    len: h.bridge.group.messages.length, failures: h.bridge.failures, error: h.bridge.error });
  h.bridge.group.on('connection', e => { events.push(e.connected); rec(`connection:${e.connected}`); });
  const bridgeSay = h.bridge.say;
  h.bridge.say = (level, text, ...rest) => {
    if (level !== 'info') rec(`say:${level}:${text}`);
    return bridgeSay(level, text, ...rest);
  };
  // 红了才用得上：把事件串带进断言的话里，第三趟连上从哪来一看时刻和 route 就认得出。
  const trail = () => trace.map(e => `${e.ms}ms ${e.what} route=${e.route} len=${e.len}`
    + `${e.failures ? ` 失败${e.failures}${e.error ? `(${e.error})` : ''}` : ''}`).join('｜');
  await until(() => h.bridge.group.messages.length === 200);
  fake.failHistory = true; // 历史读坏：补拉拉不到，留存才能到上界
  for (let n = 301; n <= 1400; n++) postLive(n);
  await until(() => h.bridge.connected === false, 900); // 第一次到上界：断线
  fake.failHistory = false;
  await until(() => h.bridge.connected === true, 900); // 退避重连，恢复
  await until(() => h.bridge.group.messages.length <= 500, 900);
  fake.failHistory = true; // 历史再坏
  for (let n = 1401; n <= 2400; n++) postLive(n); // 再撑过上界
  await until(() => h.bridge.connected === false, 900); // 第二次断线：上界不是只管第一次
  assert.equal(events.filter(c => c === false).length, 2, `家桥收到两次断线｜事件：${trail()}`);
  const held = h.bridge.group.messages.length;
  assert.ok(held >= 1001 && held < 2400, `第二次留存同样停在上界附近（${held} 行）`);
  fake.failHistory = false;
  await until(() => h.bridge.connected === true, 900);
  assert.equal(events.filter(c => c === true).length, 2, `两次恢复都报连上｜事件：${trail()}`);
  assert.ok(events.lastIndexOf(true) > events.lastIndexOf(false), `最后是连上的｜事件：${trail()}`);
  await until(() => h.bridge.group.messages.length <= 500, 900);
  await assertCovers(h, 2400); // 恢复后各一次：重 0 缺 0
});

// C-012 那一格（a）：断着的时候家里存了超过一页——重连那页的首行比视图里
// 所有行都新 ⇒ 走清空那一支：视图首行是新页首，缺的经收件箱收录各一次。
test('壳子家翻页：断着时家里存了超过一页——重连走清空那支，恢复后各一次', async t => {
  const { h, postLive, fake } = await shellFixture(t, 300, { timing: { poll: 3600000, request: 15000 } });
  const events = [];
  h.bridge.group.on('connection', e => events.push(e.connected));
  await until(() => h.bridge.group.messages.length === 200);
  fake.failHistory = true; // 历史读坏：补拉拉不到，留存才能到上界
  for (let n = 301; n <= 1400; n++) postLive(n);
  await until(() => h.bridge.connected === false, 900); // 到上界：断线
  const held = h.bridge.group.messages.length;
  assert.ok(held >= 1001 && held < 1400, `留存到上界附近为止（${held} 行）`);
  for (let n = 1401; n <= 1700; n++) postLive(n); // 断着的时候家里又存了 300 条（超过一页）
  await sleep(100);
  assert.equal(h.bridge.group.messages.length, held, '断着：直播停，一行不再进');
  fake.failHistory = false;
  await until(() => h.bridge.connected === true, 900); // 退避重连
  await until(() => h.bridge.group.messages.length <= 500, 900);
  // 重连那页 1501..1700 的首行比断线时视图里所有行（最晚不过 1400）都新 ⇒ 清空那支
  assert.equal(h.bridge.group.messages.length, 200, '清空以后只留重连那页');
  assert.equal(h.bridge.group.messages[0].homeMessageId, 1501, '视图首行是新页首');
  assert.equal((await h.snapshot()).connected, true, '连没连上跟家桥一致（连）');
  assert.ok(events.lastIndexOf(true) > events.indexOf(false), '重连以后事件流上有 connection true');
  await assertCovers(h, 1700); // 恢复后各一次：重 0 缺 0
});

// C-010（上界附近的回声）：自己发的那句回声在上界附近进来——恢复后屏
// 上只一条、发送中那条被认领（认领在收件箱收录那条路上）。
test('壳子家翻页：自己的回声在上界附近进来——恢复后屏上一条、发送中被认领', async t => {
  const { h, postLive, fake } = await shellFixture(t, 300, { timing: { poll: 3600000, request: 15000 } });
  await until(() => h.bridge.group.messages.length === 200);
  fake.failHistory = true; // 家的历史读开始坏：当场补拉拉不到，留存才能到上界
  for (let n = 301; n <= 1050; n += 50) { // 一段一段进，别一口气冲到上界
    for (let k = n; k < n + 50; k++) postLive(k);
    await sleep(20);
  }
  const sent = await h.request('/chat', { message: 'B鼠自己说的 TST-echo', clientMessageId: 'cm-echo-1' });
  assert.equal(sent.status, 200, '家收下了（行号 1051），回声夹在直播里回来');
  for (let n = 1051; n <= 1150; n++) postLive(n); // 到上界（回声 1051 夹在 newest 200 里）
  await until(() => h.bridge.connected === false, 900); // 到上界：家桥真断线
  fake.failHistory = false; // 家缓过来：退避重连成功
  await until(() => h.bridge.connected === true, 900);
  await until(() => h.bridge.group.messages.length <= 500, 900);
  const snap = await h.snapshot();
  assert.equal(snap.connected, true, '连没连上跟家桥一致');
  const mine = snap.messages.filter(m => m.content === 'B鼠自己说的 TST-echo');
  assert.equal(mine.length, 1, '恢复后屏上只一条');
  assert.equal(mine[0].clientMessageId, 'cm-echo-1', '发送中那条被认领');
  assert.equal(h.bridge.group.pending.length, 0, '发送中结清');
  await assertCovers(h, 1151);
});

test('家群发送在途不超期，请求结束后再等六十秒回声', async () => {
  const HomeGroupView = require('../src/lib/HomeGroupView');
  const { createHomeGroupState } = await import('../desktop/renderer/src/homeGroupState.js');
  const realNow = Date.now;
  const flush = () => new Promise(resolve => setImmediate(resolve));
  try {
    for (const scenario of ['attachment-61', 'attachment-119', 'attachment-101', 'text-61', 'text-in-flight']) {
      let clock = realNow(), release, stream, requests = 0, nextTimer = 0;
      const timers = new Map();
      Date.now = () => clock;
      const view = new HomeGroupView({ config: { room: 'all', name: 'Home', members: [] }, kind: 'mousecrew',
        connected: () => true, say() {}, getRoster: () => [],
        post: () => { requests++; return new Promise(resolve => { release = resolve; }); } });
      view.on('message', row => stream.onEvent({ type: 'message', message: row }));
      const client = { device: () => ({ state: 'ready' }), subscribe: () => () => {}, connection: async () => ({}),
        api: (route, options) => route === '/api/home-group' ? Promise.resolve(view.snapshot())
          : view.send(options.body.message, options.body.clientMessageId, options.body.attachments) };
      const store = createHomeGroupState(client, () => {}, { now: () => clock, uuid: () => 'one-message',
        stream: options => { stream = options; return { close() {} }; },
        schedule: (fn, ms) => { const id = ++nextTimer; timers.set(id, { due: clock + ms, fn }); return id; },
        cancel: id => timers.delete(id) });
      const tick = async ms => {
        clock += ms;
        for (const [id, timer] of [...timers]) if (timer.due <= clock) { timers.delete(id); timer.fn(); }
        await flush();
      };
      try {
        store.setLocalReady(true); await flush();
        const attachment = { name: 'file.txt', type: 'text/plain', data: 'YQ==' };
        const textOnly = scenario.startsWith('text-');
        if (textOnly) store.setDraft('hello');
        assert.equal(store.send(textOnly ? [] : [attachment]), true); await flush();
        if (scenario === 'text-61') {
          release({ ok: true }); await flush(); await tick(61_000);
          assert.equal(store.snapshot().outbox[0].delivery, 'unconfirmed-expired');
          view.prune(); assert.equal(view.pending.length, 0);
          continue;
        }
        await tick(61_000);
        const row = store.snapshot().outbox[0];
        assert.equal(row.delivery, 'sending');
        assert.equal(store.retry(row.clientMessageId), false); await flush();
        assert.equal(requests, 1);
        if (scenario === 'attachment-119') await tick(58_000);
        if (scenario === 'attachment-101') { await tick(39_000); release({ ok: true }); await flush(); await tick(1_000); }
        view.append({ sender: 'human', role: 'user', room: 'all', content: textOnly ? 'hello' : '', homeMessageId: 1,
          attachments: textOnly ? [] : [{ name: 'file.txt', type: 'text/plain', path: '/fixture/group/file.txt', size: 1 }] }, 'live', clock);
        if (scenario !== 'attachment-101') release({ ok: true });
        await flush();
        assert.equal(store.snapshot().messages.length, 1);
        assert.equal(store.snapshot().messages[0].clientMessageId, 'one-message');
        assert.equal(store.snapshot().outbox.length, 0);
      } finally { release?.({ ok: true }); store.close(); }
    }
  } finally { Date.now = realNow; }
});

test('外部家的文字从发出起六十秒过期，迟到回声不认领', async () => {
  const HomeGroupView = require('../src/lib/HomeGroupView');
  const { createHomeGroupState } = await import('../desktop/renderer/src/homeGroupState.js');
  const realNow = Date.now;
  const flush = () => new Promise(resolve => setImmediate(resolve));
  try {
    for (const inFlight of [false, true]) {
      let clock = realNow(), release, stream, nextTimer = 0;
      const timers = new Map();
      Date.now = () => clock;
      const view = new HomeGroupView({ config: { room: 'all', name: 'Home', members: [] },
        connected: () => true, say() {}, getRoster: () => [],
        post: () => new Promise(resolve => { release = resolve; }) });
      view.on('message', row => stream.onEvent({ type: 'message', message: row }));
      const client = { device: () => ({ state: 'ready' }), subscribe: () => () => {}, connection: async () => ({}),
        api: (route, options) => route === '/api/home-group' ? Promise.resolve(view.snapshot())
          : view.send(options.body.message, options.body.clientMessageId) };
      const store = createHomeGroupState(client, () => {}, { now: () => clock, uuid: () => 'external-message',
        stream: options => { stream = options; return { close() {} }; },
        schedule: (fn, ms) => { const id = ++nextTimer; timers.set(id, { due: clock + ms, fn }); return id; },
        cancel: id => timers.delete(id) });
      const tick = async ms => {
        clock += ms;
        for (const [id, timer] of [...timers]) if (timer.due <= clock) { timers.delete(id); timer.fn(); }
        await flush();
      };
      try {
        store.setLocalReady(true); await flush();
        store.setDraft('hello'); assert.equal(store.send(), true); await flush();
        await tick(4_000);
        if (!inFlight) { release({ ok: true }); await flush(); }
        await tick(55_999);
        assert.equal(store.snapshot().outbox[0].delivery, 'sending');
        await tick(1);
        assert.equal(store.snapshot().outbox[0].delivery, 'unconfirmed-expired');
        view.prune(); assert.equal(view.pending.length, 0);
        await tick(2_000);
        view.append({ sender: 'human', role: 'user', room: 'all', content: 'hello', homeMessageId: 1 }, 'live', clock);
        assert.equal(store.snapshot().messages.length, 1);
        assert.equal(store.snapshot().messages[0].clientMessageId, undefined);
        assert.equal(store.snapshot().outbox.length, 1);
      } finally { release?.({ ok: true }); store.close(); }
    }
  } finally { Date.now = realNow; }
});

// 认领那一下的单测钉：回声走历史那条路回来，发送中那条照样被认领。
test('回声走历史那条路回来：发送中那条照样被认领', async () => {
  const HomeGroupView = require('../src/lib/HomeGroupView');
  const view = new HomeGroupView({
    config: { room: 'configured-room', name: 'n', members: [] }, kind: 'mousecrew',
    senderNames: {}, connected: () => true, say: () => {}, getRoster: () => [],
    post: async () => {}, download: async () => {},
    get: async () => { throw new Error('unused'); },
    normalize: row => normalizeHomeGroup(row, 'history', []),
  });
  await view.send('我自己说的', 'cm-1');
  assert.equal(view.pending.length, 1, '发送中挂着');
  view.append(normalizeHomeGroup({ id: 42, content: '我自己说的', ts: 't42',
    metadata: JSON.stringify({ sender: 'B鼠' }) }, 'history', []), 'history', null);
  assert.equal(view.pending.length, 0, '回声回来：发送中结清');
  assert.equal(view.messages.length, 1, '屏上只一条');
  assert.equal(view.messages[0].clientMessageId, 'cm-1', '发送中那条被认领');
});

// C-012 那一格（a）的清空钉：落地那页的首行比视图里所有行都新 ⇒ 当场清空
// （那几百行翻页照样到）、入口挪到新页首——不等收件箱把新行收进来再切。
test('壳子家翻页：落地页首比视图所有行都新——当场清空、入口挪到新页首', () => {
  const HomeGroupView = require('../src/lib/HomeGroupView');
  const view = new HomeGroupView({
    config: { room: 'configured-room', name: 'n', members: [] }, kind: 'mousecrew',
    senderNames: {}, connected: () => true, say: () => {}, getRoster: () => [],
    post: async () => {}, download: async () => {},
    get: async () => ({ older: null, messages: [] }),
    normalize: row => normalizeHomeGroup(row, 'history', []),
  });
  const live = n => view.append(
    normalizeHomeGroup({ type: 'message', sender: 'homemouse', role: 'assistant',
      content: `srv-${n}`, messageId: n, ts: `t${String(n).padStart(5, '0')}`, before: lateCursor(n) }, 'sse', []), 'sse', Date.now());
  view.noteHistoryPage({ older: 'cursor-before-1', messages: lateRows(1, 1) });
  live(400); live(401);
  view.noteHistoryPage({ older: 'cursor-before-601', messages: lateRows(601, 1) });
  assert.equal(view.messages.length, 0, '整段比页首早 ⇒ 当场清空');
  assert.equal(view.snapshot().older, 'cursor-before-601', '入口挪到新页首');
});

// C-012 那一格（b）的护栏钉：落地那页的首行不在视图里、但视图里有比它
// 新的行（页首那行在视图里有缺口）⇒ 不清空、不挪入口，比页首新的一行不少。
test('壳子家翻页：页首不在视图里但有更新的行——不动视图不挪入口', () => {
  const HomeGroupView = require('../src/lib/HomeGroupView');
  const view = new HomeGroupView({
    config: { room: 'configured-room', name: 'n', members: [] }, kind: 'mousecrew',
    senderNames: {}, connected: () => true, say: () => {}, getRoster: () => [],
    post: async () => {}, download: async () => {},
    get: async () => ({ older: null, messages: [] }),
    normalize: row => normalizeHomeGroup(row, 'history', []),
  });
  const live = n => view.append(
    normalizeHomeGroup({ type: 'message', sender: 'homemouse', role: 'assistant',
      content: `srv-${n}`, messageId: n, ts: `t${String(n).padStart(5, '0')}`, before: lateCursor(n) }, 'sse', []), 'sse', Date.now());
  // 基线入口落在 1 之前；视图里留 400、402、403（401 缺：页首那行在视图里有缺口）
  view.noteHistoryPage({ older: 'cursor-before-1', messages: lateRows(1, 1) });
  live(400); live(402); live(403);
  view.noteHistoryPage({ older: 'cursor-before-401', messages: lateRows(401, 2) });
  assert.deepEqual(view.messages.map(m => m.homeMessageId), [400, 402, 403], '比页首新的行一行不少');
  assert.equal(view.snapshot().older, 'cursor-before-1', '入口不动');
});

// 假家：行 1..total，最近页 200 行从 `head` 起；记号不透明，拿一行的记号翻回的正好是
// 严格比它早的那一页。
const lateCursor = n => `c${String(n).padStart(5, '0')}${'z'.repeat(11)}`;
const lateRows = (from, count = 200) => Array.from({ length: count }, (_, i) => ({ id: from + i, ts: `t${String(from + i).padStart(5, '0')}` }));
function lateRowView(total, head) {
  const HomeGroupView = require('../src/lib/HomeGroupView');
  const rowOf = n => ({ id: n, content: `srv-${n}`, ts: `t${String(n).padStart(5, '0')}`, metadata: JSON.stringify({ sender: 'homemouse' }) });
  const pageOf = (n, limit = 200) => {
    const from = Math.max(1, n - limit);
    return { older: from > 1 ? lateCursor(from) : null,
      messages: Array.from({ length: n - from }, (_, i) => rowOf(from + i)) };
  };
  const newestPage = n => ({ older: n > 1 ? lateCursor(n) : null,
    messages: Array.from({ length: 200 }, (_, i) => rowOf(n + i)) });
  const view = new HomeGroupView({
    config: { room: 'configured-room', name: 'n', members: [] }, kind: 'mousecrew',
    senderNames: {}, connected: () => true, say: () => {}, getRoster: () => [],
    post: async () => {}, download: async () => {},
    get: async endpoint => {
      const query = new URLSearchParams(endpoint.split('?')[1]);
      const before = query.get('before');
      return before ? pageOf(parseInt(String(before).slice(1, 6), 10), parseInt(query.get('limit'), 10) || 200) : newestPage(head);
    },
    normalize: row => normalizeHomeGroup(row, 'history', []),
  });
  const live = n => view.append(
    normalizeHomeGroup({ type: 'message', sender: 'homemouse', role: 'assistant',
      content: `srv-${n}`, messageId: n, ts: `t${String(n).padStart(5, '0')}`, before: lateCursor(n) }, 'sse', []), 'sse', Date.now());
  for (let n = 1; n <= 90; n++) live(n);
  for (let n = 92; n <= total; n++) live(n);
  return { view, live };
}
const range = (from, to) => Array.from({ length: to - from + 1 }, (_, i) => from + i);

// 从这个时刻的快照入口一页页翻到底，拼上视图：家里存的每一行各一次。
async function assertCoversFromView(view, total) {
  const snap = view.snapshot();
  const ids = snap.messages.map(row => row.homeMessageId);
  let older = snap.older;
  while (older) {
    const page = await view.pageOlder(older);
    ids.push(...page.messages.map(row => row.homeMessageId));
    older = page.older;
  }
  assert.deepEqual([...ids].sort((a, b) => a - b), range(1, total),
    `视图 + 从入口翻到底：家里存的每一行各一次（视图 ${snap.messages.length} 行）`);
}

test('晚到那行：视图在上界以内，落地页首正好是它——只删真比页首早的行', async () => {
  const { view, live } = lateRowView(290, 91);   // 家里 1..290：最近页就是 91..290
  assert.equal(view.messages.length, 289, '基线：1..90 + 92..290');
  live(91);   // 下一次补拉经收件箱把它补进来，接在尾巴上
  view.noteHistoryPage({ older: lateCursor(91), messages: lateRows(91, 2) });   // 落地页 91..290
  assert.deepEqual(view.messages.map(row => row.homeMessageId), [...range(92, 290), 91],
    '比页首新的行一行不少、比页首早的删掉、入口行还在');
  assert.equal(view.snapshot().older, lateCursor(91), '入口挪到新页首');
  await assertCoversFromView(view, 290);   // 1..90 从入口翻得回来，各一次
});

test('晚到那行：顶过 500 也照同一个规矩收，不多删一行', async () => {
  // 这一家的周边是合成的：视图拿着 1..1000，那发补拉回的却是 91 开头的那一页（迟到的页，代码本来就允许它落地）
  const { view, live } = lateRowView(1000, 91);
  await new Promise(resolve => setImmediate(resolve));   // 撑过 500 那发当场补拉落地（首行 91，缺口 ⇒ 不动视图）
  live(91);
  assert.equal(view.messages.length, 910, '留存收到新页首以后：92..1000 + 91');
  assert.deepEqual(view.messages.map(row => row.homeMessageId), [...range(92, 1000), 91],
    '顶过 500 时比页首新的行也一行不少');
  assert.equal(view.snapshot().older, lateCursor(801), '快照裁头后 older 是页里行号最小那行（801）的记号');
});

// C-010 动作 3 的单测钉：断线前发出去的补拉，回来了不算恢复、不改视图。
test('断线前发出的补拉，回来了不算恢复、不改视图', async () => {
  const HomeGroupView = require('../src/lib/HomeGroupView');
  const flush = () => new Promise(resolve => setImmediate(resolve));
  let resolveHeal;
  const view = new HomeGroupView({
    config: { room: 'configured-room', name: 'n', members: [] }, kind: 'mousecrew',
    senderNames: {}, connected: () => true, say: () => {}, getRoster: () => [],
    post: async () => {}, download: async () => {},
    get: () => new Promise(resolve => { resolveHeal = resolve; }),
    normalize: row => normalizeHomeGroup(row, 'history', []),
  });
  view.noteHistoryPage({ older: 'cursor-before-101', messages: lateRows(101) });
  const live = n => view.append(
    normalizeHomeGroup({ type: 'message', sender: 'homemouse', role: 'assistant',
      content: `srv-${n}`, messageId: n, ts: `t${String(n).padStart(5, '0')}`, before: lateCursor(n) }, 'sse', []), 'sse', Date.now());
  for (let n = 101; n <= 601; n++) live(n); // 撑过 500：补拉一发在飞
  view.noteDisconnect(); // 家桥断线：断线前发出去的那发还没回来
  resolveHeal({ older: 'cursor-before-406', messages: lateRows(406) });
  await flush();
  assert.equal(view.messages.length, 501, '断线前发出的回包不改视图');
  assert.equal(view.messages[0].homeMessageId, 101, '入口领着的那行不动');
  assert.equal(view.snapshot().older, lateCursor(402), '快照裁头后 older 跟着这页头一行 402（入口本身还在视图里领着）');
  // 恢复的那次补拉（断线以后的新一代）：照常落地收回
  view.noteHistoryPage({ older: 'cursor-before-506', messages: lateRows(506) });
  assert.equal(view.messages.length, 96, '恢复落地当场收回');
  assert.equal(view.snapshot().older, 'cursor-before-506', '没裁头照旧：入口就是快照的 older');
});

// C-008(b) 那一格：超过 500 的留存还在，一次成功的补拉落地（轮询那次也
// 算）、之后不再进直播——落地那一下就当场收回，不等下一条直播。
test('壳子家翻页：留存超过 500 时成功补拉落地——当场收回，不等下一条直播', () => {
  const HomeGroupView = require('../src/lib/HomeGroupView');
  const view = new HomeGroupView({
    config: { room: 'configured-room', name: 'n', members: [] }, kind: 'mousecrew',
    senderNames: {}, connected: () => true, say: () => {}, getRoster: () => [],
    post: async () => {}, download: async () => {},
    get: async () => { throw new Error('unused'); },
    normalize: row => normalizeHomeGroup(row, 'history', []),
  });
  // 基线 101..300：入口落在 101 之前；直播到 605，当场补拉失败 ⇒ 留存 505 行
  view.noteHistoryPage({ older: 'cursor-before-101', messages: lateRows(101) });
  const live = n => view.append(
    normalizeHomeGroup({ type: 'message', sender: 'homemouse', role: 'assistant',
      content: `srv-${n}`, messageId: n, ts: `t${String(n).padStart(5, '0')}`, before: lateCursor(n) }, 'sse', []), 'sse', Date.now());
  for (let n = 101; n <= 605; n++) live(n);
  assert.equal(view.messages.length, 505, '当场补拉失败：留存等着新边界');
  // 成功的补拉落地（轮询那次）：之后一条直播都不进，视图也要当场收回
  view.noteHistoryPage({ older: 'cursor-before-406', messages: lateRows(406) });
  assert.equal(view.messages.length, 200, '落地那一下当场收回到 500 以内');
  assert.equal(view.messages[0].homeMessageId, 406, '切到落地那一页的首行');
  assert.equal(view.snapshot().older, 'cursor-before-406', '入口挪到那一页的边界');
});

// C-009(b) 那一格：当场补拉失败以后，到下一次成功落地（轮询那次）之前不
// 再当场补拉；落地以后再撑过 500，照常当场补拉。
test('当场补拉失败以后：到下一次成功落地前不再补拉，落地以后再撑过 500 照常补拉', async () => {
  const HomeGroupView = require('../src/lib/HomeGroupView');
  const flush = () => new Promise(resolve => setImmediate(resolve));
  let broken = true;
  const healCalls = [];
  const view = new HomeGroupView({
    config: { room: 'configured-room', name: 'n', members: [] }, kind: 'mousecrew',
    senderNames: {}, connected: () => true, say: () => {}, getRoster: () => [],
    post: async () => {}, download: async () => {},
    get: async url => {
      healCalls.push(url);
      if (broken) throw new Error('home down');
      return { older: 'cursor-before-1001', messages: lateRows(1001) };
    },
    normalize: row => normalizeHomeGroup(row, 'history', []),
  });
  view.noteHistoryPage({ older: 'cursor-before-101', messages: lateRows(101) });
  const live = n => view.append(
    normalizeHomeGroup({ type: 'message', sender: 'homemouse', role: 'assistant',
      content: `srv-${n}`, messageId: n, ts: `t${String(n).padStart(5, '0')}`, before: lateCursor(n) }, 'sse', []), 'sse', Date.now());
  for (let n = 101; n <= 601; n++) live(n); // 基线行进视图，再撑过 500：当场补拉一发
  assert.equal(healCalls.length, 1, '撑过 500 当场补拉一发');
  await flush(); // 那发失败落地
  // 失败以后再进 N 条直播（N 远大于 1）：到下一次成功落地前不再补拉
  for (let n = 602; n <= 650; n++) { live(n); await flush(); }
  assert.equal(healCalls.length, 1, '失败后到成功落地前不再当场补拉');
  // 一次成功落地（轮询那次）：解除暂停
  view.noteHistoryPage({ older: 'cursor-before-451', messages: lateRows(451) });
  assert.equal(view.messages[0].homeMessageId, 451, '落地切到那一页的边');
  // 落地以后再撑过 500：照常当场补拉
  broken = false;
  for (let n = 651; n <= 1200; n++) live(n);
  assert.equal(healCalls.length, 2, '成功落地以后再撑过 500 又当场补拉一次');
  await flush(); // 那发落地：收回 500 以内，别留给后面的测试
  assert.equal(view.messages.length, 200, '第二发落地也收回');
  assert.equal(view.messages[0].homeMessageId, 1001, '切到第二发那一页的首行');
});

// —— 快照切最新 200 条 ——

test('行号和翻页记号缺一样的行当没行号：只当捎带，不挑进批', () => {
  const HomeGroupView = require('../src/lib/HomeGroupView');
  const view = new HomeGroupView({
    config: { room: 'r', name: 'n', members: [] }, kind: 'mousecrew',
    senderNames: {}, connected: () => true, say: () => {}, getRoster: () => [],
    post: async () => {}, download: async () => {}, get: async () => ({}),
  });
  // 31..260 编号带记号（230 行超 200），31/32/33 只有行号没有记号 ⇒ 当没行号的行
  for (let n = 1; n <= 230; n++) {
    view.messages.push(withHomeTs({ id: `row-${n}`, sender: 'a', content: `srv-${n}`,
      homeMessageId: n + 30, before: n >= 4 ? `cursor-before-${n + 30}` : null }));
  }
  const snap = view.snapshot();
  assert.equal(snap.messages.length, 200);
  assert.equal(snap.messages[0].homeMessageId, 61, '批是行号最大的 61..260，头一行带行号也带记号');
  assert.equal(snap.older, 'cursor-before-61', 'older 是页里行号最小那行的记号');
  // 整页一条带行号的都没有 ⇒ 最新 200 条、older null
  for (const row of view.messages) { row.homeMessageId = null; row.before = null; }
  const bare = view.snapshot();
  assert.equal(bare.messages.length, 200);
  assert.equal(bare.older, null);
  // 对照：没裁头（150 条）照旧走入口/第一条带记号的（没切的语义不变）
  view.messages = view.messages.slice(0, 150);
  for (const row of view.messages) { row.homeMessageId = row.homeMessageId ?? 1; row.before = 'cursor-before-x'; }
  assert.equal(view.snapshot().messages.length, 150);
  assert.equal(view.snapshot().older, null, '没裁的鼠标壳子家走 olderCursor（这个实例没补拉过 ⇒ null）');
});

// 合同【读口】：回的条数只跟页大小有关——手上 150 / 450 / 1000 三档快照都不超过 200。
test('读口：手上 150 / 450 / 1000 三档快照都 ≤ 200 条，读法不查库（内存切片）', async t => {
  for (const total of [150, 450, 1000]) {
    const fake = await home(t);
    for (let n = 1; n <= total; n++) {
      fake.rows.push({ id: n, room: group.room, content: `srv-${n}`,
        ts: `2026-10-27T08:${String(Math.floor(n / 60)).padStart(2, '0')}:${String(n % 60).padStart(2, '0')}.000Z`,
        metadata: JSON.stringify({ sender: 'visitor', displayName: 'From Home' }) });
    }
    const h = await fixture(t, fake);
    const snap = await h.snapshot();
    assert.equal(snap.messages.length, Math.min(total, 200), `手上 ${total} ⇒ 快照 ${Math.min(total, 200)}`);
    assert.equal(snap.messages.at(-1).homeMessageId, total, '最新那行在');
    h.bridge.destroy();
  }
});

// 合同【两种家】之一：服务器那种家，450 ⇒ 快照最新 200；拿 older 翻到底 + 这 200 条 = 整份不缺不重。
// SSE 第一帧和 GET 走的是同一个 snapshot()，两个读口各量一次。
test('服务器那种家：450 条时 GET 和 SSE 第一帧都回最新 200，拿 older 翻到底拼回整份；150 条照旧整份', async t => {
  const seed = async (total) => {
    const fake = await home(t);
    for (let n = 1; n <= total; n++) {
      fake.rows.push({ id: n, room: group.room, content: `srv-${n}`,
        ts: `2026-10-27T08:${String(Math.floor(n / 60)).padStart(2, '0')}:${String(n % 60).padStart(2, '0')}.000Z`,
        metadata: JSON.stringify({ sender: 'visitor', displayName: 'From Home' }) });
    }
    const h = await fixture(t, fake);
    const events = await stream(t, h);
    return { h, events };
  };
  const { h, events } = await seed(450);
  const snap = await h.snapshot();
  assert.equal(snap.messages.length, 200, 'GET 快照 200');
  assert.equal(snap.messages[0].homeMessageId, 251, '最新的那 200 条');
  const firstFrame = events[0];
  assert.equal(firstFrame.type, 'snapshot');
  assert.equal(firstFrame.messages.length, 200, 'SSE 第一帧也 200');
  assert.equal(firstFrame.messages[0].homeMessageId, 251);
  assert.equal(firstFrame.older, snap.older, '两个读口的 older 一致');
  // 拿 older 一页页翻回去：和这页之间不缺行、不重行，拼起来正好是假家里那份
  const ids = snap.messages.map(row => row.homeMessageId);
  let older = snap.older;
  while (older) {
    const body = await (await h.request(`/history?before=${encodeURIComponent(older)}&limit=200`)).json();
    ids.unshift(...body.messages.map(row => row.homeMessageId));
    older = body.older;
  }
  assert.deepEqual(ids, Array.from({ length: 450 }, (_, i) => i + 1), '翻到底拼回整份 1..450 不缺不重');
  h.bridge.destroy();

  const small = await seed(150);
  const smallSnap = await small.h.snapshot();
  assert.equal(smallSnap.messages.length, 150, '手上 150 ⇒ 整份照旧');
  assert.equal(smallSnap.messages[0].homeMessageId, 1);
  small.h.bridge.destroy();
});

// 合同【两种家】之二：壳子家。切下来那页头几行没有 before ⇒ older 取第一条有的；整页都没有 ⇒ null。
test('壳子家：450 条 GET 和 SSE 第一帧都是最新 200；头几行没有 before 时 older 跳过它们；150 条照旧', async t => {
  const { h, hub, postLive } = await shellFixture(t, 450);
  const events = await stream(t, h);
  await until(() => events.some(e => e.type === 'snapshot'));
  const snap = await h.snapshot();
  assert.equal(snap.messages.length, 200, 'GET 快照 200');
  assert.equal(snap.messages[0].homeMessageId, 251);
  assert.equal(snap.messages.at(-1).homeMessageId, 450);
  const firstFrame = events.find(e => e.type === 'snapshot');
  assert.equal(firstFrame.messages.length, 200, 'SSE 第一帧也 200');
  assert.equal(firstFrame.older, snap.older);
  await assertCovers(h, 450);
  h.bridge.destroy();

  const small = await shellFixture(t, 150);
  const smallSnap = await small.h.snapshot();
  assert.equal(smallSnap.messages.length, 150, '手上 150 ⇒ 整份照旧');
  assert.equal(smallSnap.messages[0].homeMessageId, 1);
  small.h.bridge.destroy();
});

// 合同【叠起来的一格】：快照取完之后来了直播行、接着断线重连——第二次快照仍是最新 200；
// 手上的串不缺不重。
test('叠起来：快照后直播进来再断线重连，状态机吃两次快照仍是最新 200，串不缺不重', async t => {
  const { createHomeGroupState } = await import('../desktop/renderer/src/homeGroupState.js');
  const { h, postLive, fake } = await shellFixture(t, 250);
  const events = await stream(t, h);
  // 真 createHomeGroupState：快照走真桥、历史走真路由；SSE 事件由同一个流喂进来
  let streamCtl;
  const client = {
    device: () => ({ state: 'ready' }),
    subscribe: () => () => {},
    connection: async () => ({}),
    api: (route) => {
      if (route === '/api/home-group') return h.request().then(res => res.json());
      if (route.startsWith('/api/home-group/history')) {
        const url = new URL(route, 'http://fixture');
        return h.request(`/history?${url.searchParams}`).then(res => res.json());
      }
      return Promise.resolve({});
    },
  };
  const store = createHomeGroupState(client, () => {}, {
    stream: options => { streamCtl = options; return { close() {} }; },
  });
  // 把桥的真实 SSE 帧喂给状态机（同一份数据两条路：一边断言一边喂）
  const seen = { count: 0 };
  const feed = () => {
    for (; seen.count < events.length; seen.count++) streamCtl?.onEvent(events[seen.count]);
  };
  store.setLocalReady(true);
  for (let i = 0; i < 30; i++) await new Promise(resolve => setImmediate(resolve));
  feed();
  for (let i = 0; i < 30; i++) await new Promise(resolve => setImmediate(resolve));
  const first = store.snapshot();
  assert.equal(first.messages.length, 200, '第一次快照最新 200');
  assert.equal(first.messages.at(-1).homeMessageId, 250);
  // 直播进来 20 行
  for (let n = 251; n <= 270; n++) postLive(n);
  await until(() => h.bridge.group.messages.some(m => m.content === 'srv-270'));
  await until(() => events.filter(e => e.type === 'message').length >= 20);
  feed();
  // 断线重连
  fake.disconnect();
  await until(() => events.some(e => e.type === 'connection' && !e.connected));
  feed();
  for (let i = 0; i < 30; i++) await new Promise(resolve => setImmediate(resolve));
  assert.equal(store.snapshot().connected, false, '状态机看到断线');
  fake.fail = false;
  await until(() => events.some(e => e.type === 'connection' && e.connected));
  feed();
  await sleep(150);
  feed();
  for (let i = 0; i < 30; i++) await new Promise(resolve => setImmediate(resolve));
  const second = store.snapshot();
  // 状态机手上可以比一页多（翻出的旧页按规矩留着，界面自己的上限 1000）；
  // 要紧的是新刷进来的快照那页仍是最新 200 条、接缝接得上
  assert.ok(second.messages.length >= 200, `重连后手上至少有最新一页（拿到 ${second.messages.length}）`);
  assert.equal(second.messages.at(-1).content, 'srv-270', '直播来的行在');
  const ids = second.messages.map(row => row.homeMessageId).filter(Number.isInteger);
  assert.equal(new Set(ids).size, ids.length, '不重行');
  // 后台自己的第二次快照仍正好是最新 200（状态机手上留着翻出的旧页是它自己的规矩）
  const backendSecond = await h.snapshot();
  assert.equal(backendSecond.messages.length, 200, '后台第二次快照仍正好 200');
  assert.equal(backendSecond.messages.at(-1).homeMessageId, 270);
  await assertCovers(h, 270);
});

// —— 快照按家里行号挑页 ——

// 壳子家的行三样齐全才算带序：行号、自己的记号、家里时间。手工摆进
// view.messages 的行用这里补上家里时间——生产里 append 走 _noteHomeTime
// 写成非枚举（不进回包），测试里当普通字段写也一样被 _orderKey 读到，
// 它本来就不是 wire 字段。
function withHomeTs(row, ts) {
  row.homeTs = typeof ts === 'string' ? ts : new Date(Date.UTC(2026, 10, 8, 2, 0, 0, row.homeMessageId || 0)).toISOString();
  return row;
}

function syntheticPager(rows) {
  // 假翻页：行按行号升序存在这里；before 是某行行号（字符串），回严格比它早的一页
  const cursor = n => `cursor-row-${n}`;
  const numbered = rows.filter(n => Number.isInteger(n));
  const page = (before, limit = 200) => {
    const upper = (before === null || before === undefined) ? Infinity : parseInt(String(before).replace('cursor-row-', ''), 10);
    const under = numbered.filter(n => n < upper).sort((a, b) => a - b);
    const take = under.slice(-limit);
    return { older: take.length && under.length > take.length ? cursor(take[0]) : null,
      messages: take.map(n => ({ homeMessageId: n, before: cursor(n) })) };
  };
  return { cursor, page };
}

test('快照按行号挑页：晚到行不进快照；拿 older 翻到底拼上快照，家里每一行正好一次', () => {
  const HomeGroupView = require('../src/lib/HomeGroupView');
  const view = new HomeGroupView({
    config: { room: 'r', name: 'n', members: [] }, kind: 'mousecrew',
    senderNames: {}, connected: () => true, say: () => {}, getRoster: () => [],
    post: async () => {}, download: async () => {}, get: async () => ({}),
  });
  const { cursor, page } = syntheticPager(Array.from({ length: 1000 }, (_, i) => i + 1));
  // 手上 92..1000 加尾巴上的晚到 91（重连缺口补拉后到的行排尾巴）
  for (let n = 92; n <= 1000; n++) view.messages.push(withHomeTs({ id: `x${n}`, sender: 'a', content: `srv-${n}`, homeMessageId: n, before: cursor(n) }));
  view.messages.push(withHomeTs({ id: 'x91', sender: 'a', content: 'srv-91', homeMessageId: 91, before: cursor(91) }));
  const snap = view.snapshot();
  assert.equal(snap.messages.length, 200, '正好 200 条');
  assert.equal(snap.messages.some(row => row.homeMessageId === 91), false, '晚到 91 不进快照');
  assert.ok(snap.messages[0].homeMessageId != null && snap.messages[0].before != null, '页头带行号也带记号');
  // 拿 older 翻到底 ∪ 快照：1..1000 每个行号正好一次
  const seen = new Map();
  for (const row of snap.messages) seen.set(row.homeMessageId, (seen.get(row.homeMessageId) || 0) + 1);
  let older = snap.older;
  while (older) {
    const back = page(older);
    for (const row of back.messages) seen.set(row.homeMessageId, (seen.get(row.homeMessageId) || 0) + 1);
    older = back.older;
  }
  const wrong = [...seen.entries()].filter(([id, times]) => !Number.isInteger(id) || times !== 1);
  assert.deepEqual(wrong, [], `每个行号正好一次（例外 ${wrong.length} 个）`);
  assert.equal(seen.size, 1000, '1..1000 全覆盖');
});

test('直播先到一段、补拉的晚到一段排尾巴、切线落进晚到段：快照和往前翻每个行号正好一次', () => {
  const HomeGroupView = require('../src/lib/HomeGroupView');
  const view = new HomeGroupView({
    config: { room: 'r', name: 'n', members: [] }, kind: 'mousecrew',
    senderNames: {}, connected: () => true, say: () => {}, getRoster: () => [],
    post: async () => {}, download: async () => {}, get: async () => ({}),
  });
  const { cursor, page } = syntheticPager(Array.from({ length: 900 }, (_, i) => i + 1));
  // 直播先到 650..900（行号大），补拉晚到的 601..649 排在尾巴——切线正落进晚到那段
  for (let n = 650; n <= 900; n++) view.messages.push(withHomeTs({ id: `x${n}`, sender: 'a', content: `srv-${n}`, homeMessageId: n, before: cursor(n) }));
  for (let n = 601; n <= 649; n++) view.messages.push(withHomeTs({ id: `y${n}`, sender: 'a', content: `srv-${n}`, homeMessageId: n, before: cursor(n) }));
  const snap = view.snapshot();
  const seen = new Map();
  for (const row of snap.messages) if (row.homeMessageId != null) seen.set(row.homeMessageId, (seen.get(row.homeMessageId) || 0) + 1);
  let older = snap.older;
  while (older) {
    const back = page(older);
    for (const row of back.messages) seen.set(row.homeMessageId, (seen.get(row.homeMessageId) || 0) + 1);
    older = back.older;
  }
  const wrong = [...seen.entries()].filter(([, times]) => times !== 1);
  assert.deepEqual(wrong, [], '每个行号正好一次');
  assert.equal(seen.size, 900, '1..900 全覆盖');
});

test('行号变小的晚到行只排自己出去，不拖累它后面到的更新行；缺记号的行照样捎带', () => {
  const HomeGroupView = require('../src/lib/HomeGroupView');
  const view = new HomeGroupView({
    config: { room: 'r', name: 'n', members: [] }, kind: 'mousecrew',
    senderNames: {}, connected: () => true, say: () => {}, getRoster: () => [],
    post: async () => {}, download: async () => {}, get: async () => ({}),
  });
  const cursor = n => `cursor-row-${n}`;
  // 末尾 …319,320,301,321：301 是晚到、321 在它后面到但行号更大——都按行号选，到达顺序保留
  // 正常位缺 301（断线漏收）：100..300、302..320，晚到的 301 排尾巴，321 更晚到
  for (const n of [...Array.from({ length: 201 }, (_, i) => i + 100), ...Array.from({ length: 19 }, (_, i) => i + 302)]) {
    view.messages.push({ id: `x${n}`, sender: 'a', content: `srv-${n}`, homeMessageId: n, before: cursor(n) });
  }
  view.messages.push({ id: 'x301-late', sender: 'a', content: 'srv-301', homeMessageId: 301, before: cursor(301) });
  view.messages.push({ id: 'x321', sender: 'a', content: 'srv-321', homeMessageId: 321, before: cursor(321) });
  const snap = view.snapshot();
  assert.equal(snap.messages.length, 200);
  const ids = snap.messages.map(row => row.homeMessageId);
  assert.ok(ids.includes(301), '晚到 301 按行号在批里');
  assert.ok(ids.includes(321), '321 不被晚到行拖出去');
  assert.ok(ids.indexOf(301) < ids.indexOf(321), '页内保持到达顺序');
  assert.equal(snap.messages.filter(row => row.homeMessageId === 301).length, 1, '301 只出现一次');
  // 只有行号缺记号的行照样当无号捎带（到得比批第一条晚就回）
  const view2 = new HomeGroupView({
    config: { room: 'r', name: 'n', members: [] }, kind: 'mousecrew',
    senderNames: {}, connected: () => true, say: () => {}, getRoster: () => [],
    post: async () => {}, download: async () => {}, get: async () => ({}),
  });
  for (let n = 1; n <= 220; n++) {
    view2.messages.push({ id: `y${n}`, sender: 'a', content: `srv-${n}`, homeMessageId: n, before: cursor(n) });
  }
  view2.messages.push({ id: 'y221', sender: 'a', content: 'srv-221', homeMessageId: 221, before: null });
  const snap2 = view2.snapshot();
  assert.ok(snap2.messages.some(row => row.homeMessageId === 221), '缺记号的后到行捎带回');
  assert.ok(snap2.messages.length <= 200);
  // 捎带把页顶出 200 时削批头不抛错，页里行号最小的记号就是 older
  const view3 = new HomeGroupView({
    config: { room: 'r', name: 'n', members: [] }, kind: 'mousecrew',
    senderNames: {}, connected: () => true, say: () => {}, getRoster: () => [],
    post: async () => {}, download: async () => {}, get: async () => ({}),
  });
  for (let n = 1; n <= 205; n++) {
    view3.messages.push({ id: `z${n}`, sender: 'a', content: `srv-${n}`, homeMessageId: n, before: cursor(n) });
  }
  for (let k = 0; k < 30; k++) {
    view3.messages.push({ id: `zu${k}`, sender: 'a', content: `bare-${k}`, homeMessageId: null, before: null });
  }
  const snap3 = view3.snapshot();
  assert.ok(snap3.messages.length <= 200, '捎带顶出页时削回 200 内');
  assert.ok(snap3.messages[0].homeMessageId != null, '削完页头仍带行号');
});

test('削头按行号最小的那头少拿、捎带跟着出页；只剩一条大号时用最新捎带补满；定种子随机格不散不漏', () => {
  const HomeGroupView = require('../src/lib/HomeGroupView');
  const build = () => new HomeGroupView({
    config: { room: 'r', name: 'n', members: [] }, kind: 'mousecrew',
    senderNames: {}, connected: () => true, say: () => {}, getRoster: () => [],
    post: async () => {}, download: async () => {}, get: async () => ({}),
  });
  const cursor = n => `cursor-row-${n}`;
  // 批首大号被捎带顶出：削的是行号最小的那头，削完的页头仍是带号行、页按行号升
  const v3 = build();
  for (let n = 1; n <= 205; n++) v3.messages.push(withHomeTs({ id: `z${n}`, sender: 'a', content: `srv-${n}`, homeMessageId: n, before: cursor(n) }));
  for (let k = 0; k < 30; k++) v3.messages.push({ id: `zu${k}`, sender: 'a', content: `bare-${k}`, homeMessageId: null, before: null });
  const snap3 = v3.snapshot();
  assert.ok(snap3.messages.length <= 200);
  assert.ok(snap3.messages[0].homeMessageId != null, '削完页头仍带行号');
  const ids3 = snap3.messages.filter(row => row.homeMessageId != null).map(row => row.homeMessageId);
  assert.ok(ids3.every((id, i) => i === 0 || id > ids3[i - 1]), '批行按行号升');
  assert.equal(snap3.older, cursor(Math.min(...ids3)), 'older 是页内行号最小那行的记号');
  // 只剩一条大号还超：留它，捎带里最晚的 199 条补上
  const v4 = build();
  v4.messages.push(withHomeTs({ id: 'z500', sender: 'a', content: 'srv-500', homeMessageId: 500, before: cursor(500) }));
  for (let k = 0; k < 300; k++) v4.messages.push({ id: `vu${k}`, sender: 'a', content: `bare-${k}`, homeMessageId: null, before: null });
  const snap4 = v4.snapshot();
  assert.equal(snap4.messages.length, 200, '一条大号 + 199 条最晚捎带');
  assert.ok(snap4.messages.some(row => row.homeMessageId === 500), '大号留着');
  assert.ok(snap4.messages[0].homeMessageId != null, '页头带号');
  // 定种子的随机格：壳子家那半接真的 createHistoryPager（真库真记号），
  // 桥那种家那半照行号翻；两种家都打乱到达、掺没序的行。
  let seed = 20261201;
  const rand = () => { seed = (seed * 1103515245 + 12345) % 2147483648; return seed / 2147483648; };
  for (let round = 0; round < 300; round++) {
    const total = 150 + Math.floor(rand() * 851);
    const ids = Array.from({ length: total }, (_, i) => i + 1);
    const arrival = [...ids];
    for (let i = arrival.length - 1; i > 0; i--) {
      const j = Math.floor(rand() * (i + 1));
      [arrival[i], arrival[j]] = [arrival[j], arrival[i]];
    }
    const fail = msg => { console.error(`seed 20261201 轮 ${round} 到达顺序: ${arrival.join(',')}`); assert.fail(msg); };
    if (round % 2 === 0) {
      // 壳子家半：真库 + 真 GroupHub。家里时间有回跳、有成段相同。
      const { open } = require('../src/db');
      const store = open(':memory:');
      const hub = shellHub(store);
      try {
        // 时间序列：基数毫秒前行，偶有回跳（时钟回拨）、成段相同（同毫秒撞车）
        let baseMs = 0;
        const tsOf = [];
        for (const id of ids) {
          const r = rand();
          if (r < 0.08) baseMs -= 3 + Math.floor(rand() * 40);
          else if (r < 0.20) { /* 同毫秒撞车：不加 */ }
          else baseMs += 7 + Math.floor(rand() * 5);
          tsOf[id] = new Date(Date.UTC(2026, 10, 8, 2, 0, 0, 0) + baseMs).toISOString();
        }
        const written = new Map();
        for (const id of ids) {
          const rec = hub.postRecord({ sender: 'visitor', role: 'user', content: `srv-${id}`, ts: tsOf[id], archive: false, broadcast: false });
          written.set(id, rec);
        }
        // 视图：打乱到达，15% 没序的行、10% 家存了但推送缺记号的行
        const view = build();
        for (const id of arrival) {
          const shape = rand();
          if (shape < 0.15) view.messages.push({ id: `ru-${round}-${id}`, sender: 'a', content: 'x', homeMessageId: null, before: null });
          else {
            const rec = written.get(id);
            const row = { id: `r${round}-${id}`, sender: 'a', content: rec.content, homeMessageId: rec.id,
              before: shape < 0.25 ? null : hub._rowCursor(rec) };
            row.homeTs = rec.ts;
            view.messages.push(row);
          }
        }
        const snap = view.snapshot();
        if (!(snap.messages.length <= 200)) fail(`轮 ${round}：≤200（拿到 ${snap.messages.length}）`);
        if (total > 200 && !(snap.messages[0].homeMessageId != null)) fail(`轮 ${round}：页头带序`);
        const positions = snap.messages.map(row => view.messages.indexOf(row));
        if (!positions.every((pos, i) => i === 0 || pos > positions[i - 1])) fail(`轮 ${round}：页里照到达先后`);
        if (view.messages.length <= 200) {
          // 未裁支同桥半：整份回，比翻页锚早到的行翻不回来是钉过的语义
          continue;
        }
        // 快照 ∪ 真翻页翻到底：家里存的每一行正好一次
        const seen = new Map();
        for (const row of snap.messages) if (row.homeMessageId != null && row.before != null) seen.set(row.homeMessageId, (seen.get(row.homeMessageId) || 0) + 1);
        // 缺记号的带号行同桥半：快照捎带和历史翻页两头都会回，剔除出度量
        const cursorlessIds = new Set(view.messages.filter(row => row.homeMessageId != null && row.before == null).map(row => row.homeMessageId));
        let older = snap.older;
        let guard = 0;
        while (older && guard < 20) {
          guard += 1;
          const pageBack = hub.historyPage(200, older);
          if (!pageBack) fail(`轮 ${round}：真家不认 older 记号`);
          for (const row of pageBack.messages) if (!cursorlessIds.has(row.id)) seen.set(row.id, (seen.get(row.id) || 0) + 1);
          older = pageBack.older;
        }
        const wrong = [...seen.entries()].filter(([, times]) => times !== 1);
        if (wrong.length) fail(`轮 ${round}：每行正好一次（例外 ${wrong.length} 个，头几个 ${wrong.slice(0, 4).map(([id]) => id).join(',')}）`);
        // 覆盖断言＝翻页世界（视图收到记号的行）每行不缺不重。翻页把缺记号
        // 的家存行也翻回来是对的——它们就在历史里，只是进不了快照的批。
        const worldIds = new Set(view.messages.filter(row => row.homeMessageId != null && row.before != null).map(row => row.homeMessageId));
        const missingRows = [...worldIds].filter(id => !seen.has(id));
        if (missingRows.length) fail(`轮 ${round}：翻页世界缺 ${missingRows.length} 行，头几个 ${missingRows.slice(0, 4).join(',')}`);
      } finally { store.close(); }
    } else {
      // 桥那种家半：照旧按行号，合成 pager 按行号翻
      const view = new HomeGroupView({
        config: { room: 'r', name: 'n', members: [] }, kind: 'other',
        senderNames: {}, connected: () => true, say: () => {}, getRoster: () => [],
        post: async () => {}, download: async () => {}, get: async () => ({}),
      });
      for (const id of arrival) {
        const shape = rand();
        if (shape < 0.15) view.messages.push({ id: `bu-${round}-${id}`, sender: 'a', content: 'x', homeMessageId: null, before: null });
        else if (shape < 0.25) view.messages.push({ id: `bn-${round}-${id}`, sender: 'a', content: 'x', homeMessageId: id, before: null });
        else view.messages.push({ id: `b${round}-${id}`, sender: 'a', content: 'x', homeMessageId: id, before: String(id) });
      }
      const snap = view.snapshot();
      if (!(snap.messages.length <= 200)) fail(`轮 ${round}：≤200（拿到 ${snap.messages.length}）`);
      if (total > 200 && !(snap.messages[0].homeMessageId != null)) fail(`轮 ${round}：页头带序`);
      const positions = snap.messages.map(row => view.messages.indexOf(row));
      if (!positions.every((pos, i) => i === 0 || pos > positions[i - 1])) fail(`轮 ${round}：页里照到达先后`);
      if (view.messages.length <= 200) {
        // ≤200 那支照旧不动：快照是整份，翻页锚是入口/第一条
        // 带记号的行——比它早到的带记号行翻不回来，覆盖断言只针对裁过的页
        continue;
      }
      const stored = view.messages.filter(row => row.homeMessageId != null && row.before != null).map(row => row.homeMessageId);
      const storedSet = new Set(stored);
      const seen = new Map();
      for (const row of snap.messages) if (row.homeMessageId != null && row.before != null) seen.set(row.homeMessageId, (seen.get(row.homeMessageId) || 0) + 1);
      // 缺记号的带号行是畸形形状：快照靠捎带回了它，翻页的历史里也有它——
      // 任何实现都消除不了这个重影（「正好一次」度量的是翻页世界），剔除出度量
      const cursorlessIds = new Set(view.messages.filter(row => row.homeMessageId != null && row.before == null).map(row => row.homeMessageId));
      let older = snap.older;
      let guard = 0;
      while (older && guard < 20) {
        guard += 1;
        const upper = parseInt(older, 10);
        const under = stored.filter(id => id < upper).sort((a, b) => a - b).slice(-200);
        for (const id of under) if (!cursorlessIds.has(id)) seen.set(id, (seen.get(id) || 0) + 1);
        older = under.length && stored.filter(id => id < upper).length > under.length ? String(under[0]) : null;
      }
      const wrong = [...seen.entries()].filter(([, times]) => times !== 1);
      if (wrong.length) {
        const w0 = wrong[0][0];
        const inSnap = snap.messages.filter(row => row.homeMessageId === w0).map(row => ({ before: row.before, pos: snap.messages.indexOf(row) }));
        const keyed = snap.messages.filter(row => row.homeMessageId != null && row.before != null).map(row => row.homeMessageId);
        fail(`轮 ${round}：每号正好一次（例外 ${wrong.length} 个）`);
      }
      const missingRows = [...storedSet].filter(id => !seen.has(id));
      if (missingRows.length) fail(`轮 ${round}：翻页世界缺 ${missingRows.length} 行`);
    }
  }
});


// 壳子家时钟回跳跨过切线，接真的 createHistoryPager 翻——#21 在、#23 只一次
test('时钟回跳跨过切线：快照加真家翻页每行正好一次', () => {
  const { open } = require('../src/db');
  const store = open(':memory:');
  const hub = shellHub(store);
  try {
    // 221 行，#21/#23 的时间交叉：21 拿 .023、23 拿 .021（时间位毫秒）
    const written = new Map();
    for (let id = 1; id <= 221; id++) {
      const at = id === 21 ? 23 : id === 23 ? 21 : id;
      const ts = new Date(Date.UTC(2026, 10, 8, 2, 0, 0, at)).toISOString();
      const rec = hub.postRecord({ sender: 'visitor', role: 'user', content: `line-${id}`, ts, archive: false, broadcast: false });
      written.set(id, rec);
    }
    const HomeGroupView = require('../src/lib/HomeGroupView');
    const view = new HomeGroupView({
      config: { room: 'all', name: 'n', members: [] }, kind: 'mousecrew',
      senderNames: {}, connected: () => true, say: () => {}, getRoster: () => [],
      post: async () => {}, download: async () => {}, get: async () => ({}),
    });
    // 按行号顺序到达（断线补拉的典型），每行带真记号和家里时间
    for (let id = 1; id <= 221; id++) {
      const rec = written.get(id);
      const row = { id: `x${id}`, sender: 'visitor', content: rec.content, homeMessageId: rec.id, before: hub._rowCursor(rec) };
      row.homeTs = rec.ts;
      view.messages.push(row);
    }
    const snap = view.snapshot();
    assert.equal(snap.messages.length, 200);
    // 快照 ∪ 真翻页翻到底：221 行每行正好一次
    const seen = new Map();
    for (const row of snap.messages) if (row.homeMessageId != null && row.before != null) seen.set(row.homeMessageId, (seen.get(row.homeMessageId) || 0) + 1);
    let older = snap.older;
    while (older) {
      const pageBack = hub.historyPage(200, older);
      assert.ok(pageBack, '真家认 older 记号');
      for (const row of pageBack.messages) seen.set(row.id, (seen.get(row.id) || 0) + 1);
      older = pageBack.older;
    }
    assert.equal(seen.get(21), 1, '#21 正好一次（只按行号挑页会漏掉它）');
    assert.equal(seen.get(23), 1, '#23 正好一次（只按行号挑页会让它出现两次）');
    const wrong = [...seen.entries()].filter(([, times]) => times !== 1);
    assert.deepEqual(wrong, [], '每行正好一次');
    assert.equal(seen.size, 221, '221 行全覆盖');
  } finally { store.close(); }
});

// 形状不同的时间串（…:27Z 和 …:27.500Z）按原样字符串比，跟真家翻页拼起来每行一次
test('形状不同的时间串按字符串比：…:27Z 排在 …:27.500Z 前（Z 比 . 大是反的也不解析）', () => {
  const { open } = require('../src/db');
  const store = open(':memory:');
  const hub = shellHub(store);
  try {
    // SQLite 文本比：'…:27.500Z' < '…:27Z'（'.' < 'Z'）。解析成日期则 .500 更晚——两种比法相反。
    // 家按字符串比 ⇒ …:27Z 是更晚的行。同一段再铺 220 行普通形状凑过 200。
    const shapes = [];
    for (let id = 1; id <= 218; id++) shapes.push([id, new Date(Date.UTC(2026, 10, 8, 2, 0, 0, id)).toISOString()]);
    shapes.push([219, '2026-11-08T02:00:59.500Z']);   // 形状带毫秒
    shapes.push([220, '2026-11-08T02:00:59Z']);       // 同秒不带毫秒：字符串比它更大（更晚）
    shapes.push([221, '2026-11-08T02:01:00Z']);
    const written = new Map();
    for (const [id, ts] of shapes) {
      const rec = hub.postRecord({ sender: 'visitor', role: 'user', content: `line-${id}`, ts, archive: false, broadcast: false });
      written.set(id, rec);
    }
    // 真家的序验证：220 的 ts '…:59Z' 字符串大于 219 的 '…:59.500Z'
    const newest = hub.historyPage(5, null);
    const newestIds = newest.messages.map(row => row.id);
    assert.ok(newestIds.indexOf(220) > newestIds.indexOf(219), '家里 220 排在 219 后（字符串序）');
    const HomeGroupView = require('../src/lib/HomeGroupView');
    const view = new HomeGroupView({
      config: { room: 'all', name: 'n', members: [] }, kind: 'mousecrew',
      senderNames: {}, connected: () => true, say: () => {}, getRoster: () => [],
      post: async () => {}, download: async () => {}, get: async () => ({}),
    });
    for (const [id] of shapes) {
      const rec = written.get(id);
      const row = { id: `x${id}`, sender: 'visitor', content: rec.content, homeMessageId: rec.id, before: hub._rowCursor(rec) };
      row.homeTs = rec.ts;
      view.messages.push(row);
    }
    const snap = view.snapshot();
    assert.equal(snap.messages.length, 200);
    const seen = new Map();
    for (const row of snap.messages) if (row.homeMessageId != null && row.before != null) seen.set(row.homeMessageId, (seen.get(row.homeMessageId) || 0) + 1);
    let older = snap.older;
    while (older) {
      const pageBack = hub.historyPage(200, older);
      assert.ok(pageBack, '真家认 older 记号');
      for (const row of pageBack.messages) seen.set(row.id, (seen.get(row.id) || 0) + 1);
      older = pageBack.older;
    }
    const wrong = [...seen.entries()].filter(([, times]) => times !== 1);
    assert.deepEqual(wrong, [], '每行正好一次');
    assert.equal(seen.size, 221, '221 行全覆盖');
  } finally { store.close(); }
});

test('读口三档：桥上手上真的拿着 150 / 450 / 1000 条时，快照都不超过 200 条', async t => {
  const { cursor } = syntheticPager([]);
  for (const total of [150, 450, 1000]) {
    const fake = await home(t);
    for (let n = 1; n <= total; n++) {
      fake.rows.push({ id: n, room: group.room, content: `srv-${n}`,
        ts: `2026-10-27T08:${String(Math.floor(n / 60)).padStart(2, '0')}:${String(n % 60).padStart(2, '0')}.000Z`,
        metadata: JSON.stringify({ sender: 'visitor', displayName: 'From Home' }) });
    }
    const h = await fixture(t, fake);
    // 手上的留存照生产的规矩收在 500 以内；1000 这档补进去是把「真拿着 1000」摆上桌面量快照
    if (h.bridge.group.messages.length < total) {
      const have = new Set(h.bridge.group.messages.map(row => row.homeMessageId));
      for (let n = 1; n <= total; n++) {
        if (!have.has(n)) h.bridge.group.messages.push({ id: `injected-${n}`, sender: 'visitor', content: `srv-${n}`, homeMessageId: n, before: String(n) });
      }
    }
    assert.equal(h.bridge.group.messages.length, total, `手上真拿着 ${total} 条`);
    const snap = await h.snapshot();
    assert.ok(snap.messages.length <= 200, `手上 ${total} ⇒ 快照 ${snap.messages.length} ≤ 200`);
    assert.equal(snap.messages.at(-1).homeMessageId, total, '最新那行在');
    h.bridge.destroy();
  }
});

test('页头前是没行号的行：快照第一行带行号；真 createHomeGroupState 吃下它、loadOlder 真发出翻页请求，翻到底接上不缺不重', async t => {
  const { createHomeGroupState } = await import('../desktop/renderer/src/homeGroupState.js');
  const fake = await home(t);
  for (let n = 1; n <= 300; n++) {
    fake.rows.push({ id: n, room: group.room, content: `srv-${n}`,
      ts: `2026-10-27T08:${String(Math.floor(n / 60)).padStart(2, '0')}:${String(n % 60).padStart(2, '0')}.000Z`,
      metadata: JSON.stringify({ sender: 'visitor', displayName: 'From Home' }) });
  }
  const h = await fixture(t, fake);
  const events = await stream(t, h);
  // 手上 300 条（补拉 101..300 是 200、直播推 20 条到 320）：在批第一条之前塞进没行号的行
  for (let n = 301; n <= 320; n++) {
    fake.rows.push({ id: n, room: group.room, content: `live-${n}`,
      ts: `2026-10-27T09:${String(Math.floor(n / 60)).padStart(2, '0')}:${String(n % 60).padStart(2, '0')}.000Z`,
      metadata: JSON.stringify({ sender: 'visitor', displayName: 'From Home' }) });
    fake.emit({ type: 'message', room: group.room, content: `live-${n}`, sender: 'visitor', role: 'user', displayName: 'From Home', messageId: n });
  }
  await until(() => events.filter(e => e.type === 'message').length >= 20);
  // 塞两行没行号的到批第一条之前（320 行裁到 200：批第一条 id 121 在数组第 20 位）
  h.bridge.group.messages.splice(10, 0,
    { id: 'bare-1', sender: 'visitor', content: 'bare-old', homeMessageId: null, before: null },
    { id: 'bare-2', sender: 'visitor', content: 'bare-old-2', homeMessageId: null, before: null });
  assert.ok(h.bridge.group.messages.length > 200);
  const snap = await h.snapshot();
  assert.equal(snap.messages.length, 200);
  assert.ok(snap.messages[0].homeMessageId != null && snap.messages[0].before != null, '快照第一行带行号');
  assert.ok(!snap.messages.some(row => row.id === 'bare-1'), '批第一条之前到的没行号行不回');
  // 真 createHomeGroupState 吃下这个快照：接缝认得出、loadOlder 真发出翻页请求
  const historyCalls = [];
  let streamCtl;
  const client = {
    device: () => ({ state: 'ready' }),
    subscribe: () => () => {},
    connection: async () => ({}),
    api: (route) => {
      if (route === '/api/home-group') return Promise.resolve(snap);
      if (route.startsWith('/api/home-group/history')) {
        historyCalls.push(route);
        const url = new URL(route, 'http://fixture');
        return h.request(`/history?${url.searchParams}`).then(res => res.json());
      }
      return Promise.resolve({});
    },
  };
  const store = createHomeGroupState(client, () => {}, {
    stream: options => { streamCtl = options; return { close() {} }; },
  });
  store.setLocalReady(true);
  await new Promise(resolve => setImmediate(resolve));
  await new Promise(resolve => setImmediate(resolve));
  const state = store.snapshot();
  assert.equal(state.messages.length, 200, '状态机接住整页');
  // 翻到底：loadOlder 一页页走，最后接上、不缺不重
  let guard = 0;
  while (store.snapshot().paging.older && guard < 10) {
    guard += 1;
    await store.loadOlder();
    for (let i = 0; i < 30; i++) await new Promise(resolve => setImmediate(resolve));
  }
  assert.ok(historyCalls.length >= 1, 'loadOlder 真发了翻页请求');
  const ids = store.snapshot().messages.map(row => row.homeMessageId).filter(Number.isInteger);
  assert.equal(new Set(ids).size, ids.length, '不重行');
  const numbered = ids.filter(id => id != null);
  assert.equal(numbered.length, 320, `翻到底接上 1..320（拿到 ${numbered.length}）`);
  assert.deepEqual([...numbered].sort((a, b) => a - b), Array.from({ length: 320 }, (_, i) => i + 1), '每个行号正好一次');
  h.bridge.destroy();
});
