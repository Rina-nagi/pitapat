import test from 'node:test';
import { localClient } from './device-fixture.mjs';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';
import React from 'react';
import { controlNodes, controlReact } from './control-fixture.mjs';
import { threadReads } from './thread-reads-fake.mjs';
import { themeEnvironment } from './theme-environment.mjs';
const require = createRequire(import.meta.url);
const { build } = require('esbuild');

// Sends and draft changes go through the production App callbacks.
async function appHarness(bridge = { navigateBrowser() {}, startLogin() {}, importConversation() {} }, capabilities = ['login']) {
  const requests = [], gates = [];
  const crew = { meetingUpdates: { connection: 0, ids: {} }, agents: { one: { state: 'idle' }, two: { state: 'idle' } }, workspaces: [{ id: 'desk', windows: ['one', 'two'] }], avatars: {}, rooms: {}, group: [], groupPaging: { older: null, reading: false, failed: false, unsupported: false, epoch: 0 }, orders: [], quotas: {}, sessions: {}, transport: 'ready', send: (...args) => { requests.push(args); return new Promise(resolve => gates.push(resolve)); } };
  const code = (await build({ entryPoints: [fileURLToPath(new URL('../src/main.jsx', import.meta.url))], bundle: true, platform: 'node', format: 'cjs', write: false, external: ['react', 'react-dom'], loader: { '.md': 'text' }, plugins: [{ name: 'boundaries', setup(build) {
    build.onResolve({ filter: /^react-dom\/client$/ }, () => ({ path: 'root', namespace: 'fake' })); build.onResolve({ filter: /^\.\/useCrew\.js$/ }, () => ({ path: 'crew', namespace: 'fake' })); build.onResolve({ filter: /\.css$/ }, () => ({ path: 'css', namespace: 'fake' })); build.onLoad({ filter: /.*/, namespace: 'fake' }, ({ path }) => ({ contents: path === 'root' ? 'export const createRoot = () => ({ render(value) { globalThis.app = value; } });' : path === 'crew' ? 'export default () => globalThis.crew;' : '', loader: 'js' }));
  } }] })).outputFiles[0].text;
  const slots = [], cleanup = []; let cursor = 0, effects = [];
  const effect = (fn, deps) => { const at = cursor++; if (!slots[at] || deps.some((dep, i) => !Object.is(dep, slots[at][i]))) { slots[at] = deps; effects.push(() => { cleanup[at]?.(); cleanup[at] = fn(); }); } };
  const hooks = { ...React, useSyncExternalStore: (_subscribe, read) => read(), useEffect: effect, useLayoutEffect: effect, useRef(value) { const at = cursor++; return slots[at] ||= { current: value }; }, useState(value) { const at = cursor++; if (!(at in slots)) slots[at] = typeof value === 'function' ? value() : value; return [slots[at], value => { slots[at] = typeof value === 'function' ? value(slots[at]) : value; }]; } };
  let sequence = 0, navigation = 0;
  const preferences = new Map();
  const localStorage = { getItem: key => preferences.get(key), setItem: (key, value) => preferences.set(key, value) };
  const context = { ...themeEnvironment, File, atob, localStorage, setTimeout, clearTimeout, setInterval: () => 1, clearInterval() {}, AbortController, AbortSignal, window: { mousecrew: bridge, matchMedia: () => ({ matches: false, addEventListener() {}, removeEventListener() {} }) }, crypto: { randomUUID: () => `file-${++sequence}` }, crew, document: { getElementById() {} }, module: { exports: {} }, exports: {}, require: name => name === 'react' ? controlReact(hooks) : require(name) }; vm.runInNewContext(code, context);
  const baseClient = localClient(bridge);
  const client = { ...baseClient, device: () => ({ ...baseClient.device(), capabilities }), api: async route => { if (route === '/api/meetings') return { meetings: [] }; if (route === '/api/projects?archived=all') return []; if (route.startsWith('/api/threads?')) return threadReads({}, route); if (route === '/api/asks') return { asks: [] }; assert.equal(route, '/api/home-group'); return { enabled: false, members: [], messages: [] }; } };
  const render = () => { cursor = 0; effects = []; const tree = context.app.props.Component({ client, deviceNavigation: navigation }); effects.forEach(fn => fn()); return tree; };
  const all = controlNodes;

  const choose = id => all(render()).find(n => n.props.id === id && n.props.onSelect).props.onSelect();
  choose('one'); return { requests, gates, choose, crew, openDevice() { navigation++; render(); render(); }, nodes: () => all(render()), composer: () => all(render()).find(n => n.props.onAddFiles).props, close: () => cleanup.forEach(fn => fn?.()) };
}
test('retracted original text and files merge into their own App draft even after switching windows', async t => {
  const h = await appHarness(); t.after(h.close);
  h.composer().onChange('未发的草稿'); h.composer().onAddFiles([new File(['draft'], 'draft.txt')]);
  h.choose('two'); h.composer().onChange('别窗的草稿');
  h.crew.restoredDrafts = [{ agent: 'one', retracted: true, text: '原话', attachments: [{ name: 'original.txt', type: 'text/plain', data: btoa('original') }] }];
  h.crew.clearRestoredDrafts = () => { h.crew.restoredDrafts = []; };
  h.nodes();
  assert.equal(h.composer().value, '别窗的草稿'); assert.equal(h.composer().attachments.length, 0);
  h.choose('one'); assert.equal(h.composer().value, '原话\n\n未发的草稿');
  assert.deepEqual(Array.from(h.composer().attachments, item => item.file.name), ['original.txt', 'draft.txt']);
  assert.equal(await h.composer().attachments[0].file.text(), 'original');
  assert.equal(h.composer().attachments.length, 2);
});
test('App wires only finished private reply buttons to the selected window action', async t => {
  const h = await appHarness(); t.after(h.close);
  const calls = []; h.crew.changeRound = (...args) => calls.push(args);
  h.crew.profile = { name: 'Home', avatar: null };
  h.crew.rooms.one = { messages: [{ id: 'user', role: 'user', clientMessageId: 'client' }, { id: 'reply', role: 'assistant', phase: 'done', turnId: 'turn-1', text: '答复' }], rounds: [{ messageId: 7, clientMessageId: 'client', turnId: 'turn-1', after: 1 }], roundPending: true };
  const reply = h.nodes().find(node => node.props.message?.id === 'reply');
  assert.equal(reply.props.roundAction.round.messageId, 7); assert.equal(reply.props.roundDisabled, true);
  reply.props.onRoundAction('retract', 7); assert.deepEqual(calls, [['one', 'retract', 7]]);
  assert.equal(h.nodes().find(node => node.props.message?.id === 'user').props.roundAction, undefined);
});
test('window drafts survive rejection; success only clears the sent window; duplicate submit is locked', async () => {
  const h = await appHarness(); const picture = new File(['pixels'], 'photo.png', { type: 'image/png' }), note = new File(['text'], 'notes.txt');
  h.composer().onAddFiles([picture, note]); const ids = h.composer().attachments.map(a => a.id);
  h.composer().onRemoveAttachment(ids[1]); assert.equal(h.composer().attachments.length, 1);
  const sending = h.composer().onSend(); h.composer().onSend(); assert.equal(h.requests.length, 1); assert.equal(h.requests[0][1], ''); assert.equal(h.requests[0][2][0].file, picture);
  h.choose('two'); assert.equal(h.composer().attachments.length, 0); h.composer().onAddFiles([note]); h.gates.shift()(false); await sending;
  h.choose('one'); assert.equal(h.composer().attachments[0].file, picture);
  const retry = h.composer().onSend(); h.choose('two'); h.gates.shift()(true); await retry;
  assert.equal(h.composer().attachments[0].file, note); h.choose('one'); assert.equal(h.composer().attachments.length, 0);
});
test('a send refused after switching windows puts its words and files back into its own window and leaves the other draft alone', async t => {
  const h = await appHarness(); t.after(h.close);
  const mine = new File(['a'], 'mine.txt'), other = new File(['b'], 'other.txt');
  h.composer().onChange('A 的话'); h.composer().onAddFiles([mine]);
  const sending = h.composer().onSend();
  h.choose('two'); h.composer().onChange('B 的草稿'); h.composer().onAddFiles([other]);
  h.gates.shift()(false); await sending;
  assert.equal(h.composer().value, 'B 的草稿'); assert.deepEqual([...h.composer().attachments].map(item => item.file), [other]);
  h.choose('one'); assert.equal(h.composer().value, 'A 的话'); assert.deepEqual([...h.composer().attachments].map(item => item.file), [mine]);
});
test('typing and new files during an outstanding send are never erased by its acknowledgement', async () => {
  const h = await appHarness(); h.composer().onChange('old'); h.composer().onAddFiles([new File(['a'], 'first.txt')]);
  const sending = h.composer().onSend(); h.composer().onChange('new'); h.composer().onAddFiles([new File(['b'], 'second.txt')]); h.gates.shift()(true); await sending;
  assert.equal(h.composer().value, 'new'); assert.equal(h.composer().attachments.length, 1); assert.equal(h.composer().attachments[0].file.name, 'second.txt');
});

test('pressing send empties the box at once; a refused send puts the words and files back ahead of newer typing', async () => {
  const h = await appHarness(), file = new File(['a'], 'first.txt'); h.composer().onChange('原话'); h.composer().onAddFiles([file]);
  const sending = h.composer().onSend();
  assert.equal(h.composer().value, ''); assert.equal(h.composer().attachments.length, 0);
  h.composer().onChange('新打的'); h.gates.shift()(false); await sending;
  assert.equal(h.composer().value, '原话\n\n新打的'); assert.deepEqual([...h.composer().attachments].map(item => item.file.name), [file.name]);
});
test('private attachments and group meeting approvals stay connected across view switches', async () => {
  const h = await appHarness(), calls = [];
  h.crew.profile = { name: 'Home', avatar: null };
  h.crew.loadAttachment = (...args) => calls.push(['read', ...args]);
  h.crew.answerMeeting = (...args) => calls.push(['answer', ...args]);
  h.crew.meetingRequests = [{ id: 'request-one', status: 'pending' }];
  h.crew.meetingRequestsReady = true;
  const attachment = { name: 'photo.png', type: 'image/png', size: 3, path: '/workspace/uploads/photo.png' };
  h.crew.rooms.one = { messages: [{ id: 'message-one', role: 'user', text: '', attachments: [attachment] }] };
  const message = h.nodes().find(node => node.props.windowId === 'one' && node.props.message).props;
  message.loadAttachment(message.windowId, message.message.attachments[0]);
  assert.deepEqual(calls[0], ['read', 'one', attachment]);
  const file = new File(['pixels'], 'draft.png', { type: 'image/png' });
  h.composer().onAddFiles([file]);
  h.nodes().find(node => node.type === 'button' && React.Children.toArray(node.props.children)[0] === 'group').props.onClick();
  h.nodes().find(node => node.type === 'button' && node.props.className?.split(' ').includes('session')).props.onClick();
  const group = h.nodes().find(node => node.props.onAnswerMeeting).props;
  assert.equal(group.meetingRequests, h.crew.meetingRequests);
  assert.equal(group.meetingRequestsReady, true);
  assert.ok(h.nodes().some(node => node.props.count === 1));
  group.onAnswerMeeting('request-one', { decision: 'approve' });
  assert.deepEqual(calls[1], ['answer', 'request-one', { decision: 'approve' }]);
  assert.equal(h.composer().attachmentsAllowed, true);
  assert.deepEqual(Object.keys(h.composer().mentionAgents), Object.keys(h.crew.agents));
  for (const [id, agent] of Object.entries(h.crew.agents)) assert.equal(h.composer().mentionAgents[id], agent);
  assert.equal(group.loadAttachment, h.crew.loadAttachment);
  assert.equal(h.composer().attachments.length, 0);
  h.nodes().find(node => node.type === 'button' && React.Children.toArray(node.props.children)[0] === 'workspace').props.onClick();
  h.choose('one');
  assert.equal(h.composer().attachments[0].file, file);
  assert.equal(h.composer().attachmentsAllowed, true);
});

test('actual App enables attachment locations only for devices with attachment-files', async () => {
  for (const capabilities of [['login'], ['login', 'attachment-files']]) {
    const h = await appHarness(undefined, capabilities);
    h.crew.profile = { name: 'Home', avatar: null };
    h.crew.rooms.one = { messages: [{ id: 'private-file', role: 'user', text: '', attachments: [{ name: 'private.md', type: 'text/markdown', path: '/uploads/private.md' }] }] };
    h.crew.group = [{ id: 'group-file', role: 'user', text: '', attachments: [{ name: 'group.md', type: 'text/markdown', path: '/uploads/group.md' }] }];
    let privateMessage = h.nodes().find(node => node.props.message?.id === 'private-file');
    assert.equal(privateMessage.props.attachmentLocation, capabilities.includes('attachment-files') ? 'upload:one' : undefined);
    h.nodes().find(node => node.type === 'button' && React.Children.toArray(node.props.children)[0] === 'group').props.onClick();
    h.nodes().find(node => node.type === 'button' && node.props.className?.split(' ').includes('session')).props.onClick();
    const group = h.nodes().find(node => node.type?.name === 'GroupConversation').props;
    assert.equal(group.attachmentLocation, capabilities.includes('attachment-files') ? 'upload:group' : undefined);
    h.close();
  }
});

test('dashboard cards: the board card opens the board, the file card keeps the shared side panel and connects both services',async()=>{ const h=await appHarness();h.crew.profile={name:'Home'};h.crew.transport='ready';h.crew.projectsReady=true;h.crew.projectRevision=7;
 h.nodes().find(n=>n.props.className?.split(' ').includes('sidebar-home')&&n.props['aria-label']==='Dashboard').props.onClick();
 h.nodes().find(n=>n.props['aria-label']==='打开浏览器').props.onClick();
 const card=h.nodes().find(n=>n.props.className==='dashboard-card'&&React.Children.toArray(n.props.children).some(c=>c?.props?.children==='文件'));assert.ok(card);
 assert.equal(h.nodes().filter(n=>n.props.className==='dashboard-card').length,7);
 const boardCard=h.nodes().find(n=>n.props.className==='dashboard-card'&&React.Children.toArray(n.props.children).some(c=>c?.props?.children==='项目与线程'));assert.ok(boardCard,'看板卡要在 Dashboard 上');boardCard.props.onClick();
 assert.equal(h.nodes().find(n=>n.props.className==='dashboard-caption').props.children,'项目与线程');
 h.nodes().find(n=>n.props['aria-label']==='返回').props.onClick();
 card.props.onClick();
 const page=h.nodes().find(n=>n.props.files&&n.props.projects);assert.ok(page.props.files.directory);assert.ok(page.props.files.file);assert.ok(page.props.projects.confirm);assert.equal(page.props.revision,7);assert.equal(page.props.connected,true);assert.equal(page.props.projectsReady,true);
 assert.equal(h.nodes().find(n=>n.props.className==='dashboard-caption').props.children,'文件');
 assert.ok(h.nodes().find(n=>n.props['aria-label']==='收起浏览器和文件'));assert.match(h.nodes().find(n=>n.props['data-device']==='local').props.className,/side-panel-open/);assert.equal(h.nodes().some(n=>n.props.onOpen&&n.props.service),false);
});

test('board shares drafts, attachments, send locks and arriving replies without opening any shell', async t => {
  const opened = [], bridge = { openTerminal: async args => { opened.push(args); return { id: 'one-pty' }; }, closeTerminal: async () => {} };
  const h = await appHarness(bridge); t.after(h.close);
  const switchTo = mode => h.nodes().find(n => n.type.name === 'BoardSwitch').props.onChange(mode);
  const board = () => h.nodes().find(n => n.type.name === 'TerminalBoard')?.props;
  const file = new File(['picture'], 'draft.png');
  h.composer().onChange('keep draft'); h.composer().onAddFiles([file]); switchTo('terminal');
  assert.equal(typeof board().onAddFiles, 'function');
  const added = new File(['notes'], 'from-board.txt'); board().onAddFiles([added]);
  assert.equal(board().attachments.length, 2); assert.equal(board().attachments[1].file, added);
  board().onRemoveAttachment(board().attachments[1].id);
  assert.equal(board().value, 'keep draft'); assert.equal(board().attachments[0].file, file);
  h.crew.rooms.one = { messages: [{ id: 'arrived', role: 'assistant', text: 'arrived during terminal' }] };
  assert.equal(board().messages[0].text, 'arrived during terminal');
  h.choose('two'); assert.equal(board(), undefined); h.choose('one'); assert.ok(board());
  board().onChange('from board'); switchTo('conversation');
  assert.equal(h.composer().value, 'from board'); assert.equal(h.composer().attachments[0].file, file);
  assert.ok(h.nodes().some(n => n.props.message?.text === 'arrived during terminal'));
  switchTo('terminal'); const sending = board().onSend(); board().onSend();
  assert.equal(h.requests.length, 1); assert.equal(h.requests[0][1], 'from board'); assert.equal(h.requests[0][2][0].file, file);
  switchTo('conversation'); h.composer().onSend(); assert.equal(h.requests.length, 1);
  h.gates.shift()(false); await sending; assert.equal(h.composer().value, 'from board');
  switchTo('terminal'); const retry = board().onSend(); h.gates.shift()(true); await retry;
  assert.equal(board().value, ''); assert.equal(board().attachments.length, 0);
  assert.equal(opened.length, 0); assert.equal(h.nodes().find(n => n.props.store).props.store.tabs.size, 0);
});

test('sidebar plus follows the tab and the former top new-workspace button is removed', async () => {
  const h = await appHarness();
  const plus = () => h.nodes().find(n => n.props.className?.split(' ').includes('sidebar-add'));
  const changeTab = label => h.nodes().find(n => n.type === 'button' && React.Children.toArray(n.props.children)[0] === label).props.onClick();
  assert.equal(h.nodes().some(n => n.type === 'button' && React.Children.toArray(n.props.children).some(c => c?.props?.children === 'New workspace')), false);
  assert.equal(plus().props['aria-label'], '新建工作区'); plus().props.onClick();
  let dialog = h.nodes().find(n => n.props.onCreateWorkspace !== undefined || n.props.kind === 'workspace'); assert.equal(dialog.props.kind, 'workspace'); dialog.props.onClose();
  changeTab('group'); assert.equal(plus().props['aria-label'], '新建群聊'); plus().props.onClick();
  dialog = h.nodes().find(n => n.props.kind === 'group'); assert.ok(dialog); dialog.props.onClose();
  changeTab('project'); h.nodes(); await flush();
  assert.equal(plus().props['aria-label'], '新建项目'); plus().props.onClick();
  assert.ok(h.nodes().some(n => n.type.name === 'ProjectCreateDialog'));
  assert.equal(h.nodes().some(n => n.props.kind === 'group' || n.props.kind === 'workspace'), false);
  assert.equal(h.nodes().some(n => n.type === 'p' && n.props.children === '功能开发中'), false);
  h.close();
});

const flush = async () => { for (let i = 0; i < 12; i++) await Promise.resolve(); };
const deferred = () => { let resolve, reject; const promise = new Promise((yes, no) => { resolve = yes; reject = no; }); return { promise, resolve, reject }; };
async function terminalApp(t, overrides = {}) {
  const calls = { open: [], close: [], write: [], notices: [] }; let serial = 0;
  const bridge = { onTerminalEvent: () => () => {}, openTerminal: async args => { calls.open.push(args); return { id: `pty-${++serial}` }; }, closeTerminal: async id => { calls.close.push(id); }, writeTerminal: async (...args) => { calls.write.push(args); }, resizeTerminal: async () => {}, ...overrides };
  const h = await appHarness(bridge); t.after(() => h.close());
  for (const id of ['one', 'two']) h.crew.agents[id] = { state: 'idle', transport: 'local', workDir: `/fake/${id}` };
  h.crew.setNotice = message => { h.crew.notice = message; calls.notices.push(message); };
  h.crew.archive = async id => {
    delete h.crew.agents[id]; h.crew.workspaces[0].windows = h.crew.workspaces[0].windows.filter(value => value !== id);
    return { path: `/fake/archive/${id}` };
  };
  const page = () => h.nodes().find(n => n.props.store && 'activeWindow' in n.props);
  const store = page().props.store;
  const open = id => {
    h.choose(id);
    if (!store.visible(id)) store.show(id, undefined, id); else store.add(id);
    const tab = store.tabs.get(store.windows.get(id).selected), surface = { enabled: false, write() {}, disable() {}, enable() { this.enabled = true; } };
    const pending = store.attach(tab.key, surface, 80, 24); return { tab, surface, pending };
  };
  const archive = id => h.nodes().find(n => n.props.id === id && n.props.onArchive).props.onArchive();
  const Surface = () => null;
  const screens = () => {
    const node = page(), walk = tree => !tree || typeof tree !== 'object' ? [] : [tree, ...React.Children.toArray(tree.props?.children).flatMap(walk)];
    return walk(node.type({ ...node.props, Surface })).filter(n => n.type === Surface);
  };
  return { ...h, calls, store, open, archive, screens, page };
}

test('successful App archive closes both owner terminals and removes their screens, not another window', async t => {
  const h = await terminalApp(t), a = h.open('one'); await a.pending;
  const b = h.open('one'); await b.pending; const c = h.open('two'); await c.pending;
  assert.equal(h.screens().length, 3); h.choose('one'); await h.archive('one'); await flush();
  assert.deepEqual([...h.calls.close].sort(), [a.tab.id, b.tab.id].sort());
  assert.equal(h.nodes().some(n => n.props.id === 'one' && n.props.onSelect), false);
  assert.equal(h.store.windows.has('one'), false); assert.equal(h.store.tabs.size, 1);
  assert.deepEqual(h.screens().map(n => n.props.tab.key), [c.tab.key]); assert.equal(h.page().props.activeWindow, null);
  h.choose('two'); h.store.write(c.tab.key, 'still usable'); await flush();
  assert.deepEqual(h.calls.write, [[c.tab.id, 'still usable']]); assert.equal(h.calls.notices.length, 0);
});

test('failed App archive leaves all terminals usable and never closes one', async t => {
  const h = await terminalApp(t), a = h.open('one'); await a.pending;
  h.crew.archive = async () => { throw Object.assign(Error('busy'), { code: 'agent_busy' }); };
  await assert.rejects(h.archive('one'), /busy/); await flush();
  assert.deepEqual(h.calls.close, []); assert.equal(h.screens().length, 1); assert.equal(h.page().props.activeWindow, null);
  h.store.write(a.tab.key, 'still running'); await flush(); assert.deepEqual(h.calls.write, [[a.tab.id, 'still running']]);
});

test('App archive during open drops the screen and closes the late result without reviving it', async t => {
  const gate = deferred(), h = await terminalApp(t, { openTerminal: () => gate.promise }), a = h.open('one');
  await h.archive('one'); assert.equal(h.screens().length, 0); assert.equal(h.store.tabs.size, 0);
  gate.resolve({ id: 'late' }); await a.pending; await flush();
  assert.deepEqual(h.calls.close, ['late']); assert.equal(a.surface.enabled, false);
  assert.equal(h.screens().length, 0); assert.equal(h.store.windows.has('one'), false);
});

for (const phase of ['running', 'opening', 'closing']) test(`App archive reports ${phase} close failure in the existing notice, without retaining a screen`, async t => {
  const opened = deferred(), closed = deferred(); let attempts = 0;
  const h = await terminalApp(t, { openTerminal: () => opened.promise, closeTerminal: () => { attempts++; return closed.promise; } }), a = h.open('one');
  if (phase !== 'opening') { opened.resolve({ id: 'owned' }); await a.pending; }
  const closing = phase === 'closing' ? h.store.close(a.tab.key) : null;
  await h.archive('one'); assert.equal(h.screens().length, 0);
  if (phase === 'opening') { opened.resolve({ id: 'late' }); await flush(); }
  closed.reject(Error('bridge unavailable')); await a.pending; await closing; await flush();
  assert.equal(attempts, 1); assert.equal(h.store.tabs.size, 0); assert.equal(h.store.windows.has('one'), false);
  const notice = h.nodes().find(n => n.props.className === 'live-notice'); assert.ok(notice);
  assert.match(h.crew.notice, /终端.*未能关闭/); assert.match(h.crew.notice, /终端操作失败/);
  assert.equal(h.calls.notices.length, 1);
});

test('roster absence or disconnect alone never closes a terminal', async t => {
  const h = await terminalApp(t), a = h.open('one'); await a.pending;
  delete h.crew.agents.one; h.crew.workspaces[0].windows = ['two'];
  for (const transport of ['disconnected', 'ready']) {
    h.crew.transport = transport; h.nodes(); await flush();
    assert.equal(h.store.tabs.size, 1); assert.equal(h.screens().length, 1); assert.deepEqual(h.calls.close, []);
  }
});
test('a relay still waiting for the model spins only in its own row on desktop and mobile', async t => {
  const { applyAgentEvent } = await import('../src/messages.js');
  const waiting = room => applyAgentEvent(room, { type: 'activity', phase: 'waiting_model', turnId: 'relay-turn' });
  const empty = { id: 'one', state: 'idle', active: null, approvals: {}, messages: [] };
  const relay = waiting(applyAgentEvent(empty, { type: 'flow', turn: false, kind: 'progress', text: '正在回复副窗「样张」', ts: '2026-01-01T00:00:00Z',
    mainWindowMessage: { id: 'relay', phase: 'started', side: 'side', main: 'one', mainTurnId: 'relay-turn' } }));
  assert.equal(relay.active, null);
  const h = await appHarness(); t.after(h.close);
  const indicators = () => h.nodes().filter(node => node.type?.name === 'ActivityIndicator').length;
  h.crew.rooms.one = waiting(empty);
  assert.equal(indicators(), 1, 'control: an ordinary round waiting for the model keeps its bottom spinner');
  h.crew.rooms.one = relay;
  assert.equal(indicators(), 0);
  assert.equal(h.nodes().find(node => node.props.message?.mainWindowReply).props.activity, relay.activity);
  const { evaluateTogether, mount } = await import('./dom-harness.mjs');
  const [{ default: MobileConversation }] = evaluateTogether('../mobile/MobileConversation.jsx');
  const outsideFolds = node => !node.closest('details') || node.closest('details').open;
  for (const [room, spinners] of [[waiting(empty), 1], [relay, 0]]) {
    const crew = { rooms: { one: room }, agents: { one: { displayName: '示例助手', state: 'idle' } }, profile: { name: '示例用户' }, avatars: {}, sideWindows: [], transport: 'ready', readOlder() {}, noteKeep() {}, changeRound() {} };
    const view = await mount(React.createElement(MobileConversation, { crew, client: { deviceId: 'sample', key: (...parts) => parts.join(':'), revision: () => 0 }, selected: 'one', connected: true, draft: '', onChange() {}, onSend() {}, attachments: [], onAddFiles() {}, onRemoveAttachment() {} }));
    try {
      assert.equal([...view.container.querySelectorAll('.activity-indicator')].filter(outsideFolds).length, spinners);
      if (room === relay) assert.equal(view.container.querySelectorAll('.main-window-message[data-phase="started"]').length, 1);
    } finally { await view.unmount(); }
  }
});
