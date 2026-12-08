const test = require('node:test');
const assert = require('node:assert/strict');
const os = require('node:os');
const PiRunner = require('../src/lib/runners/pi');
const BackgroundLedger = require('../src/lib/background-ledger');

let applyAgentEvent, fromHistory, reconcileHistory, mounted, text;
test.before(async () => {
  ({ applyAgentEvent, fromHistory, reconcileHistory } = await import('../desktop/renderer/src/messages.js'));
  ({ mounted, text } = await import('../desktop/renderer/test/board-test-harness.mjs'));
});
const history = event => ({ role: 'system', ts: event.ts, content: event.action === 'started' ? '放出去' : '交回来了', metadata: JSON.stringify(event) });
function piEvents(sessionId) {
  let now = '2026-11-06T10:00:00.000Z';
  const runner = new PiRunner({ id: 'one', workDir: os.tmpdir() });
  const ledger = new BackgroundLedger({ now: () => new Date(now) }), events = [];
  const runtime = { name: 'one', localSessionId: sessionId, state: 'busy', _claudeFollowupsPending: [],
    _backgroundWake: { finished() {} }, turnWatchdogs: { resetHard() {} },
    _ensureSessionState() {}, _say() {}, _activeTurn() { return null; },
    emit(type, event) { if (event.action !== 'snapshot') events.push({ type, ...event }); } };
  const task = { id: 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa', label: 'Run tests', startedAt: now };
  const notify = (type, value) => {
    const signals = runner.translate({ type: 'extension_ui_request', method: 'notify', message: `mousecrew-background:${JSON.stringify({ type, task: value })}` });
    for (const signal of signals) ledger.handle(runtime, signal);
  };
  notify('started', { ...task, status: 'running' });
  now = '2026-11-06T10:01:08.000Z';
  notify('finished', { ...task, status: 'exited', exitCode: 0, endedAt: now });
  clearTimeout(ledger.snapshotTimer);
  return events;
}

for (const source of ['SSE', 'history']) test(`real Pi runner and ledger ${source} preserve interactive null-run actions`, t => {
  const events = piEvents('session-1');
  assert.deepEqual(events.map(event => [event.action, event.kind, event.runId, event.durationMs]), [['started', 'pi', null, null], ['finished', 'pi', null, 68000]]);
  const messages = source === 'SSE' ? events.reduce(applyAgentEvent, { id: 'one', messages: [] }).messages : events.map(event => fromHistory(history(event), 'one'));
  assert.equal(messages.filter(message => message.backgroundTask).length, 2);
  assert.deepEqual(messages.map(message => message.backgroundTask), events);
  for (const message of messages) {
    const event = message.backgroundTask, opened = [];
    const label = mounted('BackgroundTaskLabel.jsx', { task: event }); t.after(label.close);
    assert.equal(text(label.render()), 'background');
    const action = mounted('BackgroundTaskAction.jsx', { events: [event], onOpen: task => opened.push(task) }); t.after(action.close);
    assert.equal(text(action.render()).trim(), event.action === 'started' ? '1 background agent launchedRun tests' : 'Run tests 跑完了');
    assert.doesNotMatch(text(action.render()), /1m 08s/);
    action.all('button')[0].props.onClick();
    assert.equal(opened[0], event);
  }
});

test('real Pi null-run finishes deduplicate across SSE and history without crossing sessions', () => {
  const events = piEvents('session-1'), rows = events.map(history);
  let room = events.reduce(applyAgentEvent, { id: 'one', messages: [] });
  room = applyAgentEvent(room, events[1]);
  assert.equal(room.messages.length, 2);
  const ids = room.messages.map(message => message.id);
  room.messages = reconcileHistory(rows, room.messages, 'one');
  room.messages = reconcileHistory(rows, room.messages, 'one');
  room = applyAgentEvent(room, events[1]);
  assert.deepEqual(room.messages.map(message => message.id), ids);
  assert.deepEqual(room.messages.map(message => message.backgroundTask), events);
  assert.deepEqual(reconcileHistory(rows, [], 'one').map(message => message.backgroundTask), events);
  room = applyAgentEvent(room, { type: 'background-task', action: 'snapshot', sessionId: 'session-1', tasks: [events[0]] });
  room = applyAgentEvent(room, { type: 'session', localSessionId: 'session-2' });
  assert.equal(room.backgroundTasks, null); assert.equal(room.backgroundEpoch, 1);
  const next = piEvents('session-2');
  room = next.reduce(applyAgentEvent, room);
  room.messages = reconcileHistory([...rows, ...next.map(history)], room.messages, 'one');
  assert.equal(room.messages.length, 4);
  assert.deepEqual(room.messages.filter(message => message.backgroundTask.sessionId === 'session-1').map(message => message.id), ids);
  assert.equal(room.messages.filter(message => message.backgroundTask.sessionId === 'session-2').length, 2);
});

const fs = require('node:fs');
const path = require('node:path');
const { boot } = require('./routes-helpers.cjs');
const { normalizeAgent } = require('../src/config');

function ledgerRig(t) {
  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'background-outcome-'));
  t.after(() => fs.rmSync(workDir, { recursive: true, force: true }));
  const ledger = new BackgroundLedger({ now: () => new Date('2026-11-06T10:00:00.000Z') });
  const events = [];
  const runner = new PiRunner({ id: 'one', workDir });
  const runtime = { name: 'one', localSessionId: 'session-1', state: 'busy', cfg: { id: 'one', workDir },
    backgroundLedger: ledger, _claudeFollowupsPending: [], _backgroundWake: { finished() {} },
    turnWatchdogs: { resetHard() {} },
    _ensureSessionState() {}, _say() {}, _activeTurn() { return null; },
    emit(type, event) { if (event.action !== 'snapshot') events.push({ type, ...event }); } };
  const task = { id: 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa', label: 'Run tests', startedAt: '2026-11-06T10:00:00.000Z' };
  const notify = (type, value) => {
    const signals = runner.translate({ type: 'extension_ui_request', method: 'notify', message: `mousecrew-background:${JSON.stringify({ type, task: value })}` });
    for (const signal of signals) ledger.handle(runtime, signal);
  };
  const logFile = path.join(workDir, '.mousecrew', 'background', 'one', 'logs', `${task.id}.log`);
  return { ledger, runtime, events, task, notify, logFile, workDir };
}

test('a finished pi task carries outcome, exitCode and failedTests', t => {
  const rig = ledgerRig(t);
  fs.mkdirSync(path.dirname(rig.logFile), { recursive: true });
  fs.writeFileSync(rig.logFile, 'not ok 1 - a\nnot ok 2 - b\nℹ fail 2\nℹ pass 7\n');
  rig.notify('started', { ...rig.task, status: 'running' });
  rig.notify('finished', { ...rig.task, status: 'exited', exitCode: 1, endedAt: '2026-11-06T10:01:00.000Z' });
  clearTimeout(rig.ledger.snapshotTimer);
  const finished = rig.events.find(event => event.action === 'finished');
  assert.deepEqual([finished.outcome, finished.exitCode, finished.failedTests], ['tests_failed', 1, 2]);
});

test('a finished pi task whose log file is gone stays an error exit', t => {
  const rig = ledgerRig(t);
  rig.notify('started', { ...rig.task, status: 'running' });
  rig.notify('finished', { ...rig.task, status: 'exited', exitCode: 2, endedAt: '2026-11-06T10:01:00.000Z' });
  clearTimeout(rig.ledger.snapshotTimer);
  const finished = rig.events.find(event => event.action === 'finished');
  assert.deepEqual([finished.status, finished.outcome, finished.exitCode, finished.failedTests], ['failed', 'exit_error', 2, null]);
});

test('a forced stop of a running pi task ends as stopped', t => {
  const rig = ledgerRig(t);
  rig.notify('started', { ...rig.task, status: 'running' });
  rig.ledger.stop(rig.runtime);
  clearTimeout(rig.ledger.snapshotTimer);
  const finished = rig.events.find(event => event.action === 'finished');
  assert.deepEqual([finished.status, finished.outcome, finished.exitCode, finished.failedTests], ['stopped', 'stopped', null, null]);
});

test('a finished background task is written to the database and read back from history with its three fields', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'background-outcome-store-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const raw = [{ id: 'w', transport: 'local', runner: 'pi', workDir: root,
    pi: { provider: 'provider-a', model: 'k3', sessionDir: path.join(root, 'sessions'), extensions: [], args: [] } }];
  const { call, ctx } = await boot(t, raw.map(normalizeAgent), {}, raw, {});
  const runtime = ctx.manager.runtime('w');
  const task = { id: 'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb', label: 'Run tests',
    startedAt: '2026-11-06T10:00:00.000Z', endedAt: '2026-11-06T10:01:00.000Z' };
  const logFile = path.join(root, '.mousecrew', 'background', 'w', 'logs', `${task.id}.log`);
  fs.mkdirSync(path.dirname(logFile), { recursive: true });
  fs.writeFileSync(logFile, 'not ok 1 - a\nnot ok 2 - b\nℹ fail 2\nℹ pass 7\n');
  const runner = new PiRunner({ id: 'w', workDir: root });
  const notify = (type, value) => {
    const signals = runner.translate({ type: 'extension_ui_request', method: 'notify',
      message: `mousecrew-background:${JSON.stringify({ type, task: value })}` });
    for (const signal of signals) runtime.backgroundLedger.handle(runtime, signal);
  };
  notify('started', { ...task, status: 'running' });
  notify('finished', { ...task, status: 'exited', exitCode: 1 });
  clearTimeout(runtime.backgroundLedger.snapshotTimer);
  const rows = (await call('GET', '/api/agent/w/history')).body.messages
    .map(row => JSON.parse(row.metadata || '{}'))
    .filter(metadata => metadata.type === 'background-task' && metadata.action === 'finished');
  assert.equal(rows.length, 1);
  const stored = rows[0];
  assert.deepEqual([stored.taskId, stored.outcome, stored.exitCode, stored.failedTests],
    [task.id, 'tests_failed', 1, 2]);
});
