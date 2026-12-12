import test from 'node:test';
import { mobileSourceFixture } from './mobile-source-fixture.mjs';
import { flush as boardFlush, mounted as boardMounted, nodes as boardNodes, text as boardText } from './board-test-harness.mjs';
import assert from 'node:assert/strict';
import React from 'react';
import { avatarFor } from '../src/avatars.js';
import { renderToStaticMarkup } from 'react-dom/server';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';
import { themeEnvironment } from './theme-environment.mjs';
import { viteFileUrlExternal, requireViteFileUrl } from './vite-file-url.mjs';
const require = createRequire(import.meta.url), { buildSync } = require('esbuild');
const nodes = tree => !tree || typeof tree !== 'object' ? [] : [tree, ...React.Children.toArray(tree.props?.children).flatMap(nodes)];
const text = node => ['string', 'number'].includes(typeof node) ? String(node) : React.Children.toArray(node?.props?.children).map(text).join('');
const flush = async () => { for (let i = 0; i < 30; i++) await Promise.resolve(); };
const codes = new Map();
const headerNodes = tree => nodes(tree).flatMap(node => ['MobileCrewHeader', 'MobileHomeHeader'].includes(node.type?.name) ? nodes(node.type(node.props)) : [node]);
const buttonFor = (tree, label) => headerNodes(tree).find(n => n.props.label === ({ '‹ 小机': '返回小机列表', '‹ 群': '返回群列表', '‹ Dashboard': '返回Dashboard' }[label] || label) || ((n.type === 'button' || n.type?.name === 'Button') && text(n) === ({ '小机': 'space', '群': 'group' }[label] || label)));
function mounted(file, environment = {}) {
  if (!codes.has(file)) codes.set(file, buildSync({ entryPoints: [fileURLToPath(new URL(file, import.meta.url))], bundle: true, platform: 'node', format: 'cjs', write: false, external: [viteFileUrlExternal, 'react', 'react-dom', './useCrew.js', '../src/useCrew.js', '../src/deviceClient.js', './sse.js'], loader: { '.css': 'empty', '.md': 'text' } }).outputFiles[0].text);
  const frames = new Map(); let slots, cursor = 0, effects = [];
  const hooks = { ...React, useSyncExternalStore: (_subscribe, read) => read(), useState(initial) { const i = cursor++; if (!(i in slots)) slots[i] = typeof initial === 'function' ? initial() : initial; return [slots[i], update => { slots[i] = typeof update === 'function' ? update(slots[i]) : update; }]; }, useRef(initial) { const i = cursor++; return slots[i] ||= { current: initial }; }, useCallback(fn, deps) { const i = cursor++, prior = slots[i]; if (!prior || deps.some((value, index) => value !== prior.deps[index])) slots[i] = { deps, value: fn }; return slots[i].value; }, useEffect(fn, deps) { const i = cursor++, prior = slots[i]; if (!prior || !deps || deps.some((value, index) => value !== prior.deps[index])) effects.push(() => { prior?.cleanup?.(); slots[i] = { deps, cleanup: fn() }; }); } }; hooks.useLayoutEffect = hooks.useEffect;
  const module = { exports: {} };
  vm.runInNewContext(codes.get(file), { ...themeEnvironment, document: { documentElement: { dataset: {}, style: { setProperty() {}, removeProperty() {} } }, addEventListener() {}, removeEventListener() {} }, module, exports: module.exports, URL, Blob, AbortController, setTimeout, clearTimeout, setInterval, clearInterval, require: requireViteFileUrl(name => name === 'react' ? hooks : /useCrew\.js$/.test(name) ? (() => environment.crew) : /deviceClient\.js$/.test(name) ? { createDeviceClient: () => environment.client } : name === './sse.js' ? { subscribeSSE: () => ({ close() {} }) } : require(name)), ...environment });
  return { exports: module.exports, render(props, Component = module.exports.default) { if (props.source) Object.assign(props.source, { ...mobileSourceFixture(), ...props.source }); if (!frames.has(Component)) frames.set(Component, []); slots = frames.get(Component); cursor = 0; effects = []; const tree = Component(props); effects.forEach(fn => fn()); return tree; }, preview(props, Component) { if (!frames.has(Component)) frames.set(Component, []); slots = frames.get(Component); const saved = slots.slice(); cursor = 0; effects = []; const tree = Component(props); slots.splice(0, slots.length, ...saved); effects = []; return tree; }, close() { for (const slots of frames.values()) for (const slot of slots) slot?.cleanup?.(); } };
}
const device = { id: 'home', kind: 'local', state: 'ready', capabilities: ['files-image'] };
const client = { deviceId: 'home', key: (...parts) => JSON.stringify(parts), device: () => device, fileService: {}, projectService: {}, revision: () => 0, subscribe: () => () => {}, api: async route => route === '/api/meetings' ? { meetings: [] } : { enabled: false }, dispose() {} };
const crew = { meetingUpdates: { connection: 0, ids: {} }, agents: {}, agentsReady: true, rooms: {}, workspaces: [], avatars: {}, orders: [], meetingRequests: [], transport: 'ready', projectsReady: true, projectRevision: 4, refreshOrders() {} };

test('dashboard has exactly seven entries, connected device pages and every entry, the guide included, opens its own page', t => {
  const h = mounted('../mobile/MobileDashboard.jsx'); t.after(h.close); const selected = [], props = { client, crew, onSelect: id => selected.push(id) };
  let tree = h.render(props); assert.match(tree.props.className, /\bmobile-page\b/); assert.equal(tree.props['aria-label'], 'Dashboard'); const buttons = nodes(tree).filter(n => n.type === 'button'); assert.equal(buttons.length, 7);
  assert.deepEqual(buttons.map(text), ['文件 · 只读', '设备·状态', '日志', '用量', '看板正在读取…', '手机设置', '用户指南']);
  for (const id of ['device', 'logs', 'usage']) { const shown = h.render({ ...props, view: id }), page = id === 'device' ? shown.props.children : shown; assert.equal(page.type.name, 'DevicePage'); assert.equal(page.props.mobileView, id); }
  assert.equal(h.render({ ...props, view: 'device' }).type.name, 'MobileKeptPage', 'the device page keeps its scroll across window round trips');
  assert.equal(h.render({ ...props, view: 'settings' }).type.name, 'MobileSettings');
  buttons[0].props.onClick(); buttons[4].props.onClick(); assert.deepEqual(selected, ['files', 'work']);
  buttons[6].props.onClick(); assert.deepEqual(selected, ['files', 'work', 'guide']); assert.equal(h.render({ ...props, view: 'guide' }).type.name, 'MobileGuides');
});

test('the guide page picks one of the three desktop guides and shows its text, with no tour or home buttons', t => {
  const h = mounted('../mobile/MobileDashboard.jsx'); t.after(h.close); const Guides = h.render({ client, crew, view: 'guide' }).type;
  let page = h.render({}, Guides); const tabs = () => nodes(page).filter(n => n.props?.['aria-pressed'] !== undefined), shown = () => nodes(page).find(n => n.type?.name === 'DocumentRenderer');
  assert.equal(page.props['aria-label'], '用户指南'); assert.match(page.props.className, /\bmobile-page\b/);
  assert.deepEqual(tabs().map(text), ['使用指南', '常见问题', '从别的工具搬过来']); assert.deepEqual(tabs().map(n => n.props['aria-pressed']), [true, false, false]);
  const usage = shown().props.markdown; assert.ok(usage.length > 500 && usage.startsWith('#'));
  tabs()[2].props.onClick(); page = h.render({}, Guides); assert.deepEqual(tabs().map(n => n.props['aria-pressed']), [false, false, true]);
  assert.notEqual(shown().props.markdown, usage); assert.equal(shown().props.title, '从别的工具搬过来.md');
  assert.doesNotMatch(text(page), /再看一遍引导|返回首页|Preview only|not connected/);
});

test('dashboard passes the original single-device file services and capabilities, and replaces inspector with mobile board', t => {
  const h = mounted('../mobile/MobileDashboard.jsx'); t.after(h.close);
  const files = h.render({ view: 'files', client, crew, connected: true }); assert.equal(files.type.name, 'FileBrowser'); assert.equal(files.props.readOnly, true); assert.equal(files.props.files, client.fileService); assert.equal(files.props.projects, client.projectService); assert.equal(files.props.devices.length, 1); assert.equal(files.props.devices[0], device); assert.equal(files.props.deviceClient, undefined);
  const work = h.render({ view: 'work', client, crew, boardData: { revision: 0, undelivered: {} } }); assert.equal(work.type.name, 'MobileBoard'); assert.equal(work.props.api, client.api); assert.equal(work.props.onSaveAvatar, undefined); assert.equal(work.props.orders, undefined);
});

test('actual mobile navigation hides the bottom bar on dashboard subpages and returns to the dashboard', async t => {
  const h = mounted('../mobile/MobileApp.jsx', { crew, client }); t.after(h.close); const entry = h.render({ source: { session: () => ({ phase: 'connected', revision: 1 }) } });
  const render = () => h.render(entry.props, entry.type), button = label => buttonFor(render(), label);
  render(); await flush(); button('Dashboard').props.onClick();
  const dashboard = nodes(render()).find(n => n.props.onSelect && n.props.client === client); dashboard.props.onSelect('files');
  assert.equal(nodes(render()).some(n => n.props['aria-label'] === '主导航'), false); assert.ok(button('‹ Dashboard')); assert.match(text(render()), /文件 · 只读/);
  button('‹ Dashboard').props.onClick(); assert.equal(nodes(render()).some(n => n.props['aria-label'] === '主导航'), false); assert.ok(nodes(render()).some(n => n.props.onSelect && n.props.client === client));
  button('返回列表').props.onClick(); assert.ok(nodes(render()).some(n => n.props['aria-label'] === '主导航')); assert.ok(nodes(render()).some(n => n.type?.name === 'MobileWindows'));
  button('Dashboard').props.onClick(); nodes(render()).find(n => n.props.onSelect && n.props.client === client).props.onSelect('guide');
  assert.ok(nodes(render()).some(n => n.type === 'strong' && text(n) === '用户指南')); assert.equal(nodes(render()).find(n => n.type?.name === 'MobileDashboard').props.view, 'guide');
  button('‹ Dashboard').props.onClick(); assert.equal(nodes(render()).find(n => n.type?.name === 'MobileDashboard').props.view, 'home');
});

test('mobile board navigation and draft owner survive reply back and clear only on confirmed send', async t => {
  const h = mounted('../mobile/MobileApp.jsx', { crew, client }); t.after(h.close);
  const entry = h.render({ source: { session: () => ({ phase: 'connected', revision: 1 }) } });
  const render = () => h.render(entry.props, entry.type), dash = () => nodes(render()).find(n => n.type?.name === 'MobileDashboard');
  render(); buttonFor(render(), 'Dashboard').props.onClick(); dash().props.onSelect('work');
  dash().props.onOpenThread('主线'); const ask = { id: 'one', thread: '主线', text: '问题' }; dash().props.onReply(ask);
  dash().props.onDraftChange('one', draft => ({ ...draft, text: '留下草稿' }));
  buttonFor(render(), '返回线详情').props.onClick(); assert.deepEqual({ ...dash().props.boardTop }, { kind: 'thread', name: '主线' }); assert.equal(dash().props.boardAsk, null);
  dash().props.onReply(ask); assert.equal(dash().props.boardData.drafts.get('one').text, '留下草稿');
  const onSent = dash().props.onSent; dash().props.onDraftChange('one', draft => ({ ...draft, text: '' })); onSent(ask, ['missed']);
  assert.equal(dash().props.boardAsk, null); assert.deepEqual({ ...dash().props.boardTop }, { kind: 'thread', name: '主线' }); assert.deepEqual([...dash().props.boardData.undelivered.one], ['missed']);
  dash().props.onReply(ask); assert.equal(dash().props.boardData.drafts.get('one').text, '');
  buttonFor(render(), '返回线详情').props.onClick(); buttonFor(render(), '返回看板').props.onClick(); assert.equal(dash().props.boardTop, undefined);
  buttonFor(render(), '‹ Dashboard').props.onClick(); dash().props.onSelect('work'); assert.equal(dash().props.boardData.drafts.size, 0);
});

test('mobile agreement opens the real reply without overwriting an unsent draft and seeds only new or empty drafts', async t => {
  const ask = { id: 'one', thread: '主线', text: '问题', asked_by: 'gone', state: 'open' };
  const deviceClient = { ...client, api: async route => route === '/api/asks' ? { asks: [ask] } : route === '/api/asks/recipients' ? { recipients: [{ id: 'other', name: '另一只' }] } : ['/api/threads', '/api/projects'].includes(route) ? [] : client.api(route) };
  const h = mounted('../mobile/MobileApp.jsx', { crew, client: deviceClient });
  const entry = h.render({ source: { session: () => ({ phase: 'connected', revision: 1 }) } });
  const render = () => h.render(entry.props, entry.type), dash = () => nodes(render()).find(n => n.type?.name === 'MobileDashboard');
  const dashboard = boardMounted('../mobile/MobileDashboard.jsx', {}), board = boardMounted('../mobile/MobileBoard.jsx', {}), card = boardMounted('../mobile/MobilePendingCard.jsx', {}), reply = boardMounted('../mobile/MobileAskReply.jsx', {});
  t.after(() => { reply.close(); card.close(); board.close(); dashboard.close(); h.close(); });
  const page = () => dashboard.render(dash().props);
  const click = async label => {
    const current = page(); assert.equal(current.type.name, 'MobileBoard');
    board.render(current.props); await boardFlush();
    const pending = boardNodes(board.render()).find(n => n.type?.name === 'MobilePendingCard');
    assert.ok(pending);
    const action = boardNodes(card.render(pending.props)).find(n => n.type === 'button' && boardText(n) === label);
    assert.ok(action); action.props.onClick(); page();
  };
  const field = () => { const current = page(); assert.equal(current.type.name, 'MobileAskReply'); return boardNodes(reply.render(current.props)).find(n => n.props.id === 'mobile-reply-text'); };
  const back = () => page().props.onBack();
  render(); buttonFor(render(), 'Dashboard').props.onClick(); dash().props.onSelect('work');
  await click('回复'); assert.equal(field().props.value, '');
  field().props.onChange({ target: { value: '先等等' } }); back();
  assert.equal(dash().props.boardAsk, null);
  await click('同意'); assert.equal(field().props.value, '先等等', 'agreement must preserve the unsent draft');
  field().props.onChange({ target: { value: '' } }); back();
  await click('同意');
  assert.equal(dash().props.boardData.drafts.get(ask.id).text, '同意', 'the draft owner applies the seed on reply activation');
  assert.equal(field().props.value, '同意', 'an empty saved draft gets the agreement seed');
  field().props.onChange({ target: { value: '' } }); back();
  await click('回复'); assert.equal(field().props.value, '', 'an ordinary reply stays empty'); back();
  buttonFor(render(), '‹ Dashboard').props.onClick(); dash().props.onSelect('work');
  assert.equal(dash().props.boardData.drafts.size, 0);
  await click('同意'); assert.equal(field().props.value, '同意', 'a newly created draft gets the agreement seed');
});

test('mobile agreement cannot mutate a draft unless the reply page actually opens', t => {
  const ask = { id: 'one', thread: '主线', text: '问题' }, changes = [];
  const props = { view: 'work', active: true, client, crew, boardAsk: null, boardData: { revision: 0, undelivered: {}, drafts: new Map() }, onReply() {}, onDraftChange: (...args) => changes.push(args) };
  const h = boardMounted('../mobile/MobileDashboard.jsx', props); t.after(h.close);
  h.render().props.onReply(ask, '同意');
  h.render(); assert.equal(changes.length, 0, 'a navigation guard can reject opening without a return value');
});

test('all four mobile identity surfaces consume the same changing crew profile through actual navigation', t => {
  const user = { id: 'user-message', role: 'user', text: 'fixture text' };
  const saveProfileName = async () => {}, saveProfileAvatar = async () => {}, saveAvatar = async () => {};
  const state = { ...crew, agents: { one: { displayName: 'One', transport: 'local' } }, rooms: { one: { messages: [user] } }, group: [user], profile: {}, saveAvatar, saveProfileName, saveProfileAvatar };
  const deviceClient = { ...client, key: (...parts) => parts.join(':') };
  const h = mounted('../mobile/MobileApp.jsx', { crew: state, client: deviceClient }); t.after(h.close);
  const entry = h.render({ source: { session: () => ({ phase: 'connected', revision: 1 }) } });
  const render = () => h.render(entry.props, entry.type), find = name => nodes(render()).find(n => n.type?.name === name), click = label => buttonFor(render(), label).props.onClick();
  for (const profile of [{ name: 'First person', avatar: 'blob:first' }, { name: 'Renamed person', avatar: 'blob:second' }, { name: 'Home', avatar: null }]) {
    state.profile = profile;
    const expectedAvatar = profile.avatar || avatarFor(null, 'user');
    const header = nodes(render()).find(n => n.type === 'header');
    assert.equal(text(headerNodes(header).find(n => n.type === 'h1')), profile.name);
    assert.equal(headerNodes(header).find(n => n.type === 'img').props.src, expectedAvatar);
    click('Dashboard'); find('MobileDashboard').props.onSelect('settings');
    const dashboard = find('MobileDashboard'), settings = h.render(dashboard.props, dashboard.type);
    assert.equal(settings.props.profile, profile, 'Dashboard forwards the very same profile');
    assert.equal(settings.props.onSaveName, saveProfileName);
    assert.equal(settings.props.onSaveAvatar, saveProfileAvatar);
    const settingsTree = h.render(settings.props, settings.type), identity = nodes(settingsTree).find(n => n.props.className === 'mobile-profile');
    assert.equal(nodes(identity).find(n => n.type?.name === 'EditableAvatar').props.src, expectedAvatar);
    assert.equal(nodes(identity).find(n => n.type?.name === 'EditableName').props.name, profile.name);
    click('‹ Dashboard'); click('返回列表');
    find('MobileWindows').props.onSelect('one', 'home');
    const conversation = find('MobileConversation'), latest = nodes(h.render(conversation.props, conversation.type)).find(n => n.type?.name === 'LatestMessages'), conversationTree = h.render(latest.props, latest.type);
    const message = nodes(conversationTree).find(n => n.props.message)?.props.message;
    assert.equal(message.name, profile.name); assert.equal(message.avatar, expectedAvatar);
    click('‹ 小机'); click('群'); find('MobileGroups').props.onSelect('crew');
    const group = find('MobileCrewGroup'), groupLatest = nodes(h.render(group.props, group.type)).find(n => n.type?.name === 'CrewGroupLatest'), groupTree = h.render(groupLatest.props, groupLatest.type);
    const groupMessage = nodes(groupTree).find(n => n.type?.name === 'GroupConversation').props.messages[0];
    assert.equal(groupMessage.name, profile.name); assert.equal(groupMessage.avatar, expectedAvatar);
    click('‹ 群'); click('小机');
  }
});

test('project replaces the unused fourth page and opens from the middle tab', t => {
  const h = mounted('../mobile/MobileApp.jsx', { crew, client }); t.after(h.close);
  const entry = h.render({ source: { session: () => ({ phase: 'connected', revision: 1 }) } }), render = () => h.render(entry.props, entry.type);
  const nav = nodes(render()).find(n => n.props['aria-label'] === '主导航');
  assert.deepEqual(nodes(nav).filter(n => n.type?.name === 'Button').map(text), ['space', 'project', 'group']);
  buttonFor(render(), 'project').props.onClick();
  assert.ok(nodes(render()).some(n => n.type?.name === 'MobileProjects'));
  assert.equal(buttonFor(render(), 'project').props['aria-pressed'], true); assert.ok(buttonFor(render(), 'Dashboard'));
  buttonFor(render(), '小机').props.onClick(); assert.ok(nodes(render()).some(n => n.type?.name === 'MobileWindows'));
});

test('notification window waits for roster, leaves other pages, preserves drafts and handles archived targets', async t => {
  const window = new EventTarget(); window.navigator = { serviceWorker: new EventTarget() }; window.location = { origin: 'https://home.example', pathname: '/m/', search: '', hash: '#window=two' }; window.history = { replaceState(_, __, url) { window.location.hash = url.includes('#') ? url.slice(url.indexOf('#')) : ''; } };
  const state = { ...crew, transport: 'connecting', agents: { one: { displayName: 'First' }, two: { displayName: 'Second' } }, rooms: {} };
  const h = mounted('../mobile/MobileApp.jsx', { crew: state, client, window, URLSearchParams }); t.after(h.close);
  const entry = h.render({ source: { session: () => ({ phase: 'connected', revision: 1 }) } }), render = () => h.render(entry.props, entry.type), find = name => nodes(render()).find(n => n.type?.name === name), button = label => buttonFor(render(), label);
  render(); assert.equal(find('MobileConversation'), undefined); state.transport = 'ready'; render(); assert.equal(find('MobileConversation').props.selected, 'two'); assert.equal(window.location.hash, '');
  find('MobileConversation').props.onChange('second draft'); button('‹ 小机').props.onClick(); find('MobileWindows').props.onSelect('one', 'home'); find('MobileConversation').props.onChange('first draft'); button('‹ 小机').props.onClick(); button('Dashboard').props.onClick(); find('MobileDashboard').props.onSelect('settings');
  const replies = []; window.navigator.serviceWorker.dispatchEvent(Object.assign(new Event('message'), { origin: window.location.origin, source: { scriptURL: 'https://home.example/m/push-worker.js' }, data: { type: 'phone-notification-window', windowId: 'two' }, ports: [{ postMessage: value => replies.push(value.accepted), close() {} }] })); render(); assert.deepEqual(replies, [true]); assert.equal(window.location.hash, ''); assert.equal(find('MobileConversation').props.selected, 'two'); assert.equal(find('MobileConversation').props.draft, 'second draft'); assert.equal(find('MobileDashboard'), undefined);
  window.location.hash = '#window=one'; window.dispatchEvent(new Event('hashchange')); render(); assert.equal(find('MobileConversation').props.draft, 'first draft');
  for (const id of ['archived', '__proto__']) { window.location.hash = '#window=' + id; window.dispatchEvent(new Event('hashchange')); render(); assert.ok(find('MobileWindows')); assert.match(text(render()), /那个窗口已经不在了/); }
  window.location.hash = '#window=two'; window.dispatchEvent(new Event('hashchange')); render(); assert.equal(find('MobileConversation').props.selected, 'two');
  state.agents = { one: state.agents.one }; render(); assert.ok(find('MobileWindows')); assert.match(text(render()), /那个窗口已经不在了/);
  state.agents = { ...state.agents, two: { displayName: 'Second' } }; window.location.hash = '#window=two'; window.dispatchEvent(new Event('hashchange')); render(); assert.equal(find('MobileConversation').props.selected, 'two');
  state.agents = { one: state.agents.one }; window.location.hash = '#window=one'; window.dispatchEvent(new Event('hashchange')); render(); assert.equal(find('MobileConversation').props.selected, 'one');
});

for (const destination of ['window', '群', 'Dashboard']) test(`archived notification notice clears when leaving the window list for ${destination}`, t => {
  for (const reason of ['notification', 'roster']) {
    const window = new EventTarget(); window.location = { pathname: '/m/', search: '', hash: reason === 'notification' ? '#window=archived' : '' }; window.history = { replaceState(_, __, url) { window.location.hash = url.includes('#') ? url.slice(url.indexOf('#')) : ''; } };
    const state = { ...crew, agents: { one: { displayName: 'First' }, two: { displayName: 'Second' } } };
    const h = mounted('../mobile/MobileApp.jsx', { crew: state, client, window, URLSearchParams }); t.after(h.close);
    const entry = h.render({ source: { session: () => ({ phase: 'connected', revision: 1 }) } }), render = () => h.render(entry.props, entry.type), find = name => nodes(render()).find(n => n.type?.name === name), button = label => buttonFor(render(), label);
    render(); render();
    if (reason === 'roster') { find('MobileWindows').props.onSelect('two', 'home'); assert.equal(find('MobileConversation').props.selected, 'two'); state.agents = { one: state.agents.one }; render(); }
    assert.ok(find('MobileWindows')); assert.match(text(render()), /那个窗口已经不在了/);
    button('小机').props.onClick(); assert.match(text(render()), /那个窗口已经不在了/);
    if (destination === 'window') { find('MobileWindows').props.onSelect('one', 'home'); assert.equal(find('MobileConversation').props.selected, 'one'); }
    else { button(destination).props.onClick(); assert.ok(find(destination === '群' ? 'MobileGroups' : 'MobileDashboard')); }
    assert.doesNotMatch(text(render()), /那个窗口已经不在了/, `${reason}: notice must disappear after leaving for ${destination}`);
    if (destination === 'window') button('‹ 小机').props.onClick();
    else {
      find(destination === '群' ? 'MobileGroups' : 'MobileDashboard').props.onSelect(destination === '群' ? 'crew' : 'settings');
      assert.doesNotMatch(text(render()), /那个窗口已经不在了/); button(destination === '群' ? '‹ 群' : '‹ Dashboard').props.onClick(); if (destination === 'Dashboard') button('返回列表').props.onClick(); button('小机').props.onClick();
    }
    assert.ok(find('MobileWindows')); assert.doesNotMatch(text(render()), /那个窗口已经不在了/, `${reason}: returning to the list must not restore the old notice`);
    if (destination === 'window') find('MobileWindows').props.onSelect('one', 'home'); else button(destination).props.onClick();
    window.location.hash = '#window=archived-again'; window.dispatchEvent(new Event('hashchange')); render();
    assert.ok(find('MobileWindows')); assert.match(text(render()), /那个窗口已经不在了/, 'a new missing target must produce a fresh list notice');
  }
});

test('cold notification waits for the first roster even when device transport is already ready', t => {
  for (const exists of [true, false]) {
    const window = new EventTarget(); window.location = { pathname: '/m/', search: '', hash: '#window=two' }; window.history = { replaceState(_, __, url) { window.location.hash = url.includes('#') ? url.slice(url.indexOf('#')) : ''; } };
    const state = { ...crew, transport: 'ready', agents: {}, agentsReady: false };
    const h = mounted('../mobile/MobileApp.jsx', { crew: state, client, window, URLSearchParams }); t.after(h.close);
    const entry = h.render({ source: { session: () => ({ phase: 'connected', revision: 1 }) } }), render = () => h.render(entry.props, entry.type);
    render(); render(); assert.doesNotMatch(text(render()), /那个窗口已经不在了/);
    state.agents = exists ? { two: { displayName: 'Second' } } : {}; state.agentsReady = true; render();
    if (exists) assert.equal(nodes(render()).find(n => n.type?.name === 'MobileConversation')?.props.selected, 'two');
    else assert.match(text(render()), /那个窗口已经不在了/);
  }
});

test('uncommitted cold render does not consume the notification fragment before the mounted page can handle it', t => {
  const window = new EventTarget(); window.location = { pathname: '/m/', search: '', hash: '#window=two' }; window.history = { replaceState(_, __, url) { window.location.hash = url.includes('#') ? url.slice(url.indexOf('#')) : ''; } };
  const state = { ...crew, agents: { two: { displayName: 'Second' } } };
  const h = mounted('../mobile/MobileApp.jsx', { crew: state, client, window, URLSearchParams }); t.after(h.close);
  const entry = h.render({ source: { session: () => ({ phase: 'connected', revision: 1 }) } });
  h.preview(entry.props, entry.type); assert.equal(window.location.hash, '#window=two');
  const render = () => h.render(entry.props, entry.type); render(); render();
  assert.equal(nodes(render()).find(n => n.type?.name === 'MobileConversation')?.props.selected, 'two'); assert.equal(window.location.hash, '');
});

async function browser(t, readOnly) {
  const calls = [], projectsLocation = { id: 'projects', name: 'Projects' }, desk = { id: 'desk', name: 'Desk' };
  const files = { locations: async () => [projectsLocation, desk], directory: async (location, path) => { calls.push(['directory', location, path]); return { entries: [] }; }, file: async (location, path) => { calls.push(['file', location, path]); return { name: path, type: 'text', content: 'unique content' }; } };
  const projects = { list: async () => [], read: async (project, file) => { calls.push(['document', project, file]); return { name: file, markdown: '# Feature', hash: 'fixture' }; }, confirm: () => { throw Error('must not confirm'); } };
  const h = mounted('../src/FileBrowser.jsx'); t.after(h.close); const props = { deviceId: 'home', files, projects, connected: true, projectsReady: true, readOnly };
  const render = () => h.render(props), settle = async () => { render(); await flush(); return render(); }, grid = () => nodes(render()).find(n => n.props.entries);
  await settle();
  return { render, settle, grid, calls, open: async entry => { grid().props.onOpen(entry); return settle(); }, projectsLocation, desk };
}

test('read-only file browser removes project creation and confirmation and reads via original services', async t => {
  const b = await browser(t, true); await b.open({ location: b.projectsLocation });
  assert.equal(b.grid().props.onCreate, undefined); assert.doesNotMatch(text(b.render()), /新建项目/);
  await b.open({ name: 'Example', kind: 'directory' }); await b.open({ name: 'feature-map.md', kind: 'file' });
  const tree = b.render(); assert.ok(nodes(tree).some(n => n.props.document?.markdown === '# Feature')); assert.equal(nodes(tree).some(n => n.props.onConfirm), false); assert.deepEqual(b.calls.at(-1), ['document', 'Example', 'feature-map.md']);
  const other = await browser(t, true); await other.open({ location: other.desk }); await other.open({ name: 'note.md', kind: 'file' }); assert.deepEqual(other.calls.at(-1), ['file', 'desk', 'note.md']); assert.equal(nodes(other.render()).find(n => n.props.file)?.props.file.content, 'unique content');
});

test('desktop file browser still exposes creation and confirmation by default', async t => {
  const b = await browser(t, undefined); await b.open({ location: b.projectsLocation }); assert.equal(typeof b.grid().props.onCreate, 'function'); assert.match(text(b.render()), /新建项目/);
  await b.open({ name: 'Example', kind: 'directory' }); await b.open({ name: 'feature-map.md', kind: 'file' }); assert.equal(typeof nodes(b.render()).find(n => n.props.onConfirm)?.props.onConfirm, 'function');
});

test('desktop inspector keeps three tabs and the shared thread panel', async t => {
  const calls = [];
  const api = async route => { calls.push(route); return { title: 'detail', description: 'details', plan: [], logs: [] }; };
  const h = mounted('../src/Inspector.jsx'); t.after(h.close);
  const props = { api, open: true, agents: { one: {} }, workspaces: [], sideWindows: [] }, render = () => h.render(props);
  let tree = render(); const tabs = nodes(tree).find(n => n.props.items); assert.deepEqual([...tabs.props.items], ['Console', 'Orders', 'Threads']);
  assert.ok(nodes(tree).some(n => n.props['aria-label'] === 'Close side panel'));
  tabs.props.onChange('Threads'); render(); await flush(); tree = render();
  assert.equal(nodes(tree).find(n => n.type?.name === 'InspectorThreads').props.workspaces, props.workspaces);
  assert.equal(nodes(tree).find(n => n.type?.name === 'InspectorThreads').props.sideWindows, props.sideWindows);
  assert.equal(nodes(tree).find(n => n.type?.name === 'InspectorThreads').props.open, true);
  assert.equal(calls.some(route => route.startsWith('/api/threads')), false);
  tree = h.render({ ...props, open: false });
  assert.equal(nodes(tree).find(n => n.type?.name === 'InspectorThreads')?.props.open, false, '收起时 Threads 还挂着，只是不再读');
});

test('the orders panel searches and filters through the server, opens one order and reads the detail in one page', async t => {
  const calls = [], rows = [{ id: 'EX-001', title: 'Unique order', assignee: 'one', status: 'draft', log_count: 3 }];
  const api = async route => {
    calls.push(route);
    if (route === '/api/orders/meta/states') return { states: ['draft', 'closed'] };
    if (route.startsWith('/api/orders?')) return { orders: route.includes('q=missing') ? [] : rows, nextCursor: null };
    return { id: 'EX-001', title: 'detail', description: 'details', timeline: [], logs: [], timeline_count: 0, log_count: 0 };
  };
  const onSaveAvatar = () => {};
  const h = boardMounted('InspectorOrders.jsx'); t.after(h.close);
  const props = { api, open: true, orderRows: {}, agents: { one: {} }, workspaces: [], sideWindows: [], onSaveAvatar }, render = () => h.render(props);
  let tree = render(); await boardFlush(); tree = render();
  assert.deepEqual(calls.filter(route => route.startsWith('/api/orders?')), ['/api/orders?limit=50'], 'one request for the first fifty light rows');
  assert.ok(calls.includes('/api/orders/meta/states'), 'the status filter comes from the server');
  assert.equal(typeof boardNodes(tree).find(n => n.type?.name === 'EditableAvatar').props.onSave, 'function');
  boardNodes(tree).find(n => n.type === 'input').props.onChange({ target: { value: 'missing' } }); render(); await boardFlush();
  assert.equal(boardNodes(render()).some(n => n.props.className === 'order-card'), false, 'the server answer decides, not the rows already read');
  boardNodes(render()).find(n => n.type === 'input').props.onChange({ target: { value: '' } }); boardNodes(render()).find(n => n.type === 'select').props.onChange({ target: { value: 'draft' } });
  render(); await boardFlush(); tree = render();
  assert.ok(calls.some(route => route.includes('status=draft')), 'the status filter goes to the server too');
  boardNodes(tree).find(n => n.type === 'button' && n.props.className?.split(' ').includes('order-card-open')).props.onClick(); tree = render(); await boardFlush(); tree = render();
  assert.deepEqual(calls.filter(route => route.startsWith('/api/orders/') && !route.startsWith('/api/orders/meta/')), ['/api/orders/EX-001?full=1'], 'the detail is one read, not one per tab');
  const detail = boardNodes(tree).find(n => n.type?.name === 'OrderDetail');
  assert.equal(detail.props.order.description, 'details');
  detail.props.onClose(); tree = render();
  assert.equal(boardNodes(tree).some(n => n.props.className === 'order-card'), true, 'back to the list keeps what was read');
  const before = calls.length;
  render({ open: false }); await boardFlush();
  assert.equal(calls.length, before, 'a closed panel reads nothing');
  assert.equal(rows.length, 1);
});


test('phone orders tab hands a card to onOpen, pages with the cursor and says loading, empty under a filter, empty and unreadable once each', async t => {
  const calls = [], opened = [], rows = [{ id: 'EX-001', title: 'Unique order', assignee: 'one', status: 'draft' }];
  let mode = 'wait', release;
  const api = async route => {
    calls.push(route);
    if (route === '/api/orders/meta/states') return { states: ['draft'] };
    if (mode === 'wait') await new Promise(resolve => { release = resolve; });
    if (mode === 'fail') throw new Error('家里连不上');
    if (mode === 'none' || route.includes('q=')) return { orders: [], nextCursor: null };
    return route.includes('cursor=c2') ? { orders: [{ ...rows[0], id: 'EX-002' }], nextCursor: null } : { orders: rows, nextCursor: 'c2' };
  };
  const h = boardMounted('InspectorOrders.jsx'); t.after(h.close);
  const props = { api, open: true, orderRows: {}, agents: { one: {} }, workspaces: [], sideWindows: [], onOpen: id => opened.push(id), statusPanels: true };
  const render = () => h.render(props), settle = async () => { render(); await boardFlush(); return render(); };
  const panel = tree => { const node = boardNodes(tree).find(n => n.type?.name === 'OrderListState'); return node && node.type(node.props); };
  const panelButton = (tree, label) => boardNodes(panel(tree)).find(n => n.type === 'button' && boardText(n) === label);
  const listCalls = () => calls.filter(route => route.startsWith('/api/orders?'));

  let tree = await settle();
  assert.equal(boardText(panel(tree)), '正在读取工单…');
  const pageEnd = tree => boardNodes(tree).some(n => n.type?.name === 'PageEnd');
  assert.equal(pageEnd(tree), false, 'the first read is announced once, not again at the list end');
  mode = 'rows'; release(); tree = await settle();
  assert.equal(panel(tree), null, 'rows on screen, no state panel');
  boardNodes(tree).find(n => n.type === 'button' && n.props.className?.split(' ').includes('order-card-open')).props.onClick(); tree = await settle();
  assert.deepEqual(opened, ['EX-001']);
  assert.equal(calls.some(route => /^\/api\/orders\/EX-001/.test(route)), false, 'the phone opens its own detail, the list does not read one');
  assert.equal(boardNodes(tree).some(n => n.type?.name === 'OrderDetail'), false);
  boardNodes(tree).find(n => n.type?.name === 'PageEnd').props.onMore(); tree = await settle();
  assert.equal(listCalls().at(-1), '/api/orders?limit=50&cursor=c2');

  boardNodes(tree).find(n => n.type === 'input').props.onChange({ target: { value: 'missing' } }); tree = await settle();
  assert.equal(listCalls().at(-1), '/api/orders?limit=50&q=missing');
  assert.match(boardText(panel(tree)), /这个筛选下没有工单/);
  panelButton(tree, '查看全部工单').props.onClick(); tree = await settle();
  assert.equal(boardNodes(tree).find(n => n.type === 'input').props.value, '');
  assert.equal(boardNodes(tree).find(n => n.type === 'select').props.value, 'All');
  assert.equal(boardNodes(tree).some(n => n.props.className === 'order-card'), true, 'clearing the filter brings the list back');

  mode = 'none'; boardNodes(tree).find(n => n.props['aria-label'] === '刷新工单').props.onClick(); tree = await settle();
  assert.equal(boardText(panel(tree)), '还没有工单，派单以后会出现在这里。');
  assert.equal(panelButton(tree, '查看全部工单'), undefined, 'nothing to clear without a filter');

  mode = 'fail'; boardNodes(tree).find(n => n.props['aria-label'] === '刷新工单').props.onClick(); tree = await settle();
  assert.match(boardText(panel(tree)), /^工单读不到：家里连不上/);
  assert.equal(pageEnd(tree), false, 'an unreadable first page is announced once, not again at the list end');
  mode = 'rows'; panelButton(tree, '重新读取').props.onClick(); tree = await settle();
  assert.equal(panel(tree), null);
  assert.equal(boardNodes(tree).some(n => n.props.className === 'order-card'), true, 'reading again recovers the list');

  let refreshed = 0; props.refreshOrders = () => { refreshed += 1; };
  const readsBefore = listCalls().length;
  props.connected = false; tree = await settle();
  assert.match(boardText(panel(tree)), /^家里连不上，工单还没读到/, 'a list never read while home is down is not reported as empty');
  panelButton(tree, '重新读取').props.onClick(); tree = await settle();
  assert.equal(refreshed, 1);
  assert.equal(listCalls().length, readsBefore, 'no list request goes out while disconnected');
  props.connected = true; tree = await settle();
  assert.equal(listCalls().length, readsBefore + 1, 'coming back online reads the list again');
  assert.equal(boardNodes(tree).some(n => n.props.className === 'order-card'), true);
});

test('omitting readOnly preserves default file markup', t => {
  for (const [file, props, option] of [['../src/FileBrowser.jsx', { deviceId: 'home', connected: false }, 'readOnly']]) {
    const h = mounted(file), explicit = mounted(file); t.after(h.close); t.after(explicit.close); assert.equal(renderToStaticMarkup(h.render(props)), renderToStaticMarkup(explicit.render({ ...props, [option]: false })));
  }
});
