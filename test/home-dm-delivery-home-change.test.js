'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { connected, insert } = require('./linked-history-fixture.cjs');
const { backend } = require('./linked-archive-move-fixture.cjs');
const { delivery, search, local, done, drain, known, mouseAddress, until } = require('./home-delivered-fixture.cjs');
const { pairKey } = require('../src/lib/home-dm-matches');
const archiveMessage = require('../kit/core/conversationArchive/ArchiveMessage');

test('两真家之间换关联：旧事实不供新家用；旧家晚到成功不归新家；新家从自己的断点补', async t => {
  const metadata = { caller: 'dm:home', replyPairId: 'family-next-existing' };
  let nextId;
  const h = await connected(t, { group: true, beforeBridge: old => {
    nextId = insert(old.peer, 'member-window', 'assistant', 'family-next-existing', metadata, '2026-12-04T02:00:00.000Z');
  } }), service = delivery(h);
  const mouse = await mouseAddress(h);
  const old = await done(h, 'family-original');
  await until(() => known(h, old));
  const oldHome = service.scope().home;
  let release;
  h.home.intercept = (req, res) => {
    if (!/^\/api\/dm\/[^/]+\/post$/.test(new URL(req.url, h.home.base).pathname)) return false;
    release = () => h.home.ctx.app(req, res); return true;
  };
  const late = await done(h, 'family-late');
  await until(() => release);
  const next = await backend(t, { privateFiles: h.peer.privateFiles });
  const code = await next.request('POST', '/api/device-pair/codes', { address: next.base });
  assert.equal(code.status, 200);
  assert.equal((await h.peer.request('POST', '/api/device-link/leave')).status, 200);
  const joined = await h.peer.request('POST', '/api/device-link/join', { linkCode: code.body.linkCode, name: 'Next member' });
  assert.equal(joined.status, 200);
  const newHome = service.scope().home;
  assert.ok(newHome !== oldHome, '新钥匙使家身份变化，不在断言里打印指纹');
  const identities = [{ id: old.id, key: pairKey(old) }, { id: late.id, key: pairKey(late) }];
  assert.equal(service.index.inspect(newHome, 'home-window', 'dm-member-window', identities).known.size, 0);
  const beforeReceived = h.peer.ctx.homeBridge.status().received;
  const incoming = await h.home.request('POST', `/api/agent/${mouse}/chat`, { message: 'family-old-stream' });
  assert.equal(incoming.status, 200);
  assert.equal(typeof incoming.body.dmId, 'string');
  await until(() => h.peer.ctx.homeBridge.status().received > beforeReceived);
  const incomingId = insert(h.peer, 'member-window', 'user', 'family-old-stream-copy',
    { dmId: incoming.body.dmId }, '2026-12-04T01:00:00.000Z');
  identities.push({ id: incomingId, key: pairKey({ role: 'user', metadata: JSON.stringify({ dmId: incoming.body.dmId }) }) });
  assert.equal(service.index.inspect(newHome, 'home-window', 'dm-member-window', identities).known.size, 0,
    '钥匙已换但旧SSE仍活着，旧家消息不能记给新家');
  const notices = h.peer.ctx.logbook.query({ q: '家身份已变或暂不可读' }).entries.length;
  h.home.intercept = null; release();
  await until(() => h.peer.ctx.logbook.query({ q: '家身份已变或暂不可读' }).entries.length > notices);
  assert.ok(h.home.ctx.store.db.prepare('SELECT id FROM messages WHERE content = ?').get('family-late'),
    '旧家真收下晚到请求，再核成员没有把成功错记给新家');
  const prior = service.index.inspect(oldHome, 'home-window', 'dm-member-window', identities);
  assert.equal(prior.known.has(old.id), true);
  assert.equal(prior.known.has(late.id), false, '换钥匙期间的晚到成功保持未知，不猜请求用了哪份钥匙');
  const notes = h.peer.ctx.logbook.query({ q: '搜索' }).entries;
  assert.ok(notes.length > 0);
  assert.equal(notes.some(row => String(row.text).includes(oldHome) || String(row.text).includes(newHome)), false);
  const nextRow = local(h, 'family-next-existing'), window = h.peer.ctx.manager.get('member-window');
  assert.ok(archiveMessage(local(h, 'family-old-stream-copy'), window).entry, '用户原话可以合法搬给新家');
  assert.equal(archiveMessage(nextRow, window).entry, null, '家回话不搬，不能借搬家ACK冒充补记正例');
  insert(next, 'home-window', 'assistant', nextRow.content, { caller: 'dm', replyPairId: metadata.replyPairId }, nextRow.ts);
  identities.push({ id: nextId, key: pairKey(nextRow) });
  assert.equal(service.index.inspect(newHome, 'home-window', 'dm-member-window', identities).known.has(nextId), false);
  const { root, privateFiles } = h.peer;
  await h.peer.close();
  h.peer = await backend(t, { root, privateFiles, member: true, homeBridge: { kind: 'mousecrew',
    privateUrl: next.base, publicUrl: next.base, tokenFile: path.join(root, 'hub-device-key.json'),
    group: { room: 'group-dev', name: 'Group', members: [] } } });
  h.peer.ctx.homeBridge.start();
  await until(() => h.peer.ctx.homeBridge.connected && next.ctx.manager.get('home-window'));
  const current = delivery(h);
  await drain(h);
  assert.deepEqual((await search(h, 'family-original')).hits.map(row => row.id), [old.id]);
  assert.deepEqual((await search(h, 'family-late')).hits.map(row => row.id), [late.id]);
  assert.deepEqual((await search(h, 'family-next-existing')).hits, []);
  const settled = current.index.inspect(current.scope().home, 'home-window', 'dm-member-window', identities);
  assert.equal(settled.known.has(old.id), false);
  assert.equal(settled.known.has(late.id), false);
  assert.equal(settled.known.has(nextId), true, '只从新家补记新家自己的旧副本，旧流到达时没有新家事实');
  assert.equal(current.index.inspect(oldHome, 'home-window', 'dm-member-window', identities).known.has(nextId), false);
});
