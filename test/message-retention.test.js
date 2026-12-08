'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { DatabaseSync } = require('node:sqlite');
const { pairKey, decodePairKey } = require('../src/lib/home-dm-matches');
const { MessageRetentionStore, RETENTION_MS } = require('../src/lib/MessageRetentionStore');
const { fixture, run, NOW, RECENT, ORIGINAL } = require('./message-retention-fixture.cjs');

function writes(db) {
  db.exec(`CREATE TABLE metadata_writes (id INTEGER);
    CREATE TRIGGER record_metadata_write AFTER UPDATE OF metadata ON messages
    BEGIN INSERT INTO metadata_writes VALUES (new.id); END`);
  return () => db.prepare('SELECT id FROM metadata_writes ORDER BY rowid').all().map(row => row.id);
}

test('old assistant keeps tool whitelist, text, flow, unknown items and all outer fields through real worker', async t => {
  const f = fixture(t);
  f.add(1);
  const result = await run(f.controller());
  assert.equal(result.type, 'complete');
  assert.equal(result.changed, 1);
  const saved = f.row(1);
  assert.equal(saved.content, '正文不能变');
  const expected = JSON.parse(ORIGINAL);
  expected.turn.items.splice(1, 1);
  expected.turn.items[1] = { type: 'tool', id: 'tool-1', name: 'read', status: 'done', display: '读取', durationMs: 9 };
  assert.deepEqual(JSON.parse(saved.metadata), expected);
  assert.equal(result.bytes, Buffer.byteLength(ORIGINAL) - Buffer.byteLength(saved.metadata));
  const reopened = new DatabaseSync(f.dbPath, { readOnly: true });
  assert.equal(reopened.prepare('SELECT metadata FROM messages WHERE id = 1').get().metadata, saved.metadata);
  reopened.close();
  assert.match(f.logs[0].text, /^旧对话瘦身 1 行，少了 \d+ 字节，用了 \d+ 毫秒$/);
});

test('already slim rows are not rewritten when the cursor starts over', async t => {
  const f = fixture(t);
  const written = writes(f.db);
  f.add(1);
  await run(f.controller());
  assert.deepEqual(written(), [1], 'positive control: first pass actually writes');
  f.db.prepare('UPDATE message_retention_progress SET state = ?').run('{"version":1,"lastId":0}');
  const second = await run(f.controller());
  assert.equal(second.changed, 0);
  assert.deepEqual(written(), [1]);
});

test('recent row stops cursor before itself, later id with older timestamp waits until cursor reaches it', async t => {
  const f = fixture(t);
  f.add(1);
  f.add(2, { ts: RECENT });
  f.add(3);
  assert.equal((await run(f.controller())).changed, 1);
  assert.equal(new MessageRetentionStore(f.db).progress().lastId, 1);
  assert.equal(f.row(2).metadata, ORIGINAL);
  assert.equal(f.row(3).metadata, ORIGINAL);
  assert.equal((await run(f.controller(), { now: NOW + 2000 })).changed, 2);
  assert.notEqual(f.row(3).metadata, ORIGINAL);
  assert.equal(new MessageRetentionStore(f.db).progress().lastId, 3);
});

test('invalid timestamp stays unchanged while the next old row is slimmed and progress advances', async t => {
  const f = fixture(t);
  const written = writes(f.db);
  f.add(1, { ts: 'not-a-timestamp' });
  f.add(2);
  assert.equal((await run(f.controller())).changed, 1);
  assert.equal(f.row(1).ts, 'not-a-timestamp');
  assert.equal(f.row(1).metadata, ORIGINAL);
  assert.notEqual(f.row(2).metadata, ORIGINAL);
  assert.deepEqual(written(), [2], 'only the valid old row is written');
  assert.equal(new MessageRetentionStore(f.db).progress().lastId, 2);
});

test('a row exactly thirty days old is eligible using its own timestamp', async t => {
  const f = fixture(t);
  f.add(1, { ts: new Date(NOW - RETENTION_MS).toISOString() });
  assert.equal((await run(f.controller())).changed, 1);
});

for (const [label, metadata] of [
  ['invalid JSON', '{'], ['null', 'null'], ['no turn', '{"other":3}'],
  ['items is not an array', '{"turn":{"items":{}}}'],
  ['nothing to remove', ' {"turn":{"items":[{"type":"tool","name":"read"},{"type":"text","text":"字"}]}} '],
]) {
  test(`${label} is untouched while progress advances`, async t => {
    const f = fixture(t);
    const written = writes(f.db);
    f.add(1, { metadata });
    assert.equal((await run(f.controller())).changed, 0);
    assert.equal(f.row(1).metadata, metadata);
    assert.deepEqual(written(), []);
    assert.equal(new MessageRetentionStore(f.db).progress().lastId, 1);
  });
}

for (const role of ['user', 'system']) {
  test(`old ${role} rows are not changed`, async t => {
    const f = fixture(t);
    f.add(1, { role });
    assert.equal((await run(f.controller())).changed, 0);
    assert.equal(f.row(1).metadata, ORIGINAL);
    assert.equal(new MessageRetentionStore(f.db).progress().lastId, 1);
  });
}

test('device-imported rows keep metadata fingerprint', async t => {
  const f = fixture(t);
  const imported = JSON.stringify({ ...JSON.parse(ORIGINAL), caller: 'dm', replyPairId: 'imported-pair' });
  f.add(1, { metadata: imported });
  f.add(2);
  const window = { id: 'test', displayName: 'Test', runner: 'pi', workspace: 'workspace', pi: { model: 'model' } };
  const scope = { partition: '', workspaceId: window.workspace };
  f.conversations.bind(f.row(1), window, scope);
  const items = [{ line: { entry: f.conversations.entries(scope)[0], pairKey: pairKey(f.row(1)) }, window, scope }];
  assert.equal(f.conversations.validMove(items[0].line, window), true);
  assert.deepEqual(f.conversations.importMoved('source', items, pairKey, decodePairKey), { imported: 0, duplicate: 1 });
  const fingerprint = f.db.prepare('SELECT target_message FROM conversation_device_imports WHERE message_id = 1').get().target_message;
  const result = await run(f.controller());
  assert.equal(result.changed, 1, 'positive control: ordinary assistant is slimmed');
  assert.equal(f.row(1).metadata, imported);
  assert.equal(f.db.prepare('SELECT target_message FROM conversation_device_imports WHERE message_id = 1').get().target_message, fingerprint);
  assert.deepEqual(f.conversations.importMoved('source', items, pairKey, decodePairKey), { imported: 0, duplicate: 1 });
  assert.notEqual(f.row(2).metadata, ORIGINAL);
});

test('CAS skips a changed original without overwriting the other connection and still advances', t => {
  const f = fixture(t);
  f.add(1);
  const retention = new MessageRetentionStore(f.db);
  const batch = retention.prepareBatch(retention.readBatch(0, 2), 0, NOW - RETENTION_MS);
  const other = new DatabaseSync(f.dbPath);
  const concurrent = JSON.stringify({ ...JSON.parse(ORIGINAL), newBoundary: 'another writer' });
  other.prepare('UPDATE messages SET metadata = ? WHERE id = 1').run(concurrent);
  other.close();
  assert.equal(retention.commitBatch(batch).changed, 0);
  assert.equal(f.row(1).metadata, concurrent);
  assert.equal(retention.progress().lastId, 1);
});

for (const state of ['{', '{"version":1,"lastId":"1"}', '{"version":2,"lastId":9}']) {
  test(`bad progress ${state} is reported and rescanned idempotently`, async t => {
    const f = fixture(t);
    f.add(1);
    new MessageRetentionStore(f.db);
    f.db.prepare('INSERT INTO message_retention_progress VALUES (1, ?)').run(state);
    assert.equal((await run(f.controller())).changed, 1);
    assert.equal(new MessageRetentionStore(f.db).progress().lastId, 1);
    assert.equal(f.logs.filter(row => row.text.includes('进度读坏了')).length, 1);
  });
}
