import test from 'node:test';
import assert from 'node:assert/strict';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { load, mounted, plain, text } from './board-test-harness.mjs';
import { load as loadLive, mount } from './dom-harness.mjs';
import { deviceHarness } from './device-harness.mjs';
import { companionWindowState, nextCompanionRelays, withCompanionRelays } from '../src/companionWindowState.js';
import { applyAgentEvent } from '../src/messages.js';
import { emptyRoom } from '../src/roomEvents.js';

const initial = { id: 'companion', displayName: '陪伴', mouseName: '样鼠', windows: ['a', 'b'], conversationRelay: { enabled: true, content: 'messages' }, activeMain: 'a' };
const deferred = () => { let resolve, reject; const promise = new Promise((yes, no) => { resolve = yes; reject = no; }); return { promise, resolve, reject }; };
const mode = h => h.node(node => node.type?.name === 'HandoffModeSelector');
const toggle = h => h.node(node => node.props.role === 'switch');
const button = (h, label) => h.node(node => node.type === 'button' && text(node) === label);

function setup(t, save = async input => ({ ...initial, conversationRelay: { ...initial.conversationRelay, ...input.conversationRelay } })) {
  const writes = []; let closes = 0;
  const parent = mounted('WorkspaceSettingsDialog.jsx', { workspace: initial, onSave: async input => {
    writes.push(input);
    const workspace = await save(input);
    parent.render({ workspace });
    return workspace;
  }, onClose: () => closes++, onArchive() {} });
  const relay = () => parent.node(node => node.type?.name === 'WorkspaceConversationRelay');
  const child = mounted('WorkspaceConversationRelay.jsx', relay().props);
  const sync = () => child.render(relay().props);
  t.after(() => { child.close(); parent.close(); });
  return { parent, child, writes, sync, closes: () => closes };
}

test('relay section exists only for a workspace that exposes conversationRelay', t => {
  const { parent } = setup(t);
  assert.ok(parent.node(node => node.type?.name === 'WorkspaceConversationRelay'));
  for (const workspace of [{ id: 'desk', windows: [] }, { id: 'companion', windows: [] }]) {
    parent.render({ workspace });
    assert.equal(parent.node(node => node.type?.name === 'WorkspaceConversationRelay'), undefined);
  }
});

test('enabled relay exposes approved copy and choices; disabled relay hides the whole choice section', async t => {
  const h = setup(t), { child } = h;
  assert.match(text(child.render()), /切换到另一扇主窗时，带着之前的对话接着聊，不用从头开始。切过去以后，原来那扇自动休眠。/);
  assert.match(text(child.render()), /仅限陪伴工作区的主窗。/);
  assert.match(text(child.render()), /选择后即生效，不另点保存。/);
  assert.deepEqual(plain(mode(child).props.options), [
    { value: 'messages', label: '仅对话消息（默认）', description: '切得快，占用少' },
    { value: 'messages_and_tools', label: '对话消息和工具记录', description: '新窗口也知道之前读过哪些文件、做过什么，占用更多' },
  ]);
  await toggle(child).props.onClick(); h.sync();
  assert.equal(toggle(child).props['aria-checked'], false);
  assert.match(text(child.render()), /关闭时，每扇主窗各聊各的。/);
  assert.match(text(child.render()), /仅限陪伴工作区的主窗。/);
  assert.equal(mode(child), undefined);
  assert.doesNotMatch(text(child.render()), /选择后即生效/);
  assert.deepEqual(plain(h.writes), [{ conversationRelay: { enabled: false } }]);
});

test('content patch sends only content and follows the authoritative returned workspace', async t => {
  const h = setup(t, async () => ({ ...initial, conversationRelay: { enabled: false, content: 'messages' } }));
  await mode(h.child).props.onChange('messages_and_tools'); h.sync();
  assert.deepEqual(plain(h.writes), [{ conversationRelay: { content: 'messages_and_tools' } }]);
  assert.equal(toggle(h.child).props['aria-checked'], false);
  assert.equal(mode(h.child), undefined);
  assert.equal(h.closes(), 0);
});

for (const kind of ['enabled', 'content']) test(`pending ${kind} shares the dialog lock, rejects repeats and rolls back visibly on failure`, async t => {
  const gate = deferred(), h = setup(t, () => gate.promise);
  const change = kind === 'enabled' ? toggle(h.child).props.onClick : () => mode(h.child).props.onChange('messages_and_tools');
  const pending = change(); h.sync();
  assert.equal(toggle(h.child).props.disabled, true);
  assert.equal(mode(h.child).props.disabled, true);
  assert.equal(button(h.parent, '保存名字').props.disabled, true);
  const other = h.parent.node(node => node.type?.name === 'WorkspaceSideLimit');
  assert.equal(other.props.onSavingChange(true), false);
  await change();
  h.parent.node(node => node.type === 'dialog').props.onCancel({ preventDefault() {} });
  assert.equal(h.writes.length, 1); assert.equal(h.closes(), 0);
  gate.reject(Error('connection lost')); await pending; h.sync();
  assert.match(text(h.child.render()), /没保存成功，设置保持原样；请检查连接后再试。/);
  assert.equal(toggle(h.child).props['aria-checked'], true);
  assert.equal(mode(h.child).props.value, 'messages');
  assert.equal(toggle(h.child).props.disabled, false);
  assert.equal(button(h.parent, '保存名字').props.disabled, false);
});

test('saving another section blocks relay and keeps the unsaved name draft independent', async t => {
  const h = setup(t);
  h.parent.node(node => node.props.id === 'workspace-settings-name').props.onChange({ target: { value: '未保存的名字' } });
  const lock = h.parent.node(node => node.type?.name === 'WorkspaceSideLimit').props.onSavingChange;
  assert.equal(lock(true), true); h.sync();
  await toggle(h.child).props.onClick(); assert.equal(h.writes.length, 0);
  lock(false); h.sync();
  await mode(h.child).props.onChange('messages_and_tools'); h.sync();
  assert.equal(mode(h.child).props.value, 'messages_and_tools');
  assert.equal(h.parent.node(node => node.props.id === 'workspace-settings-name').props.value, '未保存的名字');
  assert.deepEqual(plain(h.writes), [{ conversationRelay: { content: 'messages_and_tools' } }]);
});

const Row = loadLive('WindowRow.jsx'), Header = load('ConversationHeader.jsx'), Avatar = load('ConversationHeader.jsx', 'AvatarStatus'), Notice = load('CompanionDormantNotice.jsx'), Status = load('Conversation.jsx', 'Status');
const statusDot = html => { const match = html.match(/<i\b[^>]*class="(status-dot [^"]*)"[^>]*aria-label="([^"]*)"/); assert.ok(match, html); return { className: match[1], label: match[2] }; };
const companion = id => ({ id, workspace: initial, agents: { a: { displayName: '当前样鼠' }, b: { displayName: '另一样鼠' }, side: { displayName: '副窗', side: { parent: 'a' } } }, sides: [] });
const markup = (Component, props) => renderToStaticMarkup(React.createElement(Component, props));
const row = async (state, status = 'stopped') => {
  const view = await mount(React.createElement(Row, { id: state.id, name: '样鼠', displayName: '样鼠', status, companion: state, onSelect() {} }));
  const html = view.container.innerHTML;
  await view.unmount();
  return html;
};
const header = (state, status = 'stopped') => markup(Header, { name: '样鼠', presentation: { name: '样鼠' }, status, companion: state });

test('two mains use activeMain for current and dormant independently of the relay switch', async () => {
  for (const enabled of [true, false]) {
    const current = companion('a'), dormant = companion('b');
    current.workspace = dormant.workspace = { ...initial, conversationRelay: { enabled, content: 'messages' } };
    assert.match(await row(current), /class="companion-window-label">当前</);
    assert.match(await row(dormant), /class="companion-window-label">休眠</);
    assert.match(await row(dormant), /class="window-status" aria-description="休眠"/);
    assert.match(header(dormant), /class="companion-header-status">休眠</);
    assert.match(markup(Notice, { companion: dormant }), /此窗口已休眠。发送消息后将在此继续对话，「当前样鼠」随之转为休眠。/);
    assert.equal(markup(Notice, { companion: current }), '');
  }
});

for (const status of ['stopped', 'unspawned', 'busy', 'starting', 'idle', 'login-required', 'model-error', 'offline']) test(`dormant ${status} only replaces stopped and unspawned status text`, async () => {
  const state = companion('b'), replaces = ['stopped', 'unspawned'].includes(status);
  assert.equal(/class="window-status" aria-description="休眠"/.test(await row(state, status)), replaces);
  assert.equal(/companion-header-status/.test(header(state, status)), replaces);
  const original = Status({ status }).props, expected = { className: original.className, label: replaces ? '休眠' : original['aria-label'] };
  assert.deepEqual([await row(state, status), header(state, status)].map(statusDot), [expected, expected]);
  const current = companion('a'), unchanged = { className: original.className, label: original['aria-label'] };
  assert.deepEqual([await row(current, status), header(current, status), markup(Avatar, { name: '样鼠', status })].map(statusDot), [unchanged, unchanged, unchanged]);
});

for (const [label, change] of [
  ['one main', value => { value.workspace = { ...initial, windows: ['a', 'side'] }; value.id = 'a'; }],
  ['missing activeMain', value => { value.workspace = { ...initial, activeMain: undefined }; }],
  ['no active main', value => { value.workspace = { ...initial, activeMain: null }; }],
  ['side window', value => { value.workspace = { ...initial, windows: ['a', 'b', 'side'] }; value.id = 'side'; }],
]) test(`${label} has no companion label or notice and retains original offline header`, async () => {
  const state = companion('b'); change(state);
  assert.doesNotMatch(await row(state), /companion-window-label/);
  assert.match(await row(state), /class="window-status" aria-description="Ready to start"/);
  assert.doesNotMatch(header(state), /companion-header-status/);
  assert.deepEqual([await row(state), header(state)].map(statusDot), [1, 2].map(() => ({ className: 'status-dot stopped', label: 'Ready to start' })));
  assert.equal(markup(Notice, { companion: state }), '');
});

test('the next workspace snapshot swaps labels and notice names without adding a frontend active window state', async () => {
  const before = companion('b'), after = { ...before, workspace: { ...initial, activeMain: 'b' } };
  assert.match(await row(before), /companion-window-label">休眠</);
  assert.match(await row(after), /companion-window-label">当前</);
  assert.equal(markup(Notice, { companion: after }), '');
  assert.match(markup(Notice, { companion: { ...after, id: 'a' } }), /「另一样鼠」随之转为休眠/);
});

test('a relay event marks both mains in progress until its end restores the authoritative snapshot', async () => {
  const relays = nextCompanionRelays({}, { workspace: 'companion', phase: 'start', from: 'a', to: 'b' });
  const shown = withCompanionRelays([initial, { id: 'desk', windows: [] }], relays);
  const from = { ...companion('a'), workspace: shown[0] }, to = { ...companion('b'), workspace: shown[0] };
  assert.equal(shown[1].relaying, undefined);
  assert.match(await row(from), /companion-window-label">正在接力</);
  assert.match(await row(to), /companion-window-label">正在唤醒</);
  for (const state of [from, to]) assert.match(markup(Notice, { companion: state }), /role="status">正在将对话从「当前样鼠」接力到「另一样鼠」…</);
  assert.equal(companionWindowState(to).relay.waking, true);
  assert.equal(companionWindowState(from).relay.waking, false);
  assert.deepEqual(nextCompanionRelays(relays, { workspace: 'companion', phase: 'end', from: 'a', to: 'b', carried: 2 }), {});
  assert.deepEqual(nextCompanionRelays(relays, null), {});
});

test('a switched line received live already carries 更改 that opens the relay section', () => {
  const { default: FlowEvent, OpenWorkspaceSection } = load('FlowEvent.jsx', '*');
  const live = applyAgentEvent(emptyRoom('b'), { type: 'flow', turn: false, kind: 'log', text: '已切换至sonnet，已携带此前的对话消息。',
    settingsSection: 'conversation-relay', ts: '2026-12-05T00:00:00.000Z' }).messages.at(-1).flow;
  assert.equal(live.settingsSection, 'conversation-relay');
  const html = renderToStaticMarkup(React.createElement(OpenWorkspaceSection.Provider, { value: () => {} }, React.createElement(FlowEvent, { event: live })));
  assert.match(html, /已切换至sonnet，已携带此前的对话消息。<button[^>]*>更改<\/button>/);
});

test('the notice follows the same roster display name and mouse-name override as the sidebar', () => {
  const state = companion('b');
  state.sides = [{ id: 'a', displayName: '侧栏的新名字' }];
  assert.match(markup(Notice, { companion: state }), /「侧栏的新名字」随之转为休眠/);
  state.sides = [{ id: 'a', displayName: '侧栏的新名字', mouseName: '侧栏鼠名' }];
  assert.match(markup(Notice, { companion: state }), /「侧栏鼠名」随之转为休眠/);
});

test('the real desktop entry supplies workspace snapshots to sidebar, header and conversation container', async t => {
  const h = await deviceHarness(); t.after(h.close);
  const sidebar = h.sidebarNodes().find(node => node.type?.name === 'WindowRow');
  assert.equal(sidebar.props.companion.id, 'x'); assert.equal(sidebar.props.companion.workspace.id, 'desk');
  await h.choose('A');
  const app = h.nodes('A'), caption = app.find(node => node.type?.name === 'ConversationHeader'), scroll = app.find(node => node.type?.name === 'DesktopConversationScroll');
  for (const element of [caption, scroll]) {
    assert.equal(element.props.companion.id, 'x');
    assert.equal(element.props.companion.workspace.id, sidebar.props.companion.workspace.id);
  }
});
