import test from 'node:test';
import assert from 'node:assert/strict';
import { failOnConsoleErrors } from './dom-harness.mjs';
import { crewHarness } from './crew-harness.mjs';

failOnConsoleErrors();
const deferred = () => { let resolve, reject; const promise = new Promise((yes, no) => { resolve = yes; reject = no; }); return { promise, resolve, reject }; };

function backend() {
  let snapshot = { sessionId: 's1', tasks: [] }, tasksReply, tasksError, sessionReply;
  const reply = async ({ route }) => {
    if (route.endsWith('/background-tasks')) { const held = tasksReply; tasksReply = null; if (held) return held.promise.then(value => Response.json(value)); return tasksError ? Response.json({ error: tasksError.message }, { status: 503 }) : Response.json(structuredClone(snapshot)); }
    if (route.includes('/session/')) return sessionReply ? sessionReply.promise.then(value => Response.json(value)) : Response.json({ ok: true });
    if (route.endsWith('/sessions')) return Response.json({ sessions: [] });
    if (route === '/api/agents/seats') return Response.json({ error: 'HTTP 404' }, { status: 404 });
    if (route === '/api/browser/owner') return Response.json({ available: true, owner: null });
    if (route === '/api/agents/status') return Response.json({ one: { state: 'idle' }, two: { state: 'idle' } });
    if (route.endsWith('/history')) return Response.json({ messages: [] });
    if (route.endsWith('/rounds')) return Response.json({ rounds: [], next: null });
    if (route === '/api/workspaces') return Response.json({ workspaces: [] });
  };
  return { reply,
    setTasks(value) { snapshot = value; },
    holdTasks() { tasksReply = deferred(); return tasksReply; },
    failTasks(value) { tasksError = value; },
    holdSession() { sessionReply = deferred(); return sessionReply; },
  };
}
async function harness(t, { active = 'one', before } = {}) {
  const fake = backend(); before?.(fake);
  const h = await crewHarness(t, { active, reply: fake.reply });
  return Object.assign(h, fake, {
    tasksReads: () => h.requests.filter(request => request.route.endsWith('/background-tasks')),
    async reopen() { await h.drop(); await h.reconnect({ reset: true }); },
  });
}

const list = (sessionId = 's1', description = 'Read requirements') => ({ sessionId, tasks: [{ taskId: 'a', runId: 'run1', kind: 'agent', subagentType: 'fork', description, status: 'running' }], updatedAt: '2026-11-01T00:00:00.000Z' });
const event = data => ({ ...data, type: 'background-task', action: 'snapshot' });
test('tasks backfill only the active window and restore on reconnect', async t => {
  const h = await harness(t, { before: fake => fake.setTasks(list()) }), otherRead = () => h.requests.some(request => request.route === '/api/agent/two/background-tasks');
  assert.equal(h.crew().rooms.one.backgroundTasks.tasks[0].description, 'Read requirements');
  assert.equal(otherRead(), false);
  await h.drop();
  assert.equal(h.crew().rooms.one.backgroundTasks.tasks.length, 1);
  assert.equal(h.crew().rooms.one.disconnected, true);
  h.setTasks(list('s2', 'New work')); await h.reconnect({ reset: true }); assert.equal(h.crew().rooms.one.backgroundTasks.sessionId, 's2'); assert.equal(otherRead(), false);
  const group = await harness(t, { active: null }); assert.equal(group.crew().projectsReady, true); assert.equal(group.crew().liveFeed, 'live'); assert.equal(group.tasksReads().length, 0);
});
test('snapshot wins over delayed GET without polling on each output', async t => {
  let held;
  const h = await harness(t, { before: fake => { held = fake.holdTasks(); } });
  await h.event(event(list())); const count = h.tasksReads().length;
  await h.run(() => held.resolve(list('old', 'Old work'))); assert.equal(h.crew().rooms.one.backgroundTasks.sessionId, 's1');
  assert.equal(h.tasksReads().length, count);
  await h.event(event({ ...list(), tasks: [] })); assert.equal(h.crew().rooms.one.backgroundTasks.tasks.length, 0); assert.equal(h.tasksReads().length, count);
});
test('started and finished cannot invalidate a pending authoritative GET', async t => {
  let held;
  const h = await harness(t, { before: fake => { held = fake.holdTasks(); } });
  for (const action of ['started', 'finished']) await h.event({ type: 'background-task', action, sessionId: 's1', taskId: 'a', runId: 'run1', kind: 'agent' });
  await h.run(() => held.resolve(list()));
  assert.equal(h.crew().rooms.one.backgroundTasks.tasks.length, 1);
  assert.equal(h.crew().rooms.one.messages.filter(item => item.backgroundTask).length, 2);
});
test('session and seat changes clear immediately and reject older reads', async t => {
  const h = await harness(t, { before: fake => fake.setTasks(list()) }); const held = h.holdTasks(); await h.reopen();
  const fresh = h.holdTasks(); await h.event({ type: 'session', sessionId: 's2' }); assert.equal(h.crew().rooms.one.backgroundTasks, null);
  await h.run(() => held.resolve(list())); assert.equal(h.crew().rooms.one.backgroundTasks, null); await h.run(() => fresh.resolve({ ...list('s2'), tasks: [] })); assert.equal(h.crew().rooms.one.backgroundTasks.tasks.length, 0);
  await h.event(event(list('s2'))); const older = h.holdTasks(); await h.reopen(); const seat = h.holdTasks(); await h.event({ type: 'seat' }); assert.equal(h.crew().rooms.one.backgroundTasks, null);
  await h.run(() => older.resolve(list('s2', 'Old work'))); assert.equal(h.crew().rooms.one.backgroundTasks, null); await h.run(() => seat.resolve({ ...list('s3'), tasks: [] })); assert.equal(h.crew().rooms.one.backgroundTasks.sessionId, 's3');
  // An unwatched window defers its reads, so only the session event itself can drop the read still in flight.
  const away = h.holdTasks(); await h.reopen(); await h.activate('two'); await h.event({ type: 'session', sessionId: 's4' }); await h.run(() => away.resolve(list('s3', 'Old work')));
  const back = h.holdTasks(); await h.activate('one'); assert.equal(h.crew().rooms.one.backgroundTasks, null); await h.run(() => back.resolve({ ...list('s4'), tasks: [] })); assert.equal(h.crew().rooms.one.backgroundTasks.sessionId, 's4');
});
test('session POST clears without SSE but preserves newer snapshots', async t => {
  const h = await harness(t, { before: fake => fake.setTasks(list()) }); const held = h.holdTasks(); await h.call(crew => crew.changeSession('one')); assert.equal(h.crew().rooms.one.backgroundTasks, null); assert.equal(h.crew().rooms.one.backgroundEpoch, 1); await h.run(() => held.resolve({ ...list('s2'), tasks: [] }));
  const post = h.holdSession(); let changing; await h.run(() => { changing = h.crew().changeSession('one'); }); await h.event(event(list('s3', 'Fresh work'))); const read = h.holdTasks(); await h.run(async () => { post.resolve({ ok: true }); await changing; }); assert.equal(h.crew().rooms.one.backgroundTasks.tasks[0].description, 'Fresh work'); await h.run(() => read.resolve(list('s3', 'Fresh work')));
});
test('failed first read is unknown, cached reads stay visible, disposal ignores responses', async t => {
  const h = await harness(t, { before: fake => fake.failTasks(Error('Unavailable')) }); assert.equal(h.crew().notice, ''); assert.equal(h.crew().rooms.one.backgroundTasks.unavailable, true); assert.equal(h.crew().rooms.one.backgroundTasks.tasks, undefined);
  h.failTasks(null); h.setTasks(list()); await h.reopen(); h.failTasks(Error('Offline')); await h.reopen(); assert.equal(h.crew().rooms.one.backgroundTasks.unavailable, true); assert.equal(h.crew().rooms.one.backgroundTasks.tasks.length, 1);
  h.failTasks(null); const held = h.holdTasks(); await h.reopen(); h.setTasks(list('s5')); await h.replaceClient(); assert.equal(h.crew().rooms.one.backgroundTasks.sessionId, 's5');
  await h.run(() => held.resolve(list('s9'))); assert.equal(h.crew().rooms.one.backgroundTasks.sessionId, 's5');
  // The watched window is read live from the new client's store; a write from the old client only shows once it is no longer watched.
  await h.activate('two'); assert.equal(h.crew().rooms.one.backgroundTasks.sessionId, 's5');
});
test('settings preserve an ongoing read while restart and SSE disconnect invalidate it', async t => {
  let read;
  const h = await harness(t, { before: fake => { read = fake.holdTasks(); } }); await h.event({ type: 'settings', permissions: 'ask' }); await h.run(() => read.resolve(list())); assert.equal(h.crew().rooms.one.backgroundTasks.tasks.length, 1);
  const offline = h.holdTasks(); await h.reopen(); await h.drop(); await h.run(() => offline.resolve(list('stale'))); assert.equal(h.crew().rooms.one.backgroundTasks.sessionId, 's1');
  const old = h.holdTasks(); await h.reconnect({ reset: true }); await h.roster({ state: 'connecting' }); await h.run(() => old.resolve(list('stale'))); assert.equal(h.crew().rooms.one.backgroundTasks.sessionId, 's1'); assert.equal(h.crew().rooms.one.disconnected, true);
  h.setTasks({ ...list('fresh'), tasks: [] }); await h.roster({ state: 'ready' }); assert.equal(h.crew().rooms.one.backgroundTasks.tasks.length, 0);
});
