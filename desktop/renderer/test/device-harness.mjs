import React from 'react';
import { controlNodes, controlReact } from './control-fixture.mjs';
import { controlComponents } from './control-scope.mjs';
import { createDeviceSource } from '../src/deviceSource.js';
import { deviceBackendData, deviceBackendReply, deviceStreamOpening } from './device-backend-fixture.mjs';
import vm from 'node:vm';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { randomUUID } from 'node:crypto';
import { themeEnvironment } from './theme-environment.mjs';
const require = createRequire(import.meta.url), { build } = require('esbuild');
let compiled;
export const flush = async () => { for (let i = 0; i < 80; i++) await Promise.resolve(); };
export const nodes = controlNodes;

export async function deviceHarness({ localAndRemote = false, controlledSelection = true, initialStates = {}, sideWindows = {}, names = {}, statuses = {}, userNotifications = {}, terminalBridge = {} } = {}) {
  compiled ||= build({ entryPoints: [fileURLToPath(new URL('../src/main.jsx', import.meta.url))], bundle: true, platform: 'node', format: 'cjs', write: false, external: ['react'], loader: { '.md': 'text' }, plugins: [{ name: 'device-boundaries', setup(builder) {
    builder.onResolve({ filter: /^react-dom\/client$/ }, () => ({ path: 'root', namespace: 'fake' }));
    builder.onResolve({ filter: /^react-dom$/ }, () => ({ path: 'portal', namespace: 'fake' }));
    builder.onResolve({ filter: /^\.\/deviceSource\.js$/ }, () => ({ path: 'source', namespace: 'fake' }));
    builder.onResolve({ filter: /^\.\/sse\.js$/ }, () => ({ path: 'stream', namespace: 'fake' }));
    builder.onResolve({ filter: /\.css$/ }, () => ({ path: 'style', namespace: 'fake' }));
    builder.onLoad({ filter: /.*/, namespace: 'fake' }, ({ path }) => ({ contents: {
      root: 'export const createRoot=()=>({render(value){globalThis.rootElement=value}});',
      portal: 'import React from "react"; export const createPortal=(children,target,key)=>React.createElement("fixture-portal",{target,key},children);',
      source: 'export const deviceSource=globalThis.fixtureSource;',
      stream: 'export const subscribeSSE=options=>globalThis.fixtureStream(options);', style: '',
    }[path], loader: 'js' }));
  } }] }).then(result => result.outputFiles[0].text);
  let devices = ['A', 'B'].map(id => ({ id, name: id, kind: 'ssh', state: initialStates[id] || 'ready', enabled: initialStates[id] !== 'disabled', capabilities: ['login', 'agent-live-feed'] }));
  const listeners = new Set(), requests = [], connections = [], streams = new Map(), sequences = new Map(), closed = [], data = deviceBackendData(['A', 'B'], sideWindows);
  if (localAndRemote) devices[0] = { ...devices[0], kind: 'local' };
  const bridgeCalls = [], copied = [], notifications = [];
  let rosterEvent;
  const fixtureBridge = {
    ...Object.fromEntries(['importConversation', 'installKimiCu', 'navigateBrowser', 'pickLoginDirectory', 'getProfile', 'setProfileName', 'setProfileAvatar', 'clearProfileAvatar'].map(name => [name, (...args) => { bridgeCalls.push([name, ...args]); }])),
    openTerminal: async (...args) => { bridgeCalls.push(['openTerminal', ...args]); return { ok: true, value: undefined }; },
    openDeviceLoginLink: async (...args) => bridgeCalls.push(['openDeviceLoginLink', ...args]),
    getProfile: async () => ({ name: 'Home', avatar: null }),
    onTerminalEvent: () => () => {},
    ...terminalBridge,
    async retryDevice(id) { bridgeCalls.push(['retryDevice', id]); return { ok: true, value: undefined }; },
    async setDeviceEnabled(id, enabled) { bridgeCalls.push(['setDeviceEnabled', id, enabled]); devices = devices.map(device => device.id === id ? { ...device, enabled, state: enabled ? 'ready' : 'disabled' } : device); publish(); return { ok: true, value: undefined }; },
    listDevices: async () => ({ ok: true, value: devices }),
    onDevicesEvent(fn) { rosterEvent = fn; return () => {}; },
    onOpenVoiceSettings: () => () => {},
    async connection(id) { connections.push(id); return { ok: true, value: { baseUrl: `http://127.0.0.1:${id === 'A' ? 41001 : 41002}`, token: `fixture-${id}` } }; },
  };
  const source = localAndRemote ? createDeviceSource(fixtureBridge) : {
    devices: () => devices,
    subscribe(fn) { listeners.add(fn); return () => listeners.delete(fn); },
    async connection(id) { connections.push(id); return { baseUrl: `http://127.0.0.1:${id === 'A' ? 41001 : 41002}`, token: `fixture-${id}` }; },
    localBridge: () => undefined,
  };
  if (source.ready) await source.ready;
  const publish = () => { if (rosterEvent) rosterEvent(devices); else [...listeners].forEach(fn => fn()); };
  const idFor = url => new URL(url).port === '41001' ? 'A' : 'B';
  const states = new Map(); let current;
  const hooks = { ...React, useSyncExternalStore: (_subscribe, read) => read(),
    useState(initial) { const state = current, index = state.cursor++; if (!(index in state.slots)) state.slots[index] = typeof initial === 'function' ? initial() : initial; return [state.slots[index], value => { state.slots[index] = typeof value === 'function' ? value(state.slots[index]) : value; }]; },
    useRef(initial) { const state = current, index = state.cursor++; return state.slots[index] ||= { current: initial }; },
    useCallback(fn, deps) { const state = current, index = state.cursor++, prior = state.slots[index]; if (!prior || deps.some((value, i) => value !== prior.deps[i])) state.slots[index] = { deps, fn }; return state.slots[index].fn; },
    useEffect(fn, deps) { const state = current, index = state.cursor++, prior = state.slots[index]; if (!prior || deps.some((value, i) => value !== prior.deps[i])) state.effects.push(() => { prior?.cleanup?.(); state.slots[index] = { deps, cleanup: fn() }; }); },
  };
  hooks.useLayoutEffect = hooks.useEffect;
  const context = { ...themeEnvironment, module: { exports: {} }, exports: {}, fixtureSource: source, URL, crypto: { randomUUID }, Blob, AbortController,
    Notification: function Notification(title, options) { const value = { title, ...options, close() { value.closed = true; } }; notifications.push(value); return value; },
    navigator: { clipboard: { writeText: async value => copied.push(value) } },
    document: { getElementById() {}, createElement: tagName => ({ tagName }) }, window: { innerWidth: 1400, focus() { bridgeCalls.push(['focus']); }, matchMedia: () => ({ matches: false, addEventListener() {}, removeEventListener() {} }) },
    require: name => name === 'react' ? controlReact(hooks) : require(name),
    setInterval: () => 1, clearInterval() {}, setTimeout: () => 1, clearTimeout() {},
    fixtureStream(options) {
      let key, cancelled = false;
      const route = typeof options.route === 'function' ? options.route() : options.route;
      options.getConnection().then(config => {
        if (cancelled) return;
        const opening = deviceStreamOpening(idFor(config.baseUrl), route);
        key = `${idFor(config.baseUrl)}:${route.split('?')[0]}`;
        streams.set(key, options); sequences.set(key, 0); options.onState('connected');
        for (const event of opening) options.onEvent(event);
      });
      return { close() { cancelled = true; if (key && streams.get(key) === options) { closed.push(key); streams.delete(key); } } };
    },
    async fetch(url, options) {
      const id = idFor(url), { pathname: route, search } = new URL(url);
      requests.push({ id, route, options });
      return deviceBackendReply({ id, route, search, options, state: data.get(id), localAndRemote, names, statuses, userNotifications });
    },
  };
  vm.runInNewContext(await compiled, context);
  const invoke = (id, Component, props) => {
    let state = states.get(id); if (!state) { state = { slots: [] }; states.set(id, state); }
    current = state; state.cursor = 0; state.effects = [];
    const tree = Component(props); state.effects.forEach(effect => effect()); return tree;
  };
  let activeDeviceId = controlledSelection ? 'A' : undefined, trees = new Map();
  const render = () => {
    const root = context.rootElement;
    const children = invoke('host', root.type, { ...root.props, activeDeviceId });
    trees = new Map(children.map(child => [child.props.client.deviceId, invoke(child.props.client.deviceId, child.type, child.props)]));
  };
  render(); await flush(); render();
  return { requests, connections, streams, closed, source, copied, bridgeCalls, notifications,
    nodes(id) { render(); return nodes(trees.get(id)); },
    sidebarNodes() {
      render();
      const all = [...trees.values()].flatMap(nodes), portals = new Map(all.filter(node => node.type === 'fixture-portal').map(node => [node.props.target, node.props.children]));
      const project = tree => !tree || typeof tree !== 'object' ? [] : controlComponents.some(entry => entry.name === tree.type?.name) ? project(controlNodes(tree)[0]) : tree.type?.name === 'SidebarSlot' ? project(portals.get(tree.props.target)) : tree.type?.name === 'DeviceSidebarSection' ? project(tree.type(tree.props)) : [tree, ...React.Children.toArray(tree.props?.children).flatMap(project)];
      return [...trees.values()].filter(tree => !tree.props.hidden).flatMap(nodes).filter(node => node.type === 'aside' && node.props.className === 'sidebar').flatMap(project);
    },
    select(id) { activeDeviceId = id; render(); },
    async choose(id) { render(); nodes(trees.get(id)).find(node => node.props.id === 'x' && node.props.onSelect).props.onSelect(); render(); await flush(); render(); await flush(); },
    event(id, event) {
      const state = data.get(id);
      if (event.type === 'approval') state.approvals = [...state.approvals.filter(value => value.requestId !== event.requestId), event];
      if (event.type === 'approval:resolved') state.approvals = state.approvals.filter(value => value.requestId !== event.requestId);
      const key = `${id}:/api/agents/events`, sequence = (sequences.get(key) || 0) + 1; sequences.set(key, sequence);
      streams.get(key).onEvent({ ...event, windowId: 'x', seq: sequence }, String(sequence));
    },
    async state(id, state) { devices = devices.map(device => device.id === id ? { ...device, state } : device); publish(); await flush(); render(); },
    async roster(values) { devices = values; publish(); await flush(); render(); },
    close() { for (const state of [...states.values()].reverse()) for (const slot of state.slots) slot?.cleanup?.(); source.dispose?.(); },
  };
}
