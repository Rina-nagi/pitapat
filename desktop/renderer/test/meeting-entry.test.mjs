import test from 'node:test';
import assert from 'node:assert/strict';
import React from 'react';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';
import { controlNodes as nodes, controlReact } from './control-fixture.mjs';

const require = createRequire(import.meta.url), { build } = require('esbuild');
const code = (await build({ entryPoints: [fileURLToPath(new URL('../src/main.jsx', import.meta.url))], bundle: true, platform: 'node', format: 'cjs', write: false, external: ['react', 'react-dom'], loader: { '.css': 'empty', '.md': 'text' }, plugins: [{ name: 'meeting-entry-boundaries', setup(build) {
  build.onResolve({ filter: /^react-dom\/client$/ }, () => ({ path: 'root', namespace: 'fixture' }));
  build.onResolve({ filter: /^\.\/useCrew\.js$/ }, () => ({ path: 'crew', namespace: 'fixture' }));
  build.onResolve({ filter: /^\.\/useHomeGroup\.js$/ }, () => ({ path: 'home', namespace: 'fixture' }));
  build.onLoad({ filter: /.*/, namespace: 'fixture' }, ({ path }) => ({ contents: path === 'root' ? 'export const createRoot = () => ({ render(value) { globalThis.root = value; } });' : path === 'home' ? 'export default () => ({enabled:false});' : 'export default () => globalThis.crew;', loader: 'js' }));
} }] })).outputFiles[0].text;
const flush = async () => { for (let i = 0; i < 40; i++) await Promise.resolve(); };

function fixture(t) {
  const room = { id: 'created', topic: '一起商量', members: ['a'], status: 'paused', closing: null }, calls = [];
  let failSend = true, currentRooms = [], creates = 0;
  const crew = { meetingUpdates: { connection: 0, ids: {} }, agents: { a: { displayName: '甲', transport: 'local' } }, sideWindows: [{ id: 'collected', displayName: '乙 · 收起副窗', side: { collected: true } }], avatars: {}, rooms: {}, workspaces: [], group: [], orders: [], quotas: {}, sessions: {}, profile: { name: '人' }, transport: 'ready', projectsReady: true,
    async requestMeeting(input) { creates++; assert.deepEqual(JSON.parse(JSON.stringify(input)), { topic: room.topic, members: ['a'] }); currentRooms = [room]; return room; },
  };
  const client = { deviceId: 'fixture', key: (...parts) => parts.join(':'), revision: () => 0, subscribe: () => () => {}, device: () => ({ id: 'fixture', kind: 'local', state: 'ready', capabilities: [] }), api: async (route, options) => {
    calls.push({ route, options });
    if (route === '/api/meetings') return { meetings: currentRooms };
    if (route.includes('/history')) return { messages: [] };
    if (route.endsWith('/chat')) { if (failSend) throw Error('opening failed'); return { ok: true }; }
    throw Error(`Unexpected route: ${route}`);
  } };
  const slots = [], cleanups = []; let cursor = 0, effects = [];
  const effect = (fn, deps) => { const i = cursor++, prior = slots[i]; if (!prior || !deps || deps.some((value, at) => value !== prior[at])) { slots[i] = deps; effects.push(() => { cleanups[i]?.(); cleanups[i] = fn(); }); } };
  const hooks = { ...React, useSyncExternalStore: (_subscribe, read) => read(), useEffect: effect, useLayoutEffect: effect, useRef(value) { const i = cursor++; return slots[i] ||= { current: value }; }, useState(value) { const i = cursor++; if (!(i in slots)) slots[i] = typeof value === 'function' ? value() : value; return [slots[i], next => { slots[i] = typeof next === 'function' ? next(slots[i]) : next; }]; } };
  const context = { AbortController, crew, document: { getElementById() {} }, window: { matchMedia: () => ({ matches: false, addEventListener() {}, removeEventListener() {} }) }, localStorage: { getItem() { return null; }, setItem() {} }, setTimeout, clearTimeout, module: { exports: {} }, exports: {}, require: name => name === 'react' ? controlReact(hooks) : require(name) };
  vm.runInNewContext(code, context); t.after(() => cleanups.forEach(fn => fn?.()));
  let props = {};
  const render = (next = {}) => { props = { ...props, ...next }; cursor = 0; effects = []; const tree = context.root.props.Component({ client, ...props }); effects.forEach(fn => fn()); return nodes(tree); };
  return { render, calls, crew, rooms: value => { currentRooms = value; }, creates: () => creates, allowSend: () => { failSend = false; } };
}

test('desktop sidebar opens the actual all-meetings page, selects a room and creates from the lobby', async t => {
  const h = fixture(t); h.rooms([{ id: 'first', topic: '第一会', members: ['a'], status: 'open' }]);
  h.render(); await flush();
  const text = node => typeof node === 'string' ? node : React.Children.toArray(node?.props?.children).map(text).join('');
  h.render().find(node => node.type === 'button' && text(node) === 'group').props.onClick();
  const sidebar = () => h.render().find(node => node.type?.name === 'MeetingList');
  assert.ok(sidebar(), 'group sidebar contains the meeting entry'); assert.equal(typeof sidebar().props.onViewAll, 'function'); sidebar().props.onViewAll();
  let lobby = h.render().find(node => node.type?.name === 'MeetingLobby'); assert.ok(lobby);
  assert.equal(h.render().some(node => node.type?.name === 'MeetingRoom'), false);
  assert.equal(lobby.props.meeting.meetings[0].topic, '第一会');
  const list = nodes(lobby.type(lobby.props)).find(node => node.type?.name === 'MeetingList');
  const row = nodes(list.type(list.props)).find(node => node.type === 'button' && node.props.className.includes('meeting-list-row'));
  assert.equal(typeof row.props.onClick, 'function'); row.props.onClick();
  h.render(); await flush(); const selected = h.render().find(node => node.type?.name === 'MeetingRoom');
  assert.ok(selected, 'clicking the lobby row opens its meeting'); assert.equal(selected.props.meeting.room.id, 'first');
  sidebar().props.onViewAll(); h.render(); await flush();
  lobby = h.render().find(node => node.type?.name === 'MeetingLobby');
  const start = nodes(lobby.type(lobby.props)).find(node => node.type === 'button' && text(node) === '开一个会');
  assert.equal(typeof start.props.onClick, 'function'); start.props.onClick();
  const create = h.render().find(node => node.type?.name === 'SidebarCreateDialog'); assert.equal(create.props.kind, 'meeting');
  await create.props.onRequestMeeting({ topic: '一起商量', members: ['a'], opening: '开场白' });
  h.render(); await flush(); assert.equal(h.render().find(node => node.type?.name === 'MeetingRoom').props.meeting.room.id, 'created');
});

test('choosing a meeting from an inactive device sidebar activates that device', async t => {
  const h = fixture(t), activated = []; h.rooms([{ id: 'first', topic: '第一会', members: ['a'], status: 'open' }]);
  h.render({ active: false, sidebarTab: 'group', onActivateDevice: id => activated.push(id) }); await flush();
  const sidebar = () => h.render().find(node => node.type?.name === 'MeetingList');
  sidebar().props.onViewAll(); assert.deepEqual(activated, ['fixture']);
  sidebar().props.onSelect('first'); assert.deepEqual(activated, ['fixture', 'fixture']);
});

test('real hook keeps inactive history unread and reads it when that device becomes active again', async t => {
  const h = fixture(t); h.rooms([{ id: 'first', topic: '第一会', members: ['a'], status: 'open' }]);
  h.render({ active: false, sidebarTab: 'group' }); await flush();
  h.render().find(node => node.type?.name === 'MeetingList').props.onSelect('first'); h.render(); await flush();
  const histories = () => h.calls.filter(call => call.route.includes('/history')).length;
  assert.equal(histories(), 0);
  h.render({ active: true }); await flush(); assert.equal(histories(), 1);
  h.render({ active: false }); h.crew.meetingUpdates = { connection: 0, ids: { first: 1 } }; h.render(); await flush();
  assert.equal(histories(), 1);
  h.render({ active: true }); await flush(); assert.equal(histories(), 2);
  assert.equal(h.render().find(node => node.type?.name === 'MeetingRoom').props.meeting.historyLoaded, true);
});

test('real meeting hook rereads both resources when connection advances without a rendered not-ready state', async t => {
  const h = fixture(t); h.rooms([{ id: 'first', topic: '第一会', members: ['a'], status: 'open' }]);
  h.render(); await flush();
  const text = node => typeof node === 'string' ? node : React.Children.toArray(node?.props?.children).map(text).join('');
  h.render().find(node => node.type === 'button' && text(node) === 'group').props.onClick();
  h.render().find(node => node.type?.name === 'MeetingList').props.onSelect('first'); h.render(); await flush();
  h.calls.length = 0; h.crew.meetingUpdates = { connection: 1, ids: {} }; h.render(); await flush();
  assert.deepEqual(h.calls.map(call => call.route), ['/api/meetings', '/api/meetings/first/history?limit=200']);
});

test('actual desktop entry creates once, opens the created room on first-message failure and retries chat only', async t => {
  const h = fixture(t); h.render(); await flush();
  const text = node => typeof node === 'string' ? node : React.Children.toArray(node?.props?.children).map(text).join('');
  h.render().find(node => node.type === 'button' && text(node) === 'group').props.onClick();
  h.render().find(node => node.type?.name === 'MeetingList').props.onCreate();
  const create = h.render().find(node => node.type?.name === 'SidebarCreateDialog');
  assert.equal(create.props.kind, 'meeting'); assert.equal(create.props.agents.collected.displayName, '乙 · 收起副窗');
  await create.props.onRequestMeeting({ topic: '一起商量', members: ['a'], opening: '开场白' });
  h.render(); await flush();
  let page = h.render().find(node => node.type?.name === 'MeetingRoom');
  assert.equal(page.props.meeting.room.id, 'created'); assert.equal(page.props.meeting.draft, '开场白'); assert.match(page.props.meeting.actionError, /没发出去.*opening failed/);
  assert.equal(h.creates(), 1); assert.equal(h.calls.filter(call => call.route.endsWith('/chat')).length, 1);
  h.allowSend(); assert.equal(await page.props.meeting.send(), true);
  page = h.render().find(node => node.type?.name === 'MeetingRoom'); assert.equal(page.props.meeting.draft, '');
  assert.equal(h.creates(), 1); assert.equal(h.calls.filter(call => call.route.endsWith('/chat')).length, 2);
});
