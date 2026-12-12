import test from 'node:test';
import assert from 'node:assert/strict';
import React from 'react';
import { crewHarness } from './crew-harness.mjs';
import { evaluateTogether, failOnConsoleErrors, mount } from './dom-harness.mjs';

failOnConsoleErrors();
const [{ default: RoundActions, roundActionMessages }, { default: MobileConversation }] = evaluateTogether('RoundActions.jsx', '../mobile/MobileConversation.jsx');
const deferred = () => { let resolve; const promise = new Promise(yes => { resolve = yes; }); return { promise, resolve }; };
const roundOf = id => ({ messageId: id, clientMessageId: `q${id}`, turnId: `t${id}`, directMessage: true });
const seed = count => Array.from({ length: count }, (_, i) => {
  const id = i + 1, question = id % 2 === 1, turnId = question ? id : id - 1;
  return { id, role: question ? 'user' : 'assistant', content: `消息${id}`, ts: '2026-01-01T00:00:00Z', metadata: question
    ? { dm: true, clientMessageId: `q${id}`, executionTurnId: `t${id}` }
    : { turn: { version: 1, id: `t${turnId}`, durationMs: 1000, items: [] } } };
});

async function fixture(t, count = 6, historyGate) {
  const backend = { rows: seed(count), pageOverride: null, checkOverride: null, reason: null, pages: [], checks: [], posts: [] };
  const h = await crewHarness(t, { active: 'x', reply: async ({ route, url, options }) => {
    if (route === '/api/agents/status') return Response.json({ x: { state: 'idle', transport: 'local' }, y: { state: 'idle', transport: 'local' } });
    if (route === '/api/agents/y/sessions') return Response.json({ sessions: [] });
    if (route === '/api/agents/seats') return Response.json({ error: 'HTTP 404' }, { status: 404 });
    if (/^\/api\/agent\/[xy]\/history$/.test(route)) {
      if (historyGate) { const gate = historyGate; historyGate = null; return await gate; }
      const before = url.searchParams.get('before');
      const end = before ? backend.rows.findIndex(row => row.id === Number(before.slice(4))) : backend.rows.length;
      const start = Math.max(0, end - 200);
      return Response.json({ messages: backend.rows.slice(start, end), older: start > 0 ? `row:${backend.rows[start].id}` : null });
    }
    if (route === '/api/agent/x/rounds' || route === '/api/agent/y/rounds') {
      assert.ok(url.searchParams.has('from') || url.searchParams.has('messageId'), 'the real hook never requests legacy rounds');
      if (url.searchParams.has('messageId')) {
        backend.checks.push(url);
        if (backend.checkOverride) return backend.checkOverride(url);
        const id = Number(url.searchParams.get('messageId'));
        return Response.json({ round: { ...roundOf(id), after: backend.rows.filter(row => row.role === 'user' && row.id >= id).length } });
      }
      backend.pages.push(url);
      if (backend.pageOverride) { const answer = await backend.pageOverride(url); if (answer) return answer; }
      if (backend.reason) return Response.json({ rounds: [], reason: backend.reason });
      const from = Number(url.searchParams.get('from'));
      assert.equal(url.searchParams.get('limit'), '200');
      const rows = backend.rows.filter(row => row.id >= from).slice(0, 200);
      return Response.json({ rounds: rows.filter(row => row.role === 'user').map(row => roundOf(row.id)),
        next: rows.length ? backend.rows.find(row => row.id > rows.at(-1).id)?.id ?? null : null });
    }
    if (/\/rounds\/(retract|regenerate)$/.test(route)) {
      backend.posts.push(route);
      const id = JSON.parse(options.body).messageId, removed = backend.rows.filter(row => row.id >= id);
      backend.rows = backend.rows.filter(row => row.id < id);
      return Response.json({ text: removed[0].content, attachments: [], removed: { rounds: removed.filter(row => row.role === 'user').length, messageIds: removed.map(row => row.id) } });
    }
  } });
  return { h, backend, room: () => h.crew().rooms.x };
}

const hasLegacy = requests => requests.some(({ route, url }) => /\/rounds$/.test(route) && !url.search);
const paramOnly = h => {
  assert.equal(hasLegacy([{ route: '/api/agent/x/rounds', url: new URL('http://localhost/api/agent/x/rounds') }]), true);
  assert.equal(hasLegacy(h.requests), false);
};
const lastPage = backend => Number(backend.pages.at(-1).searchParams.get('from'));

for (const count of [2000, 8000]) test(`held 1000 rows page rounds equally with ${count} total rows; every refresh stays parameterized`, async t => {
  const { h, backend, room } = await fixture(t, count);
  assert.equal(backend.pages.length, 1);
  for (let i = 0; i < 4; i++) await h.call(crew => crew.readOlder('x'));
  assert.equal(room().messages.length, 1000);
  assert.equal(backend.pages.length, 15, '1+2+3+4+5 pages while acquiring the same held range');
  let before = backend.pages.length;
  await h.event({ type: 'done' }, 'x');
  assert.equal(backend.pages.length - before, 5);
  await h.activate('y'); before = backend.pages.length; await h.activate('x');
  assert.equal(backend.pages.length - before, 5, 'return to the cached window reads only its held range');
  backend.rows.push(...seed(count + 2).slice(count));
  before = backend.pages.length; await h.call(crew => crew.send('x', '刷新历史'));
  assert.equal(lastPage(backend), count + 1, 'refreshing the newest rows trims only through the existing history owner');
  assert.equal(backend.pages.length - before, 5);
  assert.equal(Number(backend.pages.at(-5).searchParams.get('from')), count - 799);
  assert.ok(room().rounds.every(round => !Object.hasOwn(round, 'after')));
  await h.call(crew => crew.changeRound('x', 'retract', count + 1));
  paramOnly(h);
});

test('cached 1000 held rows bound round reads when later history grows to 2000 or 8000 rows', async t => {
  const reads = [];
  for (const count of [2000, 8000]) await t.test(`${count} total rows`, async t => {
    const { h, backend, room } = await fixture(t, 2000);
    for (let i = 0; i < 4; i++) await h.call(crew => crew.readOlder('x'));
    assert.equal(room().messages.length, 1000);
    const heldIds = room().messages.map(row => row.id), rounds = room().rounds.map(round => round.messageId);
    await h.activate('y');
    backend.rows = seed(count);
    const before = backend.pages.length;
    await h.activate('x');
    assert.deepEqual(room().messages.map(row => row.id), heldIds, 'returning keeps the same held message identities');
    assert.deepEqual(room().rounds.map(round => round.messageId), rounds, 'every held round keeps its action');
    const requests = backend.pages.length - before;
    assert.ok(requests > 0, 'returning really rereads round pages');
    reads.push(requests);
    paramOnly(h);
  });
  assert.equal(reads[0], reads[1], 'unchanged held rows require the same reads despite later history growth');
});

test('rounds wait for held history and do not read for an empty window', async t => {
  const gate = deferred();
  const { h, backend, room } = await fixture(t, 4, gate.promise);
  assert.equal(backend.pages.length, 0);
  await h.run(() => gate.resolve(Response.json({ messages: backend.rows, older: null })));
  assert.equal(backend.pages.length, 1);
  assert.equal(room().rounds.length, 2);
  backend.rows = []; await h.call(crew => crew.send('x', '刷新空历史'));
  assert.equal(room().rounds.length, 0);
  assert.equal(backend.pages.length, 1);
  paramOnly(h);
});

test('a partially held non-private round has no button until its opener page arrives', async t => {
  const { h, backend, room } = await fixture(t, 202);
  const opener = backend.rows[1];
  opener.role = 'system'; opener.metadata = { type: 'delivery', delivery: 'group', executionTurnId: 'group' };
  backend.rows[2].metadata = { turn: { version: 1, id: 'group', durationMs: 1000, items: [] } };
  const partial = { messageId: 2, clientMessageId: null, turnId: 'group', directMessage: false };
  backend.pageOverride = () => Response.json({ rounds: [partial], next: null });
  await h.call(crew => crew.send('x', '刷新已持有的回复'));
  assert.equal(room().rounds.length, 0, 'server rounds with an unheld opener are filtered at the data owner');
  await h.call(crew => crew.readOlder('x'));
  assert.equal(room().rounds[0].messageId, 2);
  assert.equal([...roundActionMessages(room().messages, room().rounds).values()].filter(item => item.round?.messageId === 2).length, 1);
  paramOnly(h);
});

for (const boundary of ['rounds:removed', 'session', 'switch']) test(`a late multi-page result is discarded after ${boundary}`, async t => {
  const { h, backend, room } = await fixture(t, 400);
  await h.call(crew => crew.readOlder('x'));
  const stale = deferred(); let waiting = false;
  backend.pageOverride = url => {
    if (!waiting && Number(url.searchParams.get('from')) === 201) { waiting = true; return stale.promise; }
  };
  await h.event({ type: 'done' }, 'x');
  assert.equal(waiting, true);
  const fresh = deferred();
  backend.pageOverride = async () => { await fresh.promise; return Response.json({ rounds: [], reason: 'no_session' }); };
  if (boundary === 'switch') await h.activate('y');
  else await h.event(boundary === 'session' ? { type: 'session' } : { type: 'rounds:removed', messageIds: [1, 2] }, 'x');
  const before = JSON.stringify(room().rounds);
  await h.run(() => stale.resolve(Response.json({ rounds: [roundOf(9999)], next: null })));
  assert.equal(JSON.stringify(room().rounds), before, 'no earlier page or stale tail commits while the fresh read is held');
  await h.run(() => fresh.resolve());
  if (boundary === 'switch') await h.activate('x');
  assert.equal(room().rounds.length, 0, 'the fresh authoritative result replaces the old actions');
  paramOnly(h);
});

for (const reason of ['no_session', 'session_unavailable', 'retract_busy']) test(`page reason ${reason} removes all round actions`, async t => {
  const { h, backend, room } = await fixture(t);
  assert.equal(room().rounds.length, 3);
  backend.reason = reason; await h.event({ type: 'done' }, 'x');
  assert.equal(room().rounds.length, 0);
});

for (const mobile of [false, true]) test(`${mobile ? 'mobile page' : 'desktop action'} checks before dialog, locks a duplicate click and uses fresh after`, async t => {
  const { h, backend, room } = await fixture(t);
  const gate = deferred(); backend.checkOverride = () => gate.promise;
  const onAction = (action, id) => h.crew().changeRound('x', action, id);
  const props = { round: { ...roundOf(1), after: 99 }, onAction };
  const element = mobile ? React.createElement(MobileConversation, {
    crew: h.crew(), client: { key: (...parts) => parts.join(':'), revision: () => 0 }, selected: 'x', connected: true,
    draft: '', onChange() {}, onSend() {}, attachments: [], onAddFiles() {}, onRemoveAttachment() {},
  }) : React.createElement(RoundActions, props);
  const view = await mount(element); t.after(view.unmount);
  const retract = view.container.querySelector('[aria-label="撤回"]'); assert.ok(retract);
  await h.run(() => { retract.click(); retract.click(); });
  assert.equal(backend.checks.length, 1); assert.equal(room().roundPending, true);
  assert.equal(retract.disabled, true); assert.equal(document.querySelector('dialog[open]'), null);
  const id = Number(backend.checks[0].searchParams.get('messageId'));
  await h.run(() => gate.resolve(Response.json({ round: { ...roundOf(id), after: 7 } })));
  const dialog = document.querySelector('dialog[open]');
  assert.match(dialog.textContent, /共 7 轮/); assert.doesNotMatch(dialog.textContent, /共 99 轮/);
  await h.run(() => [...dialog.querySelectorAll('button')].find(node => node.textContent.trim() === '撤回').click());
  assert.deepEqual(backend.posts, ['/api/agent/x/rounds/retract']);
  assert.equal(h.crew().restoredDrafts[0].text, `消息${id}`);
  paramOnly(h);
});

test('regeneration uses the checked count, not the page shape, and keeps POST unchanged', async t => {
  const { h, backend } = await fixture(t);
  let after = 1;
  backend.checkOverride = () => Response.json({ round: { ...roundOf(5), after } });
  const view = await mount(React.createElement(RoundActions, { round: { ...roundOf(5), after: 99 }, onAction: (action, id) => h.crew().changeRound('x', action, id) })); t.after(view.unmount);
  await h.run(() => view.container.querySelector('[aria-label="重新生成"]').click());
  assert.equal(document.querySelector('dialog[open]'), null);
  assert.deepEqual(backend.posts, ['/api/agent/x/rounds/regenerate']);
  after = 3;
  await h.run(() => view.container.querySelector('[aria-label="重新生成"]').click());
  assert.match(document.querySelector('dialog[open]').textContent, /共 3 轮/);
  assert.equal(backend.posts.length, 1);
});

test('a failed single-round check shows the exact backend error, reloads pages and never confirms or posts', async t => {
  const { h, backend } = await fixture(t);
  const before = backend.pages.length;
  backend.checkOverride = () => Response.json({ error: '这一轮在旧原话档里，暂时不能撤回', code: 'archived_round' }, { status: 409 });
  const view = await mount(React.createElement(RoundActions, { round: roundOf(1), onAction: (action, id) => h.crew().changeRound('x', action, id) })); t.after(view.unmount);
  await h.run(() => view.container.querySelector('[aria-label="撤回"]').click());
  assert.equal(h.crew().notice, '这一轮在旧原话档里，暂时不能撤回');
  assert.ok(backend.pages.length > before); assert.equal(backend.posts.length, 0);
  assert.equal(document.querySelector('dialog[open]'), null);
});

for (const boundary of ['rounds:removed', 'session', 'switch']) test(`an in-flight check cannot open a dialog or POST after ${boundary}`, async t => {
  const { h, backend } = await fixture(t), gate = deferred();
  backend.checkOverride = () => gate.promise;
  const view = await mount(React.createElement(RoundActions, { round: roundOf(1), onAction: (action, id) => h.crew().changeRound('x', action, id) })); t.after(view.unmount);
  await h.run(() => view.container.querySelector('[aria-label="撤回"]').click());
  assert.equal(backend.checks.length, 1);
  if (boundary === 'switch') { await h.activate('y'); await h.activate('x'); }
  else await h.event(boundary === 'session' ? { type: 'session' } : { type: 'rounds:removed', messageIds: [5, 6] }, 'x');
  await h.run(() => gate.resolve(Response.json({ round: { ...roundOf(1), after: 3 } })));
  assert.equal(document.querySelector('dialog[open]'), null);
  assert.equal(backend.posts.length, 0);
});
