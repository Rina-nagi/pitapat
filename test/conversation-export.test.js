'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { DatabaseSync } = require('node:sqlite');
const path = require('node:path');
const http = require('node:http');
const express = require('express');
const { open } = require('../src/db');
const ConversationRepository = require('../src/lib/ConversationRepository');
const ConversationArchive = require('../kit/core/conversationArchive/ConversationArchive');
const { createRequireToken, ScopedTokenRegistry } = require('../src/lib/require-token');
const createConversationExportRouter = require('../src/routes/conversation-export');
const { temporaryRoot } = require('./server-cli-fixture.cjs');
const { encodeCursor, decodeCursor } = require('../src/lib/list-page');
const ConversationExportPages = require('../src/lib/ConversationExportPages');

const WORKSPACE = '/api/workspaces/desk/conversation-export';
const SESSION = '/api/agents/one/sessions/session-one/conversation-export';

async function fixture(t) {
  const { root } = temporaryRoot(t);
  const store = open(path.join(root, 'store.db'));
  const repository = new ConversationRepository(store);
  const one = { id: 'one', displayName: '一号鼠', workspace: 'desk', transport: 'local', runner: 'claude', model: 'sample-model' };
  const two = { ...one, id: 'two', displayName: '二号鼠' };
  const windows = [one, two];
  const archive = new ConversationArchive({ directory: path.join(root, 'archive'), repository,
    getOrigins: () => windows, onReport() {} });
  assert.equal(archive.backfill({ created: 'test-backup' }).ready, true);
  const scopedTokens = new ScopedTokenRegistry();
  const processToken = scopedTokens.create(one.id), delegated = scopedTokens.delegate(processToken);
  const requireToken = createRequireToken({ loadToken: () => 'test-app-token', scopedTokens,
    deviceKeys: { authenticate: token => token === 'test-device-key' ? { id: 'test-device' } : null, trackConnection() {} },
    phoneKeys: { authenticate: token => token === 'test-phone-key' ? { id: 'test-phone' } : null, trackConnection() {} } });
  const homeBridge = { config: {} };
  const manager = { get: id => windows.find(w => w.id === id), list: () => windows };
  const workspace = { workspaces: () => [{ id: 'desk', displayName: '工作:/区' }, { id: 'empty' }] };
  const app = express();
  app.use((req, res, next) => { if (requireToken(req, res)) next(); });
  app.use(createConversationExportRouter({ manager, workspace, homeBridge, conversationArchive: archive }));
  const server = http.createServer(app);
  // 后台和测试同一个事件循环：两次请求之间同步插上万条超过保活时限时，复用的连接会在读到请求前被掐（ECONNRESET）。
  server.keepAliveTimeout = 0;
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(async () => {
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
    store.close();
  });
  let serial = 0;
  const insert = (window, role, content, metadata = {}) => {
    const result = store.msg.insert.run(`dm-${window.id}`, role, content,
      new Date(Date.UTC(2026, 0, 1) + ++serial * 1000).toISOString(), JSON.stringify(metadata));
    const row = store.db.prepare('SELECT * FROM messages WHERE id = ?').get(Number(result.lastInsertRowid));
    archive.record(row, window); return row;
  };
  return { root, store, repository, archive, one, two, windows, homeBridge, manager, workspace, insert, processToken, delegated,
    request: (route, token = 'test-app-token') => fetch(`http://127.0.0.1:${server.address().port}${route}`, {
      headers: { Authorization: `Bearer ${token}` },
    }) };
}

function populate(h) {
  const meta = { localSessionId: 'session-one', tool_calls: [{ secret: 'metadata-private-sentinel' }], path: '/private/metadata-path', token: 'metadata-token' };
  h.insert(h.one, 'user', '她说\n「纯文字」😀', meta);
  h.insert(h.one, 'assistant', 'App回复', { ...meta, caller: 'dm' });
  h.insert(h.one, 'assistant', '心跳回复', { ...meta, caller: 'heartbeat' });
  h.insert(h.one, 'user', '第二段人话', { localSessionId: 'session-two', source: 'telegram' });
  h.insert(h.one, 'assistant', '第二段回复', { localSessionId: 'session-two', caller: 'dm:post' });
  h.insert(h.two, 'user', '已归档窗口的人话', { localSessionId: 'session-three' });
  h.insert(h.two, 'assistant', '已归档窗口的心跳', { localSessionId: 'session-three', caller: 'heartbeat:bridge' });
  h.insert(h.one, 'user', '尚未跑起来的排队人话');
  for (const caller of ['group:bridge', 'meeting', 'order:dispatcher-notify']) h.insert(h.one, 'assistant', `不收录-${caller}`, { ...meta, caller });
  h.insert(h.one, 'system', 'system-private-sentinel', meta);
  h.insert(h.one, 'tool', 'tool-private-sentinel', meta);
  h.insert({ ...h.one, id: 'other', workspace: 'other' }, 'user', '别的工作区');
  h.repository.import({ messageId: 999, windowId: 'two', speaker: '她', at: '2025-12-31T00:00:00.000Z', source: 'App', content: '旧archive导回原话', truncated: true }, { partition: '', workspaceId: 'desk' });
  h.windows.splice(1, 1);
}

test('workspace export includes archived windows and old imported text through the existing policy in timestamp order', async t => {
  const h = await fixture(t); populate(h);
  const before = h.store.db.prepare('SELECT * FROM messages ORDER BY id').all();
  const response = await h.request(`${WORKSPACE}?limit=200`);
  assert.equal(response.status, 200);
  const { entries, name } = await response.json();
  assert.equal(name, '工作:/区'); assert.equal(entries.length, 9);
  assert.deepEqual(entries, h.archive.sourceFor(h.one));
  assert.deepEqual(entries.map(e => e.at), entries.map(e => e.at).sort());
  assert.ok(entries.some(e => e.windowId === 'two' && e.content === '已归档窗口的人话'));
  assert.equal(entries[0].content, '旧archive导回原话');
  assert.equal(entries[0].localSessionId, null); assert.equal(entries[0].truncated, true);
  assert.equal(entries.at(-1).localSessionId, null);
  assert.deepEqual(h.store.db.prepare('SELECT * FROM messages ORDER BY id').all(), before, 'export must not mutate original database rows');
});

test('export never includes system prompts, tools or raw metadata', async t => {
  const h = await fixture(t); populate(h);
  const { entries } = await (await h.request(`${WORKSPACE}?limit=200`)).json();
  assert.doesNotMatch(JSON.stringify(entries), /system-private|tool-private|metadata-private|metadata-token|metadata-path|不收录|别的工作区|tool_calls/);
  for (const entry of entries) assert.deepEqual(Object.keys(entry).filter(key => !['messageId', 'at', 'speaker', 'windowId', 'source', 'content', 'localSessionId', 'brain', 'model', 'truncated'].includes(key)), []);
  const reply = entries.find(e => e.content === 'App回复');
  assert.equal(reply.brain, 'claude'); assert.equal(reply.model, 'sample-model');
});

test('session export selects only the exact window and local session, not queued or imported null sessions', async t => {
  const h = await fixture(t); populate(h);
  const response = await h.request(`${SESSION}?limit=200`);
  assert.equal(response.status, 200);
  const { entries } = await response.json();
  assert.equal(entries.length, 3);
  assert.ok(entries.every(e => e.windowId === 'one' && e.localSessionId === 'session-one'));
  assert.deepEqual(entries.map(e => e.content), ['她说\n「纯文字」😀', 'App回复', '心跳回复']);
});

for (const [label, getToken] of [
  ['window token', h => h.processToken], ['delegated token', h => h.delegated], ['device key', () => 'test-device-key'],
]) test(`export gate rejects ${label} with 403 before reading any database snapshot`, async t => {
  const h = await fixture(t); let reads = 0;
  t.mock.method(h.archive, 'exportPage', () => { reads++; throw Error('must not read'); });
  for (const route of [WORKSPACE, SESSION]) assert.equal((await h.request(route, getToken(h))).status, 403);
  assert.equal(reads, 0);
});

test('the App token can export while unlisted export routes refuse the phone key', async t => {
  const h = await fixture(t); populate(h);
  for (const token of ['test-app-token', 'test-phone-key']) for (const route of [WORKSPACE, SESSION]) {
    assert.equal((await h.request(`${route}?limit=200`, token)).status, token === 'test-phone-key' ? 403 : 200);
  }
});

test('empty scope, incomplete cutover and failed database reads remain distinct failures', async t => {
  const h = await fixture(t);
  for (const route of [WORKSPACE, SESSION]) {
    const response = await h.request(`${route}?limit=200`);
    assert.equal(response.status, 409); assert.equal((await response.json()).code, 'archive_empty');
  }
  h.archive.ready = false;
  const notReady = await h.request(`${WORKSPACE}?limit=200`);
  assert.equal(notReady.status, 409); assert.equal((await notReady.json()).code, 'archive_not_ready');
  h.archive.ready = true;
  t.mock.method(h.repository, 'exportPage', () => { throw Error('/private/secret-database-path'); });
  const broken = await h.request(`${WORKSPACE}?limit=200`);
  assert.equal(broken.status, 500);
  const data = await broken.json(); assert.equal(data.code, 'archive_unavailable');
  assert.doesNotMatch(JSON.stringify(data), /secret-database-path/);
});

test('member devices explain home ownership instead of exporting a partial local database; remote windows reject', async t => {
  const h = await fixture(t); populate(h); let reads = 0;
  t.mock.method(h.archive, 'exportPage', () => { reads++; return { entries: [], nextAfter: null }; });
  h.homeBridge.config.kind = 'mousecrew'; h.one.homeIdentity = { id: 'home-one' };
  for (const route of [WORKSPACE, SESSION]) {
    const data = await (await h.request(`${route}?limit=200`)).json(); assert.equal(data.code, 'home_required'); assert.match(data.error, /原话存在家那台/);
  }
  delete h.one.homeIdentity; h.one.transport = 'ssh';
  for (const route of [WORKSPACE, SESSION]) assert.equal((await (await h.request(`${route}?limit=200`)).json()).code, 'not_local');
  assert.equal(reads, 0);
  assert.equal((await h.request('/api/workspaces/missing/conversation-export?limit=200')).status, 404);
  assert.equal((await h.request('/api/agents/missing/sessions/session-one/conversation-export?limit=200')).status, 404);
});

async function collectPages(h, route, first) {
  const entries = [...first.entries];
  let cursor = first.nextCursor, pages = 1;
  while (cursor) {
    assert.ok(pages++ < 100, 'export must reach the end');
    const response = await h.request(`${route}?limit=3&cursor=${cursor}`);
    assert.equal(response.status, 200);
    const page = await response.json();
    entries.push(...page.entries);
    cursor = page.nextCursor;
  }
  return entries;
}

function expectedEntries(h, session) {
  const entries = h.archive.sourceFor(h.one);
  return session === undefined ? entries : entries.filter(entry => entry.windowId === h.one.id && entry.localSessionId === session);
}

function manyEntries(h) {
  populate(h);
  for (let i = 0; i < 45; i++) {
    const window = i % 3 ? h.one : h.two;
    h.insert(window, i % 2 ? 'assistant' : 'user', `原话-${i}`, {
      localSessionId: window.id === 'two' ? 'session-three' : i % 2 ? 'session-one' : 'session-two', caller: 'dm',
    });
  }
  for (let i = 0; i < 20; i++) h.insert(h.one, 'assistant', `排除-${i}`, { localSessionId: 'session-one', caller: 'meeting' });
  h.insert(h.one, 'assistant', '排除后的人话回复', { localSessionId: 'session-one', caller: 'dm' });
  h.insert({ ...h.one, workspace: 'elsewhere' }, 'user', '同窗同会话但不同范围', { localSessionId: 'session-one' });
}

test('both paged HTTP exports equal the old export once, including long excluded stretches and imported old timestamps', async t => {
  const h = await fixture(t); manyEntries(h);
  for (const [route, session] of [[WORKSPACE, undefined], [SESSION, 'session-one']]) {
    const expected = expectedEntries(h, session);
    const response = await h.request(`${route}?limit=3`);
    assert.equal(response.status, 200);
    const first = await response.json();
    const cursor = decodeCursor(first.nextCursor);
    assert.equal(cursor.upTo, h.store.db.prepare('SELECT max(id) AS id FROM messages').get().id);
    const expectedAt = session ? h.store.db.prepare('SELECT ts FROM messages WHERE content = ?')
      .get('同窗同会话但不同范围').ts : Date.parse(expected.at(-1).at);
    assert.equal(cursor.upToAt, expectedAt);
    assert.equal(cursor.kind, session ? 'session' : 'workspace');
    assert.deepEqual(cursor.target, session ? ['one', session] : 'desk');
    t.mock.method(h.archive, 'exportFor', () => { throw Error('paged path must never read the whole scope'); });
    const entries = await collectPages(h, route, first);
    assert.deepEqual(entries, expected);
    assert.equal(new Set(entries.map(e => e.messageId)).size, expected.length);
    t.mock.restoreAll();
  }
});

test('excluded rows consume page slots and cursors advance through empty projected pages', async t => {
  const h = await fixture(t);
  for (let i = 0; i < 12; i++) h.insert(h.one, 'assistant', '不导出', { caller: 'meeting', localSessionId: 'session-one' });
  h.insert(h.one, 'user', '最后一条', { localSessionId: 'session-one' });
  for (const route of [WORKSPACE, SESSION]) {
    const response = await h.request(`${route}?limit=3`);
    assert.equal(response.status, 200);
    const first = await response.json();
    assert.deepEqual(first.entries, []); assert.ok(first.nextCursor);
    assert.deepEqual((await collectPages(h, route, first)).map(e => e.content), ['最后一条']);
  }
});

test('paged exports keep upTo while rows arrive or disappear between requests', async t => {
  const h = await fixture(t); manyEntries(h);
  for (const [route, session] of [[WORKSPACE, undefined], [SESSION, 'session-one']]) {
    const expected = expectedEntries(h, session);
    const first = await (await h.request(`${route}?limit=3`)).json();
    const removed = expected.at(-2);
    const early = h.insert(h.one, 'user', '途中更早的新话', { localSessionId: 'session-one' });
    const ts = '2020-01-01T00:00:00.000Z';
    h.store.db.prepare('UPDATE messages SET ts = ? WHERE id = ?').run(ts, early.id);
    h.store.db.prepare('UPDATE conversation_message_origins SET original_time = ? WHERE message_id = ?').run(Date.parse(ts), early.id);
    h.insert(h.one, 'user', '途中更晚的新话', { localSessionId: 'session-one' });
    h.repository.deleteMessages(removed.windowId, [removed.messageId]);
    assert.deepEqual(await collectPages(h, route, first), expected.filter(e => e.messageId !== removed.messageId));
  }
});

test('reused highest ids never repeat or drop survivors and later timestamps stay beyond the snapshot', async t => {
  const h = await fixture(t); manyEntries(h);
  for (const [route, session] of [[WORKSPACE, undefined], [SESSION, 'session-one']]) {
    const expected = expectedEntries(h, session);
    const first = await (await h.request(`${route}?limit=3`)).json();
    const upTo = decodeCursor(first.nextCursor).upTo;
    const removed = h.store.db.prepare('SELECT id, channel FROM messages ORDER BY id DESC LIMIT 3').all();
    for (const row of removed) h.repository.deleteMessages(row.channel.slice(3), [row.id]);
    const a = h.insert(h.one, 'user', '复用编号新话一', { localSessionId: 'session-one' });
    const b = h.insert(h.one, 'user', '复用编号新话二', { localSessionId: 'session-one' });
    assert.ok(a.id <= upTo && b.id <= upTo);
    const entries = await collectPages(h, route, first);
    const kept = expected.filter(e => !removed.some(r => r.id === e.messageId));
    assert.deepEqual(expectedEntries(h, session).filter(e => e.content.startsWith('复用编号新话'))
      .map(e => e.content), ['复用编号新话一', '复用编号新话二']);
    assert.deepEqual(entries, kept);
  }
});

test('both HTTP tails include the timestamp ceiling and exclude twenty thousand later arrivals', async t => {
  const h = await fixture(t);
  const pages = [], readPage = h.repository.exportPages.page.bind(h.repository.exportPages);
  t.mock.method(h.repository.exportPages, 'page', (scope, filter, page) => {
    pages.push(page); return readPage(scope, filter, page);
  });
  for (let i = 0; i < 80; i++) h.insert(h.one, 'user', `原话-${i}`, { localSessionId: 'session-one' });
  const ts = '2026-01-01T00:00:00.000Z';
  h.store.db.prepare('UPDATE messages SET ts = ?').run(ts);
  h.store.db.prepare('UPDATE conversation_message_origins SET original_time = ?').run(Date.parse(ts));
  const expected = h.archive.exportFor(h.one);
  const firsts = [];
  for (const route of [WORKSPACE, SESSION]) {
    const response = await h.request(`${route}?limit=50`);
    assert.equal(response.status, 200);
    firsts.push(await response.json());
  }
  h.store.transaction(() => {
    for (let i = 0; i < 20000; i++) h.insert(h.one, 'user', `途中新增-${i}`, { localSessionId: 'session-one' });
  })();
  for (const [i, route] of [WORKSPACE, SESSION].entries()) {
    const response = await h.request(`${route}?limit=50&cursor=${firsts[i].nextCursor}`);
    assert.equal(response.status, 200);
    const tail = await response.json();
    assert.equal(tail.entries.length, 30); assert.equal(tail.nextCursor, null);
    assert.deepEqual([...firsts[i].entries, ...tail.entries], expected);
  }
  assert.equal(pages.length, 4);
  for (const page of pages) {
    assert.equal(page.upTo, 80);
    assert.equal(page.upToAt, typeof page.upToAt === 'number' ? Date.parse(ts) : ts);
  }
});

test('cursor shape and route identity are checked before reading, and pageLimit defaults and caps apply', async t => {
  const h = await fixture(t);
  for (let i = 0; i < 210; i++) h.insert(h.one, 'user', `原话-${i}`, { localSessionId: 'session-one' });
  for (const route of [WORKSPACE, SESSION]) {
    assert.equal((await (await h.request(`${route}?limit=bad`)).json()).entries.length, 50);
    assert.equal((await (await h.request(`${route}?limit=999`)).json()).entries.length, 200);
    const first = await (await h.request(`${route}?limit=3`)).json();
    const cursor = decodeCursor(first.nextCursor);
    const invalid = ['%', 'null', encodeCursor(null), encodeCursor({ ...cursor, upTo: 1.2 }),
      encodeCursor({ ...cursor, at: null }), encodeCursor({ ...cursor, upToAt: null }),
      encodeCursor({ ...cursor, upToAt: undefined }),
      encodeCursor({ ...cursor, upToAt: route === WORKSPACE ? cursor.at - 1 : '2000-01-01T00:00:00.000Z' }),
      encodeCursor({ ...cursor, target: 'other' }),
      encodeCursor({ ...cursor, v: 2 }), encodeCursor({ ...cursor, extra: true })];
    for (const raw of invalid) {
      const response = await h.request(`${route}?cursor=${encodeURIComponent(raw)}`);
      assert.equal(response.status, 400); assert.equal((await response.json()).code, 'invalid_cursor');
    }
    const continuation = await h.request(`${route}?cursor=${first.nextCursor}`);
    assert.equal(continuation.status, 200); assert.equal((await continuation.json()).entries.length, 50);
    const otherRoute = route === WORKSPACE ? '/api/workspaces/empty/conversation-export'
      : '/api/agents/one/sessions/another/conversation-export';
    const other = await h.request(`${otherRoute}?cursor=${first.nextCursor}`);
    assert.equal(other.status, 400); assert.equal((await other.json()).code, 'invalid_cursor');
    const swapped = await h.request(`${route === WORKSPACE ? SESSION : WORKSPACE}?cursor=${first.nextCursor}`);
    assert.equal(swapped.status, 400);
    const missing = await h.request(route);
    assert.equal(missing.status, 400); assert.equal((await missing.json()).code, 'export_needs_page');
  }
});

test('paged empty, not-ready, failed database and denied key paths stay distinct', async t => {
  const h = await fixture(t);
  for (const route of [WORKSPACE, SESSION]) {
    const response = await h.request(`${route}?limit=3`);
    assert.equal(response.status, 409); assert.equal((await response.json()).code, 'archive_empty');
  }
  h.archive.ready = false;
  assert.throws(() => h.archive.exportBounds(h.one, undefined), { code: 'archive_not_ready' });
  assert.throws(() => h.archive.exportPage(h.one, undefined, {}), { code: 'archive_not_ready' });
  assert.equal((await (await h.request(`${WORKSPACE}?limit=3`)).json()).code, 'archive_not_ready');
  h.archive.ready = true; h.insert(h.one, 'user', '原话');
  t.mock.method(h.archive, 'exportPage', () => { throw Error('/private/secret'); });
  const failed = await h.request(`${WORKSPACE}?limit=3`);
  assert.equal(failed.status, 500); assert.equal((await failed.json()).code, 'archive_unavailable');
  for (const route of [WORKSPACE, SESSION]) for (const token of [h.processToken, h.delegated, 'test-device-key'])
    assert.equal((await h.request(`${route}?limit=3`, token)).status, 403);
});

test('missing page parameters fail before any workspace window or archive reads, but permission still comes first', async t => {
  const h = await fixture(t); populate(h);
  const lookups = [];
  for (const [owner, method] of [[h.manager, 'get'], [h.manager, 'list'], [h.workspace, 'workspaces'], [h.archive, 'exportBounds'], [h.archive, 'exportPage']]) {
    const original = owner[method].bind(owner);
    t.mock.method(owner, method, (...args) => { lookups.push(method); return original(...args); });
  }
  for (const route of [WORKSPACE, SESSION]) assert.equal((await h.request(`${route}?limit=3`)).status, 200);
  for (const method of ['get', 'list', 'workspaces', 'exportBounds', 'exportPage']) assert.ok(lookups.includes(method));
  lookups.length = 0;
  for (const route of [WORKSPACE, SESSION, '/api/workspaces/missing/conversation-export', '/api/agents/missing/sessions/unknown/conversation-export']) {
    const response = await h.request(route);
    assert.equal(response.status, 400);
    assert.deepEqual(await response.json(), { code: 'export_needs_page', error: '导出要带 limit（每页最多 200），翻页带回包里的 nextCursor' });
    for (const token of [h.processToken, 'test-device-key']) assert.equal((await h.request(route, token)).status, 403);
  }
  assert.deepEqual(lookups, []);
});

test('whole workspace reads remain for memory but a session argument cannot silently broaden the scope', async t => {
  const h = await fixture(t); populate(h);
  assert.deepEqual(h.archive.exportFor(h.one), h.archive.sourceFor(h.one));
  assert.throws(() => h.archive.exportFor(h.one, 'session-one'), /session export requires pagination/);
  assert.equal(h.repository.sessionEntries, undefined);
});

test('production snapshot maxima and both page paths use export indexes without a temporary sort', async t => {
  const h = await fixture(t); manyEntries(h);
  const captured = [];
  let index;
  const prepare = h.store.db.prepare.bind(h.store.db);
  const reader = new ConversationExportPages({ exec: sql => h.store.db.exec(sql), prepare(sql) {
    const statement = prepare(sql);
    return { get(...params) {
      if (index) captured.push({ sql, params, index });
      return statement.get(...params);
    }, all(...params) {
      captured.push({ sql, params, index }); return statement.all(...params);
    } };
  } }, rows => rows);
  for (const filter of [null, { windowId: 'one', localSessionId: 'session-one' }]) {
    index = filter ? 'idx_messages_export_session' : 'conversation_origins_export_time';
    const scope = { partition: '', workspaceId: 'desk' };
    const page = { limit: 3, ...reader.bounds(scope, filter) };
    const first = reader.page(scope, filter, page);
    reader.page(scope, filter, { ...page, after: first.nextAfter });
  }
  const details = captured.map(({ sql, params }) => prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...params).map(r => r.detail).join('\n'));
  const sortPlan = prepare('EXPLAIN QUERY PLAN SELECT * FROM messages ORDER BY content').all().map(r => r.detail).join('\n');
  assert.match(sortPlan, /USE TEMP B-TREE/);
  for (let i = 0; i < details.length; i++) {
    assert.match(details[i], new RegExp(captured[i].index));
    assert.doesNotMatch(details[i], /USE TEMP B-TREE/);
  }
});

test('busy index creation warns, reads remain correct, and the next open retries both indexes', async t => {
  const h = await fixture(t); populate(h);
  const lock = new DatabaseSync(path.join(h.root, 'store.db'));
  t.after(() => lock.close());
  h.store.db.exec('DROP INDEX conversation_origins_export_time; DROP INDEX idx_messages_export_session');
  lock.exec('BEGIN IMMEDIATE');
  const warnings = [];
  t.mock.method(process.stderr, 'write', text => { warnings.push(text); return true; });
  const reader = new ConversationExportPages(h.store.db, rows => h.repository._project(rows));
  assert.equal(warnings.length, 2); assert.ok(warnings.every(s => /数据库正被另一连接锁住/.test(s)));
  for (const filter of [null, { windowId: 'one', localSessionId: 'session-one' }]) {
    const expected = expectedEntries(h, filter?.localSessionId);
    const scope = { partition: '', workspaceId: 'desk' };
    const page = { limit: 3, ...reader.bounds(scope, filter) }, entries = [];
    let after = null;
    do {
      const result = reader.page(scope, filter, { ...page, after });
      entries.push(...result.entries); after = result.nextAfter;
    } while (after);
    assert.deepEqual(entries, expected);
  }
  assert.equal(h.store.db.prepare("SELECT count(*) AS n FROM sqlite_master WHERE name IN ('conversation_origins_export_time', 'idx_messages_export_session')").get().n, 0);
  lock.exec('ROLLBACK');
  new ConversationExportPages(h.store.db, rows => rows);
  assert.equal(h.store.db.prepare("SELECT count(*) AS n FROM sqlite_master WHERE name IN ('conversation_origins_export_time', 'idx_messages_export_session')").get().n, 2);
  const broken = Object.assign(Error('broken'), { errcode: 11 });
  assert.throws(() => new ConversationExportPages({ exec() { throw broken; } }, rows => rows), error => error === broken);
});
