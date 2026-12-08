import test from 'node:test';
import assert from 'node:assert/strict';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { failOnConsoleErrors, load } from './dom-harness.mjs';
import { crewHarness } from './crew-harness.mjs';
import { applyAgentEvent, fromHistory, reconcileHistory } from '../src/messages.js';
import { restoreDrafts } from '../src/draftRestore.js';

failOnConsoleErrors();
const row = (id, interjection, command = false, executionTurnId) => ({ role: 'user', content: command ? '/usage' : 'same text', ts: '2030-01-01T00:00:00Z',
  metadata: { clientMessageId: id, interjection, executionTurnId, ...(command ? { type: 'command', command: 'usage' } : {}) } });
const Message = load('Conversation.jsx');
const markup = message => renderToStaticMarkup(React.createElement(Message, { message }));
const json = (value, status = 200) => Response.json(value, { status });
const seat = { displayName: 'Example', runner: 'pi', modelProvider: 'example-api', capabilities: { modelSelection: true, modelRequired: true, slashCommands: true, liveCommandList: true }, pi: { provider: 'example-api' } };

// The real useCrew on window one (a busy pi window) next to window two; only the device backend is fake.
// `rows(value)` is what window one's history answers next; `reader(fn)` answers those reads instead (a promise holds the read, a throw fails it).
// `choose(id)` selects a window; `bumpDevice()` reconnects the same device client, the way a device that drops and comes back does.
async function harness(t, initialRows = []) {
  let history = initialRows, historyReader;
  const calls = [];
  const reply = async ({ route, url, options }) => {
    const method = options.method || 'GET';
    calls.push({ route: route + url.search, method, body: options.body });
    if (route === '/api/agents/status') return json({ one: { transport: 'local', runner: 'pi', state: 'busy' }, two: { transport: 'local', runner: 'claude', state: 'idle' } });
    if (route === '/api/agents/seats') return json({ error: 'HTTP 404' }, 404);
    if (/^\/api\/agents\/(one|two)\/seat$/.test(route)) return json(seat);
    if (route === '/api/side-windows') return json({ sides: [], workspaces: [] });
    if (route === '/api/workspaces') return json({ workspaces: [] });
    if (route === '/api/orders') return json([]);
    if (route === '/api/browser/owner') return json({ available: false });
    if (route.startsWith('/api/meeting-requests')) return json({ requests: [] });
    if (route === '/api/agent/one/history') return json(historyReader ? await historyReader(route) : { messages: history });
    if (route === '/api/agent/two/history') return json({ messages: [] });
    if (/^\/api\/agent\/(one|two)\/(chat|command)$/.test(route) && method === 'POST') return json({ ok: true });
    if (/^\/api\/agent\/(one|two)\/rounds$/.test(route)) return json({ rounds: [], next: null });
    if (/^\/api\/agents?\/(one|two)\/(sessions|todo|background-tasks)$/.test(route)) return json({ sessions: [], items: [], tasks: [] });
  };
  const h = await crewHarness(t, { active: 'one', reply });
  let active = 'one';
  return { calls,
    event: value => h.event(value, active),
    rows(value) { history = value; }, reader(fn) { historyReader = fn; },
    messages: (id = active) => h.crew().rooms[id]?.messages || [],
    async choose(id) { active = id; await h.activate(id); },
    bumpDevice: () => h.roster({ name: 'local again' }),
    send: (...args) => h.call(crew => crew.send(...args)),
    sendCommand: (...args) => h.call(crew => crew.sendCommand(...args)),
    run: fn => h.run(fn),
  };
}
const historyReads = h => h.calls.filter(call => call.route === '/api/agent/one/history?limit=200').length;

test('queue and history render pending/undelivered equally for chat and commands, without a resend action', () => {
  for (const command of [false, true]) {
    const historical = fromHistory(row('one', 'undelivered', command), 'Example');
    assert.match(markup(historical), /没递到/); assert.doesNotMatch(markup(historical), /重发/);
    const pending = fromHistory(row('one', 'pending', command), 'Example');
    assert.doesNotMatch(markup(pending), /插话中/);
    let room = { messages: [pending] };
    room = applyAgentEvent(room, { type: 'queue:update', messages: [{ id: 'one', interjection: true }] });
    assert.match(markup(room.messages[0]), /插话中…/);
    room = applyAgentEvent(room, { type: 'queue:update', messages: [{ id: 'one', ahead: 2 }] });
    assert.match(markup(room.messages[0]), /queued · 2 turns ahead/); assert.doesNotMatch(markup(room.messages[0]), /插话中/);
    room = applyAgentEvent(room, { type: 'queue:update', messages: [] });
    assert.doesNotMatch(markup(room.messages[0]), /queued|插话中/);
  }
  const saved = reconcileHistory([row('second', 'undelivered'), row('first', 'delivered')], [
    { ...fromHistory(row('first', 'pending'), 'Example'), id: 'local1', savedKey: undefined, optimistic: true, marker: 'first' },
    { ...fromHistory(row('second', 'pending'), 'Example'), id: 'local2', savedKey: undefined, optimistic: true, marker: 'second' },
  ], 'Example');
  assert.equal(new Set(saved.map(message => message.savedKey)).size, 2);
  assert.equal(saved.find(message => message.clientMessageId === 'first').marker, 'first');
  assert.equal(saved.find(message => message.clientMessageId === 'second').interjection, 'undelivered');
});

test('an undelivered opener turns that bubble into 没递到 at once and only refills an empty draft', () => {
  const saved = fromHistory(row('one', undefined), 'Example');
  const room = applyAgentEvent({ messages: [{ ...saved, text: '她那句' }] }, {
    type: 'interjection', status: 'undelivered', clientMessageId: 'one', text: '她那句',
  });
  assert.match(markup(room.messages[0]), /没递到/);

  const keyOf = agent => `window:${agent}`;
  const items = [{ agent: 'one', text: '她那句' }];
  assert.deepEqual(restoreDrafts({}, items, keyOf), { 'window:one': '她那句' });
  assert.deepEqual(restoreDrafts({ 'window:one': '她已经打了别的' }, items, keyOf), { 'window:one': '她已经打了别的' });
  assert.deepEqual(restoreDrafts({}, [{ agent: 'one', text: '' }], keyOf), {});
});

test('history reconciliation keeps legacy chat and commands single when either side has no message ID', () => {
  for (const command of [false, true]) for (const [savedId, liveId] of [[undefined, 'one'], ['one', undefined], [undefined, undefined], ['one', 'one']]) {
    const historical = row(savedId, undefined, command);
    const live = { ...fromHistory(row(liveId, undefined, command), 'Example'), id: 'local', savedKey: undefined, optimistic: true, marker: 'local' };
    const merged = reconcileHistory([historical], [live], 'Example');
    assert.equal(merged.length, 1, `command=${command}, saved=${savedId}, live=${liveId}`);
    assert.equal(merged[0].marker, 'local');
    assert.equal(merged[0].optimistic, false);
    assert.equal(reconcileHistory([historical], merged, 'Example').length, 1);
  }
  for (const command of [false, true]) {
    const live = { ...fromHistory(row('second', 'pending', command), 'Example'), id: 'local', savedKey: undefined, optimistic: true };
    const separate = reconcileHistory([row('first', 'delivered', command)], [live], 'Example');
    assert.equal(separate.length, 2, 'different known IDs must not fall back to matching identical content');
    assert.equal(separate.find(message => message.clientMessageId === 'second').optimistic, true);
  }
});

test('actual hook reads vanished interjections once, updates delivery state and the recorded owner, and keeps the live turn', async t => {
  for (const outcome of ['delivered', 'undelivered', 'requeued', 'missing', 'failure']) {
    const h = await harness(t, [row('message', 'pending', true, 'turn-A')]);
    await h.event({ type: 'queue:update', messages: [{ id: 'message', interjection: true }] });
    assert.match(markup(h.messages()[0]), /插话中…/, outcome);
    await h.event({ type: 'chunk', text: 'still answering', turnId: 'live-turn' });
    const live = h.messages().find(message => message.phase === 'streaming');
    assert.ok(live, `${outcome}: the live turn is streaming`);
    const before = historyReads(h);
    if (outcome === 'failure') h.reader(async () => { throw Error('fixture offline'); });
    const recordedOwner = outcome === 'delivered' ? 'live-turn' : 'turn-A';
    if (outcome !== 'failure') h.rows(outcome === 'missing' ? [] : [row('message', outcome, true, recordedOwner)]);
    await h.event({ type: 'queue:update', messages: outcome === 'requeued' ? [{ id: 'message', ahead: 1 }] : [] });
    const message = h.messages().find(item => item.clientMessageId === 'message');
    assert.ok(message, 'a missing row does not replace the displayed history page');
    assert.equal(message.executionTurnId, recordedOwner, outcome);
    const html = markup(message);
    if (outcome === 'undelivered') assert.match(html, /没递到/);
    else if (outcome === 'requeued') assert.match(html, /queued · 1 turn ahead/);
    else assert.doesNotMatch(html, /没递到|插话中|queued/);
    assert.equal(h.messages().find(item => item.id === live.id), live, 'streaming turn object is untouched');
    assert.equal(historyReads(h), before + 1);
    assert.equal(h.calls.some(call => call.method === 'POST'), false, 'never resend');
  }
});

test('late history respects the latest queue, and old reads cannot cross window/device changes', async t => {
  const h = await harness(t, [row('message', 'pending')]);
  let resolve; h.reader(() => new Promise(done => { resolve = done; }));
  await h.event({ type: 'queue:update', messages: [{ id: 'message', interjection: true }] });
  await h.event({ type: 'queue:update', messages: [] });
  await h.event({ type: 'queue:update', messages: [{ id: 'message', ahead: 1 }] });
  await h.run(() => resolve({ messages: [row('message', 'undelivered')] }));
  assert.match(markup(h.messages()[0]), /queued · 1 turn ahead/);
  await h.event({ type: 'queue:update', messages: [{ id: 'message', interjection: true }] });
  await h.event({ type: 'queue:update', messages: [] });
  const oldRead = resolve; h.reader(undefined); await h.choose('two');
  await h.run(() => oldRead({ messages: [row('message', 'undelivered')] }));
  await h.choose('one');
  assert.match(markup(h.messages().find(message => message.clientMessageId === 'message')), /没递到/, 'a read started on window one lands in window one, not in the window shown when it returns');
  await h.event({ type: 'queue:update', messages: [{ id: 'message', interjection: true }] });
  h.reader(() => new Promise(done => { resolve = done; }));
  await h.event({ type: 'queue:update', messages: [] });
  const deviceRead = resolve; h.reader(undefined); await h.bumpDevice();
  await h.run(() => deviceRead({ messages: [row('message', 'undelivered')] }));
  assert.notEqual(h.messages()[0].interjection, 'undelivered');
});

test('actual chat and command sends keep their existing POST bodies and late history uses the live queue', async t => {
  const h = await harness(t);
  let resolve; h.reader(() => new Promise(done => { resolve = done; }));
  await h.send('one', 'hello');
  const request = h.calls.find(call => call.route === '/api/agent/one/chat');
  const body = JSON.parse(request.body);
  assert.deepEqual({ method: request.method, body }, { method: 'POST', body: { message: 'hello', clientMessageId: body.clientMessageId } });
  const id = body.clientMessageId;
  await h.event({ type: 'queue:update', messages: [{ id, interjection: true }] });
  await h.run(() => resolve({ messages: [{ ...row(id, 'pending'), content: 'hello' }] }));
  h.reader(undefined); await h.run(() => resolve?.({ messages: [{ ...row(id, 'pending'), content: 'hello' }] }));
  assert.match(markup(h.messages().find(message => message.clientMessageId === id)), /插话中…/);
  h.rows([{ ...row(id, 'pending'), content: 'hello' }]);
  await h.sendCommand('one', '/usage');
  const command = h.calls.find(call => call.route === '/api/agent/one/command');
  const sent = JSON.parse(command.body);
  assert.deepEqual({ method: command.method, body: sent }, { method: 'POST', body: { command: '/usage', clientMessageId: sent.clientMessageId } });
});
