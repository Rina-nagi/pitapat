'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { capture, locate } = require('../src/lib/runners/retract-pi');

function file(rows) {
  return Buffer.from(rows.map(row => JSON.stringify(row)).join('\n') + '\n');
}

const head = { type: 'session', id: 'session-a' };
const setup = { type: 'model_change', id: 'setup', parentId: null };
const user = { type: 'message', id: 'u1', parentId: 'setup', message: { role: 'user', content: 'one' } };
const answer = { type: 'message', id: 'a1', parentId: 'u1', message: { role: 'assistant', content: [] } };
const next = { type: 'message', id: 'u2', parentId: 'a1', message: { role: 'user', content: 'two' } };

test('keeps the active prior entry and removes the selected turn', () => {
  const before = file([head, setup, user, answer]);
  const full = file([head, setup, user, answer, next]);
  const marker = capture(before);
  assert.deepEqual(marker, { sessionId: 'session-a', entryId: 'a1' });
  assert.deepEqual(full.subarray(0, locate(full, marker)), before);
});

test('rejects an earlier boundary after compaction', () => {
  const marker = capture(file([head, setup, user, answer]));
  const compact = { type: 'compaction', id: 'c1', parentId: 'a1', summary: 'summary' };
  assert.throws(() => locate(file([head, setup, user, answer, compact]), marker), /compacted/);
});

test('rejects missing, malformed or cyclic session entries', () => {
  const marker = capture(file([head, setup, user, answer]));
  assert.throws(() => locate(file([head, setup]), marker), /missing/);
  assert.throws(() => capture(Buffer.concat([file([head, setup]), Buffer.from('{')])), /unrecognized/);
  assert.throws(() => capture(file([head, { type: 'message', id: 'loop', parentId: 'loop' }])), /chain/);
});
