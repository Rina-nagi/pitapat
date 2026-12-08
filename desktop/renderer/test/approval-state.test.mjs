import test from 'node:test';
import assert from 'node:assert/strict';
import { failOnConsoleErrors } from './dom-harness.mjs';
import { crewHarness } from './crew-harness.mjs';

failOnConsoleErrors();
const deferred = () => Promise.withResolvers();
const request = (id = 'request/1') => ({ type: 'approval', requestId: id, tool: 'write', title: 'Write a note', input: { path: 'note.md' }, source: 'builtin' });
const row = (approvals = []) => ({ id: 'one', transport: 'local', runner: 'pi', state: approvals.length ? 'waiting_approval' : 'idle', approvals });
const writes = (h, method) => h.requests.filter(request => request.options.method === method);
const feedConnections = h => h.requests.filter(request => request.route === '/api/agents/events');
const windowReads = { history: { messages: [] }, rounds: { rounds: [] }, todo: { sessionId: null, items: [] }, 'background-tasks': { sessionId: null, updatedAt: null, tasks: [] }, sessions: { sessions: [] } };
// A thrown error with a status is the backend's answer; without one it is the network failing.
const answer = async read => { try { return Response.json(await read()); } catch (error) { if (error.status) return Response.json({ error: error.message, code: error.code }, { status: error.status }); throw error; } };

// The real hook on the real device client. The room feed connects on mount unless `holdFeed`; the group stream waits
// for the first groupState('connected') unless `holdGroup` is off, and after that 'connected' is it dropping and coming back.
async function harness(t, { active = 'one', holdFeed = false, holdGroup = true } = {}) {
  let ownerReply, owner = { available: true, owner: null, releasePending: false }, settings = { permissions: 'ask', localMcp: true, kimiCu: true }, settingsError = null, status = { one: row(), two: row() }, statusReply, group = 'held', match;
  let approve = async ({ options }) => ({ ok: true, decision: JSON.parse(options.body).decision });
  const reply = ({ route, options }) => {
    if (route === '/api/browser/owner') { const held = ownerReply; ownerReply = null; return answer(() => held ? held.promise : structuredClone(owner)); }
    if (route === '/api/agents/status') { const held = statusReply; statusReply = null; return answer(() => held ? held.promise : structuredClone(status)); }
    if ((match = /^\/api\/agents\/([^/]+)\/status$/.exec(route))) { const target = status[decodeURIComponent(match[1])]; return target ? Response.json(structuredClone(target)) : Response.json({ error: 'HTTP 404' }, { status: 404 }); }
    if (route === '/api/agents/seats') return Response.json({ error: 'HTTP 404' }, { status: 404 });
    if (route.endsWith('/seat')) return Response.json({ displayName: 'Example', ...settings });
    if (route.endsWith('/settings')) return answer(() => { if (settingsError) throw settingsError; const body = JSON.parse(options.body); settings = { ...settings, ...body }; return { ...body, restart: { queued: true } }; });
    if (route.includes('/approval/')) return answer(() => approve({ route, options }));
    if ((match = /^\/api\/agents?\/[^/]+\/([a-z-]+)$/.exec(route)) && Object.hasOwn(windowReads, match[1])) return Response.json(structuredClone(windowReads[match[1]]));
    if (route === '/api/workspaces') return Response.json({ workspaces: [] });
  };
  const h = await crewHarness(t, { active, reply, holdGroup, holdFeed });
  return Object.assign(h, {
    setOwner(value) { owner = value; },
    holdOwner() { ownerReply = deferred(); return ownerReply; },
    setStatus(value) { status = value; },
    holdStatus() { statusReply = deferred(); return statusReply; },
    setAnswer(fn) { approve = fn; },
    failSettings(error) { settingsError = error; }, setSettings(value) { settings = { ...settings, ...value }; },
    async groupState(state) {
      if (state !== 'connected') { await h.groupDrop(); group = 'down'; return; }
      if (group === 'held') await h.openGroup(); else { if (group === 'up') await h.groupDrop(); await h.groupReconnect(); }
      group = 'up';
    },
    resolve: (held, value) => h.run(() => held.resolve(value)),
    reject: (held, error) => h.run(() => held.reject(error)),
  });
}

test('wash disconnect records one unknown result, then preserves it on reconnect and real completion', async t => {
  const h = await harness(t);
  const results = () => h.crew().rooms.one.messages.filter(message => message.washResult);
  await h.event({ type: 'wash', phase: 'start' });
  assert.equal(h.crew().rooms.one.wash.phase, 'start');
  await h.drop();
  const unknown = results()[0];
  assert.equal(unknown.washResult.phase, 'unknown');
  assert.equal(h.crew().rooms.one.wash, null);
  // Still down: the retry cannot get through either, and sse.js doubles the next wait.
  h.refuseFeed(); await h.tick(750);
  assert.equal(h.crew().liveFeed, 'connecting');
  assert.equal(results().length, 1);
  await h.tick(750); await h.reconnect({ reset: true });
  assert.equal(h.crew().liveFeed, 'live');
  await h.event({ type: 'wash', phase: 'done' });
  assert.equal(results().length, 2);
  assert.equal(results()[0].id, unknown.id); assert.equal(results()[0].date, unknown.date);
  assert.equal(results()[0].washResult.phase, 'unknown'); assert.equal(results()[1].washResult.phase, 'done');
});

test('status exposes pending prompts for a non-selected window and the device keeps one agent feed', async t => {
  const h = await harness(t, { active: null, holdFeed: true, holdGroup: false });
  h.setStatus({ one: row(), two: row([request()]) }); await h.poll();
  assert.equal(h.crew().rooms.two.approvals['request/1'].title, 'Write a note');
  assert.equal(h.crew().rooms.two.approvalsReady, false);
  await h.openFeed();
  assert.equal(h.crew().rooms.two.approvalsReady, true, '这台连上以后，不在看着的那扇也能答');
  assert.deepEqual([...h.world.streams.keys()].sort(), ['local:/api/agents/events', 'local:/api/group/events']);
  assert.equal(feedConnections(h).length, 1);
});

test('waiting approval preserves the active response and running trace', async t => {
  const h = await harness(t);
  await h.event({ type: 'state', state: 'busy' });
  await h.event({ type: 'chunk', text: 'Preparing a note.' });
  await h.event({ type: 'tool', id: 'tool-1', name: 'write', phase: 'start' });
  const active = h.crew().rooms.one.active;
  await h.event({ type: 'state', state: 'waiting_approval' }); await h.event(request());
  assert.equal(h.crew().rooms.one.active, active);
  assert.equal(h.crew().rooms.one.messages[0].traces[0].status, 'running');
  assert.equal(h.crew().agents.one.state, 'waiting_approval');
  assert.equal(h.crew().rooms.one.approvals['request/1'].tool, 'write');
});

test('each decision posts the encoded window/request route and exact body', async t => {
  const h = await harness(t);
  for (const decision of ['allow', 'deny', 'allow_session']) {
    const result = await h.call(crew => crew.answerApproval('window/one', 'request ?#', decision));
    assert.equal(result.decision, decision);
    const call = writes(h, 'POST').at(-1);
    assert.equal(call.route, '/api/agent/window%2Fone/approval/request%20%3F%23'); assert.equal(call.url.search, '');
    assert.equal(call.options.method, 'POST'); assert.equal(call.options.body, JSON.stringify({ decision }));
  }
});

test('double click sends once and an in-flight cancellation is not overwritten by the POST response', async t => {
  const h = await harness(t); await h.event(request());
  const response = deferred(); h.setAnswer(() => response.promise);
  const [one] = await h.run(() => [h.crew().answerApproval('one', 'request/1', 'allow')]); await h.event({ type: 'todo', sessionId: null, items: [] }); const [two] = await h.run(() => [h.crew().answerApproval('one', 'request/1', 'allow')]);
  assert.equal(one, two);
  assert.equal(writes(h, 'POST').length, 1);
  await h.event({ type: 'approval:resolved', requestId: 'request/1', decision: 'cancelled' });
  await h.run(async () => { response.resolve({ ok: true, decision: 'allow' }); await one; });
  assert.equal(h.crew().rooms.one.approvals['request/1'].decision, 'cancelled');
});

test('resolved prompts cannot be revived by delayed request events or an older status reply', async t => {
  const h = await harness(t); await h.event(request());
  const statusReads = () => h.requests.filter(request => request.route === '/api/agents/status').length, before = statusReads();
  const old = h.holdStatus(); await h.poll(); assert.equal(statusReads(), before + 1, 'the older status read is in flight');
  await h.event({ type: 'approval:resolved', requestId: 'request/1', decision: 'deny' });
  await h.resolve(old, { one: row([request()]), two: row() });
  await h.event(request());
  assert.equal(h.crew().rooms.one.approvals['request/1'].decision, 'deny');
});

test('reconnect restores outstanding requests and closes ones absent from the authoritative snapshot', async t => {
  const h = await harness(t); await h.event(request('old'));
  await h.drop();
  assert.equal(h.crew().rooms.one.approvalsReady, false);
  h.setStatus({ one: row([request('new')]), two: row() }); await h.reconnect({ reset: true });
  const room = h.crew().rooms.one;
  assert.equal(room.approvalsReady, true); assert.equal(room.disconnected, false);
  assert.equal(room.approvals.old.decision, 'resolved');
  assert.equal(room.approvals.new.decision, undefined);
});

test('network failure leaves a still-pending request available for retry; conflict does not claim permission', async t => {
  const h = await harness(t);
  h.setStatus({ one: row([request()]) }); await h.poll();
  h.setAnswer(async () => { throw new Error('Connection lost'); });
  await assert.rejects(h.call(crew => crew.answerApproval('one', 'request/1', 'allow')), /Connection lost/);
  assert.equal(h.crew().rooms.one.approvals['request/1'].decision, undefined);
  h.setAnswer(async () => { throw Object.assign(new Error('Already handled'), { status: 409 }); });
  await assert.rejects(h.call(crew => crew.answerApproval('one', 'request/1', 'allow')), /Already handled/);
  assert.equal(h.crew().rooms.one.approvals['request/1'].decision, 'resolved');
});

test('late approval responses cannot recreate a removed window', async t => {
  const h = await harness(t); await h.event(request());
  const response = deferred(); h.setAnswer(() => response.promise);
  const [waiting] = await h.run(() => [h.crew().answerApproval('one', 'request/1', 'deny')]);
  h.setStatus({}); await h.poll();
  // The answer re-reads status, and that read drops the window again; holding it shows what the reply alone does.
  const reread = h.holdStatus();
  await h.run(async () => { response.resolve({ ok: true, decision: 'deny' }); await waiting; });
  assert.equal(h.crew().rooms.one, undefined);
  await h.resolve(reread, {});
  assert.equal(h.crew().rooms.one, undefined);
});


test('settings patch preserves the restart response and refreshes seat permissions only after success', async t => {
  const h = await harness(t);
  assert.equal(h.crew().agents.one.permissions, 'ask'); const refreshes = () => h.requests.filter(request => ['/api/agents/status', '/api/agents/one/seat'].includes(request.route)).length;
  let before = refreshes(); const reread = h.holdStatus(); const result = await h.call(crew => crew.saveSettings('one', { permissions: 'never' }));
  assert.equal(result.restart.queued, true);
  assert.equal(h.crew().agents.one.permissions, 'never'); assert.equal(refreshes(), before + 1, 'the refresh starts after the PATCH succeeded; the seat re-read waits for its status read');
  const call = writes(h, 'PATCH')[0];
  assert.equal(call.route, '/api/agents/one/settings'); assert.equal(call.url.search, '');
  assert.equal(call.options.method, 'PATCH'); assert.equal(call.options.body, JSON.stringify({ permissions: 'never' }));
  h.setSettings({ kimiCu: false }); await h.resolve(reread, { one: row(), two: row() }); assert.equal(h.crew().agents.one.kimiCu, false, 'the seat re-read lands what the PATCH reply did not carry'); h.failSettings(new Error('Write failed')); before = refreshes();
  await assert.rejects(h.call(crew => crew.saveSettings('one', { permissions: 'ask' })), /Write failed/);
  assert.equal(h.crew().agents.one.permissions, 'never'); assert.equal(refreshes(), before, 'a failed PATCH refreshes nothing');
});


test('the initial active-window snapshot cannot enable answers before its SSE connection', async t => {
  const h = await harness(t, { holdFeed: true });
  assert.equal(h.crew().rooms.one.approvalsReady, false);
  assert.equal(h.crew().approvalStream, null);
  assert.equal(h.crew().rooms.one.disconnected, true);
  h.setStatus({ one: row([request()]) }); await h.openFeed();
  assert.equal(h.crew().rooms.one.approvalsReady, true);
  assert.equal(h.crew().rooms.one.disconnected, false);
  assert.equal(h.crew().approvalStream, 'one');
});


test('MCP settings read from seat, save through PATCH, and partial SSE preserves the other switches', async t => {
  const h = await harness(t);
  assert.equal(h.crew().agents.one.localMcp, true); assert.equal(h.crew().agents.one.kimiCu, true);
  for (const key of ['localMcp', 'kimiCu']) {
    const reread = h.holdStatus(); await h.call(crew => crew.saveSettings('one', { [key]: false }));
    assert.equal(h.crew().agents.one[key], false, 'the PATCH reply lands before the seat re-read');
    const call = writes(h, 'PATCH').at(-1);
    assert.equal(call.route, '/api/agents/one/settings'); assert.equal(call.url.search, '');
    assert.deepEqual(JSON.parse(call.options.body), { [key]: false }); await h.resolve(reread, { one: row(), two: row() });
  }
  h.failSettings(new Error('Cannot write'));
  await assert.rejects(h.call(crew => crew.saveSettings('one', { kimiCu: true })), /Cannot write/);
  assert.equal(h.crew().agents.one.kimiCu, false);
  const held = h.holdStatus();
  await h.event({ type: 'settings', localMcp: true });
  assert.equal(h.crew().agents.one.localMcp, true);
  assert.equal(h.crew().agents.one.permissions, 'ask'); assert.equal(h.crew().agents.one.kimiCu, false);
  await h.resolve(held, { one: row(), two: row() });
});


test('browser owner is global, follows acquire/release events and reconciles after reconnect', async t => {
  const h = await harness(t, { active: null });
  h.setOwner({ available: true, owner: 'two', displayName: 'Second', releasePending: true });
  await h.groupState('connected'); assert.equal(h.crew().browserOwner.owner, 'two');
  assert.equal(h.crew().browserOwner.releasePending, true);
  await h.groupEvent({ type: 'browser_owner', agent: null }); assert.equal(h.crew().browserOwner.owner, null);
  await h.groupEvent({ type: 'browser_owner', agent: 'one', displayName: 'First' }); assert.equal(h.crew().browserOwner.owner, 'one');
  await h.groupState('reconnecting'); assert.equal(h.crew().browserOwner, null);
  h.setOwner({ available: true, owner: null, releasePending: false });
  await h.groupState('connected'); assert.equal(h.crew().browserOwner.owner, null);
  assert.deepEqual([...h.world.streams.keys()].sort(), ['local:/api/agents/events', 'local:/api/group/events']);
  assert.equal(feedConnections(h).length, 1);
});

test('a stale owner read cannot restore a released lease or claim an owner while disconnected', async t => {
  const h = await harness(t);
  const old = h.holdOwner(); await h.groupState('connected');
  await h.groupEvent({ type: 'browser_owner', agent: null });
  await h.resolve(old, { available: true, owner: 'old' });
  assert.equal(h.crew().browserOwner.owner, null);
  const disconnected = h.holdOwner(); await h.groupState('connected'); await h.groupState('reconnecting');
  await h.resolve(disconnected, { available: true, owner: 'old' });
  assert.equal(h.crew().browserOwner, null);
});

test('standalone owner read explicitly reports unavailable and failed reads remain unknown', async t => {
  const h = await harness(t);
  h.setOwner({ available: false, owner: null, releasePending: false }); await h.groupState('connected');
  assert.equal(h.crew().browserOwner.available, false);
  const failed = h.holdOwner(); await h.groupState('connected'); await h.reject(failed, new Error('offline'));
  assert.equal(h.crew().browserOwner, null);
});

test('model settings refresh saved identity, preserve defaults and do not update on failure', async t => {
  const h = await harness(t);
  const result = await h.call(crew => crew.saveSettings('one', { model: 'new-model', effort: 'minimal' }));
  assert.equal(result.restart.queued, true); assert.equal(h.crew().agents.one.model, 'new-model'); assert.equal(h.crew().agents.one.effort, 'minimal');
  h.failSettings(new Error('Offline'));
  await assert.rejects(h.call(crew => crew.saveSettings('one', { model: 'wrong', effort: 'max' })), /Offline/);
  assert.equal(h.crew().agents.one.model, 'new-model');
  h.failSettings(null); await h.call(crew => crew.saveSettings('one', { model: '', effort: '' }));
  assert.equal(h.crew().agents.one.model, null); assert.equal(h.crew().agents.one.effort, '');
});
