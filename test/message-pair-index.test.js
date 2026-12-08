'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');
const { randomUUID } = require('node:crypto');
const { boot } = require('./routes-helpers.cjs');
const HomeConnection = require('../src/lib/HomeConnection');
const MessagePairIndex = require('../src/lib/MessagePairIndex');
const { createPairIndex, pairKey } = require('../src/lib/home-dm-matches');

function oldDatabase(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'message-pairs-'));
  const h = { file: path.join(dir, 'old.db') };
  h.db = new DatabaseSync(h.file);
  h.db.exec(`CREATE TABLE messages (id INTEGER PRIMARY KEY, channel TEXT, role TEXT, metadata TEXT)`);
  t.after(() => {
    h.db?.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  return h;
}

test('真实配对口及家请求白名单：水位冻结、改turn不换身份、删尾复用不冒旧代际', async t => {
  const h = await boot(t), db = h.ctx.store.db;
  const insert = h.ctx.store.msg.insert;
  const first = Number(insert.run('dm-backend', 'assistant', 'first', '2026-12-03T00:00:00.000Z',
    JSON.stringify({ replyPairId: 'first' })).lastInsertRowid);
  insert.run('dm-backend', 'user', 'user', '2026-12-03T00:00:01.000Z', JSON.stringify({ dmId: 'user' }));
  const connection = new HomeConnection({ tokenFile: path.join(h.dir, 'auth.json'), kind: 'mousecrew' });
  const signal = new AbortController().signal;
  const route = '/api/agent/backend/history/matches';
  let watermark;
  const keys = ['replyPairId:first', 'replyPairId:late', 'dmId:user', 'replyPairId:renamed'];
  assert.deepEqual(await connection.post(h.base, route, signal, keys, {
    onOpen: headers => { watermark = Number(headers[MessagePairIndex.HEADER]); },
  }), [true, false, true, false]);
  assert.ok(Number.isSafeInteger(watermark) && watermark > 0);
  const late = Number(insert.run('dm-backend', 'assistant', 'late', '2026-12-03T00:00:02.000Z',
    JSON.stringify({ replyPairId: 'late' })).lastInsertRowid);
  assert.deepEqual(await connection.post(h.base, `${route}?at=${watermark}`, signal, keys), [true, false, true, false]);
  let later;
  assert.deepEqual(await connection.post(h.base, route, signal, keys, {
    onOpen: headers => { later = Number(headers[MessagePairIndex.HEADER]); },
  }), [true, true, true, false]);
  assert.ok(later > watermark);
  db.prepare('DELETE FROM messages WHERE id = ?').run(late);
  const reused = Number(insert.run('dm-backend', 'assistant', 'replacement', '2026-12-03T00:00:03.000Z',
    JSON.stringify({ replyPairId: 'late' })).lastInsertRowid);
  assert.equal(reused, late);
  assert.deepEqual(await connection.post(h.base, `${route}?at=${later}`, signal, keys), [true, false, true, false]);
  db.prepare('UPDATE messages SET metadata = ? WHERE id = ?').run(JSON.stringify({ replyPairId: 'first', turn: { id: 'turn' } }), first);
  assert.deepEqual(await connection.post(h.base, `${route}?at=${watermark}`, signal, keys), [true, false, true, false]);
  db.prepare('UPDATE messages SET metadata = ? WHERE id = ?').run(JSON.stringify({ replyPairId: 'renamed' }), first);
  assert.deepEqual(await connection.post(h.base, `${route}?at=${watermark}`, signal, keys), [false, false, true, false]);
  assert.deepEqual(await connection.post(h.base, route, signal, keys), [false, true, true, true]);
  for (const query of ['at=-1', 'at=1.1', 'at=00', 'at=9007199254740992', 'at=1&at=2', 'other=1']) {
    assert.equal((await h.call('POST', `${route}?${query}`, keys)).status, 400, query);
    await assert.rejects(connection.post(h.base, `${route}?${query}`, signal, keys), { code: 'unsupported_endpoint' });
  }
});

test('家侧桥来历史带同一配对代际，本机窗口仍是原回包', async t => {
  const h = await boot(t);
  const issued = await h.call('POST', '/api/device-keys', { name: 'Pair member', issueId: randomUUID() });
  assert.equal(issued.status, 200);
  assert.equal((await h.call('POST', '/api/group/roster', { device: 'pair-member', entries: [
    { id: 'pair-window', mouse: 'pair-mouse', name: 'Pair window', kind: 'main', thread: null, collected: false },
  ] }, { token: issued.body.key })).status, 200);
  const id = Number(h.ctx.store.msg.insert.run('dm-pair-window', 'assistant', 'reply', '2026-12-03T00:00:00.000Z',
    JSON.stringify({ replyPairId: 'remote' })).lastInsertRowid);
  const connection = new HomeConnection({ tokenFile: path.join(h.dir, 'auth.json'), kind: 'mousecrew' });
  const signal = new AbortController().signal;
  let watermark;
  const page = await connection.get(h.base, '/api/agent/pair-window/history', signal, {
    onOpen: headers => { watermark = Number(headers[MessagePairIndex.HEADER]); },
  });
  assert.equal(page.messages[0].id, id);
  assert.ok(Number.isSafeInteger(page.messages[0].pairGeneration) && page.messages[0].pairGeneration > 0);
  assert.ok(page.messages[0].pairGeneration <= watermark);
  assert.deepEqual(await connection.post(h.base, `/api/agent/pair-window/history/matches?at=${watermark}`,
    signal, ['replyPairId:remote']), [true]);
  let localHeader;
  const local = await connection.get(h.base, '/api/agent/backend/history', signal, {
    onOpen: headers => { localHeader = headers[MessagePairIndex.HEADER]; },
  });
  assert.equal(localHeader, undefined);
  assert.deepEqual(local, { messages: [], older: null });
});

test('旧消息回填仍按原pairKey认法，重开沿用代际及原最新本机turn选择', t => {
  const h = oldDatabase(t);
  const rows = [
    { role: 'user', metadata: JSON.stringify({ dmId: 'one' }) },
    { role: 'assistant', metadata: JSON.stringify({ replyPairId: 'same', turn: { id: 'earlier' } }) },
    { role: 'assistant', metadata: JSON.stringify({ replyPairId: '' }) },
    { role: 'assistant', metadata: JSON.stringify({ replyPairId: 17 }) },
    { role: 'assistant', metadata: '{' },
    { role: 'assistant', metadata: null },
    { role: 'system', metadata: JSON.stringify({ replyPairId: 'not-a-reply' }) },
    { role: 'assistant', metadata: JSON.stringify({ replyPairId: 'nul\u0000尾' }) },
    { role: 'assistant', metadata: JSON.stringify({ replyPairId: 'same', turn: { id: 'latest' } }) },
  ];
  const insert = h.db.prepare('INSERT INTO messages(id, channel, role, metadata) VALUES (?, ?, ?, ?)');
  rows.forEach((row, i) => insert.run(i + 1, 'dm-old', row.role, row.metadata));
  const pairs = createPairIndex(h.db), keys = [...new Set(rows.map(pairKey).filter(Boolean))];
  assert.deepEqual(pairs.matches('dm-old', keys, null), keys.map(() => true));
  assert.deepEqual([...pairs.generations(rows.map((_, i) => i + 1)).keys()].sort((a, b) => a - b),
    rows.flatMap((row, i) => pairKey(row) ? [i + 1] : []));
  assert.equal(JSON.parse(pairs.latest('dm-old', ['replyPairId:same']).get('replyPairId:same')).turn.id, 'latest');
  const mark = pairs.watermark(), old = h.db;
  h.db = null; old.close();
  h.db = new DatabaseSync(h.file);
  const reopened = createPairIndex(h.db);
  assert.equal(reopened.watermark(), mark);
  assert.deepEqual(reopened.matches('dm-old', keys, mark), keys.map(() => true));
  h.db.prepare("INSERT INTO messages(channel, role, metadata) VALUES ('dm-old', 'user', ?)").run(JSON.stringify({ dmId: 'later' }));
  assert.deepEqual(reopened.matches('dm-old', ['dmId:later'], mark), [false]);
  assert.deepEqual(reopened.matches('dm-old', ['dmId:later'], null), [true]);
});

test('配对安装中断不留半套派生状态；原消息保留，同入口可重试', t => {
  const h = oldDatabase(t);
  h.db.prepare("INSERT INTO messages(channel, role, metadata) VALUES ('dm-old', 'user', ?)")
    .run(JSON.stringify({ dmId: 'original' }));
  const exec = h.db.exec.bind(h.db);
  const interrupted = t.mock.method(h.db, 'exec', sql => {
    if (!sql.includes('CREATE TABLE IF NOT EXISTS message_pairs')) return exec(sql);
    exec(sql.slice(0, sql.indexOf('CREATE TRIGGER')));
    throw new Error('injected_install_failure');
  });
  assert.throws(() => createPairIndex(h.db), /injected_install_failure/);
  assert.equal(h.db.prepare('SELECT count(*) AS n FROM messages').get().n, 1);
  assert.equal(h.db.prepare("SELECT count(*) AS n FROM sqlite_master WHERE name GLOB 'message_pairs*'").get().n, 0);
  interrupted.mock.restore();
  assert.deepEqual(createPairIndex(h.db).matches('dm-old', ['dmId:original'], null), [true]);
});
