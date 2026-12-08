'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { connected, seed } = require('./linked-history-fixture.cjs');
const { backend } = require('./linked-archive-move-fixture.cjs');
const { delivery, search, known, done, unavailableMatches, until } = require('./home-delivered-fixture.cjs');
const match = req => new URL(req.url, 'http://fixture').pathname.endsWith('/history/matches');

function trace(bridge) {
  const calls = [], request = bridge.requestData.bind(bridge);
  bridge.requestData = (method, endpoint, body, ...args) => {
    if (endpoint.endsWith('/history/matches')) calls.push([...body]);
    return request(method, endpoint, body, ...args);
  };
  return calls;
}

function hold(home, number) {
  let count = 0, release;
  home.intercept = (req, res) => {
    if (!match(req) || ++count !== number) return false;
    release = () => { if (!res.destroyed) home.ctx.app(req, res); };
    return true;
  };
  return () => release;
}

function pending(service) {
  return service.index.batch(service.scope().home, 'home-window', 'dm-member-window', 1);
}

for (const restart of [false, true]) test(`补记过一批后${restart ? '后台真重启' : '真实socket断线'}：从断点续，不把未补段当送达`, async t => {
  const h = await connected(t, { group: true, beforeBridge: old => seed(old, 450, []), beforeConnect: unavailableMatches });
  const service = delivery(h);
  await until(() => !service.backfill.running);
  const waiting = hold(h.home, 2), first = trace(h.peer.ctx.homeBridge);
  service.backfill.connection({ connected: true });
  await until(() => waiting());
  assert.equal(first.filter(batch => batch.length === 200).length, 2);
  assert.equal(pending(service)[0].id, 201, '首批事实和进度已持久提交');
  const old = h.peer.ctx.store.db.prepare('SELECT * FROM messages WHERE id = 1').get();
  const unknown = h.peer.ctx.store.db.prepare('SELECT * FROM messages WHERE id = 450').get();
  assert.equal(known(h, old), true);
  assert.equal(known(h, unknown), false);
  h.home.intercept = (req, res) => {
    if (!match(req)) return false;
    res.writeHead(503, { 'Content-Type': 'application/json' }); res.end('{"error":"offline"}'); return true;
  };
  h.home.disconnect();
  await until(() => !h.peer.ctx.homeBridge.connected && !service.backfill.running);
  assert.deepEqual((await search(h, 'needle-reply-449')).hits.map(row => row.id), [450], '未知段按旧路问家；问不了仍回本机');
  assert.ok(first.some(keys => keys.includes('replyPairId:pair-449')), '真走了未补段问家口');
  if (restart) {
    const { root, privateFiles } = h.peer, homeBridge = h.peer.ctx.homeBridge.config;
    await h.peer.close();
    h.peer = await backend(t, { root, privateFiles, member: true, homeBridge });
    const resumed = trace(h.peer.ctx.homeBridge);
    h.home.intercept = null;
    h.peer.ctx.homeBridge.start();
    await until(() => h.peer.ctx.homeBridge.connected && !pending(delivery(h)).length && !delivery(h).backfill.running);
    assert.equal(resumed.find(batch => batch.length === 200)?.[0], 'replyPairId:pair-200', '重启首批不从pair-0开始');
    assert.equal(resumed.flat().includes('replyPairId:pair-0'), false);
  } else {
    const count = first.length;
    h.home.intercept = null;
    await until(() => h.peer.ctx.homeBridge.connected && !pending(service).length && !service.backfill.running);
    const resumed = first.slice(count);
    assert.equal(resumed.find(batch => batch.length === 200)?.[0], 'replyPairId:pair-200', '重连从失败批次接着补');
    assert.equal(resumed.flat().includes('replyPairId:pair-0'), false);
  }
  assert.deepEqual((await search(h, 'needle')).hits, []);
});

test('补记在途，同时完轮回话送家成功：旧批提交不覆盖新成功事实', async t => {
  const h = await connected(t, { group: true, beforeBridge: old => seed(old, 250, []), beforeConnect: unavailableMatches });
  const service = delivery(h);
  await until(() => !service.backfill.running);
  const waiting = hold(h.home, 1), calls = trace(h.peer.ctx.homeBridge);
  service.backfill.connection({ connected: true });
  await until(() => waiting());
  const row = await done(h, 'needle-concurrent-reply');
  await until(() => known(h, row));
  const key = 'replyPairId:' + JSON.parse(row.metadata).replyPairId;
  assert.deepEqual((await search(h, 'needle-concurrent-reply')).hits, []);
  h.home.intercept = null; waiting()();
  await until(() => !service.backfill.running && !pending(service).length);
  assert.equal(known(h, row), true);
  assert.equal(calls.flat().includes(key), false, '已获成功收据的新行不再当旧未知问家');
  assert.deepEqual((await search(h, 'needle')).hits, []);
});
