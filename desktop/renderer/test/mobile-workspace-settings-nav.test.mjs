import test from 'node:test';
import assert from 'node:assert/strict';
import React from 'react';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';
import { mobileSourceFixture } from './mobile-source-fixture.mjs';
import { viteFileUrlExternal, requireViteFileUrl } from './vite-file-url.mjs';

const require = createRequire(import.meta.url), { buildSync } = require('esbuild');
const nodes = tree => !tree || typeof tree !== 'object' ? [] : [tree, ...React.Children.toArray(tree.props?.children).flatMap(nodes)];
const flush = async () => { for (let i = 0; i < 30; i++) await Promise.resolve(); };
let code;

function mountApp(environment, source) {
  code ??= buildSync({ entryPoints: [fileURLToPath(new URL('../mobile/MobileApp.jsx', import.meta.url))], bundle: true, platform: 'node', format: 'cjs', write: false, external: [viteFileUrlExternal, 'react', 'react-dom', '../src/useCrew.js', '../src/deviceClient.js', './sse.js'], loader: { '.css': 'empty', '.md': 'text' } }).outputFiles[0].text;
  const frames = new Map(); let slots, cursor = 0, effects = [];
  const hooks = { ...React, useSyncExternalStore: (_subscribe, read) => read(),
    useState(initial) { const i = cursor++; if (!(i in slots)) slots[i] = typeof initial === 'function' ? initial() : initial; return [slots[i], update => { slots[i] = typeof update === 'function' ? update(slots[i]) : update; }]; },
    useRef(initial) { const i = cursor++; return slots[i] ||= { current: initial }; },
    useCallback(fn, deps) { const i = cursor++, prior = slots[i]; if (!prior || deps.some((value, index) => value !== prior.deps[index])) slots[i] = { deps, value: fn }; return slots[i].value; },
    useEffect(fn, deps) { const i = cursor++, prior = slots[i]; if (!prior || !deps || deps.some((value, index) => value !== prior.deps[index])) effects.push(() => { prior?.cleanup?.(); slots[i] = { deps, cleanup: fn() }; }); } };
  hooks.useLayoutEffect = hooks.useEffect;
  const module = { exports: {} };
  const context = { module, exports: module.exports, URL, URLSearchParams, Blob, AbortController, setTimeout, clearTimeout, setInterval, clearInterval, queueMicrotask,
    require: requireViteFileUrl(name => name === 'react' ? hooks : /useCrew\.js$/.test(name) ? (() => environment.crew) : /deviceClient\.js$/.test(name) ? { createDeviceClient: () => environment.client } : name === './sse.js' ? { subscribeSSE: () => ({ close() {} }) } : require(name)), ...environment };
  vm.runInNewContext(code, context);
  const render = (props, Component) => { if (!frames.has(Component)) frames.set(Component, []); slots = frames.get(Component); cursor = 0; effects = []; const tree = Component(props); effects.forEach(fn => fn()); return tree; };
  const entry = render({ source: { ...source, session: () => ({ phase: 'connected', revision: 1 }) } }, module.exports.default);
  return { context, render: () => render(entry.props, entry.type), close() { for (const frame of frames.values()) for (const slot of frame) slot?.cleanup?.(); } };
}

function phoneBrowser() {
  const window = new EventTarget(), entries = [{ state: null }];
  let index = 0;
  window.location = { origin: 'https://home.example', pathname: '/m/', search: '', hash: '' };
  window.navigator = {};
  window.history = {
    get state() { return entries[index].state; },
    replaceState(state) { entries[index] = { state }; },
    pushState(state) { entries.splice(index + 1, entries.length, { state }); index += 1; },
    back() { this.go(-1); },
    go(step) {
      if (!entries[index + step]) return;
      index += step;
      queueMicrotask(() => window.dispatchEvent(Object.assign(new Event('popstate'), { state: entries[index].state })));
    },
  };
  return { window, at: () => index };
}

function scene(t) {
  const browser = phoneBrowser();
  const device = { id: 'home', kind: 'web', state: 'ready', capabilities: [] };
  const client = { deviceId: 'home', key: (...parts) => JSON.stringify(parts), device: () => device, fileService: {}, projectService: {}, revision: () => 0, subscribe: () => () => {}, api: async route => route === '/api/meetings' ? { meetings: [] } : { enabled: false }, dispose() {} };
  const crew = { meetingUpdates: { connection: 0, ids: {} }, agentsReady: true, rooms: {}, avatars: {}, orders: [], meetingRequests: [], transport: 'ready', projectsReady: true, projectRevision: 1, refreshOrders() {},
    agents: { one: { displayName: '一号', transport: 'local', launchReady: true } }, workspaces: [{ id: 'desk', displayName: '桌面', windows: ['one'] }] };
  const source = mobileSourceFixture();
  const app = mountApp({ crew, client, window: browser.window }, source); t.after(app.close);
  const find = name => nodes(app.render()).find(node => node.type?.name === name);
  const back = async () => { browser.window.history.back(); await flush(); app.render(); await flush(); app.render(); };
  app.render(); app.render();
  return { app, crew, client, browser, find, back, device: source.devices()[0], layer: () => find('MobileWorkspaceSettings')?.props.layer };
}

test('从小机列表进工作区设置：打开那台的工作区；待保存时系统返回挡住并补回条目，再返回仍只退一层', async t => {
  const s = scene(t);
  s.find('MobileWindows').props.onWorkspaceSettings('home', 'desk'); s.app.render();
  const { target } = s.layer();
  assert.equal(target.workspace.id, 'desk'); assert.equal(target.client, s.client); assert.equal(target.crew, s.crew); assert.equal(s.browser.at(), 1);
  s.layer().leave.current = () => {};
  await s.back();
  assert.ok(s.layer(), 'a pending document keeps the layer open'); assert.equal(s.browser.at(), 1, 'the history entry is put back');
  s.layer().leave.current = () => s.layer().close();
  await s.back();
  assert.equal(s.layer(), undefined); assert.ok(s.find('MobileWindows')); assert.equal(s.browser.at(), 0);
});

test('私聊页窗口设置顶上那行进得去，返回只关工作区设置这一层', async t => {
  const s = scene(t);
  s.find('MobileWindows').props.onSelect('one', 'home'); s.app.render();
  nodes(s.app.render()).find(node => node.type?.name === 'MobileWindowMenu').props.onSettings(); s.app.render();
  const link = s.find('WindowSettings').props.workspaceLink;
  assert.equal(link.props.workspace.id, 'desk');
  link.props.onOpen('desk'); s.app.render();
  assert.equal(s.layer().target.fromWindow, 'one'); assert.equal(s.browser.at(), 3);
  await s.back();
  assert.equal(s.layer(), undefined); assert.ok(s.find('WindowSettings'), 'window settings stay open underneath'); assert.equal(s.browser.at(), 2);
});

test('选中收起的副窗：工作区默认不回它，窗口设置顶上那行照样进它的工作区', async t => {
  const s = scene(t);
  s.crew.agents = { ...s.crew.agents, side: { displayName: '副窗', transport: 'local', launchReady: true } };
  s.crew.sideWindows = [{ id: 'side', workspace: 'desk', side: { collected: true } }];
  s.find('MobileWindows').props.onSelect('side', 'home'); s.app.render();
  nodes(s.app.render()).find(node => node.type?.name === 'MobileWindowMenu').props.onSettings(); s.app.render();
  const link = s.find('WindowSettings').props.workspaceLink;
  assert.equal(link.props.workspace?.id, 'desk');
  link.props.onOpen('desk'); s.app.render();
  assert.equal(s.layer().target.fromWindow, 'side');
});

test('工作区没了，工作区设置自己关，历史退回原位', async t => {
  const s = scene(t);
  s.find('MobileWindows').props.onWorkspaceSettings('home', 'desk'); s.app.render(); assert.equal(s.browser.at(), 1);
  s.crew.workspaces = []; s.app.render(); s.app.render(); await flush(); s.app.render();
  assert.equal(s.layer(), undefined); assert.ok(s.find('MobileWindows')); assert.equal(s.browser.at(), 0);
});

test('从私聊进来归档了所属工作区：回小机列表，历史条目不多不少', async t => {
  const s = scene(t);
  s.find('MobileWindows').props.onSelect('one', 'home'); s.app.render();
  nodes(s.app.render()).find(node => node.type?.name === 'MobileWindowMenu').props.onSettings(); s.app.render();
  s.find('WindowSettings').props.workspaceLink.props.onOpen('desk'); s.app.render(); assert.equal(s.browser.at(), 3);
  s.find('MobileWorkspaceSettings').props.onLeaveWindow(); s.layer().close(); s.app.render(); await flush(); s.app.render(); await flush(); s.app.render();
  assert.equal(s.layer(), undefined); assert.equal(s.find('WindowSettings'), undefined); assert.equal(s.find('MobileConversation'), undefined);
  assert.ok(s.find('MobileWindows')); assert.equal(s.browser.at(), 0);
});

test('从设备·状态进的私聊里归档了所属工作区：也回小机列表，不留在设备·状态', async t => {
  const s = scene(t);
  s.find('MobileHomeHeader').props.onDashboard(); s.app.render();
  s.find('MobileDashboard').props.onSelect('device'); s.app.render();
  s.find('MobileDashboard').props.onHistory('one'); s.app.render();
  nodes(s.app.render()).find(node => node.type?.name === 'MobileWindowMenu').props.onSettings(); s.app.render();
  s.find('WindowSettings').props.workspaceLink.props.onOpen('desk'); s.app.render(); assert.equal(s.browser.at(), 5);
  s.find('MobileWorkspaceSettings').props.onLeaveWindow(); s.layer().close(); s.app.render(); await flush(); s.app.render(); await flush(); s.app.render();
  assert.equal(s.layer(), undefined); assert.equal(s.find('MobileDashboard'), undefined); assert.equal(s.find('MobileConversation'), undefined);
  assert.ok(s.find('MobileWindows')); assert.equal(s.browser.at(), 0);
});

test('目标设备在看着的时候掉线：工作区设置退一层、历史退回；切到后台那次标的掉线不算', async t => {
  const s = scene(t);
  s.find('MobileWindows').props.onWorkspaceSettings('home', 'desk'); s.app.render(); assert.equal(s.browser.at(), 1);
  s.app.context.document = { visibilityState: 'hidden' }; s.device.state = 'offline';
  s.app.render(); await flush(); s.app.render();
  assert.ok(s.layer(), 'going to the background keeps the layer'); assert.equal(s.browser.at(), 1);
  s.app.context.document.visibilityState = 'visible';
  s.app.render(); s.app.render(); await flush(); s.app.render();
  assert.equal(s.layer(), undefined); assert.ok(s.find('MobileWindows')); assert.equal(s.browser.at(), 0);
});
