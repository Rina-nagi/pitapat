const test = require('node:test');
const assert = require('node:assert/strict');
const { createCompactionTracker } = require('../src/lib/compaction-record');

// Each ISO call returns a distinct value so begin/end timestamps can never
// collide within one millisecond and silently pass a ts assertion.
function clock(t) {
  let stamp = 0;
  t.mock.method(Date.prototype, 'toISOString', () => (
    `2026-10-23T12:00:${String(10 + stamp++).padStart(2, '0')}.000Z`
  ));
}

test('a compaction start and end share one id, and the row is stamped at the start', (t) => {
  clock(t);
  const tracker = createCompactionTracker();
  const begin = tracker.begin('local', 'session-one');
  const { broadcast, record } = tracker.finish('local', {
    ok: true, count: 3, reason: 'manual', tokensBefore: 250_000, tokensAfter: 42_000,
  });

  assert.equal(broadcast.id, begin.id);
  assert.equal(broadcast.startedAt, begin.ts);
  assert.equal(record.ts, begin.ts);
  assert.equal(record.content, '压缩完 · 第 3 次');
  assert.equal(record.metadata.sender, 'system');
  assert.deepEqual(record.metadata, {
    sender: 'system',
    type: 'compaction',
    id: begin.id,
    ok: true,
    count: 3,
    reason: 'manual',
    tokensBefore: 250_000,
    tokensAfter: 42_000,
    startedAt: begin.ts,
    endedAt: record.metadata.endedAt,
    localSessionId: 'session-one',
  });
  assert.ok(!Number.isNaN(Date.parse(record.metadata.endedAt)));
});

test('two compactions get different ids and a failed end reads as failure', (t) => {
  clock(t);
  const tracker = createCompactionTracker();
  const first = tracker.begin('local', 's1');
  tracker.finish('local', { ok: true, count: 1 });
  const second = tracker.begin('local', 's1');
  const { broadcast, record } = tracker.finish('local', { ok: false, count: 1, reason: 'context' });

  assert.notEqual(first.id, second.id);
  assert.equal(broadcast.id, second.id);
  assert.equal(record.content, '压缩没成');
  assert.equal(record.metadata.ok, false);
});

test('an end with no remembered start leaves no record; a start without end leaves nothing', (t) => {
  clock(t);
  const tracker = createCompactionTracker();
  const orphan = tracker.finish('local', { ok: true, count: 1 });
  assert.equal(orphan.record, null);
  assert.equal(typeof orphan.broadcast.id, 'string');
  assert.equal(orphan.broadcast.startedAt, undefined);

  tracker.begin('local', 's1');
  const next = tracker.begin('local', 's1');
  const { record } = tracker.finish('local', { ok: true, count: 2 });
  assert.equal(record.metadata.id, next.id);
  assert.equal(record.ts, next.ts);
});
