import test from 'node:test';
import { mobileSourceFixture } from './mobile-source-fixture.mjs';
import assert from 'node:assert/strict';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import { controlNodes as nodes, controlReact } from './control-fixture.mjs';
import { applyAgentEvent } from '../src/messages.js';
import { themeEnvironment } from './theme-environment.mjs';
import { viteFileUrl } from './vite-file-url.mjs';
const require = createRequire(import.meta.url), { build } = require('esbuild');
const text = node => typeof node === 'string' || typeof node === 'number' ? String(node) : React.Children.toArray(node?.props?.children).map(text).join('');
const codes = new Map();
async function component(file, environment = {}) {
  if (!codes.has(file)) codes.set(file, (await build({ entryPoints: [fileURLToPath(new URL(file, import.meta.url))], bundle: true, platform: 'node', format: 'cjs', write: false, external: ['react', 'react-dom'], loader: { '.md': 'text', '.css': 'empty' }, plugins: [viteFileUrl, { name: 'device-and-crew', setup(builder) {
    if (!environment.realCrew) builder.onResolve({ filter: /\/useCrew\.js$/ }, () => ({ path: 'crew', namespace: 'fixture' }));
    builder.onResolve({ filter: /\/deviceClient\.js$/ }, () => ({ path: 'client', namespace: 'fixture' }));
    builder.onResolve({ filter: /\/useHomeGroup\.js$/ }, () => ({ path: 'home', namespace: 'fixture' }));
    builder.onLoad({ filter: /.*/, namespace: 'fixture' }, ({ path }) => ({ contents: path === 'crew' ? 'export default () => globalThis.crew;' : path === 'home' ? 'export default () => ({enabled:false});' : 'export const createDeviceClient = () => globalThis.client;', loader: 'js' }));
  } }] })).outputFiles[0].text);
  const frames = new Map(), effects = []; let slots, cursor = 0;
  const hooks = { ...React, useContext: () => true, useEffect(effect, deps) { if (!environment.runEffects) return; const at = cursor++, previous = slots[at]; if (!previous || !deps || deps.some((value, i) => value !== previous.deps[i])) effects.push(() => { previous?.cleanup?.(); slots[at] = { deps, cleanup: effect() }; }); }, useLayoutEffect(effect, deps) { return hooks.useEffect(effect, deps); }, useImperativeHandle() {}, useCallback: callback => callback, useId: () => 'todo-id', useSyncExternalStore: (_subscribe, read) => read(),
    useState(value) { const frame = slots, at = cursor++; if (!(at in frame)) frame[at] = typeof value === 'function' ? value() : value; return [frame[at], update => { frame[at] = typeof update === 'function' ? update(frame[at]) : update; }]; },
    useRef(value) { const at = cursor++; return slots[at] ||= { current: value }; },
    useMemo(compute, deps) { const at = cursor++, previous = slots[at]; if (!previous || !deps || deps.some((value, i) => !Object.is(value, previous.deps[i]))) slots[at] = { deps, value: compute() }; return slots[at].value; },
  };
  let sequence = 0;
  const module = { exports: {} };
  vm.runInNewContext(codes.get(file), { ...themeEnvironment, module, exports: module.exports, AbortController, crypto: { randomUUID: () => `picture-${++sequence}` }, requestAnimationFrame: () => 0, cancelAnimationFrame() {}, ...environment, require: name => name === 'react' ? controlReact(hooks) : name === 'react-dom' ? { createPortal: child => child } : require(name) });
  return { Component: module.exports.default, close() { for (const slots of frames.values()) slots.forEach(slot => slot?.cleanup?.()); }, render(props, Component = module.exports.default) { if (props.source) Object.assign(props.source, { ...mobileSourceFixture(), ...props.source }); if (!frames.has(Component)) frames.set(Component, []); slots = frames.get(Component); cursor = 0; let tree = Component(props); if (tree?.type?.$$typeof === Symbol.for('react.memo')) tree = tree.type.type(tree.props); while (effects.length) effects.shift()(); return tree; } };
}
const latest = (h, tree) => { const node = nodes(tree).find(n => n.type?.name === 'LatestMessages'); return h.render(node.props, node.type); };
const fixture = () => ({ meetingUpdates: { connection: 0, ids: {} }, agents: { one: { displayName: 'One', state: 'idle' }, two: { displayName: 'Two', state: 'idle' } }, rooms: { one: { messages: [], disconnected: false, approvalsReady: true }, two: { messages: [], disconnected: false, approvalsReady: true } }, avatars: {}, workspaces: [{ id: 'desk', windows: ['one', 'two'] }], transport: 'ready', projectsReady: true, approvalStream: 'one', setNotice() {} });
const client = { device: () => ({ id: 'home', state: 'ready', capabilities: [] }), subscribe: () => () => {}, api: async () => ({ meetings: [] }), deviceId: 'home', revision: () => 1, key: (...values) => values.join(':') };

async function app() {
  const crew = fixture(), calls = [], gates = [];
  crew.send = (...args) => { calls.push(args); return new Promise(resolve => gates.push(resolve)); };
  const h = await component('../mobile/MobileApp.jsx', { crew, client, runEffects: true, setTimeout: (...args) => setTimeout(...args).unref(), clearTimeout });
  const connected = h.render({ source: { session: () => ({ phase: 'connected', revision: 1 }) } });
  const render = () => h.render(connected.props, connected.type);
  const allNodes = () => nodes(render()).flatMap(node => node.type?.name === 'MobilePrivateHeader' ? [node, ...nodes(h.render(node.props, node.type))] : [node]);
  const choose = id => {
    for (let i = 0; i < 3; i++) {
      const back = allNodes().find(n => ['返回小机列表', '返回小机状态', '返回Dashboard', '返回列表'].includes(n.props.label));
      if (!back) break;
      back.props.onClick();
    }
    allNodes().find(n => n.props?.onSelect).props.onSelect(id, 'home'); crew.approvalStream = id;
  };
  choose('one');
  const tab = name => {
    if (name === '记录') {
      allNodes().find(n => n.props['aria-label'] === '查看小机状态').props.onClick();
      allNodes().find(n => n.props.onHistory).props.onHistory(crew.approvalStream); render();
    } else allNodes().find(n => n.type?.name === 'MobileWindowMenu').props.onToggleTerminal();
  };
  return { crew, calls, gates, choose, tab, nodes: allNodes, conversation: () => allNodes().find(n => n.props.onSend).props };
}

test('phone private header follows quota, cybersecurity and cleared hold from the same agent', async () => {
  const h = await app(), releaseAt = new Date(2026, 10, 12, 4, 51).toISOString();
  for (const [humanReviewHold, label] of [[{ reason: 'quota', releaseAt }, '额度用完 · 11/12 04:51重置'], [{ reason: 'cybersecurity' }, '被判停着 · 等你处理'], [null, '']]) {
    h.crew.agents.one.humanReviewHold = humanReviewHold;
    const labels = h.nodes().filter(node => node.props?.className === 'human-review-hold-label');
    assert.equal(labels.length, label ? 1 : 0);
    if (label) assert.equal(labels[0].props.children, label);
  }
});

test('phone private header says the model failure once and never its message, idle or busy', async () => {
  const h = await app();
  h.crew.agents.one.modelFailure = { message: 'Failed to authenticate: this login reached its time limit', at: '2026-11-21T06:28:00Z' };
  const said = () => h.nodes().filter(node => ['模型报错', 'Error · 模型报错'].includes(node.props?.children));
  const labels = () => h.nodes().filter(node => node.props?.className === 'human-review-hold-label');
  const leaked = () => h.nodes().some(node => typeof node.props?.children === 'string' && node.props.children.includes('Failed to authenticate'));
  assert.equal(said().length, 1); assert.equal(labels().length, 0); assert.equal(leaked(), false);
  h.crew.rooms.one.state = 'busy';
  assert.equal(said().length, 1); assert.deepEqual(labels().map(node => node.props.children), ['模型报错']); assert.equal(leaked(), false);
});

test('phone conversation banner carries the model failure message of the selected window', async () => {
  const crew = fixture();
  crew.agents.one.modelFailure = { message: 'stopReason: length', at: '2026-11-21T06:28:00Z' };
  const h = await component('../mobile/MobileConversation.jsx');
  const props = { crew, client, selected: 'one', connected: true, draft: '', attachments: [], attachmentLocation: 'upload:one' };
  for (const [liveFeed, showsNotice] of [['unsupported', true], ['live', false], ['connecting', false], [undefined, false]]) {
    crew.liveFeed = liveFeed;
    const notices = nodes(h.render(props)).find(node => node.type?.name === 'ConversationNotices');
    const tree = nodes(notices.type(notices.props));
    assert.equal(tree.find(node => node.type?.name === 'LoginExpiryBanner').props.modelFailure.message, 'stopReason: length');
    assert.equal(tree.some(node => node.props?.role === 'status' && /不会实时更新/.test(text(node))), showsNotice);
  }
});

test('bridged conversation sends attachments but has no local controls, sessions or workspace file actions', async () => {
  const h = await app(), loads = []; h.crew.agentsReady = true; h.crew.loadSessions = id => loads.push(id);
  h.crew.agents.one = { displayName: '外地鼠', transport: 'terminal', online: true, residence: { device: 'dev-b', name: '乙台-7Q', kind: 'side', thread: '实验线' } };
  assert.ok(!h.nodes().some(n => ['终端看板', '窗口设置', '窗口菜单'].includes(n.props.label)));
  const menu = h.nodes().find(n => n.type?.name === 'MobileWindowMenu').props;
  assert.equal(menu.onToggleTerminal, null); assert.equal(menu.onSettings, null);
  assert.ok(!h.nodes().some(n => n.props.onChangeSession || n.props.onSave));
  h.nodes().find(n => n.props['aria-label'] === '查看小机状态').props.onClick();
  h.nodes().find(n => n.props.onHistory).props.onHistory('one');
  assert.deepEqual(loads, []);
  h.choose('one'); h.conversation().onChange('只发这句文字');
  assert.equal(h.conversation().onAddFiles([new File(['test'], 'x.txt', { type: 'text/plain' })]).notice, '已添加 1 个附件');
  assert.equal(h.conversation().attachments.length, 1);
  const sending = h.conversation().onSend();
  assert.equal(h.calls[0][0], 'one'); assert.equal(h.calls[0][1], '只发这句文字'); assert.equal(h.calls[0][2].length, 1);
  assert.equal(h.calls[0][2][0].file.name, 'x.txt');
  h.gates.shift()(true); await sending;
  const conversation = await component('../mobile/MobileConversation.jsx');
  const tree = latest(conversation, conversation.render({ ...h.conversation(), crew: h.crew, client, selected: 'one', connected: true }));
  assert.match(text(tree), /住在乙台-7Q/);
  assert.doesNotMatch(text(tree), /只能发文字/);
  const composer = nodes(tree).find(n => n.props.imagesAllowed !== undefined);
  assert.equal(composer.props.imagesAllowed, true); assert.equal(composer.props.filesAllowed, true);
  const c = await component('../mobile/MobileComposer.jsx');
  const rendered = c.render(composer.props);
  assert.ok(nodes(rendered).some(n => n.type === 'input' && n.props.type === 'file'));
  assert.ok(nodes(rendered).some(n => n.props.label === '添加图片或文件'));
  const requests = [], sender = await component('../src/useCrew.js', { realCrew: true, URL });
  h.crew.send = sender.render({ ...client, api: async (route, options) => { requests.push({ route, options }); return { ok: true }; } }).send;
  h.conversation().onChange('真用useCrew发文字'); await h.conversation().onSend();
  assert.equal(requests.length, 1); assert.equal(requests[0].route, '/api/agent/one/chat'); assert.equal(requests[0].options.method, 'POST');
  assert.equal(requests[0].options.body.message, '真用useCrew发文字'); assert.equal(requests[0].options.body.attachments, undefined);
  h.crew.agents = { two: h.crew.agents.two }; h.crew.rooms = { two: h.crew.rooms.two };
  h.nodes();
  assert.ok(h.nodes().some(n => n.props.onSelect));
  assert.match(h.nodes().map(n => typeof n.props.children === 'string' ? n.props.children : '').join(''), /那个窗口已经不在了/);
  assert.ok(!h.nodes().some(n => n.props.onSend));
});

test('mobile remote file attachment opens its window upload location', async () => {
  const crew = fixture(), calls = [];
  crew.agents.one.residence = { device: 'member', name: 'Member' };
  crew.rooms.one.messages = [{ id: 'file', role: 'assistant', text: '', attachments: [{ name: 'word.txt', type: 'text/plain', path: '/home/word.txt', size: 4 }] }];
  const h = await component('../mobile/MobileConversation.jsx');
  const tree = latest(h, h.render({ crew, client, selected: 'one', connected: true, draft: '', attachments: [], attachmentLocation: 'upload:one', onOpenFile: value => calls.push(value) }));
  const chat = nodes(tree).find(node => node.type?.name === 'ChatMessage');
  const message = h.render(chat.props, chat.type);
  const list = nodes(message).find(node => node.type?.name === 'AttachmentList');
  const attachmentList = h.render(list.props, list.type);
  const attachment = nodes(attachmentList).find(node => node.type?.name === 'Attachment');
  const card = nodes(h.render(attachment.props, attachment.type)).find(node => node.type === 'button');
  assert.equal(card.type, 'button');
  card.props.onClick();
  assert.equal(calls.length, 1);
  assert.equal(calls[0].location, 'upload:one');
  assert.equal(calls[0].path, '/home/word.txt');
});

test('mobile remote assistant text does not offer a workspace path action', async () => {
  const a = await app();
  a.crew.agents.one.residence = { device: 'member', name: 'Member' };
  a.crew.workspaces = [];
  a.crew.rooms.one.messages = [{ id: 'reply', role: 'assistant', name: 'One', text: 'See `/fixture/word.txt`', date: new Date().toISOString() }];
  const conversation = await component('../mobile/MobileConversation.jsx');
  const tree = latest(conversation, conversation.render(a.conversation()));
  const chat = nodes(tree).find(node => node.type?.name === 'ChatMessage');
  assert.equal(chat.props.fileContext, undefined);
  const message = conversation.render(chat.props, chat.type);
  const body = nodes(message).find(node => node.type?.name === 'MessageBody');
  const markdown = conversation.render(body.props, body.type);
  assert.equal(markdown.type.name, 'MessageMarkdown'); assert.equal(markdown.props.fileContext, undefined);
  assert.equal(markdown.props.onOpenFile, undefined);
});

test('mobile remote window sends its actual attachment draft, including an attachment-only message', async () => {
  const h = await app();
  h.crew.agents.one.residence = { device: 'member', name: 'Member' };
  const file = new File(['remote-file-bytes'], 'remote.txt', { type: 'text/plain' });
  assert.equal(h.conversation().onAddFiles([file]).notice, '已添加 1 个附件');
  assert.equal(h.conversation().attachments.length, 1);
  const sending = h.conversation().onSend();
  assert.equal(h.calls.length, 1);
  assert.equal(h.calls[0][0], 'one');
  assert.equal(h.calls[0][1], '');
  assert.equal(h.calls[0][2].length, 1);
  assert.equal(h.calls[0][2][0].file, file);
  assert.equal(await h.calls[0][2][0].file.text(), 'remote-file-bytes');
  h.gates.shift()(true); await sending;
  assert.equal(h.conversation().attachments.length, 0);
});

test('a phone shows the wash-in-progress line only for an automatic wash; a manual wash keeps the activity indicator', async () => {
  const h = await component('../mobile/MobileConversation.jsx');
  for (const auto of [true, false]) {
    const crew = fixture();
    crew.rooms.one = applyAgentEvent({ ...crew.rooms.one, active: 'live', activity: { phase: 'waiting_model' } }, { type: 'wash', phase: 'start', auto, ts: '2026-11-28T14:00:00.000Z' });
    const tree = nodes(latest(h, h.render({ crew, client, selected: 'one', connected: true, draft: '', attachments: [] })));
    assert.equal(tree.some(node => node.type?.name === 'WashNotice'), auto, `auto=${auto}: wash line`);
    assert.equal(tree.some(node => node.type?.name === 'ActivityIndicator'), !auto, `auto=${auto}: activity indicator`);
  }
});

test('mobile conversation and terminal board consume the same split timeline', async () => {
  const messages = [{ id: 'turn', role: 'assistant', name: 'One', date: '2026-01-01T00:00:00.000Z', phase: 'done', turn: {
    version: 1, id: 'record', startedAt: '2026-01-01T00:00:00.000Z', durationMs: 3000, items: [
      { type: 'tool', id: 'first', name: 'Read', status: 'done', startedAt: '2026-01-01T00:00:01.000Z' },
      { type: 'tool', id: 'second', name: 'Write', status: 'done', startedAt: '2026-01-01T00:00:03.000Z' },
    ],
  } }, { id: 'group', role: 'system', text: '收到群消息', date: '2026-01-01T00:00:02.000Z', delivery: 'group' }];
  const crew = fixture(); crew.rooms.one.messages = messages;
  const conversation = await component('../mobile/MobileConversation.jsx');
  const tree = latest(conversation, conversation.render({ crew, client, selected: 'one', connected: true, draft: '', attachments: [] }));
  assert.equal(nodes(tree).filter(node => node.props?.message).map(node => node.props.message.id).join(','),
    'turn:timeline:0,group,turn:timeline:1');
  const shell = await app(); shell.crew.rooms.one.messages = messages; shell.tab('终端看板');
  assert.equal(Array.from(shell.conversation().messages, message => message.id).join(','), 'turn:timeline:0,group,turn:timeline:1');
});

test('mobile board shares text and image drafts and only local claude/pi get commands', async () => {
  const h = await app(), tab = h.tab;
  h.conversation().onChange('!ls'); h.conversation().onAddFiles([new File(['pixels'], 'one.png')]);
  tab('终端看板');
  let board = h.conversation(); assert.equal(board.mobile, true); assert.equal(board.value, '!ls'); assert.equal(board.attachments.length, 1); assert.equal(board.onSendShell, undefined); assert.equal(board.onAbortShell, undefined);
  const sending = board.onSend(); assert.equal(h.calls[0][1], '!ls'); h.gates.shift()(false); await sending;
  for (const [transport, runner, capabilities, allowed] of [['local', 'pi', { slashCommands: true }, true], ['local', 'claude', { slashCommands: true }, true], ['remote', 'pi', { slashCommands: true }, false], ['local', 'other', { slashCommands: false }, false]]) {
    Object.assign(h.crew.agents.one, { transport, runner, capabilities }); assert.equal(typeof h.conversation().onSendCommand === 'function', allowed);
  }
  board.onChange('board draft'); tab('对话'); assert.equal(h.conversation().draft, 'board draft'); assert.equal(h.conversation().attachments.length, 1);
});

test('status-card history waits for the selected window commit before loading its sessions', async () => {
  const h = await app(), loads = []; h.crew.loadSessions = id => loads.push(id);
  h.nodes().find(n => n.props['aria-label'] === '查看小机状态').props.onClick();
  h.nodes().find(n => n.props.onHistory).props.onHistory('two');
  assert.deepEqual(loads, [], 'the old window lifecycle must not receive the read');
  h.crew.approvalStream = 'two'; h.nodes(); assert.deepEqual(loads, ['two']);
  h.nodes(); assert.deepEqual(loads, ['two'], 'unchanged renders do not repeat the read');
});

test('mobile history late completion does not navigate another window and settings pass authoritative life fields', async () => {
  const h = await app(), loads = [], saves = []; h.crew.loadSessions = id => loads.push(id); h.crew.saveSettings = (...args) => saves.push(args);
  const tab = h.tab;
  let finish;
  h.crew.changeSession = () => new Promise(resolve => { finish = resolve; });
  tab('记录'); assert.deepEqual(loads, ['one']);
  const switching = h.nodes().find(n => n.props.onChangeSession).props.onChangeSession('previous');
  h.choose('two'); tab('终端看板'); finish(true); await switching;
  assert.equal(h.conversation().mobile, true);
  const fields = { permissions: 'ask', launchReady: true, idleShutdown: true, washRule: { modes: ['tokens'] }, autoWash: { enabled: false, by: 'tokens', limit: 200000 }, autoWashActive: false, autoCompact: true, autoCompactAvailable: true, compactKind: 'companion', lifetick: true, wakeMessage: 'same wake' };
  Object.assign(h.crew.agents.two, fields); h.nodes().find(n => n.type?.name === 'MobileWindowMenu').props.onSettings();
  const settings = h.nodes().find(n => n.props.onSave); assert.equal(settings.props.mobile, true); assert.equal(settings.props.onChangeBrain, undefined); assert.equal(settings.props.onReadKimiCu, undefined);
  for (const [key, value] of Object.entries(fields)) assert.equal(settings.props[key], value, key);
  settings.props.onSave({ wakeMessage: 'updated' }); assert.deepEqual(saves, [['two', { wakeMessage: 'updated' }]]);
});

test('mobile history switches exact IDs, confirms new session, and guards busy or concurrent actions', { timeout: 90_000 }, async () => {
  const { runSessionPages } = await import('./session-pages-harness.mjs');
  await runSessionPages({ kinds: ['actions'] });
});

test('mobile image and text drafts stay per window, lock duplicate submits and clear only acknowledged snapshot', async () => {
  const h = await app(), image = new File(['first'], 'first.png', { type: 'image/png' }), next = new File(['next'], 'next.jpg', { type: 'image/jpeg' });
  h.conversation().onChange('first words'); h.conversation().onAddFiles([image]); h.conversation().onAddFiles([next]);
  assert.deepEqual(Array.from(h.conversation().attachments, item => item.file.name), ['first.png', 'next.jpg']);
  h.conversation().onRemoveAttachment(h.conversation().attachments[1].id);
  const sending = h.conversation().onSend(); h.conversation().onSend();
  assert.equal(h.calls.length, 1); assert.equal(h.calls[0][0], 'one'); assert.equal(h.calls[0][1], 'first words'); assert.equal(h.calls[0][2][0].file, image);
  h.choose('two'); assert.equal(h.conversation().draft, ''); assert.equal(h.conversation().attachments.length, 0);
  h.conversation().onChange('other'); h.conversation().onAddFiles([next]); h.gates.shift()(false); await sending;
  h.choose('one'); assert.equal(h.conversation().draft, 'first words'); assert.equal(h.conversation().attachments[0].file, image);
  const retry = h.conversation().onSend(); h.conversation().onChange('new words'); h.conversation().onAddFiles([next]);
  h.choose('two'); h.gates.shift()(true); await retry;
  assert.equal(h.conversation().draft, 'other'); assert.equal(h.conversation().attachments[0].file, next);
  h.choose('one'); assert.equal(h.conversation().draft, 'new words'); assert.equal(h.conversation().attachments.length, 1); assert.equal(h.conversation().attachments[0].file, next);
});

test('mobile allows image-only send and keeps all drafts offline', async () => {
  const h = await app(); h.conversation().onAddFiles([new File(['pixels'], 'one.png')]);
  h.crew.transport = 'offline'; await h.conversation().onSend(); assert.equal(h.calls.length, 0); assert.equal(h.conversation().attachments.length, 1);
  h.crew.transport = 'ready'; const sending = h.conversation().onSend(); assert.equal(h.calls[0][1], ''); h.gates.shift()(true); await sending; assert.equal(h.conversation().attachments.length, 0);
});

test('mobile image-only capability rejects unsupported formats and reuses MIME fallback without sending', async () => {
  const calls = [], h = await component('../mobile/MobileComposer.jsx');
  const props = { value: 'keep words', connected: true, name: 'One', filesAllowed: false, onAddFiles: files => calls.push(files), onSend() { throw Error('must not send on pick'); } };
  const event = { target: { value: 'selected', files: [new File(['heic'], 'photo.heic', { type: 'image/heic' }), new File(['jpg'], 'photo.JPG'), new File(['png'], 'photo.png', { type: 'application/octet-stream' })] } };
  nodes(h.render(props)).find(n => n.type === 'input').props.onChange(event);
  assert.equal(event.target.value, ''); assert.equal(calls.length, 1); assert.equal(calls[0].length, 1); assert.equal(calls[0][0].name, 'photo.JPG');
  assert.match(text(h.render(props)), /这张图的格式发不了，换一张试试/); assert.equal(nodes(h.render(props)).find(n => n.type === 'textarea').props.value, 'keep words');
  const input = nodes(h.render(props)).find(n => n.type === 'input'); assert.equal(input.props.accept, 'image/png,image/jpeg,image/gif,image/webp'); assert.equal(input.props.capture, undefined); assert.ok(input.props.multiple);
  for (const type of ['image/png', 'image/jpeg', 'image/gif', 'image/webp']) input.props.onChange({ target: { files: [new File(['image'], 'picture', { type })] } });
  assert.equal(calls.length, 5);
});

for (const [label, change, disabled] of [
  ['ready', () => {}, false],
  ['transport offline', crew => { crew.transport = 'offline'; }, true],
  ['other window stream', crew => { crew.approvalStream = 'two'; }, true],
  ['disconnected room', crew => { crew.rooms.one.disconnected = true; }, true],
  ['snapshot not ready', crew => { crew.rooms.one.approvalsReady = false; }, true],
]) test(`mobile approval ${label} uses desktop gate and lives outside collapsed process`, async () => {
  const crew = fixture(), calls = []; crew.answerApproval = (...args) => calls.push(args);
  crew.rooms.one.approvals = { a: { requestId: 'a', title: 'Read', tool: 'read', input: '<params>' } };
  crew.rooms.one.messages = [{ id: 'turn', role: 'assistant', turn: { items: [{ id: 'tool', type: 'tool', name: 'Read', status: 'running' }] }, phase: 'streaming' }];
  change(crew);
  const h = await component('../mobile/MobileConversation.jsx');
  const tree = latest(h, h.render({ crew, client, selected: 'one', connected: !disabled, draft: '', attachments: [] }));
  const card = nodes(tree).find(n => n.props.request?.requestId === 'a');
  assert.equal(Boolean(card.props.disabled), disabled);
  const stream = nodes(tree).find(n => n.props.role === 'log'); assert.ok(React.Children.toArray(stream.props.children).some(child => child.type === card.type && child.props.request?.requestId === 'a'));
  const html = renderToStaticMarkup(tree);
  assert.match(html, /turn-process-group/); assert.match(html, /data-approval="a"/);
  assert.ok(html.indexOf('data-approval="a"') > html.indexOf('</article>'));
  for (const decision of ['allow', 'deny', 'allow_session']) card.props.onAnswer(decision);
  assert.deepEqual(calls, [['one', 'a', 'allow'], ['one', 'a', 'deny'], ['one', 'a', 'allow_session']]);
});

test('mobile header passes current window todo and no todo renders no trigger', async () => {
  const h = await app(); h.crew.rooms.one.todo = { sessionId: 'first', items: [{ title: 'Read', status: 'done' }] };
  const todo = () => h.nodes().find(n => n.props.triggerLabel === '待办');
  assert.equal(todo().props.todo.sessionId, 'first'); assert.equal(todo().props.closeLabel, '关闭'); assert.equal(todo().props.iconOnly, true);
  const firstKey = todo().key; h.choose('two'); assert.notEqual(todo().key, firstKey); assert.equal(todo().props.todo, undefined);
  const t = await component('../src/TodoPanel.jsx'); assert.equal(t.render({ todo: { sessionId: 'next', items: [] } }), null);
});

test('shared todo defaults keep desktop trigger markup, mobile only opts into labels and close action', async () => {
  const h = await component('../src/TodoPanel.jsx');
  const props = { todo: { sessionId: 'one', items: [{ title: 'Read', status: 'done' }, { title: 'Write', status: 'pending' }] }, containerRef: { current: {} } };
  let tree = h.render(props), trigger = nodes(tree).find(n => n.type === 'button');
  assert.equal(text(trigger), '1/2'); assert.equal(trigger.props['aria-label'], '待办 1/2');
  trigger.props.onClick(); tree = h.render(props);
  assert.equal(nodes(tree).filter(n => n.type === 'button').length, 1); assert.equal(text(nodes(tree).find(n => n.type === 'h2')), 'Todo');
  let focused = 0; trigger.props.ref.current = { isConnected: true, focus: () => focused++ };
  tree = h.render({ ...props, triggerLabel: '待办', closeLabel: '关闭' });
  assert.equal(text(nodes(tree).find(n => n.type === 'button')), '待办 1/2');
  const close = nodes(tree).find(n => n.type === 'button' && n.props['aria-label'] === '关闭');
  assert.equal(close.props.className, 'close-button'); assert.equal(text(close), ''); close.props.onClick();
  assert.equal(focused, 1); assert.ok(!nodes(h.render(props)).some(n => n.props.role === 'dialog'));
});

test('mobile icon long press reveals its label without performing the action', async () => {
  let tick, milliseconds, calls = 0, prevented = 0;
  const anchor = { ownerDocument: { body: {} } };
  const h = await component('../src/MobileIconButton.jsx', { setTimeout: (callback, ms) => { tick = callback; milliseconds = ms; return 1; }, clearTimeout: () => { tick = null; } });
  const props = { label: '重启', onClick: () => calls++ }, tree = () => nodes(h.render(props)), button = () => tree().find(n => n.type === 'button');
  const label = () => tree().find(n => n.props.role === 'tooltip');
  assert.equal(button().props['aria-label'], '重启'); assert.equal(button().props.title, undefined); assert.equal(label(), undefined);
  button().props.onPointerDown({ pointerType: 'touch', currentTarget: anchor }); assert.equal(milliseconds, 500); tick();
  assert.equal(label().props.children, '重启');
  button().props.onPointerUp(); button().props.onClick({ preventDefault() { prevented++; } });
  assert.equal(calls, 0); assert.equal(prevented, 1);
  button().props.onPointerDown({ pointerType: 'mouse', currentTarget: anchor }); assert.equal(label(), undefined);
  button().props.onClick({}); assert.equal(calls, 1);
  button().props.onPointerDown({ pointerType: 'touch', currentTarget: anchor }); tick(); assert.ok(label());
  button().props.onPointerCancel(); assert.equal(label(), undefined);
  button().props.onPointerDown({ pointerType: 'touch', currentTarget: anchor }); button().props.onPointerCancel(); assert.equal(tick, null);
});

test('mobile file selection and paste keep bytes and do not send or consume plain-text paste', async () => {
  const files = [], h = await component('../mobile/MobileComposer.jsx');
  const props = { value: 'keep draft', connected: true, onAddFiles: incoming => files.push(...incoming), onSend() { throw Error('selecting must not send'); } };
  const file = new File(['sample'], 'sample.txt', { type: 'text/plain' });
  const input = nodes(h.render(props)).find(n => n.props['aria-label'] === '选择附件');
  input.props.onChange({ target: { files: [file], value: 'selected' } });
  assert.equal(files[0], file); assert.equal(await files[0].text(), 'sample');
  let prevented = 0;
  const field = nodes(h.render(props)).find(n => n.type === 'textarea');
  field.props.onPaste({ clipboardData: { files: [], getData: () => 'ordinary words' }, preventDefault() { prevented++; } });
  assert.equal(prevented, 0); assert.equal(files.length, 1);
  field.props.onPaste({ clipboardData: { files: [file], getData: () => '' }, preventDefault() { prevented++; } });
  assert.equal(prevented, 1); assert.equal(files[1], file);
  const locked = nodes(h.render({ ...props, pending: true })).find(n => n.type === 'textarea');
  locked.props.onPaste({ clipboardData: { files: [file] } }); assert.equal(files.length, 2);
  assert.equal(nodes(h.render({ ...props, imagesAllowed: false })).some(n => n.type === 'input'), false);
});

for (const [start, end, expected] of [[3, 3, '先写 @One 替换 后文'], [3, 5, '先写 @One  后文']]) test(`mobile mention button inserts at ${start}:${end} without sending or losing attachments`, async () => {
  let focused = 0, cursor;
  const h = await component('../mobile/MobileComposer.jsx', { requestAnimationFrame: fn => fn() });
  const attachments = [{ id: 'keep', file: new File(['same bytes'], 'keep.png') }];
  const props = { value: '先写 替换 后文', connected: true, mentionAgents: { one: { displayName: 'One' }, two: { displayName: 'Two' } }, avatars: { one: 'blob:one' }, attachments, onChange: value => { props.value = value; }, onSend() { throw Error('mention must not send'); } };
  const all = () => nodes(h.render(props)), field = () => all().find(n => n.type === 'textarea');
  field().props.ref.current = { selectionStart: start, selectionEnd: end, focus() { focused++; }, setSelectionRange(a, b) { cursor = [a, b]; } };
  all().find(n => n.props.label === '选择要@的成员').props.onClick();
  const member = all().find(n => n.type === 'button' && text(n) === 'One');
  assert.equal(nodes(member).find(n => n.type === 'img').props.src, 'blob:one'); member.props.onClick();
  assert.equal(props.value, expected); assert.deepEqual(cursor, [8, 8]); assert.equal(focused, 1);
  assert.equal(all().find(n => n.props.attachments).props.attachments, attachments);
  assert.equal(all().some(n => n.props['aria-label'] === '选择要唤醒的成员'), false);
  assert.equal(all().find(n => n.type === 'textarea').props.value, expected);
});

test('mobile mention list follows names and removals, preserves typed filtering and home initials, and closes outside', async () => {
  const listeners = new Map(), h = await component('../mobile/MobileComposer.jsx', { runEffects: true, window: Object.assign(new EventTarget(), { innerHeight: 844 }), document: { documentElement: { style: { setProperty() {}, removeProperty() {} } }, addEventListener: (name, fn) => listeners.set(name, fn), removeEventListener: name => listeners.delete(name) }, requestAnimationFrame: fn => fn() });
  const props = { value: '', connected: true, mentionAgents: { one: { displayName: 'Same' }, two: { displayName: 'Same' } }, mentionInitials: true, imagesAllowed: false, onChange: value => { props.value = value; } };
  const all = () => nodes(h.render(props)), trigger = () => all().find(n => n.props.label === '选择要@的成员');
  trigger().props.onClick();
  assert.deepEqual(all().filter(n => n.type === 'small').map(text), ['one', 'two']);
  assert.deepEqual(all().filter(n => n.props.className === 'mobile-mention-initial').map(text), ['S', 'S']);
  props.mentionAgents = { one: { displayName: 'Renamed' } };
  assert.ok(all().find(n => n.type === 'button' && text(n) === 'RRenamed')); assert.equal(all().some(n => text(n) === 'Same'), false);
  listeners.get('pointerdown')({ target: {} }); assert.equal(all().some(n => n.props['aria-label'] === '选择要唤醒的成员'), false);
  const field = all().find(n => n.type === 'textarea'); field.props.onChange({ target: { value: '@Ren', selectionStart: 4, selectionEnd: 4 } });
  assert.ok(all().find(n => n.type === 'button' && text(n) === 'RRenamed'));
  props.mentionReady = false; assert.equal(trigger().props.disabled, true); assert.match(text(h.render(props)), /正在读取群成员/); assert.doesNotMatch(text(h.render(props)), /没有匹配/);
  props.mentionReady = true;
  props.connected = false; assert.equal(trigger().props.disabled, true); assert.equal(all().some(n => n.props['aria-label'] === '选择要唤醒的成员'), false);
  props.connected = true; props.mentionAgents = undefined; assert.equal(trigger(), undefined); h.close();
});

test('mobile mention button follows a moved selection and Escape does not reopen on focus return', async () => {
  const h = await component('../mobile/MobileComposer.jsx', { requestAnimationFrame: fn => fn() });
  const props = { value: '@O later', connected: true, mentionAgents: { one: { displayName: 'One' } }, onChange: value => { props.value = value; } };
  const all = () => nodes(h.render(props)), field = () => all().find(n => n.type === 'textarea');
  const input = { value: props.value, selectionStart: 2, selectionEnd: 2, focus() {}, setSelectionRange() {} }; field().props.ref.current = input;
  field().props.onSelect({ target: input }); assert.ok(all().some(n => n.props.className === 'mobile-mention-menu'));
  h.render(props).props.onKeyDown({ key: 'Escape', stopPropagation() {} }); field().props.onSelect({ target: input });
  assert.equal(all().some(n => n.props.className === 'mobile-mention-menu'), false);
  all().find(n => n.props.label === '选择要@的成员').props.onClick(); input.selectionStart = 3; input.selectionEnd = 8; field().props.onSelect({ target: input });
  all().find(n => n.type === 'button' && text(n) === 'One').props.onClick(); assert.equal(props.value, '@O @One ');
});

test('mobile messages keep the shared image viewer instead of a second phone-only dialog', () => {
  const conversation = readFileSync(fileURLToPath(new URL('../src/Conversation.jsx', import.meta.url)), 'utf8');
  const mobileCss = readFileSync(fileURLToPath(new URL('../mobile/mobile-conversation.css', import.meta.url)), 'utf8');
  assert.match(conversation, /import ImageViewer from '.\/ImageViewer\.jsx'/);
  assert.match(conversation, /<ImageViewer modal/);
  assert.doesNotMatch(mobileCss, /attachment-dialog/);
});

for (const standalone of [false, true]) test(`mobile viewport follows keyboard bounds, preserves pinch zoom and cleans listeners (standalone=${standalone})`, async () => {
  const documentEvents = new Map(), windowEvents = new Map(), viewportEvents = new Map(), styles = new Map(), writes = [], dataset = {};
  const viewport = { height: 812, width: 402, offsetTop: 0, scale: 1, addEventListener: (name, fn) => viewportEvents.set(name, fn), removeEventListener: name => viewportEvents.delete(name) };
  const browser = { visualViewport: viewport, navigator: { standalone }, innerHeight: viewport.height, addEventListener: (name, fn) => windowEvents.set(name, fn), removeEventListener: name => windowEvents.delete(name) };
  const h = await component('../mobile/MobileApp.jsx', { runEffects: true,
    window: browser,
    document: { documentElement: { dataset, style: { setProperty: (name, value) => { styles.set(name, value); writes.push(name); }, removeProperty: name => styles.delete(name) } }, addEventListener: (name, fn) => documentEvents.set(name, fn), removeEventListener: name => documentEvents.delete(name) },
  });
  h.render({ source: { session: () => ({ phase: 'unpaired' }) } });
  const read = () => [styles.get('--mobile-height'), styles.get('--mobile-top')];
  const geometry = () => [`${viewport.height}px`, `${viewport.offsetTop}px`];
  const resizeAndScroll = (height, offsetTop) => {
    Object.assign(viewport, { height, offsetTop });
    browser.innerHeight = height;
    writes.length = 0;
    viewportEvents.get('resize')();
    assert.deepEqual(read(), geometry(), 'first coherent geometry event updates the shell before the next frame');
    assert.deepEqual(writes.splice(0), ['--mobile-height', '--mobile-top']);
    viewportEvents.get('scroll')();
    windowEvents.get('resize')();
    assert.deepEqual(writes, [], 'trailing notifications with unchanged geometry do not move the shell again');
  };
  assert.deepEqual(read(), geometry());
  assert.equal(dataset.mobileKeyboard, undefined);
  if (standalone) {
    writes.length = 0;
    viewport.height = 408;
    viewportEvents.get('resize')();
    assert.deepEqual(read(), ['408px', '0px'], 'standalone uses visualViewport height immediately when no tap animation owns the shell');
    assert.equal(dataset.mobileKeyboard, 'open');
    assert.deepEqual(writes.splice(0), ['--mobile-height']);
    viewport.offsetTop = 404;
    browser.innerHeight = 408;
    viewportEvents.get('scroll')();
    assert.deepEqual(read(), geometry(), 'offsetTop updates without rewriting unchanged height');
    assert.deepEqual(writes.splice(0), ['--mobile-top']);
    viewportEvents.get('resize')();
    assert.deepEqual(writes, []);
  } else {
    resizeAndScroll(408, 404);
    assert.equal(dataset.mobileKeyboard, 'open');
  }
  const open = read();
  viewport.scale = 2; viewport.height = 200; viewportEvents.get('scroll')(); assert.deepEqual(read(), open);
  viewport.scale = 1; resizeAndScroll(812, 0);
  assert.equal(dataset.mobileKeyboard, undefined);
  viewport.height -= 20; browser.innerHeight = viewport.height;
  windowEvents.get('pageshow')(); assert.deepEqual(read(), geometry());
  documentEvents.get('keydown')({ key: 'Tab' }); assert.equal(dataset.mobileInput, 'keyboard'); documentEvents.get('pointerdown')(); assert.equal(dataset.mobileInput, 'pointer');
  h.close(); assert.equal(styles.size + documentEvents.size + windowEvents.size + viewportEvents.size, 0); assert.equal(dataset.mobileInput, undefined); assert.equal(dataset.mobileKeyboard, undefined);
});

test('desktop summary keeps context and session formatting and standalone context keeps its label', async () => {
  const usage = await component('../src/Usage.jsx'), context = await component('../src/ContextUsage.jsx');
  const value = { tokens: 32000, window: 256000, sessionBytes: 2048 };
  const tree = usage.render({ context: value });
  const summaryNode = nodes(tree).find(node => node.type?.name === 'UsageSummary');
  const summary = summaryNode.type(summaryNode.props);
  const details = nodes(tree).find(node => node.props.className === 'usage-details');
  assert.equal(summary.props.hidden, undefined);
  assert.match(renderToStaticMarkup(summary), /<span>Context: 32k\/256k<\/span><span>Session: 2 KB<\/span>/);
  assert.equal(details.props.hidden, true); assert.equal(renderToStaticMarkup(details).replace(/<[^>]+>/g, ''), '额度：—速度—');
  assert.equal(renderToStaticMarkup(context.render({ context: value, label: '上下文' })), '<span>上下文 32k/256k</span>');
  assert.equal(renderToStaticMarkup(context.render({})), '<span>Context: —/—</span>');
  assert.equal(renderToStaticMarkup(context.render({ context: { tokens: 1250000, window: 2000000 } })), '<span>Context: 1.25M/2M</span>');
});
test('a refused sentence stays in the mobile box and a collected side shows the resume hint', async () => {
  const h = await app();
  h.choose('one');
  h.crew.sideWindows = [{ id: 'one', displayName: 'One', workspace: 'desk',
    side: { parent: 'main', branch: 'branch-一条线', parentThread: '一条线', collected: true } }];
  const conversation = await component('../mobile/MobileConversation.jsx');
  const tree = latest(conversation, conversation.render({ ...h.conversation(), crew: h.crew, client, selected: 'one', connected: true }));
  const composer = nodes(tree).find(node => node.props.imagesAllowed !== undefined);
  assert.equal(composer.props.placeholder, '这只副窗收了，发一句话就叫回来', '手机上提示同一句');
  h.conversation().onChange('这句被挡了');
  const sending = h.conversation().onSend();
  h.gates.shift()(false);
  assert.equal(await sending, false);
  assert.equal(h.conversation().draft, '这句被挡了', '被挡时那句留在框里');
});

