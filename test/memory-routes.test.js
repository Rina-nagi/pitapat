'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const express = require('express');
const { StatementSync } = require('node:sqlite');
const { open } = require('../src/db');
const MemoryLibrary = require('../src/lib/memory-library');
const { createRequireToken, ScopedTokenRegistry } = require('../src/lib/require-token');
const createMemoryRouter = require('../src/routes/memory');

const HER = '昨天我们去看了海，风很大。她今天加班到很晚才回家。';
const ENTRY = '她喜欢在加班之后喝热的豆浆。';
const LIST = '/api/workspaces/desk/memory';

async function fixture(t, { entries, wordListDir, homeKind = null } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'memory-routes-'));
  const store = open(path.join(root, 'store.db'));
  const corpus = entries || [{ speaker: '她', content: HER }, { speaker: '小机', content: '我知道啦。' }];
  const archive = { error: null, exportFor: () => { if (archive.error) throw archive.error; return corpus; } };
  const library = new MemoryLibrary({ store, archive, wordListDir });
  const windows = [{ id: 'one', displayName: '一号', workspace: 'desk', transport: 'local', runner: 'claude', model: 'sample' }];
  const workspace = { workspaces: () => [{ id: 'desk', displayName: '工作:/区' }, { id: 'empty' }] };
  const homeBridge = { config: { kind: homeKind } };
  const scopedTokens = new ScopedTokenRegistry();
  const processToken = scopedTokens.create('one');
  const delegated = scopedTokens.delegate(processToken);
  const requireToken = createRequireToken({
    loadToken: () => 'test-app-token', scopedTokens,
    deviceKeys: { authenticate: (token) => (token === 'test-device-key' ? { id: 'device' } : null), trackConnection() {} },
    phoneKeys: { authenticate: (token) => (token === 'test-phone-key' ? { id: 'phone', name: '手机' } : null), trackConnection() {} },
  });
  const app = express();
  app.use(express.json());
  // server.js 交给路由的是「判完自己 next()」的中间件；createRequireToken 是「判完回 true/false」
  // 的那个，这里照 server.js 包一层再交进去。
  const gate = (req, res, next) => { if (requireToken(req, res)) next(); };
  app.use(createMemoryRouter({
    memory: library,
    manager: { list: () => windows, get: (id) => windows.find((window) => window.id === id) },
    workspace, homeBridge, requireToken: gate,
  }));
  const server = http.createServer(app);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(async () => {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
    store.close();
    fs.rmSync(root, { recursive: true, force: true });
  });
  const url = (route) => `http://127.0.0.1:${server.address().port}${route}`;
  const request = (route, { method = 'GET', token = 'test-app-token', body } = {}) => fetch(url(route), {
    method,
    headers: { Authorization: `Bearer ${token}`, ...(body === undefined ? {} : { 'Content-Type': 'application/json' }) },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  return { root, store, archive, library, windows, processToken, delegated, request };
}

const hand = (content, overrides = {}) => ({ content, quote: '她今天加班到很晚才回家', triggers: ['豆浆'], ...overrides });

async function seed(h) {
  const inserted = h.library.write({ partition: '', workspaceId: 'desk' }, [
    hand(ENTRY),
    hand('周末我们去了海边看日落，风很大。', { triggers: ['看日落'] }),
  ], { source: 'hand' });
  const review = h.library.write({ partition: '', workspaceId: 'desk' }, [
    { content: '她的猫叫团子，晚上喜欢睡在窗台上。', triggers: ['学习', '吃饭'] },
  ], { source: 'import' });
  return { first: inserted[0].id, second: inserted[1].id, review: review[0].id };
}

test('GET 列出这个工作区的条目，待审的也在，形状照 Entry', async (t) => {
  const h = await fixture(t);
  const ids = await seed(h);
  const response = await h.request(LIST);
  assert.equal(response.status, 200);
  const { entries } = await response.json();
  assert.deepEqual(entries.map((entry) => entry.id), [ids.review, ids.second, ids.first]);
  const pending = entries[0];
  assert.equal(pending.status, 'review');
  assert.equal(pending.reviewReason, 'not_callable');
  assert.deepEqual(Object.keys(pending), ['id', 'workspaceId', 'content', 'title', 'focus', 'happenedAt',
    'type', 'quote', 'quoteChecked', 'source', 'status', 'reviewReason', 'topics', 'valence', 'arousal',
    'tension', 'confidence', 'links', 'triggers', 'aliases', 'antiTriggers', 'createdAt', 'updatedAt']);
  assert.equal(pending.title, null);
  assert.deepEqual(pending.antiTriggers, []);
});

function seedPages(h, count = 1000) {
  const repo = h.library.repository;
  const at = '2026-11-23T04:00:00.000Z';
  const ids = repo.transaction(() => Array.from({ length: count }, (_, i) => {
    const id = repo.insert({ partition: '', workspaceId: 'desk', content: `正文 ${i % 10}`, contentHash: String(i),
      title: i === 0 ? 'Älpha title' : null, focus: i === 1 ? 'ÄLPHA focus' : null,
      happenedAt: null, type: null, quote: null, source: 'import', status: i % 2 ? 'review' : 'current',
      reviewReason: null, createdAt: at, updatedAt: at });
    repo.insertKeys(id, ['trigger', 'alias', 'anti'].map((kind, j) => [kind, [
      `key-${kind}`, i === j + 2 ? 'äLpHa' : `other-${kind}`,
    ]]));
    return id;
  }));
  return ids;
}

const pageRequest = (h, query, route = LIST) => h.request(`${route}?${new URLSearchParams(query)}`);

test('GET 千条同一毫秒、各六把钥匙：默认 50，查库次数有界，按值继续翻页', async (t) => {
  const h = await fixture(t);
  const ids = seedPages(h);
  const methods = ['all', 'get', 'run', 'iterate'].map(name => t.mock.method(StatementSync.prototype, name));
  const first = await (await h.request(LIST)).json();
  const calls = methods.reduce((sum, method) => sum + method.mock.callCount(), 0);
  assert.ok(calls > 0 && calls <= 8, `首屏 SQL ${calls} 次（必须 ≤ 8）`);
  t.diagnostic(`千条首屏 SQL ${calls} 次`);
  assert.deepEqual(first.entries.map(entry => entry.id), ids.slice(-50).reverse());
  assert.deepEqual([first.total, first.reviewCount, first.matched], [1000, 500, 1000]);
  assert.equal(first.entries[0].antiTriggers.length, 2);
  const all = [...first.entries.map(entry => entry.id)];
  for (let next = first.nextCursor; next;) {
    const page = await (await pageRequest(h, { cursor: next, limit: 200 })).json();
    assert.notEqual(page.nextCursor, next);
    all.push(...page.entries.map(entry => entry.id));
    next = page.nextCursor;
  }
  assert.deepEqual(all, [...ids].reverse());
  h.library.repository.remove(ids.at(-50));
  const next = await (await pageRequest(h, { cursor: first.nextCursor })).json();
  assert.deepEqual(next.entries.map(entry => entry.id), ids.slice(-100, -50).reverse());
});

test('GET 后台搜索/筛选和三个数；游标不能跨工作区、搜索或待审', async (t) => {
  const h = await fixture(t);
  const ids = seedPages(h, 12);
  const result = await (await pageRequest(h, { q: ' ÄlPHA ' })).json();
  assert.deepEqual(result.entries.map(entry => entry.id), ids.slice(0, 5).reverse());
  assert.deepEqual([result.total, result.reviewCount, result.matched], [12, 6, 5]);
  const first = await (await pageRequest(h, { q: 'äLpHa', limit: 1, status: 'review' })).json();
  assert.deepEqual([first.total, first.reviewCount, first.matched], [12, 6, 2]);
  const good = await (await pageRequest(h, { q: ' ÄLPHA ', status: 'review', cursor: first.nextCursor })).json();
  assert.deepEqual(good.entries.map(entry => entry.id), [ids[1]]);
  for (const [query, route] of [
    [{ cursor: 'bad:' }], [{ cursor: first.nextCursor, q: 'other', status: 'review' }],
    [{ cursor: first.nextCursor, q: 'älpha' }],
    [{ cursor: first.nextCursor, q: 'älpha', status: 'review' }, '/api/workspaces/empty/memory'],
  ]) {
    const bad = await pageRequest(h, query, route);
    assert.equal(bad.status, 400);
    assert.equal((await bad.json()).code, 'invalid_cursor');
  }
  for (const query of [{ status: 'current' }, { q: '字'.repeat(201) }, [['q', 'one'], ['q', 'two']]]) {
    const bad = await pageRequest(h, query);
    assert.equal(bad.status, 400);
    assert.equal((await bad.json()).code, 'invalid_request');
  }
});

test('GET 只附本库中页外的连线目标和相似项，保留关联的钥匙并滤掉失效连线', async (t) => {
  const h = await fixture(t);
  const ids = seedPages(h, 6);
  const [link, similar, removed, foreign, , last] = ids;
  h.library.repository.remove(removed);
  h.store.db.prepare('UPDATE memory_entries SET workspace_id = ? WHERE id = ?').run('empty', foreign);
  const setLinks = h.store.db.prepare('UPDATE memory_entries SET links = ? WHERE id = ?');
  const connect = to => ({ to, label: null, why: '合成连线' });
  setLinks.run(JSON.stringify([link, removed, foreign].map(connect)), last);
  setLinks.run(JSON.stringify([last, removed].map(connect)), link);
  h.store.db.prepare('UPDATE memory_entries SET review_reason = ? WHERE id = ?').run(`similar:${similar}`, last);
  const page = await (await pageRequest(h, { limit: 1 })).json();
  assert.deepEqual(page.entries[0].links, [connect(link)]);
  const related = new Map(page.related.map(entry => [entry.id, entry]));
  assert.deepEqual(new Set(related.keys()), new Set([link, similar]));
  assert.deepEqual(related.get(link).links, [connect(last)]);
  assert.equal(related.get(similar).aliases.length, 2);
});

test('GET 按编号只批取同库目标，不展开下一跳，不接分页参数', async (t) => {
  const h = await fixture(t);
  const [linked, source, foreign, deleted] = seedPages(h, 4);
  h.library.repository.remove(deleted);
  h.store.db.prepare('UPDATE memory_entries SET workspace_id = ? WHERE id = ?').run('empty', foreign);
  const link = to => ({ to, label: null, why: '已有连线' });
  h.store.db.prepare('UPDATE memory_entries SET links = ? WHERE id = ?')
    .run(JSON.stringify([link(linked), link(foreign), link(deleted)]), source);
  const found = await pageRequest(h, { ids: [source, foreign, deleted, source].join(',') });
  assert.equal(found.status, 200);
  const body = await found.json();
  assert.deepEqual(Object.keys(body), ['entries']);
  assert.deepEqual(body.entries.map(entry => entry.id), [source]);
  assert.deepEqual(body.entries[0].links, [link(linked)]);
  for (const query of [{ ids: '' }, { ids: '1,2.5' }, { ids: '9007199254740992' },
    { ids: '1,2,3,4,5,6,7,8,9' }, { ids: String(source), cursor: 'old' }]) {
    const invalid = await pageRequest(h, query);
    assert.equal(invalid.status, 400);
    assert.equal((await invalid.json()).code, 'invalid_request');
  }
});

test('GET 不认识的工作区404；家连不上503、远端窗口409，用自己的人话', async (t) => {
  const h = await fixture(t);
  assert.equal((await h.request('/api/workspaces/nope/memory')).status, 404);
  const missing = await (await h.request('/api/workspaces/nope/memory')).json();
  assert.equal(missing.code, 'unknown_workspace');

  const home = await fixture(t, { homeKind: 'mousecrew' });
  home.windows[0] = { ...home.windows[0], homeIdentity: { id: 'home-one' } };
  const homeResponse = await home.request(LIST);
  assert.equal(homeResponse.status, 503);
  const homeBody = await homeResponse.json();
  assert.equal(homeBody.code, 'home_unreachable');
  assert.match(homeBody.error, /家里的记忆库这次没连上/);

  const remote = await fixture(t);
  remote.windows[0] = { ...remote.windows[0], transport: 'ssh' };
  const remoteResponse = await remote.request(LIST);
  assert.equal(remoteResponse.status, 409);
  const remoteBody = await remoteResponse.json();
  assert.equal(remoteBody.code, 'not_local');
  assert.match(remoteBody.error, /看不到这个工作区的记忆库/);
});

test('PATCH 改一条：回 entry / demoted / warnings；正文键和类型不对 400', async (t) => {
  const h = await fixture(t);
  const ids = await seed(h);
  const ok = await h.request(`${LIST}/${ids.first}`, {
    method: 'PATCH', body: { title: '豆浆', triggers: ['热豆浆', '学习'] },
  });
  assert.equal(ok.status, 200);
  const body = await ok.json();
  assert.equal(body.entry.title, '豆浆');
  assert.deepEqual(body.entry.triggers, ['热豆浆']);
  assert.deepEqual(body.demoted, [{ word: '学习', reason: 'common_word' }]);
  assert.deepEqual(body.warnings, []);  // 还剩「热豆浆」，叫得出；正文没改成那条像的

  for (const bad of [{ nope: 1 }, { triggers: '豆浆' }, { triggers: [1] }, { content: 7 }, { title: 7 }]) {
    const response = await h.request(`${LIST}/${ids.first}`, { method: 'PATCH', body: bad });
    assert.equal(response.status, 400, JSON.stringify(bad));
    assert.equal((await response.json()).code, 'invalid_request');
  }
});

test('PATCH 的失败各自回对码：404 / 422 / 409', async (t) => {
  const h = await fixture(t);
  const ids = await seed(h);
  const missing = await h.request(`${LIST}/9999`, { method: 'PATCH', body: { title: 'x' } });
  assert.equal(missing.status, 404);
  assert.equal((await missing.json()).code, 'unknown_memory');
  assert.equal((await h.request(`${LIST}/abc`, { method: 'PATCH', body: { title: 'x' } })).status, 404);

  const tooLong = await h.request(`${LIST}/${ids.first}`, { method: 'PATCH', body: { title: '题'.repeat(61) } });
  assert.equal(tooLong.status, 422);
  assert.equal((await tooLong.json()).code, 'too_long');

  const duplicate = await h.request(`${LIST}/${ids.first}`, {
    method: 'PATCH', body: { content: '周末我们去了海边看日落，风很大。' },
  });
  assert.equal(duplicate.status, 422);
  assert.equal((await duplicate.json()).code, 'duplicate');

  const quote = await h.request(`${LIST}/${ids.first}`, { method: 'PATCH', body: { quote: '她今天睡了很久才起来' } });
  assert.equal(quote.status, 422);
  assert.equal((await quote.json()).code, 'quote_not_found');

  h.archive.error = Object.assign(new Error('还没切完'), { code: 'archive_not_ready' });
  const notReady = await h.request(`${LIST}/${ids.first}`, { method: 'PATCH', body: { quote: '昨天我们去看了海' } });
  assert.equal(notReady.status, 409);
  assert.equal((await notReady.json()).code, 'archive_not_ready');
});

test('PATCH 改钥匙时词表读不到回 500；别的 partition 的条目 404', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'memory-routes-words-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.writeFileSync(path.join(root, 'common-words-jieba.txt'), '# 空\n');
  fs.writeFileSync(path.join(root, 'common-words-companion.txt'), '哈哈\n');
  const h = await fixture(t, { wordListDir: root });
  const insert = (partition) => Number(h.store.db.prepare(`INSERT INTO memory_entries
    (partition, workspace_id, content, content_hash, source, status, created_at, updated_at)
    VALUES (?, 'desk', '别处的一条', 'hash', 'hand', 'review', 'now', 'now')`).run(partition).lastInsertRowid);
  const foreign = insert('abc');
  const response = await h.request(`${LIST}/${foreign}`, { method: 'PATCH', body: { title: 'x' } });
  assert.equal(response.status, 404);
  assert.equal((await h.request(`${LIST}/${foreign}`, { method: 'PATCH', body: { triggers: ['豆浆'] } })).status, 404);

  const local = insert('');
  const broken = await h.request(`${LIST}/${local}`, { method: 'PATCH', body: { triggers: ['豆浆'] } });
  assert.equal(broken.status, 500);
  assert.equal((await broken.json()).code, 'word_list_unavailable');
  const unchanged = await (await h.request(LIST)).json();
  assert.deepEqual(unchanged.entries.find((entry) => entry.id === local).triggers, []);
});

test('DELETE 和 approve：404、409、删了就没了', async (t) => {
  const h = await fixture(t);
  const ids = await seed(h);
  const deleted = await h.request(`${LIST}/${ids.first}`, { method: 'DELETE' });
  assert.equal(deleted.status, 200);
  assert.deepEqual(await deleted.json(), { deleted: ids.first });
  const missingDelete = await h.request(`${LIST}/${ids.first}`, { method: 'DELETE' });
  assert.equal(missingDelete.status, 404);
  assert.equal((await missingDelete.json()).code, 'unknown_memory');

  const approved = await h.request(`${LIST}/${ids.review}/approve`, { method: 'POST' });
  assert.equal(approved.status, 200);
  const { entry } = await approved.json();
  assert.equal(entry.status, 'current');
  assert.equal(entry.reviewReason, null);
  const again = await h.request(`${LIST}/${ids.review}/approve`, { method: 'POST' });
  assert.equal(again.status, 409);
  assert.equal((await again.json()).code, 'not_in_review');
  const missingApprove = await h.request(`${LIST}/9999/approve`, { method: 'POST' });
  assert.equal(missingApprove.status, 404);
  assert.equal((await missingApprove.json()).code, 'unknown_memory');
});

for (const [mode, homeKind, remote] of [
  ['home_unreachable', 'mousecrew', { homeIdentity: { id: 'remote' } }],
  ['not_local', null, { transport: 'ssh' }],
]) {
  for (const method of ['PATCH', 'DELETE', 'POST']) {
    test(`${method} 非本机 ${mode}，条目和状态原样保留`, async t => {
      const h = await fixture(t, { homeKind });
      const ids = await seed(h);
      const before = h.library.list({ partition: '', workspaceId: 'desk' });
      h.windows.push({ ...h.windows[0], id: 'remote', ...remote });
      const route = method === 'POST' ? `${LIST}/${ids.review}/approve` : `${LIST}/${ids.first}`;
      const changed = await h.request(route, { method, ...(method === 'PATCH' ? { body: { title: '试图修改' } } : {}) });
      assert.equal(changed.status, mode === 'not_local' ? 409 : 503);
      assert.equal((await changed.json()).code, mode);
      assert.deepEqual(h.library.list({ partition: '', workspaceId: 'desk' }), before);
    });
  }
}

test('门：窗口令牌、代理令牌、设备钥匙、手机钥匙四个口子都 403；不带令牌 401', async (t) => {
  const h = await fixture(t);
  const ids = await seed(h);
  const calls = [
    [LIST, { method: 'GET' }],
    [`${LIST}/${ids.first}`, { method: 'PATCH', body: { title: 'x' } }],
    [`${LIST}/${ids.first}`, { method: 'DELETE' }],
    [`${LIST}/${ids.review}/approve`, { method: 'POST' }],
  ];
  for (const [route, options] of calls) {
    for (const token of [h.processToken, h.delegated, 'test-device-key']) {
      assert.equal((await h.request(route, { ...options, token })).status, 403, `${token} ${route}`);
    }
    assert.equal((await h.request(route, { ...options, token: '' })).status, 401);
    assert.equal((await h.request(route, { ...options, token: 'test-phone-key' })).status, 403, `手机钥匙 ${route}`);
  }
});

test('回包和报错里不带原话以外的库内幕；正文只在条目里', async (t) => {
  const h = await fixture(t);
  const ids = await seed(h);
  const missing = await (await h.request(`${LIST}/9999`, { method: 'PATCH', body: { title: 'x' } })).json();
  assert.deepEqual(Object.keys(missing).sort(), ['code', 'error']);
  assert.doesNotMatch(JSON.stringify(missing), new RegExp(ENTRY));
  const quoteText = '她今天睡了很久才起来';
  const badQuote = await (await h.request(`${LIST}/${ids.first}`, { method: 'PATCH', body: { quote: quoteText } })).json();
  assert.equal(badQuote.code, 'quote_not_found');
  assert.doesNotMatch(JSON.stringify(badQuote), new RegExp(quoteText), '坏引文不进回包');
  assert.match(badQuote.error, /引文里有对不上的段落/);
  const list = await (await h.request(LIST)).json();
  assert.equal(list.entries.length, 3);
  assert.ok(list.entries.some((entry) => entry.content === ENTRY));
});
test('PATCH 加成字段：传了就存、没传保留、null 清掉；形状范围不对 422，连线目标连不上 400', async (t) => {
  const h = await fixture(t);
  const ids = await seed(h);
  const route = `${LIST}/${ids.first}`;
  const set = await h.request(route, { method: 'PATCH', body: {
    topics: [' 豆浆 ', '豆浆'], valence: 0.4, arousal: 0.1, tension: 0.2, confidence: 1,
    links: [{ to: ids.second, label: ' 海边 ', why: '同一天' }],
  } });
  assert.equal(set.status, 200);
  const setBody = await set.json();
  assert.deepEqual(setBody.entry.topics, ['豆浆']);
  assert.deepEqual(setBody.entry.links, [{ to: ids.second, label: '海边', why: '同一天' }]);
  assert.equal(setBody.entry.confidence, 1);

  const kept = await (await h.request(route, { method: 'PATCH', body: { title: '只改标题' } })).json();
  assert.equal(kept.entry.title, '只改标题');
  assert.deepEqual(kept.entry.topics, ['豆浆']);
  assert.equal(kept.entry.valence, 0.4);
  assert.deepEqual(kept.entry.links, [{ to: ids.second, label: '海边', why: '同一天' }]);

  const cleared = await (await h.request(route, { method: 'PATCH', body: { topics: null, links: null, confidence: null } })).json();
  assert.deepEqual(cleared.entry.topics, []);
  assert.deepEqual(cleared.entry.links, []);
  assert.equal(cleared.entry.confidence, null);
  assert.equal(cleared.entry.valence, 0.4, '没传的保留原值');

  const listed = (await (await h.request(LIST)).json()).entries.find((entry) => entry.id === ids.first);
  assert.deepEqual(listed.topics, []);
  assert.equal(listed.valence, 0.4);
  assert.equal(listed.tension, 0.2);

  const outOfRange = await h.request(route, { method: 'PATCH', body: { valence: 2 } });
  assert.equal(outOfRange.status, 422);
  assert.equal((await outOfRange.json()).code, 'invalid_bonus');
  const wrongShape = await h.request(route, { method: 'PATCH', body: { links: [{ to: '2', why: '好' }] } });
  assert.equal(wrongShape.status, 422);
  assert.equal((await wrongShape.json()).code, 'invalid_bonus');

  for (const links of [[{ to: 9999, why: '不在了' }], [{ to: ids.first, why: '指自己' }]]) {
    const missing = await h.request(route, { method: 'PATCH', body: { links } });
    assert.equal(missing.status, 400);
    const body = await missing.json();
    assert.equal(body.code, 'link_target_missing');
    assert.match(body.error, /不在这个工作区的库里/);
  }
  assert.deepEqual((await (await h.request(LIST)).json()).entries.find((entry) => entry.id === ids.first).links, []);
});
