'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const MemoryRecallLog = require('../src/lib/MemoryRecallLog');
const conversationScope = require('../kit/core/conversationArchive/conversationScope');
const { pair, addSide, until, ITEM, QUOTE } = require('./home-memory-fixture.cjs');

const PREFIX = '【记忆库翻出来的旧事，不是她刚说的话】';
const ASK = '鲸鱼风铃后来还会响吗？';
const LOCAL = { partition: '', workspaceId: 'seat' };
const add = (client, item = ITEM) => client.callTool({ name: 'memory_add', arguments: item });
const search = client => client.callTool({ name: 'memory_search', arguments: { query: '风铃' } });
const library = h => h.ctx.manager.deps.getMemory();
const memoryCalls = h => h.requests.filter(request => /\/memory\/(?:add|search|recall)$/.test(request.url));

function seedLocal(peer) {
  peer.ctx.store.msg.insert.run('dm-member', 'user', QUOTE, new Date().toISOString(), '{}');
  peer.backfill();
  const [entry] = library(peer).write(LOCAL, [{ content: '成员本机的鲸鱼风铃旧条目，不能混进家里的结果。',
    title: '本机旧条目', triggers: ['鲸鱼风铃'] }], { source: 'import' });
  assert.ok(entry.inserted);
  assert.equal(library(peer).list(LOCAL).length, 1);
}

function errorCode(result, code) {
  assert.equal(result.isError, true);
  assert.equal(result.structuredContent.code, code);
  assert.ok(result.content[0].text.length > code.length);
}

test('真实家和成员：MCP记在家、只翻家、家递私聊那一轮带家里的块并在家记日志', async t => {
  const { home, peer, scope } = await pair(t);
  seedLocal(peer);
  const client = await peer.client('member');
  const written = await add(client);
  assert.equal(written.isError, undefined, JSON.stringify(written));
  assert.match(written.content[0].text, /记下了/);
  assert.equal(library(home).list(scope).length, 1);
  assert.equal(library(peer).list(LOCAL).length, 1);
  const found = await search(client);
  assert.match(found.content[0].text, /橙色风铃/);
  assert.doesNotMatch(found.content[0].text, /本机旧条目/);
  const sent = await home.request('POST', '/api/agent/seat/chat', { message: ASK });
  assert.equal(sent.status, 200);
  const prompt = await until(() => peer.prompts.find(text => text.includes(ASK)), 'home dm reaches fake Pi')
    .catch(error => {
      t.diagnostic(JSON.stringify({ bridge: peer.ctx.homeBridge.status(), runtime: peer.ctx.manager.status(),
        requests: home.requests, log: peer.ctx.logbook.query({ limit: 20 }) }));
      throw error;
    });
  assert.match(prompt, /【记忆库翻出来的旧事，不是她刚说的话】/);
  assert.match(prompt, /橙色风铃/);
  assert.doesNotMatch(prompt, /本机旧条目/);
  const rows = new MemoryRecallLog(home.ctx.store).list(scope, 50);
  assert.equal(rows.length, 1);
  assert.equal(JSON.parse(rows[0].surfaced)[0].entryId, written.structuredContent.id);
  assert.equal(rows[0].message, ASK);
  assert.equal(library(peer).list(LOCAL).length, 1);
});

async function routedRecall(t, recipient) {
  const { home, peer, scope } = await pair(t);
  await addSide(home, peer);
  const client = await peer.client('member');
  assert.equal((await add(client)).isError, undefined);
  const statuses = [];
  home.intercept = (req, res) => {
    if (req.url.endsWith('/memory/recall')) res.once('finish', () => statuses.push(res.statusCode));
    return false;
  };
  assert.equal(peer.ctx.homeBridge.recordDmSent(recipient).recorded, true);
  assert.equal((await home.request('POST', '/api/agent/seat/chat', { message: ASK })).status, 200);
  const prompt = await until(() => peer.prompts.find(text => text.includes(ASK)), 'routed home dm');
  assert.deepEqual(['seat', 'seat-s11111111'].filter(id =>
    home.ctx.store.msg.all.all(`dm-${id}`).some(row => row.content === ASK)), ['seat']);
  const logs = new MemoryRecallLog(home.ctx.store).list(scope, 50);
  const original = home.ctx.store.msg.all.all('dm-seat').find(row => row.content === ASK);
  assert.equal(logs[0].message_id, original.id);
  assert.equal(logs[0].message, ASK);
  const windowId = recipient === 'member' ? 'seat' : 'seat-s11111111';
  assert.equal(logs[0].window_id, windowId);
  assert.equal(new MemoryRecallLog(home.ctx.store).windowState(windowId,
    peer.ctx.manager.runtime(recipient).localSessionId).seen.has(JSON.parse(logs[0].surfaced)[0].entryId), true);
  t.diagnostic(JSON.stringify({ recipient, messageId: logs[0].message_id, logMessage: logs[0].message }));
  return { statuses, rounds: logs.length, hasPrefix: prompt.includes(PREFIX), hasEntry: prompt.includes('橙色风铃') };
}

test('同鼠同设备家私聊按最近发信改投副窗，仍按原话真实归属召回并在家记一轮', async t => {
  const main = await routedRecall(t, 'member');
  const side = await routedRecall(t, 'member-side');
  t.diagnostic(JSON.stringify({ main, side }));
  assert.deepEqual(main, { statuses: [200], rounds: 1, hasPrefix: true, hasEntry: true });
  assert.deepEqual(side, main, '副窗同样应带家里记忆块且只记一轮');
});

test('成员记忆和召回开关照旧：memory_off/recall_off均不问家、不多写本机', async t => {
  const { home, peer } = await pair(t);
  const client = await peer.client('member');
  assert.equal((await add(client)).isError, undefined);
  assert.equal(memoryCalls(home).length, 1);
  peer.ctx.manager.get('member').memory = { library: false, recall: true };
  const before = memoryCalls(home).length;
  errorCode(await add(client), 'memory_off');
  peer.ctx.manager.get('member').memory = { library: true, recall: false };
  errorCode(await search(client), 'recall_off');
  assert.equal(memoryCalls(home).length, before);
  assert.equal(library(peer).list(LOCAL).length, 0);
});

for (const status of [403, 503]) test(`家回${status}时两工具明确报错，绝不退回本机旧库`, async t => {
  const { home, peer } = await pair(t);
  seedLocal(peer);
  home.intercept = (req, res) => {
    if (!/\/memory\//.test(req.url)) return false;
    res.writeHead(status, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: 'fixture_rejected' }));
    return true;
  };
  const client = await peer.client('member');
  const code = status === 403 ? 'home_rejected' : 'home_unreachable';
  errorCode(await add(client), code);
  errorCode(await search(client), code);
  assert.equal(library(peer).list(LOCAL).length, 1);
});

test('家确实停掉后记和翻都home_unreachable，成员旧库不增不混进回话', async t => {
  const { home, peer } = await pair(t);
  seedLocal(peer);
  const client = await peer.client('member');
  assert.equal((await add(client)).isError, undefined);
  await home.stop();
  errorCode(await add(client, { ...ITEM, content: '断开后这一条不应该落进成员本机。' }), 'home_unreachable');
  errorCode(await search(client), 'home_unreachable');
  assert.equal(library(peer).list(LOCAL).length, 1);
});

test('家三个门逐一只认权威bridged窗，未知窗口404、本机窗口409、自带范围400', async t => {
  const { home, key, scope } = await pair(t);
  const issued = await home.request('POST', '/api/device-keys', { name: '另一设备', issueId: randomUUID() });
  const otherKey = issued.body.key;
  const roster = await home.request('POST', '/api/group/roster', { device: 'other-device',
    entries: [{ id: 'other-mouse', name: '另一鼠', mouse: 'other-mouse', kind: 'main' }] }, otherKey);
  assert.equal(roster.status, 200);
  assert.equal(roster.body.accepted.length, 1);
  const otherDmId = randomUUID();
  home.ctx.store.msg.insert.run('dm-other-mouse', 'user', QUOTE, new Date().toISOString(),
    JSON.stringify({ dmId: otherDmId }));
  home.backfill();
  const { code } = home.ctx.phoneKeys.createCode();
  const { token: phone } = home.ctx.phoneKeys.pair(code, '测试手机');
  const row = home.ctx.store.msg.all.all('dm-seat').find(row => row.role === 'user');
  const bodies = {
    add: { items: [ITEM] }, search: { query: '风铃' },
    recall: { message: ASK, dmId: JSON.parse(row.metadata).dmId, localSessionId: randomUUID(),
      sessionStartedAt: new Date().toISOString() },
  };
  const repository = home.ctx.conversationArchive.repository;
  const otherScope = conversationScope(home.ctx.manager.get('other-mouse'));
  assert.deepEqual({ ...repository.findUserDm(scope, bodies.recall.dmId) }, { id: row.id, ts: row.ts });
  assert.equal(repository.findUserDm({ ...scope, partition: otherScope.partition }, bodies.recall.dmId), undefined);
  assert.equal(repository.findUserDm({ ...scope, workspaceId: otherScope.workspaceId }, bodies.recall.dmId), undefined);
  for (const [action, body] of Object.entries(bodies)) {
    const path = `/api/agent/seat/memory/${action}`;
    assert.equal((await home.request('POST', path, body, key)).status, 200, action);
    assert.equal((await home.request('POST', path, body)).status, 200, action);
    assert.equal((await home.request('POST', path, body, phone)).status, 403, action);
    assert.equal((await home.request('POST', `/api/agent/other-mouse/memory/${action}`,
      action === 'recall' ? { ...body, dmId: otherDmId } : body, otherKey)).status, 200, action);
    assert.equal((await home.request('POST', path, body, otherKey)).status, 403, action);
    assert.equal((await home.request('POST', `/api/agent/local-home/memory/${action}`, body, key)).status, 403, action);
    assert.equal((await home.request('POST', `/api/agent/unknown/memory/${action}`, body)).status, 404, action);
    const local = await home.request('POST', `/api/agent/local-home/memory/${action}`, body);
    assert.equal(local.status, 409, action);
    assert.equal(local.body.error, 'not_a_bridged_window');
    assert.equal((await home.request('POST', path, { ...body, partition: '', workspaceId: 'seat' }, key)).status, 400, action);
    assert.equal((await home.request('POST', path + '?workspaceId=seat', body, key)).status, 400, action);
    assert.equal((await home.request('POST', path, body, home.ctx.scopedTokens.create('seat'))).status, 403, action);
    assert.equal((await home.request('POST', path, body, null)).status, 401, action);
  }
  const before = new MemoryRecallLog(home.ctx.store).list(scope, 50).length;
  const otherMessage = await home.request('POST', '/api/agent/seat/memory/recall',
    { ...bodies.recall, dmId: otherDmId }, key);
  assert.equal(otherMessage.status, 404);
  assert.equal(new MemoryRecallLog(home.ctx.store).list(scope, 50).length, before);
  assert.equal(library(home).list(scope).length, 1);
  assert.equal(library(home).list(LOCAL).length, 0);
});
