import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { flush } from './device-harness.mjs';
import { controlNodes as nodes } from './control-fixture.mjs';
const require = createRequire(import.meta.url), { buildSync } = require('esbuild'), codes = new Map();
const text = tree => String(tree?.props?.['aria-hidden']) === 'true' ? '' : typeof tree === 'string' || typeof tree === 'number' ? String(tree) : React.Children.toArray(tree?.props?.children).map(text).join('');
function mount(file, props, deep = false) {
  if (!codes.has(file)) codes.set(file, buildSync({ entryPoints: [fileURLToPath(new URL(file, import.meta.url))], bundle: true, platform: 'node', format: 'cjs', write: false, external: ['react', 'react-dom'], loader: { '.md': 'text', '.css': 'empty' } }).outputFiles[0].text);
  const frames = new Map(), timers = new Map(); let frame, cursor = 0, effects = [], serial = 0;
  const effect = (fn, deps) => { const { slots, cleanups } = frame, i = cursor++; if (!slots[i] || deps.some((value, index) => value !== slots[i][index])) { slots[i] = deps; effects.push(() => { cleanups[i]?.(); cleanups[i] = fn(); }); } };
  const hooks = { ...React, useState(initial) { const { slots } = frame, i = cursor++; if (!(i in slots)) slots[i] = typeof initial === 'function' ? initial() : initial; return [slots[i], value => slots[i] = typeof value === 'function' ? value(slots[i]) : value]; }, useRef(value) { return frame.slots[cursor++] ||= { current: value }; }, useEffect: effect, useLayoutEffect: effect, useCallback: callback => callback };
  const schedule = (fn, ms) => { timers.set(++serial, { fn, ms }); return serial; }, cancel = id => timers.delete(id), module = { exports: {} };
  vm.runInNewContext(codes.get(file), { module, exports: module.exports, require: name => name === 'react' ? hooks : require(name), AbortController, URLSearchParams, performance, document: { addEventListener() {}, removeEventListener() {} }, setTimeout: schedule, clearTimeout: cancel, setInterval: schedule, clearInterval: cancel });
  const component = (type, values, path) => { if (!frames.has(path)) frames.set(path, { slots: [], cleanups: [] }); frame = frames.get(path); cursor = 0; return type(values); };
  const expand = (node, path) => {
    if (Array.isArray(node)) return node.map((child, index) => expand(child, `${path}/${child?.key ?? index}`));
    if (!React.isValidElement(node)) return node;
    if (typeof node.type === 'function') return expand(component(node.type, node.props, `${path}/${node.type.name}`), `${path}/rendered`);
    return node.props.children === undefined ? node : React.cloneElement(node, {}, expand(node.props.children, `${path}/children`));
  };
  const render = next => { props = { ...props, ...next }; effects = []; let tree = component(module.exports.default, props, 'root'); if (deep) tree = expand(tree, 'tree'); effects.forEach(fn => fn()); return tree; };
  return { render, timers, async settle(next) { render(next); render(); await flush(); render(); await flush(); return render(); }, close() { for (const value of frames.values()) value.cleanups.forEach(fn => fn?.()); }, async tick(ms) { for (const [id, item] of [...timers]) if (item.ms === ms) { timers.delete(id); item.fn(); } await flush(); } };
}
const idle = { displayName: 'Example', state: 'idle', activity: null, turn: null, process: null, processAlive: true };
const busy = { ...idle, state: 'busy', activity: { phase: 'thinking' }, turn: { startedAt: new Date().toISOString() } };
const sleeping = { ...idle, state: 'stopped', processAlive: false, process: { reason: 'idle-shutdown' } };
function fixture() {
  let device = { id: 'home', name: '家这台', kind: 'web', state: 'ready' }, revision = 0;
  const calls = [], notices = [], aborts = [], listeners = new Set();
  const client = { deviceId: 'home', device: () => device, revision: () => revision, subscribe(fn) { listeners.add(fn); return () => listeners.delete(fn); }, health: async () => ({ now: new Date().toISOString(), startedAt: new Date(Date.now() - 60000).toISOString(), capabilities: ['agent-status-detail', 'agent-restart-wake', 'logs', 'usage'] }), api: async (route, options) => { calls.push({ route, options }); return { ok: true, interrupted: true }; } };
  return { client, calls, notices, aborts, props: { client, agents: { a: busy, b: sleeping }, rooms: {}, workspaces: [], active: true, mobileView: 'device', abort: async id => aborts.push(id), setNotice: value => notices.push(value) }, change(state) { device = { ...device, state }; revision++; listeners.forEach(fn => fn()); } };
}
const child = (h, name) => nodes(h.render()).find(node => node.type.name === name);
const button = (tree, label) => nodes(tree).find(node => node.type === 'button' && text(node) === label);

test('mobile device reuses health and actions, hides desktop-only blocks, links to logs and usage', async t => {
  const f = fixture(), selected = [], h = mount('../src/DevicePage.jsx', { ...f.props, onSelect: page => selected.push(page) }); t.after(h.close); const tree = await h.settle();
  assert.doesNotMatch(text(tree), /后台出事了，要回电脑上处理|重启后台|终端/);
  assert.equal(child(h, 'DeviceConnectionStatus'), undefined); assert.match(text(tree), /在跑 · 已经起来/);
  assert.equal(nodes(tree).some(node => node.type === 'h2' && text(node) === '小机'), false);
  const section = nodes(tree).find(node => node.type === 'section' && node.props['aria-label'] === '小机状态'); assert.ok(section); assert.equal(section.props['aria-labelledby'], undefined);
  assert.equal(child(h, 'DeviceKeys'), undefined); assert.equal(child(h, 'DeviceLogs'), undefined); assert.equal(child(h, 'DeviceUsage'), undefined); assert.equal(child(h, 'DeviceAgents').props.mobile, true);
  button(tree, '日志').props.onClick(); button(tree, '用量').props.onClick(); assert.deepEqual(selected, ['logs', 'usage']);
  await h.settle({ mobileView: 'logs' }); assert.equal(child(h, 'DeviceAgents'), undefined); assert.equal(child(h, 'DeviceLogs').props.enabled, true); assert.match(text(h.render()), /可以看家和已直连设备的日志，上面选哪台就看哪台/);
  await h.settle({ mobileView: 'usage' }); assert.equal(child(h, 'DeviceLogs'), undefined); assert.equal(child(h, 'DeviceUsage').props.client, f.client); assert.equal(child(h, 'DeviceUsage').props.mobile, true);
});
for (const action of ['abort', 'restart']) test(`mobile ${action}: cancel sends nothing, confirmation consumes once and uses original handler`, async t => {
  const f = fixture(), h = mount('../src/DevicePage.jsx', f.props); t.after(h.close); await h.settle();
  child(h, 'DeviceAgents').props.onAction('a', action); assert.equal(f.calls.length + f.aborts.length, 0);
  child(h, 'AgentConfirmDialog').props.onClose(); assert.equal(child(h, 'AgentConfirmDialog'), undefined); assert.equal(f.calls.length + f.aborts.length, 0);
  child(h, 'DeviceAgents').props.onAction('a', action); const confirm = child(h, 'AgentConfirmDialog').props.onConfirm;
  await Promise.all([confirm(), confirm()]); assert.equal(f.calls.length + f.aborts.length, 1);
  if (action === 'abort') assert.deepEqual(f.aborts, ['a']);
  else { assert.equal(f.calls[0].route, '/api/agent/a/restart'); assert.equal(f.calls[0].options.method, 'POST'); assert.deepEqual(f.notices, ['已重启，正在跑的那一轮被打断了']); }
});
test('wake is direct; stale confirmation cannot submit after disconnect, revision change, view exit or wash', async t => {
  const f = fixture(), h = mount('../src/DevicePage.jsx', f.props); t.after(h.close); await h.settle();
  await child(h, 'DeviceAgents').props.onAction('b', 'wake'); assert.equal(child(h, 'AgentConfirmDialog'), undefined); assert.equal(f.calls[0].route, '/api/agent/b/wake');
  for (const transition of ['offline', 'revision', 'view', 'wash']) {
    f.change('ready'); await h.settle({ mobileView: 'device', rooms: {} }); child(h, 'DeviceAgents').props.onAction('a', 'restart'); const confirm = child(h, 'AgentConfirmDialog').props.onConfirm;
    if (transition === 'offline') f.change('connecting');
    if (transition === 'revision') f.change('ready');
    await h.settle(transition === 'view' ? { mobileView: 'logs' } : transition === 'wash' ? { rooms: { a: { wash: { phase: 'start' } } } } : {});
    await confirm(); assert.equal(f.calls.length, 1, transition);
  }
});
test('a restart confirmation whose window is removed is withdrawn, sends nothing and frees the next confirmation', async t => {
  const f = fixture(), h = mount('../src/DevicePage.jsx', { ...f.props, agents: { a: busy, c: busy } }); t.after(h.close); await h.settle();
  child(h, 'DeviceAgents').props.onAction('a', 'restart'); const confirm = child(h, 'AgentConfirmDialog').props.onConfirm;
  await h.settle({ agents: { c: busy } }); assert.equal(child(h, 'AgentConfirmDialog'), undefined); await confirm(); assert.equal(f.calls.length, 0);
  child(h, 'DeviceAgents').props.onAction('c', 'restart'); assert.equal(child(h, 'AgentConfirmDialog').props.agent, busy);
});
test('mobile transport loss overrides source readiness, hides actions and cancels confirmation', async t => {
  const f = fixture(), h = mount('../src/DevicePage.jsx', { ...f.props, mobileConnection: { connected: true } }); t.after(h.close); await h.settle();
  child(h, 'DeviceAgents').props.onAction('a', 'restart'); const confirm = child(h, 'AgentConfirmDialog').props.onConfirm;
  await h.settle({ mobileConnection: { connected: false, unreachable: true } }); assert.equal(f.client.device().state, 'ready'); assert.equal(child(h, 'DeviceAgents'), undefined); assert.equal(child(h, 'DeviceConnectionStatus').props.device.state, 'offline'); assert.doesNotMatch(text(h.render()), /在跑/); await confirm(); assert.equal(f.calls.length, 0);
  await h.settle({ mobileConnection: { connected: true } }); assert.ok(child(h, 'DeviceAgents'));
});
test('mobile cards preserve action matrix and locks with no desktop table', t => {
  const h = mount('../src/DeviceAgents.jsx', { agents: { a: busy, b: sleeping, c: idle }, workspaces: [{ id: 'desk', displayName: 'Workspace', windows: ['b', 'a', 'c'] }], detailed: true, now: Date.now(), canRestart: true, mobile: true, rooms: { c: { sessionPending: true } }, onAction() {} }); t.after(h.close);
  const tree = h.render(), cards = nodes(tree).filter(n => n.type === 'article'); assert.deepEqual(cards.map(n => n.props['data-agent']), ['a', 'c', 'b']);
  assert.equal(nodes(tree).some(n => n.type === 'table'), false); assert.deepEqual(nodes(cards[2]).filter(n => n.type === 'button').map(text), ['现在叫起来']); assert.deepEqual(nodes(cards[0]).filter(n => n.type === 'button').map(text), ['停下这一轮', '重启']); assert.equal(button(cards[1], '重启').props.disabled, true);
});
test('mobile cards omit redundant lines; both card and table layouts filter only collected sides', t => {
  const props = { agents: { main: idle, live: busy, parked: sleeping }, workspaces: [{ id: 'desk', displayName: 'Unique workspace name', windows: ['main', 'live', 'parked'] }], sideWindows: [{ id: 'live', mouseName: 'Side mouse', side: { parentThread: 'Live thread', collected: false } }, { id: 'parked', mouseName: 'Parked mouse', side: { parentThread: 'Parked thread', collected: true } }], detailed: true, now: Date.now(), canRestart: true, onAction() {} };
  const mobile = mount('../src/DeviceAgents.jsx', { ...props, mobile: true }), desktop = mount('../src/DeviceAgents.jsx', props); t.after(mobile.close); t.after(desktop.close);
  const tree = mobile.render(); assert.deepEqual(nodes(tree).filter(n => n.type === 'article').map(n => n.props['data-agent']), ['live', 'main']);
  assert.doesNotMatch(text(tree), /Unique workspace name|这一轮多久了|Parked thread/); assert.match(text(tree), /Live thread/);
  assert.deepEqual(nodes(desktop.render()).filter(n => n.type === 'tr' && n.props['data-agent']).map(n => n.props['data-agent']), ['live', 'main']);
  assert.match(text(desktop.render()), /Unique workspace name/); assert.match(text(desktop.render()), /这一轮多久了/);
  assert.match(text(mobile.render({ agents: { parked: sleeping }, workspaces: [] })), /还没有小机/);
});

test('mobile device retains protocol warnings even when the transport is ready', async t => {
  const f = fixture(), device = f.client.device(); device.protocolGap = 'app_old';
  const h = mount('../src/DevicePage.jsx', f.props); t.after(h.close); await h.settle();
  assert.equal(child(h, 'DeviceConnectionStatus').props.device.protocolGap, 'app_old'); assert.match(text(h.render()), /在跑 · 已经起来/);
  delete device.protocolGap; device.unknownCapabilities = ['future']; await h.settle(); assert.ok(child(h, 'DeviceConnectionStatus'));
});

test('mobile card controls keep stop in the original action path and effort comes from the server, not the choice', async t => {
  const calls = [], history = [], newSessions = [], actions = []; let finish;
  const agent = { ...busy, transport: 'local', runner: 'pi', capabilities: { modelSelection: true, modelRequired: true }, launchReady: true, model: 'example', effort: 'low' };
  const props = { id: 'a', agent, room: { context: { tokens: 12, window: 256000 } }, connected: true, client: { revision: () => 1 }, actions: [{ action: 'abort', disabled: false }], onAction: (...args) => actions.push(args), onHistory: id => history.push(id), onNewSession: id => newSessions.push(id), onSave: (...args) => { calls.push(args); return new Promise(resolve => { finish = resolve; }); } };
  const h = mount('../mobile/MobileAgentControls.jsx', props, true); t.after(h.close);
  const controls = () => nodes(h.render()), select = () => controls().find(n => n.type === 'button' && n.props['aria-label'] === '选择推理档位'), action = label => controls().find(n => n.type === 'button' && n.props['aria-label'] === label);
  action('停下这一轮').props.onClick(); assert.deepEqual(actions, [['a', 'abort']]);
  action('会话记录').props.onClick(); assert.deepEqual(history, ['a']); assert.equal(action('新建').props.disabled, true);
  await select().props.onClick();
  const request = button(h.render(), 'high').props.onClick(); button(h.render(), 'max').props.onClick();
  assert.equal(calls.length, 1); assert.equal(calls[0][0], 'a'); assert.equal(calls[0][1].effort, 'high');
  assert.equal(text(select()), 'low'); assert.equal(select().props.disabled, true);
  agent.effort = 'medium'; finish({ effort: 'medium', restart: { queued: true } }); await request;
  assert.equal(text(select()), 'medium'); assert.match(text(h.render()), /等这一轮结束后生效/);
  agent.state = 'idle'; action('新建').props.onClick(); assert.deepEqual(newSessions, ['a']);
  h.render({ connected: false }); assert.equal(select().props.disabled, true); assert.equal(action('停下这一轮').props.disabled, true);
});

test('Dashboard device entry renders records, effort and new-session controls through DevicePage and DeviceAgents', async t => {
  const f = fixture(), history = [], newSessions = [], saves = [];
  const agent = { ...idle, transport: 'local', runner: 'pi', capabilities: { modelSelection: true, modelRequired: true }, launchReady: true, model: 'example', effort: 'low' };
  const crew = { ...f.props, agents: { a: agent }, rooms: { a: { context: { tokens: 12, window: 256000 } } }, saveSettings: async (id, settings) => { saves.push({ id, settings }); agent.effort = 'medium'; return { effort: 'medium' }; } };
  let view = null;
  const h = mount('../mobile/MobileDashboard.jsx', { client: f.client, crew, connected: true, view, onSelect: value => { view = value; }, onHistory: id => history.push(id), onNewSession: id => newSessions.push(id) }, true); t.after(h.close);
  button(h.render(), '设备·状态').props.onClick(); assert.equal(view, 'device');
  const tree = await h.settle({ view }), card = nodes(tree).find(node => node.type === 'article' && node.props['data-agent'] === 'a');
  assert.ok(card, 'Dashboard must render the real DeviceAgents card');
  const action = label => nodes(card).find(node => node.type === 'button' && node.props['aria-label'] === label);
  assert.ok(action('会话记录'), 'DeviceAgents must invoke renderMobileControls');
  action('会话记录').props.onClick({}); action('新建').props.onClick({});
  assert.deepEqual(history, ['a']); assert.deepEqual(newSessions, ['a']);
  assert.match(text(card), /上下文/); assert.match(text(card), /example/);
  const select = nodes(card).find(node => node.type === 'button' && node.props['aria-label'] === '选择推理档位');
  assert.ok(select); assert.equal(text(select), 'low');
  await select.props.onClick(); await button(h.render(), 'high').props.onClick();
  assert.equal(saves.length, 1); assert.equal(saves[0].id, 'a'); assert.equal(saves[0].settings.effort, 'high');
  assert.equal(text(nodes(h.render()).find(node => node.type === 'button' && node.props['aria-label'] === '选择推理档位')), 'medium');
});

test('Dashboard device model selection saves only model and displays the server receipt, not the selection', async t => {
  const f = fixture(), saves = []; let finish;
  const agent = { ...busy, transport: 'local', runner: 'pi', provider: 'provider-a', capabilities: { modelSelection: true, modelRequired: true }, launchReady: true, model: 'original', effort: 'low' };
  f.client.api = async route => { f.calls.push(route); assert.equal(route, '/api/login/models?provider=provider-a'); return { models: [{ id: 'picked-model', name: 'Pick this model' }] }; };
  const crew = { ...f.props, agents: { a: agent }, rooms: {}, saveSettings: (id, values) => { saves.push({ id, values }); return new Promise(resolve => { finish = result => { Object.assign(agent, result); resolve(result); }; }); } };
  const h = mount('../mobile/MobileDashboard.jsx', { client: f.client, crew, connected: true, view: 'device' }, true); t.after(h.close); await h.settle();
  const all = () => nodes(h.render()), choose = () => all().find(n => n.type === 'button' && n.props['aria-label'] === '选择模型');
  await choose().props.onClick(); await flush();
  const pick = button(h.render(), 'Pick this model'); assert.ok(pick);
  const saving = pick.props.onClick(); await pick.props.onClick(); assert.equal(saves.length, 1);
  assert.deepEqual(JSON.parse(JSON.stringify(saves)), [{ id: 'a', values: { model: 'picked-model' } }]);
  assert.equal(text(choose()), 'original');
  assert.equal(choose().props.disabled, true); assert.equal(all().find(n => n.type === 'button' && n.props['aria-label'] === '选择推理档位').props.disabled, true);
  assert.equal(all().find(n => n.props['aria-label'] === '会话记录').props.disabled, true);
  finish({ model: 'server-model', restart: { queued: true } }); await saving;
  assert.equal(text(choose()), 'server-model'); assert.match(text(h.render()), /等这一轮结束后生效/);
  assert.deepEqual(f.calls, ['/api/login/models?provider=provider-a']);
  h.render({ connected: false }); assert.equal(choose()?.props.disabled ?? true, true);
});

test('Claude device card retains default and custom models with an empty list and separate input identity', async t => {
  const calls = [], saves = [], agent = { ...idle, transport: 'local', runner: 'claude', provider: 'claude', capabilities: { modelSelection: true, modelRequired: false }, launchReady: true, model: null };
  const h = mount('../mobile/MobileAgentControls.jsx', { id: 'claude-window', agent, connected: true, actions: [], client: { revision: () => 0, api: async route => { calls.push(route); return { models: [] }; } }, onSave: async (id, values) => { saves.push({ id, values }); agent.model = values.model || null; return { model: agent.model }; } }, true); t.after(h.close);
  const all = () => nodes(h.render()), choose = () => all().find(n => n.type === 'button' && n.props['aria-label'] === '选择模型');
  h.render(); await choose().props.onClick(); await flush();
  const defaultModel = () => all().find(n => n.props.className?.split(' ').includes('choice-option') && text(n).startsWith('默认模型'));
  assert.ok(defaultModel()); assert.ok(all().find(n => n.type === 'label' && text(n) === '自定义模型'));
  const input = all().find(n => n.type === 'input'); assert.equal(input.props.id, 'mobile-model-claude-window');
  assert.equal(all().find(n => n.type === 'label' && text(n) === '自定义模型').props.htmlFor, input.props.id);
  await defaultModel().props.onClick();
  assert.equal(text(choose()), '默认模型');
  await choose().props.onClick(); all().find(n => n.type === 'input').props.onChange({ target: { value: ' custom-claude ' } });
  await button(h.render(), '保存型号').props.onClick();
  assert.equal(text(choose()), 'custom-claude');
  assert.deepEqual(JSON.parse(JSON.stringify(saves)), [{ id: 'claude-window', values: { model: '' } }, { id: 'claude-window', values: { model: 'custom-claude' } }]);
  assert.deepEqual(calls, ['/api/login/models?provider=claude', '/api/login/models?provider=claude']);
});

test('mobile model and effort saves lock each other, and missing model receipts keep the old display', async t => {
  let finish; const calls = [], agent = { ...idle, transport: 'local', runner: 'pi', capabilities: { modelSelection: true, modelRequired: true }, launchReady: true, model: 'original', effort: 'low' };
  const h = mount('../mobile/MobileAgentControls.jsx', { id: 'one', agent, connected: true, actions: [], client: { revision: () => 0, api: async () => ({ models: [] }) }, onSave: (id, values) => { calls.push(values); return new Promise(resolve => { finish = resolve; }); } }, true); t.after(h.close);
  const all = () => nodes(h.render()), choose = () => all().find(n => n.type === 'button' && n.props['aria-label'] === '选择模型');
  h.render(); await all().find(n => n.type === 'button' && n.props['aria-label'] === '选择推理档位').props.onClick();
  const effort = button(h.render(), 'high').props.onClick();
  assert.equal(choose().props.disabled, true); await choose().props.onClick(); assert.equal(calls.length, 1);
  finish({ effort: 'high' }); await effort;
  await choose().props.onClick(); all().find(n => n.type === 'input').props.onChange({ target: { value: 'new-model' } });
  const model = button(h.render(), '保存型号').props.onClick();
  await all().find(n => n.type === 'button' && n.props['aria-label'] === '选择推理档位').props.onClick(); assert.equal(calls.length, 2);
  finish({ ok: true }); await model;
  assert.equal(text(choose()), 'original'); assert.match(text(h.render()), /没有收到模型回执/);
  assert.equal(all().find(n => n.type === 'input').props.value, 'new-model');
});

test('default device and agent DOM match explicit desktop options', t => {
  for (const [file, props, option, value] of [['../src/DevicePage.jsx', { ...fixture().props, mobileView: undefined }, 'mobileView', null], ['../src/DeviceAgents.jsx', { agents: { a: busy }, workspaces: [], detailed: true, now: 0, onAction() {} }, 'mobile', false]]) {
    const a = mount(file, props), b = mount(file, { ...props, [option]: value }); t.after(a.close); t.after(b.close); assert.equal(renderToStaticMarkup(a.render()), renderToStaticMarkup(b.render()));
  }
});
test('mobile logs use original routes; scrolling away pauses following but not polling, checkbox resumes following', async t => {
  const calls = [], entry = seq => ({ seq, ts: '2026-10-13T18:00:00Z', text: 'log' });
  const client = { revision: () => 0, api: async route => {
    calls.push(route);
    return route.includes('after=400') ? { entries: [entry(401)], oldest: 1, newest: 401 } : { entries: Array.from({ length: 200 }, (_, i) => entry(201 + i)), oldest: 1, newest: 400 };
  } };
  const h = mount('../src/DeviceLogs.jsx', { client, enabled: true, revision: 0, agents: {}, workspaces: [], mobile: true }); t.after(h.close); await h.settle();
  let top = 300;
  const row = { getAttribute: () => null, getBoundingClientRect: () => ({ top: 290 - top, bottom: 310 - top }) };
  const scroll = { scrollHeight: 1000, clientHeight: 300, get scrollTop() { return top; }, set scrollTop(value) { top = Math.min(value, this.scrollHeight - this.clientHeight); }, getBoundingClientRect: () => ({ top: 0 }), querySelectorAll: () => [row], contains: item => item === row, listeners: {}, addEventListener(k, fn) { this.listeners[k] = fn; }, removeEventListener(k) { delete this.listeners[k]; }, end() { this.listeners.scrollend?.(); } };
  const log = nodes(h.render()).find(n => n.props.role === 'log'); log.props.ref.current = scroll; h.render(); log.props.onWheel({ deltaY: -120 }); scroll.scrollTop = 300; log.props.onScroll({ currentTarget: scroll }); scroll.end();
  let tree = h.render(); assert.equal(scroll.scrollTop, 300);
  assert.equal(nodes(tree).filter(n => n.type === 'input' && n.props.type === 'checkbox' && n.props.checked).length, 0);
  const offset = row.getBoundingClientRect().top;
  await h.tick(2000); scroll.scrollHeight += 20; tree = h.render();
  assert.equal(calls.length, 2); assert.match(calls.at(-1), /^\/api\/logs\?.*after=400/);
  assert.equal(row.getBoundingClientRect().top, offset);
  const label = nodes(tree).find(n => n.type === 'label' && text(n) === '跟着最新的'); nodes(label).find(n => n.type === 'input').props.onChange({ target: { checked: true } }); await h.settle(); assert.equal(scroll.scrollTop, scroll.scrollHeight - scroll.clientHeight);
  nodes(h.render()).find(n => n.type === 'select').props.onChange({ target: { value: 'agent:a' } }); await h.settle(); assert.match(calls.at(-1), /agent=a/);
});
test('mobile usage uses original billing, periods and detail routes, cards preserve missing price', async t => {
  const calls = [], group = { key: 'a', calls: 2, input: 100, output: 20, cacheRead: 30, cacheWrite: 0, reasoning: 0, listPriceUsd: null, withoutListPrice: 2, providers: ['example'] };
  const client = { revision: () => 0, api: async route => { calls.push(route); return route.includes('/rows') ? { rows: [], nextCursor: null } : { groups: route.includes('billing=unknown') ? [] : [group] }; } };
  let h; h = mount('../src/DeviceUsage.jsx', { client, agents: {}, mobile: true, connected: true, health: { capabilities: ['usage'] }, revision: 0, visible: true, detail: false, onDetail: detail => h.render({ detail }) }); t.after(h.close);
  let tree = await h.settle(), output = renderToStaticMarkup(tree); assert.match(output, /mobile-usage-group/); assert.match(output, /<dd>—<\/dd>/); assert.doesNotMatch(output, /<table/); assert.ok(calls.some(route => route.includes('billing=subscription')));
  button(tree, '这一周').props.onClick(); tree = await h.settle(); button(tree, 'API').props.onClick(); tree = await h.settle(); assert.ok(calls.some(route => route.includes('billing=metered')));
  button(tree, '详情 ›').props.onClick(); tree = await h.settle(); assert.ok(nodes(tree).some(n => n.type.name === 'UsageDetails')); assert.ok(calls.some(route => route.startsWith('/api/usage/rows?') && route.includes('billing=metered')));
});
test('mobile subscription cards show weighted rates for agents, models and total, but not API cards', async t => {
  const groups = [{ key: 'first', input: 10000, cacheWrite: 10000, cacheRead: 80000, calls: 10 }, { key: 'second', input: 120000, cacheWrite: 0, cacheRead: 80000, calls: 20 }, { key: 'empty', input: 0, cacheWrite: 0, cacheRead: 0, calls: 0 }];
  const client = { revision: () => 0, api: async route => route.includes('/rows') ? { rows: [], nextCursor: null } : route.startsWith('/api/usage/balances') ? { providers: [] } : { groups: route.includes('billing=unknown') ? [] : groups } };
  const h = mount('../src/DeviceUsage.jsx', { client, mobile: true, agents: {}, connected: true, health: { capabilities: ['usage'] }, revision: 0, visible: true, detail: false }); t.after(h.close);
  let tree = await h.settle();
  for (const by of ['按小机', '按型号']) {
    button(tree, by).props.onClick(); tree = await h.settle(); const output = renderToStaticMarkup(tree);
    assert.deepEqual([...output.matchAll(/class="usage-card-hit"><strong>(.*?)<\/strong>/g)].map(match => match[1]), ['80.0%', '40.0%', '—', '53.3%']);
    assert.doesNotMatch(output, /<table/); assert.match(output, /不是订阅账号在所有地方的实时缓存率/);
  }
  button(tree, 'API').props.onClick(); tree = await h.settle();
  assert.doesNotMatch(renderToStaticMarkup(tree), /usage-card-hit/); assert.ok(nodes(tree).some(node => node.type.name === 'UsageBalances'));
});

test('mobile settings wires editable profile controls, disables them offline, and connection/help reflect supplied state', t => {
  const onSaveName = async () => {}, onSaveAvatar = async () => {};
  const home = { client: { api: async () => ({}) }, crew: { workspaces: [], agents: {} } };
  const h = mount('../mobile/MobileSettings.jsx', { ...home, connected: true, profile: { name: 'Example User', avatar: 'blob:me' }, onSaveName, onSaveAvatar }); t.after(h.close); let tree = h.render();
  assert.match(text(tree), /家这台 · 连着/);
  const avatar = nodes(tree).find(n => n.type?.name === 'EditableAvatar');
  const name = nodes(tree).find(n => n.type?.name === 'EditableName');
  assert.equal(avatar.props.src, 'blob:me'); assert.equal(avatar.props.onSave, onSaveAvatar); assert.equal(avatar.props.disabled, false);
  assert.equal(name.props.name, 'Example User'); assert.equal(name.props.onSave, onSaveName); assert.equal(name.props.disabled, false);
  button(tree, '连接帮助').props.onClick(); tree = h.render(); assert.match(text(tree), /Tailscale/); assert.ok(nodes(tree).some(n => n.type.name === 'MobilePush' && n.props.connected === true));
  const offline = h.render({ ...home, connected: false, unreachable: false, onSaveName, onSaveAvatar });
  assert.match(text(offline), /正在重连/);
  assert.equal(nodes(offline).find(n => n.type?.name === 'EditableAvatar').props.disabled, true);
  assert.equal(nodes(offline).find(n => n.type?.name === 'EditableName').props.disabled, true);
  assert.match(text(h.render({ ...home, unreachable: true })), /连不上/);
});
