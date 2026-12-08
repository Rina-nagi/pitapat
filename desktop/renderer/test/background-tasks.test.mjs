import test from 'node:test';
import assert from 'node:assert/strict';
import { applyAgentEvent, fromHistory, reconcileHistory } from '../src/messages.js';
import backgroundTaskGroups from '../src/backgroundTaskGroups.js';
import messageTimeline from '../src/messageTimeline.js';

const base = () => ({ id: 'one', messages: [] });
const task = id => ({ taskId: id, runId: `${id}-run-1`, kind: 'agent', subagentType: 'fork', description: `Read ${id}`, status: 'running' });
const snapshot = tasks => ({ type: 'background-task', action: 'snapshot', sessionId: 'session-1', tasks, updatedAt: '2026-11-01T00:00:00.000Z' });
const action = (id, action, extra = {}) => ({ ...task(id), taskId: id, type: 'background-task', sessionId: 'session-1', action,
  ts: action === 'started' ? '2026-11-01T00:00:01Z' : '2026-11-01T00:00:02Z', ...extra });
const history = event => ({ role: 'system', ts: event.ts, content: event.action === 'started' ? '放出去' : '交回来', metadata: JSON.stringify(event) });

test('only snapshots change active membership: 2, 2, 2, 1, 1, 0', () => {
  let room = base();
  const counts = [];
  room = applyAgentEvent(room, snapshot([task('a'), task('b')])); counts.push(room.backgroundTasks.tasks.length);
  room = applyAgentEvent(applyAgentEvent(room, action('a', 'started')), action('b', 'started')); counts.push(room.backgroundTasks.tasks.length);
  room = applyAgentEvent(room, action('a', 'finished', { status: 'completed' })); counts.push(room.backgroundTasks.tasks.length);
  room = applyAgentEvent(room, snapshot([task('b')])); counts.push(room.backgroundTasks.tasks.length);
  room = applyAgentEvent(room, action('b', 'finished', { status: 'failed' })); counts.push(room.backgroundTasks.tasks.length);
  room = applyAgentEvent(room, snapshot([])); counts.push(room.backgroundTasks.tasks.length);
  assert.deepEqual(counts, [2, 2, 2, 1, 1, 0]);
  assert.equal(room.messages.filter(message => message.backgroundTask.action === 'started').length, 2);
  assert.equal(room.messages.filter(message => message.backgroundTask.action === 'finished').length, 2);
});

test('finished never removes an active member, including a terminal status in snapshot', () => {
  const room = applyAgentEvent(base(), snapshot([{ ...task('a'), status: 'completed' }]));
  const next = applyAgentEvent(room, action('a', 'finished'));
  assert.equal(next.backgroundTasks, room.backgroundTasks);
  assert.equal(next.backgroundTasks.tasks.length, 1);
  assert.equal(applyAgentEvent(next, snapshot([])).backgroundTasks.tasks.length, 0);
});

test('action before snapshot creates history, not an invented active task', () => {
  let room = applyAgentEvent(base(), action('a', 'started'));
  assert.equal(room.backgroundTasks, undefined);
  room = applyAgentEvent(room, action('a', 'finished'));
  assert.equal(room.backgroundTasks, undefined);
  assert.equal(room.messages.length, 2);
});

test('duplicate events keep message identity while a new run gets new action rows', () => {
  let room = applyAgentEvent(base(), action('a', 'started'));
  const id = room.messages[0].id;
  room = applyAgentEvent(room, action('a', 'started', { description: 'Updated label' }));
  assert.equal(room.messages.length, 1);
  assert.equal(room.messages[0].id, id);
  assert.equal(room.messages[0].backgroundTask.description, 'Updated label');
  room = applyAgentEvent(room, action('a', 'finished'));
  room = applyAgentEvent(room, action('a', 'finished'));
  assert.equal(room.messages.length, 2);
  room = applyAgentEvent(room, action('a', 'started', { runId: 'a-run-2' }));
  assert.equal(room.messages.length, 3);
});

test('refresh keeps action rows at their historical positions and does not duplicate SSE', () => {
  const started = action('a', 'started'), finished = action('a', 'finished');
  const user = { role: 'user', content: 'Read the file', ts: '2026-11-01T00:00:00Z' };
  const reply = { role: 'assistant', content: 'Checked', ts: '2026-11-01T00:00:03Z' };
  let room = { ...base(), messages: [fromHistory(user, 'one')] };
  room = applyAgentEvent(applyAgentEvent(room, started), finished);
  const ids = room.messages.slice(1).map(message => message.id);
  const rows = [user, history(started), history(finished), reply];
  room.messages = reconcileHistory(rows, room.messages, 'one');
  assert.equal(room.messages.length, 4);
  assert.deepEqual(room.messages.slice(1, 3).map(message => message.backgroundTask.action), ['started', 'finished']);
  assert.deepEqual(room.messages.slice(1, 3).map(message => message.id), ids);
  room.messages = reconcileHistory(rows, room.messages, 'one');
  room = applyAgentEvent(room, finished);
  assert.equal(room.messages.length, 4);
  assert.deepEqual(room.messages.slice(1, 3).map(message => message.id), ids);
  const reopened = reconcileHistory(rows, [], 'one');
  assert.deepEqual(reopened.slice(1, 3).map(message => message.backgroundTask.action), ['started', 'finished']);
});

test('session and runner changes clear the snapshot and advance the tab scope', () => {
  let room = applyAgentEvent(base(), snapshot([task('a')]));
  room = applyAgentEvent(room, { type: 'session', sessionId: 'session-2', localSessionId: 'local-2' });
  assert.equal(room.backgroundTasks, null);
  assert.equal(room.backgroundEpoch, 1);
  room = applyAgentEvent(room, { ...snapshot([task('b')]), sessionId: 'session-2' });
  assert.deepEqual(room.backgroundTasks.tasks.map(item => item.taskId), ['b']);
  room = applyAgentEvent(room, { type: 'seat' });
  assert.equal(room.backgroundTasks, null);
  assert.equal(room.backgroundEpoch, 2);
});

test('only adjacent started rows group, without changing source messages or combining returns', () => {
  const events = [action('a', 'started'), action('b', 'started'), action('a', 'finished'), action('b', 'finished')];
  const messages = Object.freeze(events.map(event => Object.freeze(fromHistory(history(event), 'one'))));
  const grouped = backgroundTaskGroups(messages);
  assert.equal(grouped.length, 3); assert.equal(grouped[0].backgroundTaskGroup.length, 2);
  assert.equal(grouped[0].id, messages[0].id); assert.equal(messages.length, 4); assert.equal(messages[0].backgroundTaskGroup, undefined);
  assert.equal(grouped[1], messages[2]); assert.equal(grouped[2], messages[3]);
  assert.deepEqual(backgroundTaskGroups(messages), grouped);
});

test('ordinary messages and session boundaries split started trees', () => {
  const first = fromHistory(history(action('a', 'started')), 'one'), second = fromHistory(history(action('b', 'started')), 'one');
  const middle = { id: 'reply', role: 'assistant', text: '先说一句' };
  const grouped = backgroundTaskGroups([first, middle, second]);
  assert.equal(grouped.length, 3); assert.equal(grouped[0].backgroundTaskGroup.length, 1); assert.equal(grouped[2].backgroundTaskGroup.length, 1);
  const otherSession = { ...second, backgroundTask: { ...second.backgroundTask, sessionId: 'session-2' } };
  assert.equal(backgroundTaskGroups([first, otherSession]).length, 2);
});

test('history refresh and reopen derive the same started tree after timeline ordering', () => {
  const events = [action('a', 'started'), action('b', 'started'), action('a', 'finished')];
  const room = events.reduce(applyAgentEvent, base()), rows = events.map(history);
  const shape = messages => backgroundTaskGroups(messageTimeline(messages)).map(message => (message.backgroundTaskGroup || [message.backgroundTask]).map(event => `${event.taskId}:${event.action}`));
  const before = shape(room.messages);
  assert.deepEqual(before, [['a:started', 'b:started'], ['a:finished']]);
  assert.deepEqual(shape(reconcileHistory(rows, room.messages, 'one')), before);
  assert.deepEqual(shape(reconcileHistory(rows, [], 'one')), before);
});

function piEvents(sessionId) {
  const task = { type: 'background-task', taskId: 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa', runId: null, kind: 'pi', sessionId,
    subagentType: null, name: null, description: 'Run tests', startedAt: '2026-11-06T10:00:00.000Z', summary: null, observedTimes: [] };
  return [{ ...task, action: 'started', status: 'running', ts: task.startedAt, endedAt: null, durationMs: null },
    { ...task, action: 'finished', status: 'completed', ts: '2026-11-06T10:01:08.000Z', endedAt: '2026-11-06T10:01:08.000Z', durationMs: 68000 }];
}

for (const source of ['SSE', 'history']) test(`Pi public ${source} preserves both actions with null runId and actual duration`, () => {
  const events = piEvents('session-1');
  assert.deepEqual(events.map(event => [event.action, event.kind, event.runId, event.durationMs]), [['started', 'pi', null, null], ['finished', 'pi', null, 68000]]);
  const messages = source === 'SSE' ? events.reduce(applyAgentEvent, base()).messages : events.map(event => fromHistory(history(event), 'one'));
  assert.equal(messages.filter(message => message.backgroundTask).length, 2);
  assert.deepEqual(messages.map(message => message.backgroundTask), events);
});

test('Pi null-run actions deduplicate through repeated finishes and history refresh, scoped by session', () => {
  const events = piEvents('session-1'), rows = events.map(history);
  let room = events.reduce(applyAgentEvent, base());
  room = applyAgentEvent(room, events[1]);
  assert.equal(room.messages.length, 2);
  const ids = room.messages.map(message => message.id);
  room.messages = reconcileHistory(rows, room.messages, 'one');
  room.messages = reconcileHistory(rows, room.messages, 'one');
  room = applyAgentEvent(room, events[1]);
  assert.deepEqual(room.messages.map(message => message.id), ids);
  assert.deepEqual(room.messages.map(message => message.backgroundTask), events);
  assert.deepEqual(reconcileHistory(rows, [], 'one').map(message => message.backgroundTask), events);
  room = applyAgentEvent(room, { ...snapshot([events[0]]), sessionId: 'session-1' });
  room = applyAgentEvent(room, { type: 'session', localSessionId: 'session-2' });
  assert.equal(room.backgroundTasks, null); assert.equal(room.backgroundEpoch, 1);
  const next = piEvents('session-2');
  room = next.reduce(applyAgentEvent, room);
  room.messages = reconcileHistory([...rows, ...next.map(history)], room.messages, 'one');
  assert.equal(room.messages.length, 4);
  assert.deepEqual(room.messages.filter(message => message.backgroundTask.sessionId === 'session-1').map(message => message.id), ids);
  assert.equal(room.messages.filter(message => message.backgroundTask.sessionId === 'session-2').length, 2);
});

test('malformed action metadata cannot create an interactive task row', () => {
  assert.equal(fromHistory({ role: 'user', content: 'a', metadata: action('a', 'started') }, 'one').backgroundTask, undefined);
  const room = base();
  assert.equal(applyAgentEvent(room, { type: 'background-task', action: 'finished' }), room);
  assert.equal(applyAgentEvent(room, { type: 'background-task', action: 'snapshot' }), room);
  for (const fields of [{ kind: 'pi', runId: undefined }, { kind: 'pi', runId: 0 }, { kind: 'pi', runId: {} }, { kind: 'agent', runId: null }, { kind: 'bash', runId: null }, { runId: null }, { kind: 'pi', runId: null, taskId: null }, { kind: 'pi', runId: null, action: 'progress' }]) {
    const event = action('a', 'started', fields);
    assert.equal(applyAgentEvent(room, event), room);
    assert.equal(fromHistory(history(event), 'one').backgroundTask, undefined);
  }
});
