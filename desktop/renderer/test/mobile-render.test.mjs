import test from 'node:test';
import assert from 'node:assert/strict';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { readFileSync } from 'node:fs';
import { windowStatus } from '../src/windowStatus.js';
import { controlLoader } from './control-fixture.mjs';
import { installThemeEnvironment } from './theme-environment.mjs';

installThemeEnvironment();
const require = createRequire(import.meta.url), { buildSync } = require('esbuild');
function load(name) {
  const code = buildSync({ entryPoints: [fileURLToPath(new URL(name, import.meta.url))], bundle: true, platform: 'node', format: 'cjs', write: false, external: ['react'], loader: controlLoader }).outputFiles[0].text;
  const module = { exports: {} }; new Function('require', 'module', 'exports', code)(require, module, module.exports); return module.exports;
}
const { TurnTimeline } = load('../src/Conversation.jsx');
const { default: MobileComposer } = load('../mobile/MobileComposer.jsx');
const { default: MobileWindows } = load('../mobile/MobileWindows.jsx');
const { default: MobileWelcome } = load('../mobile/MobileWelcome.jsx');
const render = (component, props) => renderToStaticMarkup(React.createElement(component, props));

test('only unpaired standalone welcome exposes the paste-link fallback', () => {
  const props = { session: { phase: 'welcome', message: '', standalone: false }, onPair() {} };
  assert.doesNotMatch(render(MobileWelcome, props), /<form|<input|粘贴配对链接/);
  const installed = render(MobileWelcome, { ...props, session: { ...props.session, standalone: true } });
  assert.match(installed, /粘贴配对链接/); assert.match(installed, /配对链接或配对码/);
  assert.match(installed, /autoComplete="off"/); assert.match(installed, /disabled/);
  assert.doesNotMatch(render(MobileWelcome, { ...props, session: { phase: 'pairing', standalone: true } }), /<form|<input/);
});

for (const phase of ['streaming', 'done']) test(`mobile and desktop ${phase} single process share one closed disclosure`, () => {
  const turn = { items: [{ id: 'tool', type: 'tool', name: 'Read', output: 'fixture result', status: phase === 'streaming' ? 'running' : 'done' }] };
  const mobile = render(TurnTimeline, { turn, phase });
  assert.match(mobile, /turn-process-group"><details>/); assert.match(mobile, /turn-process-summary/);
  assert.doesNotMatch(mobile, /turn-process-item|fixture result/);
  const [group] = TurnTimeline({ turn, phase }).props.children[0];
  assert.match(renderToStaticMarkup(group.props.renderItem(group.props.items[0], { summary: false })), /fixture result/);
  assert.equal(render(TurnTimeline, { turn, phase }), mobile);
});

test('busy input interjects with content, interrupts without it, and keeps the offline draft', () => {
  const props = { value: 'not lost', running: true, connected: true, onChange() {}, onAbort() {}, name: 'Example' };
  const online = render(MobileComposer, props);
  assert.doesNotMatch(online, />停止</); assert.match(online, /aria-label="插话"/); assert.doesNotMatch(online, /disabled/);
  const offline = render(MobileComposer, { ...props, connected: false });
  assert.match(offline, /not lost/); assert.equal((offline.match(/disabled/g) || []).length, 1);
  assert.doesNotMatch(offline, /设置|命令/);
  assert.equal((offline.match(/type="file"/g) || []).length, 1); assert.match(offline, /aria-label="添加图片或文件"/); assert.match(offline, /aria-label="选择附件"/);
  const empty = render(MobileComposer, { ...props, value: '' });
  assert.match(empty, /aria-label="打断"/); assert.doesNotMatch(empty, /disabled/);
});

test('contact cards group visible windows; workspaces without windows keep their heading; clicks unchanged', () => {
  const calls = [], props = { connected: true, onSelect: id => calls.push(id), crew: {
    workspaces: [{ id: 'empty', displayName: 'Empty workspace', windows: [] }, { id: 'gone', displayName: 'Removed workspace', windows: ['missing'] }, { id: 'desk', displayName: 'Desktop group', windows: ['one', 'two'] }, { id: 'other', displayName: 'Other group', windows: ['three'] }],
    agents: Object.fromEntries(['one', 'two', 'three'].map(id => [id, { displayName: id, state: 'idle' }])), rooms: {}, avatars: {},
  } };
  const html = render(MobileWindows, props);
  assert.equal((html.match(/class="mobile-contact-card"/g) || []).length, 2);
  assert.equal((html.match(/<button\b[^>]*\bdata-window="/g) || []).length, 3);
  assert.match(html, /Empty workspace/); assert.match(html, /Removed workspace/);
  assert.match(html, /Desktop group/); assert.match(html, /Other group/);
  const nodes = tree => !tree || typeof tree !== 'object' ? [] : [tree, ...React.Children.toArray(tree.props?.children).flatMap(nodes)];
  for (const node of nodes(MobileWindows(props)).filter(node => node.props['data-window'])) node.props.onClick();
  assert.deepEqual(calls, ['one', 'two', 'three']);
});

test('phone window rows show both hold reasons and no extra label for null', () => {
  const releaseAt = new Date(2026, 10, 12, 4, 51).toISOString();
  const crew = { workspaces: [{ id: 'desk', windows: ['one'] }], agents: { one: { displayName: 'One', state: 'stopped' } }, rooms: {}, avatars: {} };
  const props = { connected: true, crew, onSelect() {} }, baseline = render(MobileWindows, props);
  for (const [humanReviewHold, label] of [[null, ''], [{ reason: 'quota', releaseAt }, '额度用完 · 11/12 04:51重置'], [{ reason: 'cybersecurity' }, '被判停着 · 等你处理']]) {
    const markup = render(MobileWindows, { ...props, crew: { ...crew, agents: { one: { ...crew.agents.one, humanReviewHold } } } });
    if (label) { assert.ok(markup.includes(label)); assert.match(markup, /class="human-review-hold-label"/); }
    else { assert.doesNotMatch(markup, /human-review-hold-label/); assert.equal(markup, baseline); }
  }
});

test('model failure uses shared words, a red dot, and keeps busy, login and disconnect precedence', () => {
  const modelFailure = { message: '400 model not found', at: '2026-11-11T12:00:00Z' };
  const agent = { displayName: 'Example', state: 'idle', modelFailure };
  const html = render(MobileWindows, { connected: true, crew: { workspaces: [{ id: 'desk', windows: ['one'] }], agents: { one: agent }, rooms: {}, avatars: {} }, onSelect() {} });
  assert.equal(html.match(/>Error · 模型报错</g).length, 1);
  assert.doesNotMatch(html, /human-review-hold-label|400 model not found/);
  const busy = render(MobileWindows, { connected: true, crew: { workspaces: [{ id: 'desk', windows: ['one'] }], agents: { one: agent }, rooms: { one: { state: 'busy' } }, avatars: {} }, onSelect() {} });
  assert.match(busy, /class="human-review-hold-label">模型报错<\/small>/);
  assert.doesNotMatch(busy, /400 model not found/);
  assert.match(html, /status-dot failed/);
  assert.doesNotMatch(html, /Connection failed/);
  assert.equal(windowStatus(agent, {}, true), 'model-error');
  for (const state of ['busy', 'starting', 'needs_input', 'waiting_approval']) assert.equal(windowStatus(agent, { state }, true), state);
  assert.equal(windowStatus({ ...agent, login: { needed: true } }, {}, true), 'login-required');
  assert.equal(windowStatus(agent, { disconnected: true }, true), 'offline');
  assert.equal(windowStatus({ ...agent, modelFailure: null }, {}, true), 'idle');
});

test('mobile list and current header use the shared login-required state with disconnect precedence', () => {
  const agent = { displayName: 'Example', state: 'busy', login: { needed: true, since: '2026-10-23T10:00:00Z' } };
  const html = render(MobileWindows, { connected: true, crew: { workspaces: [{ id: 'desk', windows: ['one'] }], agents: { one: agent }, rooms: { one: { state: 'busy' } }, avatars: {} }, onSelect() {} });
  assert.match(html, /要重新登录/); assert.doesNotMatch(html, />Working</);
  assert.equal(windowStatus(agent, { state: 'busy' }, true), 'login-required');
  assert.equal(windowStatus(agent, { state: 'busy', disconnected: true }, true), 'offline');
  const source = readFileSync(new URL('../mobile/MobileApp.jsx', import.meta.url), 'utf8');
  assert.match(source, /const state = windowStatus\(agent, room, connected\)/);
  assert.match(source, /<Status status=\{state\} \/><span>\{statusText\(state\)/);
});

test('windows use the shared roster and pending approval counts under their workspace', () => {
  const html = render(MobileWindows, { connected: true, crew: {
    workspaces: [{ id: 'desk', displayName: 'Workspace', windows: ['one'] }],
    agents: { one: { displayName: 'Example', state: 'idle' } }, avatars: {},
    rooms: { one: { state: 'waiting_approval', approvals: { pending: { requestId: 'pending' }, done: { requestId: 'done', decision: 'allow' } } } },
  } });
  assert.match(html, /desktop/); assert.match(html, /Workspace/); assert.match(html, /Example/);
  assert.match(html, /Needs approval/); assert.match(html, /1 个待确认/);
});

test('bridged phone sections follow workspaces, group by device and mouse, and fold collected sides without hiding offline devices', () => {
  const local = id => [id, { displayName: id, state: 'idle' }];
  const remote = (id, device, name, online, kind = 'main', mouse = id, collected = false) => [id, { displayName: id, online, state: online ? 'unknown' : 'offline', residence: { device, name, mouse, kind, thread: kind === 'side' ? `${id}-线` : null, collected } }];
  const crew = { workspaces: [{ id: 'a', windows: ['local-a'] }, { id: 'b', windows: ['local-b'] }], rooms: {}, avatars: {}, agents: Object.fromEntries([
    local('local-a'), local('local-b'), remote('side-a', 'dev-a', '甲台', true, 'side', 'main-a'), remote('main-a', 'dev-a', '甲台', true),
    remote('main-b', 'dev-b', '乙台', false), remote('side-b', 'dev-b', '乙台', false, 'side', 'main-b', true), remote('unknown', 'dev-c', null, false),
  ]) };
  const calls = [], props = { crew, connected: true, onSelect: id => calls.push(id) };
  const html = render(MobileWindows, props);
  assert.deepEqual([...html.matchAll(/<h3>([^<]+)<\/h3>/g)].map(match => match[1]), ['a', 'b', '甲台', '乙台', '其他设备']);
  assert.deepEqual([...html.matchAll(/data-window="([^"]+)"/g)].map(match => match[1]), ['local-a', 'local-b', 'main-a', 'side-a', 'main-b', 'unknown']);
  assert.match(html, /side-a-线/); assert.match(html, /掉线/); assert.match(html, /在线/); assert.match(html, /已收起 · 1/);
  assert.doesNotMatch(html, /side-b-线/);
  const nodes = tree => !tree || typeof tree !== 'object' ? [] : [tree, ...React.Children.toArray(tree.props?.children).flatMap(nodes)];
  const folded = nodes(MobileWindows(props)).find(node => node.type?.name === 'CollectedSideWindows' && node.props.count === 1);
  assert.equal(nodes(folded).find(node => node.props['data-window']).props['data-window'], 'side-b');
  assert.match(renderToStaticMarkup(React.createElement('div', {}, folded.props.children)), /side-b-线/);
  nodes(folded).find(node => node.props['data-window']).props.onClick(); assert.deepEqual(calls, ['side-b']);
  const only = render(MobileWindows, { ...props, crew: { ...crew, workspaces: [], agents: { 'main-b': crew.agents['main-b'] } } });
  assert.match(only, /乙台/); assert.match(only, /main-b/); assert.doesNotMatch(only, /家里还没有小机窗口/);
  const gone = render(MobileWindows, { ...props, crew: { ...crew, workspaces: [], agents: {} } });
  assert.match(gone, /家里还没有小机窗口/); assert.doesNotMatch(gone, /data-resident-device/);
});

for (const world of [{ name: 'default lists carry collected sides', carry: true }, { name: 'default lists leave collected sides out', carry: false }]) test(`${world.name}: collected phone windows fold under the backend count and select from their page rows`, () => {
  const collectedSides = [{ id: 'sleep', workspace: 'desk', side: { collected: true, parentThread: 'Held thread' } }, { id: 'sleep-two', workspace: 'only-sleep', side: { collected: true, parentThread: 'Other thread' } }];
  const collectedAgents = world.carry ? { sleep: { displayName: 'Sleeping' }, 'sleep-two': { displayName: 'Sleeping two' } } : {};
  const calls = [], props = { connected: true, onSelect: id => calls.push(id), crew: {
    workspaces: [{ id: 'desk', windows: ['awake', 'sleep', 'missing'] }, { id: 'only-sleep', windows: ['sleep-two'] }],
    agents: { awake: { displayName: 'Awake' }, ...collectedAgents }, rooms: {}, avatars: {},
    sideWindows: world.carry ? collectedSides : [],
    sideWindowWorkspaces: [{ workspace: 'desk', collectedCount: 1 }, { workspace: 'only-sleep', collectedCount: 1 }],
  } };
  const html = render(MobileWindows, props);
  assert.match(html, /data-window="awake"/);
  assert.doesNotMatch(html, /data-window="sleep|Sleeping|Held thread|Other thread/);
  assert.equal((html.match(/aria-expanded="false"/g) || []).length, 2);
  assert.equal((html.match(/已收起 · 1/g) || []).length, 2);
  const nodes = tree => !tree || typeof tree !== 'object' ? [] : [tree, ...React.Children.toArray(tree.props?.children).flatMap(nodes)];
  const folds = nodes(MobileWindows(props)).filter(node => node.type?.name === 'CollectedSideWindows');
  assert.deepEqual(folds.map(fold => fold.props.count), [1, 1]);
  const agents = { ...props.crew.agents, sleep: { displayName: 'Sleeping' }, 'sleep-two': { displayName: 'Sleeping two' } };
  const pages = folds.map(fold => nodes(fold).find(node => node.type?.name === 'CollectedSidePages'));
  assert.deepEqual(pages.map(page => page.props.workspace), ['desk', 'only-sleep']);
  for (const [index, page] of pages.entries()) {
    props.crew.agents = agents;
    const row = nodes(page.props.renderRow(collectedSides[index])).find(node => node.props?.['data-window']);
    row.props.onClick();
  }
  assert.deepEqual(calls, ['sleep', 'sleep-two']);
  if (!world.carry) return;
  const fallback = render(MobileWindows, { ...props, crew: { ...props.crew, sideWindows: null, sideWindowWorkspaces: null } });
  assert.match(fallback, /data-window="sleep"/); assert.doesNotMatch(fallback, /已收起 · /);
});
