'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');
const { control: controlled } = require('./message-search-fixture.cjs');
const { EventEmitter } = require('node:events');
const { open } = require('../src/db');
const index = require('../src/lib/message-search-index');
const ConversationRepository = require('../src/lib/ConversationRepository');
const { createDmMessageWriter } = require('../src/lib/dm-message-writer');
const { GroupHub } = require('../src/lib/group-hub');
const wipeBackups = require('../src/lib/retract-backup-wipe');
const { dailyBackupName } = require('../src/lib/db-backup');
const { setImmediate: next } = require('node:timers/promises');
const { temporaryRoot } = require('./server-cli-fixture.cjs');

function fixture(t) {
  const { root: dir } = temporaryRoot(t);
  const file = path.join(dir, '对话.db'), store = open(file);
  index.disable(store.db);
  t.after(() => store.close());
  // Node 22 不靠等待中的 Promise 保活；这个夹具没有后台的 HTTP 监听器。
  const keepAlive = setInterval(() => {}, 50);
  t.after(() => clearInterval(keepAlive));
  return { dir, file, store, db: store.db };
}

function insert(store, channel, content, role = 'user') {
  return Number(store.msg.insert.run(channel, role, content, '2026-12-01T00:00:00.000Z', '{}').lastInsertRowid);
}

async function complete(store) {
  const deadline = Date.now() + 5000;
  for (;;) {
    const result = await store.search.search({ q: '不存在的词', channel: null });
    if (!result.indexing) return result;
    assert.ok(Date.now() < deadline, '索引补旧应完成');
    await next();
  }
}

function exact(db) {
  const wanted = db.prepare("SELECT id, channel, role, content, ts FROM messages WHERE role IN ('user', 'assistant') AND content != '' ORDER BY id").all();
  assert.deepEqual(db.prepare('SELECT id, channel, role, content, ts FROM message_search ORDER BY id').all(), wanted, '索引与消息逐行一致，不能留孤行或重复');
}

test('补旧与实时写一致，私聊/群/会议/导入/搬走/删话及字段更新都由触发器同步', async t => {
  const { store, db } = fixture(t);
  for (let i = 0; i < 700; i++) insert(store, 'dm-old', `旧话-${i}`, i % 3 ? 'assistant' : 'system');
  await complete(store);
  const manager = Object.assign(new EventEmitter(), { get: () => null, runtime: () => null });
  t.after(() => manager.emit('manager:destroy'));
  const writer = createDmMessageWriter({ store, manager,
    conversationArchive: { record() {} }, agentBroadcast() {}, dmMetadata: () => '{}' });
  writer('a', 'user', '私聊直写', '2026-12-01T00:00:00Z');
  const identity = { normalizeAgentId: id => id, displayNameOf: id => id, modelOf: () => null };
  const room = channel => GroupHub.room({ store, channel, identity, archive: { append() {} } });
  room('group').post({ content: '群里说的话', sender: 'a' });
  room('meeting-m1').post({ content: '会议里说的话', sender: 'a' });
  const repository = new ConversationRepository(store);
  const scope = { partition: '', workspaceId: 'w' };
  repository.import({ messageId: 5000, windowId: 'imported', speaker: '导入', source: 'App',
    content: '导入的原话', at: '2026-12-01T00:00:00Z', brain: 'pi' }, scope);
  exact(db);
  const id = insert(store, 'dm-a', '更新前');
  db.prepare('UPDATE messages SET content = ?, channel = ?, role = ?, ts = ? WHERE id = ?')
    .run('更新后', 'group', 'assistant', '2026-12-02 00:00:00', id);
  exact(db);
  db.prepare('UPDATE messages SET role = ? WHERE id = ?').run('system', id);
  exact(db);
  db.prepare('UPDATE messages SET role = ?, content = ? WHERE id = ?').run('user', '', id);
  exact(db);
  db.prepare('UPDATE messages SET content = ? WHERE id = ?').run('恢复正文', id);
  repository.deleteMessages('a', [db.prepare("SELECT id FROM messages WHERE channel = 'dm-a'").get().id]);
  exact(db);
  const target = { id: 'move', workspace: 'w', displayName: '搬走', runner: 'pi', homeIdentity: { id: 'home-move' } };
  insert(store, 'dm-move', '搬走的话');
  const pairKey = () => null;
  const manifest = repository.moveManifest(target, pairKey);
  assert.equal(manifest.count, 1);
  repository.moveWindow(target, scope, manifest, pairKey);
  exact(db);
});

test('撤回及每日备份擦除不留下正文或 FTS 旧词的原始字节', async t => {
  const { store, db, file } = fixture(t);
  await complete(store);
  for (let i = 0; i < 300; i++) insert(store, 'dm-a', `普通话-${i}`);
  const secret = '秘密句子 QZXWVUTSRPONMLKJ 独一无二';
  const id = insert(store, 'dm-a', secret);
  for (let i = 0; i < 300; i++) insert(store, 'dm-a', `后面普通话-${i}`);
  db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
  assert.ok(fs.readFileSync(file).includes(Buffer.from(secret)), '未撤回的正对照');
  const backup = dailyBackupName(file, new Date('2026-12-02T00:00:00Z'));
  db.prepare('VACUUM INTO ?').run(backup);
  const repository = new ConversationRepository(store);
  repository.deleteMessages('a', [id]);
  db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
  assert.deepEqual(wipeBackups(file, { windowId: 'a', messageIds: [id],
    startedAt: '2026-12-01T00:00:00Z', endedAt: '2026-12-01T00:00:01Z' }), []);
  for (const target of [file, backup]) {
    const bytes = fs.readFileSync(target);
    for (const term of [secret, '秘密句', 'qzx', 'zxw', 'vut']) assert.equal(bytes.includes(Buffer.from(term)), false, `抹掉 ${term}`);
    const read = new DatabaseSync(target);
    exact(read);
    read.close();
  }
});

test('记批进度失败回滚整批，重开从上一批接着补，已补区/未补区/新消息的撤回和翻页一致', async t => {
  const { store, db } = fixture(t);
  for (let i = 0; i < 900; i++) insert(store, 'dm-old', `补旧的词-${i}`);
  index.install(db);
  db.exec("CREATE TRIGGER fail_progress BEFORE UPDATE ON message_search_progress BEGIN SELECT RAISE(ABORT, 'fixture'); END");
  assert.throws(() => index.backfillBatch(db));
  assert.equal(index.progress(db).last_id, 0);
  assert.equal(db.prepare('SELECT count(*) n FROM message_search').get().n, 0, '进度失败整批不能先提交');
  db.exec('DROP TRIGGER fail_progress');
  index.backfillBatch(db);
  assert.equal(index.progress(db).last_id, 256);
  db.prepare('DELETE FROM messages WHERE id = ?').run(900);
  const reused = insert(store, 'dm-old', '复用尾号后立即能搜');
  assert.equal(reused, 900, '正对照：SQLite确实复用了未补区尾号');
  db.prepare("UPDATE messages SET content = '未补区更新立即能搜' WHERE id = 898").run();
  const gate = new Int32Array(new SharedArrayBuffer(8));
  controlled(t, { searchGate: gate.buffer });
  await store.search.start();
  while (!Atomics.load(gate, 1)) await next();
  for (const q of ['复用尾号后立即能搜', '未补区更新立即能搜']) {
    const current = await store.search.search({ q, channel: null });
    assert.equal(current.indexing, true);
    assert.equal(current.total, 1, '尚未补到的复用编号和更新也要实时可搜');
  }
  const during = await store.search.search({ q: '补旧的词', channel: null });
  assert.equal(during.indexing, true);
  assert.equal(during.hits.length, 20);
  const page = await store.search.search({ q: '补旧的词', channel: null, before: during.hits.at(-1).cursor });
  assert.equal(page.indexing, true);
  assert.equal(page.total, null);
  const repository = new ConversationRepository(store);
  const live = insert(store, 'dm-old', '新消息又撤回');
  repository.deleteMessages('old', [live, 1, 899]);
  db.prepare("UPDATE messages SET content = '未补区修改后' WHERE id = 898").run();
  await store.search.stop();
  const MessageSearch = require('../src/lib/MessageSearch');
  store.search = new MessageSearch(store.search.dbPath, store.db);
  Atomics.store(gate, 0, 1);
  await complete(store);
  exact(db);
});

test('外部写锁不阻断旧消息读取、不清理现有索引，解锁后原搜索入口恢复', async t => {
  for (const installed of [false, true]) await t.test(installed ? '已有全文索引' : '尚无全文索引', async t => {
    const { store, db, file } = fixture(t);
    const id = insert(store, 'dm-a', '锁下原话仍能读到');
    if (installed) { await complete(store); await store.search.stop(); }
    const tables = () => db.prepare("SELECT name FROM sqlite_master WHERE name GLOB 'message_search*' OR name GLOB 'messages_search*' ORDER BY name").all();
    const before = tables();
    assert.equal(before.length > 0, installed);
    const lock = new DatabaseSync(file);
    let reader;
    try {
      lock.exec('BEGIN IMMEDIATE');
      reader = open(file);
      t.after(() => reader.close());
      assert.equal(reader.db.prepare('SELECT content FROM messages WHERE id = ?').get(id).content, '锁下原话仍能读到');
      reader.db.exec('PRAGMA busy_timeout = 0');
      await assert.rejects(reader.search.search({ q: '锁下原话', channel: 'dm-a' }), { code: 'search_unavailable' });
      assert.deepEqual(tables(), before);
    } finally { lock.exec('ROLLBACK'); lock.close(); }
    await complete(reader);
    const result = await reader.search.search({ q: '锁下原话', channel: 'dm-a' });
    assert.deepEqual(result.hits.map(hit => hit.id), [id]);
    exact(reader.db);
  });
});

