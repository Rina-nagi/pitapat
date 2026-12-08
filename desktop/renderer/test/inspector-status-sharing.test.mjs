import test from 'node:test';
import assert from 'node:assert/strict';
import React from 'react';
import { load, mounted, nodes, text, flush } from './board-test-harness.mjs';
import { deviceHarness } from './device-harness.mjs';
import { threadReads } from './thread-reads-fake.mjs';
import { avatarInitial } from './avatar-initial.mjs';

const agents = { main: { displayName: '甲鼠', state: 'idle', activity: null, turn: null, process: null, processAlive: true }, side: { displayName: '甲鼠 · 话题', state: 'unspawned', activity: null, turn: null, process: { reason: 'never-started' } } };
const workspaces = [{ id: 'desk', mouseName: '甲鼠', displayName: '甲工位', homeIdentity: { id: 'mouse-a', aliases: ['alias-a'] }, windows: ['main', 'side'] }];
const sides = [{ id: 'side', displayName: '甲鼠 · 话题', mouseName: '甲鼠', side: { parentThread: '话题', collected: false } }];
const portraits = { main: 'data:image/png;base64,MAIN', side: 'data:image/png;base64,SIDE' };
const { windowIdentity } = load('projectSidebarData.js', '*');
const person = (reference, spaces = workspaces, roster = agents, windows = sides, avatars = portraits) => windowIdentity(reference, spaces, roster, windows, avatars);
const env = { performance, AbortController };
const buttons = tree => nodes(tree).filter(node => node.type === 'button');
const button = (tree, label) => buttons(tree).find(node => text(node) === label);

test('inspector identity resolves window id, side name, workspace aliases and changing saved avatars without a second store', () => {
  for (const reference of ['desk', 'mouse-a', 'alias-a', '甲工位', '甲鼠', 'main']) {
    assert.equal(person(reference).id, 'main'); assert.equal(person(reference).avatar, portraits.main);
  }
  for (const reference of ['side', '甲鼠 · 话题']) {
    assert.equal(person(reference).id, 'side'); assert.equal(person(reference).name, '甲鼠'); assert.equal(person(reference).avatar, portraits.side);
  }
  assert.equal(person('alias-a', workspaces, agents, sides, { ...portraits, main: 'changed' }).avatar, 'changed');
  assert.equal(person('missing').id, undefined); assert.equal(person('missing').name, 'missing');
  const spaces = [{ ...workspaces[0], windows: ['main', 'other', 'side'] }], roster = { ...agents, other: { displayName: '乙鼠' } };
  assert.equal(person('alias-a', spaces, roster).id, undefined);
  assert.notEqual(person('alias-a', spaces, roster).avatar, portraits.main);
  assert.equal(person('alias-a', workspaces, agents, null).id, undefined);
});

test('Orders and active Threads consume canonical saved identities; holder takes priority, owner only when holder is empty', async t => {
  const page = async route => route === '/api/orders/meta/states' ? { states: [] }
    : { orders: [{ id: 'O-1', title: 'one', status: 'assigned', assignee: 'alias-a' }], nextCursor: null };
  const order = mounted('InspectorOrders.jsx', { api: page, open: true, orderRows: { 'O-1': { id: 'O-1', assignee: 'alias-a' } }, workspaces, sideWindows: sides, agents, avatars: portraits, onSaveAvatar() {} }); t.after(order.close);
  order.render(); await flush();
  const avatar = () => nodes(order.render()).find(node => node.type?.name === 'EditableAvatar');
  assert.equal(avatar().props.src, portraits.main); assert.equal(avatar().props.name, '甲鼠');
  order.render({ avatars: { ...portraits, main: 'updated-portrait' } }); assert.equal(avatar().props.src, 'updated-portrait');
  const threads = [{ name: 'held', holder: 'side', owner: 'alias-a', status: 'building', progress: {}, updated_at: '2026-12-03' }, { name: 'owned', owner: 'alias-a', status: 'building', progress: {}, updated_at: '2026-12-02' }, { name: 'unknown', holder: 'missing', owner: 'alias-a', status: 'building', progress: {}, updated_at: '2026-12-01' }];
  const api = async route => route === '/api/asks' ? { asks: [] } : threadReads({ threads }, route) ?? [];
  const board = mounted('board/InspectorThreads.jsx', { api, agents, avatars: portraits, workspaces, sideWindows: sides, onOpenBoard() {} }); t.after(board.close);
  board.render(); await flush();
  const cards = buttons(board.render()).filter(node => node.props.className?.split(/\s+/).includes('active-thread-card'));
  assert.equal(nodes(cards[0]).find(node => node.type === 'img').props.src, portraits.side);
  assert.equal(nodes(cards[1]).find(node => node.type === 'img').props.src, portraits.main);
  assert.equal(avatarInitial(nodes(cards[2]).find(node => node.type === 'img').props.src), 'm');
  assert.equal(text(nodes(cards[0]).find(node => node.props.className?.includes('status-text'))), '甲鼠');
});

test('status card collection uses only true collected, keeping idle and unspawned, and comes back when reopened', () => {
  const Agents = load('DeviceAgents.jsx');
  const props = { agents, workspaces, detailed: true, sideWindows: [{ ...sides[0], side: { ...sides[0].side, collected: true } }] };
  for (const mobile of [false, true]) {
    const rows = props => nodes(Agents({ ...props, mobile })).filter(node => node.props['data-agent']).map(node => node.props['data-agent']);
    assert.deepEqual(rows(props), ['main']);
    assert.deepEqual(rows({ ...props, sideWindows: sides }), ['main', 'side']);
  }
});

function pair(file, environment) {
  const frames = Array.from({ length: 2 }, () => ({ slots: [], cursor: 0, effects: [] }));
  let current;
  const hooks = { ...React, useSyncExternalStore: (_subscribe, read) => read(),
    useRef(value) { const i = current.cursor++; return current.slots[i] ||= { current: value }; },
    useState(initial) { const frame = current, i = frame.cursor++; if (!(i in frame.slots)) frame.slots[i] = typeof initial === 'function' ? initial() : initial; return [frame.slots[i], value => { frame.slots[i] = typeof value === 'function' ? value(frame.slots[i]) : value; }]; },
    useEffect(fn, deps) { const frame = current, i = frame.cursor++, old = frame.slots[i]; if (!old || deps.some((value, at) => !Object.is(value, old.deps[at]))) { frame.slots[i] = { deps, cleanup: old?.cleanup }; frame.effects.push(() => { old?.cleanup?.(); frame.slots[i].cleanup = fn(); }); } },
  };
  const hook = load(file, 'default', hooks, { ...env, ...environment });
  const close = index => { for (const slot of frames[index].slots) slot?.cleanup?.(); frames[index].slots = []; };
  return { render(index, ...args) { current = frames[index]; current.cursor = 0; current.effects = []; const value = hook(...args); current.effects.forEach(fn => fn()); return value; }, close, end() { frames.forEach((_, i) => close(i)); } };
}

test('page and Console share exactly one existing health monitor and release it only after the last reader', async t => {
  const timers = new Map(), listeners = new Set(); let reads = 0, serial = 0;
  const client = { device: () => ({ state: 'ready' }), revision: () => 0, subscribe: fn => { listeners.add(fn); return () => listeners.delete(fn); }, health: async () => { reads++; return { capabilities: ['agent-status-detail'] }; } };
  const hooks = pair('useDeviceHealth.js', { setTimeout: fn => { timers.set(++serial, fn); return serial; }, clearTimeout: id => timers.delete(id) }); t.after(hooks.end);
  hooks.render(0, client, true); hooks.render(1, client, true); await flush();
  assert.equal(reads, 1); assert.equal(timers.size, 1); assert.equal(listeners.size, 1);
  assert.ok(hooks.render(0, client, true).health); assert.ok(hooks.render(1, client, true).health);
  hooks.close(0); assert.equal(timers.size, 1); assert.equal(listeners.size, 1);
  hooks.render(1, client, false); assert.equal(timers.size, 0);
  hooks.close(1); assert.equal(listeners.size, 0);
});

test('page and Console share the synchronous per-window action lock even before rerender', async t => {
  let finish; const calls = [], client = { device: () => ({ state: 'ready' }), revision: () => 0, api: async route => { calls.push(route); return new Promise(resolve => { finish = resolve; }); } };
  const hooks = pair('useDeviceActions.js'); t.after(hooks.end);
  const value = { active: true, visible: true, connected: true, canRestart: true, agents, rooms: {}, setNotice() {} };
  const page = hooks.render(0, client, value), console = hooks.render(1, client, value);
  const first = page.onAction('main', 'restart'); await console.onAction('main', 'restart'); assert.equal(calls.length, 1);
  assert.ok(hooks.render(1, client, value).pending.has('main'));
  finish({ ok: true }); await first; assert.equal(hooks.render(1, client, value).pending.size, 0);
});

function sharing(t, send, extra = {}) {
  let revision = 0;
  const client = { device: () => ({ state: 'ready' }), revision: () => revision };
  const calls = [], closed = [];
  const h = mounted('board/ThreadShareDialog.jsx', { thread: { id: 'T-17', name: '公开讨论', next: '已经定了卡片布局', log: ['不应发出去的旧日志'] }, client, agents, workspaces, sideWindows: sides, connected: true, onSend: async (...args) => { calls.push(args); return send(...args); }, onClose: () => closed.push(true), ...extra }); t.after(h.close);
  const select = id => nodes(h.render()).find(node => node.type === 'select').props.onChange({ target: { value: id } });
  return { ...h, calls, closed, select, change() { revision++; }, send: () => buttons(h.render()).find(node => /^发送/.test(text(node))).props.onClick() };
}

test('topic share cancellation and empty roster send nothing; accepted send carries only source/next and the exact window', async t => {
  const h = sharing(t, async () => true); h.render(); button(h.render(), '取消').props.onClick(); assert.equal(h.calls.length, 0);
  h.select('side'); await h.send(); assert.equal(h.calls[0][0], 'side');
  assert.match(h.calls[0][1], /公开讨论[\s\S]*已经定了卡片布局[\s\S]*T-17[\s\S]*thread_show/); assert.doesNotMatch(h.calls[0][1], /不应发出去的旧日志/);
  assert.equal(h.closed.length, 2);
  const empty = sharing(t, async () => true, { agents: {} }); assert.match(text(empty.render()), /还没有可以分享的窗口/); assert.equal(button(empty.render(), '发送').props.disabled, true); await empty.send(); assert.equal(empty.calls.length, 0);
});

test('topic share strict success, explicit failure, selection retention and double click lock', async t => {
  for (const result of [false, undefined]) {
    const h = sharing(t, async () => result); h.select('main'); await h.send(); assert.equal(h.closed.length, 0); assert.match(text(h.render()), /话题没发出去/); assert.equal(nodes(h.render()).find(node => node.type === 'select').props.value, 'main');
  }
  let finish; const pending = sharing(t, () => new Promise(resolve => { finish = resolve; })); pending.select('main');
  const first = pending.send(); await pending.send(); assert.equal(pending.calls.length, 1); button(pending.render(), '取消').props.onClick(); assert.equal(pending.closed.length, 0);
  finish(true); await first; assert.equal(pending.closed.length, 1);
});

test('actual App topic sharing uses the existing private chat, opens only on true success and never pulls back a switched device', async t => {
  const h = await deviceHarness(); t.after(h.close); await h.choose('A');
  const page = () => h.nodes('A').some(node => node.type?.name === 'DevicePage');
  h.nodes('A').find(node => node.type?.name === 'ConnectionMenu').props.onSelect('A'); h.nodes('A');
  const send = h.nodes('A').find(node => node.type?.name === 'Inspector').props.onSendTopic;
  const pending = send('x', '分享：合成话题'); h.select('B'); assert.equal(await pending, true); assert.equal(page(), true);
  const sent = h.requests.filter(call => call.route.endsWith('/chat'));
  assert.equal(sent.length, 1); assert.equal(sent[0].id, 'A'); assert.match(sent[0].options.body, /分享：合成话题/);
  assert.equal(await send('x', '已离开，不该再发'), false); assert.equal(h.requests.filter(call => call.route.endsWith('/chat')).length, 1);
  h.select('A'); assert.equal(await h.nodes('A').find(node => node.type?.name === 'Inspector').props.onSendTopic('x', '再聊一条'), true);
  assert.equal(page(), false); assert.match(text(h.nodes('A').find(node => node.props.className === 'live-notice')), /话题已发出/);
  const failed = await deviceHarness({ sideWindows: { A: { side: { collected: false }, chatError: { message: '合成私聊失败' } } } }); t.after(failed.close); await failed.choose('A');
  failed.nodes('A').find(node => node.type?.name === 'ConnectionMenu').props.onSelect('A'); failed.nodes('A');
  assert.equal(await failed.nodes('A').find(node => node.type?.name === 'Inspector').props.onSendTopic('x', '不会成功'), false);
  assert.ok(failed.nodes('A').some(node => node.type?.name === 'DevicePage')); assert.match(text(failed.nodes('A').find(node => node.props.className === 'live-notice')), /合成私聊失败/);
});

test('topic share refuses disconnected, removed or changed-revision targets rather than sending to a different device/window', async t => {
  for (const kind of ['disconnected', 'removed', 'revision']) {
    const h = sharing(t, async () => true); h.select('main');
    if (kind === 'revision') h.change(); else h.render(kind === 'removed' ? { agents: {} } : { connected: false });
    assert.equal(button(h.render(), '发送').props.disabled, true); await h.send(); assert.equal(h.calls.length, 0);
  }
});

function countedSides(list = sides) {
  const copy = [...list]; let scans = 0;
  for (const method of ['some', 'filter', 'find', 'map']) {
    const original = Array.prototype[method];
    Object.defineProperty(copy, method, { value(...args) { scans++; return original.apply(this, args); } });
  }
  return { list: copy, scans: () => scans };
}

test('Orders board looks each assignee up once per render, however many orders share that assignee', t => {
  const scansFor = count => {
    const counted = countedSides();
    const orderRows = Object.fromEntries(Array.from({ length: count }, (_, index) => {
      const id = `O-${index}`;
      return [id, { id, assignee: ['alias-a', 'side', 'missing'][index % 3] }];
    }));
    const board = mounted('InspectorOrders.jsx', { api: async () => [], open: true, orderRows, workspaces, sideWindows: counted.list, agents, avatars: portraits, onSaveAvatar() {} }); t.after(board.close);
    board.render();
    return counted.scans();
  };
  assert.equal(scansFor(60), scansFor(3));
});

test('one identity lookup scans the side-window list a fixed number of times, however many windows exist', () => {
  const scansFor = extra => {
    const counted = countedSides(), roster = { ...agents };
    for (let index = 0; index < extra; index++) roster[`extra-${index}`] = { displayName: `闲窗 ${index}` };
    for (const reference of ['missing', '甲鼠 · 话题', 'alias-a']) person(reference, workspaces, roster, counted.list);
    return counted.scans();
  };
  assert.equal(scansFor(40), scansFor(0));
});
