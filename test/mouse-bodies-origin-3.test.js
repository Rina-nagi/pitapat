'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { originHome } = require('./mouse-bodies-fixture.cjs');
const Repository = require('../src/lib/ConversationRepository');

test('origin: a completed request can be repeated without moving or duplicating any row', async t => {
  const h = await originHome(t);
  const first = await h.swap();
  assert.equal(first.status, 200);
  const before = h.snapshot(), backups = h.db.prepare('SELECT * FROM conversation_moved_messages').all();
  const again = await h.swap();
  assert.equal(again.status, 200);
  assert.deepEqual(again.body, first.body);
  assert.deepEqual(h.snapshot(), before);
  assert.deepEqual(h.db.prepare('SELECT * FROM conversation_moved_messages').all(), backups);
});

test('origin: a failure in the second table rolls every data table back and the same request completes later', async t => {
  const h = await originHome(t, { registered: true });
  const before = h.snapshot(), bodyBefore = (await h.call('GET', '/api/mouse-bodies')).body;
  h.db.exec(`CREATE TRIGGER fail_origin_memory BEFORE UPDATE OF partition ON memory_entries
    BEGIN SELECT RAISE(ABORT, 'fixture_memory_write_denied'); END`);
  const failed = await h.swap();
  assert.equal(failed.status, 500);
  assert.match(failed.body.error, /迁移.*重试/);
  assert.deepEqual(h.snapshot(), before);
  assert.equal(h.db.prepare('SELECT COUNT(*) AS n FROM conversation_moved_messages').get().n, 0);
  assert.deepEqual((await h.call('GET', '/api/mouse-bodies')).body, bodyBefore, '失败后仍使用迁移前有效登记');
  const record = JSON.parse(fs.readFileSync(path.join(h.dir, 'mouse-bodies.json'), 'utf8')).mice[0];
  assert.equal(record.origin.device, null, '目标登记确实已保存，留下可恢复的一半');
  h.db.exec('DROP TRIGGER fail_origin_memory');
  const recovered = await h.swap();
  assert.equal(recovered.status, 200, JSON.stringify(recovered.body));
  assert.equal((await h.exportLocal()).body.entries.length, 3);
  assert.equal(h.db.prepare('SELECT COUNT(*) AS n FROM conversation_moved_messages').get().n, 2);
});

test('origin: moved source import claims still match and importing the same batch is duplicate', async t => {
  const h = await originHome(t);
  const before = h.db.prepare(`SELECT source_device, source_id, projection, message_id
    FROM conversation_device_imports ORDER BY source_id`).all();
  assert.equal((await h.swap()).status, 200);
  const after = h.db.prepare(`SELECT source_device, source_id, projection, message_id
    FROM conversation_device_imports ORDER BY source_id`).all();
  assert.deepEqual(after, before);
  const matches = await h.call('POST', '/api/archive-move/matches', { homeIdentityId: h.sourceEntry.id,
    rows: h.sourceLines.map(line => ({ messageId: line.entry.messageId, projection: Repository.projection(line.entry) })) }, { token: h.a.key });
  assert.equal(matches.status, 200, JSON.stringify(matches.body));
  assert.deepEqual(matches.body, [true, true, true]);
  const replay = await h.call('POST', '/api/archive-move/import', { rows: h.sourceLines }, { token: h.a.key });
  assert.equal(replay.status, 200, JSON.stringify(replay.body));
  assert.deepEqual(replay.body, { imported: 0, duplicate: 3 });
  assert.equal((await h.exportLocal()).body.entries.length, 3);
});
