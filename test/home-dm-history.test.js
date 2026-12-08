'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const { randomUUID } = require('node:crypto');
const { build } = require('../src/server');
const { runDailyBackup } = require('../src/lib/db-backup');
const { normalizeAgent } = require('../src/config');
const { createRecentActivity } = require('../src/lib/dispatch-activity');
const { createFakeWindowsPrivateFiles } = require('./fake-windows-private-files');

const TOKEN = 'home-history-fixture-server-token';
const ROUTE = '/api/agent/member-window/history';
const HOME = '/api/agent/home-window/history';
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const LOCAL = { id: 'local-window', workspace: 'local-seat', transport: 'local', runner: 'exec',
  exec: { command: '/bin/true' }, localMcp: false };

async function until(check) {
  for (let i = 0; i < 300; i++) {
    if (await check()) return;
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  assert.fail('history fixture did not settle');
}

async function fixture(t, { homeBridge, agents = [], workspace = false } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'home-dm-history-'));
  const tokenFile = path.join(dir, 'auth.json');
  fs.writeFileSync(tokenFile, JSON.stringify({ token: TOKEN }), { mode: 0o600 });
  const privateFiles = process.platform === 'win32' ? createFakeWindowsPrivateFiles() : null;
  const workspaces = workspace ? [{ id: 'seat', displayName: '测试鼠', workDir: dir,
    homeIdentity: { id: 'member-mouse', name: '测试鼠', aliases: [] } }] : [];
  const ctx = build({ config: {
    host: '127.0.0.1', port: 0, dbPath: path.join(dir, 'store.db'), archivePath: path.join(dir, 'archive.jsonl'),
    projectsDir: path.join(dir, 'projects'), projectDiscoveryFile: path.join(dir, 'project-discovery.json'),
    tokenFile, notify: { type: 'none' }, delivery: {}, nudge: { enabled: false },
    contextWatch: { enabled: false }, crewMcp: true, workspaces, ...(homeBridge ? { homeBridge } : {}),
  }, agents: agents.map(agent => normalizeAgent({ ...agent, workDir: dir }, workspaces)) },
  privateFiles ? { privateFiles: privateFiles.files } : {});
  const h = { dir, ctx, requests: [], intercept: null, privateFiles };
  const inflight = new Set();
  if (ctx.homeBridge) for (const name of ['reportDm', 'reportGroup', 'requestData']) {
    const send = ctx.homeBridge[name].bind(ctx.homeBridge);
    ctx.homeBridge[name] = (...args) => {
      const work = Promise.resolve(send(...args));
      inflight.add(work);
      work.then(() => inflight.delete(work), () => inflight.delete(work));
      return work;
    };
  }
  const server = http.createServer((req, res) => {
    h.requests.push({ method: req.method, url: req.url });
    if (h.intercept?.(req, res)) return;
    ctx.app(req, res);
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  h.base = `http://127.0.0.1:${server.address().port}`;
  h.request = (method, route, body, token = TOKEN) => fetch(h.base + route, {
    method, headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  h.issue = async () => {
    const response = await h.request('POST', '/api/device-keys', { name: '测试设备', issueId: randomUUID() });
    assert.equal(response.status, 200);
    return response.json();
  };
  h.register = async (key, device, id, mouse) => {
    const response = await h.request('POST', '/api/group/roster', { device,
      entries: [{ id, mouse, name: id, kind: 'main', thread: null, collected: false }] }, key);
    assert.equal(response.status, 200);
    assert.deepEqual((await response.json()).accepted, [id]);
  };
  t.after(async () => {
    ctx.homeBridge?.destroy();
    await Promise.allSettled([...inflight]);
    ctx.login.destroy(); ctx.projectDocuments.detach(); ctx.meetings.detach();
    ctx.hub.detach(); ctx.dispatcher.detach(); ctx.threadWatcher.stop(); ctx.lifetick.stop();
    ctx.watchdogFollowup.stop(); ctx.manager.destroyAll();
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
    ctx.logbook.close(); await ctx.store.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  return h;
}

async function member(t, kind = 'mousecrew') {
  const home = await fixture(t), key = await home.issue();
  const tokenFile = path.join(home.dir, 'member-key.json');
  fs.writeFileSync(tokenFile, JSON.stringify({ token: key.key }), { mode: 0o600 });
  const peer = await fixture(t, { homeBridge: { kind, privateUrl: home.base, publicUrl: home.base, tokenFile }, workspace: true,
    agents: [{ ...LOCAL, id: 'member-window', workspace: 'seat',
      homeIdentity: { id: 'home-window', name: '家里窗', aliases: [] } }] });
  if (kind === 'mousecrew') {
    peer.ctx.homeBridge.start();
    await until(() => peer.ctx.homeBridge.connected && home.ctx.manager.get('home-window'));
  }
  return { home, peer, key };
}

function row(h, window, content, ts, role = 'system', metadata = {}) {
  const result = h.ctx.store.msg.insert.run(`dm-${window}`, role, content, ts, JSON.stringify(metadata));
  return Number(result.lastInsertRowid);
}

async function read(h, route) {
  const response = await h.request('GET', route);
  assert.equal(response.status, 200);
  return response.json();
}

async function allPages(h, route, limit) {
  const rows = [], pages = [];
  let before;
  for (let i = 0; i < 30; i++) {
    const page = await read(h, `${route}${route.includes('?') ? '&' : '?'}limit=${limit}${before ? `&before=${before}` : ''}`);
    assert.ok(page.messages.length <= limit, '每个合页都不超过limit');
    assert.ok(page.messages.length || page.older === null, '有older的合页不许空');
    rows.unshift(...page.messages); pages.push(page);
    if (!page.older) return { rows, pages };
    assert.notEqual(page.older, before);
    before = page.older;
  }
  assert.fail('paging did not reach the oldest row');
}

test('the injected private-file checker is asked about the home token file', {
  skip: process.platform !== 'win32' && 'the fake checker is only injected on win32',
}, async t => {
  const h = await fixture(t);
  await h.issue();
  const asked = h.privateFiles.calls.filter(call => call.operation === 'read'
    && call.paths.includes(path.resolve(h.dir, 'auth.json')));
  assert.ok(asked.length >= 1, 'the home gate asked about its token file');
});

test('member App retries file only at home, never write a local user row, and the home archive is searchable', async t => {
  const { home, peer } = await member(t);
  const clientMessageId = randomUUID();
  const body = { message: 'archive-member-only-word', clientMessageId };
  const first = await peer.request('POST', '/api/agent/member-window/chat', body);
  assert.equal(first.status, 200);
  const dmId = (await first.json()).dmId;
  assert.equal((await peer.request('POST', '/api/agent/member-window/chat', body)).status, 200);
  assert.equal(peer.ctx.store.msg.all.all('dm-member-window').filter(row => row.role === 'user').length, 0);
  const rows = home.ctx.store.msg.all.all('dm-home-window').filter(row => row.role === 'user');
  assert.equal(rows.length, 1);
  assert.equal(JSON.parse(rows[0].metadata).dmId, dmId);
  assert.equal(JSON.parse(rows[0].metadata).clientMessageId, clientMessageId);
  const backup = runDailyBackup({ db: home.ctx.store.db, dbPath: path.join(home.dir, 'store.db') });
  assert.equal(home.ctx.conversationArchive.backfill(backup).ready, true);
  const token = peer.ctx.scopedTokens.create('member-window');
  const recall = await peer.request('GET', '/api/windows/self/recall?term=archive-member-only-word', undefined, token);
  assert.equal(recall.status, 200);
  assert.match((await recall.json()).output, /archive-member-only-word/);
  const activity = createRecentActivity({ manager: peer.ctx.manager, identity: peer.ctx.identity, hub: peer.ctx.hub });
  assert.equal(activity().direct['member-window'], undefined, '她发出时不借本机user行记钟点');
  peer.ctx.manager.emit('done', { agent: 'member-window', text: 'reply-clock-proof', caller: 'dm:home',
    background: true, showReply: true, turn: { id: 'reply-clock-turn', items: [] } });
  const reply = peer.ctx.store.msg.all.all('dm-member-window').find(row => row.content === 'reply-clock-proof');
  assert.equal(activity().direct['member-window'], reply.ts, '鼠回完以后原本机读口的最近私聊钟点动了');
});

for (const identity of ['own', 'foreign', 'local', 'unknown', 'revoked', 'missing', 'process', 'phone', 'server']) {
  for (const endpoint of ['history', 'matches']) test(`home DM read gate: ${endpoint}, ${identity}`, async t => {
    const h = await fixture(t, { agents: [LOCAL] }), key = await h.issue();
    await h.register(key.key, 'peer-device', 'home-window', 'peer-mouse');
    row(h, 'home-window', 'only-private-word', '2026-11-01T00:00:00.000Z', 'assistant', { replyPairId: 'private-pair' });
    let token = key.key, id = 'home-window';
    if (identity === 'foreign') {
      const other = await h.issue();
      await h.register(other.key, 'other-device', 'other-window', 'other-mouse');
      token = other.key;
    } else if (identity === 'local') id = LOCAL.id;
    else if (identity === 'unknown') id = 'unknown-window';
    else if (identity === 'revoked') assert.equal((await h.request('DELETE', `/api/device-keys/${key.id}`)).status, 200);
    else if (identity === 'missing') token = null;
    else if (identity === 'process') token = h.ctx.scopedTokens.create(LOCAL.id);
    else if (identity === 'phone') {
      const code = await (await h.request('POST', '/api/phone/codes')).json();
      token = (await (await h.request('POST', '/api/phone/pair', { code: code.code }, null)).json()).token;
    } else if (identity === 'server') token = TOKEN;
    const isMatch = endpoint === 'matches';
    const prefix = identity === 'phone' && !isMatch ? '/api/v1' : '/api';
    const response = await h.request(isMatch ? 'POST' : 'GET', `${prefix}/agent/${id}/history${isMatch ? '/matches' : ''}`,
      isMatch ? ['replyPairId:private-pair', 'dmId:missing-pair'] : undefined, token);
    const expected = { own: 200, foreign: 403, local: 403, unknown: 403, revoked: 401, missing: 401,
      process: 403, phone: isMatch ? 403 : 200, server: 200 };
    assert.equal(response.status, expected[identity]);
    const body = await response.text();
    if (response.ok) {
      if (isMatch) assert.deepEqual(JSON.parse(body), [true, false]);
      else assert.match(body, /only-private-word/);
    } else assert.doesNotMatch(body, /only-private-word|true|false/);
    assert.equal(fs.readFileSync(path.join(h.dir, 'server-log.jsonl'), 'utf8').includes('only-private-word'), false);
  });
}

test('home DM history merges by valid identities, keeps identical different messages and original local row ids', async t => {
  const { home, peer } = await member(t);
  row(home, 'home-window', 'phone-only', '2026-11-01T00:00:02.000Z', 'user', { dmId: 'phone-id', clientMessageId: 'client-id' });
  row(home, 'home-window', 'home-authoritative', '2026-11-01T00:00:04.000Z', 'assistant', { replyPairId: 'reply-id' });
  row(home, 'home-window', 'identical', '2026-11-01T00:00:05.000Z', 'user', { dmId: 'different-id' });
  row(peer, 'member-window', 'old-stopgap', '2026-11-01T00:00:02.000Z', 'user', { dmId: 'phone-id' });
  row(peer, 'member-window', 'local-reply', '2026-11-01T00:00:04.000Z', 'assistant', { replyPairId: 'reply-id', turn: { id: 'trace-proof', items: [] } });
  const command = row(peer, 'member-window', '!command-output', '2026-11-01T00:00:03.000Z');
  row(peer, 'member-window', 'identical', '2026-11-01T00:00:06.000Z', 'user', { dmId: 'local-only-id' });
  row(peer, 'member-window', 'old-unpaired-reply', '2026-11-01T00:00:07.000Z', 'assistant');
  const page = await read(peer, ROUTE);
  assert.deepEqual(page.messages.map(row => row.content), ['phone-only', '!command-output', 'home-authoritative', 'identical', 'identical', 'old-unpaired-reply']);
  assert.equal(page.messages[1].id, command);
  assert.equal(new Set(page.messages.map(row => row.id)).size, page.messages.length);
  assert.equal(JSON.parse(page.messages[2].metadata).turn.id, 'trace-proof');
  assert.equal(JSON.parse(page.messages[0].metadata).clientMessageId, 'client-id');
  assert.deepEqual((await read(peer, ROUTE)).messages.map(row => row.id), page.messages.map(row => row.id));
});

for (const localTime of ['00', '09']) test(`cross-page reply pairing uses the entire local channel: local=${localTime}`, async t => {
  const { home, peer } = await member(t);
  const times = localTime === '09' ? ['06', '07', '08'] : ['02', '04', '06', '08'];
  for (const time of times) row(home, 'home-window', `home-${time}`, `2026-11-01T00:00:${time}.000Z`,
    'assistant', time === '06' ? { replyPairId: 'cross-pair' } : {});
  row(peer, 'member-window', 'local-paired', `2026-11-01T00:00:${localTime}.000Z`, 'assistant',
    { replyPairId: 'cross-pair', turn: { id: 'cross-trace', items: [] } });
  row(peer, 'member-window', 'older-local', '2026-10-01T00:00:00.000Z');
  row(peer, 'member-window', 'send-failed-local', '2026-11-01T00:00:01.000Z', 'assistant', { replyPairId: 'not-at-home' });
  const { rows } = await allPages(peer, ROUTE, 2);
  assert.equal(rows.filter(row => row.content === 'home-06').length, 1);
  assert.equal(rows.some(row => row.content === 'local-paired'), false);
  assert.equal(JSON.parse(rows.find(row => row.content === 'home-06').metadata).turn.id, 'cross-trace');
  assert.equal(rows.filter(row => row.content === 'send-failed-local').length, 1);
  assert.equal(rows[0].content, 'older-local');
  assert.equal(rows.length, times.length + 2);
  if (localTime === '09') {
    assert.deepEqual(rows.slice(-3).map(row => row.content), ['home-06', 'home-07', 'home-08']);
    assert.ok(home.requests.some(request => request.method === 'POST' && request.url === `${HOME}/matches`));
  }
});

test('whole-turn and mid-turn replies share their UUID with the home row and keep turn data', async t => {
  const { home, peer } = await member(t);
  peer.ctx.manager.emit('done', { agent: 'member-window', text: 'whole-turn', caller: 'dm:home',
    background: true, showReply: true, turn: { id: 'whole-trace', items: [] } });
  assert.equal((await peer.request('POST', '/api/dm/member-window/post', { content: 'mid-turn' })).status, 200);
  await until(() => home.ctx.store.msg.all.all('dm-home-window').length === 2);
  const local = peer.ctx.store.msg.all.all('dm-member-window');
  const remote = home.ctx.store.msg.all.all('dm-home-window');
  for (const item of local) {
    const key = JSON.parse(item.metadata).replyPairId;
    assert.match(key, UUID);
    assert.equal(JSON.parse(remote.find(row => row.content === item.content).metadata).replyPairId, key);
  }
  assert.notEqual(JSON.parse(local[0].metadata).replyPairId, JSON.parse(local[1].metadata).replyPairId);
  const result = await read(peer, ROUTE);
  assert.deepEqual(result.messages.map(row => row.content), ['whole-turn', 'mid-turn']);
  assert.equal(JSON.parse(result.messages[0].metadata).turn.id, 'whole-trace');
  const recent = createRecentActivity({ manager: peer.ctx.manager, identity: peer.ctx.identity, hub: peer.ctx.hub })();
  assert.equal(recent.direct['member-window'], local.at(-1).ts);
});

for (const mode of ['503', '403', '401', 'timeout', 'bad-json', 'missing-id', 'missing-older']) {
  test(`home unavailable is visible on latest and fails older: ${mode}`, async t => {
    const { home, peer } = await member(t);
    for (let i = 0; i < 4; i++) row(home, 'home-window', `home-${i}`, `2026-11-01T00:00:0${i + 1}.000Z`, 'user');
    row(peer, 'member-window', 'local-process', '2026-11-01T00:00:05.000Z');
    const normal = await read(peer, `${ROUTE}?limit=2`);
    peer.ctx.homeBridge.timing.data = 40;
    home.intercept = (req, res) => {
      if (!req.url.startsWith(`${HOME}?`)) return false;
      if (mode === 'timeout') return true;
      res.setHeader('Content-Type', 'application/json');
      if (/^\d+$/.test(mode)) res.writeHead(Number(mode));
      if (mode === 'bad-json') res.end('{');
      else if (mode === 'missing-id') res.end(JSON.stringify({ messages: [{ content: 'bad', role: 'user', ts: '2026-11-01', metadata: '{}' }], older: null }));
      else if (mode === 'missing-older') res.end(JSON.stringify({ messages: [] }));
      else res.end('{"error":"unavailable"}');
      return true;
    };
    const offline = await read(peer, `${ROUTE}?limit=2`);
    assert.deepEqual(offline.messages.map(row => row.content), ['local-process', '家现在连不上，别处发给它的私聊暂时看不到。家连通后刷新会恢复。']);
    assert.ok(offline.messages.every(row => typeof row.id === 'string'));
    assert.notEqual(offline.older, null);
    assert.deepEqual((await read(peer, `${ROUTE}?limit=2`)).messages.map(row => row.id), offline.messages.map(row => row.id));
    for (const before of [normal.older, offline.older]) {
      const response = await peer.request('GET', `${ROUTE}?limit=2&before=${before}`);
      assert.equal(response.status >= 500, true);
      assert.equal(Object.hasOwn(await response.json(), 'messages'), false);
    }
    assert.equal(peer.ctx.store.msg.all.all('dm-member-window').length, 1, '说明行不落库');
  });
}

test('real renderer mergeLatest replaces outage rows and resumes the original home cursor after recovery', async t => {
  const { emptyHeld, mergeLatest, prependPage } = await import('../desktop/renderer/src/pagedHistory.js');
  const { home, peer } = await member(t);
  for (let i = 0; i < 5; i++) row(home, 'home-window', `old-${i}`, `2026-11-01T00:00:0${i + 1}.000Z`, 'user');
  const local = row(peer, 'member-window', 'local-process', '2026-11-01T00:00:07.000Z');
  row(peer, 'member-window', 'local-older', '2026-10-01T00:00:00.000Z');
  const normal = await read(peer, `${ROUTE}?limit=2`);
  assert.deepEqual(normal.messages.map(row => row.content), ['old-4', 'local-process']);
  const continued = await read(peer, `${ROUTE}?limit=2&before=${normal.older}`);
  assert.deepEqual(continued.messages.map(row => row.content), ['old-2', 'old-3']);
  const byId = row => row.id;
  let held = mergeLatest(emptyHeld(), normal.messages, normal.older, byId);
  home.intercept = (req, res) => {
    if (!req.url.startsWith(`${HOME}?`)) return false;
    res.writeHead(503); res.end(); return true;
  };
  const offline = await read(peer, `${ROUTE}?limit=2`);
  held = mergeLatest(held, offline.messages, offline.older, byId);
  row(home, 'home-window', 'arrived-during-outage', '2026-11-01T00:00:08.000Z', 'user');
  home.intercept = null;
  const recovered = await read(peer, `${ROUTE}?limit=2`);
  held = mergeLatest(held, recovered.messages, recovered.older, byId);
  const older = await read(peer, `${ROUTE}?limit=2&before=${held.older}`);
  held = prependPage(held, older, byId);
  assert.equal(held.rows.filter(row => row.content === 'arrived-during-outage').length, 1);
  assert.equal(held.rows.some(row => row.content.includes('家现在连不上')), false);
  assert.equal(new Set(held.rows.map(byId)).size, held.rows.length);
  assert.equal(recovered.messages.find(row => row.content === 'local-process').id, local);
  assert.equal(offline.messages.some(row => normal.messages.some(online => online.id === row.id)), false);
});

for (const value of [undefined, '', 17]) test(`invalid pairing stays separate: ${String(value)}`, async t => {
  const { home, peer } = await member(t);
  row(home, 'home-window', 'same-without-valid-pair', '2026-11-01T00:00:01.000Z', 'assistant', { replyPairId: value });
  row(peer, 'member-window', 'same-without-valid-pair', '2026-11-01T00:00:01.000Z', 'assistant', { replyPairId: value });
  assert.equal((await read(peer, ROUTE)).messages.filter(row => row.content === 'same-without-valid-pair').length, 2);
});

test('malformed composite cursors and the old local cursor return invalid_before; the home rejection stays 400', async t => {
  const { home, peer } = await member(t);
  for (let i = 0; i < 4; i++) row(home, 'home-window', `home-${i}`, `2026-11-01T00:00:0${i + 1}.000Z`, 'user');
  row(peer, 'member-window', 'local-1', '2026-10-01T00:00:00.000Z');
  row(peer, 'member-window', 'local-2', '2026-10-02T00:00:00.000Z');
  const old = await read(peer, `${ROUTE}?localSessionId=none&limit=1`);
  assert.equal(old.older, null);
  const oldCursor = Buffer.from(JSON.stringify({ v: 1, c: 'dm-member-window', s: null, ts: '2026-10-02T00:00:00.000Z', id: 2 })).toString('base64url');
  for (const before of ['!', oldCursor, Buffer.from('{"v":2}').toString('base64url')]) {
    const response = await peer.request('GET', `${ROUTE}?before=${encodeURIComponent(before)}`);
    assert.equal(response.status, 400);
    assert.deepEqual(await response.json(), { error: 'invalid_before' });
  }
  const first = await read(peer, `${ROUTE}?limit=2`);
  for (const s of [1, { id: 1, ts: 'bad-time' }, { id: 1, ts: '2026-11-01T00:00:01.000Z', extra: true }]) {
    const cursor = JSON.parse(Buffer.from(first.older, 'base64url'));
    cursor.h.s = s;
    const before = Buffer.from(JSON.stringify(cursor)).toString('base64url');
    assert.equal((await peer.request('GET', `${ROUTE}?limit=2&before=${before}`)).status, 400);
  }
  home.intercept = (req, res) => {
    if (!req.url.startsWith(`${HOME}?`) || !req.url.includes('before=')) return false;
    res.writeHead(400, { 'Content-Type': 'application/json' }); res.end('{"error":"invalid_before"}'); return true;
  };
  const rejected = await peer.request('GET', `${ROUTE}?before=${first.older}`);
  assert.equal(rejected.status, 400);
  assert.deepEqual(await rejected.json(), { error: 'invalid_before' });
});

for (const mode of ['503', 'bad']) test(`unmatched pair lookup cannot pretend absent: ${mode}`, async t => {
  const { home, peer } = await member(t);
  for (let i = 0; i < 4; i++) row(home, 'home-window', `home-${i}`, `2026-11-01T00:00:0${i * 2 + 1}.000Z`, 'user');
  row(peer, 'member-window', 'unmatched-recent', '2026-11-01T00:00:06.000Z', 'assistant', { replyPairId: 'recent-id' });
  row(peer, 'member-window', 'unmatched-older', '2026-11-01T00:00:02.000Z', 'assistant', { replyPairId: 'older-id' });
  const normal = await read(peer, `${ROUTE}?limit=2`);
  const next = await read(peer, `${ROUTE}?limit=2&before=${normal.older}`);
  let failedMatches = 0;
  home.intercept = (req, res) => {
    if (new URL(req.url, home.base).pathname !== `${HOME}/matches`) return false;
    failedMatches++;
    res.writeHead(mode === '503' ? 503 : 200, { 'Content-Type': 'application/json' });
    res.end(mode === '503' ? '{"error":"down"}' : '["not-a-boolean"]'); return true;
  };
  const offline = await read(peer, `${ROUTE}?limit=2`);
  assert.equal(offline.messages.some(row => row.content.includes('家现在连不上')), true);
  assert.equal(offline.messages.some(row => row.content.startsWith('home-')), false);
  const latestFailures = failedMatches;
  assert.ok(latestFailures > 0);
  assert.equal((await peer.request('GET', `${ROUTE}?limit=2&before=${next.older}`)).status, 502);
  assert.ok(failedMatches > latestFailures);
});

test('local database read failure returns an error, not a home-only page', async t => {
  const { home, peer } = await member(t);
  row(home, 'home-window', 'home-private', '2026-11-01T00:00:00.000Z', 'user');
  peer.ctx.store.db.exec('ALTER TABLE messages RENAME TO hidden_messages');
  try {
    const response = await peer.request('GET', ROUTE);
    assert.equal(response.status, 500);
    assert.deepEqual(await response.json(), { error: 'local_history_unavailable' });
  } finally { peer.ctx.store.db.exec('ALTER TABLE hidden_messages RENAME TO messages'); }
});

test('a failing device predicate returns forbidden without content, paths, or existence bits', async t => {
  const home = await fixture(t), key = await home.issue();
  await home.register(key.key, 'peer-device', 'home-window', 'peer-mouse');
  row(home, 'home-window', 'private-predicate-word', '2026-11-01T00:00:00.000Z', 'user', { dmId: 'private-id' });
  const list = home.ctx.manager.list;
  home.ctx.manager.list = () => { throw new Error('/private/predicate-word'); };
  try {
    for (const [method, route, body] of [['GET', HOME, undefined], ['POST', `${HOME}/matches`, ['dmId:private-id']]]) {
      const response = await home.request(method, route, body, key.key);
      assert.equal(response.status, 403);
      assert.deepEqual(await response.json(), { error: 'forbidden' });
    }
  } finally { home.ctx.manager.list = list; }
  assert.doesNotMatch(fs.readFileSync(path.join(home.dir, 'server-log.jsonl'), 'utf8'), /private-predicate-word|\/private\/predicate-word/);
});

test('450 rows, equal timestamps, and earlier local rows paginate exactly once', async t => {
  const { home, peer } = await member(t);
  for (let i = 0; i < 450; i++) row(home, 'home-window', `number-${i}`, '2026-11-01T00:00:00.000Z', 'user', { dmId: `dm-${i}` });
  row(peer, 'member-window', 'local-earlier', '2026-10-01T00:00:00.000Z');
  const { rows, pages } = await allPages(peer, ROUTE, 200);
  assert.equal(rows.length, 451);
  assert.equal(pages.length, 3);
  assert.equal(new Set(rows.map(row => row.id)).size, rows.length);
  assert.deepEqual(rows.slice(1).map(row => row.content), Array.from({ length: 450 }, (_, i) => `number-${i}`));
});

test('empty home is not an outage; session filtering stays local and process history access stays forbidden', async t => {
  const { home, peer } = await member(t);
  const local = row(peer, 'member-window', 'local-only', '2026-11-01T00:00:00.000Z', 'system', { localSessionId: 'session-proof' });
  const empty = await read(peer, ROUTE);
  assert.deepEqual(empty.messages.map(row => [row.id, row.content]), [[local, 'local-only']]);
  assert.equal(empty.older, null);
  row(home, 'home-window', 'must-not-enter-session', '2026-11-01T00:00:01.000Z', 'user');
  const response = await peer.request('GET', `${ROUTE}?localSessionId=session-proof`);
  assert.equal(response.status, 200);
  assert.deepEqual((await response.json()).messages.map(row => row.content), ['local-only']);
  const token = peer.ctx.scopedTokens.create('member-window');
  assert.equal((await peer.request('GET', `${ROUTE}?localSessionId=session-proof`, undefined, token)).status, 403);
});

test('history and match data capabilities reject bad shapes before leaving and never open for external homes', async t => {
  const { home, peer } = await member(t);
  const reads = () => home.requests.filter(row => row.url.startsWith(HOME)).length;
  const before = reads();
  for (const endpoint of [`${HOME}?limit=0`, `${HOME}?limit=201`, `${HOME}?before=!`, `${HOME}?extra=1`]) {
    await assert.rejects(peer.ctx.homeBridge.requestData('get', endpoint), { code: 'unsupported_endpoint' });
  }
  for (const body of [{ keys: ['dmId:a'] }, [''], [7], Array.from({ length: 201 }, () => 'dmId:a')]) {
    await assert.rejects(peer.ctx.homeBridge.requestData('post', `${HOME}/matches`, body), { code: 'unsupported_endpoint' });
  }
  assert.equal(reads(), before);
  for (const body of [{ keys: ['dmId:a'] }, [''], [7], Array.from({ length: 201 }, () => 'dmId:a')]) {
    assert.equal((await home.request('POST', `${HOME}/matches`, body)).status, 400);
  }
  assert.equal((await home.request('POST', `${HOME}/matches?extra=1`, ['dmId:a'])).status, 400);
  peer.ctx.homeBridge.config.kind = 'external';
  peer.ctx.homeBridge.connection.kind = 'external';
  await assert.rejects(peer.ctx.homeBridge.requestData('get', HOME), { code: 'unsupported_endpoint' });
  await assert.rejects(peer.ctx.homeBridge.requestData('post', `${HOME}/matches`, ['dmId:a']), { code: 'unsupported_endpoint' });
  const local = row(peer, 'member-window', 'external-local-history', '2026-11-01T00:00:00.000Z');
  const page = await read(peer, ROUTE);
  assert.deepEqual(page.messages.map(row => [row.id, row.content]), [[local, 'external-local-history']]);
});

test('private history responses are not stored in a browser cache', async t => {
  const h = await fixture(t, { agents: [LOCAL] });
  row(h, LOCAL.id, 'history-cache-secret', '2026-11-01T00:00:00.000Z');
  const response = await h.request('GET', `/api/agent/${LOCAL.id}/history`);
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('cache-control'), 'no-store');
  assert.match(JSON.stringify(await response.json()), /history-cache-secret/);
});

test('a native member window without a home address keeps the original local reader', async t => {
  const h = await fixture(t, { homeBridge: { kind: 'mousecrew', privateUrl: 'http://127.0.0.1:1',
    publicUrl: 'http://127.0.0.1:1', tokenFile: 'unused-token-file' }, agents: [LOCAL] });
  const id = row(h, LOCAL.id, 'no-address-local', '2026-11-01T00:00:00.000Z');
  const result = await read(h, `/api/agent/${LOCAL.id}/history`);
  assert.deepEqual(result.messages.map(row => [row.id, row.content]), [[id, 'no-address-local']]);
  assert.equal(result.older, null);
});

test('oversized local range stays bounded and every row survives real renderer pagination and refresh', async t => {
  const { emptyHeld, mergeLatest, prependPage, PAGE_CAP_ROWS } = await import('../desktop/renderer/src/pagedHistory.js');
  const { home, peer } = await member(t);
  row(home, 'home-window', 'home-word-before-many-process-rows', '2026-11-01T00:00:00.000Z', 'user');
  for (let i = 0; i <= PAGE_CAP_ROWS; i++) {
    row(peer, 'member-window', `process-${i}`, '2026-11-01T00:00:01.000Z');
  }
  const { rows, pages } = await allPages(peer, ROUTE, 200);
  assert.equal(rows.length, PAGE_CAP_ROWS + 2);
  assert.equal(new Set(rows.map(row => row.id)).size, rows.length);
  assert.equal(rows.filter(row => row.content === 'home-word-before-many-process-rows').length, 1);
  assert.equal(rows.filter(row => row.content.startsWith('process-')).length, PAGE_CAP_ROWS + 1);
  const byId = row => row.id;
  let held = mergeLatest(emptyHeld(), pages[0].messages, pages[0].older, byId);
  for (const page of pages.slice(1)) held = prependPage(held, page, byId);
  const homeRow = held.rows.find(row => row.content === 'home-word-before-many-process-rows');
  const visible = new Set([homeRow.id]);
  for (let i = 0; i < 2; i++) {
    const latest = await read(peer, `${ROUTE}?limit=200`);
    held = mergeLatest(held, latest.messages, latest.older, byId, visible);
    assert.equal(held.rows.some(row => row.id === homeRow.id), true, '刷新不丢正在看的家原话');
    assert.equal(held.older, null);
  }
});

test('a dense local range cannot advance the home cursor before all 200 home rows are shown', async t => {
  const { home, peer } = await member(t);
  const base = Date.parse('2026-11-01T00:00:00.000Z');
  for (let i = 0; i < 200; i++) row(home, 'home-window', `home-dense-${i}`, new Date(base + i * 10).toISOString(), 'user');
  for (let i = 0; i < 1001; i++) row(peer, 'member-window', `local-dense-${i}`, new Date(base + i * 2).toISOString());
  const { rows } = await allPages(peer, ROUTE, 200);
  assert.equal(rows.filter(row => row.content.startsWith('home-dense-')).length, 200);
  assert.equal(rows.filter(row => row.content.startsWith('local-dense-')).length, 1001);
  assert.equal(new Set(rows.map(row => row.id)).size, 1201);
  assert.ok(rows.every((row, index) => index === 0 || rows[index - 1].ts <= row.ts));
});

test('external home history uses only the original local pager', async t => {
  const { home, peer } = await member(t, 'external');
  const id = row(peer, 'member-window', 'external-local-only', '2026-11-01T00:00:00.000Z');
  const requests = home.requests.length;
  const page = await read(peer, ROUTE);
  assert.deepEqual(page.messages.map(row => row.content), ['external-local-only']);
  assert.equal(page.messages[0].id, id);
  assert.equal(page.older, null);
  assert.equal(home.requests.length, requests, 'external history never asks the home');
});

test('latest home page resumes at the local time anchor after a new message fills the page', async t => {
  const { home, peer } = await member(t);
  const base = Date.parse('2026-11-01T00:00:00.000Z');
  row(home, 'home-window', 'home-before-process', new Date(base).toISOString(), 'user');
  for (let i = 0; i < 201; i++) row(peer, 'member-window', `process-${i}`, new Date(base + 1000 + i).toISOString());
  const first = await read(peer, `${ROUTE}?limit=200`);
  assert.equal(first.messages.length, 200);
  assert.equal(first.messages.some(row => row.content === 'home-before-process'), false);
  row(home, 'home-window', 'new-home-after-page', new Date(base + 5000).toISOString(), 'user');
  const older = await read(peer, `${ROUTE}?limit=200&before=${first.older}`);
  assert.deepEqual(older.messages.map(row => row.content), ['home-before-process', 'process-0']);
  assert.equal(older.older, null);
  assert.equal(new Set([...older.messages, ...first.messages].map(row => row.id)).size, 202);
});

test('latest home time anchor survives eviction from several new home pages without replaying new messages', async t => {
  const { home, peer } = await member(t);
  const base = Date.parse('2026-11-01T00:00:00.000Z');
  for (let i = 0; i < 6; i++) row(home, 'home-window', `home-old-${i}`, new Date(base + i * 1000).toISOString(), 'user');
  row(peer, 'member-window', 'local-after-old-home', new Date(base + 8000).toISOString());
  const first = await read(peer, `${ROUTE}?limit=2`);
  assert.deepEqual(first.messages.map(row => row.content), ['home-old-5', 'local-after-old-home']);
  assert.notEqual(JSON.parse(Buffer.from(first.older, 'base64url')).h.s, null);
  for (let i = 0; i < 6; i++) row(home, 'home-window', `home-new-${i}`, new Date(base + 20000 + i * 1000).toISOString(), 'user');
  const older = [];
  let before = first.older;
  for (let i = 0; before && i < 20; i++) {
    const page = await read(peer, `${ROUTE}?limit=2&before=${before}`);
    assert.ok(page.messages.length <= 2);
    older.unshift(...page.messages);
    assert.notEqual(page.older, before);
    before = page.older;
  }
  assert.equal(before, null);
  assert.deepEqual(older.map(row => row.content), Array.from({ length: 5 }, (_, i) => `home-old-${i}`));
  assert.equal(new Set([...older, ...first.messages].map(row => row.id)).size, 7);
});

test('real renderer refresh halfway through a dense local range keeps an old cursor usable after home adds a message', async t => {
  const { emptyHeld, mergeLatest, prependPage } = await import('../desktop/renderer/src/pagedHistory.js');
  const { home, peer } = await member(t);
  const base = Date.parse('2026-11-01T00:00:00.000Z');
  row(home, 'home-window', 'home-before-halfway', new Date(base).toISOString(), 'user');
  for (let i = 0; i < 401; i++) row(peer, 'member-window', `process-${i}`, new Date(base + 1000 + i).toISOString());
  const byId = row => row.id;
  const first = await read(peer, `${ROUTE}?limit=200`);
  let held = mergeLatest(emptyHeld(), first.messages, first.older, byId);
  held = prependPage(held, await read(peer, `${ROUTE}?limit=200&before=${held.older}`), byId);
  const beforeRefresh = held.older;
  assert.notEqual(beforeRefresh, null);
  row(home, 'home-window', 'home-arrives-halfway', new Date(base + 5000).toISOString(), 'user');
  const latest = await read(peer, `${ROUTE}?limit=200`);
  held = mergeLatest(held, latest.messages, latest.older, byId);
  assert.equal(held.older, beforeRefresh, '真刷新保留较深的旧记号');
  for (let i = 0; held.older && i < 20; i++) {
    held = prependPage(held, await read(peer, `${ROUTE}?limit=200&before=${held.older}`), byId);
  }
  assert.equal(held.older, null);
  assert.deepEqual(held.rows.map(row => row.content), ['home-before-halfway',
    ...Array.from({ length: 401 }, (_, i) => `process-${i}`), 'home-arrives-halfway']);
  assert.equal(new Set(held.rows.map(byId)).size, 403);
});

for (const limit of [1, 2, 3]) test(`hidden local replies preserve full chronological order across pages: limit=${limit}`, async t => {
  const { home, peer } = await member(t);
  row(home, 'home-window', 'phone', '2026-11-01T00:00:36.168Z', 'user', { dmId: 'phone-id' });
  row(home, 'home-window', 'reply-phone', '2026-11-01T00:00:37.193Z', 'assistant', { replyPairId: 'phone-pair' });
  row(home, 'home-window', 'member', '2026-11-01T00:00:37.242Z', 'user', { dmId: 'member-id' });
  row(home, 'home-window', 'reply-member', '2026-11-01T00:00:38.200Z', 'assistant', { replyPairId: 'member-pair' });
  row(peer, 'member-window', 'session-separator', '2026-11-01T00:00:37.176Z');
  row(peer, 'member-window', 'local-reply-phone', '2026-11-01T00:00:37.192Z', 'assistant', { replyPairId: 'phone-pair' });
  row(peer, 'member-window', 'local-reply-member', '2026-11-01T00:00:38.199Z', 'assistant', { replyPairId: 'member-pair' });
  const baseline = await allPages(peer, ROUTE, 200);
  assert.deepEqual(baseline.rows.map(row => row.content), ['phone', 'session-separator', 'reply-phone', 'member', 'reply-member']);
  const paged = await allPages(peer, ROUTE, limit);
  assert.deepEqual(paged.rows, baseline.rows);
});

for (const limit of [1, 200]) test(`fully hidden local replies cannot erase the latest real renderer history: limit=${limit}`, async t => {
  const { emptyHeld, mergeLatest, prependPage } = await import('../desktop/renderer/src/pagedHistory.js');
  const { home, peer } = await member(t);
  const base = Date.parse('2026-11-01T00:00:00.000Z');
  for (let i = 0; i < limit; i++) {
    row(home, 'home-window', `home-reply-${i}`, new Date(base + 6000 + i).toISOString(), 'assistant', { replyPairId: `pair-${i}` });
    row(peer, 'member-window', `local-reply-${i}`, new Date(base + 9000 + i).toISOString(), 'assistant',
      { replyPairId: `pair-${i}`, turn: { id: `trace-${i}`, items: [] } });
  }
  row(home, 'home-window', 'home-07', new Date(base + 7000).toISOString(), 'user');
  row(home, 'home-window', 'home-08', new Date(base + 8000).toISOString(), 'user');
  row(peer, 'member-window', 'separator', new Date(base + 5000).toISOString());
  const first = await read(peer, `${ROUTE}?limit=${limit}`);
  assert.ok(first.messages.length > 0, '有家原话的最新页不能被隐藏本机行做成空');
  const byId = row => row.id;
  let held = mergeLatest(emptyHeld(), first.messages, first.older, byId);
  assert.ok(held.rows.length > 0, '真mergeLatest不把手上历史清空');
  for (let i = 0; held.older && i < 20; i++) {
    const page = await read(peer, `${ROUTE}?limit=${limit}&before=${held.older}`);
    assert.ok(page.messages.length <= limit);
    assert.ok(page.messages.length || page.older === null, '有older的合页不许空');
    held = prependPage(held, page, byId);
  }
  assert.equal(held.older, null);
  assert.deepEqual(held.rows.map(row => row.content), ['separator',
    ...Array.from({ length: limit }, (_, i) => `home-reply-${i}`), 'home-07', 'home-08']);
  assert.equal(new Set(held.rows.map(byId)).size, limit + 3);
  assert.equal(JSON.parse(held.rows[1].metadata).turn.id, 'trace-0');
});

test('partially hidden local pages keep unscanned newer process rows ahead of home rows', async t => {
  const { home, peer } = await member(t);
  for (const time of ['04', '08', '12']) row(home, 'home-window', `home-${time}`, `2026-11-01T00:00:${time}.000Z`,
    'assistant', time === '04' ? { replyPairId: 'mixed-pair' } : {});
  row(peer, 'member-window', 'process-18', '2026-11-01T00:00:18.000Z');
  row(peer, 'member-window', 'hidden-19', '2026-11-01T00:00:19.000Z', 'assistant', { replyPairId: 'mixed-pair' });
  row(peer, 'member-window', 'process-20', '2026-11-01T00:00:20.000Z');
  const baseline = await allPages(peer, ROUTE, 200);
  assert.deepEqual(baseline.rows.map(row => row.content), ['home-04', 'home-08', 'home-12', 'process-18', 'process-20']);
  assert.deepEqual((await allPages(peer, ROUTE, 2)).rows, baseline.rows);
});
