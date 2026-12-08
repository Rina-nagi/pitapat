const test = require('node:test');
const assert = require('node:assert/strict');
const { AgentRuntime } = require('../src/lib/agent-runtime');
const { recordThinking } = require('../src/lib/turn-record');

function fixture() {
  const runtime = Object.create(AgentRuntime.prototype);
  runtime.cfg = {};
  const job = { _startedAt: Date.now(), opts: { source: 'dm' } };
  runtime.currentJob = job;
  runtime._recordText(job, 'First speech.');
  return { runtime, job, room: { id: 'fixture', messages: [], active: null } };
}

test('snapshot text closure follows runtime durationMs without swallowing subsequent speech', async () => {
  const { replaceTurnSnapshot, applyAgentEvent } = await import('../desktop/renderer/src/messages.js');
  const closed = fixture();
  closed.runtime._recordTool(closed.job, { phase: 'start', id: 'read', name: 'Read' });
  closed.runtime._recordTool(closed.job, { phase: 'end', id: 'read', name: 'Read', output: 'done' });
  const snapshot = closed.runtime.readTurnSnapshot();
  const original = structuredClone(snapshot);
  assert.ok(Number.isFinite(snapshot.items[0].durationMs));
  assert.equal(Object.hasOwn(snapshot.items[0], 'endedAt'), false);
  const room = replaceTurnSnapshot(closed.room, snapshot);
  assert.equal(room.activity.phase, 'waiting_model');
  assert.equal(room.messages[0].text, 'First speech.');
  assert.deepEqual(room.messages[0].turn.items[1], snapshot.items[1]);
  assert.equal(room.messages[0].turn.items[0].durationMs, snapshot.items[0].durationMs);
  assert.deepEqual(snapshot, original);

  const live = fixture();
  const liveSnapshot = live.runtime.readTurnSnapshot();
  assert.equal(Object.hasOwn(liveSnapshot.items[0], 'durationMs'), false);
  const streaming = replaceTurnSnapshot(live.room, liveSnapshot);
  assert.equal(streaming.activity.phase, 'streaming');
  const continued = applyAgentEvent(streaming, { type: 'chunk', text: ' More.' });
  assert.deepEqual(continued.messages[0].turn.items.map(item => item.text), ['First speech. More.']);

  const ended = fixture();
  ended.runtime._closeRecordedText(ended.job, Date.parse(ended.job._turnActiveText.startedAt));
  const endedSnapshot = ended.runtime.readTurnSnapshot();
  assert.equal(endedSnapshot.items[0].durationMs, 0);
  const restored = replaceTurnSnapshot(ended.room, endedSnapshot);
  assert.equal(restored.activity.phase, 'waiting_model');
  assert.equal(restored.messages[0].turn.items[0].endedAt, endedSnapshot.items[0].startedAt);
  const next = applyAgentEvent(restored, { type: 'chunk', text: 'Next speech.' });
  assert.deepEqual(next.messages[0].turn.items.map(item => item.text), ['First speech.', 'Next speech.']);
  assert.equal(next.activity.phase, 'streaming');
  assert.equal(restored.messages[0].turn.items[0].text, 'First speech.');
  assert.deepEqual(ended.runtime.readTurnSnapshot(), endedSnapshot);

  const tool = fixture();
  tool.runtime._recordTool(tool.job, { phase: 'start', id: 'read', name: 'Read' });
  assert.equal(replaceTurnSnapshot(tool.room, tool.runtime.readTurnSnapshot()).activity.phase, 'running_tool');
  const thought = fixture();
  recordThinking(thought.job, { phase: 'start', id: 'thought' });
  assert.equal(replaceTurnSnapshot(thought.room, thought.runtime.readTurnSnapshot()).activity.phase, 'thinking');
  const retry = fixture();
  retry.runtime._recordFlow(retry.job, { id: 'retry', kind: 'retry', text: 'Retrying.' });
  assert.equal(replaceTurnSnapshot(retry.room, retry.runtime.readTurnSnapshot()).activity.phase, 'retrying');
});
