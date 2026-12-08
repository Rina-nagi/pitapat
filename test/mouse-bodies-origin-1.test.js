'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { originHome, MOUSE, BODY } = require('./mouse-bodies-fixture.cjs');
const scopeOf = require('../kit/core/conversationArchive/conversationScope');

test('origin: replaces local originals and memory with source once in time order', async t => {
  const h = await originHome(t);
  const token = h.ctx.scopedTokens.create('local-origin');
  const recall = () => h.call('GET', '/api/windows/self/recall?term=独有', undefined, { token });
  assert.match((await recall()).body.output, /本机备份独有的旧原话/);
  const oldWindows = h.db.prepare('SELECT message_id, window_json FROM conversation_message_origins WHERE partition = ?').all(h.sourceScope.partition);
  const oldMemory = h.db.prepare('SELECT * FROM memory_entries WHERE id = ?').get(h.localMemory.id);
  const oldRecall = h.db.prepare('SELECT * FROM memory_recall_log WHERE window_id = ?').get('local-origin');
  const reply = await h.swap();
  assert.equal(reply.status, 200, JSON.stringify(reply.body));
  assert.deepEqual(reply.body.moved, { messages: 2, memories: 1, recalls: 1 });
  assert.deepEqual(reply.body.imported, { messages: 3, memories: 1, recalls: 1 });
  const exported = await h.exportLocal();
  assert.equal(exported.status, 200);
  assert.deepEqual(exported.body.entries.map(row => row.content), ['来源独有的原话 2', '来源独有的原话 1', '来源独有的原话 0']);
  assert.equal(new Set(exported.body.entries.map(row => row.messageId)).size, 3);
  for (const row of oldWindows) assert.equal(h.db.prepare('SELECT window_json FROM conversation_message_origins WHERE message_id = ?').get(row.message_id).window_json, row.window_json);
  const backups = h.db.prepare('SELECT message_json FROM conversation_moved_messages ORDER BY backup_id').all();
  assert.deepEqual(backups.map(row => JSON.parse(row.message_json)), h.localRows.map(row => ({ ...row })));
  const memories = await h.call('GET', '/api/workspaces/origin-local/memory');
  assert.deepEqual(memories.body.entries.map(row => row.id), [h.sourceMemory.id]);
  const backedMemory = h.db.prepare('SELECT * FROM memory_entries WHERE id = ?').get(h.localMemory.id);
  const backedRecall = h.db.prepare('SELECT * FROM memory_recall_log WHERE id = ?').get(oldRecall.id);
  assert.notEqual(backedMemory.partition, '');
  assert.doesNotMatch(backedMemory.partition, /^[a-f0-9]{64}$/);
  assert.equal(backedRecall.partition, backedMemory.partition);
  assert.deepEqual({ ...backedMemory, partition: oldMemory.partition }, { ...oldMemory });
  assert.deepEqual({ ...backedRecall, partition: oldRecall.partition }, { ...oldRecall });
  const rounds = await h.call('GET', '/api/workspaces/origin-local/memory/recall-log');
  assert.equal(rounds.body.rounds.length, 1);
  assert.equal(rounds.body.rounds[0].windowId, h.sourceEntry.id);
  assert.match((await recall()).body.output, /来源独有的原话/);
  assert.doesNotMatch((await recall()).body.output, /本机备份独有的旧原话/);
  const bodies = (await h.call('GET', '/api/mouse-bodies')).body.mice;
  assert.deepEqual(bodies, [{ mouse: MOUSE, origin: { workspaceId: 'origin-local', device: null }, devices: ['device-a'] }]);
});

test('origin: an empty source leaves an empty authoritative original and accepts its last rejected push', async t => {
  const h = await originHome(t, { sourceCount: 0 });
  assert.deepEqual((await h.push('device-a', [h.sourceEntry], h.a.key)).body.accepted, []);
  assert.equal(h.ctx.manager.get(h.sourceEntry.id), null);
  const reply = await h.swap();
  assert.equal(reply.status, 200, JSON.stringify(reply.body));
  assert.deepEqual(reply.body.imported, { messages: 0, memories: 0, recalls: 0 });
  assert.equal((await h.exportLocal()).body.code, 'archive_empty');
  assert.equal(h.db.prepare('SELECT COUNT(*) AS n FROM conversation_moved_messages').get().n, 2);
  assert.ok(h.ctx.manager.get(h.sourceEntry.id), '不用重推，上一回被拒的窗立即收下');
  assert.deepEqual(scopeOf(h.ctx.manager.get(h.sourceEntry.id)), h.targetScope);
  assert.equal(h.ctx.identity.sameMouse('origin-local', h.sourceEntry.id), true);
});

test('origin: retains the original body and immediately redirects every accepted body to local scope', async t => {
  const h = await originHome(t, { registered: true });
  assert.deepEqual(scopeOf(h.ctx.manager.get(BODY.id)), h.sourceScope);
  const reply = await h.swap();
  assert.equal(reply.status, 200, JSON.stringify(reply.body));
  assert.deepEqual(new Set(reply.body.mouse.devices), new Set(['device-a', 'device-b']));
  assert.deepEqual(scopeOf(h.ctx.manager.get(BODY.id)), h.targetScope);
  assert.deepEqual(scopeOf(h.ctx.manager.get(h.sourceEntry.id)), h.targetScope);
  assert.equal(h.ctx.identity.sameMouse('origin-local', BODY.id), true);
  const fromBody = await h.call('GET', `/api/agent/${BODY.id}/recall?term=独有`, undefined, { token: h.b.key });
  assert.equal(fromBody.status, 200);
  assert.match(fromBody.body.output, /来源独有的原话/);
  assert.doesNotMatch(fromBody.body.output, /本机备份独有的旧原话/);
});
