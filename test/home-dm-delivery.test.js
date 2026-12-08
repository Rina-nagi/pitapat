'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const ConversationRepository = require('../src/lib/ConversationRepository');
const { connected, insert } = require('./linked-history-fixture.cjs');
const { delivery, search, local, known, done, mouseAddress, until } = require('./home-delivered-fixture.cjs');
const ts = '2026-12-04T01:00:00.000Z';
const dmPost = req => /^\/api\/dm\/[^/]+\/post$/.test(new URL(req.url, 'http://fixture').pathname);

test('真实送达入口：完轮、中途、失败、在途、收到家DM；家删后仅全局不回，窗口搜仍回', async t => {
  const h = await connected(t, { group: true });
  delivery(h);
  await t.test('完轮成功按配对键落账；同键本机行尚未写时也能收据先到', async () => {
    const row = await done(h, 'receipt-done');
    await until(() => known(h, row));
    assert.deepEqual((await search(h, 'receipt-done')).hits, []);
    assert.ok(h.home.ctx.store.db.prepare('SELECT id FROM messages WHERE content = ?').get('receipt-done'));
    const key = JSON.parse(row.metadata).replyPairId;
    const duplicate = insert(h.peer, 'member-window', 'assistant', 'receipt-copy-later', { replyPairId: key }, ts);
    assert.equal(known(h, { ...row, id: duplicate }), true, '收据不绑定本机行号');
    assert.deepEqual((await search(h, 'receipt-copy-later')).hits, []);
  });
  await t.test('中途真实HTTP post成功记同一账', async () => {
    const reply = await h.peer.request('POST', '/api/dm/member-window/post', { content: 'receipt-midturn' });
    assert.equal(reply.status, 200);
    await until(() => local(h, 'receipt-midturn') && known(h, local(h, 'receipt-midturn')));
    assert.deepEqual((await search(h, 'receipt-midturn')).hits, []);
  });
  await t.test('送失败保持未知，全局照回；有字段但非家收到的dmId也不认', async () => {
    h.home.intercept = (req, res) => {
      if (!dmPost(req)) return false;
      res.writeHead(503, { 'Content-Type': 'application/json' }); res.end('{"error":"unavailable"}'); return true;
    };
    const row = await done(h, 'receipt-failed');
    await until(() => h.peer.ctx.logbook.query({ q: '回话没送回家' }).entries.length > 0);
    assert.equal(known(h, row), false);
    assert.deepEqual((await search(h, 'receipt-failed')).hits.map(hit => hit.id), [row.id]);
    h.home.intercept = null;
    const id = insert(h.peer, 'member-window', 'user', 'receipt-unknown-dm', { dmId: 'never-from-home' }, ts);
    assert.deepEqual((await search(h, 'receipt-unknown-dm')).hits.map(hit => hit.id), [id]);
  });
  await t.test('还在途不算成功，放行真请求才记', async () => {
    let release;
    h.home.intercept = (req, res) => {
      if (!dmPost(req)) return false;
      release = () => h.home.ctx.app(req, res); return true;
    };
    const row = await done(h, 'receipt-inflight');
    await until(() => release);
    assert.equal(known(h, row), false);
    assert.deepEqual((await search(h, 'receipt-inflight')).hits.map(hit => hit.id), [row.id]);
    h.home.intercept = null; release();
    await until(() => known(h, row));
    assert.deepEqual((await search(h, 'receipt-inflight')).hits, []);
  });
  await t.test('keepInWindow不带配对键，本机副本保持未知', async () => {
    const row = await done(h, 'receipt-no-key', false);
    await until(() => h.home.ctx.store.db.prepare('SELECT 1 FROM messages WHERE content = ?').get('receipt-no-key'));
    assert.equal(known(h, row), false);
    assert.deepEqual((await search(h, 'receipt-no-key')).hits.map(hit => hit.id), [row.id]);
  });
  await t.test('真家chat经SSE收到的DM才记；不按metadata猜来源', async () => {
    const mouse = await mouseAddress(h);
    const sent = await h.home.request('POST', `/api/agent/${mouse}/chat`, { message: 'receipt-incoming' });
    assert.equal(sent.status, 200);
    assert.equal(typeof sent.body.dmId, 'string');
    const id = insert(h.peer, 'member-window', 'user', 'receipt-incoming-copy', { dmId: sent.body.dmId }, ts);
    const row = local(h, 'receipt-incoming-copy');
    await until(() => known(h, row));
    assert.deepEqual((await search(h, 'receipt-incoming-copy')).hits, []);
    assert.equal(row.id, id);
  });
  await t.test('家删已送达的句子：全局仍排除，窗口内搜和around仍有本机那份', async () => {
    const row = local(h, 'receipt-done');
    const remote = h.home.ctx.store.db.prepare('SELECT id FROM messages WHERE content = ?').get('receipt-done');
    new ConversationRepository(h.home.ctx.store).deleteMessages('home-window', [remote.id]);
    assert.deepEqual((await search(h, 'receipt-done')).hits, []);
    assert.deepEqual((await search(h, 'receipt-done', { window: 'member-window' })).hits.map(hit => hit.id), [row.id]);
    const around = await h.peer.request('GET', '/api/agent/member-window/history?around=' + row.id);
    assert.equal(around.status, 200);
    assert.ok(around.body.messages.some(message => message.id === row.id));
  });
});

test('真实LinkedArchiveMove页成功记下无配对键的行；消息ID被复用不继承旧行收据', async t => {
  const h = await connected(t, { group: true }), service = delivery(h);
  const id = insert(h.peer, 'member-window', 'assistant', 'receipt-archive', { caller: 'dm' }, ts);
  const row = local(h, 'receipt-archive');
  assert.equal(known(h, row), false);
  h.peer.ctx.homeBridge.group.emit('connection', { connected: true });
  await until(() => !local(h, 'receipt-archive'));
  assert.equal(service.index.inspect(service.scope().home, 'home-window', 'dm-member-window', [{ id, key: null }]).known.has(id), true);
  assert.ok(h.home.ctx.store.db.prepare('SELECT id FROM messages WHERE content = ?').get('receipt-archive'));
  const reused = insert(h.peer, 'member-window', 'assistant', 'receipt-reused', { caller: 'dm:home' }, ts);
  assert.equal(reused, id, '夹具真走SQLite非AUTOINCREMENT的ID复用');
  assert.equal(known(h, local(h, 'receipt-reused')), false);
  assert.deepEqual((await search(h, 'receipt-reused')).hits.map(hit => hit.id), [reused]);
});
