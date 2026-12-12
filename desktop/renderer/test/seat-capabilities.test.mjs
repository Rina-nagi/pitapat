import test from 'node:test';
import { mobileSourceFixture } from './mobile-source-fixture.mjs';
import assert from 'node:assert/strict';
import React from 'react';
import vm from 'node:vm';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { randomUUID } from 'node:crypto';
import { controlNodes as nodes, controlReact } from './control-fixture.mjs';
import { overlayFixture } from './overlay-fixture.mjs';
import { overlayDocument } from './overlay-dom-fixture.mjs';
import { brainLabel } from '../src/brainLabel.js';
import { themeEnvironment } from './theme-environment.mjs';
import { viteFileUrlExternal, requireViteFileUrl } from './vite-file-url.mjs';
const require = createRequire(import.meta.url), { buildSync } = require('esbuild'), codes = new Map();
const flush = async () => { for (let i = 0; i < 100; i++) await Promise.resolve(); };
const text = tree => typeof tree === 'string' ? tree : React.Children.toArray(tree?.props?.children).map(text).join('');

function harness(mobile, initialSeat) {
  if (!codes.has(mobile)) {
    const directory = new URL(mobile ? '../mobile/' : '../src/', import.meta.url);
    let source = readFileSync(new URL(mobile ? 'MobileApp.jsx' : 'main.jsx', directory), 'utf8');
    source = mobile ? source.replace('function ConnectedApp(', 'export function ConnectedApp(') : source.replace("createRoot(document.getElementById('root')).render(<DeviceHost Component={App} />);", 'export default App;');
    source += `\nexport { default as MobileAgentControls } from '${mobile ? './' : '../mobile/'}MobileAgentControls.jsx';`;
    codes.set(mobile, buildSync({ stdin: { contents: source, resolveDir: fileURLToPath(directory), loader: 'jsx' }, bundle: true, platform: 'node', format: 'cjs', write: false, external: [viteFileUrlExternal, 'react', 'react-dom', 'react-dom/client', '*sse.js', '*deviceClient.js', '*deviceSource.js'], loader: { '.css': 'empty', '.md': 'text' } }).outputFiles[0].text);
  }
  let seat = initialSeat, frame, cursor = 0, effects = [], overlay;
  const frames = new Map(), overlays = new Map(), intervals = new Set(), calls = [], failures = [];
  const hooks = { ...React, useSyncExternalStore: (_subscribe, read) => read(),
    useState(initial) { const state = frame, i = cursor++; if (!(i in state)) state[i] = typeof initial === 'function' ? initial() : initial; return [state[i], value => state[i] = typeof value === 'function' ? value(state[i]) : value]; },
    useRef(initial) { return frame[cursor++] ||= { current: initial }; },
    useEffect(fn, deps) { const state = frame, i = cursor++, old = state[i]; if (!old || !deps || deps.some((value, index) => value !== old.deps[index])) effects.push(() => { old?.cleanup?.(); state[i] = { deps, cleanup: fn() }; }); },
  };
  hooks.useLayoutEffect = hooks.useEffect;
  const client = { deviceId: 'home', device: () => ({ id: 'home', state: 'ready', kind: mobile ? 'web' : 'local', capabilities: ['agent-commands'] }), revision: () => 0, key: (...parts) => parts.join(':'), subscribe: () => () => {}, dispose() {}, readWindowAvatar: async () => null,
    readProfile: async () => ({ name: 'Fixture', version: 'fixture', avatarRevision: null }),
    connection: async () => ({ baseUrl: 'http://127.0.0.1:41000', token: 'fixture' }),
    async api(route, options) {
      calls.push({ route, options });
      if (route === '/api/agents/status' || route === '/api/agents/status?scope=active') return { one: { transport: 'local', runner: seat.runner, state: 'idle', modelSelection: true, slashCommands: true } };
      if (route.endsWith('/seat')) return seat;
      if (route === '/api/workspaces') return { workspaces: [{ id: 'desk', windows: ['one'] }] };
      if (route.startsWith('/api/orders?')) return [];
      if (route === '/api/meetings') return { meetings: [] };
      if (route === '/api/attachments/limits') return { count: 5, singleBytes: 10485760, totalBytes: 20971520 };
      if (route === '/api/side-windows') return { sides: [], workspaces: [] };
      if (route.startsWith('/api/side-windows?ids=')) return { sides: [] };
      if (route === '/api/browser/owner') return { available: false };
      if (route === '/api/home-group') return { enabled: false };
      if (route.includes('/history')) return { messages: [] };
      if (route.includes('/meeting-requests')) return { requests: [] };
      if (route.split('?')[0].endsWith('/rounds')) return { rounds: [], next: null };
      if (route.endsWith('/todo')) return { items: [] };
      if (route.endsWith('/background-tasks')) return { sessionId: null, updatedAt: null, tasks: [] };
      if (route.endsWith('/sessions')) return { sessions: [] };
      if (route.startsWith('/api/login/models')) return { models: [] };
      if (route === '/api/brain-favorites' && (!options?.method || options.method === 'GET')) return { favorites: [], candidates: [], hidden: 0 };
      failures.push(route); throw Error(route);
    },
  };
  const source = { ...mobileSourceFixture(), devices: () => [client.device()], localBridge: () => undefined };
  const react = new Proxy(controlReact(hooks), { get: (target, key) => overlay ? overlay.react[key] : target[key] });
  const storage = new Map(), module = { exports: {} };
  const context = { ...themeEnvironment, module, exports: module.exports, URL, URLSearchParams, Blob, AbortController, crypto: { randomUUID },
    setTimeout: () => 1, clearTimeout() {}, setInterval: fn => { intervals.add(fn); return fn; }, clearInterval: fn => intervals.delete(fn),
    localStorage: { getItem: key => storage.get(key), setItem: (key, value) => storage.set(key, value) },
    document: overlayDocument(),
    window: { innerWidth: mobile ? 390 : 1400, location: { hash: '', pathname: '/m/', search: '' }, matchMedia: () => ({ matches: true, addEventListener() {}, removeEventListener() {} }), addEventListener() {}, removeEventListener() {} },
    require: requireViteFileUrl(name => name === 'react' ? react : name.endsWith('deviceClient.js') ? { createDeviceClient: () => client } : name.endsWith('deviceSource.js') ? { deviceSource: source } : name.endsWith('sse.js') ? { subscribeSSE(options) { queueMicrotask(() => { options.onState('connected'); options.onEvent({ type: 'connected' }); }); return { close() {} }; } } : require(name)),
  };
  vm.runInNewContext(codes.get(mobile), context);
  const renderComponent = (Component, props, key) => {
    if (!frames.has(key)) frames.set(key, []);
    frame = frames.get(key); cursor = 0; effects = [];
    if (!overlays.has(key)) overlays.set(key, overlayFixture(hooks, fn => effects.push(fn), { document: context.document, window: context.window }));
    overlay = overlays.get(key);
    const tree = overlay.render(Component(props)); effects.forEach(fn => fn()); return tree;
  };
  const root = mobile ? module.exports.ConnectedApp : module.exports.default;
  const render = () => renderComponent(root, mobile ? { source } : { client }, 'root');
  const all = () => nodes(render());
  const find = name => all().find(node => node.type?.name === name);
  return { all, find, calls, failures,
    inspect(node) { return renderComponent(node.type, node.props, node.type.name); },
    controls(agent) { return renderComponent(module.exports.MobileAgentControls, { id: 'one', agent, client, connected: true, actions: [] }, 'phone-controls'); },
    async settle() { for (let i = 0; i < 3; i++) { render(); await flush(); } },
    async open() { await this.settle(); if (mobile) find('MobileWindows').props.onSelect('one', 'home'); else all().find(node => node.props.id === 'one' && node.props.onSelect).props.onSelect(); await this.settle(); },
    async replaceSeat(value) { seat = value; for (const poll of intervals) poll(); await this.settle(); },
    close() { for (const state of frames.values()) for (const slot of state) slot?.cleanup?.(); for (const fixture of overlays.values()) fixture.close(); },
  };
}

const enabled = { modelSelection: true, modelRequired: false, idleShutdown: true, slashCommands: true, liveCommandList: true };
const disabled = { modelSelection: false, modelRequired: true, idleShutdown: false, slashCommands: false, liveCommandList: false };
const seat = (runner, capabilities) => ({ displayName: 'Fixture', runner, modelProvider: 'new-provider', capabilities, model: 'new-model', effort: 'high', idleShutdown: true, pi: { provider: 'old-provider', model: 'old-model' } });

for (const mobile of [false, true]) for (const runner of ['third-brain', 'pi', 'claude']) test(`${mobile ? 'phone' : 'desktop'} ${runner}: explicit false and missing seat capabilities revoke controls without name fallback`, async t => {
  const h = harness(mobile, seat(runner, enabled)); t.after(h.close); await h.open();
  const openSettings = () => mobile ? h.find('MobileWindowMenu').props.onSettings() : h.all().find(node => node.props['aria-label'] === '窗口设置').props.onClick();
  const composer = mobile ? null : h.find('Composer');
  if (composer) {
    assert.equal(composer.props.provider, 'new-provider');
    assert.equal(composer.props.capabilities, enabled);
    assert.equal(typeof composer.props.onSendCommand, 'function');
    const model = nodes(h.inspect(composer)).find(node => node.type?.name === 'ModelControls');
    assert.equal(model.props.capabilities, enabled);
    nodes(h.inspect(model)).find(node => node.props['aria-label'] === '选择模型').props.onClick(); await h.settle();
    assert.ok(nodes(h.inspect(model)).some(node => node.props.className?.split(' ').includes('choice-option') && text(node).startsWith('默认模型')));
    assert.ok(h.calls.some(call => call.route === '/api/login/models?provider=new-provider'));
  }
  if (mobile) h.all().find(node => node.type?.name === 'MobileWindowMenu').props.onToggleTerminal();
  else h.find('BoardSwitch').props.onChange('terminal');
  await h.settle();
  assert.equal(typeof h.find('TerminalBoard').props.onSendCommand, 'function');
  if (mobile) {
    const model = nodes(h.controls(h.find('TerminalBoard').props.agent)).find(node => node.type?.name === 'ModelControls');
    assert.equal(model.props.capabilities, enabled);
    await nodes(h.inspect(model)).find(node => node.props['aria-label'] === '选择模型').props.onClick();
    assert.ok(nodes(h.inspect(model)).some(node => node.props.className?.split(' ').includes('choice-option') && text(node).startsWith('默认模型')));
    assert.ok(h.calls.some(call => call.route === '/api/login/models?provider=new-provider'));
  }
  openSettings(); await h.settle();
  const favoriteCalls = h.calls.filter(call => call.route === '/api/brain-favorites').length;
  assert.equal(favoriteCalls, mobile ? 0 : 1);
  for (const capabilities of [disabled, undefined]) {
    const value = seat(runner, capabilities);
    if (!capabilities) { delete value.capabilities; delete value.modelProvider; }
    await h.replaceSeat(value);
    const board = h.find('TerminalBoard');
    assert.equal(board.props.onSendCommand, undefined);
    assert.equal(board.props.agent.capabilities, capabilities);
    assert.equal(board.props.agent.provider, capabilities ? 'new-provider' : '');
    const controls = mobile ? h.controls(board.props.agent) : h.inspect({ ...composer, props: { ...composer.props, capabilities } });
    const model = nodes(controls).find(node => node.type?.name === 'ModelControls');
    assert.equal(mobile ? Boolean(model) : h.inspect(model) !== null, false);
    const settings = h.find('WindowSettings');
    assert.equal(settings.props.capabilities, capabilities);
    assert.equal(nodes(h.inspect(settings)).some(node => node.props['aria-labelledby'] === 'idle-shutdown-label'), false);
    if (!capabilities) assert.match(text(h.inspect(settings)), /—/);
    assert.equal(h.calls.filter(call => call.route === '/api/brain-favorites').length, favoriteCalls);
  }
  assert.deepEqual(h.failures, []);
});

test('third-brain label uses provider names and effort, default model needs both explicit capability and ready null model', () => {
  assert.equal(brainLabel({ runner: 'third-brain', provider: 'custom', model: 'model', effort: 'high' }, [{ id: 'custom', name: 'Custom' }]), 'Custom · model · high');
  assert.equal(brainLabel({ runner: 'third-brain', provider: 'custom', model: null, modelRequired: false, launchReady: true }), 'custom · 默认模型');
  assert.equal(brainLabel({ runner: 'third-brain', provider: 'custom', model: null, launchReady: true }), 'custom · —');
  assert.equal(brainLabel({ runner: 'claude', provider: 'claude', model: null }), 'Claude · —');
});
