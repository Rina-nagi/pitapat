import test from 'node:test';
import assert from 'node:assert/strict';
import React from 'react';
import { failOnConsoleErrors, load, mount, text } from './dom-harness.mjs';
import { crewHarness } from './crew-harness.mjs';

failOnConsoleErrors();
const ConversationNotices = load('ConversationNotices.jsx');
const json = (value, status = 200) => Response.json(value, { status });
const deferred = () => { let resolve, reject; const promise = new Promise((yes, no) => { resolve = yes; reject = no; }); return { promise, resolve, reject }; };
const round = { messageId: 3, clientMessageId: 'u2', after: 1, turnId: 'turn-u2' };
const row = (id, role, content, metadata = {}) => ({ id, role, content, ts: new Date(Date.UTC(2026, 0, 1, 0, 0, id)).toISOString(), metadata });
const rows = [row(1, 'user', '留下的原话', { clientMessageId: 'u1' }), row(2, 'assistant', '留下的回复'), row(3, 'user', '撤回的原话', { clientMessageId: 'u2' }), row(4, 'assistant', '撤回的回复')];
const regenerated = [...rows.slice(0, 2), row(3, 'user', '新一轮原话', { clientMessageId: 'new-user' }), row(4, 'assistant', '新的回复')];
const contents = list => list.map(value => value.content);
const orders = [['list first', true], ['feed first', false]];

const pending = requestId => ({ type: 'approval', requestId, tool: 'write', title: 'Write a note', input: { path: 'note.md' }, source: 'builtin' });

// The real useCrew on the real device client (`web` is the phone page), windows one (looked at) and two. The room feed is held at mount.
// With `listFirst` false every window-list reply is also held until the feed's hello is in, the order a slow first /api/agents/status gives.
// `open` false leaves the feed held (and a held list held: `releaseList()` lets it through); `holdList()` holds every later list reply too.
// `start(fn)` sends a change and leaves it in flight; the function it returns waits for the change's own result.
// `history(rows, id)` is what that window's next history read answers; `readsOf(id)` queues answers ahead of it (`reads` is window one's).
async function harness(t, kind, listFirst, open = true) {
  let list = [round], action, listGate = listFirst ? null : deferred(), lists = 0, match;
  const history = { one: structuredClone(rows), two: structuredClone(rows) }, reads = { one: [], two: [] }, posts = [];
  const state = { one: { state: 'idle', transport: 'local' }, two: { state: 'idle', transport: 'local' } };
  const reply = async ({ route, url, options }) => {
    const method = options.method || 'GET';
    if (route === '/api/agents/status') { await listGate?.promise; lists += 1; return json(structuredClone(state)); }
    if (route === '/api/agents/seats') return json({ error: 'HTTP 404' }, 404);
    if (/^\/api\/agents\/(one|two)\/seat$/.test(route)) return json({ displayName: '样张鼠' });
    if (route === '/api/agents/two/archive' && method === 'POST') return json({ path: 'archive/two' });
    if (route === '/api/side-windows') return json({ sides: [], workspaces: [] });
    if (route === '/api/workspaces') return json({ workspaces: [] });
    if (route === '/api/orders') return json([]);
    if (route.startsWith('/api/meeting-requests')) return json({ requests: [] });
    if (/^\/api\/agent\/(one|two)\/rounds\/regenerate$/.test(route) && method === 'POST') { posts.push(route); return json(await action); }
    if (route === '/api/agent/one/rounds' && url.searchParams.has('messageId')) return json({ round });
    if (route === '/api/agent/one/rounds') return json({ rounds: list.map(({ after, ...item }) => item), next: null });
    if ((match = /^\/api\/agent\/(one|two)\/history$/.exec(route))) { const queue = reads[match[1]]; return json(queue.length ? await queue.shift() : { messages: history[match[1]], older: null }); }
    if (route === '/api/agent/two/rounds') return json({ rounds: [], next: null });
    if (/^\/api\/agents?\/(one|two)\/(sessions|todo|background-tasks)$/.test(route)) return json({ sessions: [], items: [], tasks: [] });
  };
  const h = await crewHarness(t, { active: 'one', mobile: kind === 'web', device: { capabilities: ['agent-live-feed'] }, reply, holdFeed: true });
  const texts = (id = 'one') => Array.from(h.crew().rooms[id].messages, message => message.text);
  const releaseList = () => h.run(() => listGate.resolve());
  assert.notEqual(h.crew().liveFeed, 'live', 'the room feed is held');
  assert.deepEqual(Object.keys(h.crew().agents || {}), listFirst ? ['one', 'two'] : [], listFirst ? 'the window list is in before the feed' : 'the window list is held');
  if (open) {
    await h.openFeed();
    assert.equal(h.crew().liveFeed, 'live');
    if (listGate) await releaseList();
    assert.deepEqual(Object.keys(h.crew().agents), ['one', 'two'], 'the window list is in');
    assert.deepEqual(texts(), contents(rows), 'window one shows its four saved rows');
  }
  return Object.assign(h, { reads: reads.one, readsOf: id => reads[id], state, texts, releaseList, posts: () => posts.length, lists: () => lists,
    holdList() { listGate = deferred(); return listGate; },
    history(value, id = 'one') { history[id] = value; }, rounds(value) { list = value; }, response(value) { action = value; },
    async start(fn) { let pending; await h.call(crew => { pending = fn(crew); }); return () => h.run(() => pending); },
  });
}

for (const kind of ['local', 'web']) for (const [order, listFirst] of orders) test(`${kind}, ${order}: her own regenerate echo keeps the regenerated rows already read back`, async t => {
  const h = await harness(t, kind, listFirst);
  const earlier = deferred(), response = deferred();
  h.reads.push(earlier.promise); await h.event({ type: 'session' });
  h.response(response.promise);
  const operation = await h.start(crew => crew.changeRound('one', 'regenerate', 3));
  assert.equal(h.posts(), 1, 'the change reached the backend and its answer is held');
  h.history(regenerated); h.rounds([{ ...round, clientMessageId: 'new-user' }]);
  await h.run(() => earlier.resolve({ messages: regenerated, older: null }));
  assert.deepEqual(h.texts(), contents(regenerated), 'the regenerated rows are read back before the echo');
  h.reads.push(new Promise(() => {}));
  await h.event({ type: 'rounds:removed', messageIds: [3, 4] });
  assert.deepEqual(h.texts(), contents(regenerated), 'her own echo does not erase the regenerated rows');
  await h.run(() => response.resolve({ removed: { messageIds: [3, 4] } }));
  assert.equal(await operation(), true);
  assert.deepEqual(h.texts(), contents(regenerated));
});

for (const kind of ['local', 'web']) for (const [order, listFirst] of orders) test(`${kind}, ${order}: an old chunk arriving during the request is removed once HTTP answers`, async t => {
  const h = await harness(t, kind, listFirst);
  h.state.one.state = 'busy'; await h.poll();
  assert.equal(h.crew().agents.one.state, 'busy', 'the poll brought the busy state in');
  const response = deferred(); h.response(response.promise);
  const operation = await h.start(crew => crew.changeRound('one', 'regenerate', 3));
  assert.equal(h.posts(), 1, 'the change reached the backend and its answer is held');
  await h.event({ type: 'chunk', text: '请求发出后才来的旧半截', turnId: 'old' });
  await h.event({ type: 'state', state: 'idle' });
  await h.event({ type: 'chunk', text: '新生成的回复', turnId: 'new' });
  h.history(rows.slice(0, 2)); h.rounds([]);
  await h.run(() => response.resolve({ removed: { messageIds: [3, 4] } }));
  assert.equal(await operation(), true);
  assert.deepEqual(h.texts(), ['留下的原话', '留下的回复', '新生成的回复'], 'the old chunk is gone and the new reply stays');
});

for (const kind of ['local', 'web']) test(`${kind}: a window list that arrives while the feed is down pairs nothing, so the next connection's echo is not taken as hers`, async t => {
  const h = await harness(t, kind, true);
  h.holdNextFeed(); await h.drop();
  const before = h.lists();
  await h.poll();
  assert.equal(h.crew().liveFeed, 'connecting', 'the feed is still down');
  assert.ok(h.lists() > before, 'a window list arrived while it was down');
  const response = deferred(); h.response(response.promise);
  const operation = await h.start(crew => crew.changeRound('one', 'regenerate', 3));
  assert.equal(h.posts(), 1, 'the change reached the backend and its answer is held');
  await h.reconnect({ reset: false }); await h.openFeed();
  assert.equal(h.crew().liveFeed, 'live');
  h.history(regenerated); h.rounds([{ ...round, clientMessageId: 'new-user' }]);
  await h.event({ type: 'session' });
  assert.deepEqual(h.texts(), contents(regenerated));
  h.reads.push(new Promise(() => {}));
  await h.event({ type: 'rounds:removed', messageIds: [3, 4] });
  assert.deepEqual(h.texts(), ['留下的原话', '留下的回复'], 'the echo removes the rows the way another client\'s removal does');
  await h.run(() => response.resolve({ removed: { messageIds: [3, 4] } }));
  assert.equal(await operation(), true);
});

for (const kind of ['local', 'web']) test(`${kind}: while the held feed connects it reads connecting and the page shows no not-live notice`, async t => {
  const h = await harness(t, kind, true, false);
  assert.equal(h.crew().liveFeed, 'connecting');
  const page = await mount(React.createElement(ConversationNotices, { liveFeed: h.crew().liveFeed, mobile: kind === 'web' }));
  assert.doesNotMatch(text(page.container), /不会实时更新/);
  await page.unmount();
  await h.openFeed();
  assert.equal(h.crew().liveFeed, 'live');
});

for (const kind of ['local', 'web']) test(`${kind}: a window the list drops loses its pairing, so back on the next connection her earlier change's echo is not taken as hers`, async t => {
  const h = await harness(t, kind, true);
  const response = deferred(); h.response(response.promise);
  const operation = await h.start(crew => crew.changeRound('two', 'regenerate', 3));
  assert.equal(h.posts(), 1, 'the change on window two reached the backend and its answer is held');
  const archived = h.state.two; delete h.state.two; await h.poll();
  assert.deepEqual(Object.keys(h.crew().agents), ['one'], 'another client archived window two and the list dropped it');
  h.holdNextFeed(); await h.drop(); await h.reconnect({ reset: false }); await h.openFeed();
  assert.equal(h.crew().liveFeed, 'live');
  h.state.two = archived; h.history(regenerated, 'two'); await h.poll();
  assert.deepEqual(Object.keys(h.crew().agents), ['one', 'two'], 'window two is back on the list');
  await h.activate('two');
  assert.deepEqual(h.texts('two'), contents(regenerated), 'window two shows its regenerated rows');
  h.readsOf('two').push(new Promise(() => {}));
  await h.event({ type: 'rounds:removed', messageIds: [3, 4] }, 'two');
  assert.deepEqual(h.texts('two'), ['留下的原话', '留下的回复'], 'the echo removes the rows the way another client\'s removal does');
  await h.run(() => response.resolve({ removed: { messageIds: [3, 4] } }));
  assert.equal(await operation(), true);
});

for (const kind of ['local', 'web']) test(`${kind}, list first: an approval snapshot read before the hello does not count until the one read after it`, async t => {
  const h = await harness(t, kind, true, false);
  h.state.one.approvals = [pending('request/1')]; await h.poll();
  assert.equal(h.crew().rooms.one.approvals['request/1'].title, 'Write a note', 'the snapshot read while the feed was held is in');
  const after = h.holdList();
  await h.openFeed();
  assert.equal(h.crew().liveFeed, 'live');
  assert.equal(h.crew().rooms.one.approvalsReady, false, 'the hello sets window one up again and the snapshot read before it does not count');
  await h.run(() => after.resolve());
  assert.equal(h.crew().rooms.one.approvalsReady, true, 'the snapshot read after the hello does');
});

for (const kind of ['local', 'web']) test(`${kind}, feed first: a window list arriving after the hello keeps its own approval snapshot`, async t => {
  const h = await harness(t, kind, false, false);
  h.state.one.approvals = [pending('request/1')]; h.state.two.approvals = [pending('request/2')];
  await h.openFeed();
  assert.equal(h.crew().liveFeed, 'live');
  assert.deepEqual(Object.keys(h.crew().agents || {}), [], 'the window list is still held');
  await h.releaseList();
  assert.deepEqual(Object.keys(h.crew().agents), ['one', 'two']);
  for (const [id, request] of [['one', 'request/1'], ['two', 'request/2']]) {
    assert.equal(h.crew().rooms[id].approvals[request].decision, undefined, `window ${id}'s request is pending`);
    assert.equal(h.crew().rooms[id].approvalsReady, true, `window ${id} can answer it`);
  }
  assert.equal(h.crew().approvalStream, 'one');
});

// The phone page cannot archive a window (its api v1 has no such route), so this is the desktop's way only.
test('local: archiving another window here keeps the approval snapshot window one already has on this connection', async t => {
  const h = await harness(t, 'local', true);
  h.state.one.approvals = [pending('request/1')]; await h.poll();
  assert.equal(h.crew().rooms.one.approvalsReady, true);
  const later = h.holdList(), before = h.lists();
  await h.call(crew => crew.archive('two'));
  assert.deepEqual(Object.keys(h.crew().agents), ['one'], 'window two is gone here');
  assert.equal(h.lists(), before, 'no list reply landed since');
  assert.equal(h.crew().rooms.one.approvalsReady, true, 'window one can still answer its request');
  await h.run(() => later.resolve());
});
