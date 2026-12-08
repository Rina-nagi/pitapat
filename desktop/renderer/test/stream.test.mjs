import test from 'node:test';
import assert from 'node:assert/strict';
import { createSSEParser, subscribeSSE } from '../src/sse.js';
import { applyAgentEvent, finishTurn, reconcileHistory } from '../src/messages.js';

test('parser accepts fragmented CRLF, multiline data, comments and UTF-8 text', () => {
  const events = []; const parse = createSSEParser(event => events.push(event));
  for (const part of [': heartbeat\r', '\nevent: update\r\ndata: {"text":\r\ndata: "caf', 'é"}\r', '\n\r', '\n']) parse(part);
  assert.deepEqual(events, [{ event: 'update', data: '{"text":\n"café"}' }]);
});
test('stream reconnects after EOF, uses header auth and cancellation stops retries', async () => {
  let calls = 0, received;
  const event = new Promise(resolve => { received = resolve; });
  const stream = subscribeSSE({ route: '/api/group/events', retryMs: 1,
    getConnection: async () => ({ baseUrl: 'http://127.0.0.1:9000', token: 'test-only' }),
    onEvent: value => received(value),
    fetchImpl: async (url, options) => {
      assert.equal(url, 'http://127.0.0.1:9000/api/group/events'); assert.equal(options.headers.Authorization, 'Bearer test-only'); calls++;
      const body = new ReadableStream({ start(controller) { if (calls > 1) controller.enqueue(new TextEncoder().encode('data: {"type":"reply","text":"ready"}\n\n')); controller.close(); } });
      return new Response(body, { headers: { 'content-type': 'text/event-stream' } });
    },
  });
  assert.deepEqual(await event, { type: 'reply', text: 'ready' }); stream.close(); await stream.done; assert.equal(calls, 2);
});
test('reply finalizes once; state-only failure preserves partial text and incomplete tools', () => {
  let room = { id: 'frontend', state: 'busy', messages: [], active: null };
  room = applyAgentEvent(room, { type: 'chunk', text: 'Partial' });
  room = applyAgentEvent(room, { type: 'tool', phase: 'start', id: 'tool-1', name: 'read', input: 'file' });
  const failed = applyAgentEvent(room, { type: 'state', state: 'stopped' });
  assert.equal(failed.active, null); assert.equal(failed.messages[0].text, 'Partial'); assert.equal(failed.messages[0].phase, 'incomplete'); assert.equal(failed.messages[0].traces[0].status, 'incomplete');
  const complete = applyAgentEvent(applyAgentEvent(room, { type: 'reply', text: 'Final' }), { type: 'state', state: 'idle' });
  assert.equal(complete.messages.length, 1); assert.equal(complete.messages[0].text, 'Final'); assert.equal(complete.active, null);
});
test('history without database IDs reconciles duplicate text as separate occurrences', () => {
  const rows = [{ role: 'assistant', content: 'Hello', ts: '2026-01-01T00:00:00Z' }, { role: 'assistant', content: 'Hello', ts: '2026-01-01T00:01:00Z' }];
  const first = reconcileHistory(rows.slice(0, 1), [], 'frontend');
  const live = { id: 'live', role: 'assistant', text: 'Hello', date: rows[1].ts, phase: 'done', traces: [{ id: 'read', status: 'done' }] };
  const result = reconcileHistory(rows, [...first, live], 'frontend');
  assert.equal(result.length, 2); assert.equal(result[1].traces.length, 1); assert.notEqual(result[0].id, result[1].id);
  assert.equal(reconcileHistory(rows, result, 'frontend').length, 2);
});

test('completed live record is replaced by the persisted record and matches by turn id even with empty text', () => {
  const record = {
    version: 1, id: 'turn-empty', durationMs: 42000, incomplete: true,
    items: [
      { type: 'flow', id: 'failed', kind: 'error', text: 'upstream failed', ts: '2026-01-01T00:00:42.000Z' },
    ],
  };
  let room = { id: 'frontend', state: 'busy', messages: [], active: null };
  room = applyAgentEvent(room, { type: 'flow', id: 'failed', kind: 'error', text: 'upstream failed',
    turn: true, turnId: record.id, ts: record.items[0].ts });
  assert.equal(room.messages[0].turnId, record.id);
  room = applyAgentEvent(room, { type: 'state', state: 'idle' });
  assert.equal(room.active, null);
  assert.equal(room.messages.length, 1);
  room = applyAgentEvent(room, { type: 'reply', text: '', turn: record, incomplete: true });
  assert.equal(room.messages.length, 1);
  assert.deepEqual(room.messages[0].turn, record);
  assert.equal(room.messages[0].phase, 'incomplete');
  const rows = [{ role: 'assistant', content: '', ts: '2026-01-01T00:00:42.000Z', metadata: JSON.stringify({ sender: 'frontend', turn: record }) }];
  const reloaded = reconcileHistory(rows, room.messages, 'frontend');
  assert.equal(reloaded.length, 1);
  assert.deepEqual(reloaded[0].turn, record);
  assert.equal(reloaded[0].turnId, 'turn-empty');
});

test('approval pause and resumed fragments keep one turn through final history reconciliation', () => {
  const record = {
    version: 1, id: 'turn-approval', startedAt: '2026-01-01T00:00:00.000Z',
    durationMs: 3000, incomplete: true,
    items: [
      { type: 'text', id: 'text-1', text: 'Before approval.', startedAt: '2026-01-01T00:00:00.000Z', durationMs: 1000 },
      { type: 'tool', id: 'tool-1', name: 'bash', status: 'incomplete', startedAt: '2026-01-01T00:00:02.000Z' },
    ],
  };
  let room = { id: 'frontend', state: 'busy', messages: [], active: null };
  room = applyAgentEvent(room, { type: 'chunk', text: 'Before approval.', turnId: record.id });
  room = applyAgentEvent(room, { type: 'state', state: 'waiting_approval' });
  assert.notEqual(room.active, null);
  assert.equal(room.messages[0].phase, 'streaming');
  room = applyAgentEvent(room, { type: 'state', state: 'idle' });
  assert.equal(room.active, null);
  room = applyAgentEvent(room, { type: 'tool', phase: 'start', id: 'tool-1', name: 'bash', turnId: record.id });
  assert.equal(room.messages.length, 1);
  assert.equal(room.messages[0].phase, 'streaming');
  room = applyAgentEvent(room, { type: 'state', state: 'stopped' });
  room = applyAgentEvent(room, { type: 'reply', text: 'Before approval.', turn: record, incomplete: true });
  assert.equal(room.messages.length, 1);

  const duplicate = { ...room.messages[0], id: 'duplicate-fragment', savedKey: undefined };
  const rows = [{ role: 'assistant', content: 'Before approval.', ts: '2026-01-01T00:00:03.000Z',
    metadata: JSON.stringify({ sender: 'frontend', turn: record }) }];
  const reconciled = reconcileHistory(rows, [...room.messages, duplicate], 'frontend');
  assert.equal(reconciled.length, 1);
  assert.equal(reconciled[0].turnId, record.id);
  assert.deepEqual(reconciled[0].turn, record);
});

test('old history has no invented turn record or empty fold row', () => {
  const [message] = reconcileHistory([{ role: 'assistant', content: 'old answer', ts: '2026-01-01T00:00:00Z', metadata: '{}' }], [], 'frontend');
  assert.equal(message.text, 'old answer');
  assert.equal(message.turn, undefined);
});
test('session event clears context and inserts an explicit divider', () => {
  const next = applyAgentEvent({ id: 'frontend', messages: [], context: { tokens: 50 }, active: null }, { type: 'session', sessionId: 'new-session', localSessionId: 'local-new', sessionNumber: 1, reason: 'new' });
  assert.equal(next.context, null); assert.equal(next.messages[0].separator, true);
});

test('cold startup handshake keeps one activity while a true session switch clears it', () => {
  let room = { id: 'frontend', state: 'stopped', workspace: 'desk', effort: 'high', messages: [], active: null, activity: null };
  room = applyAgentEvent(room, { type: 'activity', phase: 'waking_up' });
  const waking = { ...room.activity };
  for (const event of [
    { type: 'state', state: 'starting' },
    { type: 'session', sessionId: 'supplier-1', localSessionId: 'local-1', sessionNumber: 1, reason: 'new' },
    { type: 'state', state: 'idle' },
    { type: 'state', state: 'busy' },
    { type: 'activity', phase: 'waiting_model' },
  ]) room = applyAgentEvent(room, event);
  assert.equal(room.activity.id, waking.id);
  assert.equal(room.activity.word, waking.word);
  assert.equal(room.activity.startedAt, waking.startedAt);
  assert.equal(room.activity.phase, 'waiting_model');
  room = applyAgentEvent(room, { type: 'session', sessionId: 'supplier-2', localSessionId: 'local-2', sessionNumber: 2, reason: 'switch' });
  assert.equal(room.activity, null);
});

test('a stream gap keeps a partial separate from a later resumed fragment', () => {
  let room = applyAgentEvent({ id: 'frontend', messages: [], active: null }, { type: 'chunk', text: 'Before disconnect' });
  room = finishTurn(room);
  room = applyAgentEvent(room, { type: 'chunk', text: 'After reconnect' });
  assert.equal(room.messages.length, 2);
  assert.equal(room.messages[0].phase, 'incomplete');
  assert.equal(room.messages[1].text, 'After reconnect');
  room = applyAgentEvent(room, { type: 'reply', text: 'The complete persisted answer' });
  assert.equal(room.messages[1].phase, 'done');
  assert.equal(room.messages[1].text, 'The complete persisted answer');
});

test('retry flow shares tool order, recovers in place, and survives the final history read', () => {
  let room = { id: 'frontend', state: 'busy', messages: [], active: null };
  room = applyAgentEvent(room, {
    type: 'flow', id: 'retry-1-1', kind: 'retry', turn: true,
    text: 'retry 1/3 in 2s · 529 raw', ts: '2026-01-01T00:00:01Z',
  });
  room = applyAgentEvent(room, { type: 'tool', phase: 'start', id: 'read', name: 'Read', input: 'a.js' });
  room = applyAgentEvent(room, {
    type: 'flow', id: 'retry-1-1', kind: 'recovered', turn: true,
    text: 'recovered after 1 retry · 529 raw', ts: '2026-01-01T00:00:03Z', durationMs: 2000,
  });
  room = applyAgentEvent(room, { type: 'tool', phase: 'end', id: 'read', name: 'Read' });
  room = applyAgentEvent(room, { type: 'reply', text: 'Recovered answer' });
  assert.deepEqual(room.messages[0].traces.map(({ type, id, kind, status }) => ({ type, id, kind, status })), [
    { type: 'flow', id: 'retry-1-1', kind: 'recovered', status: undefined },
    { type: 'tool', id: 'read', kind: undefined, status: 'done' },
  ]);
  assert.equal(room.messages[0].phase, 'done');
  const history = [{ role: 'assistant', content: 'Recovered answer', ts: '2026-01-01T00:00:04Z' }];
  const reconciled = reconcileHistory(history, room.messages, 'frontend');
  assert.equal(reconciled.length, 1);
  assert.equal(reconciled[0].traces[0].kind, 'recovered');
});

test('reported failures stay single, keep raw text, and standalone process rows remain transient', () => {
  const raw = `400 line one\n\"line two\" ${'x'.repeat(300)}`;
  let room = { id: 'frontend', state: 'busy', messages: [], active: null };
  room = applyAgentEvent(room, { type: 'flow', id: 'error-1', kind: 'error', turn: true, text: raw });
  room = applyAgentEvent(room, { type: 'error', reported: true });
  assert.equal(room.messages.length, 1);
  assert.equal(room.messages[0].traces.filter(item => item.text === raw).length, 1);
  assert.equal(room.messages[0].phase, 'incomplete');

  room = applyAgentEvent(room, {
    type: 'flow', id: 'process-1', kind: 'process', turn: false,
    text: 'process exited (code 1) · restarting in 2s (attempt 1)', ts: '2026-01-01T00:05:00Z',
  });
  assert.equal(room.messages.at(-1).flow.text, 'process exited (code 1) · restarting in 2s (attempt 1)');
  assert.equal(reconcileHistory([], room.messages, 'frontend').some(message => message.flow), true);
  assert.equal(room.messages.some(message => message.savedKey && message.flow), false);
});

test('a reported process timeout closes the same turn without a second incomplete message', () => {
  let room = { id: 'frontend', state: 'idle', messages: [], active: null };
  room = applyAgentEvent(room, { type: 'activity', phase: 'waiting_model' });
  room = applyAgentEvent(room, {
    type: 'flow', id: 'process-timeout', kind: 'process-error', turn: true,
    text: 'no output for 10min · process killed and restarted', ts: '2026-01-01T00:00:01Z',
  });
  room = applyAgentEvent(room, { type: 'state', state: 'error' });
  room = applyAgentEvent(room, { type: 'error', reported: true });

  assert.equal(room.messages.length, 1);
  assert.equal(room.messages.filter(message => message.phase === 'incomplete').length, 1);
  assert.equal(room.messages[0].traces.filter(trace => trace.kind === 'process-error').length, 1);
  assert.equal(room.activity.phase, 'error');
});

test('a direct non-retryable error creates the raw line and incomplete end state without prior output', () => {
  const raw = '400 {"error":"bad request"}';
  const room = applyAgentEvent(
    { id: 'frontend', state: 'busy', messages: [], active: null },
    { type: 'error', text: raw },
  );
  assert.equal(room.messages.length, 1);
  assert.equal(room.messages[0].traces[0].text, raw);
  assert.equal(room.messages[0].phase, 'incomplete');
  assert.equal(room.active, null);
});

test('an adapter error kind keeps the activity failed when idle follows it', () => {
  let room = { id: 'frontend', state: 'idle', messages: [], active: null, activity: null };
  room = applyAgentEvent(room, { type: 'activity', phase: 'waiting_model' });
  room = applyAgentEvent(room, { type: 'flow', id: 'failed', kind: 'error', turn: true, text: 'Retry failed' });
  room = applyAgentEvent(room, { type: 'state', state: 'idle' });
  assert.equal(room.activity.phase, 'error');
});
