'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { capture, locate } = require('../src/lib/runners/retract-claude');

function file(rows) {
  return Buffer.from(rows.map(row => JSON.stringify(row)).join('\n') + '\n');
}

const first = { type: 'user', uuid: 'u1', message: { role: 'user', content: 'one' } };
const answer = { type: 'assistant', uuid: 'a1', message: { role: 'assistant', content: [] } };
const queue = { type: 'queue-operation', content: 'two' };
const second = { type: 'user', uuid: 'u2', message: { role: 'user', content: 'two' } };
const prompt = { type: 'last-prompt', lastPrompt: 'two' };

test('cuts before queued text and retains the preceding assistant', () => {
  const prior = file([first, answer]);
  const marker = capture(prior);
  const full = file([first, answer, queue, second, prompt]);
  assert.deepEqual(marker, { uuid: 'a1' });
  assert.deepEqual(full.subarray(0, locate(full, marker)), prior);
});

test('keeps a compact summary but rejects boundaries before compaction', () => {
  const compact = { type: 'system', subtype: 'compact_boundary', uuid: 'c1' };
  const summary = { type: 'user', isCompactSummary: true, uuid: 's1' };
  const before = file([first, answer]);
  const after = file([first, answer, compact, summary]);
  const full = file([first, answer, compact, summary, queue, second]);
  assert.throws(() => locate(full, capture(before)), /compacted/);
  assert.deepEqual(full.subarray(0, locate(full, capture(after))), after);
});

test('rejects malformed records and missing or ambiguous markers', () => {
  const marker = capture(file([first, answer]));
  assert.throws(() => capture(Buffer.from('{')), /unrecognized/);
  assert.throws(() => locate(file([first]), marker), /missing/);
  assert.throws(() => locate(file([first, answer, answer]), marker), /missing/);
});
