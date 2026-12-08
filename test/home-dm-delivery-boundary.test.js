'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { connected, insert, seed } = require('./linked-history-fixture.cjs');
const { backend } = require('./linked-archive-move-fixture.cjs');
const ConversationRepository = require('../src/lib/ConversationRepository');
const { delivery, done, drain, known, mouseAddress, search, until } = require('./home-delivered-fixture.cjs');

for (const restore of [false, true]) test(`有群全局搜开头钥匙不可读：${restore ? '问家时恢复，只查旧段不读写送达账' : '持续不可读，旧段尝试问家且保留全部本机'}`, async t => {
  let oldId;
  const h = await connected(t, { group: true, beforeBridge: old => {
    const metadata = { caller: 'dm:home', replyPairId: 'keygap-old' };
    oldId = insert(old.peer, 'member-window', 'assistant', 'keygap-old-copy', metadata, '2026-12-04T01:00:00.000Z');
    insert(old.home, 'home-window', 'assistant', 'keygap-old-copy', metadata, '2026-12-04T01:00:00.000Z');
  } });
  await drain(h);
  const service = delivery(h), bridge = h.peer.ctx.homeBridge;
  assert.equal(known(h, { id: oldId, role: 'assistant', metadata: JSON.stringify({ replyPairId: 'keygap-old' }) }), true);
  const confirmed = await done(h, 'keygap-new-confirmed');
  await until(() => known(h, confirmed));
  const held = holdSuccess(h.home), pending = await done(h, 'keygap-new-pending');
  await until(() => held.release);
  assert.equal(held.status, 200);
  assert.equal(known(h, pending), false);
  const facts = () => ['home_delivered_pairs', 'home_delivered_rows', 'home_delivery_progress']
    .map(table => h.peer.ctx.store.db.prepare(`SELECT * FROM ${table} ORDER BY rowid`).all());
  const before = facts(), requests = [], filename = bridge.config.tokenFile, saved = filename + '.keygap-backup';
  const request = bridge.requestData.bind(bridge);
  t.mock.method(bridge, 'requestData', (...args) => {
    requests.push(args);
    if (restore && fs.existsSync(saved)) fs.renameSync(saved, filename);
    return request(...args);
  });
  for (const method of ['inspect', 'record', 'finish']) t.mock.method(service.index, method,
    () => assert.fail('没有当前家身份时不能读写送达账'));
  fs.renameSync(filename, saved);
  try {
    assert.equal(service.scope(), null);
    const result = await search(h, 'keygap');
    const expected = [confirmed.id, pending.id, ...(restore ? [] : [oldId])];
    assert.deepEqual(result.hits.map(hit => hit.id).sort((a, b) => a - b), expected.sort((a, b) => a - b));
    const lookups = requests.filter(args => args[1].endsWith('/history/matches'));
    assert.ok(lookups.length > 0, '旧段不能跳过原配对入口');
    for (const request of lookups) assert.deepEqual(request[2], ['replyPairId:keygap-old'],
      '即使旧账已有成功，身份缺失的查询仍只拿旧段问家；两种新行均不问');
    assert.deepEqual(facts(), before, '查询不能补写任何收据或断点');
    if (restore) {
      assert.ok(held.matches.length > 0, '恢复后真实家配对入口确已执行');
      for (const keys of held.matches) assert.deepEqual(keys, ['replyPairId:keygap-old']);
    } else assert.ok(h.peer.ctx.logbook.query({ q: '暂时不能确认搜索副本' }).entries.length > 0);
  } finally {
    t.mock.restoreAll();
    if (fs.existsSync(saved)) fs.renameSync(saved, filename);
    h.home.intercept = null; held.release();
  }
});
const matches = req => new URL(req.url, 'http://fixture').pathname.endsWith('/history/matches');

function holdSuccess(home) {
  const state = { status: null, release: null, matches: [] };
  home.intercept = (req, res) => {
    if (matches(req)) {
      const end = res.end.bind(res);
      res.end = (...args) => { state.matches.push([...req.body]); return end(...args); };
      return false;
    }
    if (req.method !== 'POST' || new URL(req.url, home.base).pathname !== '/api/dm/home-window/post') return false;
    const end = res.end.bind(res);
    res.end = (...args) => {
      state.status = res.statusCode;
      state.release = () => { if (!res.destroyed && !res.writableEnded) end(...args); };
      return res;
    };
    home.ctx.app(req, res);
    return true;
  };
  return state;
}

async function reopen(t, h) {
  const { root, privateFiles } = h.peer, homeBridge = h.peer.ctx.homeBridge.config;
  await h.peer.close();
  h.peer = await backend(t, { root, privateFiles, member: true, homeBridge });
  h.peer.ctx.homeBridge.start();
  await until(() => h.peer.ctx.homeBridge.connected);
  await drain(h);
}

for (const action of ['search', 'backfill', 'restart', 'reuse', 'family']) test(`新回话家已写但成功回包未到：${action}不能提前认账`, async t => {
  const h = await connected(t, { group: true, beforeBridge: old => seed(old, 1, []) });
  await drain(h);
  const old = h.peer.ctx.store.db.prepare('SELECT * FROM messages WHERE id = 1').get();
  assert.equal(known(h, old), true, '启动前旧副本确已补记，断点不是空的');
  if (action === 'reuse') new ConversationRepository(h.peer.ctx.store).deleteMessages('member-window', [old.id]);
  const held = holdSuccess(h.home), text = `receipt-boundary-${action}`;
  let row, hits, knownDuring, lookups;
  try {
    row = await done(h, text);
    if (action === 'reuse') assert.equal(row.id, old.id, '真实复用已删旧行ID，新回话仍不属于旧段');
    await until(() => held.release);
    assert.equal(held.status, 200, '真实写库后才扣成功响应，不拦在写入前');
    assert.ok(h.home.ctx.store.db.prepare('SELECT id FROM messages WHERE channel = ? AND content = ?').get('dm-home-window', text));
    assert.equal(known(h, row), false, '尚未收到成功回包');
    const before = h.home.requests.length;
    if (action === 'backfill' || action === 'reuse') await drain(h);
    if (action === 'family') {
      const filename = h.peer.ctx.homeBridge.config.tokenFile, home = delivery(h).scope().home;
      fs.writeFileSync(filename, fs.readFileSync(filename, 'utf8') + '\n');
      assert.notEqual(delivery(h).scope().home, home, '新家命名空间此前没有任何旧段断点');
    }
    if (action === 'restart' || action === 'family') await reopen(t, h);
    hits = (await search(h, text)).hits.map(hit => hit.id);
    knownDuring = known(h, row);
    lookups = action === 'family'
      ? held.matches.filter(keys => keys.includes('replyPairId:' + JSON.parse(row.metadata).replyPairId)).length
      : h.home.requests.slice(before).filter(matches).length;
    if (action === 'family') {
      assert.ok(held.matches.some(keys => keys.includes('replyPairId:pair-0')), '新家真实查过已知旧副本，计数不是空检查');
      assert.equal(known(h, old), true, '旧副本必须经新家匹配成功，不能沿用旧家事实');
    }
  } finally {
    h.home.intercept = null;
    held.release?.();
  }
  if (action === 'restart' || action === 'family') {
    const confirmed = await done(h, 'receipt-after-restart-confirmed');
    await until(() => known(h, confirmed));
    assert.deepEqual((await search(h, confirmed.content)).hits, [], '新进程收到成功的回话照常排除');
  } else {
    await until(() => known(h, row));
    assert.deepEqual((await search(h, text)).hits, [], '收到真正成功回包才排除');
  }
  assert.deepEqual(hits, [row.id], '成功回包未到或随重启丢失时始终返回本机行');
  assert.equal(knownDuring, false, '全局和旧段补记均不可提前写新回话的送达事实');
  assert.equal(lookups, 0, '新行不冒充旧段向家问配对');
});

test('启动时钥匙不可读，恢复后第一条真实DM按实际接收流记账', async t => {
  const h = await connected(t, { group: true });
  const { root, privateFiles } = h.peer, homeBridge = h.peer.ctx.homeBridge.config;
  await h.peer.close();
  const filename = homeBridge.tokenFile, saved = `${filename}.fixture-missing`;
  assert.ok(filename.startsWith(root + path.sep));
  fs.renameSync(filename, saved);
  try {
    h.peer = await backend(t, { root, privateFiles, member: true, homeBridge });
    assert.equal(require('../src/lib/HomeDelivered').getHomeDelivered(h.peer.ctx.homeBridge).scope(), null);
  } finally { fs.renameSync(saved, filename); }
  h.peer.ctx.homeBridge.start();
  await until(() => h.peer.ctx.homeBridge.connected);
  const mouse = await mouseAddress(h), before = h.peer.ctx.homeBridge.status().received;
  const sent = await h.home.request('POST', `/api/agent/${mouse}/chat`, { message: 'receipt-restored-stream' });
  assert.equal(sent.status, 200);
  assert.equal(typeof sent.body.dmId, 'string');
  await until(() => h.peer.ctx.homeBridge.status().received > before);
  const metadata = { dmId: sent.body.dmId };
  const id = insert(h.peer, 'member-window', 'user', 'receipt-restored-stream-copy', metadata, '2026-12-04T01:00:00.000Z');
  assert.equal(known(h, { id, role: 'user', metadata: JSON.stringify(metadata) }), true,
    '恢复后首条真实DM当场落账，不等待补记替代实际接收收据');
});

for (const change of [false, true]) test(`真实pending补读的请求来源：${change ? '旧家回包不能归新家' : '同家事件当场记账'}`, async t => {
  const h = await connected(t, { group: true }), mouse = await mouseAddress(h);
  const { root, privateFiles } = h.peer, homeBridge = h.peer.ctx.homeBridge.config;
  await h.peer.close();
  const sent = await h.home.request('POST', `/api/agent/${mouse}/chat`, { message: 'receipt-offline-pending' });
  assert.equal(sent.status, 200);
  assert.equal(typeof sent.body.dmId, 'string');
  let release, pending, status;
  h.home.intercept = (req, res) => {
    if (new URL(req.url, h.home.base).pathname !== '/api/dm/pending') return false;
    const end = res.end.bind(res);
    res.end = (...args) => {
      status = res.statusCode;
      try { pending = JSON.parse(String(args[0])); } catch { pending = null; }
      release = () => { if (!res.destroyed && !res.writableEnded) end(...args); }; return res;
    };
    h.home.ctx.app(req, res); return true;
  };
  h.peer = await backend(t, { root, privateFiles, member: true, homeBridge });
  const mouseReady = mouseAddress(h);
  h.peer.ctx.homeBridge.start();
  await mouseReady;
  await until(() => h.peer.ctx.homeBridge.connected && release);
  assert.equal(status, 200);
  assert.ok(pending?.pending?.some(event => event.dmId === sent.body.dmId), '家真实pending回包含本条离线DM，再放给实际收件入口');
  const service = delivery(h), oldHome = service.scope().home;
  const key = homeBridge.tokenFile, raw = fs.readFileSync(key, 'utf8');
  try {
    const before = h.peer.ctx.homeBridge.status().received;
    if (change) {
      fs.writeFileSync(key, raw + '\n');
      assert.ok(service.scope().home !== oldHome, '整段原文变化确使当前家身份变化，不打印指纹');
    }
    h.home.intercept = null; release();
    await until(() => h.peer.ctx.homeBridge.status().received > before);
    const metadata = JSON.stringify({ dmId: sent.body.dmId });
    const id = insert(h.peer, 'member-window', 'user', 'receipt-offline-pending-copy', JSON.parse(metadata), '2026-12-04T01:00:00.000Z');
    assert.equal(known(h, { id, role: 'user', metadata }), !change, '按这次真实pending请求鉴权的身份，不按收件时重新贴家');
  } finally {
    fs.writeFileSync(key, raw);
    h.home.intercept = null; release?.();
  }
});

test('回话等待真实地址解析时换钥匙原文：成功收据只认实际发送用的那份，不认调用前快照', async t => {
  const h = await connected(t, { group: true });
  const bridge = h.peer.ctx.homeBridge, connection = bridge.connection, original = connection.tailnet;
  const key = bridge.config.tokenFile, raw = fs.readFileSync(key, 'utf8');
  let entered = false, resume;
  const gate = new Promise(resolve => { resume = resolve; });
  connection.tailnet = { resolve: async name => { entered = true; await gate; return original.resolve(name); },
    forget: name => original.forget(name) };
  const held = holdSuccess(h.home);
  try {
    const row = await done(h, 'receipt-actual-request-source');
    await until(() => entered);
    fs.writeFileSync(key, raw + '\n');
    resume();
    await until(() => held.release);
    assert.equal(held.status, 200);
    assert.ok(h.home.ctx.store.db.prepare('SELECT id FROM messages WHERE content = ?').get(row.content));
    fs.writeFileSync(key, raw);
    const notices = () => h.peer.ctx.logbook.query({ q: '家身份已变或暂不可读' }).entries.length;
    const before = notices();
    held.release();
    await until(() => known(h, row) || notices() > before);
    assert.equal(known(h, row), false, '调用前/成功回包时都是原家，但实际请求用过另一份文件，不能错记原家');
    assert.deepEqual((await search(h, row.content)).hits.map(hit => hit.id), [row.id]);
  } finally {
    fs.writeFileSync(key, raw);
    resume();
    connection.tailnet = original;
    h.home.intercept = null; held.release?.();
  }
  const confirmed = await done(h, 'receipt-original-source-confirmed');
  await until(() => known(h, confirmed));
  assert.deepEqual((await search(h, confirmed.content)).hits, [], '同一次实际原家鉴权成功仍正常落账');
});
