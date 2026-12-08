'use strict';

const { test, assert, boot } = require('./routes-helpers.cjs');
const crypto = require('node:crypto');
const { parseQuery, search } = require('../src/lib/message-search-query');
const { route, ready } = require('./message-search-fixture.cjs');

function seed(ctx, channel, count) {
  const ids = [];
  ctx.store.transaction(() => {
    for (let i = 0; i < count; i++) ids.push(Number(ctx.store.msg.insert.run(channel,
      i % 2 ? 'user' : 'assistant', `😀 普通前文 搜索关键词 aBc 特殊"*OR%_\\ 尾文 ${i}`,
      i < 3 ? '2026-12-01 00:00:00' : '2026-12-02T00:00:00Z',
      JSON.stringify({ sender: 'backend', localSessionId: 's1', toolOutput: '不搜工具正文' })).lastInsertRowid));
  })();
  return ids;
}

test('真实搜索口：私聊群会议、字面标点、ASCII大小写、片段JS下标及三页不重不漏', async t => {
  const { ctx, call } = await boot(t);
  await ready(ctx);
  const windows = seed(ctx, 'dm-backend', 65), group = seed(ctx, 'group', 2);
  const meeting = seed(ctx, 'meeting-one', 2);
  ctx.store.msg.insert.run('dm-backend', 'system', '搜索关键词', '2026-12-03', '{}');
  const want = ctx.store.db.prepare("SELECT id FROM messages WHERE role IN ('user', 'assistant') ORDER BY ts DESC, id DESC").all().map(row => row.id);
  const actual = [];
  let before;
  do {
    const response = await call('GET', route('搜索关键词', before ? { before } : {}));
    assert.equal(response.status, 200);
    assert.equal(response.body.total, before ? null : 69);
    assert.equal(response.body.indexing, false);
    actual.push(...response.body.hits.map(hit => hit.id));
    before = response.body.more ? response.body.hits.at(-1).cursor : null;
  } while (before);
  assert.deepEqual(actual, want);
  for (const q of ['搜', '搜索', '关键词', 'abc', '"', '*', 'OR', '%', '_', '\\', '"*OR%_\\']) {
    const response = await call('GET', route(q, { window: 'backend' }));
    assert.equal(response.status, 200, q);
    assert.equal(response.body.total, 65, q);
    for (const hit of response.body.hits) {
      assert.equal(hit.kind, 'window');
      assert.equal(hit.windowId, 'backend');
      assert.equal(hit.windowName, ctx.manager.get('backend').displayName);
      assert.equal(hit.meetingId, null);
      assert.equal(hit.sender, null);
      assert.equal(hit.localSessionId, 's1');
      assert.ok(Array.from(hit.snippet).length <= 80);
      assert.ok(hit.marks.length);
      for (const [start, length] of hit.marks) assert.equal(hit.snippet.slice(start, start + length).toLowerCase(), q.toLowerCase());
    }
  }
  assert.equal((await call('GET', route('不搜工具正文'))).body.total, 0);
  const g = (await call('GET', route('搜索', { group: '1' }))).body.hits[0];
  assert.equal(g.kind, 'group'); assert.equal(g.sender, 'backend'); assert.equal(g.windowId, null);
  const m = (await call('GET', route('搜索', { meeting: 'one' }))).body.hits[0];
  assert.equal(m.kind, 'meeting'); assert.equal(m.meetingId, 'one');
  const first = (await call('GET', route('搜索关键词', { window: 'backend' }))).body;
  const arbitrary = (await call('GET', route('搜索关键词', { window: 'backend', before: first.hits[3].cursor }))).body;
  assert.equal(arbitrary.hits[0].id, first.hits[4].id, '每条都能作下一页锚点');
  ctx.store.db.prepare('DELETE FROM messages WHERE id = ?').run(first.hits[3].id);
  assert.equal((await call('GET', route('搜索关键词', { window: 'backend', before: first.hits[3].cursor }))).status, 400);
  ctx.store.msg.insert.run('dm-gone', 'user', '已移出名册的窗口', '2026-12-03', '{}');
  const archived = (await call('GET', route('已移出名册'))).body.hits[0];
  assert.equal(archived.windowId, 'gone'); assert.equal(archived.windowName, null);
  ctx.store.msg.insert.run('dm-backend', 'user', '序'.repeat(150) + '😀字面词😀字面词' + '尾'.repeat(150), '2026-12-03', '{}');
  const cropped = (await call('GET', route('😀字面词'))).body.hits[0];
  assert.equal(Array.from(cropped.snippet).length, 80);
  assert.equal(cropped.marks.length, 2);
  for (const [at, length] of cropped.marks) assert.equal(cropped.snippet.slice(at, at + length), '😀字面词');
});

test('搜索边界、五种身份门，以及查询不跑在主线程/日志不带词句', async t => {
  const { ctx, call } = await boot(t);
  await ready(ctx);
  seed(ctx, 'dm-backend', 3);
  for (const query of ['', '?q=', '?q=' + '字'.repeat(101), '?q=词&window=a&group=1', '?q=词&group=2']) {
    const response = await call('GET', '/api/messages/search' + query);
    assert.equal(response.status, 400);
    assert.equal(response.body.error, 'invalid_query');
  }
  const bad = await call('GET', route('搜索关键词', { before: 'broken!' }));
  assert.equal(bad.status, 400); assert.equal(bad.body.error, 'invalid_before');
  const scoped = ctx.scopedTokens.create('backend');
  assert.equal((await call('GET', route('搜索'), undefined, { token: scoped })).status, 403);
  assert.equal((await call('GET', '/api/agents/status', undefined, { token: scoped })).status, 200);
  const phone = ctx.phoneKeys.pair(ctx.phoneKeys.createCode().code, '搜索测试手机');
  assert.equal((await call('GET', '/api/v1' + route('搜索').slice(4), undefined, { token: phone.token })).status, 200);
  const issued = await call('POST', '/api/device-keys', { name: '搜索测试设备', issueId: crypto.randomUUID() });
  assert.equal(issued.status, 200);
  assert.equal((await call('GET', route('搜索'), undefined, { token: issued.body.key })).status, 403);
  assert.equal((await call('GET', '/api/group/history', undefined, { token: issued.body.key })).status, 200);
  const DeviceKeys = require('../src/lib/device-keys');
  const keys = new DeviceKeys({ file: DeviceKeys.deviceKeysFile(ctx.config.tokenFile) });
  const view = 'search-fixture-view-key';
  keys.issue('电脑查看', crypto.randomUUID(), view);
  assert.equal((await call('GET', route('搜索'), undefined, { token: view })).status, 200);
  const prepare = ctx.store.db.prepare;
  t.mock.method(ctx.store.db, 'prepare', function (sql) {
    assert.doesNotMatch(sql, /SELECT s\.id FROM|SELECT count\(\*\) AS n FROM message_search/, '搜索SQL不进主连接');
    return prepare.call(this, sql);
  });
  const secret = 'PRIVATE-SEARCH-TERM-ONLY';
  ctx.store.msg.insert.run('dm-backend', 'user', secret, '2026-12-03', '{}');
  assert.equal((await call('GET', route(secret))).body.total, 1);
  const logs = JSON.stringify(ctx.logbook.query());
  assert.equal(logs.includes(secret), false);
  assert.ok(logs.includes('403'), '日志捕获有正对照');
});

test('家侧真实设备钥匙只能搜自己桥来的窗口，无范围群会议别台和家本机各403', async t => {
  const { ctx, call } = await boot(t);
  await ready(ctx);
  const keys = [];
  for (const suffix of ['own', 'foreign']) {
    const issued = await call('POST', '/api/device-keys', { name: `Search ${suffix}`, issueId: crypto.randomUUID() });
    assert.equal(issued.status, 200);
    const key = issued.body.key, id = `search-${suffix}`;
    const registered = await call('POST', '/api/group/roster', { device: `device-${suffix}`,
      entries: [{ id, mouse: `mouse-${suffix}`, name: id, kind: 'main' }] }, { token: key });
    assert.equal(registered.status, 200);
    assert.deepEqual(registered.body.accepted, [id]);
    ctx.store.msg.insert.run(`dm-${id}`, 'user', '设备搜索独立私话', '2026-12-03', '{}');
    keys.push(key);
  }
  ctx.store.msg.insert.run('dm-backend', 'user', '设备搜索独立私话', '2026-12-03', '{}');
  const own = await call('GET', route('独立私话', { window: 'search-own' }), undefined, { token: keys[0] });
  assert.equal(own.status, 200);
  assert.equal(own.body.hits.length, 1);
  assert.equal(own.body.hits[0].windowId, 'search-own');
  for (const scope of [{}, { group: '1' }, { meeting: 'one' }, { window: 'search-foreign' }, { window: 'backend' }]) {
    for (const requestPath of [route('独立私话', scope), '/API/messages/search/?' + new URLSearchParams({ q: '独立私话', ...scope })]) {
      const denied = await call('GET', requestPath, undefined, { token: keys[0] });
      assert.equal(denied.status, 403, requestPath);
      assert.deepEqual(denied.body, { error: 'forbidden' });
    }
  }
  assert.equal((await call('HEAD', route('独立私话', { window: 'search-own' }), undefined, { token: keys[0] })).status, 403);
  assert.equal((await call('GET', route('独立私话', { window: 'search-own' }), undefined, { token: keys[1] })).status, 403);
});

test('两种生产查询的计划：三字经FTS，一两字仅扫正文小表', async t => {
  const { ctx } = await boot(t);
  await ready(ctx);
  seed(ctx, 'dm-backend', 30);
  const db = ctx.store.db, prepare = db.prepare.bind(db), seen = [];
  const roots = new Set(prepare("SELECT rootpage FROM sqlite_master WHERE tbl_name = 'messages'").all().map(row => row.rootpage));
  const touchesMessages = (sql, params) => prepare('EXPLAIN ' + sql).all(...params)
    .some(row => row.opcode === 'OpenRead' && row.p3 === 0 && roots.has(row.p2));
  assert.equal(touchesMessages('SELECT content FROM messages WHERE content LIKE ?', ['%搜%']), true, '原表访问检查有正对照');
  t.mock.method(db, 'prepare', sql => {
    const statement = prepare(sql);
    const run = (method, params) => {
      if (/SELECT (s\.id|count\(\*\))/.test(sql)) seen.push({ sql, params,
        plan: prepare('EXPLAIN QUERY PLAN ' + sql).all(...params).map(row => row.detail).join('\n') });
      return statement[method](...params);
    };
    return { all: (...params) => run('all', params), get: (...params) => run('get', params) };
  });
  for (const q of ['搜索关键词', '搜', '搜索']) {
    seen.length = 0;
    assert.equal(search(db, parseQuery({ q })).total, 30);
    const plan = seen.map(row => row.plan).join('\n');
    assert.ok(seen.length >= 2, '计数和取页都来自实际search入口');
    if (q.length >= 3) assert.match(plan, /message_search_fts VIRTUAL TABLE INDEX/);
    else {
      assert.match(plan, /SCAN s/); assert.doesNotMatch(plan, /message_search_fts/);
      for (const row of seen) assert.equal(touchesMessages(row.sql, row.params), false, '别名不能藏起原表扫描');
    }
  }
});

test('完整正文含NUL时字面匹配、ASCII折叠、范围、游标与片段高亮不截断', async t => {
  const { ctx, call } = await boot(t);
  await ready(ctx);
  const fold = value => value.replace(/[A-Z]/g, c => String.fromCharCode(c.charCodeAt(0) + 32));
  const source = [];
  for (let i = 0; i < 45; i++) {
    const content = i % 2 ? '😀嵌入\0之后是正常话 ABC Äbc 尾\0' : '\0首段正常话 abc äBC 尾\0';
    const channel = i % 3 === 0 ? 'group' : i % 3 === 1 ? 'dm-backend' : 'meeting-one';
    const id = Number(ctx.store.msg.insert.run(channel, 'user', content, '2026-12-03', '{}').lastInsertRowid);
    source.unshift({ id, channel, content });
  }
  ctx.store.db.prepare("INSERT INTO message_search_fts(message_search_fts, rank) VALUES('integrity-check', 1)").run();
  for (const q of ['正常', '正常话', '入\0之后', '\0', '\0首', '尾\0', 'ABC', 'ÄBC', 'äbc']) {
    const expected = source.filter(row => fold(row.content).includes(fold(q))), actual = [];
    let before;
    do {
      const response = await call('GET', route(q, before ? { before } : {}));
      assert.equal(response.status, 200, q);
      assert.equal(response.body.total, before ? null : expected.length, q);
      for (const hit of response.body.hits) {
        assert.equal(hit.snippet, source.find(row => row.id === hit.id).content);
        assert.ok(hit.marks.length, q);
        for (const [at, length] of hit.marks) assert.equal(fold(hit.snippet.slice(at, at + length)), fold(q));
        actual.push(hit.id);
      }
      before = response.body.more ? response.body.hits.at(-1).cursor : null;
    } while (before);
    assert.deepEqual(actual, expected.map(row => row.id), q);
  }
  for (const [scope, channel] of [[{ window: 'backend' }, 'dm-backend'], [{ group: '1' }, 'group'], [{ meeting: 'one' }, 'meeting-one']]) {
    const response = await call('GET', route('正常话', scope));
    assert.deepEqual(response.body.hits.map(hit => hit.id), source.filter(row => row.channel === channel).map(row => row.id));
    assert.equal(response.body.total, 15);
  }
  ctx.store.db.prepare('DELETE FROM messages WHERE id = ?').run(source[0].id);
  assert.equal((await call('GET', route('正常话'))).body.total, 44);
});

test('真实worker候选有界原字节与虚拟边界；家侧搜索源复用native SQL、查询绑定与同事务配对引用', async t => {
  const { ctx, call } = await boot(t);
  const { sourceCursor, sourceQuery } = require('../src/lib/message-search-query');
  await ready(ctx);
  const ids = [], ts = '2026-12-01T00:00:00.000Z', q = 'needle\0tail';
  for (let index = 0; index < 25; index++) ids.unshift(Number(ctx.store.msg.insert.run('dm-backend', 'assistant',
    `${q}-${index}`, ts, JSON.stringify({ replyPairId: `candidate-${index}` })).lastInsertRowid));
  ctx.store.msg.insert.run('dm-backend', 'user', 'needle without the literal separator', ts, '{}');
  const query = { q, channel: 'dm-backend' };
  const first = await ctx.store.search.candidates({ ...query, edge: null, limit: 3 });
  assert.deepEqual(first.rows.map(row => row.id), ids.slice(0, 3));
  assert.equal(first.more, true);
  for (const [index, row] of first.rows.entries()) {
    assert.equal(row.content, `${q}-${24 - index}`);
    assert.equal(first.hits[index].id, row.id);
    assert.equal(first.hits[index].snippet, row.content);
  }
  const rest = await ctx.store.search.candidates({ ...query, before: first.hits[2].cursor, limit: 3 });
  assert.deepEqual(rest.rows.map(row => row.id), ids.slice(3, 6));
  const virtual = await ctx.store.search.candidates({ ...query, edge: { ts, id: Number.MAX_SAFE_INTEGER }, limit: 3 });
  assert.deepEqual(virtual.rows.map(row => row.id), ids.slice(0, 3));
  const device = 'candidate-device', scope = { v: 4, c: query.channel, d: device, w: 'backend', q: 'native',
    b: null, x: 0, n: null, r: 'before' };
  const before = sourceCursor(query, scope);
  const native = await ctx.store.search.search({ ...sourceQuery({ ...query, before }, device), memberDevice: device });
  assert.deepEqual(native.hits.map(row => row.id), ids.slice(0, 20));
  assert.equal(native.more, true);
  assert.equal(native.references.length, 20);
  for (const [index, ref] of native.references.entries()) {
    assert.equal(ref.id, native.hits[index].id);
    assert.equal(ref.key, `replyPairId:candidate-${24 - index}`);
    assert.ok(ref.pairGeneration > 0 && ref.pairGeneration <= native.watermark);
    assert.equal(ref.sourceId, null);
    assert.equal(ref.archiveId, null);
    assert.equal(native.hits[index].snippet, `${q}-${24 - index}`);
  }
  const next = sourceQuery({ ...query, before: native.hits.at(-1).cursor }, device);
  const last = await ctx.store.search.search({ ...next, memberDevice: device });
  assert.deepEqual(last.hits.map(row => row.id), ids.slice(20));
  assert.equal(last.more, false);
  for (const wrong of [{ ...query, q: 'different', before }, { ...query, channel: 'dm-other', before }])
    assert.throws(() => sourceQuery(wrong, device), { code: 'invalid_before' });
  assert.throws(() => sourceQuery({ ...query, before }, 'other-device'), { code: 'invalid_before' });
  const publicResult = (await call('GET', route(q, { window: 'backend' }))).body;
  for (const field of ['rows', 'references', 'watermark']) assert.equal(Object.hasOwn(publicResult, field), false);
});
