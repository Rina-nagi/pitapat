'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { DatabaseSync } = require('node:sqlite');
const { originHome, originProcess, MOUSE } = require('./mouse-bodies-fixture.cjs');

const request = { mouse: MOUSE, workspaceId: 'origin-local', device: 'device-a' };
const exportAll = require('./conversation-export-fixture.cjs');
const exported = server => exportAll(server.call, '/api/workspaces/origin-local/conversation-export');

test('origin: persisted half completion warns but starts, then a real process restart completes all three tables', async t => {
  const h = await originHome(t, { registered: true });
  const dbFile = h.ctx.config.dbPath;
  h.db.exec(`CREATE TRIGGER fail_origin_restart BEFORE UPDATE OF partition ON memory_entries
    BEGIN SELECT RAISE(ABORT, 'fixture_restart_write_denied'); END`);
  const first = await originProcess(t, h);
  const failed = await first.call('POST', '/api/mouse-bodies/origin', request);
  assert.equal(failed.status, 500, JSON.stringify(failed.body));
  assert.equal((await exported(first)).body.entries.length, 2);
  const originalRegistration = (await first.call('GET', '/api/mouse-bodies')).body;
  await first.stop();
  const stillFailing = await originProcess(t, h);
  assert.match(stillFailing.output().stdout + stillFailing.output().stderr, /原身迁移启动补做失败/);
  assert.equal((await exported(stillFailing)).body.entries.length, 2, '失败启动仍能提供原数据');
  assert.deepEqual((await stillFailing.call('GET', '/api/mouse-bodies')).body, originalRegistration);
  await stillFailing.stop();
  const db = new DatabaseSync(dbFile);
  try {
    assert.equal(db.prepare('SELECT result FROM mouse_origin_changes').get().result, null);
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM conversation_moved_messages').get().n, 0);
    db.exec('DROP TRIGGER fail_origin_restart');
  } finally { db.close(); }
  const recovered = await originProcess(t, h);
  const after = await exported(recovered);
  assert.equal(after.status, 200, JSON.stringify(after.body));
  assert.equal(after.body.entries.length, 3);
  assert.ok(after.body.entries.every(row => row.content.startsWith('来源独有的原话')));
  const memories = await recovered.call('GET', '/api/workspaces/origin-local/memory');
  assert.deepEqual(memories.body.entries.map(row => row.id), [h.sourceMemory.id]);
  const recalls = await recovered.call('GET', '/api/workspaces/origin-local/memory/recall-log');
  assert.deepEqual(recalls.body.rounds.map(row => row.windowId), [h.sourceEntry.id]);
  const replay = await recovered.call('POST', '/api/mouse-bodies/origin', request);
  assert.equal(replay.status, 200);
  assert.deepEqual(replay.body.moved, { messages: 2, memories: 1, recalls: 1 });
});
