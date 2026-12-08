import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import React from 'react';
import { deviceHarness, nodes, flush } from './device-harness.mjs';
import { overlayFixture } from './overlay-fixture.mjs';
import { mounted as mountPrompt } from './board-test-harness.mjs';
import { keyRows, credentialText, windowCount, canSwapKey, canDeleteProvider, providerDisplayName } from '../src/device-keys.js';
const require = createRequire(import.meta.url), { buildSync } = require('esbuild'), codes = new Map();
const text = tree => typeof tree === 'string' || typeof tree === 'number' ? String(tree) : React.Children.toArray(tree?.props?.children).map(text).join('');
function load(file, hooks = React, env = {}) {
  if (!codes.has(file)) codes.set(file, buildSync({ entryPoints: [fileURLToPath(new URL(`../src/${file}`, import.meta.url))], bundle: true, platform: 'node', format: 'cjs', write: false, external: ['react', 'react-dom'], loader: { '.css': 'empty' } }).outputFiles[0].text);
  const module = { exports: {} };
  vm.runInNewContext(codes.get(file), { module, exports: module.exports, require: name => name === 'react' ? hooks : require(name), AbortController, URL, URLSearchParams, performance, structuredClone, ...env });
  return module.exports.default;
}
// A mounted() that seeds fake DOM nodes for ref'd elements (dialogs) BEFORE the
// effects run — the shape approval-ui / device-recovery tests already use.
function mounted(file, props) {
  const slots = [], cleanups = [], timers = new Map(); let cursor = 0, effects = [], serial = 0, now = 0;
  function effect(fn, deps) { const i = cursor++; if (!slots[i] || deps.some((x, j) => !Object.is(x, slots[i][j]))) { slots[i] = deps; effects.push(() => { cleanups[i]?.(); cleanups[i] = fn(); }); } }
  const hooks = { ...React,
    useState(initial) { const i = cursor++; if (!(i in slots)) slots[i] = typeof initial === 'function' ? initial() : initial; return [slots[i], value => slots[i] = typeof value === 'function' ? value(slots[i]) : value]; },
    useRef(value) { return slots[cursor++] ||= { current: value }; },
    useCallback(fn, deps) { const i = cursor++; if (!slots[i] || deps.some((x, j) => x !== slots[i][j])) slots[i] = { deps, fn }; return slots[i].fn; },
    useEffect: effect, useLayoutEffect: effect };
  const schedule = (fn, ms) => { timers.set(++serial, { fn, ms }); return serial; }, cancel = id => timers.delete(id);
  const overlays = overlayFixture(hooks, effect => effects.push(effect), { setTimeout: schedule, clearTimeout: cancel, setInterval: schedule, clearInterval: cancel, performance: { now: () => now }, document: { activeElement: { focus() {} }, addEventListener() {}, removeEventListener() {} } });
  const Component = load(file, overlays.react, overlays.environment);
  const render = next => { props = { ...props, ...next }; cursor = 0; effects = []; const tree = overlays.render(Component(props)); for (const n of nodes(tree)) if (n.props?.ref && typeof n.type === 'string') n.props.ref.current ||= { showModal() {}, close() {}, focus() {} }; effects.forEach(fn => fn()); return tree; };
  return { render, timers, close() { cleanups.forEach(fn => fn?.()); overlays.close(); } };
}

test('device-keys legacy rows keep only logged-in providers and the old swap rules', () => {
  const agents = {
    w1: { provider: 'deepseek' }, w2: { provider: 'deepseek' }, w3: { provider: 'kimi-coding' },
    w4: { provider: 'deepseek', launchReady: false }, w5: {},
  };
  const providers = [
    { id: 'deepseek', name: 'DeepSeek', authTypes: ['api_key'], loggedIn: true, credential: 'key' },
    { id: 'openrouter', name: 'OpenRouter', authTypes: ['api_key'], loggedIn: true, credential: 'environment', authLabel: 'OPENROUTER_API_KEY' },
    { id: 'kimi-coding', name: 'Kimi', authTypes: ['oauth'], loggedIn: true, credential: 'oauth' },
    { id: 'claude', name: 'Claude', authTypes: ['oauth'], loggedIn: true, credential: 'claude' },
    { id: 'x', name: 'X', authTypes: ['api_key'], loggedIn: true, credential: null },
    { id: 'openai-codex', name: 'Codex', authTypes: ['api_key'], loggedIn: false, credential: 'key' },
    { id: 'y', name: 'Y', authTypes: ['api_key'], credential: 'key' },
  ];
  const rows = keyRows(providers, agents);
  assert.deepEqual(rows.map(r => r.id), ['deepseek', 'openrouter', 'kimi-coding', 'claude', 'x'], 'only loggedIn === true');
  assert.deepEqual(rows.map(r => r.credentialText), ['填的钥匙', '这台环境变量里的（OPENROUTER_API_KEY）', '浏览器登录', 'Claude Code 自己的登录', '登着（看不出是哪种）']);
  assert.deepEqual(rows.map(r => r.canSwap), [true, true, false, false, false], 'only key/environment with api_key');
  assert.equal(rows[0].windows, 2, 'two deepseek windows; the unread seat and the seatless one do not count');
  assert.equal(rows[1].windows, 0);
  assert.equal(rows[2].name, 'Kimi', 'providerNames translation');
  assert.equal(canSwapKey({ credential: 'key', authTypes: ['oauth'] }), false, 'key without api_key gets no button');
  assert.equal(providerDisplayName({ id: 'openai-codex', name: 'whatever' }), 'Codex（旧登录）');
  assert.equal(providerDisplayName({ id: 'openai', name: 'whatever' }), 'OpenAI');
});

test('managed rows include custom providers without a key and apply the four action classes', () => {
  const providers = [
    { id: 'custom-empty', name: 'Custom empty', authTypes: ['api_key'], custom: true, loggedIn: false, credential: null, baseUrl: 'https://empty.test/v1', api: 'openai-completions' },
    { id: 'preset-key', name: 'Preset key', authTypes: ['api_key'], loggedIn: true, credential: 'key', baseUrl: 'https://preset.test', api: 'anthropic-messages' },
    { id: 'preset-env', name: 'Preset env', authTypes: ['api_key'], loggedIn: true, credential: 'environment', authLabel: 'PRESET_KEY' },
    { id: 'account', name: 'Account', authTypes: ['oauth'], loggedIn: true, credential: 'oauth' },
  ];
  const rows = keyRows(providers, { one: { provider: 'custom-empty' } }, { manage: true, models: { 'custom-empty': [{ id: 'model-a' }], 'preset-key': [{ id: 'model-b' }, { id: 'model-c' }] } });
  assert.deepEqual(rows.map(row => row.id), ['custom-empty', 'preset-key', 'preset-env', 'account']);
  assert.deepEqual(rows.map(row => [row.canSwap, row.canEdit, row.canDelete]), [[true, true, true], [true, false, true], [true, false, false], [false, false, false]]);
  assert.equal(rows[0].credentialText, '没存钥匙');
  assert.equal(rows[0].endpointText, 'https://empty.test/v1 · OpenAI 格式');
  assert.equal(rows[0].modelText, 'model-a');
  assert.equal(rows[1].modelText, 'model-b 等 2 个模型');
  assert.equal(canDeleteProvider(providers[3]), false);
});

function keysClient(shape, fail = false) {
  const calls = [];
  return { calls, client: {
    deviceId: 'D',
    api: async (route, options) => { calls.push({ route, options }); if (fail) throw new Error('offline'); if (route.startsWith('/api/login/models?')) return { models: [{ id: `${new URLSearchParams(route.split('?')[1]).get('provider')}-model` }] }; return shape; },
  } };
}
const twoProviders = { pi: { available: true }, providers: [
  { id: 'deepseek', name: 'DeepSeek', authTypes: ['api_key'], loggedIn: true, credential: 'key' },
  { id: 'claude', name: 'Claude', authTypes: ['oauth'], loggedIn: true, credential: 'claude' },
] };

test('DeviceKeys renders rows with words and buttons; swap disabled while a dialog is open', async t => {
  const { calls, client } = keysClient(twoProviders);
  const agents = { w1: { provider: 'deepseek' }, w2: { provider: 'deepseek' }, w3: { provider: 'kimi-coding' }, w4: { provider: 'deepseek', launchReady: false } };
  const h = mounted('DeviceKeys.jsx', { client, agents, connected: true, capabilities: ['login-key-only'], health: { capabilities: ['login-key-only'] }, actionOpen: false, onSwap: () => {}, onEdit: () => {}, onDelete: () => {} });
  t.after(h.close);
  let tree = h.render(); await flush(); tree = h.render();
  assert.deepEqual(calls.map(c => c.route), ['/api/login/providers']);
  const rows = nodes(tree).filter(n => n.props?.className === 'device-keys-row');
  assert.equal(rows.length, 2);
  assert.match(text(rows[0]), /DeepSeek.*填的钥匙.*2 个窗口在用/);
  assert.match(text(rows[1]), /Claude.*Claude Code 自己的登录.*没有窗口在用/);
  const swap = nodes(tree).filter(n => n.type === 'button' && text(n) === '换钥匙');
  assert.equal(swap.length, 1, 'only the key row gets a button');
  assert.match(text(tree), /只列这台已经登着的。钥匙本身不显示/);
  h.render({ actionOpen: true });
  assert.equal(nodes(h.render()).find(n => n.type === 'button' && text(n) === '换钥匙').props.disabled, true);
});

test('DeviceKeys managed UI shows custom/no-key and the exact action buttons; old capability never exposes management', async t => {
  const shape = { pi: { available: true }, providers: [
    { id: 'custom-empty', name: 'Custom empty', authTypes: ['api_key'], custom: true, loggedIn: false, credential: null, baseUrl: 'https://empty.test/v1', api: 'openai-completions' },
    { id: 'preset-key', name: 'Preset key', authTypes: ['api_key'], loggedIn: true, credential: 'key', baseUrl: 'https://preset.test', api: 'anthropic-messages' },
    { id: 'preset-env', name: 'Preset env', authTypes: ['api_key'], loggedIn: true, credential: 'environment' },
    { id: 'account', name: 'Account', authTypes: ['oauth'], loggedIn: true, credential: 'oauth' },
  ] };
  const managed = keysClient(shape), actions = [];
  const h = mounted('DeviceKeys.jsx', { client: managed.client, agents: {}, connected: true, capabilities: ['login-key-only', 'login-custom-providers'], health: { capabilities: [] }, actionOpen: false, onSwap: row => actions.push(['swap', row.id]), onEdit: row => actions.push(['edit', row.id]), onDelete: row => actions.push(['delete', row.id]) });
  t.after(h.close); h.render(); await flush(); const tree = h.render();
  const rows = nodes(tree).filter(node => node.props?.className === 'device-keys-row');
  const buttons = row => nodes(row).filter(node => node.type === 'button').map(node => text(node));
  assert.deepEqual(buttons(rows[0]), ['换钥匙', '改设置', '删除']);
  assert.deepEqual(buttons(rows[1]), ['换钥匙', '删除']);
  assert.deepEqual(buttons(rows[2]), ['换钥匙']);
  assert.deepEqual(buttons(rows[3]), []);
  assert.match(text(rows[0]), /Custom empty.*https:\/\/empty\.test\/v1.*custom-empty-model.*没存钥匙/s);
  nodes(rows[0]).find(node => node.type === 'button' && text(node) === '改设置').props.onClick();
  assert.deepEqual(actions, [['edit', 'custom-empty']]);
  assert.equal(managed.calls.filter(call => call.route.startsWith('/api/login/models?')).length, 3);

  const legacy = keysClient(shape);
  const old = mounted('DeviceKeys.jsx', { client: legacy.client, agents: {}, connected: true, capabilities: ['login-key-only'], health: { capabilities: [] }, actionOpen: false, onSwap: () => {}, onEdit: () => {}, onDelete: () => {} });
  t.after(old.close); old.render(); await flush(); const oldTree = old.render();
  assert.doesNotMatch(text(oldTree), /Custom empty|改设置|删除/);
  assert.equal(legacy.calls.filter(call => call.route.startsWith('/api/login/models?')).length, 0);
});

test('magpie hides only its settings action while ordinary custom providers remain editable', async t => {
  const custom = { authTypes: ['api_key'], custom: true, loggedIn: true, credential: null, api: 'openai-completions' };
  const { client } = keysClient({ pi: { available: true }, providers: [{ ...custom, id: 'local-magpie', name: 'magpie', magpie: true }, { ...custom, id: 'ordinary', name: 'Ordinary' }] });
  const h = mounted('DeviceKeys.jsx', { client, agents: {}, connected: true, capabilities: ['login-key-only', 'login-custom-providers'], health: {}, onSwap() {}, onEdit() {}, onDelete() {} });
  t.after(h.close); h.render(); await flush();
  const rows = nodes(h.render()).filter(node => node.props?.className === 'device-keys-row');
  assert.match(text(rows[1]), /改设置/); assert.doesNotMatch(text(rows[0]), /改设置/);
});

test('DeviceKeys: not connected, old backend (zero requests), read failure + reread, missing pi', async t => {
  const idle = keysClient(twoProviders);
  const h1 = mounted('DeviceKeys.jsx', { client: idle.client, agents: {}, connected: false, capabilities: ['login-key-only'], onSwap: () => {} });
  t.after(h1.close); h1.render(); await flush();
  assert.match(text(h1.render()), /连上以后这里接着显示/); assert.equal(idle.calls.length, 0);

  const old = keysClient(twoProviders);
  const h2 = mounted('DeviceKeys.jsx', { client: old.client, agents: {}, connected: true, capabilities: [], health: { capabilities: [] }, onSwap: () => {} });
  t.after(h2.close); h2.render(); await flush();
  assert.match(text(h2.render()), /这台的后台版本旧，升级以后能在这里换钥匙/);
  assert.equal(old.calls.length, 0, 'no /api/login call at all without the capability');

  const failing = keysClient(twoProviders, true);
  const h3 = mounted('DeviceKeys.jsx', { client: failing.client, agents: {}, connected: true, capabilities: ['login-key-only'], health: { capabilities: ['login-key-only'] }, onSwap: () => {} });
  t.after(h3.close); h3.render(); await flush();
  assert.match(text(h3.render()), /读不到，请重试。/);
  failing.client.api = async route => { failing.calls.push({ route }); return twoProviders; };
  nodes(h3.render()).find(n => n.type === 'button' && text(n) === '再读一次').props.onClick();
  h3.render(); await flush();
  assert.match(text(h3.render()), /DeepSeek/); assert.equal(failing.calls.length, 2);

  const noPi = keysClient({ pi: { available: false }, providers: [{ id: 'claude', name: 'Claude', authTypes: ['oauth'], loggedIn: true, credential: 'claude' }] });
  const h4 = mounted('DeviceKeys.jsx', { client: noPi.client, agents: {}, connected: true, capabilities: ['login-key-only'], health: { capabilities: ['login-key-only'] }, onSwap: () => {} });
  t.after(h4.close); h4.render(); await flush();
  assert.match(text(h4.render()), /这台只能登 Claude（没找到 pi）/);
});

test('DeviceKeys: health still unread says 正在读后台状态… (not 版本旧, zero requests); only a read that came back without the capability says 版本旧', async t => {
  const unread = keysClient(twoProviders);
  const h1 = mounted('DeviceKeys.jsx', { client: unread.client, agents: {}, connected: true, capabilities: [], health: null, onSwap: () => {} });
  t.after(h1.close); h1.render(); await flush(); h1.render();
  assert.match(text(h1.render()), /正在读后台状态…/);
  assert.doesNotMatch(text(h1.render()), /版本旧/);
  assert.equal(unread.calls.filter(c => c.route === '/api/login/providers').length, 0, 'no /api/login request while health is unread');
  const read = keysClient(twoProviders);
  const h2 = mounted('DeviceKeys.jsx', { client: read.client, agents: {}, connected: true, capabilities: [], health: { capabilities: [] }, onSwap: () => {} });
  t.after(h2.close); h2.render(); await flush(); h2.render();
  assert.match(text(h2.render()), /这台的后台版本旧，升级以后能在这里换钥匙/);
  assert.equal(read.calls.filter(c => c.route === '/api/login/providers').length, 0);
});

function providerTransport({ deleteError, key = true } = {}) {
  const calls = { update: [], start: [], delete: [] };
  const provider = { id: 'custom-one', name: 'Custom one', authTypes: ['api_key'], custom: true, loggedIn: key, credential: key ? 'key' : null, baseUrl: 'https://one.test/v1', api: 'openai-completions' };
  return { calls, provider, transport: {
    providers: async () => ({ pi: { available: true }, providers: [provider] }),
    models: async () => [{ id: 'model-one', name: 'Model one', contextWindow: 64000 }],
    updateProvider: async (id, body) => { calls.update.push({ id, body }); return { ...provider, ...body, models: undefined }; },
    deleteProvider: async id => { calls.delete.push(id); if (deleteError) throw deleteError; return { id, custom: true }; },
    probeModels: async () => ['model-one'],
    start: async body => { calls.start.push(body); return { loginId: 'EDIT-1' }; },
    state: async () => ({ active: { loginId: 'EDIT-1', notifications: [], prompts: [] }, last: null, links: [] }),
    answer: async () => ({ ok: true }), cancelPrompt: async () => ({ ok: true }), cancel: async () => ({ ok: true }),
    subscribe(_event, state) { state('connected'); return () => {}; },
  } };
}

function providerClient() {
  const device = { id: 'D', kind: 'local', state: 'ready', enabled: true, capabilities: ['login', 'login-custom-providers'] };
  return { deviceId: 'D', revision: () => 0, device: () => device, subscribe: () => () => {} };
}

test('device provider editor reuses LoginApiSettings with hydrated values; empty key saves without keyOnly', async t => {
  const fixture = providerTransport(), saved = [], closed = [];
  const h = mounted('DeviceProviderDialog.jsx', { client: providerClient(), deviceName: '这台电脑', row: { id: 'custom-one', name: 'Custom one' }, transport: fixture.transport, onSaved: () => saved.push(true), onClose: () => closed.push(true) });
  t.after(h.close); h.render(); await flush(); let tree = h.render();
  const settings = nodes(tree).find(node => node.type?.name === 'LoginApiSettings');
  assert.equal(settings.props.draft.name, 'Custom one'); assert.equal(settings.props.draft.baseUrl, 'https://one.test/v1'); assert.equal(settings.props.draft.model, 'model-one'); assert.equal(settings.props.draft.contextWindow, '64000');
  assert.equal(settings.props.saveLabel, '保存修改');
  await settings.props.onSave(''); await flush(); h.render();
  assert.equal(fixture.calls.update.length, 1); assert.equal(fixture.calls.start.length, 0, 'blank edit never starts key testing');
  assert.equal(saved.length, 1); assert.equal(closed.length, 1);
});

test('device provider editor with a filled key updates settings then enters the existing keyOnly test', async t => {
  const fixture = providerTransport();
  const h = mounted('DeviceProviderDialog.jsx', { client: providerClient(), deviceName: '这台电脑', row: { id: 'custom-one', name: 'Custom one' }, transport: fixture.transport, onSaved: () => {}, onClose: () => {} });
  t.after(h.close); h.render(); await flush(); const settings = nodes(h.render()).find(node => node.type?.name === 'LoginApiSettings');
  await settings.props.onSave('[redacted-editor]'); await flush();
  assert.equal(fixture.calls.update.length, 1);
  assert.equal(JSON.stringify(fixture.calls.start[0]), JSON.stringify({ provider: 'custom-one', authType: 'api_key', keyOnly: true }));
});

test('delete dialog confirms, refreshes only on success, and a 409 lists every window with a brain-change action', async t => {
  const success = providerTransport();
  const saved = await deleteFixture(t, success.transport.deleteProvider);
  saved.open(); await saved.button('确认删除')();
  assert.deepEqual(success.calls.delete, ['custom-one']); assert.equal(saved.revision(), 1); assert.equal(saved.dialog(), undefined);

  const inUse = Object.assign(new Error('in use'), { code: 'provider_in_use', windows: [{ id: 'w1', name: '窗口一' }, { id: 'w2', name: '窗口二' }] });
  const blocked = providerTransport({ deleteError: inUse });
  const f = await deleteFixture(t, blocked.transport.deleteProvider);
  f.open(); await f.button('确认删除')();
  const tree = f.renderDialog(), blockedText = text(tree);
  assert.equal(blockedText.includes('现在不能删 Custom one'), true);
  assert.equal(blockedText.includes('窗口一'), true);
  assert.equal(blockedText.includes('窗口二'), true);
  assert.equal(blockedText.includes('不会静默断掉窗口'), true);
  assert.equal(f.revision(), 0, '409 never refreshes away the row');
  nodes(tree).filter(node => node.type === 'button' && text(node) === '去换模型')[1].props.onClick();
  assert.deepEqual(f.changed, ['w2']); assert.equal(f.dialog(), undefined);
});

test('confirming a provider deletion twice in one frame sends once and closes only after success', async t => {
  const calls = []; let resolve, reject;
  const f = await deleteFixture(t, id => { calls.push(id); return new Promise((yes, no) => { resolve = yes; reject = no; }); });
  f.open();
  const click = f.button('确认删除'), first = click(), second = click();
  assert.deepEqual(calls, ['custom-one']); assert.equal(f.revision(), 0); assert.ok(f.dialog());
  reject(Object.assign(new Error('backend rejected'), { code: 'invalid_models_file' })); await Promise.all([first, second]);
  assert.match(text(f.renderDialog()), /Custom one.*models\.json/); assert.equal(f.revision(), 0);
  const successful = f.button('确认删除')();
  assert.equal(f.revision(), 0); assert.ok(f.dialog());
  resolve(); await successful;
  assert.deepEqual(calls, ['custom-one', 'custom-one']); assert.equal(f.revision(), 1); assert.equal(f.dialog(), undefined);
});

test('provider already gone refreshes once and keeps its dialog with the explanation', async t => {
  const f = await deleteFixture(t, async () => { throw Object.assign(new Error(), { code: 'unknown_custom_provider' }); });
  f.open(); await f.button('确认删除')();
  assert.equal(f.revision(), 1); assert.match(text(f.renderDialog()), /这一家已经不在了，服务商列表已刷新/);
});

test('a delete reply after recovery refreshes the surviving DevicePage once without closing the later dialog', async t => {
  let resolve;
  const f = await deleteFixture(t, () => new Promise(yes => { resolve = yes; }));
  f.open(); const pending = f.button('确认删除')();
  f.client.change('backend_down'); await flush(); f.renderPage();
  assert.equal(f.dialog(), undefined);
  f.client.change('ready'); await flush(); f.renderPage();
  f.open({ id: 'other', name: 'Other provider', custom: true });
  assert.match(text(f.renderDialog()), /Other provider/); assert.equal(f.revision(), 0);
  resolve(); await pending;
  assert.equal(f.revision(), 1); assert.match(text(f.renderDialog()), /Other provider/);
});

// --- The swap dialog, driven by a fake transport over the borrowed LoginFlow ---
function loginFixture({ startImpl } = {}) {
  const calls = { start: [], answers: [], cancels: [] };
  let onEvent, onState;
  const listeners = new Set(), prompts = [];
  let device = { id: 'D', kind: 'local', state: 'ready', enabled: true, capabilities: ['login'] };
  const client = {
    deviceId: 'D', revision: () => 0,
    device: () => device,
    subscribe(fn) { listeners.add(fn); return () => listeners.delete(fn); },
    api: async () => { throw new Error('unexpected api call'); },
    change(state) { device = { ...device, state }; listeners.forEach(fn => fn()); },
    remove() { device = null; listeners.forEach(fn => fn()); },
  };
  const transport = {
    providers: async () => ({ pi: { available: true }, providers: [] }),
    models: async () => [],
    start: async body => { calls.start.push(body); return startImpl ? startImpl(body) : { loginId: 'L1' }; },
    state: async () => ({ active: { loginId: 'L1', notifications: [], prompts: [...prompts] }, last: null, links: [] }),
    answer: async (id, value) => { calls.answers.push({ id, value }); return { ok: true }; },
    cancelPrompt: async () => ({ ok: true }),
    cancel: async id => { calls.cancels.push(id); return { ok: true }; },
    subscribe(eventFn, stateFn) { onEvent = eventFn; onState = stateFn; stateFn('connected'); return () => {}; },
  };
  return { calls, client, transport, prompts, emit: event => onEvent(event) };
}
function dialogFixture(t, fixtureProps = {}, flowOptions = {}) {
  const fixture = loginFixture(flowOptions);
  const closed = [], swapped = [];
  const h = mounted('DeviceKeyDialog.jsx', {
    client: fixture.client, deviceName: '这台电脑', transport: fixture.transport,
    row: { id: 'deepseek', name: 'DeepSeek', credential: 'key', windows: 2, ...fixtureProps },
    onClose: () => closed.push(true), onSwapped: () => swapped.push(true),
  });
  t.after(h.close);
  return { ...fixture, h, closed, swapped,
    dialog: () => { const tree = h.render(); return { tree, all: nodes(tree), text: text(tree) }; },
    promptEl: () => nodes(h.render()).find(n => n.type?.name === 'LoginPrompt') };
}

test('swap dialog POSTs exactly {provider, authType, keyOnly} and rewrites the first secret question', async t => {
  const d = dialogFixture(t);
  d.h.render(); await flush(); d.h.render();
  assert.equal(d.calls.start.length, 1);
  const body = d.calls.start[0];
  assert.deepEqual(Object.keys(body).sort(), ['authType', 'keyOnly', 'provider'], 'exactly these three keys');
  assert.equal(body.provider, 'deepseek'); assert.equal(body.authType, 'api_key'); assert.equal(body.keyOnly, true);
  assert.match(d.dialog().text, /给 DeepSeek 换一把钥匙/);
  assert.match(d.dialog().text, /存在这台电脑上，不会抄到别的设备。/);
  assert.match(d.dialog().text, /测通了才换。没测通、或者你中途取消，旧的那把照旧在用。/);
  d.emit({ type: 'login_prompt', loginId: 'L1', promptId: 'p1', prompt: { type: 'secret', message: 'Enter DeepSeek API key' } });
  await flush();
  const prompt = d.promptEl();
  assert.equal(prompt.props.prompt.message, '粘贴新的钥匙');
  assert.doesNotMatch(prompt.props.prompt.message, /Enter/);
});

test('swap key retry keeps the failed answer and clears it only when the same prompt is accepted', async t => {
  const d = dialogFixture(t); let attempts = 0;
  d.transport.answer = async () => { if (++attempts === 1) throw Error('temporarily unavailable'); return { ok: true }; };
  d.h.render(); await flush();
  d.emit({ type: 'login_prompt', loginId: 'L1', promptId: 'p1', prompt: { type: 'secret', message: 'Enter DeepSeek API key' } });
  const h = mountPrompt('LoginPrompt.jsx', d.promptEl().props); t.after(h.close);
  const input = () => h.node(node => node.props.id === 'login-answer');
  const submit = () => h.all('form')[0].props.onSubmit({ preventDefault() {} });
  input().props.onChange({ target: { value: 'fixture-only' } });
  await submit();
  assert.equal(input().props.value, 'fixture-only');
  assert.match(d.dialog().text, /未能提交，请重试。/);
  await submit();
  assert.equal(attempts, 2); assert.equal(input().props.value, '');
});

test('swap dialog: progress notice, wrong-key re-ask shows backend words, choices by id, stored-unchecked ending', async t => {
  const d = dialogFixture(t);
  d.h.render(); await flush(); d.h.render();
  d.emit({ type: 'login_prompt', loginId: 'L1', promptId: 'p1', prompt: { type: 'secret', message: 'Enter DeepSeek API key' } });
  await flush();
  await d.promptEl().props.onRespond('p1', 'fakekey-one'); await flush();
  assert.deepEqual(d.calls.answers, [{ id: 'p1', value: 'fakekey-one' }]);
  d.emit({ type: 'login_prompt_closed', loginId: 'L1', promptId: 'p1' });
  d.emit({ type: 'login_notification', loginId: 'L1', notification: { type: 'progress', message: '正在测这把钥匙…' } });
  await flush();
  assert.match(d.dialog().text, /正在测这把钥匙…（最多 20 秒）/);
  assert.match(d.dialog().text, /旧的那把还在用。/);
  d.emit({ type: 'login_prompt', loginId: 'L1', promptId: 'p2', prompt: { type: 'select', message: '这把钥匙没测通：连接超时（HTTP 402）。', options: [{ id: 'retry', label: 'ZZZ1' }, { id: 'store', label: 'ZZZ2' }, { id: 'cancel', label: 'ZZZ3' }] } });
  await flush();
  const options = d.promptEl().props.prompt.options;
  assert.deepEqual(options.map(o => o.label), ['再填一次', '先存着（没测通）· 换上这把，旧的那把就不用了', '不换了 · 旧的那把照旧在用'], 'by id, not by backend label');
  assert.equal(d.promptEl().props.prompt.message, '这把钥匙没测通：连接超时（HTTP 402）。', 'backend message shown verbatim');
  await d.promptEl().props.onRespond('p2', 'store'); await flush();
  d.emit({ type: 'login_prompt_closed', loginId: 'L1', promptId: 'p2' });
  d.emit({ type: 'login_completed', loginId: 'L1', ok: true, keyOnly: true, provider: 'deepseek' });
  await flush();
  assert.match(d.dialog().text, /换好了/);
  assert.match(d.dialog().text, /换上了（没测通）。/);
  assert.match(d.dialog().text, /这台电脑上用 DeepSeek 的 2 个窗口，下一句话起就用新的，不用重启、不打断正在说的那句。/);
});

test('swap dialog: tested-pass ending, zero-window words, wrong-key re-ask (secret with backend words)', async t => {
  const d = dialogFixture(t, { windows: 0 });
  d.h.render(); await flush(); d.h.render();
  d.emit({ type: 'login_prompt', loginId: 'L1', promptId: 'p1', prompt: { type: 'secret', message: 'Enter DeepSeek API key' } });
  await flush();
  await d.promptEl().props.onRespond('p1', 'fakekey-one'); await flush();
  d.emit({ type: 'login_prompt', loginId: 'L1', promptId: 'p2', prompt: { type: 'secret', message: '这把钥匙不通：HTTP 401。再填一次。' } });
  await flush();
  assert.equal(d.promptEl().props.prompt.message, '这把钥匙不通：HTTP 401。再填一次。', 'backend words shown verbatim');
  await d.promptEl().props.onRespond('p2', 'fakekey-two'); await flush();
  d.emit({ type: 'login_prompt_closed', loginId: 'L1', promptId: 'p2' });
  d.emit({ type: 'login_completed', loginId: 'L1', ok: true, keyOnly: true, provider: 'deepseek' });
  await flush();
  assert.match(d.dialog().text, /这把通了，已经换上。/);
  assert.match(d.dialog().text, /现在没有窗口在用它，以后开的窗口用新的。/);
  assert.equal(d.swapped.length, 1, 'onSwapped fired so the block re-reads');
  nodes(d.h.render()).find(n => n.type === 'button' && text(n) === '好').props.onClick();
  assert.equal(d.closed.length, 1);
});

test('swap dialog: closing mid-flight sends the cancel (DELETE); conflict 409 and refused 400', async t => {
  const d = dialogFixture(t);
  d.h.render(); await flush(); d.h.render();
  d.emit({ type: 'login_prompt', loginId: 'L1', promptId: 'p1', prompt: { type: 'secret', message: 'Enter DeepSeek API key' } });
  await flush();
  nodes(d.h.render()).find(n => n.type === 'button' && text(n) === '取消').props.onClick();
  await flush(); d.h.render();
  assert.deepEqual(d.calls.cancels, ['L1'], 'DELETE /api/login/L1 went out');
  assert.doesNotMatch(d.dialog().text, /换好了/);

  const conflicted = dialogFixture(t, {}, { startImpl: () => { const e = new Error('conflict'); e.status = 409; e.code = 'login_in_progress'; e.loginId = 'other-9'; throw e; } });
  conflicted.h.render(); await flush(); conflicted.h.render();
  assert.match(conflicted.dialog().text, /那台设备上已经有一次登录在进行/);
  nodes(conflicted.h.render()).find(n => n.type === 'button' && text(n) === '取消那一次').props.onClick(); await flush();
  assert.deepEqual(conflicted.calls.cancels, ['other-9']);

  const refused = dialogFixture(t, {}, { startImpl: () => { const e = new Error('bad request'); e.status = 400; throw e; } });
  refused.h.render(); await flush(); refused.h.render();
  assert.match(refused.dialog().text, /这一家不能在这里换钥匙/);
});

test('swap dialog: environment row shows the environment note', async t => {
  const d = dialogFixture(t, { credential: 'environment' });
  d.h.render(); await flush(); d.h.render();
  assert.match(d.dialog().text, /现在用的是这台环境变量里那把，存下新的以后用填的这把。/);
});

test('swap dialog stays open across a disconnect: the words show, no DELETE goes out, the same question returns on reconnect', async t => {
  const d = dialogFixture(t);
  d.h.render(); await flush(); d.h.render();
  d.emit({ type: 'login_prompt', loginId: 'L1', promptId: 'p1', prompt: { type: 'secret', message: 'Enter DeepSeek API key' } });
  d.prompts.push({ promptId: 'p1', prompt: { type: 'secret', message: 'Enter DeepSeek API key' } });
  await flush();
  assert.equal(d.promptEl().props.prompt.message, '粘贴新的钥匙');
  d.client.change('connecting'); await flush(); d.h.render();
  assert.match(d.dialog().text, /和那台设备的连接断了，登录在那台上还会接着走，连回来以后接上。/);
  assert.equal(d.promptEl(), undefined, 'the prompt is hidden while disconnected');
  d.client.change('ready'); await flush(); d.h.render();
  assert.equal(d.promptEl()?.props.prompt.message, '粘贴新的钥匙', 'the same question comes back after reconnect');
  assert.deepEqual(d.calls.cancels, [], 'no DELETE /api/login/<id> went out at any point');
});

test('swap dialog closes itself when the device is removed mid-flight (no dead dialog behind a disposed flow)', async t => {
  const d = dialogFixture(t);
  d.h.render(); await flush(); d.h.render();
  d.emit({ type: 'login_prompt', loginId: 'L1', promptId: 'p1', prompt: { type: 'secret', message: 'Enter DeepSeek API key' } });
  await flush();
  assert.ok(d.promptEl());
  d.client.remove(); await flush(); d.h.render();
  assert.equal(d.closed.length, 1, 'onRemoved reached onClose');
  assert.deepEqual(d.calls.cancels, [], 'nothing to cancel — the device is gone');
});

// --- Page wiring: each page hands its OWN client to the block; the block sits above 小机 ---
function pageClient(id, kind) {
  const listeners = new Set(), calls = [];
  let device = { id, kind, name: id === 'L' ? '这台电脑' : '远处那台', state: 'ready', capabilities: ['never-use-device-capability'] };
  return { calls, client: {
    deviceId: id, device: () => device, revision: () => 0,
    health: async () => { calls.push('health'); return { ok: true, now: '2026-10-16T18:00:00Z', startedAt: '2026-10-16T17:59:00Z', capabilities: ['login-key-only'] }; },
    api: async route => { calls.push(route); return { entries: [], oldest: null, newest: null }; },
    subscribe(fn) { listeners.add(fn); return () => listeners.delete(fn); },
    change(state) { device = { ...device, state }; listeners.forEach(fn => fn()); },
  } };
}
async function deleteFixture(t, remove) {
  const { client } = pageClient('L', 'local'), changed = [];
  client.api = async (route, options) => {
    assert.equal(options.method, 'DELETE');
    assert.ok(route.startsWith('/api/login/providers/'));
    return remove(decodeURIComponent(route.split('/').at(-1)));
  };
  const page = mounted('DevicePage.jsx', { client, active: true, agents: {}, workspaces: [], onChangeBrain: id => changed.push(id) });
  t.after(page.close); page.render(); await flush();
  const find = name => nodes(page.render()).find(node => node.type?.name === name);
  const dialog = () => find('DeviceProviderDeleteDialog');
  const view = mounted('DeviceProviderDeleteDialog.jsx', {}); t.after(view.close);
  const renderDialog = () => view.render(dialog().props);
  return { client, changed, dialog, renderDialog, renderPage: page.render,
    open: (row = { id: 'custom-one', name: 'Custom one', custom: true }) => find('DeviceKeys').props.onDelete(row),
    revision: () => find('DeviceKeys').props.revision,
    button: label => nodes(renderDialog()).find(node => node.type === 'button' && text(node) === label).props.onClick,
  };
}

test('DevicePage retains keys above logs with its own client/capabilities, omits the moved agents section and hides keys during recovery', async t => {
  const local = pageClient('L', 'local'), remote = pageClient('R', 'ssh');
  const agents = { w1: { provider: 'deepseek' } };
  const h1 = mounted('DevicePage.jsx', { client: local.client, agents, workspaces: [], active: true }); t.after(h1.close);
  const h2 = mounted('DevicePage.jsx', { client: remote.client, agents, workspaces: [], active: true }); t.after(h2.close);
  h1.render(); h2.render(); await flush();
  for (const [h, fixture] of [[h1, local], [h2, remote]]) {
    const flat = nodes(h.render());
    const keys = flat.find(n => n.type?.name === 'DeviceKeys');
    assert.ok(keys, 'block mounted');
    assert.equal(keys.props.client, fixture.client, 'the block gets THIS device client');
    assert.deepEqual([...keys.props.capabilities], ['login-key-only'], 'health capabilities flow through');
    const agentsHeading = flat.find(n => n.props?.id === `${fixture.client.deviceId}-agents-heading`);
    assert.equal(agentsHeading, undefined, '小机 moved to Console');
    assert.equal(flat.some(node => node.type?.name === 'DeviceAgents'), false);
    assert.ok(flat.indexOf(keys) < flat.findIndex(node => node.type?.name === 'DeviceLogs'), 'keys remain above logs');
  }
  remote.client.change('backend_down'); await flush();
  assert.equal(nodes(h2.render()).some(n => n.type?.name === 'DeviceKeys'), false, 'recovery screen hides the block');
  remote.client.change('ready'); await flush();
  assert.ok(nodes(h2.render()).some(n => n.type?.name === 'DeviceKeys'), 'back when ready');
});

test('DevicePage keeps the swap dialog mounted across a disconnect; backend_down (recovery) still closes it', async t => {
  const remote = pageClient('R', 'ssh');
  const h = mounted('DevicePage.jsx', { client: remote.client, agents: {}, workspaces: [], active: true }); t.after(h.close);
  h.render(); await flush(); h.render();
  const keys = nodes(h.render()).find(n => n.type?.name === 'DeviceKeys');
  assert.ok(keys.props.health, 'the block receives the health read, not just folded capabilities');
  const dialog = () => nodes(h.render()).find(n => n.type?.name === 'DeviceKeyDialog');
  keys.props.onSwap({ id: 'deepseek', name: 'DeepSeek', credential: 'key', windows: 1, canSwap: true });
  assert.ok(dialog(), 'dialog opens');
  remote.client.change('connecting'); await flush(); h.render();
  assert.ok(dialog(), 'a dropped connection does not unmount the dialog');
  remote.client.change('ready'); await flush(); h.render();
  assert.ok(dialog(), 'still mounted when the device is ready again');
  remote.client.change('backend_down'); await flush(); h.render();
  assert.equal(dialog(), undefined, 'recovery closes it — that login died together with the backend');
});
test('DevicePage owns edit/delete dialogs, refresh callbacks, and forwards the exact blocked window id', async t => {
  const local = pageClient('L', 'local'), changes = [];
  const h = mounted('DevicePage.jsx', { client: local.client, agents: {}, workspaces: [], active: true, onChangeBrain: id => changes.push(id) }); t.after(h.close);
  h.render(); await flush(); let tree = h.render();
  let keys = nodes(tree).find(node => node.type?.name === 'DeviceKeys');
  const row = { id: 'custom-one', name: 'Custom one', custom: true, credential: 'key', windows: 0 };
  keys.props.onEdit(row); tree = h.render();
  const editor = nodes(tree).find(node => node.type?.name === 'DeviceProviderDialog'); assert.equal(editor.props.row, row);
  editor.props.onClose(); h.render();
  keys = nodes(h.render()).find(node => node.type?.name === 'DeviceKeys'); keys.props.onDelete(row); tree = h.render();
  const deleting = nodes(tree).find(node => node.type?.name === 'DeviceProviderDeleteDialog'); assert.equal(deleting.props.row, row);
  const revision = keys.props.revision; await deleting.props.onConfirm();
  assert.equal(nodes(h.render()).find(node => node.type?.name === 'DeviceKeys').props.revision, revision + 1, 'successful delete re-reads the list');
  deleting.props.onChangeBrain('window-two'); assert.deepEqual(changes, ['window-two']);
});

test('two key blocks on two clients read each their own backend', async t => {
  const one = keysClient(twoProviders), two = keysClient(twoProviders);
  const h1 = mounted('DeviceKeys.jsx', { client: one.client, agents: {}, connected: true, capabilities: ['login-key-only'], onSwap: () => {} }); t.after(h1.close);
  const h2 = mounted('DeviceKeys.jsx', { client: two.client, agents: {}, connected: true, capabilities: ['login-key-only'], onSwap: () => {} }); t.after(h2.close);
  h1.render(); h2.render(); await flush(); h1.render(); h2.render();
  assert.deepEqual(one.calls.map(c => c.route), ['/api/login/providers']);
  assert.deepEqual(two.calls.map(c => c.route), ['/api/login/providers']);
});
