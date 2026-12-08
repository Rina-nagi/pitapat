import test from 'node:test';
import assert from 'node:assert/strict';
import React from 'react';
import { createMeetingRoomState } from '../src/meetingRoomState.js';
import { meetingMessages, foldMeetingMessages } from '../src/meetingMessages.js';
import { meetingRoster } from '../src/meetingRoomView.js';
import { act, all, click, failOnConsoleErrors, load, mount, settled, submit } from './dom-harness.mjs';

failOnConsoleErrors();
const h = React.createElement;
const Room = load('MeetingRoom.jsx'), List = load('MeetingList.jsx'), Lobby = load('MeetingLobby.jsx');
const CloseDialog = load('MeetingCloseDialog.jsx'), Members = load('MeetingMembers.jsx');
const mobile = load('../mobile/MobileGroups.jsx', '*');
const flush = async () => { for (let i = 0; i < 40; i++) await Promise.resolve(); };
const deferred = () => { let resolve, reject; const promise = new Promise((yes, no) => { resolve = yes; reject = no; }); return { promise, resolve, reject }; };
const roster = { a: { displayName: '鼠甲' }, b: { displayName: '鼠乙' } };
const row = (id, role, content, sender, extra = {}) => ({ id, role, content, ts: '2026-01-01T00:00:00Z', metadata: JSON.stringify({ sender, ...extra }) });

async function live(t, Component, props) {
  const view = await mount(h(Component, props)); t.after(view.unmount); await settled();
  return { root: view.container, async update(next) { props = { ...props, ...next }; await view.rerender(h(Component, props)); await settled(); return view.container; } };
}

async function fixture(t, patch = {}, history = []) {
  let room = { id: 'room', topic: '主题', members: ['a', 'b'], status: 'open', nextSpeaker: 'a', closing: null, conclusion: null, archiveFile: null, ...patch }, handler;
  const calls = [], opened = [];
  const client = { deviceId: 'fixture', api: async (route, options) => {
    calls.push({ route, options });
    const custom = handler?.(route, options); if (custom !== undefined) return custom;
    return route === '/api/meetings' ? { meetings: [room], nextCursor: null, endedTotal: room.status === 'ended' ? 1 : 0 } : route.includes('/history') ? { messages: history, older: null, meeting: room } : { ok: true };
  } };
  const store = createMeetingRoomState(client, () => {}); t.after(() => store.close());
  store.select(room.id); store.setReady(true); await flush();
  const meeting = () => ({ ...store.snapshot(), room: store.snapshot().room === undefined ? store.snapshot().meetings.find(item => item.id === store.snapshot().selected) : store.snapshot().room, ...Object.fromEntries(['setDraft', 'send', 'finish', 'pause', 'addMember', 'removeMember', 'readList', 'readHistory', 'clearError', 'readOlder', 'reportKeep', 'readMoreMeetings'].map(key => [key, store[key]])) });
  const props = () => ({ meeting: meeting(), roster, avatars: {}, profile: { name: '你' }, client, onOpenFile: value => opened.push(value) });
  const views = new Map();
  const render = async (Component = Room, extra = {}) => {
    if (!views.has(Component)) { views.set(Component, await live(t, Component, { ...props(), ...extra })); return views.get(Component).root; }
    const view = views.get(Component); await view.update({ ...props(), ...extra }); return view.root;
  };
  return { store, client, calls, opened, meeting, props, render, handle: fn => { handler = fn; }, async update(patch, rows = history) { room = { ...room, ...patch }; history = rows; await store.refresh(); } };
}
const button = (doc, text) => all(doc, 'button').find(node => node.textContent === text);
const messageIds = doc => all(doc, '.meeting-messages [data-chat-message-id]').map(node => node.getAttribute('data-chat-message-id'));
const choose = (select, value) => act(async () => {
  Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value').set.call(select, value);
  select.dispatchEvent(new Event('change', { bubbles: true }));
});

test('state table: open shows real next member and next in order; human, mouse and system use distinct existing rows', async t => {
  const h = await fixture(t, {}, [row(1, 'user', '人的话', 'human'), row(2, 'assistant', '鼠的话', 'a'), row(3, 'system', '系统通知', 'system')]);
  const doc = await h.render();
  assert.match(doc.textContent, /轮到 鼠甲，接着是 鼠乙/);
  assert.equal(doc.querySelectorAll('.chat-message.user-message').length, 1);
  assert.equal(doc.querySelectorAll('.chat-message.assistant-message').length, 1);
  assert.equal(doc.querySelector('.meeting-system').textContent, '系统通知');
  assert.equal(doc.querySelector('.meeting-system').getAttribute('data-chat-message-id'), '3');
  assert.equal(doc.querySelector('.meeting-system').hasAttribute('data-copy-body'), false);
  assert.equal(doc.querySelector('.meeting-system img') === null, true);
  assert.equal(button(doc, '结束').disabled, false);
});

test('state table: paused never guesses skip reason; zero members asks for one', async t => {
  const h = await fixture(t, { status: 'paused' });
  assert.match((await h.render()).textContent, /已暂停.*说一句就接着/);
  assert.doesNotMatch((await h.render()).textContent, /大家都没有补充/);
  await h.update({ members: [] }); assert.match((await h.render()).textContent, /没有成员了，先加一只/);
  assert.equal(button(await h.render(), '结束').disabled, true);
  assert.equal((await h.render()).querySelector('textarea').getAttribute('placeholder'), '先加一只鼠');
  assert.equal((await h.render(mobile.MobileMeetingRoom)).querySelector('textarea').getAttribute('placeholder'), '先在电脑上加一只鼠');
});

test('state table: closing wins over status, disables stop/finish but allows a message', async t => {
  const h = await fixture(t, { status: 'paused', closing: { scribe: 'b', since: 'now' } });
  for (const Component of [Room, mobile.MobileMeetingRoom]) {
    const doc = await h.render(Component); assert.match(doc.textContent, /鼠乙在写纪要…说一句话就取消结束/);
    assert.equal(button(doc, '结束').disabled, true); assert.equal(button(doc, '停一下').disabled, true);
    assert.equal(doc.querySelector('textarea').disabled, false);
  }
});

for (const filename of ['room.md', '会议 记录.md', '会议#一.md', '会议%20.md', '会议:12.md']) test(`state table: ended shows literal archive ${filename} and sending is the only restart action`, async t => {
  const archiveFile = `/fixture/.meetings/${filename}`;
  const h = await fixture(t, { status: 'ended', conclusion: '定好了两件事', archiveFile });
  const doc = await h.render(); assert.match(doc.textContent, /本轮会议已结束.*会议纪要.*定好了两件事/);
  assert.equal(doc.querySelector('.meeting-archive-path').textContent, archiveFile); assert.equal(doc.querySelector('textarea').getAttribute('placeholder'), '发一句接着聊');
  await click(button(doc, '打开会议记录')); assert.equal(h.opened[0].location, 'disk'); assert.equal(h.opened[0].path, archiveFile.slice(1)); assert.equal(h.opened[0].name, filename); assert.equal(h.opened[0].deviceId, 'fixture');
  assert.equal(h.calls.some(call => call.options?.method), false);
  h.store.setDraft('接着'); await h.store.send(); assert.ok(h.calls.some(call => call.route.endsWith('/chat')));
});

test('Windows meeting archive links use their drive and preserve literal filename punctuation', async t => {
  const h = await fixture(t, { status: 'ended' });
  for (const archiveFile of [String.raw`C:\work\.meetings\会议#一.md`, 'd:/work/.meetings/会议:12.md']) {
    await h.update({ archiveFile });
    await click(button(await h.render(), '打开会议记录'));
    const normalized = archiveFile.replace(/\\/g, '/');
    assert.deepEqual(JSON.parse(JSON.stringify(h.opened.at(-1))), { deviceId: 'fixture', location: `disk:${normalized[0].toUpperCase()}`, path: normalized.slice(3), name: normalized.split('/').at(-1) });
  }
  await h.update({ archiveFile: String.raw`\\server\share\meeting.md` });
  assert.equal(button(await h.render(), '打开会议记录') === undefined, true);
});

test('state table: system errors are red without an avatar, unknown member IDs stay visible', async t => {
  const h = await fixture(t, { status: 'paused', members: ['unknown-window'], closing: { scribe: 'unknown-window' } }, [row(1, 'system', '没写成，会议没结束', 'system', { error: 'minutes_failed' })]);
  const doc = await h.render(); const error = doc.querySelector('.meeting-system [role="alert"]');
  assert.ok(error, 'system errors must announce the failure'); assert.equal(error.textContent, '没写成，会议没结束'); assert.equal(error.closest('.meeting-system').querySelector('img') === null, true);
  assert.match(doc.textContent, /unknown-在写纪要/);
  await h.update({ closing: null }); assert.equal(button(await h.render(), '结束').disabled, false);
  const names = meetingRoster(roster, [{ id: 'side', displayName: '鼠甲 · 会议室', side: { collected: true } }]);
  assert.equal(names.side.displayName, '鼠甲 · 会议室');
});

test('state table: failed list keeps prior rows and retry, never says no meetings; history failure retains member controls', async t => {
  const h = await fixture(t); h.handle(() => Promise.reject(new Error('fixture offline'))); await h.store.refresh();
  const doc = await h.render(List, { selected: 'room', onSelect() {} });
  assert.match(doc.textContent, /会议列表没读到.*上次读到/); assert.doesNotMatch(doc.textContent, /还没有会议/); assert.match(doc.textContent, /主题/); assert.ok(button(doc, '重试'));
  const roomDoc = await h.render(); assert.match(roomDoc.textContent, /消息没读到/); assert.ok(button(roomDoc, '成员 2'));
  h.handle(undefined); await h.store.refresh(); assert.doesNotMatch((await h.render()).textContent, /没读到/);
});

test('unread offline list has one truthful notice and only actual reading shows loading', async t => {
  const list = await live(t, List, { meeting: { meetings: [], listLoaded: false, listReading: false, listError: '', connected: false } });
  const draw = patch => list.update({ meeting: { meetings: [], listLoaded: false, listReading: false, listError: '', connected: false, ...patch } });
  for (const listError of ['', 'previous attempt failed']) {
    const doc = await draw({ listError }); assert.deepEqual(all(doc, 'p').map(node => node.textContent), ['连不上 · 还没读到会议']);
  }
  assert.equal((await draw({ connected: true })).querySelectorAll('p').length, 0);
  assert.equal((await draw({ connected: true, listReading: true })).querySelector('p').textContent, '正在读会议…');
  assert.equal((await draw({ connected: true, listLoaded: true })).querySelector('p').textContent, '还没有会议');
});

for (const fails of [false, true]) test(`desktop and mobile show sending and disable submit through reconnect until ${fails ? 'failure' : 'success'}`, async t => {
  const h = await fixture(t), held = deferred(); h.store.setDraft('等回包');
  h.handle(route => route.endsWith('/chat') ? held.promise : undefined);
  const sending = h.store.send(); h.store.invalidate(); h.store.setReady(true); await flush();
  for (const Component of [Room, mobile.MobileMeetingRoom]) {
    const doc = await h.render(Component); assert.match(doc.textContent, /发送中…/);
    assert.equal(doc.querySelector('button[type="submit"]').disabled, true);
  }
  const duplicate = h.store.send(); assert.equal(h.calls.filter(call => call.route.endsWith('/chat')).length, 1); assert.equal(await duplicate, false);
  if (fails) held.reject(new Error('send refused')); else held.resolve({ ok: true });
  await sending;
  for (const Component of [Room, mobile.MobileMeetingRoom]) {
    const doc = await h.render(Component); assert.doesNotMatch(doc.textContent, /发送中…/);
    assert.equal(doc.querySelector('textarea').value, fails ? '等回包' : '');
    if (fails) { assert.match(doc.textContent, /没发出去：send refused/); assert.equal(doc.querySelector('button[type="submit"]').disabled, false); }
  }
});

test('state table: 200 held history rows mount only the latest 50 without an archive boundary', async t => {
  const h = await fixture(t, {}, Array.from({ length: 200 }, (_, i) => row(i, 'assistant', `内容${i}`, 'a')));
  for (const Component of [Room, mobile.MobileMeetingRoom]) {
    const doc = await h.render(Component); assert.doesNotMatch(doc.textContent, /更早的消息，结束后在会议记录里/);
    assert.equal(doc.querySelectorAll('.chat-message').length, 50);
    assert.deepEqual(messageIds(doc), Array.from({ length: 50 }, (_, i) => String(i + 150)));
  }
});

test('skip folding is exact and consecutive; punctuation, whitespace, human and system stay out', () => {
  const content = ['没有补充', '没有补充', '没有补充。', ' 没有补充', '没有补充\n'];
  const messages = meetingMessages(content.map((text, i) => row(i, 'assistant', text, 'a')), roster, {}, { name: '你' });
  const folded = foldMeetingMessages(messages);
  assert.equal(folded.length, 4); assert.equal(folded[0].skipped.length, 2); assert.equal(folded[1].text, '没有补充。');
  const other = meetingMessages([row(10, 'user', '没有补充', 'human'), row(11, 'system', '没有补充', 'system')], roster, {}, { name: '你' });
  assert.ok(foldMeetingMessages(other).every(item => !item.skipped));
});

test('lifecycle table: disconnect retains text and rows, hides turn, reconnection refreshes actual component', async t => {
  const h = await fixture(t, {}, [row(1, 'user', '旧消息', 'human')]); h.store.setDraft('草稿'); h.store.setReady(false);
  const doc = await h.render(); assert.match(doc.textContent, /连不上/); assert.doesNotMatch(doc.textContent, /轮到/);
  assert.equal(doc.querySelector('textarea').value, '草稿'); assert.equal(doc.querySelector('textarea').disabled, true); assert.deepEqual(messageIds(doc), ['1']);
  assert.equal(button(doc, '成员 2').disabled, true);
  const count = h.calls.length; h.store.setReady(true); await flush(); assert.equal(h.calls.length, count + 2); assert.match((await h.render()).textContent, /轮到/);
});

test('lifecycle table: failed send retains visible input and original error with no automatic retry', async t => {
  const h = await fixture(t); h.store.setDraft('别清掉'); h.handle(route => route.endsWith('/chat') ? Promise.reject(new Error('fixture rejected')) : undefined);
  await h.store.send(); const doc = await h.render(); assert.equal(doc.querySelector('textarea').value, '别清掉'); assert.match(doc.textContent, /没发出去：fixture rejected/);
  assert.equal(h.calls.filter(call => call.route.endsWith('/chat')).length, 1);
});

test('lifecycle table: switching rooms, leaving the page and invalidating a device never render late old history', async t => {
  const h = await fixture(t), held = deferred(), first = h.meeting().room;
  h.handle(route => route === '/api/meetings' ? { meetings: [first, { ...first, id: 'next', topic: '下一会' }] } : route.includes('/room/history') ? held.promise : route.includes('/next/history') ? { messages: [row(2, 'user', '新会消息', 'human')] } : undefined);
  h.store.readHistory(); await flush(); h.store.select('next'); await h.store.readList(); await flush();
  held.resolve({ messages: [row(1, 'user', '旧会迟到', 'human')] }); await flush();
  assert.deepEqual(messageIds(await h.render()), ['2']);
  const leaving = deferred(); h.handle(route => route.includes('/history') ? leaving.promise : undefined);
  h.store.readHistory(); await flush(); h.store.select(null); leaving.resolve({ messages: [row(3, 'user', '关页迟到', 'human')] }); await flush();
  assert.deepEqual(messageIds(await h.render()), []);
  h.store.select('next'); await flush(); const oldText = (await h.render()).textContent, invalidated = deferred();
  h.handle(() => invalidated.promise); h.store.refresh(); await flush(); h.store.invalidate();
  invalidated.resolve({ meetings: [{ ...first, id: 'wrong', topic: '旧设备迟到' }], messages: [row(4, 'user', '旧设备迟到', 'human')] }); await flush();
  const doc = await h.render();
  assert.ok(!messageIds(doc).includes('4')); assert.doesNotMatch(doc.textContent, /旧设备迟到/); assert.match(doc.textContent, /连不上/); assert.ok(oldText.includes('下一会'));
});

test('lifecycle table: current notifications serialize rereads; another room refreshes only the visible list', async t => {
  const h = await fixture(t, {}, [row(1, 'user', '初始', 'human')]), list = deferred(), history = deferred();
  let listReads = 0, historyReads = 0;
  h.handle(route => route === '/api/meetings' ? (++listReads === 1 ? list.promise : { meetings: [{ ...h.meeting().room, topic: '通知后的会' }] }) : route.includes('/history') ? (++historyReads === 1 ? history.promise : { messages: [row(3, 'assistant', '补读到的消息', 'a')] }) : undefined);
  h.store.notify(['room']); await flush(); h.store.notify(['room']); h.store.notify(['room']); await flush();
  assert.equal(listReads, 1); assert.equal(historyReads, 1); assert.deepEqual(messageIds(await h.render()), ['1']);
  list.resolve({ meetings: [h.meeting().room] }); history.resolve({ messages: [row(2, 'user', '前一次读到', 'human')] }); await flush();
  assert.equal(listReads, 2); assert.equal(historyReads, 2);
  const doc = await h.render(); assert.match(doc.textContent, /通知后的会/); assert.deepEqual(messageIds(doc), ['3']);
  h.store.notify(['other']); await flush(); assert.equal(listReads, 3); assert.equal(historyReads, 2);
});

test('lifecycle table: close form retains selected scribe and failure, synchronous duplicate lock, no human summary', async t => {
  const h = await fixture(t), hold = deferred(); let closed = 0;
  h.handle(route => route.endsWith('/close') ? hold.promise : undefined);
  const form = await live(t, CloseDialog, { meeting: h.meeting(), roster, onClose: () => closed++ });
  const fresh = () => form.update({ meeting: h.meeting() }), formNode = () => form.root.querySelector('form');
  await click(all(form.root, 'input[type="radio"]')[1]);
  await act(async () => { formNode().requestSubmit(); formNode().requestSubmit(); }); assert.equal(h.calls.filter(call => call.route.endsWith('/close')).length, 1);
  assert.deepEqual(h.calls.find(call => call.route.endsWith('/close')).options.body, { scribe: 'b' });
  await fresh(); assert.equal(form.root.querySelector('textarea') === null, true);
  await act(async () => { hold.reject(new Error('scribe unavailable')); }); await settled(); await fresh();
  assert.equal(form.root.querySelector('input[value="b"]').checked, true); assert.equal(closed, 0);
  assert.ok(all(form.root, '[role="alert"]').some(node => node.textContent === 'scribe unavailable'));
  h.handle(route => route.endsWith('/close') ? {} : undefined);
  await submit(formNode()); await settled(); assert.equal(closed, 1, 'finish only closes after the real store acknowledges success');
});

test('lifecycle table: close conflict refreshes closing status and disables a second finish', async t => {
  const h = await fixture(t), closing = { ...h.meeting().room, status: 'paused', closing: { scribe: 'b' } };
  h.handle(route => route.endsWith('/close') ? Promise.reject(Object.assign(new Error('already closing'), { status: 409, code: 'meeting_closing' })) : route === '/api/meetings' ? { meetings: [closing] } : route.includes('/history') ? { messages: [], older: null, meeting: closing } : undefined);
  assert.equal(await h.store.finish('a'), false); const doc = await h.render();
  assert.match(doc.textContent, /鼠乙在写纪要/); assert.equal(button(doc, '结束').disabled, true); assert.equal(h.meeting().actionError, '');
  assert.equal(await h.store.finish('a'), false); assert.equal(h.calls.filter(call => call.route.endsWith('/close')).length, 1);
});

test('lists fold only ended meetings with a count, retain offline rows and hide mobile creation', async t => {
  const h = await fixture(t), base = h.meeting().room;
  const meetings = [{ ...base, id: 'open', topic: '进行的会' }, { ...base, id: 'paused', topic: '暂停的会', status: 'paused' }, { ...base, id: 'ended', topic: '结束的会', status: 'ended' }];
  h.handle(route => route === '/api/meetings' ? { meetings } : undefined); await h.store.readList();
  let viewed = 0;
  const doc = await h.render(List, { onSelect() {}, onCreate() {}, onViewAll: () => viewed++ });
  assert.equal(doc.querySelectorAll('.meeting-list > .group-card > .meeting-list-row').length, 2);
  const ended = doc.querySelector('.meeting-ended-list'); assert.equal(ended.hasAttribute('open'), false);
  assert.equal(ended.querySelector('summary').textContent, '已结束 · 1'); assert.equal(ended.querySelectorAll('.meeting-list-row').length, 1);
  assert.ok(button(doc, '查看全部会议室 →'));
  await click(button(doc, '查看全部会议室 →')); assert.equal(viewed, 1);
  const phone = await h.render(mobile.default, { meetings: h.meeting(), connected: true, homeGroup: { enabled: false }, onSelect() {} });
  assert.equal(phone.querySelectorAll('[aria-label="新建会议"]').length, 0); assert.equal(button(phone, '查看全部会议室 →') === undefined, true);
  h.store.setReady(false); const offline = await h.render(List); assert.match(offline.textContent, /连不上.*上次读到/); assert.match(offline.textContent, /进行的会/);
  const lobby = await h.render(Lobby, { onCreate() {}, onSelect() {} }); assert.equal(button(lobby, '开一个会').disabled, true); assert.equal(lobby.querySelectorAll('.meeting-list-row').length, 3);
});

test('unread current room reports history failure rather than claiming not found when both reads fail', async t => {
  const h = await fixture(t); h.store.select('missing'); h.handle(() => Promise.reject(new Error('unavailable'))); await h.store.readList();
  const doc = await h.render(); assert.match(doc.textContent, /会议没读到/); assert.doesNotMatch(doc.textContent, /没找到这个会议/); assert.ok(button(doc, '重试'));
});

test('the room from history remains visible when the list first page fails or excludes it', async t => {
  const h = await fixture(t), authority = { ...h.meeting().room, topic: '历史回包的会议' };
  h.handle(route => route === '/api/meetings' ? Promise.reject(new Error('list unavailable')) : route.includes('/history') ? { messages: [], older: null, meeting: authority } : undefined);
  await h.store.refresh(); assert.equal((await h.render()).querySelector('.meeting-room-heading h2').textContent, authority.topic); assert.doesNotMatch((await h.render()).textContent, /没找到这个会议/);
  h.handle(route => route === '/api/meetings' ? { meetings: [], nextCursor: null, endedTotal: 0 } : undefined);
  await h.store.readList(); assert.match((await h.render()).textContent, /历史回包的会议/);
});

test('old history explicitly reports unsupported paging and keeps the legacy list room fallback', async t => {
  const h = await fixture(t, {}, [row(1, 'user', '旧后台消息', 'human')]);
  h.handle(route => route.includes('/history') ? { messages: [row(1, 'user', '旧后台消息', 'human')] } : undefined); await h.store.readHistory();
  const doc = await h.render(); assert.match(doc.textContent, /主题.*这里读不到更早的/); assert.doesNotMatch(doc.textContent, /没有更早的了/);
  assert.equal(h.store.snapshot().room, undefined); assert.deepEqual(messageIds(doc), ['1']);
});

test('room limits mentions to members and mobile uses its actual composer and shared message styles', async t => {
  const h = await fixture(t, {}, [row(1, 'assistant', '说一句', 'a')]);
  const avatars = { a: 'data:image/png;base64,YQ==', b: 'data:image/png;base64,Yg==' }, room = await live(t, Room, { ...h.props(), avatars, roster: { ...roster, outsider: { displayName: '不在会里' } } });
  await click(room.root.querySelector('button[aria-label="唤醒群成员"]'));
  assert.deepEqual(all(room.root, '[role="menuitem"]').map(node => node.textContent), ['鼠甲', '鼠乙']); assert.deepEqual(all(room.root, '[role="menuitem"] img').map(node => node.getAttribute('src')), [avatars.a, avatars.b]);
  for (const status of ['open', 'ended']) {
    await h.update({ status }); const phone = await h.render(mobile.MobileMeetingRoom);
    assert.ok(phone.querySelector('.meeting-messages.mobile-messages')); assert.ok(phone.querySelector('.mobile-composer'));
    assert.equal((await h.render()).querySelector('.mobile-messages') === null, true);
  }
});

test('actual room renders consecutive exact skips in a closed expandable group', async t => {
  const h = await fixture(t, {}, [row(1, 'assistant', '没有补充', 'a'), row(2, 'assistant', '没有补充', 'b'), row(3, 'assistant', '没有补充。', 'a')]);
  const doc = await h.render(), group = doc.querySelector('details.meeting-skipped');
  assert.ok(group); assert.equal(group.hasAttribute('open'), false); assert.equal(group.querySelectorAll('.chat-message').length, 2);
  assert.equal(group.getAttribute('data-chat-message-id'), '1'); assert.equal(group.hasAttribute('data-copy-body'), false);
  assert.match(group.querySelector('summary').textContent, /2/); assert.equal(doc.querySelectorAll('.chat-message').length, 3);
});

test('member controls filter terminals, remove by id, append at end and retain failures on that page', async t => {
  const h = await fixture(t), everyone = { ...roster, c: { displayName: '鼠丙' }, term: { displayName: '终端', transport: 'terminal' } };
  let server = h.meeting().room, reject = true;
  h.handle((route, options) => {
    if (options?.method && reject) return Promise.reject(new Error('member refused'));
    if (options?.method === 'DELETE') { server = { ...server, members: server.members.filter(id => id !== 'a') }; return { ok: true }; }
    if (options?.method === 'POST') { server = { ...server, members: [...server.members, options.body.member] }; return { ok: true }; }
    if (route === '/api/meetings') return { meetings: [server] };
    if (route.includes('/history')) return { messages: [], older: null, meeting: server };
  });
  const members = await live(t, Members, { meeting: h.meeting(), roster: everyone, readOnly: false, onClose() {} });
  const render = () => members.update({ meeting: h.meeting() });
  assert.deepEqual(all(await render(), 'option').map(node => node.value), ['', 'c']);
  assert.deepEqual(all(await render(), 'li').map(node => node.querySelector('span').textContent), ['鼠甲', '鼠乙']);
  await click(button(await render(), '移出')); await settled();
  assert.equal(h.calls.at(-1).route, '/api/meetings/room/members/a'); assert.deepEqual(h.meeting().room.members, ['a', 'b']);
  assert.ok(all(await render(), '[role="alert"]').some(node => node.textContent === 'member refused'));
  reject = false; await click(button(await render(), '移出')); await settled(); assert.deepEqual(h.meeting().room.members, ['b']);
  await choose((await render()).querySelector('select'), 'c');
  await click(button(members.root, '加到末尾')); await settled();
  assert.deepEqual(h.meeting().room.members, ['b', 'c']);
  server = { ...server, members: ['b'] }; await h.store.refresh();
  const eligibleAgain = await render(); assert.deepEqual(all(eligibleAgain, 'option').map(node => node.value), ['', 'a', 'c']);
  assert.equal(eligibleAgain.querySelector('select').value, '', 'a finished add clears the choice even after that member is eligible again');
  assert.deepEqual(h.calls.find(call => call.route.endsWith('/members') && call.options?.method === 'POST').options.body, { member: 'c' });
});

test('member editing locks while closing; the mobile room opens a strictly read-only member page', async t => {
  const h = await fixture(t, { closing: { scribe: 'a' } });
  const members = await live(t, Members, { meeting: h.meeting(), roster: { ...roster, c: { displayName: '鼠丙' } }, readOnly: false, onClose() {} });
  await choose(members.root.querySelector('select'), 'c');
  assert.equal(members.root.querySelector('select').disabled, true);
  assert.ok(all(members.root, 'button').filter(node => ['移出', '加到末尾'].includes(node.textContent)).every(node => node.disabled));
  const room = await live(t, Room, { ...h.props(), mobile: true });
  await click(button(room.root, '成员 2'));
  const page = room.root.querySelector('dialog'); assert.ok(page, 'the member page opens');
  assert.equal(page.querySelector('select') === null, true);
  assert.equal(button(page, '移出') === undefined, true); assert.match(page.textContent, /增减成员请到电脑上操作/);
});

test('finish offers only this room members and disables submission for every pending action and closing', async t => {
  const h = await fixture(t), held = deferred(); h.handle(route => route.endsWith('/close') ? held.promise : undefined);
  const form = await live(t, CloseDialog, { meeting: h.meeting(), roster: { ...roster, c: { displayName: '会外的鼠' } }, onClose() {} });
  const choices = all(form.root, 'input[type="radio"]'); assert.deepEqual(choices.map(node => node.value), ['a', 'b']); await click(choices[0]);
  const render = meeting => form.update({ meeting }), submitButton = root => root.querySelector('button[type="submit"]');
  assert.equal(submitButton(await render(h.meeting())).disabled, false);
  await submit(form.root.querySelector('form'));
  assert.equal(submitButton(await render(h.meeting())).disabled, true); await act(async () => { held.reject(new Error('failed')); }); await settled();
  assert.equal(submitButton(await render({ ...h.meeting(), pending: 'members' })).disabled, true);
  await h.update({ closing: { scribe: 'b' } }); assert.equal(submitButton(await render(h.meeting())).disabled, true);
});

test('cancelling a failed finish clears its error on the meeting page and the next dialog', async t => {
  const h = await fixture(t); h.handle(route => route.endsWith('/close') ? Promise.reject(new Error('old close failure')) : undefined);
  const room = await live(t, Room, h.props());
  const render = () => room.update({ meeting: h.meeting() }), dialog = () => room.root.querySelector('dialog');
  const open = () => click(button(room.root, '结束')); await open();
  await click(dialog().querySelector('input[type="radio"]'));
  await submit(dialog().querySelector('form')); await settled();
  assert.equal(h.meeting().actionError, 'old close failure');
  await render(); await click(button(dialog(), '取消'));
  assert.equal(h.meeting().actionError, ''); assert.equal((await render()).querySelector('[role="alert"]') === null, true);
  await open(); assert.equal(dialog().querySelector('[role="alert"]') === null, true);
});

test('lifecycle table: opening failure is visible in existing created room, retry sends chat only', async t => {
  const h = await fixture(t), created = { ...h.meeting().room, id: 'new', topic: '新会议' };
  h.handle(route => route.endsWith('/chat') ? Promise.reject(new Error('first words failed')) : route.includes('/new/history') ? { messages: [], older: null, meeting: created } : undefined);
  await h.store.enterCreated(created, '开场白');
  const doc = await h.render(); assert.match(doc.textContent, /新会议/); assert.equal(doc.querySelector('textarea').value, '开场白'); assert.match(doc.textContent, /没发出去/);
  assert.equal(h.calls.some(call => call.route === '/api/meetings' && call.options?.method === 'POST'), false);
});
