import test from 'node:test';
import { mobileSourceFixture } from './mobile-source-fixture.mjs';
import assert from 'node:assert/strict';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { controlNodes as nodes } from './control-fixture.mjs';
import { createRequire } from 'node:module';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';
import { themeEnvironment } from './theme-environment.mjs';
import { viteFileUrl } from './vite-file-url.mjs';
const require = createRequire(import.meta.url), { build } = require('esbuild');
const text = node => typeof node === 'string' || typeof node === 'number' ? String(node) : React.Children.toArray(node?.props?.children).map(text).join('');
const plain = value => JSON.parse(JSON.stringify(value));
const codes = new Map();

async function component(file, environment = {}) {
  if (!codes.has(file)) codes.set(file, (await build({ entryPoints: [fileURLToPath(new URL(file, import.meta.url))], bundle: true, platform: 'node', format: 'cjs', write: false, external: ['react', 'react-dom'], loader: { '.md': 'text', '.css': 'empty' }, plugins: [viteFileUrl, { name: 'mobile-fixtures', setup(builder) {
    builder.onResolve({ filter: /\/useCrew\.js$/ }, () => ({ path: 'crew', namespace: 'fixture' }));
    builder.onResolve({ filter: /\/deviceClient\.js$/ }, () => ({ path: 'client', namespace: 'fixture' }));
    builder.onResolve({ filter: /\/useHomeGroup\.js$/ }, () => ({ path: 'home', namespace: 'fixture' }));
    builder.onLoad({ filter: /.*/, namespace: 'fixture' }, ({ path }) => ({ contents: path === 'crew' ? 'export default () => globalThis.crew;' : path === 'home' ? 'export default () => globalThis.homeGroup;' : 'export const createDeviceClient = () => globalThis.client;', loader: 'js' }));
  } }] })).outputFiles[0].text);
  const frames = new Map(), effects = []; let slots, cursor = 0;
  const hooks = { ...React,
    useEffect(effect, deps) { const at = cursor++, previous = slots[at]; if (!environment.runEffects) return; if (!previous || !deps || deps.some((value, index) => value !== previous.deps[index])) effects.push(() => { previous?.cleanup?.(); slots[at] = { deps, cleanup: effect() }; }); },
    useLayoutEffect() {}, useImperativeHandle() {}, useId: () => 'mobile-file-id', useSyncExternalStore: (_subscribe, read) => read(),
    useState(value) { const at = cursor++; if (!(at in slots)) slots[at] = typeof value === 'function' ? value() : value; return [slots[at], update => { slots[at] = typeof update === 'function' ? update(slots[at]) : update; }]; },
    useRef(value) { const at = cursor++; return slots[at] ||= { current: value }; },
    useCallback(fn, deps) { const at = cursor++, prior = slots[at]; if (!prior || deps.some((value, index) => value !== prior.deps[index])) slots[at] = { deps, value: fn }; return slots[at].value; },
  };
  const module = { exports: {} };
  vm.runInNewContext(codes.get(file), { ...themeEnvironment, module, exports: module.exports, AbortController, Blob, URL, ...environment, require: name => name === 'react' ? hooks : name === 'react-dom' ? { createPortal: child => child } : require(name) });
  return { exports: module.exports, close() { for (const frame of frames.values()) for (const slot of frame) slot?.cleanup?.(); }, render(props, Component = module.exports.default) { if (!frames.has(Component)) frames.set(Component, []); slots = frames.get(Component); cursor = 0; const tree = Component(props); while (effects.length) effects.shift()(); return tree; } };
}

function memoryStorage() {
  const values = new Map();
  return { values, getItem: key => values.get(key) ?? null, setItem: (key, value) => values.set(key, String(value)) };
}

function crewFixture() {
  return {
    agents: { one: { displayName: 'One', state: 'idle', workDir: '/workspace/src', transport: 'local', runner: 'pi' } },
    rooms: { one: { messages: [], disconnected: false, approvalsReady: true, approvals: {} } },
    workspaces: [{ id: 'desk', displayName: 'Desk', workDir: '/workspace', windows: ['one'] }],
    avatars: {}, group: [], meetingRequests: [], meetingRequestsReady: true, agentsReady: true,
    meetingUpdates: { connection: 0, ids: {} }, transport: 'ready', projectsReady: true, approvalStream: 'one', notice: '', setNotice() {},
  };
}

async function mobileApp() {
  const crew = crewFixture(), storage = memoryStorage();
  const client = { subscribe: () => () => {}, api: async () => ({ meetings: [] }), deviceId: 'home', dispose() {}, revision: () => 3, key: (...parts) => parts.join(':'), device: () => ({ id: 'home', name: 'Test Device', capabilities: ['files-anywhere', 'files-image', 'file-preview', 'attachment-files'] }), fileService: {}, projectService: {} };
  const homeGroup = { enabled: true, connected: true, name: '家群', messages: [], outbox: [] };
  const source = mobileSourceFixture();
  const h = await component('../mobile/MobileApp.jsx', { crew, client, homeGroup, localStorage: storage, runEffects: true, setTimeout: () => 1, clearTimeout() {} });
  const connected = h.render({ source }), render = () => h.render(connected.props, connected.type), all = () => nodes(render());
  all().find(node => node.props?.onSelect && node.type?.name === 'MobileWindows').props.onSelect('one', 'home');
  return { h, crew, client, storage, render, all };
}

test('protected mobile files stay readable in place but leave the persisted recent list', async t => {
  const storage = memoryStorage(), hook = await component('../mobile/useMobileFiles.js', { localStorage: storage, runEffects: true }); t.after(hook.close);
  let files = hook.render('home');
  files.open({ deviceId: 'home', location: 'home', path: '.ssh/id_ed25519' }); files = hook.render('home');
  assert.equal(files.active.path, '.ssh/id_ed25519'); assert.equal(files.files.length, 1);
  files.markPersistable(files.active.key, false); files = hook.render('home');
  assert.equal(files.active.path, '.ssh/id_ed25519'); assert.equal(files.files.length, 0);
  assert.deepEqual(JSON.parse(storage.values.get('mousecrew:mobile-recent-files:v1')), []);
});

const shellClass = tree => nodes(tree).find(node => node.type === 'main').props.className;

test('mobile App wires the four file surfaces and keeps the conversation mounted under the file page', async t => {
  const app = await mobileApp(); t.after(app.h.close);
  let tree = app.render(), all = nodes(tree), conversation = all.find(node => node.type?.name === 'MobileConversation');
  assert.deepEqual(plain(conversation.props.fileContext), { deviceId: 'home', workspaceId: 'desk', workspaceRoot: '/workspace', workDir: '/workspace/src' });
  assert.equal(conversation.props.attachmentLocation, 'upload:one'); assert.equal(typeof conversation.props.onOpenFile, 'function');
  const conversationKey = conversation.key;
  conversation.props.onOpenFile({ deviceId: 'home', location: 'workspace:desk', path: 'docs/readme.md', line: 12 });
  tree = app.render(); all = nodes(tree);
  const page = all.find(node => node.type?.name === 'MobileFilePage'), mountedConversation = all.find(node => node.type?.name === 'MobileConversation');
  assert.match(shellClass(tree), /mobile-file-open/); assert.equal(mountedConversation.key, conversationKey); assert.equal(page.props.tab.line, 12); assert.equal(page.props.connected, true); assert.equal(page.props.deviceName, 'Test Device');
  page.props.onBack(); tree = app.render(); assert.doesNotMatch(shellClass(tree), /mobile-file-open/); assert.ok(nodes(tree).find(node => node.type?.name === 'MobileConversation'));

  all = nodes(tree); all.find(node => node.type?.name === 'MobileWindowMenu').props.onToggleTerminal();
  const board = nodes(app.render()).find(node => node.type?.name === 'TerminalBoard');
  assert.deepEqual(plain(board.props.fileContext), plain(conversation.props.fileContext)); assert.equal(typeof board.props.onOpenFile, 'function');

  nodes(app.render()).find(node => node.props.label === '返回小机列表').props.onClick();
  nodes(app.render()).find(node => node.type === 'button' && text(node) === 'group').props.onClick();
  nodes(app.render()).find(node => node.type?.name === 'MobileGroups').props.onSelect('crew');
  const crewGroup = nodes(app.render()).find(node => node.type?.name === 'MobileCrewGroup');
  assert.deepEqual(plain(crewGroup.props.fileContext), { deviceId: 'home' }); assert.equal(crewGroup.props.attachmentLocation, 'upload:group'); assert.equal(typeof crewGroup.props.onOpenFile, 'function');
  nodes(app.render()).find(node => node.type?.name === 'MobileCrewHeader').props.onBack();
  nodes(app.render()).find(node => node.type?.name === 'MobileGroups').props.onSelect('home');
  const home = nodes(app.render()).find(node => node.type?.name === 'MobileHomeGroup');
  assert.deepEqual(plain(home.props.fileContext), { deviceId: 'home' }); assert.equal(typeof home.props.onOpenFile, 'function');
  assert.deepEqual(plain(JSON.parse(app.storage.values.get('mousecrew:mobile-recent-files:v1'))), [{ deviceId: 'home', location: 'workspace:desk', path: 'docs/readme.md', line: 12, name: 'readme.md', lastViewed: 1 }]);
});

test('mobile wrappers pass file recognition and attachment opening to the shared desktop message components', async t => {
  const crew = crewFixture(), client = { deviceId: 'home', revision: () => 1, key: (...parts) => parts.join(':') };
  crew.rooms.one.messages = [{ id: 'm1', role: 'assistant', text: '`docs/readme.md`', attachments: [{ path: '/uploads/report.txt', name: 'report.txt', mimeType: 'text/plain' }] }];
  const opened = () => {}, fileContext = { deviceId: 'home', workspaceId: 'desk', workspaceRoot: '/workspace', workDir: '/workspace/src' };
  const privateView = await component('../mobile/MobileConversation.jsx'); t.after(privateView.close);
  const latest = (view, tree, name) => { const node = nodes(tree).find(n => n.type?.name === name); return view.render(node.props, node.type); };
  const chat = nodes(latest(privateView, privateView.render({ crew, client, selected: 'one', connected: true, draft: '', attachments: [], fileContext, attachmentLocation: 'upload:one', onOpenFile: opened }), 'LatestMessages')).find(node => node.type?.name === 'ChatMessage');
  assert.equal(chat.props.fileContext, fileContext); assert.equal(chat.props.attachmentLocation, 'upload:one'); assert.equal(chat.props.onOpenFile, opened);

  crew.group = [{ id: 'g1', role: 'assistant', text: '`/tmp/result.txt`' }];
  const groupView = await component('../mobile/MobileGroups.jsx'); t.after(groupView.close);
  const group = nodes(latest(groupView, groupView.render({ crew, client, connected: true, draft: '', attachments: [], fileContext: { deviceId: 'home' }, attachmentLocation: 'upload:group', onOpenFile: opened }, groupView.exports.MobileCrewGroup), 'CrewGroupLatest')).find(node => node.type?.name === 'GroupConversation');
  assert.deepEqual(plain(group.props.fileContext), { deviceId: 'home' }); assert.equal(group.props.attachmentLocation, 'upload:group'); assert.equal(group.props.onOpenFile, opened);
});

test('mobile file entry points do not reimplement the shared path recognizer', () => {
  for (const file of ['../mobile/MobileApp.jsx', '../mobile/MobileConversation.jsx', '../mobile/MobileGroups.jsx']) {
    const source = readFileSync(new URL(file, import.meta.url), 'utf8');
    assert.doesNotMatch(source, /resolveMessagePath|quotedMessagePathSegments|relativeMessagePathLooksLikeFile|\.match\s*\(|\.exec\s*\(/);
  }
});

test('mobile file page is a shared FileTabContent shell and recent rows show newest first with device and directory', async t => {
  const pageView = await component('../mobile/MobileFilePage.jsx'); t.after(pageView.close);
  const files = [
    { key: 'old', name: 'old.md', deviceId: 'home', location: 'home', path: 'notes/old.md', line: null },
    { key: 'new', name: 'new.html', deviceId: 'home', location: 'disk', path: 'tmp/new.html', line: 8 },
  ];
  const calls = [], props = { tab: files[1], files, deviceName: 'Test Device', client: {}, connected: true, capabilities: ['file-preview'], onBack() {}, onSelect: key => calls.push(['select', key]), onClose: key => calls.push(['close', key]), onPersistable() {} };
  let tree = pageView.render(props), content = nodes(tree).find(node => node.type?.name === 'FileTabContent');
  assert.equal(content.props.tab, files[1]); assert.equal(content.props.toolbar, false); assert.equal(content.props.capabilities, props.capabilities);
  nodes(tree).find(node => node.type === 'button' && text(node) === '最近').props.onClick(); tree = pageView.render(props);
  const recent = nodes(tree).find(node => node.type?.name === 'MobileRecentFiles'); assert.equal(recent.props.active, 'new');
  const recentView = await component('../mobile/MobileRecentFiles.jsx'); t.after(recentView.close);
  const recentTree = recentView.render(recent.props), rows = nodes(recentTree).filter(node => node.props.className?.includes('mobile-recent-open'));
  assert.equal(text(rows[0]).includes('new.html'), true); assert.equal(text(rows[0]).includes('Test Device'), true); assert.equal(text(rows[0]).includes('/tmp'), true);
  assert.match(renderToStaticMarkup(recentTree), /old\.md/);
  rows[0].props.onClick(); nodes(recentTree).find(node => node.props['aria-label'] === '从最近移除 new.html').props.onClick();
  assert.deepEqual(calls, [['select', 'new'], ['close', 'new']]);
});

test('mobile recent Windows drive files show the drive directory rather than a POSIX or relative directory', async t => {
  const recent = await component('../mobile/MobileRecentFiles.jsx'); t.after(recent.close);
  for (const [location, path, expected] of [['disk:C', 'work/notes/a.md', 'C:/work/notes'], ['disk:d', 'a.md', 'D:/']]) {
    const tree = recent.render({ files: [{ key: path, name: 'a.md', location, path }], active: path, deviceName: 'Windows', onSelect() {}, onClose() {}, onDismiss() {} });
    const directory = nodes(tree).find(node => node.type === 'small'), hint = nodes(tree).find(node => node.props?.children?.type === 'small');
    assert.equal(text(directory), expected); assert.equal(hint.props.text, expected);
  }
});

test('mobile recent files put a reselected old file first and restore that visit without reordering tabs', async t => {
  const storage = memoryStorage(), hook = await component('../mobile/useMobileFiles.js', { localStorage: storage, runEffects: true }); t.after(hook.close);
  for (const path of ['a.md', 'b.md', 'c.md']) hook.render('home').open({ deviceId: 'home', location: 'home', path });
  let files = hook.render('home'); const old = files.files[0];
  files.select(old.key); files = hook.render('home');
  assert.equal(files.active.key, old.key); assert.equal(files.files.at(-1).key, old.key);
  const rows = JSON.parse(storage.values.get('mousecrew:mobile-recent-files:v1'));
  assert.deepEqual(rows.map(tab => tab.path), ['a.md', 'b.md', 'c.md']);
  const restored = await component('../mobile/useMobileFiles.js', { localStorage: storage, runEffects: true }); t.after(restored.close);
  const saved = restored.render('home'); assert.equal(saved.active.key, old.key); assert.equal(saved.files.at(-1).key, old.key);
  const recent = await component('../mobile/MobileRecentFiles.jsx'); t.after(recent.close);
  const tree = recent.render({ files: saved.files, active: saved.active.key, deviceName: '设备', onSelect() {}, onClose() {}, onDismiss() {} });
  assert.match(text(nodes(tree).find(node => node.props.className?.split(' ').includes('mobile-recent-open'))), /^a\.md/);
});

test('mobile-only CSS makes paths visibly linked and hides, rather than removes, the conversation under the file page', () => {
  const css = readFileSync(new URL('../mobile/mobile-files.css', import.meta.url), 'utf8');
  assert.match(css, /\.mobile-shell \.message-path-link, \.mobile-shell \.message-markdown a\.message-path-link \{[^}]*text-decoration: underline/);
  assert.match(css, /\.mobile-shell \.message-path-link::before \{[^}]*content: '▧'/);
  assert.match(css, /\.mobile-shell\.mobile-file-open > :not\(\.mobile-file-page\) \{ visibility: hidden; \}/);
  assert.doesNotMatch(css, /(^|})\s*\.message-path-link\s*\{/m);
});
