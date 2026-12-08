'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const roundRows = require('../src/lib/round-rows');
const select = (rows, target) => roundRows.select(rows, target, roundRows.createParser());
const count = rows => roundRows.count(rows, roundRows.createParser());

const row = (id, role, metadata = {}) => ({ id, role, metadata: JSON.stringify(metadata) });

test('selects the queued earlier-id message and later rows without the previous turn', () => {
  const target = row(4, 'user', { retractBoundary: {
    startedAfterMessageId: 6, queuedMessageIds: [2, 6],
    preceding: [{ messageId: 5, turnId: 'before' }, { messageId: 1, turnId: 'before' }],
  } });
  const rows = [row(1, 'user'), row(2, 'user'), row(3, 'system'), target,
    row(5, 'user', { interjection: 'delivered' }), row(6, 'user'),
    row(7, 'assistant', { turn: { id: 'before' } }), row(8, 'system', { executionTurnId: 'before' }),
    row(9, 'assistant', { turn: { id: 'target' } }), row(10, 'system')];
  assert.deepEqual(select(rows, target).map(item => item.id), [2, 4, 6, 9, 10]);
});

test('an opening row goes with the turn it names: kept with a protected turn, removed with the retracted one', () => {
  const target = row(2, 'user', { retractBoundary: {
    startedAfterMessageId: 2, queuedMessageIds: [], preceding: [{ messageId: 1, turnId: 'before' }],
  } });
  const rows = [row(1, 'user', { executionTurnId: 'before' }), target,
    row(3, 'system', { type: 'delivery', delivery: 'group', executionTurnId: 'before' }),
    row(4, 'assistant', { turn: { id: 'before' } }),
    row(5, 'system', { type: 'delivery', delivery: 'background', executionTurnId: 'target' }),
    row(6, 'assistant', { turn: { id: 'target' } }),
    row(7, 'system', { type: 'delivery', delivery: 'lifetick' }),
    row(8, 'system', { type: 'background-task', action: 'finished', executionTurnId: 'before' }),
    row(9, 'system', { type: 'compaction', executionTurnId: 'target' }),
    row(10, 'system', { type: 'background-task', action: 'finished', backgroundPlacement: 'opener', executionTurnId: 'target' }),
    row(11, 'system', { type: 'background-task', action: 'finished', backgroundPlacement: 'opener', executionTurnId: 'before' }),
    row(12, 'system', { type: 'background-task', action: 'finished', backgroundPlacement: 'turn', executionTurnId: 'target' })];
  assert.deepEqual(select(rows, target).map(item => item.id), [2, 5, 6, 7, 9, 10, 12]);
});

test('an explicitly independent completion stays while its preceding round and later rounds are selected', () => {
  const target = row(2, 'user', { retractBoundary: {
    startedAfterMessageId: 2, queuedMessageIds: [], preceding: [{ messageId: 1, turnId: 'before' }],
  } });
  const rows = [row(1, 'user', { executionTurnId: 'before' }), target,
    row(3, 'assistant', { turn: { id: 'target' } }),
    row(4, 'system', { type: 'background-task', action: 'finished', backgroundPlacement: 'standalone' }),
    row(5, 'user', { executionTurnId: 'later' }), row(6, 'assistant', { turn: { id: 'later' } }),
    row(7, 'system', { type: 'background-task', action: 'finished' })];
  assert.deepEqual(select(rows, target).map(item => item.id), [2, 3, 5, 6, 7]);
});

test('preserves late shell output from a command begun before the target turn', () => {
  const target = row(1, 'user', { retractBoundary: {
    startedAt: '2026-11-16T17:00:00.000Z', startedAfterMessageId: 1, queuedMessageIds: [], preceding: [],
  } });
  const rows = [target,
    row(2, 'system', { type: 'command-output', startedAt: '2026-11-16T16:59:59.000Z' }),
    row(3, 'system', { type: 'command-output', startedAt: '2026-11-16T17:00:01.000Z' })];
  assert.deepEqual(select(rows, target).map(item => item.id), [1, 3]);
});

test('a shared cut derives preceding turns without protecting queued future turns or requeued messages', () => {
  const session = { localSessionId: 'shared-session' };
  const target = row(5, 'system', { ...session, executionTurnId: 'target', retractBoundary: {
    turnId: 'target', startedAfterMessageId: 4, queuedMessageIds: [2], preceding: [],
  } });
  const rows = [row(1, 'user', { ...session, executionTurnId: 'before' }),
    row(2, 'user', { ...session, executionTurnId: 'later' }),
    row(3, 'user', { ...session, executionTurnId: 'requeued', interjection: 'requeued' }),
    row(4, 'system', { localSessionId: 'old-session', executionTurnId: 'old-session' }), target,
    row(6, 'assistant', { ...session, turn: { id: 'before' } }),
    row(7, 'assistant', { ...session, turn: { id: 'target' } }),
    row(8, 'assistant', { ...session, turn: { id: 'later' } }),
    row(9, 'system', { ...session, executionTurnId: 'before' }),
    row(10, 'assistant', { ...session, turn: { id: 'requeued' } }),
    row(11, 'assistant', { ...session, turn: { id: 'old-session' } })];
  assert.deepEqual(select(rows, target).map(item => item.id), [2, 5, 7, 8, 10, 11]);
});

test('counts visible turns once, ignores an invisible background turn and includes queued chat', () => {
  const current = [row(1, 'user', { executionTurnId: 'one' }), row(2, 'assistant', { turn: { id: 'one' } })];
  assert.equal(count(current), 1);
  const group = row(3, 'assistant', { group: true, turn: { id: 'group' } });
  assert.equal(count([...current, group]), 2);
  assert.equal(count([...current, row(4, 'system', { type: 'hidden-background' })]), 1);
  assert.equal(count([...current, row(5, 'user')]), 2);
});

test('an incomplete boundary cannot select rows for deletion', () => {
  const target = row(1, 'user', { retractBoundary: { startedAfterMessageId: 1 } });
  assert.throws(() => select([target], target), /invalid message boundary/);
});
