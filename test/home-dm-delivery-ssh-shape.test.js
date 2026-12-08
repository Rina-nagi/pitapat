'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { connected, insert } = require('./linked-history-fixture.cjs');
const { backend } = require('./linked-archive-move-fixture.cjs');
const { delivery, search, done, known, unavailableMatches, until } = require('./home-delivered-fixture.cjs');

test('SSH成员配置形状：只有桥配置和钥匙、没有device-link记录也记成功；钥匙读不到则未知', async t => {
  const metadata = JSON.stringify({ caller: 'dm:home', replyPairId: 'ssh-key-restored' });
  let id;
  const h = await connected(t, { group: true, beforeBridge: old => {
    id = insert(old.peer, 'member-window', 'assistant', 'ssh-restored-old-copy', JSON.parse(metadata), '2026-12-04T01:00:00.000Z');
    insert(old.home, 'home-window', 'assistant', 'ssh-restored-old-copy', JSON.parse(metadata), '2026-12-04T01:00:00.000Z');
  }, beforeConnect: unavailableMatches });
  await until(() => !delivery(h).backfill.running);
  const { root, privateFiles } = h.peer, homeBridge = h.peer.ctx.homeBridge.config;
  await h.peer.close();
  fs.renameSync(path.join(root, 'device-link.json'), path.join(root, 'fixture-association-backup.json'));
  h.peer = await backend(t, { root, privateFiles, member: true, homeBridge });
  h.peer.ctx.homeBridge.start();
  await until(() => h.peer.ctx.homeBridge.connected);
  assert.equal((await h.peer.request('GET', '/api/device-link')).body.linked, false, '真从关联归属读口证实无link');
  const service = delivery(h), row = await done(h, 'ssh-shaped-reply');
  await until(() => known(h, row));
  assert.equal(known(h, { id, role: 'assistant', metadata }), false, '旧段还未能问家，不能先认');
  assert.deepEqual((await search(h, 'ssh-shaped-reply')).hits, []);
  const key = homeBridge.tokenFile, saved = key + '.fixture-backup';
  fs.renameSync(key, saved);
  let restored = false;
  try {
    assert.equal(service.scope(), null, '不拿上次读到的家身份兜底');
    assert.deepEqual((await search(h, 'ssh-shaped-reply')).hits.map(hit => hit.id), [row.id], '查不了家仍回本机');
    assert.ok(h.peer.ctx.logbook.query({ q: '家钥匙文件读不了' }).entries.length > 0);
    service.backfill.connection({ connected: false });
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const before = h.home.requests.length;
    service.backfill.connection({ connected: true });
    assert.equal(service.backfill.running, null, '没有身份不起后台补记');
    assert.equal(h.home.requests.length, before);
    h.home.intercept = null;
    fs.renameSync(saved, key); restored = true;
    t.mock.timers.tick(60000);
    t.mock.timers.reset();
    await until(() => !service.backfill.running);
    assert.equal(known(h, { id, role: 'assistant', metadata }), true, '钥匙恢复后原周期接着补，不要求后台或连接重启');
  } finally {
    t.mock.timers.reset();
    if (!restored) fs.renameSync(saved, key);
  }
  assert.equal(known(h, row), true, '钥匙回来仍能从持久账读回同家的成功事实');
  assert.deepEqual((await search(h, 'ssh-shaped-reply')).hits, []);
});
