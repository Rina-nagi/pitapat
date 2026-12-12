import test from 'node:test';
import { mobileSourceFixture } from './mobile-source-fixture.mjs';
import assert from 'node:assert/strict';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { controlNodes as nodes } from './control-fixture.mjs';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';
import { emptyOrders, applyOrderRead, applyOrderList } from '../src/orders.js';
import { orderStates } from '../src/orderStatus.js';
import { themeEnvironment } from './theme-environment.mjs';
import { viteFileUrlExternal, requireViteFileUrl } from './vite-file-url.mjs';
const require = createRequire(import.meta.url), { buildSync } = require('esbuild');
const text = node => ['string', 'number'].includes(typeof node) ? String(node) : React.Children.toArray(node?.props?.children).map(text).join('');
const flush = async () => { for (let i = 0; i < 50; i++) await Promise.resolve(); };
const codes = new Map();
function mounted(file, environment = {}) {
  if (!codes.has(file)) codes.set(file, buildSync({ entryPoints: [fileURLToPath(new URL(file, import.meta.url))], bundle: true, platform: 'node', format: 'cjs', write: false, external: [viteFileUrlExternal, 'react', 'react-dom', './useCrew.js', '../src/useCrew.js', '../src/deviceClient.js', './sse.js'], loader: { '.md': 'text', '.css': 'empty' } }).outputFiles[0].text);
  const frames = new Map(); let slots, cursor = 0, effects = [];
  const hooks = { ...React, useSyncExternalStore: (_subscribe, read) => read(), useImperativeHandle() {}, useId: () => 'test-id',
    useState(initial) { const i = cursor++; if (!(i in slots)) slots[i] = typeof initial === 'function' ? initial() : initial; return [slots[i], update => { slots[i] = typeof update === 'function' ? update(slots[i]) : update; }]; },
    useRef(initial) { const i = cursor++; return slots[i] ||= { current: initial }; },
    useCallback(fn, deps) { const i = cursor++, prior = slots[i]; if (!prior || deps.some((value, index) => value !== prior.deps[index])) slots[i] = { deps, value: fn }; return slots[i].value; },
    useEffect(fn, deps) { const i = cursor++, prior = slots[i]; if (!prior || !deps || deps.some((value, index) => value !== prior.deps[index])) effects.push(() => { prior?.cleanup?.(); slots[i] = { deps, cleanup: fn() }; }); },
  }; hooks.useLayoutEffect = hooks.useEffect;
  const module = { exports: {} };
  vm.runInNewContext(codes.get(file), { ...themeEnvironment, module, exports: module.exports, AbortController, document: { documentElement: { dataset: {}, style: { setProperty() {}, removeProperty() {} } }, addEventListener() {}, removeEventListener() {} }, window: { innerHeight: 844, location: { hash: '', pathname: '/m/', search: '', origin: 'https://fixture.invalid' }, requestAnimationFrame: fn => fn(), cancelAnimationFrame() {}, addEventListener() {}, removeEventListener() {} }, URL, URLSearchParams, Blob, crypto: { randomUUID: () => 'unique-test-id' }, setTimeout, clearTimeout, requestAnimationFrame: fn => fn(), cancelAnimationFrame() {},
    require: requireViteFileUrl(name => name === 'react' ? hooks : /useCrew\.js$/.test(name) ? (() => environment.crew) : /deviceClient\.js$/.test(name) ? { createDeviceClient: () => environment.client } : name === './sse.js' ? { subscribeSSE: environment.stream } : require(name)), ...environment });
  return { exports: module.exports, render(props, Component = module.exports.default) { if (props.source) Object.assign(props.source, { ...mobileSourceFixture(), ...props.source }); if (!frames.has(Component)) frames.set(Component, []); slots = frames.get(Component); cursor = 0; effects = []; const tree = Component(props); effects.forEach(fn => fn()); return tree; }, close() { for (const slots of frames.values()) for (const slot of slots) slot?.cleanup?.(); } };
}
const latest = (h, tree) => { const node = nodes(tree).find(n => n.type?.name === 'CrewGroupLatest'); return h.render(node.props, node.type); };
const group = extra => ({ enabled: true, connected: true, name: 'Example Home', members: ['Home Mouse'], messages: [], outbox: [], draft: '', unread: 0, ...extra });
const client = { deviceId: 'home', key: (...parts) => parts.join(':'), revision: () => 0, device: () => ({ state: 'ready' }), subscribe: () => () => {}, dispose() {} };
const crewFixture = () => ({ agents: { one: { displayName: 'One' } }, rooms: { one: { messages: [], disconnected: false } }, workspaces: [], avatars: {}, group: [], meetingRequests: [], meetingRequestsReady: true, meetingUpdates: { connection: 0, ids: {} }, profile: { name: '你' }, transport: 'ready', projectsReady: true, approvalStream: 'one', readOlder() {}, readOlderGroup() {}, noteKeep() {}, noteKeepGroup() {} });

async function app(t, enabled = true, meetings = []) {
  let stream; const calls = [], crew = crewFixture();
  const device = { ...client, readGroupNames: async () => ({ app: null, home: null }), api: async (route, options) => { calls.push({ route, options }); if (route === '/api/meetings') return { meetings }; if (route.startsWith('/api/meetings/')) return { messages: [] }; return group({ enabled }); } };
  const h = mounted('../mobile/MobileApp.jsx', { crew, client: device, stream: options => { stream = options; return { close() {} }; } }); t.after(h.close);
  const entry = h.render({ source: { session: () => ({ phase: 'connected', revision: 1 }) } });
  const render = () => h.render(entry.props, entry.type), all = () => nodes(render()).flatMap(node => node.type?.name === 'MobileCrewHeader' ? nodes(node.type(node.props)) : [node]);
  render(); await flush(); render(); await flush();
  const button = name => all().find(n => n.props.label === ({ '‹ 群': '返回群列表', '‹ 小机': '返回小机列表' }[name] || name) || (n.type === 'button' && text(n) === ({ '群': 'group', '小机': 'space' }[name] || name)));
  const groups = () => all().find(n => n.props.onSelect && n.props.homeGroup);
  const enter = name => { button('群').props.onClick(); groups().props.onSelect(name); render(); };
  return { h, crew, client: device, calls, all, render, button, groups, enter, event: value => stream.onEvent(value), view: () => all().find(n => n.props.onSend || n.props.group) };
}

test('group entry hides unconfigured home and distinguishes both sources and counts', t => {
  const h = mounted('../mobile/MobileGroups.jsx'); t.after(h.close);
  const selected = [];
  const props = { name: '工单群', connected: true, onSelect: id => selected.push(id), meetingRequests: [{ status: 'pending' }, { status: 'approved' }, { status: 'pending' }], homeGroup: group({ enabled: false }), meetings: { meetings: [], connected: true, listLoaded: true } };
  let tree = h.render(props); assert.equal(nodes(tree).filter(n => n.type === 'button').length, 1); assert.match(text(tree), /会议待批准 2/); assert.match(text(tree), /这台电脑上 Pitapat 自己的群/);
  tree = h.render({ ...props, homeGroup: group({ connected: false, unread: 3 }) }); assert.equal(nodes(tree).filter(n => n.type === 'button').length, 2); assert.match(text(tree), /Example Home经家里的桥看到的没连上 · 未读 3/);
  const card = nodes(tree).find(n => n.props.className === 'mobile-contact-card');
  assert.equal(nodes(card).filter(n => n.type === 'button').length, 2);
  for (const node of nodes(card).filter(n => n.type === 'button')) node.props.onClick();
  assert.deepEqual(selected, ['crew', 'home']);
});

test('actual mobile app passes persisted names to list, header and composer while mentions receive complete side identities', async t => {
  const a = await app(t);
  a.client.readGroupNames = async () => ({ app: '我们的工单群', home: '我们的家群' });
  a.crew.agents = { live: { displayName: '醒副窗' }, main: { displayName: '主窗', workspace: 'desk' } };
  a.crew.sideWindows = [{ id: 'live', displayName: '醒副窗', workspace: 'desk', side: { collected: false } }, { id: 'collected', displayName: '已收副窗', workspace: 'desk', side: { collected: true } }];
  a.crew.agentsReady = true;
  a.button('群').props.onClick(); a.render(); await flush();
  assert.equal(a.groups().props.name, '我们的工单群'); assert.equal(a.groups().props.homeGroup.name, '我们的家群');
  assert.match(text(a.groups().type(a.groups().props)), /我们的工单群.*我们的家群/);
  a.groups().props.onSelect('crew'); a.render(); await flush();
  assert.match(text(a.all().find(node => node.props.className === 'mobile-heading')), /我们的工单群/);
  const group = a.view(), tree = latest(a.h, a.h.render(group.props, group.type)), composer = nodes(tree).find(node => node.props.mentionAgents);
  assert.equal(composer.props.name, '我们的工单群'); assert.equal(composer.props.mentionAgents.collected.side.collected, true);
  assert.equal(composer.props.mentionAgents.live.workspace, 'desk');
  const phone = mounted('../mobile/MobileComposer.jsx'); t.after(phone.close);
  const props = { ...composer.props, value: '@', onChange() {} }, field = nodes(phone.render(props)).find(node => node.type === 'textarea');
  field.props.onSelect({ target: { value: props.value, selectionStart: 1, selectionEnd: 1 } });
  const menu = nodes(phone.render(props)).find(node => node.props.className === 'mobile-mention-menu');
  assert.deepEqual(nodes(menu).filter(node => node.type === 'button').map(text), ['主窗', '醒副窗']);
});

test('actual mobile meeting entry uses shared list, room state, notifications and reconnect with no room stream', async t => {
  const room = { id: 'room-a', topic: '会议甲', members: ['one'], status: 'paused', closing: null, nextSpeaker: 'one' };
  const a = await app(t, true, [room]); a.button('群').props.onClick();
  const listPage = a.groups().type(a.groups().props);
  const list = nodes(listPage).find(node => node.type?.name === 'MeetingList'); assert.ok(list);
  const rows = list.type(list.props);
  nodes(rows).find(node => node.props.className?.split(' ').includes('meeting-list-row')).props.onClick(); a.render(); await flush(); a.render();
  const meeting = () => a.all().find(node => node.type?.name === 'MobileMeetingRoom');
  assert.ok(meeting(), 'meeting page is connected to the mobile entry');
  assert.ok(meeting().props.meeting.room, 'selected meeting reaches the real state hook');
  assert.equal(meeting().props.meeting.room.id, 'room-a');
  assert.ok(a.calls.some(call => call.route === '/api/meetings/room-a/history?limit=200'));
  const count = a.calls.filter(call => call.route.startsWith('/api/meetings')).length;
  a.crew.meetingUpdates = { connection: 0, ids: { 'room-a': 1 } }; a.render(); await flush(); a.render();
  assert.equal(a.calls.filter(call => call.route.startsWith('/api/meetings')).length, count + 2);
  a.crew.projectsReady = false; a.render(); assert.equal(meeting().props.meeting.connected, false);
  a.crew.projectsReady = true; a.crew.meetingUpdates = { connection: 1, ids: { 'room-a': 1 } }; a.render(); await flush(); a.render();
  assert.equal(meeting().props.meeting.connected, true);
  assert.equal(a.calls.filter(call => call.route.startsWith('/api/meetings')).length, count + 4);
  a.button('‹ 群').props.onClick(); assert.ok(a.groups());
});

test('actual mobile app keeps home subscription across pages, increments unread and clears only on entering home', async t => {
  const a = await app(t); a.event({ type: 'message', message: { id: 'incoming', content: 'one', attachments: [] } });
  a.button('群').props.onClick(); assert.equal(a.groups().props.homeGroup.unread, 1);
  a.groups().props.onSelect('crew'); assert.equal(a.all().some(n => n.props['aria-label'] === '主导航'), false);
  a.event({ type: 'message', message: { id: 'next', content: 'two', attachments: [] } }); a.button('‹ 群').props.onClick(); assert.equal(a.groups().props.homeGroup.unread, 2);
  a.groups().props.onSelect('home'); a.render(); assert.equal(a.view().props.group.unread, 0); assert.equal(a.all().some(n => n.props['aria-label'] === '主导航'), false);
  a.button('‹ 群').props.onClick(); assert.equal(a.groups().props.homeGroup.unread, 0); assert.ok(a.all().some(n => n.props['aria-label'] === '主导航'));
});

test('actual mobile app keeps crew, home and window drafts distinct and sends group flag with one locked snapshot', async t => {
  const a = await app(t), sends = []; let finish;
  a.crew.send = (...args) => { sends.push(args); return new Promise(resolve => { finish = resolve; }); };
  a.all().find(n => n.props.onSelect).props.onSelect('one', 'home'); a.view().props.onChange('window draft'); a.button('‹ 小机').props.onClick();
  a.enter('crew'); a.view().props.onChange('crew draft'); a.view().props.onAddFiles([new File(['image'], 'picture.png')]);
  a.button('‹ 群').props.onClick(); a.enter('home'); a.view().props.group.setDraft('home draft'); a.button('‹ 群').props.onClick(); a.enter('crew');
  assert.equal(a.view().props.draft, 'crew draft'); assert.equal(a.view().props.attachments.length, 1);
  const sending = a.view().props.onSend(); a.view().props.onSend(); assert.equal(sends.length, 1); assert.equal(sends[0][0], 'group'); assert.equal(sends[0][3], true);
  a.view().props.onChange('new crew draft'); a.button('‹ 群').props.onClick(); a.enter('home'); finish(true); await sending; assert.equal(a.view().props.group.draft, 'home draft');
  a.button('‹ 群').props.onClick(); a.enter('crew'); assert.equal(a.view().props.draft, 'new crew draft'); assert.equal(a.view().props.attachments.length, 0);
  const failed = a.view().props.onSend(); finish(false); await failed; assert.equal(a.view().props.draft, 'new crew draft');
  a.button('‹ 群').props.onClick(); a.button('小机').props.onClick(); a.all().find(n => n.props.onSelect).props.onSelect('one', 'home'); assert.equal(a.view().props.draft, 'window draft');
});

test('actual mobile home uses original send route and disconnect disables composer without affecting local crew', async t => {
  const a = await app(t); a.enter('home'); a.view().props.group.setDraft('only home'); a.view().props.group.send(); await flush();
  const request = a.calls.find(call => call.options?.method === 'POST'); assert.equal(request.route, '/api/home-group/chat'); assert.deepEqual(JSON.parse(JSON.stringify(request.options.body)), { message: 'only home', clientMessageId: 'unique-test-id' });
  a.event({ type: 'connection', connected: false }); const state = a.view().props.group; assert.equal(state.connected, false); assert.equal(a.crew.transport, 'ready');
  const h = mounted('../mobile/MobileGroups.jsx'); t.after(h.close); const home = h.render({ group: state, client }, h.exports.MobileHomeGroup);
  const shared = h.render(home.props, home.type); assert.match(text(shared), /连不上家/);
  const adapter = nodes(shared).find(n => n.props.mentionAgents); const composer = h.render(adapter.props, adapter.type); assert.equal(composer.props.imagesAllowed, false); assert.equal(composer.props.disabled, true);
  const c = mounted('../mobile/MobileComposer.jsx'); t.after(c.close); const rendered = c.render(composer.props);
  assert.ok(nodes(rendered).find(n => n.type === 'textarea').props.disabled); assert.equal(nodes(rendered).some(n => n.type === 'input' || n.props.className === 'mobile-add-image'), false);
});

test('mobile member selection inserts at selection, retains suffix, focuses cursor and Enter remains native newline', t => {
  const h = mounted('../mobile/MobileComposer.jsx'); t.after(h.close); let next, cursor, focus = 0;
  const props = { value: 'ask @On next', connected: true, onChange: value => { next = value; }, mentionAgents: { one: { displayName: 'One' } } };
  const tree = h.render(props), field = nodes(tree).find(n => n.type === 'textarea');
  field.props.ref.current = { value: props.value, selectionStart: 7, selectionEnd: 7, style: {}, scrollHeight: 44, focus: () => focus++, setSelectionRange: (a, b) => { cursor = [a, b]; } };
  field.props.onSelect({ target: field.props.ref.current });
  nodes(h.render(props)).find(n => n.type === 'button' && text(n) === 'One').props.onClick();
  assert.equal(next, 'ask @One  next'); assert.deepEqual(cursor, [9, 9]); assert.equal(focus, 1);
  h.render(props).props.onKeyDown({ key: 'Enter', preventDefault() { throw Error('Enter must remain native newline'); } });
  assert.equal(nodes(h.render(props)).some(n => n.props.className === 'mobile-mention-menu'), false);
});

test('mobile crew uses shared plain rendering, authoritative meeting answer and scroll only while following', t => {
  const crew = crewFixture(), answered = []; crew.answerMeeting = (...args) => answered.push(args);
  const h = mounted('../mobile/MobileGroups.jsx'); t.after(h.close);
  const props = { name: '工单群', crew, client, connected: true, draft: '' }, render = () => latest(h, h.render(props, h.exports.MobileCrewGroup));
  const tree = render(), log = nodes(tree).find(n => n.props.role === 'log'), el = { scrollTop: 0, scrollHeight: 1200, clientHeight: 400, getBoundingClientRect: () => ({ top: 0 }), querySelector: () => null, querySelectorAll: () => [], listeners: {}, addEventListener(k, fn) { this.listeners[k] = fn; }, removeEventListener(k) { delete this.listeners[k]; }, end() { this.listeners.scrollend?.(); } }; log.props.ref.current = el;
  crew.group = []; render(); assert.equal(el.scrollTop, 1200); el.scrollHeight = 1700; log.props.onLoad(); assert.equal(el.scrollTop, 1700); log.props.onWheel({ deltaY: -120 }); el.scrollTop = 10; log.props.onScroll({ currentTarget: el }); el.end(); crew.group = []; render(); log.props.onLoad(); assert.equal(el.scrollTop, 10);
  const shared = nodes(tree).find(n => n.props.onAnswerMeeting); assert.equal(shared.props.onOpenLink, undefined);
  shared.props.onAnswerMeeting('request', { decision: 'approve' }); assert.equal(answered[0][0], 'request'); assert.equal(answered[0][1].decision, 'approve');
  props.connected = false; assert.equal(nodes(render()).find(n => n.props.onAnswerMeeting).props.meetingRequestsReady, false);
  crew.agentsReady = false; assert.equal(nodes(render()).find(n => n.props.mentionAgents).props.mentionReady, false);
  crew.agentsReady = true; assert.equal(nodes(render()).find(n => n.props.mentionAgents).props.mentionReady, true);
});

test('mobile crew header distinguishes initial load, empty, active and final orders without changing home header', async t => {
  const a = await app(t); a.crew.orders = []; a.crew.ordersReady = false; a.enter('crew');
  const summary = () => a.all().find(node => node.props.className === 'mobile-active-orders');
  assert.equal(text(summary()), '工单状态同步中');
  a.crew.ordersReady = true; assert.equal(text(summary()), '暂无活跃工单');
  a.crew.orders = [{ id: 'WO-closed', status: 'closed', updated_at: '2026-01-03' }, { id: 'WO-accepted', status: 'accepted', updated_at: '2026-01-04' }];
  assert.equal(text(summary()), 'WO-accepted · 已通过 · 等合并');
  a.crew.orders.push({ id: 'WO-one', status: 'in_progress', updated_at: '2026-01-05' });
  assert.equal(text(summary()), 'WO-one · 进行中 · +1');
  a.crew.orders.push({ id: 'WO-latest', status: 'rejected', updated_at: '2026-01-06' });
  assert.equal(text(summary()), 'WO-latest · 待修改 · +2'); assert.match(summary().props['aria-label'], /还有2张/);
  assert.deepEqual(a.crew.orders.map(order => order.id), ['WO-closed', 'WO-accepted', 'WO-one', 'WO-latest']);
  a.button('‹ 群').props.onClick(); a.enter('home');
  assert.equal(summary(), undefined); assert.equal(a.all().some(n => n.props.className === 'mobile-crew-members'), false);
  assert.equal(text(a.all().find(n => n.props.className === 'mobile-heading')), 'Example Home连着');
});

for (const status of ['closed', 'accepted']) test(`partial ${status} card cannot make the mobile header claim no active orders`, t => {
  const h = mounted('../mobile/MobileCrewHeader.jsx'); t.after(h.close);
  const summary = collection => text(nodes(h.render({ crew: { ...crewFixture(), orders: collection.items, ordersReady: collection.listSequence > 0 }, connected: true })).find(n => n.props.className === 'mobile-active-orders'));
  assert.equal(summary(emptyOrders), '工单状态同步中');
  const partial = applyOrderRead(emptyOrders, 'WO-final', [{ id: 'WO-final', status, updated_at: '2026-01-01' }], 1);
  assert.equal(partial.listSequence, 0);
  assert.equal(partial.items.length, status === 'closed' ? 0 : 1, 'a closed card never joins the resident copy');
  assert.equal(partial.latest['WO-final'].status, status);
  assert.equal(summary(partial), status === 'accepted' ? 'WO-final · 已通过 · 等合并' : '工单状态同步中');
  const active = applyOrderRead(partial, 'WO-active', [{ id: 'WO-active', status: 'in_progress', updated_at: '2026-01-02' }], 2);
  assert.equal(summary(active), status === 'accepted' ? 'WO-active · 进行中 · +1' : 'WO-active · 进行中');
  const finished = applyOrderRead(active, 'WO-active', [{ id: 'WO-active', status: 'closed', updated_at: '2026-01-03' }], 3);
  assert.equal(summary(finished), status === 'accepted' ? 'WO-final · 已通过 · 等合并' : '工单状态同步中');
  const complete = applyOrderList(finished, finished.items, 4);
  assert.equal(summary(complete), status === 'accepted' ? 'WO-final · 已通过 · 等合并' : '暂无活跃工单');
  assert.equal(summary(applyOrderList(complete, [], 5)), '暂无活跃工单');
});

test('every non-final order remains eligible and uses the shared card status label', t => {
  const h = mounted('../mobile/MobileCrewHeader.jsx'); t.after(h.close);
  for (const [status, label] of Object.entries(orderStates).filter(([status]) => status !== 'closed')) {
    const crew = { ...crewFixture(), ordersReady: true, orders: [{ id: 'WO-one', status, updated_at: '2026-01-01' }] };
    const tree = h.render({ crew, connected: true }); assert.equal(text(nodes(tree).find(n => n.props.className === 'mobile-active-orders')), `WO-one · ${label}`, status);
  }
});

test('mobile members share disconnected unknown, room precedence and read-only identity', t => {
  const h = mounted('../mobile/MobileCrewHeader.jsx'); t.after(h.close);
  const crew = { ...crewFixture(), ordersReady: true, orders: [], agents: { one: { displayName: 'One', state: 'idle' }, two: { state: 'busy' }, three: { displayName: 'Three', state: 'starting' } }, rooms: { one: { state: 'busy' }, two: { state: 'idle', disconnected: true } }, avatars: { one: '/portrait-one.png' } };
  const members = connected => nodes(h.render({ crew, connected })).find(n => n.props.className === 'mobile-crew-members');
  assert.match(text(members(true)), /OneWorkingtwoUnknownThreeWorking/);
  const disconnected = members(false); assert.doesNotMatch(text(disconnected), /Working|Idle/);
  assert.equal((text(disconnected).match(/Unknown/g) || []).length, 3);
  assert.deepEqual(nodes(disconnected).filter(n => n.props['data-member']).map(n => n.props['data-member']), ['one', 'two', 'three']);
  assert.equal(nodes(disconnected).find(n => n.type === 'img').props.src, '/portrait-one.png');
  assert.equal(nodes(disconnected).some(n => ['button', 'input', 'textarea'].includes(n.type) || n.props.onSaveAvatar || n.props.onRename || n.props.onArchive), false);
});

test('shared group keeps plain text and home default DOM is unchanged by omitted composer adapter', t => {
  const h = mounted('../src/GroupConversation.jsx'); t.after(h.close);
  const props = { deviceId: 'home', messages: [{ id: 'one', role: 'assistant', text: '[link](https://example.org)', date: '2026-01-01', name: 'One' }] };
  const html = renderToStaticMarkup(h.render(props)); assert.match(html, /\[link\]\(https:\/\/example.org\)/); assert.doesNotMatch(html, /<a\s/); assert.equal(h.render(props)[0].props.showTraces, false);
  const home = mounted('../src/HomeGroup.jsx'); t.after(home.close);
  const homeProps = { group: group({ setDraft() {}, send() {}, retry() {} }), client, active: true };
  const original = home.render(homeProps), composer = nodes(original).find(n => n.props.mentionAgents);
  assert.equal(composer.type.name, 'Composer'); assert.equal(renderToStaticMarkup(original), renderToStaticMarkup(home.render({ ...homeProps, ComposerComponent: composer.type })));
});
