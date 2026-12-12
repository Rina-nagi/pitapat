import test from 'node:test';
import assert from 'node:assert/strict';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { act, evaluateTogether, failOnConsoleErrors } from './dom-harness.mjs';
import { appHarness } from './app-harness.mjs';
import { crewHarness } from './crew-harness.mjs';
import * as messages from '../src/messages.js';
import * as draftRestore from '../src/draftRestore.js';

failOnConsoleErrors();
const [{ roundActionMessages: roundEnds, roundsBusy }, { default: ChatMessage }] = evaluateTogether('RoundActions.jsx', 'Conversation.jsx');
const roundActionMessages = (...args) => new Map([...roundEnds(...args)].filter(([, end]) => end.round).map(([id, end]) => [id, end.round]));
const flush = async () => { for (let i = 0; i < 80; i++) await Promise.resolve(); };
const deferred = () => { let resolve, reject; const promise = new Promise((yes, no) => { resolve = yes; reject = no; }); return { promise, resolve, reject }; };
const round = { messageId: 3, clientMessageId: 'u2', after: 1, turnId: 'turn-u2' };
const row = (id, role, content, metadata = {}) => ({ id, role, content, ts: new Date(Date.UTC(2026, 0, 1, 0, 0, id)).toISOString(), metadata });
const rows = [row(1, 'user', '留下的原话', { clientMessageId: 'u1' }), row(2, 'assistant', '留下的回复'), row(3, 'user', '撤回的原话', { clientMessageId: 'u2' }), row(4, 'assistant', '撤回的回复')];
const view = () => messages.historyMessages(rows, 'one');

test('only server-listed user IDs get buttons at the final reply of their round', () => {
  const input = [...view().slice(0, 3), { id: 'part', role: 'assistant', phase: 'done', turnId: 'turn-u2', timelineSegment: { final: false } }, { id: 'tail', role: 'assistant', phase: 'done', turnId: 'turn-u2', timelineSegment: { final: true } }, { id: 'flow', role: 'system' }];
  assert.deepEqual([...roundActionMessages(input, [round]).keys()], ['tail']);
  assert.equal(roundActionMessages(input, [{ ...round, clientMessageId: null }]).size, 0);
  assert.equal(roundActionMessages(input, []).size, 0);
  assert.equal(roundActionMessages(input, [{ ...round, clientMessageId: 'not-present' }]).size, 0);
});
test('an interjected user line ends the previous round even when that reply is a timeline segment', () => {
  const input = [{ id: 'user', role: 'user', clientMessageId: 'u2' },
    { id: 'before', role: 'assistant', phase: 'done', turnId: 'turn-u2', timelineSegment: { sourceId: 'turn', final: false } },
    { id: 'interjection', role: 'user', clientMessageId: 'u3' },
    { id: 'after', role: 'assistant', phase: 'done', turnId: 'turn-other', timelineSegment: { sourceId: 'turn', final: true } }];
  assert.deepEqual([...roundActionMessages(input, [round]).keys()], ['before']);
  assert.equal(roundActionMessages(input, [round], 'turn').size, 0);
});
for (const phase of ['done', 'incomplete']) test(`finished ${phase} reply has buttons, elapsed time and copy; streaming and active replies have none of them`, () => {
  const reply = { id: 'reply', role: 'assistant', phase, turnId: 'turn-u2', turn: { version: 1, id: 'turn-u2', durationMs: 4000, items: [{ id: 'text', type: 'text', text: '答完' }] } };
  const input = [{ id: 'user', role: 'user', clientMessageId: 'u2' }, reply];
  const ends = (list, rounds, active) => [...roundEnds(list, rounds, active)].map(([id, { round, end }]) => [id, Boolean(round), end && { elapsed: end.turn?.durationMs, copy: end.copyText }]);
  assert.deepEqual(ends(input, [round]), [['reply', true, { elapsed: 4000, copy: '答完' }]]);
  assert.deepEqual(ends(input, [round], 'reply'), [['reply', false, null]]);
  assert.deepEqual(ends([input[0], { ...reply, phase: 'streaming' }], [round]), []);
  assert.deepEqual(ends([reply], [], 'reply'), [['reply', false, null]]);
});
const turnOf = id => ({ version: 1, id, startedAt: '2026-01-01T00:00:00.000Z', durationMs: 0, items: [] });
const buttonsBy = (list, rounds, active) => [...roundActionMessages(list, rounds, active)]
  .map(([id, owner]) => [list.find(message => message.id === id).text, owner.clientMessageId]);
const asked = { messageId: 1, clientMessageId: 's1', after: 1, turnId: 't1' };
const answered = () => ({ id: 'one', active: null, messages: messages.historyMessages([
  row(1, 'user', '她的原问', { clientMessageId: 's1' }), row(2, 'assistant', '她那轮的回答', { turn: turnOf('t1') })], 'one') });
test('queued questions each keep buttons on their own numbered answer', () => {
  const list = messages.historyMessages([row(1, 'user', '问一', { clientMessageId: 'q1' }), row(2, 'user', '问二', { clientMessageId: 'q2' }),
    row(3, 'assistant', '答一', { turn: turnOf('t1') }), row(4, 'assistant', '答二', { turn: turnOf('t2') })], 'one');
  const rounds = [{ messageId: 1, clientMessageId: 'q1', after: 2, turnId: 't1' }, { messageId: 2, clientMessageId: 'q2', after: 1, turnId: 't2' }];
  assert.deepEqual(buttonsBy(list, rounds), [['答一', 'q1'], ['答二', 'q2']]);
});
test('an interjection saved before the answer and followed up in another turn leaves buttons on the answer', () => {
  const list = messages.historyMessages([row(1, 'user', '原问', { clientMessageId: 'i1' }), row(2, 'user', '插一句', { clientMessageId: 'i2', interjection: 'delivered' }),
    row(3, 'assistant', '原来的回答', { turn: turnOf('t1') }), row(4, 'assistant', '插话跟进', { turn: turnOf('t-follow') })], 'one');
  assert.deepEqual(buttonsBy(list, [{ messageId: 1, clientMessageId: 'i1', after: 1, turnId: 't1' }]), [['原来的回答', 'i1']]);
});
test('a later relay turn stopped after a tool and no final text does not take her buttons', () => {
  let room = messages.applyAgentEvent(answered(), { type: 'tool', turnId: 't2', id: 'tool-1', name: 'Bash', phase: 'start', ts: '2026-01-01T00:01:00.000Z' });
  assert.equal(room.messages.find(message => message.id === room.active).turnId, 't2');
  room = messages.applyAgentEvent(room, { type: 'state', state: 'stopped' });
  assert.equal(room.active, null);
  assert.deepEqual(buttonsBy(room.messages, [asked], room.active), [['她那轮的回答', 's1']]);
});
test('a relay turn restored from the reconnect snapshot does not take or hide her buttons', () => {
  let room = messages.replaceTurnSnapshot(answered(), { version: 1, id: 't2', startedAt: '2026-01-01T00:01:00.000Z', durationMs: 0,
    items: [{ type: 'tool', id: 'tool-1', name: 'Bash', status: 'running', startedAt: '2026-01-01T00:01:00.000Z' }] });
  assert.equal(room.messages.find(message => message.id === room.active).turnId, 't2');
  assert.deepEqual(buttonsBy(room.messages, [asked], room.active), [['她那轮的回答', 's1']]);
  room = messages.applyAgentEvent(room, { type: 'state', state: 'stopped' });
  assert.deepEqual(buttonsBy(room.messages, [asked], room.active), [['她那轮的回答', 's1']]);
});
test('her own live turn gets buttons only after its reply lands', () => {
  let room = { id: 'one', active: null, messages: messages.historyMessages([row(1, 'user', '她的原问', { clientMessageId: 's1' })], 'one') };
  room = messages.applyAgentEvent(room, { type: 'chunk', turnId: 't1', text: '答', ts: '2026-01-01T00:01:00.000Z' });
  assert.equal(roundActionMessages(room.messages, [asked], room.active).size, 0);
  room = messages.applyAgentEvent(room, { type: 'reply', text: '她那轮的回答', turn: turnOf('t1') });
  assert.deepEqual(buttonsBy(room.messages, [asked], room.active), [['她那轮的回答', 's1']]);
});
test('labelled icons confirm with the checked count, name no count when nothing follows, and keep the existing regeneration threshold', async t => {
  const { evaluateTogether, mount, act } = await import('./dom-harness.mjs');
  const [{ default: RoundActions }] = evaluateTogether('RoundActions.jsx');
  const calls = [];
  let after = 1;
  const props = { round: { ...round, after: 99 }, onAction: async (action, id) => {
    calls.push([action, id]); return action === 'check' ? { ...round, after } : true;
  } };
  const view = await mount(React.createElement(RoundActions, props)); t.after(view.unmount);
  const icons = () => [...view.container.querySelectorAll('.round-actions button')];
  const dialog = () => document.querySelector('dialog[open]');
  const click = node => act(async () => { node.click(); await flush(); });
  const confirm = () => [...dialog().querySelectorAll('button')].find(node => node.textContent.trim() === '撤回' || node.textContent.trim() === '重新生成');
  assert.deepEqual(icons().map(node => node.getAttribute('aria-label')), ['重新生成', '撤回']);
  assert.match(icons()[0].getAttribute('aria-description'), /删除这一轮和后面的对话.*原话重新回答/);
  assert.match(icons()[1].getAttribute('aria-description'), /删除这一轮和后面的对话.*原话和附件回到输入框/);
  assert.ok(icons().every(node => !node.title && node.querySelector('svg[aria-hidden="true"]')));
  await click(icons()[0]);
  assert.deepEqual(calls, [['check', 3], ['regenerate', 3]]); assert.equal(dialog(), null);
  for (after of [0, 1, 2, 3]) {
    calls.length = 0;
    await click(icons()[1]);
    const removed = after > 1 ? `这一轮和后面共 ${after} 轮` : '这一轮';
    assert.match(dialog().textContent, new RegExp(`撤回后会删除${removed}的所有消息，不留任何备份。确定要撤回吗？这句原话和附件会回到输入框。`));
    if (after <= 1) assert.doesNotMatch(dialog().textContent, /共 \d+ 轮/);
    assert.deepEqual(calls, [['check', 3]]);
    await click([...dialog().querySelectorAll('button')].find(node => node.textContent.trim() === '取消'));
    assert.equal(dialog(), null);
    await click(icons()[1]); await click(confirm());
    assert.deepEqual(calls.at(-1), ['retract', 3]); assert.equal(dialog(), null);
    if (after > 1) {
      calls.length = 0; await click(icons()[0]);
      assert.match(dialog().textContent, new RegExp(`共 ${after} 轮`));
      assert.deepEqual(calls, [['check', 3]]); await click(confirm());
      assert.deepEqual(calls.at(-1), ['regenerate', 3]);
    }
  }
  await view.rerender(React.createElement(RoundActions, { ...props, disabled: true }));
  assert.ok(icons().every(node => node.disabled));
});
test('a confirmed retract keeps its dialog open with a spinner until the change answers', async t => {
  const { evaluateTogether, mount, act } = await import('./dom-harness.mjs');
  const [{ default: RoundActions }] = evaluateTogether('RoundActions.jsx');
  let answer;
  const onAction = (action) => action === 'check' ? Promise.resolve({ ...round, after: 2 }) : new Promise(resolve => { answer = resolve; });
  const view = await mount(React.createElement(RoundActions, { round, onAction })); t.after(view.unmount);
  const dialog = () => document.querySelector('dialog[open]');
  const button = text => [...dialog().querySelectorAll('button')].find(node => node.textContent.trim() === text);
  await act(async () => { view.container.querySelectorAll('.round-actions button')[1].click(); await flush(); });
  await act(async () => { button('撤回').click(); await flush(); });
  assert.ok(button('正在撤回…')?.disabled, 'the confirm button turns into a disabled 正在撤回… while waiting');
  assert.ok(button('正在撤回…').querySelector('.activity-mark.is-spinning'), 'the waiting button carries the spinning mark');
  assert.ok(button('取消').disabled);
  await act(async () => { dialog().dispatchEvent(new Event('cancel', { cancelable: true })); await flush(); });
  assert.ok(dialog(), 'Escape cannot close the dialog while the change is in flight');
  assert.ok([...view.container.querySelectorAll('.round-actions button')].every(node => node.disabled));
  await act(async () => { answer(true); await flush(); });
  assert.equal(dialog(), null, 'the dialog closes once the change answers');
});

test('round button binding unlocks after HTTP completion without waiting for SSE catchup', async t => {
  // Two rounds on screen: while the check for the second one is held, the first one's buttons can only be locked by the binding.
  const shown = [row(1, 'user', '留下的原话', { clientMessageId: 'u1' }), row(2, 'assistant', '留下的回复', { turn: turnOf('turn-u1') }),
    row(3, 'user', '撤回的原话', { clientMessageId: 'u2' }), row(4, 'assistant', '撤回的回复', { turn: turnOf('turn-u2') })];
  const listed = [{ messageId: 1, clientMessageId: 'u1', turnId: 'turn-u1' }, { messageId: 3, clientMessageId: 'u2', turnId: 'turn-u2' }];
  const check = deferred();
  let checks = 0;
  const h = await appHarness(t, { reply: async ({ id, route, url }) => {
    if (id !== 'local') return;
    if (route === '/api/agent/x/history') return Response.json({ messages: shown, older: null });
    if (route === '/api/agent/x/rounds' && url.searchParams.has('messageId')) { checks += 1; await check.promise; return Response.json({ round: { ...listed[1], after: 2 } }); }
    if (route === '/api/agent/x/rounds') return Response.json({ rounds: listed, next: null });
  } });
  await h.chooseWindow('local');
  const groups = () => [...h.app('local').querySelectorAll('.round-actions')].map(node => [...node.querySelectorAll('button')]);
  const states = () => groups().map(buttons => buttons.map(node => [node.getAttribute('aria-label'), node.disabled]));
  assert.deepEqual(states(), [[['重新生成', false], ['撤回', false]], [['重新生成', false], ['撤回', false]]]);
  await act(async () => groups()[1][1].click()); await h.settle();
  assert.equal(checks, 1, 'the check reached the backend and its answer is held');
  assert.deepEqual(states()[0], [['重新生成', true], ['撤回', true]], 'a change in flight locks the other round');
  // The feed drops and stays down: its retry waits on a timer that never runs here.
  t.mock.timers.enable({ apis: ['setTimeout'] });
  await act(async () => h.streams.get('local:/api/agents/events').fail('fixture drop')); await h.settle();
  assert.equal(h.app('local').textContent.includes('窗口连接断开了，正在重新连接。'), true, 'the window shows its feed is down');
  assert.deepEqual(states()[0], [['重新生成', true], ['撤回', true]]);
  await act(async () => check.resolve()); await h.settle();
  assert.ok(document.querySelector('dialog[open]'), 'the check answered and asks to confirm');
  assert.equal(h.app('local').textContent.includes('窗口连接断开了，正在重新连接。'), true, 'the feed is still down');
  assert.deepEqual(states()[0], [['重新生成', false], ['撤回', false]], 'the HTTP answer unlocks without waiting for the feed');
  await act(async () => [...document.querySelector('dialog[open]').querySelectorAll('button')].find(node => node.textContent.trim() === '取消').click()); await h.settle();
  await h.state('local', 'connecting');
  assert.ok(groups().length > 0 && groups().flat().every(node => node.disabled), 'a device that is not ready locks every round');
});
test('retracted text goes before existing drafts and attachments keep their bytes and names', async () => {
  const items = [{ agent: 'one', retracted: true, text: '原话', attachments: [{ name: '原件.txt', type: 'text/plain', data: btoa('exact original bytes') }] }];
  assert.deepEqual(draftRestore.restoreDrafts({ one: '未发草稿', two: '别窗' }, items, id => id), { one: '原话\n\n未发草稿', two: '别窗' });
  assert.deepEqual(draftRestore.restoreDrafts({}, items, id => id), { one: '原话' });
  assert.deepEqual(draftRestore.restoreDrafts({ one: '未发草稿' }, [{ agent: 'one', text: '没递到' }], id => id), { one: '未发草稿' });
  const [restored] = draftRestore.restoredAttachmentFiles(items);
  assert.equal(restored.files[0].file.name, '原件.txt'); assert.equal(await restored.files[0].file.text(), 'exact original bytes');
});
test('returned attachments go before the ones already in that window\'s draft and leave other windows alone', () => {
  assert.deepEqual(draftRestore.restoreAttachmentDrafts({ one: [{ id: 'new' }], two: [{ id: 'other' }] }, [{ agent: 'one', files: [{ id: 'back' }] }, { agent: 'three', files: [] }], id => id),
    { one: [{ id: 'back' }, { id: 'new' }], two: [{ id: 'other' }] });
});

const json = (value, status = 200) => Response.json(value, { status });
// A rejection with a status is the backend refusing; without one it is the network losing the answer.
const answer = async value => {
  try { return json(await (typeof value === 'function' ? value() : value)); }
  catch (error) { if (error.status) return json({ error: error.message, code: error.code }, error.status); throw error; }
};

// The real useCrew on the real device client, windows one (looked at) and two on one backend; only the backend's answers are written here.
// `history(rows)` / `rounds(list)` are what window one's reads answer next; `reads` / `roundReads` queue answers those reads take first (a promise holds the read).
// `response(value)` answers the next retract / regenerate: a value, a promise holding it, or a function whose rejection is the failure.
// `start(fn)` sends a change and leaves it in flight; the function it returns waits for the change's own result.
// `web` is the phone on the home backend. The room feed connects once the window list is in, the way the old suite set it up. `connect()` / `resume()` drop it and bring it back with / without a reset; `disconnect(detail)` only drops it,
// and the next `event()` brings it back. `resume(owed)` brings it back owing a replay up to seq `owed`: the frames sent while it was down, which `replay(event, seq)` then delivers. `late(event)` repeats the last numbered frame's seq, the way an old connection or a replay overlap delivers it; `replay(event, seq)` repeats a given seq.
async function harness(t, kind = 'local') {
  let history = structuredClone(rows), older = null, list = [round], action, selected = 'one', down = false;
  const reads = [], roundReads = [], state = { one: { state: 'idle', transport: 'local' }, two: { state: 'idle', transport: 'local' } };
  const reached = [];
  const reply = async ({ route, url, options }) => {
    const method = options.method || 'GET';
    reached.push({ route, url, method });
    if (route === '/api/agents/status') return json(structuredClone(state));
    if (route === '/api/agents/seats') return json({ error: 'HTTP 404' }, 404);
    if (/^\/api\/agents\/(one|two)\/seat$/.test(route)) return json({ displayName: '样张鼠' });
    if (route === '/api/side-windows') return json({ sides: [], workspaces: [] });
    if (route === '/api/workspaces') return json({ workspaces: [] });
    if (route === '/api/orders') return json([]);
    if (route.startsWith('/api/meeting-requests')) return json({ requests: [] });
    if (route === '/api/agent/one/chat' && method === 'POST') return json({ ok: true });
    if (/^\/api\/agent\/one\/rounds\/(retract|regenerate)$/.test(route) && method === 'POST') return answer(action);
    if (route === '/api/agent/one/rounds' && url.searchParams.has('messageId')) return json({ round });
    if (route === '/api/agent/one/rounds') return json(roundReads.length ? await roundReads.shift() : { rounds: list.map(({ after, ...item }) => item), next: null });
    if (route === '/api/agent/one/history') {
      if (!reads.length) return json({ messages: history, older });
      const value = await reads.shift(); older = value.older ?? null; return json(value);
    }
    if (route === '/api/agent/two/history') return json({ messages: rows, older: null });
    if (route === '/api/agent/two/rounds') return json({ rounds: [round].map(({ after, ...item }) => item), next: null });
    if (/^\/api\/agents?\/(one|two)\/(sessions|todo|background-tasks)$/.test(route)) return json({ sessions: [], items: [], tasks: [] });
  };
  const h = await crewHarness(t, { active: 'one', mobile: kind === 'web', device: { capabilities: ['agent-live-feed'] }, reply, holdFeed: true });
  assert.notEqual(h.crew().liveFeed, 'live', 'the room feed is held');
  assert.deepEqual(Object.keys(h.crew().agents), ['one', 'two'], 'the window list is in before the room feed connects');
  await h.openFeed();
  assert.equal(h.crew().liveFeed, 'live');
  const send = h.event;
  return Object.assign(h, { reads, roundReads, state,
    room: () => h.crew().rooms[selected],
    texts: () => Array.from(h.crew().rooms[selected].messages, message => message.text),
    posts: path => reached.filter(request => request.route === `/api/agent/one/${path}` && request.method === 'POST').length,
    roundListReads: () => reached.filter(request => request.route === '/api/agent/one/rounds' && request.url.searchParams.has('from')).length,
    history(value) { history = value; }, rounds(value) { list = value; }, response(value) { action = value; },
    async start(fn) { let pending; await h.call(crew => { pending = fn(crew); }); return () => h.run(() => pending); },
    async connect() { if (!down) await h.drop(); down = false; await h.reconnect({ reset: true }); },
    async resume(owed) { if (!down) await h.drop(); down = false; await h.reconnect({ reset: false, ...(owed === undefined ? {} : { seq: owed }) }); },
    async disconnect(detail) { down = true; await h.drop(detail); },
    async event(event) { if (down) await this.connect(); return send(event, selected); },
    late: event => h.frame({ ...event, windowId: selected, seq: h.sequence() }, String(h.sequence())),
    replay: (event, sequence) => h.frame({ ...event, windowId: selected, seq: sequence }, String(sequence)),
    async select(id) { selected = id; await h.activate(id); },
  });
}
for (const kind of ['local', 'web']) test(`${kind}: reconnect clears only the current window-disconnected notice and preserves a replacement notice`, async t => {
  const h = await harness(t, kind);
  await h.disconnect('连接断了');
  assert.equal(h.crew().notice, '窗口连接断开了，正在重新连接。');
  await h.connect(); assert.equal(h.crew().notice, '');
  await h.disconnect('连接又断了');
  await h.call(crew => crew.setNotice('先停下后台任务，再撤回。'));
  await h.connect(); assert.equal(h.crew().notice, '先停下后台任务，再撤回。');
});
for (const kind of ['local', 'web']) test(`${kind}: removed event drops precisely deleted rounds, invalidates old history, preserves later streaming bytes`, async t => {
  const h = await harness(t, kind);
  assert.equal(h.room().messages.length, 4);
  const stale = deferred(); h.reads.push(stale.promise);
  await h.event({ type: 'session', sessionId: 'current' });
  assert.equal(h.reads.length, 0, 'the session event read history and that read is held');
  h.history(rows.slice(0, 2)); h.rounds([]);
  const fresh = deferred(); h.reads.push(fresh.promise);
  await h.event({ type: 'rounds:removed', messageIds: [3, 4] });
  await h.event({ type: 'chunk', text: '后来开始的回复', turnId: 'new' });
  await h.run(() => stale.resolve({ messages: rows, older: null }));
  assert.equal(h.reads.length, 0, 'the removal asked for a fresh history read and that read is held');
  assert.deepEqual(h.texts(), ['留下的原话', '留下的回复', '后来开始的回复'], 'the read started before the removal was dropped');
  await h.run(() => fresh.resolve({ messages: rows.slice(0, 2), older: null }));
  assert.deepEqual(h.texts(), ['留下的原话', '留下的回复', '后来开始的回复']);
  assert.equal(h.room().messages.at(-1).phase, 'streaming');
});
for (const backgroundPlacement of ['standalone', 'opener', 'turn']) test(`retracting B keeps only its independent live completion, placement=${backgroundPlacement}`, async t => {
  const h = await harness(t);
  const independent = backgroundPlacement === 'standalone';
  const task = { taskId: `task-${backgroundPlacement}`, kind: 'pi', runId: null, sessionId: 'current', action: 'finished', status: 'completed', backgroundPlacement };
  const completed = row(5, 'system', '', { type: 'background-task', ...task });
  await h.event({ type: 'background-task', ...task, ts: completed.ts, ...(independent ? {} : { turnId: round.turnId }) });
  const live = h.room().messages.find(message => message.backgroundTask?.taskId === task.taskId);
  assert.ok(live); assert.equal(live.backgroundPlacement, backgroundPlacement);
  const latest = independent ? [...rows.slice(0, 2), completed] : rows.slice(0, 2);
  const pending = deferred(); h.reads.push(pending.promise); h.history(latest); h.rounds([]);
  h.response({ text: '撤回的原话', attachments: [], removed: { messageIds: [3, 4] } });
  assert.equal(await h.call(crew => crew.changeRound('one', 'retract', 3)), true);
  assert.equal(h.reads.length, 0, 'the retract read history again and that read is held');
  assert.equal(h.room().messages.some(message => message.id === live.id), independent);
  assert.equal(h.room().roundUnrecorded.has(live.id), !independent);
  assert.equal(h.room().messages.some(message => message.text === '撤回的回复'), false);
  await h.run(() => pending.resolve({ messages: latest, older: null }));
  const saved = h.room().messages.filter(message => message.backgroundTask?.taskId === task.taskId);
  assert.equal(saved.length, independent ? 1 : 0);
  if (independent) { assert.equal(saved[0].backgroundPlacement, 'standalone'); assert.equal(saved[0].date, completed.ts); assert.ok(saved[0].savedKey); }
  assert.deepEqual(h.texts().slice(0, 2), ['留下的原话', '留下的回复']);
});
test('removal before row IDs and rounds were read cannot leave optimistic originals or partial replies behind', async t => {
  const h = await harness(t);
  h.history(rows.slice(0, 2)); h.rounds([]); await h.event({ type: 'session' });
  await h.call(crew => crew.send('one', '还没被历史读回的原话'));
  await h.event({ type: 'chunk', text: '还没落库的半截', turnId: 'removed' });
  await h.event({ type: 'rounds:removed', messageIds: [93, 94] });
  assert.deepEqual(h.texts(), ['留下的原话', '留下的回复']);
});
for (const eventFirst of [true, false]) for (const action of ['retract', 'regenerate']) test(`${action}: HTTP success finishes without waiting for event, eventFirst=${eventFirst}`, async t => {
  const h = await harness(t);
  const response = deferred(); h.response(response.promise);
  const operation = await h.start(crew => crew.changeRound('one', action, 3));
  assert.equal(h.posts(`rounds/${action}`), 1, 'the change reached the backend and its answer is held');
  assert.equal(h.room().roundPending, true);
  assert.equal(await h.call(crew => crew.changeRound('one', action, 3)), false);
  const reply = { ok: true, text: '撤回的原话', attachments: [], removed: { rounds: 1, messageIds: [3, 4] } };
  h.history(rows.slice(0, 2)); h.rounds([]);
  const event = { type: 'rounds:removed', messageIds: [3, 4] };
  let removalSequence;
  if (eventFirst) { await h.event(event); removalSequence = h.sequence(); assert.equal(h.room().roundPending, true); assert.equal(h.crew().restoredDrafts.length, 0); }
  await h.run(() => response.resolve(reply)); await operation();
  assert.equal(h.room().roundPending, false);
  assert.deepEqual(h.texts(), ['留下的原话', '留下的回复']);
  assert.equal(h.crew().restoredDrafts.length, action === 'retract' ? 1 : 0);
  if (!eventFirst) {
    await h.event(event); removalSequence = h.sequence();
    assert.deepEqual(h.texts(), ['留下的原话', '留下的回复'], 'the removal arriving after the answer takes nothing more');
    assert.equal(h.crew().restoredDrafts.length, action === 'retract' ? 1 : 0, 'the removal arriving after the answer restores nothing again');
  }
  await h.event({ type: 'chunk', text: '后来开始的回复', turnId: 'new' });
  await h.replay(event, removalSequence);
  assert.deepEqual(h.texts(), ['留下的原话', '留下的回复', '后来开始的回复']);
  assert.equal(h.room().messages.at(-1).phase, 'streaming');
  assert.equal(h.crew().restoredDrafts.length, action === 'retract' ? 1 : 0);
  assert.equal(h.posts(`rounds/${action}`), 1);
});
test('switching windows before HTTP success restores only the initiating draft without an SSE event', async t => {
  const h = await harness(t);
  const response = deferred(); h.response(response.promise);
  const operation = await h.start(crew => crew.changeRound('one', 'retract', 3));
  assert.equal(h.posts('rounds/retract'), 1, 'the change reached the backend and its answer is held');
  await h.select('two'); const other = JSON.stringify(h.room().messages);
  h.history(rows.slice(0, 2)); h.rounds([]);
  await h.run(() => response.resolve({ text: '撤回的原话', attachments: [], removed: { messageIds: [3, 4] } }));
  assert.equal(await operation(), true);
  assert.deepEqual(h.crew().restoredDrafts.map(draft => draft.agent), ['one'], 'only the window the retract started from gets its words back');
  await h.select('one'); assert.equal(h.crew().rooms.one.roundPending, false);
  await h.select('two'); assert.equal(JSON.stringify(h.room().messages), other);
});
test('HTTP deletion clears only pre-request unrecorded replies and preserves an already started regeneration', async t => {
  const h = await harness(t);
  await h.event({ type: 'chunk', text: '旧的半截', turnId: 'old' });
  const response = deferred(); h.response(response.promise);
  const operation = await h.start(crew => crew.changeRound('one', 'regenerate', 3));
  assert.equal(h.posts('rounds/regenerate'), 1, 'the change reached the backend and its answer is held');
  await h.event({ type: 'state', state: 'idle' });
  await h.event({ type: 'chunk', text: '新的半截', turnId: 'new' });
  h.history(rows.slice(0, 2)); h.rounds([]);
  await h.run(() => response.resolve({ removed: { messageIds: [3, 4] } }));
  await operation();
  assert.deepEqual(h.texts(), ['留下的原话', '留下的回复', '新的半截']);
  assert.equal(h.room().messages.at(-1).phase, 'streaming');
});
test('the old first chunk arriving during the request is removed without erasing the new regenerated reply', async t => {
  const h = await harness(t);
  h.state.one.state = 'busy'; await h.poll();
  assert.equal(h.crew().agents.one.state, 'busy', 'the poll brought the busy state in');
  const response = deferred(); h.response(response.promise);
  const operation = await h.start(crew => crew.changeRound('one', 'regenerate', 3));
  assert.equal(h.posts('rounds/regenerate'), 1, 'the change reached the backend and its answer is held');
  await h.event({ type: 'chunk', text: '请求发出后才来的旧半截', turnId: 'old' });
  await h.event({ type: 'state', state: 'idle' });
  await h.event({ type: 'chunk', text: '新生成的回复', turnId: 'new' });
  h.history(rows.slice(0, 2)); h.rounds([]);
  await h.run(() => response.resolve({ removed: { messageIds: [3, 4] } }));
  await operation();
  assert.deepEqual(h.texts(), ['留下的原话', '留下的回复', '新生成的回复']);
});
test('lost HTTP response refreshes authoritative history and rounds, unlocks and never resends', async t => {
  const h = await harness(t);
  assert.equal(h.room().rounds.length, 1);
  const response = deferred(); h.response(response.promise);
  const operation = await h.start(crew => crew.changeRound('one', 'retract', 3));
  assert.equal(h.posts('rounds/retract'), 1, 'the change reached the backend and its answer is held');
  h.history(rows.slice(0, 2)); h.rounds([]);
  const reread = deferred(); h.reads.push(reread.promise);
  await h.run(() => response.reject(new Error('连接断了，请确认当前对话。')));
  assert.equal(await operation(), false);
  assert.equal(h.reads.length, 0, 'the failure read history again and that read is held');
  assert.equal(h.room().rounds.length, 0, 'the rounds were read again on their own');
  assert.equal(h.room().roundPending, false); assert.equal(h.crew().restoredDrafts.length, 0);
  assert.equal(h.crew().notice, '连接断了，请确认当前对话。');
  await h.run(() => reread.resolve({ messages: rows.slice(0, 2), older: null }));
  assert.deepEqual(h.texts(), ['留下的原话', '留下的回复']);
  assert.equal(h.posts('rounds/retract'), 1);
});
for (const status of [409, 500]) test(`${status} preserves conversation and drafts, displays backend's exact words`, async t => {
  const h = await harness(t);
  const before = JSON.stringify(h.room().messages);
  h.response(() => Promise.reject(Object.assign(new Error('先停下后台任务，再撤回。'), { status, code: 'background_active' })));
  assert.equal(await h.call(crew => crew.changeRound('one', 'retract', 3)), false);
  assert.equal(JSON.stringify(h.room().messages), before); assert.equal(h.crew().restoredDrafts.length, 0);
  assert.equal(h.crew().notice, '先停下后台任务，再撤回。'); assert.equal(h.room().roundPending, false);
});
test('rounds refresh on completion, compaction and session events and reject an older GET', async t => {
  const h = await harness(t);
  const stale = deferred(); h.roundReads.push(stale.promise);
  await h.event({ type: 'done' });
  assert.equal(h.roundReads.length, 0, 'the completion read the rounds and that read is held');
  h.rounds([]); await h.event({ type: 'compaction', phase: 'done' });
  await h.run(() => stale.resolve({ rounds: [round], next: null })); assert.equal(h.room().rounds.length, 0);
  for (const event of [{ type: 'error', message: '停住' }, { type: 'state', state: 'stopped' }, { type: 'session' }]) {
    const before = h.roundListReads();
    await h.event(event); await h.tick(250);
    assert.ok(h.roundListReads() > before);
  }
});
for (const kind of ['local', 'web']) test(`${kind}: another client can remove a reused round after the local echo was consumed`, async t => {
  const h = await harness(t, kind);
  const response = deferred(); h.response(response.promise);
  const operation = await h.start(crew => crew.changeRound('one', 'regenerate', 3));
  assert.equal(h.posts('rounds/regenerate'), 1, 'the change reached the backend and its answer is held');
  h.history(rows.slice(0, 2)); h.rounds([]);
  await h.event({ type: 'rounds:removed', messageIds: [3, 4] });
  const sooner = [...rows.slice(0, 2), row(3, 'user', '回包还在等时的新一轮', { clientMessageId: 'sooner-user' })];
  h.history(sooner); h.rounds([{ ...round, clientMessageId: 'sooner-user' }]);
  await h.event({ type: 'session' });
  assert.deepEqual(h.texts(), sooner.map(row => row.content));
  h.history(rows.slice(0, 2)); h.rounds([]);
  const reread = deferred(); h.reads.push(reread.promise);
  await h.event({ type: 'rounds:removed', messageIds: [3, 4] });
  assert.equal(h.reads.length, 0, 'that removal read history again and that read is held');
  assert.deepEqual(h.texts(), ['留下的原话', '留下的回复'], 'the echo was used up, so a removal while the answer is held is another client\'s');
  await h.run(() => reread.resolve({ messages: rows.slice(0, 2), older: null }));
  await h.run(() => response.resolve({ removed: { messageIds: [3, 4] } }));
  assert.equal(await operation(), true);
  const regenerated = [...rows.slice(0, 2), row(3, 'user', '新一轮原话', { clientMessageId: 'new-user' })];
  h.history(regenerated); h.rounds([{ ...round, clientMessageId: 'new-user' }]);
  await h.event({ type: 'session' });
  await h.event({ type: 'chunk', text: '新轮完成但尚未读回的回复', turnId: 'new' });
  await h.event({ type: 'reply', text: '新轮完成但尚未读回的回复', turnId: 'new' });
  assert.equal(h.room().messages.at(-1).phase, 'done');
  assert.equal(h.room().messages.at(-1).savedKey, undefined);
  h.history(rows.slice(0, 2)); h.rounds([]);
  await h.event({ type: 'rounds:removed', messageIds: [3, 4] });
  assert.deepEqual(h.texts(), ['留下的原话', '留下的回复']);
});
for (const kind of ['local', 'web']) test(`${kind}: own echo after regenerated history cannot erase new rows before HTTP returns`, async t => {
  const h = await harness(t, kind);
  const response = deferred(), earlier = deferred(), latest = deferred();
  h.reads.push(earlier.promise); await h.event({ type: 'session' });
  assert.equal(h.reads.length, 0, 'the session event read history and that read is held');
  h.response(response.promise);
  const operation = await h.start(crew => crew.changeRound('one', 'regenerate', 3));
  assert.equal(h.posts('rounds/regenerate'), 1, 'the change reached the backend and its answer is held');
  const regenerated = [...rows.slice(0, 2), row(3, 'user', '新一轮原话', { clientMessageId: 'new-user' }), row(4, 'assistant', '新的回复')];
  h.history(regenerated); h.rounds([{ ...round, clientMessageId: 'new-user' }]);
  await h.run(() => earlier.resolve({ messages: regenerated, older: null }));
  assert.deepEqual(h.texts(), regenerated.map(row => row.content));
  h.reads.push(latest.promise);
  await h.event({ type: 'rounds:removed', messageIds: [3, 4] });
  assert.equal(h.room().roundPending, true);
  assert.deepEqual(h.texts(), regenerated.map(row => row.content));
  await h.run(() => response.resolve({ removed: { messageIds: [3, 4] } })); assert.equal(await operation(), true);
  assert.deepEqual(h.texts(), regenerated.map(row => row.content));
});
for (const kind of ['local', 'web']) for (const boundary of ['HTTP without echo', 'disconnect', 'replacement', 'failure']) test(`${kind}: ${boundary} expires pairing before another client removes a reused round`, async t => {
  const h = await harness(t, kind);
  const response = deferred(), reply = { removed: { messageIds: [3, 4] } };
  h.response(response.promise);
  const operation = await h.start(crew => crew.changeRound('one', 'regenerate', 3));
  assert.equal(h.posts('rounds/regenerate'), 1, 'the change reached the backend and its answer is held');
  h.history(rows.slice(0, 2)); h.rounds([]);
  if (boundary === 'HTTP without echo') { await h.run(() => response.resolve(reply)); assert.equal(await operation(), true); }
  else if (boundary === 'failure') { await h.run(() => response.reject(Object.assign(new Error('409这轮已变'), { status: 409 }))); assert.equal(await operation(), false); }
  else if (boundary === 'disconnect') { await h.disconnect(); await h.resume(); }
  else await h.connect();
  const regenerated = [...rows.slice(0, 2), row(3, 'user', '下一轮同号原话', { clientMessageId: 'new-user' })];
  h.history(regenerated); h.rounds([{ ...round, clientMessageId: 'new-user' }]);
  await h.event({ type: 'session' });
  await h.event({ type: 'reply', text: '新轮已完成、尚未入历史的回复', turnId: 'new' });
  assert.equal(h.room().messages.at(-1).phase, 'done');
  assert.equal(h.room().messages.at(-1).savedKey, undefined);
  h.history(rows.slice(0, 2)); h.rounds([]);
  await h.event({ type: 'rounds:removed', messageIds: [3, 4] });
  assert.deepEqual(h.texts(), ['留下的原话', '留下的回复']);
  await h.run(() => response.resolve(reply)); await operation();
});
for (const kind of ['local', 'web']) for (const eventFirst of [false, true]) test(`${kind}: reused row IDs before regeneration HTTP survive deletion and paging; eventFirst=${eventFirst}`, async t => {
  const h = await harness(t, kind);
  const response = deferred(); h.response(response.promise);
  const operation = await h.start(crew => crew.changeRound('one', 'regenerate', 3));
  assert.equal(h.posts('rounds/regenerate'), 1, 'the change reached the backend and its answer is held');
  h.history(rows.slice(0, 2)); h.rounds([]);
  if (eventFirst) await h.event({ type: 'rounds:removed', messageIds: [3, 4] });
  const regenerated = [...rows.slice(0, 2), row(3, 'user', '撤回的原话'), row(4, 'assistant', '重新生成的新回复')];
  h.history(regenerated); h.rounds([{ ...round, clientMessageId: undefined }]);
  h.reads.push({ messages: regenerated, older: 'before-one' }); await h.connect();
  assert.equal(h.reads.length, 0, 'the reset read history');
  const texts = regenerated.map(row => row.content);
  assert.deepEqual(h.texts(), texts);
  const reread = deferred(); h.reads.push(reread.promise);
  await h.run(() => response.resolve({ removed: { messageIds: [3, 4] } })); assert.equal(await operation(), true);
  assert.equal(h.reads.length, 0, 'the HTTP success read history again and that read is held');
  assert.equal(h.room().roundPending, false);
  assert.deepEqual(h.texts(), texts);
  assert.equal(h.room().messages.find(message => message.rowId === 3).clientMessageId, undefined);
  assert.equal(h.crew().restoredDrafts.length, 0);
  await h.run(() => reread.resolve({ messages: regenerated, older: 'before-one' }));
  assert.deepEqual(h.texts(), texts);
  const latest = deferred(); h.reads.push(latest.promise); await h.connect();
  assert.equal(h.reads.length, 0, 'the reset read history and that read is held');
  h.reads.push({ messages: [row(0, 'user', '更早的一句', { clientMessageId: 'earlier' })], older: null });
  await h.call(crew => crew.readOlder('one'));
  assert.deepEqual(h.texts(), ['更早的一句', ...texts]);
  await h.run(() => latest.resolve({ messages: regenerated, older: 'before-one' }));
  assert.deepEqual(h.texts(), ['更早的一句', ...texts]);
  h.history(rows.slice(0, 2)); h.rounds([]);
  h.response({ text: '撤回的原话', attachments: [], removed: { messageIds: [3, 4] } });
  const afterRetract = deferred(); h.reads.push(afterRetract.promise);
  assert.equal(await h.call(crew => crew.changeRound('one', 'retract', 3)), true);
  assert.equal(h.reads.length, 0, 'the retract read history again and that read is held');
  assert.deepEqual(h.texts(), ['更早的一句', '留下的原话', '留下的回复']);
  assert.equal(h.crew().restoredDrafts.length, 1);
  await h.run(() => afterRetract.resolve({ messages: rows.slice(0, 2), older: 'before-one' }));
  assert.deepEqual(h.texts(), ['更早的一句', '留下的原话', '留下的回复']);
});
for (const kind of ['local', 'web']) test(`${kind}: deletion catches up after HTTP success and drops late old chunks`, async t => {
  const h = await harness(t, kind);
  h.state.one.state = 'busy'; await h.poll();
  assert.equal(h.crew().agents.one.state, 'busy', 'the poll brought the busy state in');
  const response = deferred(); h.response(response.promise);
  const operation = await h.start(crew => crew.changeRound('one', 'retract', 3));
  assert.equal(h.posts('rounds/retract'), 1, 'the change reached the backend and its answer is held');
  h.history(rows.slice(0, 2)); h.rounds([]);
  await h.run(() => response.resolve({ text: '撤回的原话', attachments: [], removed: { messageIds: [3, 4] } }));
  assert.equal(await operation(), true);
  assert.equal(h.room().roundPending, false); assert.equal(h.crew().restoredDrafts.length, 1);
  await h.late({ type: 'chunk', text: '200之后才收到的旧半截', turnId: 'old' });
  assert.deepEqual(h.texts(), ['留下的原话', '留下的回复'], 'the late old chunk never shows');
  await h.late({ type: 'state', state: 'idle' });
  await h.late({ type: 'rounds:removed', messageIds: [3, 4] });
  assert.deepEqual(h.texts(), ['留下的原话', '留下的回复']);
  await h.connect();
  assert.equal(h.room().roundPending, false);
  await h.event({ type: 'chunk', text: '新的回复', turnId: 'new' });
  assert.deepEqual(h.texts(), ['留下的原话', '留下的回复', '新的回复']);
  assert.equal(h.crew().restoredDrafts.length, 1);
});
for (const kind of ['local', 'web']) test(`${kind}: a resume keeps the new turn that arrived before regeneration HTTP success`, async t => {
  const h = await harness(t, kind);
  await h.event({ type: 'chunk', text: '旧的半截', turnId: 'old' });
  const response = deferred(); h.response(response.promise);
  const operation = await h.start(crew => crew.changeRound('one', 'regenerate', 3));
  assert.equal(h.posts('rounds/regenerate'), 1, 'the change reached the backend and its answer is held');
  await h.disconnect();
  const missed = [{ type: 'state', state: 'idle' }, { type: 'rounds:removed', messageIds: [3, 4] },
    { type: 'chunk', text: '新的第一段', turnId: 'new' }, { type: 'chunk', text: '和第二段', turnId: 'new' }];
  const from = h.sequence();
  h.history(rows.slice(0, 2)); h.rounds([]);
  await h.resume(from + missed.length);
  for (const [index, event] of missed.entries()) await h.replay(event, from + index + 1);
  assert.deepEqual(h.texts(), ['留下的原话', '留下的回复', '新的第一段和第二段'], 'the replay took the old round and brought the new turn');
  await h.run(() => response.resolve({ removed: { messageIds: [3, 4] } })); assert.equal(await operation(), true);
  assert.equal(h.room().roundPending, false); assert.equal(h.crew().restoredDrafts.length, 0);
  assert.deepEqual(h.texts(), ['留下的原话', '留下的回复', '新的第一段和第二段'], 'the answer after the replay keeps the new turn');
  await h.late({ type: 'chunk', text: '旧连接晚来的字', turnId: 'old' });
  await h.late({ type: 'state', state: 'idle' });
  await h.resume();
  await h.event({ type: 'chunk', text: '再接第三段', turnId: 'new' });
  assert.deepEqual(h.texts(), ['留下的原话', '留下的回复', '新的第一段和第二段再接第三段']);
  assert.equal(h.room().messages.at(-1).phase, 'streaming');
  assert.equal(h.posts('rounds/regenerate'), 1);
});
for (const kind of ['local', 'web']) test(`${kind}: event-only removal drops late old chunks and keeps the later reply`, async t => {
  const h = await harness(t, kind);
  await h.event({ type: 'chunk', text: '旧的半截', turnId: 'old' });
  h.history(rows.slice(0, 2)); h.rounds([]);
  await h.event({ type: 'rounds:removed', messageIds: [3, 4] });
  await h.late({ type: 'chunk', text: '旧连接又迟到的字', turnId: 'old' });
  await h.late({ type: 'state', state: 'idle' });
  await h.event({ type: 'chunk', text: '后来开始的回复', turnId: 'new' });
  assert.deepEqual(h.texts(), ['留下的原话', '留下的回复', '后来开始的回复']);
  assert.equal(h.posts('rounds/retract') + h.posts('rounds/regenerate'), 0);
});
test('click identity uses savedKey for recorded rows and stable client/turn identity only before persistence', () => {
  const original = messages.fromHistory(rows[2], 'one');
  const later = messages.fromHistory({ ...rows[2], ts: '2026-11-16T00:00:05Z' }, 'one');
  assert.equal(messages.roundMessageMatches(later, [original]), false);
  assert.equal(messages.roundMessageMatches({ ...original, id: 'different-render-id' }, [original]), true);
  assert.equal(messages.roundMessageMatches(original, [{ id: 'optimistic', clientMessageId: 'u2' }]), true);
  assert.equal(messages.roundMessageMatches(messages.fromHistory(row(3, 'user', '撤回的原话'), 'one'), [{ id: 'optimistic', clientMessageId: 'u2' }]), false);
  assert.equal(messages.roundMessageMatches({ id: 'persisted', turnId: 'old-turn' }, [{ id: 'live', turnId: 'old-turn' }]), true);
  assert.equal(messages.roundMessageMatches({ id: 'live', turnId: 'new-turn' }, [{ id: 'live', turnId: 'old-turn' }]), false);
});
test('a covered removal event cannot erase a newer snapshot active reply', () => {
  const base = { messages: [{ rowId: 3, role: 'user', clientMessageId: 'u2' }, { id: 'new', role: 'assistant', text: '快照已到新轮', phase: 'streaming' }], rounds: [round], active: 'new' };
  const result = messages.removeRoundMessages(base, [3, 4], true, null);
  assert.deepEqual(result.messages, [base.messages[1]]); assert.equal(result.active, 'new');
});


test('the buttons follow her round number, so a reply from another turn cannot take them', () => {
  // 走生产的摊平：库里她那句和别人的轮各自的 turn 编号，摊出来就是消息上的 turnId；
  // 后端给的那一轮（list 的形状）带着同一个编号。
  const turn = id => ({ version: 1, id, startedAt: '2026-01-01T00:00:01.000Z', durationMs: 0, incomplete: false, items: [] });
  const hers = () => messages.historyMessages([
    row(1, 'user', '她那句', { clientMessageId: 'u2' }),
    row(2, 'assistant', '她的回答', { turn: turn('turn-u2') }),
  ], 'one');
  const relayed = (text = '递话的回话') => messages.historyMessages([
    row(1, 'user', '副窗递话', { caller: 'main-window-message' }),
    row(2, 'assistant', text, { turn: turn('turn-relay') }),
  ], 'one').at(-1);
  const listed = [{ messageId: 1, clientMessageId: 'u2', turnId: 'turn-u2', after: 1 }];
  const herLine = hers()[0];
  const herAnswer = hers()[1];
  for (const input of [
    [herLine, herAnswer, relayed()],
    [herLine, relayed(), herAnswer],
    [herLine, relayed(), herAnswer, relayed('')],
  ]) {
    const actions = roundActionMessages(input, listed);
    assert.deepEqual([...actions.keys()], [herAnswer.id], '按钮落在她自己那一轮编号的回复上');
  }
  assert.equal(roundActionMessages([herLine, relayed()], listed).size, 0, '这一轮没有同编号的回复就不放');
  assert.equal(roundActionMessages([herLine, herAnswer], [{ ...listed[0], turnId: null }]).size, 0, '编号是 null 的一轮不放');
  assert.equal(roundActionMessages([herLine, herAnswer], [{ ...listed[0], turnId: 'turn-gone' }]).size, 0, '对不上就不放');
  assert.equal(roundActionMessages([herLine, herAnswer], listed, herAnswer.id).size, 0, '她自己那条还在出字也不放');
});

test('after a reconnect the snapshot reply carries its own turn id, so her buttons stay put', () => {
  const room = { id: 'one', active: null, messages: [
    { id: 'her-line', role: 'user', clientMessageId: 'u2' },
    { id: 'her-answer', role: 'assistant', phase: 'done', turnId: 'turn-u2', text: '她的回答' },
  ] };
  const reconnected = messages.replaceTurnSnapshot(room, {
    version: 1, id: 'turn-relay', startedAt: '2026-01-01T00:00:02.000Z', durationMs: 0, incomplete: false,
    items: [{ type: 'tool', id: 'tool-1', name: 'read', status: 'done', startedAt: '2026-01-01T00:00:02.000Z', endedAt: '2026-01-01T00:00:03.000Z' }],
  });
  const snapshotReply = reconnected.messages.at(-1);
  assert.equal(snapshotReply.turnId, 'turn-relay', '快照那条带着自己这一轮的编号');
  const settled = messages.finishTurn(reconnected, 'incomplete', true);
  const actions = roundActionMessages(settled.messages, [{ clientMessageId: 'u2', messageId: 'her-line', after: 1, turnId: 'turn-u2' }]);
  assert.deepEqual([...actions.keys()], ['her-answer'], '按钮还在她那轮编号的回复上');
});

test('a no-reply round uses its numbered opener, and a non-private reply owns only its own key', () => {
  const input = messages.historyMessages([
    row(1, 'user', '她那句', { clientMessageId: 'hers', executionTurnId: 'private' }),
    row(2, 'system', '收到一条群消息', { type: 'delivery', delivery: 'group', executionTurnId: 'group' }),
  ], 'one');
  const rounds = [{ messageId: 1, clientMessageId: 'hers', turnId: 'private', after: 2, directMessage: true },
    { messageId: 2, clientMessageId: null, turnId: 'group', after: 1, directMessage: false }];
  assert.deepEqual([...roundActionMessages(input, rounds).keys()], input.map(message => message.id));
  const reply = { id: 'group-reply', role: 'assistant', phase: 'done', turnId: 'group', text: '群消息的回答' };
  assert.deepEqual([...roundActionMessages([...input, reply], rounds).keys()], [input[0].id, reply.id]);
  assert.deepEqual([...roundActionMessages([...input, { ...reply, phase: 'streaming' }], rounds).keys()], [input[0].id]);
  assert.deepEqual([...roundActionMessages([...input, reply], rounds, reply.id).keys()], [input[0].id]);
});

test('while the window is still waiting on her newest round, no button hangs on her line until the reply lands', () => {
  const input = messages.historyMessages([
    row(1, 'system', '收到一条群消息', { type: 'delivery', delivery: 'group', executionTurnId: 'group' }),
    row(2, 'user', '她那句', { clientMessageId: 'hers', executionTurnId: 'private' }),
  ], 'one');
  const rounds = [{ messageId: 1, clientMessageId: null, turnId: 'group', after: 2, directMessage: false },
    { messageId: 2, clientMessageId: 'hers', turnId: 'private', after: 1, directMessage: true }];
  assert.deepEqual([...roundActionMessages(input, rounds, null, true).keys()], [input[0].id]);
  assert.deepEqual([...roundActionMessages(input, rounds, null, false).keys()], input.map(message => message.id));
  const reply = { id: 'her-reply', role: 'assistant', phase: 'done', turnId: 'private', text: '她那轮的回答' };
  assert.deepEqual([...roundActionMessages([...input, reply], rounds, null, true).keys()], [input[0].id, reply.id]);
});

test('a woken round shows no button while the model is still being reached, then hangs its turn end and buttons under the round\'s last line', () => {
  const rounds = [{ messageId: 1, clientMessageId: null, turnId: 'group', after: 1, directMessage: false }];
  let room = { id: 'one', active: null, state: 'idle', approvals: {}, activity: { id: 'wake', phase: 'waiting_model', endedAt: null },
    messages: messages.historyMessages([row(1, 'system', '收到一条群消息', { type: 'delivery', delivery: 'group', executionTurnId: 'group' })], 'one') };
  assert.deepEqual([...roundActionMessages(room.messages, rounds, room.active, roundsBusy(room, 'idle')).keys()], []);
  assert.deepEqual([...roundActionMessages(room.messages, rounds, room.active, roundsBusy({ ...room, disconnected: true }, 'offline')).keys()], [room.messages[0].id]);
  const turn = { id: 'group', startedAt: '2026-01-01T00:00:02Z', durationMs: 4000, items: [{ id: 'text', type: 'text', text: '群里回过了', startedAt: '2026-01-01T00:00:03Z' }] };
  room = { ...room, activity: { ...room.activity, endedAt: 1 }, messages: [...room.messages, { id: 'reply', role: 'assistant', phase: 'done', turnId: 'group', text: '群里回过了', turn }] };
  room = messages.applyAgentEvent(room, { type: 'flow', turn: false, turnId: 'group', showInConversation: true, kind: 'progress', text: '这句回在群里了', ts: '2026-01-01T00:00:09Z' });
  const closing = room.messages.at(-1);
  const ends = roundEnds(room.messages, rounds, room.active, roundsBusy(room, 'idle'));
  assert.deepEqual([...roundActionMessages(room.messages, rounds, room.active, roundsBusy(room, 'idle')).keys()], [closing.id]);
  const html = renderToStaticMarkup(React.createElement(React.Fragment, null, room.messages.map(message => React.createElement(ChatMessage, { key: message.id, message, roundAction: ends.get(message.id), onRoundAction() {} }))));
  assert.equal(html.split('class="turn-total"').length - 1, 1);
  const order = ['群里回过了', '这句回在群里了', 'class="turn-total"', 'aria-label="撤回"'].map(mark => html.lastIndexOf(mark));
  assert.deepEqual(order, [...order].sort((a, b) => a - b), 'the turn end and retract sit under the closing line');
});

test('a pre-text refusal puts the non-private action on the finished error footer', () => {
  const list = messages.historyMessages([row(2, 'system', '收到一条群消息', {
    type: 'delivery', delivery: 'group', executionTurnId: 'group',
  })], 'one');
  let room = { id: 'one', active: null, messages: list };
  room = messages.applyAgentEvent(room, { type: 'flow', turn: true, turnId: 'group', id: 'refusal', kind: 'error', text: 'content_filter' });
  room = messages.applyAgentEvent(room, { type: 'error' });
  const error = room.messages.at(-1);
  assert.equal(error.turnId, 'group');
  assert.equal(error.phase, 'incomplete');
  const candidate = { messageId: 2, clientMessageId: null, turnId: 'group', after: 1, directMessage: false };
  const actualReply = { ...error, text: '写出了一部分回答' };
  assert.deepEqual([...roundActionMessages([...list, actualReply], [candidate]).keys()], [error.id], 'control: actual partial text remains a reply');
  assert.deepEqual([...roundActionMessages(room.messages, [candidate]).keys()], [error.id], 'the finished error footer owns the action instead of the opener');
  assert.deepEqual([...roundActionMessages(list, [candidate]).keys()], [list[0].id], 'after reopening without the live placeholder the opener owns the action');
  for (const reply of [
    { ...error, turn: undefined },
    { ...error, timelineSegment: { final: false } },
    { ...error, mainWindowReply: {}, turn: { ...error.turn, durationMs: undefined } },
  ]) assert.deepEqual([...roundActionMessages([...list, reply], [candidate]).keys()], [list[0].id], 'a row without a visible footer cannot take the action');
  assert.equal(roundActionMessages([...list, { ...error, phase: 'streaming' }], [candidate], error.id, true).size, 0, 'the active streaming placeholder has no action');
  assert.equal(roundActionMessages(room.messages, [candidate], error.id).size, 0, 'a still-active placeholder has no action');
  const process = { ...error, id: 'last-process', turn: { ...error.turn, items: [{ type: 'tool', id: 'read', name: 'read', status: 'done' }] } };
  assert.deepEqual([...roundActionMessages([...room.messages, process], [candidate]).keys()], [process.id], 'the last process-only footer owns the action');
});

test('a non-private round has only retract and neither description nor confirmation promises input restoration', async t => {
  const { evaluateTogether, mount, act } = await import('./dom-harness.mjs');
  const [{ default: RoundActions }] = evaluateTogether('RoundActions.jsx');
  const calls = [], candidate = { ...round, directMessage: false };
  const view = await mount(React.createElement(RoundActions, { round: candidate, onAction: async (...args) => { calls.push(args); return candidate; } })); t.after(view.unmount);
  const buttons = [...view.container.querySelectorAll('button')];
  assert.deepEqual(buttons.map(node => node.getAttribute('aria-label')), ['撤回']);
  assert.doesNotMatch(buttons[0].getAttribute('aria-description'), /输入框/);
  await act(async () => { buttons[0].click(); await flush(); });
  const dialog = document.querySelector('dialog[open]');
  assert.doesNotMatch(dialog.textContent, /输入框/);
  await act(async () => { [...dialog.querySelectorAll('button')].find(node => node.textContent.trim() === '撤回').click(); });
  assert.deepEqual(calls, [['check', 3], ['retract', 3]]);
});

test('a non-private HTTP retract never restores text or attachments to drafts', async t => {
  const h = await harness(t);
  h.rounds([{ ...round, directMessage: false, clientMessageId: null }]);
  await h.event({ type: 'state', state: 'idle' });
  assert.equal(h.room().rounds[0].directMessage, false);
  h.response({ text: '不能回填的后台原文', attachments: [{ name: 'not-her-file.txt', type: 'text/plain', data: btoa('fixture') }], removed: { messageIds: [3, 4] } });
  assert.equal(await h.call(crew => crew.changeRound('one', 'retract', 3)), true);
  assert.equal(h.crew().restoredDrafts.length, 0, 'a withdrawn non-private round puts nothing into the input');
});

test('removal recognizes a live non-private opener and its reply without client message ids', () => {
  const opener = { id: 'opening', role: 'system', executionTurnId: 'group', delivery: 'group' };
  const reply = { id: 'answer', role: 'assistant', phase: 'done', turnId: 'group' };
  const kept = { id: 'old', role: 'assistant', turnId: 'old-turn', localOnly: true };
  const room = { messages: [kept, opener, reply], rounds: [{ messageId: 7, clientMessageId: null, turnId: 'group', directMessage: false }], active: null };
  assert.deepEqual(messages.removeRoundMessages(room, [7, 8]).messages, [kept]);
});
test('history reload keeps a streaming reply active once its row is saved, and drops active when that row is really gone', async t => {
  const h = await harness(t);
  await h.event({ type: 'chunk', text: '正在写', turnId: 'live' });
  const active = h.room().active;
  assert.equal(h.room().messages.find(message => message.id === active)?.text, '正在写');
  h.history([...rows, row(5, 'assistant', '正在写', { turn: { version: 1, id: 'live', items: [] } })]);
  assert.equal(await h.call(crew => crew.send('one', '接着问')), true);
  assert.equal(h.room().messages.find(message => message.turnId === 'live')?.rowId, 5);
  assert.equal(h.room().active, active);
  h.history(rows);
  assert.equal(await h.call(crew => crew.send('one', '再问一句')), true);
  assert.equal(h.room().messages.some(message => message.turnId === 'live'), false);
  assert.equal(h.room().active, null);
});

test('desktop messages and the real mobile page place empty-round actions on the same footer', async () => {
  const { evaluateTogether, mount } = await import('./dom-harness.mjs');
  const [{ default: ChatMessage }, { roundActionMessages: locate }, { default: MobileConversation }] = evaluateTogether('Conversation.jsx', 'RoundActions.jsx', '../mobile/MobileConversation.jsx');
  const client = { deviceId: 'sample', key: (...parts) => parts.join(':'), revision: () => 0 };
  for (const directMessage of [false, true]) {
    const opener = directMessage ? row(2, 'user', '这次请检查一下', { clientMessageId: 'request', executionTurnId: 'group' })
      : row(2, 'system', '收到一条群消息', { type: 'delivery', delivery: 'group', executionTurnId: 'group' });
    let room = { id: 'one', active: null, state: 'idle', approvals: {}, messages: messages.historyMessages([opener], 'one').map(message => ({ ...message, id: 'opening' })) };
    room = messages.applyAgentEvent(room, { type: 'flow', turn: true, turnId: 'group', id: 'error', kind: 'error', text: '连接失败，请稍后重试。' });
    room = messages.applyAgentEvent(room, { type: 'error' });
    room.rounds = [{ messageId: 2, clientMessageId: directMessage ? 'request' : null, turnId: 'group', after: 1, directMessage }];
    const crew = { rooms: { one: room }, agents: { one: { displayName: '示例助手', state: 'idle' } }, profile: { name: '示例用户' }, avatars: {}, sideWindows: [], transport: 'ready', readOlder() {}, noteKeep() {}, changeRound() {} };
    const actions = locate(room.messages, room.rounds);
    const desktop = React.createElement(React.Fragment, null, room.messages.map(message => React.createElement(ChatMessage, { key: message.id, message, roundAction: actions.get(message.id), onRoundAction() {} })));
    const mobile = React.createElement(MobileConversation, { crew, client, selected: 'one', connected: true, draft: '', onChange() {}, onSend() {}, attachments: [], onAddFiles() {}, onRemoveAttachment() {} });
    for (const element of [desktop, mobile]) {
      localStorage.clear(); sessionStorage.clear();
      const view = await mount(element);
      try {
        assert.equal(view.container.querySelectorAll('.round-actions').length, 1, 'no duplicate action remains on the opener');
        const footer = view.container.querySelector('.turn-total');
        assert.ok(footer?.querySelector('[aria-label="撤回"]'), 'the visible error footer has retract');
        assert.equal(Boolean(footer.querySelector('[aria-label="重新生成"]')), directMessage, 'private error controls stay unchanged');
      } finally { await view.unmount(); }
    }
  }
});
