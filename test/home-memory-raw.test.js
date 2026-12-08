'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const MemoryRecallLog = require('../src/lib/MemoryRecallLog');
const { pair } = require('./home-memory-fixture.cjs');

function seed(home, cfg, content, at, dmId = randomUUID()) {
  const result = home.ctx.store.msg.insert.run(`dm-${cfg.id}`, 'user', content, at,
    JSON.stringify({ dm: true, source: 'App', dmId }));
  const row = home.ctx.store.db.prepare('SELECT * FROM messages WHERE id = ?').get(Number(result.lastInsertRowid));
  assert.ok(home.ctx.conversationArchive.record(row, cfg));
  return dmId;
}

test('家原话召回只翻该分区会话起点之前，当前段和家本机同名工作区都不混；起点未知不选原话', async t => {
  const { home, peer, scope, key } = await pair(t);
  const cfg = home.ctx.manager.get('seat');
  const at = hours => new Date(Date.now() - hours * 3600000).toISOString();
  const old = '那家螺蛳粉的汤底放了晒干的番茄，旧段那碗特别鲜。';
  const current = '那家螺蛳粉的汤底刚改成了南瓜，这是当前段刚说的。';
  const native = '那家螺蛳粉的汤底在家本机记成了西瓜，不属于这只鼠。';
  seed(home, cfg, old, at(48));
  seed(home, cfg, current, at(12));
  seed(home, home.ctx.manager.get('local-home'), native, at(48));
  const dmId = seed(home, cfg, '以前那家螺蛳粉的汤底还记得吗？', at(0));
  const ranked = [];
  t.mock.method(home.ctx.manager.deps.getMemory().vectorIndex, 'beginRecall', () => ({
    embed: async () => [[1, 0]], vectors: () => [],
    rerank: async (_message, docs) => {
      ranked.push(...docs);
      return docs.map((_, index) => ({ index, score: 0.99 }));
    },
  }));
  const body = { message: '以前那家螺蛳粉的汤底还记得吗？', dmId,
    localSessionId: randomUUID(), sessionStartedAt: at(24) };
  const first = await home.request('POST', '/api/agent/seat/memory/recall', body, key);
  assert.equal(first.status, 200);
  assert.ok(first.body.prefix.includes(old), first.body.prefix);
  assert.ok(!first.body.prefix.includes(current));
  assert.ok(!first.body.prefix.includes(native));
  assert.ok(ranked.includes(old));
  assert.ok(!ranked.includes(current));
  assert.ok(!ranked.includes(native));
  const second = await home.request('POST', '/api/agent/seat/memory/recall', { ...body,
    localSessionId: randomUUID(), sessionStartedAt: null }, key);
  assert.equal(second.status, 200);
  assert.equal(second.body.prefix, '');
  const rounds = new MemoryRecallLog(home.ctx.store).list(scope, 50);
  assert.equal(rounds.length, 2);
  assert.deepEqual(JSON.parse(rounds[0].raw), []);
  assert.equal(JSON.parse(rounds[1].raw).length, 1);
  assert.equal(peer.ctx.manager.deps.getMemory().list({ partition: '', workspaceId: 'seat' }).length, 0);
});
