import test from 'node:test';
import assert from 'node:assert/strict';
import { emptyRoom, roomEvent } from '../src/roomEvents.js';
import { reconcileHistory, replaceTurnSnapshot } from '../src/messages.js';
import { conversationMessageTimeline } from '../src/messageTimeline.js';

const at = n => new Date(Date.parse('2026-01-01T00:00:00Z') + n * 1000).toISOString();
const thought = (turnId, phase, n) => ({ type: 'thinking', turnId, id: 'thought-1', phase, ts: at(n), ...(phase === 'start' ? { startedAt: Date.parse(at(n)) } : { durationMs: 2000 }) });
const active = room => room.messages.find(message => message.id === room.active);
const completedOld = () => [thought('old', 'start', 1), thought('old', 'end', 3), { type: 'done', turnId: 'old', ts: at(4) }].reduce(roomEvent, emptyRoom('sample'));

for (const waiting of [false, true]) test(`a new turn with a reused thought id never overwrites the old message${waiting ? ' when activity arrives first' : ' after done without reply or idle'}`, () => {
  const before = completedOld(), previous = structuredClone(before.messages[0].turn.items);
  const ready = waiting ? roomEvent(before, { type: 'activity', turnId: 'next', phase: 'waiting_model' }) : before;
  if (waiting) { assert.equal(ready.active, null); assert.equal(ready.messages.length, 1); }
  const room = roomEvent(ready, thought('next', 'start', 20));
  assert.equal(room.messages.length, 2);
  assert.equal(room.messages[0].turnId, 'old');
  assert.equal(room.messages[0].phase, 'done');
  assert.deepEqual(room.messages[0].turn.items, previous);
  assert.equal(active(room).turnId, 'next');
  assert.equal(active(room).turn.items[0].status, 'running');
  assert.notEqual(room.activity.id, before.activity.id);
  assert.deepEqual(room.messages.filter(message => message.turn.items.some(item => item.status === 'running')).map(message => message.turnId), ['next']);
});

test('a failed old tool and process error stay in the old turn when a new turn reuses the tool id', () => {
  const before = [
    { type: 'tool', turnId: 'old', id: 'tool-1', phase: 'start', name: 'Read', ts: at(1) },
    { type: 'flow', turnId: 'old', turn: true, id: 'failure', kind: 'error', text: 'failed', ts: at(2) },
  ].reduce(roomEvent, emptyRoom('sample'));
  const room = roomEvent(before, { type: 'tool', turnId: 'next', id: 'tool-1', phase: 'start', name: 'Read', ts: at(20) });
  assert.equal(room.messages.length, 2);
  assert.equal(room.messages[0].phase, 'incomplete');
  assert.equal(room.messages[0].turn.items[0].status, 'incomplete');
  assert.equal(room.messages[0].turn.items[1].text, 'failed');
  assert.equal(room.messages[0].traces[0].status, 'incomplete');
  assert.equal(active(room).turnId, 'next');
  assert.deepEqual(room.activity.tools.map(tool => tool.status), ['running']);
});

for (const backgroundPlacement of ['standalone', 'turn']) test(`late ${backgroundPlacement} background failure and old history preserve the current turn and the completed old items`, () => {
  let room = roomEvent(completedOld(), thought('next', 'start', 20));
  const currentId = room.active, activityId = room.activity.id, old = structuredClone(room.messages[0]);
  room = roomEvent(room, { type: 'background-task', action: 'finished', taskId: 'task-old', runId: 'run-old', sessionId: 'session', kind: 'pi', status: 'failed', backgroundPlacement, turnId: 'old', ts: at(21) });
  assert.equal(room.active, currentId); assert.equal(room.activity.id, activityId);
  assert.deepEqual(room.messages[0], old);
  assert.equal(room.messages.at(-1).backgroundTask.status, 'failed');
  room = { ...room, messages: reconcileHistory([{ id: 1, role: 'assistant', content: old.text, ts: at(4), metadata: JSON.stringify({ turn: old.turn }) }], room.messages, 'sample', 0) };
  assert.equal(active(room).turnId, 'next');
  const shown = conversationMessageTimeline(room.messages, undefined, room.active);
  assert.deepEqual(shown.find(message => message.turnId === 'old').turn.items.filter(item => item.type !== 'background-action'), old.turn.items);
  const failures = shown.flatMap(message => message.backgroundTask ? [message.backgroundTask]
    : (message.turn?.items || []).filter(item => item.type === 'background-action').flatMap(item => item.events));
  assert.equal(failures.filter(task => task.status === 'failed').length, 1);
});

test('a reconnect snapshot for a different turn cannot replace the previous turn message', () => {
  const before = completedOld(), oldId = before.active;
  const snapshot = { version: 1, id: 'next', startedAt: at(20), durationMs: 0, incomplete: false, items: [{ id: 'thought-1', type: 'thought', status: 'running', text: '', startedAt: at(20) }] };
  const room = replaceTurnSnapshot(before, snapshot);
  assert.equal(room.messages.length, 2);
  assert.equal(room.messages[0].id, oldId);
  assert.equal(room.messages[0].turnId, 'old');
  assert.equal(room.messages[0].turn.items[0].status, 'done');
  assert.equal(active(room).turnId, 'next');
  assert.notEqual(room.active, oldId);
});

test('same-turn pause and resume keeps the same message and current tool ownership', () => {
  let room = roomEvent(emptyRoom('sample'), thought('same', 'start', 1));
  const id = room.active;
  room = roomEvent(room, { type: 'state', state: 'idle' });
  room = roomEvent(room, { type: 'tool', turnId: 'same', id: 'tool-1', phase: 'start', name: 'Read', ts: at(3) });
  assert.equal(room.messages.length, 1); assert.equal(room.active, id);
  assert.equal(room.messages[0].turn.items[0].status, 'incomplete');
  assert.equal(room.messages[0].turn.items[1].status, 'running');
});
