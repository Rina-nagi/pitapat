import test from 'node:test';
import { localClient } from './device-fixture.mjs';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';
import React from 'react';
import { controlNodes, controlReact } from './control-fixture.mjs';
import { mounted } from './board-test-harness.mjs';
import { themeEnvironment } from './theme-environment.mjs';
const require = createRequire(import.meta.url);
const { build } = require('esbuild');

// Mounts the real main.jsx against a scripted crew: Composer props are production wiring.
async function appHarness(crewOverrides = {}, bridge = { navigateBrowser() {}, startLogin() {}, importConversation() {} }) {
  const gates = [];
  const crew = {
    meetingUpdates: { connection: 0, ids: {} },
    agents: { one: { state: 'idle', transport: 'local', runner: 'claude', capabilities: { slashCommands: true, liveCommandList: false } } },
    workspaces: [{ id: 'desk', windows: ['one'] }],
    avatars: {}, rooms: {}, group: [], orders: [], quotas: {}, sessions: {}, transport: 'ready',
    groupPaging: { older: null, reading: false, failed: false, unsupported: false, epoch: 0 },
    send: (...args) => new Promise(resolve => gates.push(['send', args, resolve])),
    sendCommand: (...args) => new Promise(resolve => gates.push(['sendCommand', args, resolve])),
    listCommands: async () => ({ known: true, commands: [{ name: 'usage', execution: 'local' }] }),
    ...crewOverrides,
  };
  const code = (await build({ entryPoints: [fileURLToPath(new URL('../src/main.jsx', import.meta.url))], bundle: true, platform: 'node', format: 'cjs', write: false, external: ['react', 'react-dom'], loader: { '.md': 'text' }, plugins: [{ name: 'boundaries', setup(build) {
    build.onResolve({ filter: /^react-dom\/client$/ }, () => ({ path: 'root', namespace: 'fake' }));
    build.onResolve({ filter: /^\.\/useCrew\.js$/ }, () => ({ path: 'crew', namespace: 'fake' }));
    build.onResolve({ filter: /\.css$/ }, () => ({ path: 'css', namespace: 'fake' }));
    build.onLoad({ filter: /.*/, namespace: 'fake' }, ({ path }) => ({ contents: path === 'root' ? 'export const createRoot = () => ({ render(value) { globalThis.app = value; } });' : path === 'crew' ? 'export default (...args) => { globalThis.crewCall = args; return globalThis.crew; };' : '', loader: 'js' }));
  } }] })).outputFiles[0].text;
  const slots = [], cleanup = []; let cursor = 0, effects = [];
  const effect = (fn, deps) => { const at = cursor++; if (!slots[at] || deps.some((dep, i) => !Object.is(dep, slots[at][i]))) { slots[at] = deps; effects.push(() => { cleanup[at]?.(); cleanup[at] = fn(); }); } };
  const hooks = { ...React, useSyncExternalStore: (_subscribe, read) => read(), useEffect: effect, useLayoutEffect: effect, useRef(value) { const at = cursor++; return slots[at] ||= { current: value }; }, useState(value) { const at = cursor++; if (!(at in slots)) slots[at] = typeof value === 'function' ? value() : value; return [slots[at], value => { slots[at] = typeof value === 'function' ? value(slots[at]) : value; }]; } };
  let sequence = 0;
  const context = { ...themeEnvironment, AbortController, localStorage: { getItem() { return null; }, setItem() {} }, setTimeout, clearTimeout, window: { mousecrew: bridge, matchMedia: () => ({ matches: false, addEventListener() {}, removeEventListener() {} }) }, crypto: { randomUUID: () => `file-${++sequence}` }, crew, document: { getElementById() {} }, module: { exports: {} }, exports: {}, require: name => name === 'react' ? controlReact(hooks) : require(name) };
  vm.runInNewContext(code, context);
  const client = { ...localClient(bridge), api: async route => { if (route === '/api/meetings') return { meetings: [] }; assert.equal(route, '/api/home-group'); return { enabled: false, members: [], messages: [] }; } };
  let active = true, appProps = {};
  const render = () => { cursor = 0; effects = []; const tree = context.app.props.Component({ client, active, ...appProps }); effects.forEach(fn => fn()); return tree; };
  const all = controlNodes;
  const choose = id => all(render()).find(n => n.props.id === id && n.props.onSelect).props.onSelect();
  choose('one');
  return {
    gates, crew, client,
    nodes: () => all(render()),
    composer: () => all(render()).find(n => n.props.onAddFiles).props,
    choose,
    setDevice(device) { client.device = () => device; },
    setActive(value) { active = value; },
    showSettings(props) { appProps = props; all(render()).find(node => node.type?.name === 'DesktopSidebar').props.onView('settings'); return all(render()).find(node => node.type?.name === 'GlobalSettingsPage').props; },
    crewWindow() { render(); return context.crewCall[1]; },
    close: () => cleanup.forEach(fn => fn?.()),
  };
}

test('terminal board receives the same command/abort callbacks and device-scoped shell endpoints', async () => {
  const calls = [];
  const h = await appHarness({ sendShell: async (...args) => { calls.push(['shell', ...args]); return { ok: true }; }, abortShell: async id => calls.push(['stop-shell', id]), abort: id => calls.push(['stop-model', id]) });
  h.nodes().find(node => node.type?.name === 'BoardSwitch').props.onChange('terminal');
  const board = () => h.nodes().find(node => node.type?.name === 'TerminalBoard').props;
  assert.equal(board().shellSupported, false);
  h.setDevice({ id: 'local', kind: 'local', state: 'ready', capabilities: ['agent-shell'] });
  assert.equal(board().shellSupported, true);
  await board().onSendShell('!printf exact'); await board().onAbortShell(); board().onAbort();
  assert.deepEqual(calls, [['shell', 'one', 'printf exact'], ['stop-shell', 'one'], ['stop-model', 'one']]);
  board().onChange('/usage'); const sent = board().onSendCommand('/usage');
  const [name, args, resolve] = h.gates.shift(); assert.equal(name, 'sendCommand'); assert.deepEqual(args, ['one', '/usage']);
  resolve({ ok: true }); await sent; assert.equal(board().value, '');
  h.close();
});

for (const [name, switchToChat, rewrite, accepted, expected] of [
  ['clears original draft on the open board', false, false, true, ''],
  ['keeps rejected draft and error on the open board', false, false, false, '! fixture'],
  ['clears original draft after switching back to chat', true, false, true, ''],
  ['preserves rewritten draft after switching back to chat', true, true, true, 'new chat draft'],
]) test(`shell receipt ${name}`, async t => {
  let resolve; const calls = [];
  const h = await appHarness({ sendShell: (...args) => { calls.push(args); return new Promise(done => { resolve = done; }); } });
  t.after(h.close);
  h.setDevice({ id: 'local', kind: 'local', state: 'ready', capabilities: ['agent-shell'] });
  const switchBoard = mode => h.nodes().find(node => node.type?.name === 'BoardSwitch').props.onChange(mode);
  switchBoard('terminal'); h.composer().onChange('! fixture');
  const board = mounted('TerminalBoard.jsx', h.composer());
  const submit = board.all('form').find(node => node.props.className?.startsWith('board-composer')).props.onSubmit;
  const pending = submit({ preventDefault() {} }); await submit({ preventDefault() {} });
  assert.deepEqual(calls, [['one', ' fixture']]);
  if (switchToChat) { switchBoard('conversation'); board.close(); }
  assert.equal(h.composer().value, '! fixture');
  if (rewrite) h.composer().onChange('new chat draft');
  resolve(accepted ? { ok: true } : { ok: false, error: 'shell fixture rejected' }); await pending;
  assert.equal(h.composer().value, expected);
  if (!switchToChat) {
    const nodes = controlNodes(board.render(h.composer()));
    assert.equal(nodes.find(node => node.type === 'textarea').props.value, expected);
    assert.equal(nodes.some(node => node.props.role === 'alert' && React.Children.toArray(node.props.children).join('').includes('shell fixture rejected')), !accepted);
    board.close();
  }
});

test('the production wiring hands command props to local Claude and Pi windows only', async () => {
  const claude = await appHarness();
  assert.equal(typeof claude.composer().onSendCommand, 'function');
  assert.equal(typeof claude.composer().onListCommands, 'function');
  assert.equal(claude.composer().commandsSupported, true, 'the local backend always has it');
  claude.close();

  const pi = await appHarness({ agents: { one: { state: 'idle', transport: 'local', runner: 'pi', provider: 'deepseek', capabilities: { slashCommands: true, liveCommandList: true } } } });
  assert.equal(typeof pi.composer().onSendCommand, 'function');
  pi.close();

  const exec = await appHarness({ agents: { one: { state: 'idle', transport: 'local', runner: 'exec' } } });
  assert.equal(exec.composer().onSendCommand, undefined, 'other runners get no command path');
  exec.close();
});

test('the group composer never grows a command button', async () => {
  const h = await appHarness();
  h.nodes().find(node => node.type === 'button' && React.Children.toArray(node.props.children)[0] === 'group').props.onClick();
  h.nodes().find(node => node.type === 'button' && node.props.className?.split(' ').includes('session')).props.onClick();
  assert.equal(h.composer().onSendCommand, undefined);
  assert.ok(h.composer().mentionAgents, 'the group keeps its mention picker instead');
  h.close();
});

test('a remote backend without the capability greys the button; with it, the button works', async () => {
  const h = await appHarness();
  h.setDevice({ id: 'remote', kind: 'ssh', state: 'ready', capabilities: ['login'] });
  assert.equal(h.composer().commandsSupported, false);
  h.setDevice({ id: 'remote', kind: 'ssh', state: 'ready', capabilities: ['login', 'agent-commands'] });
  assert.equal(h.composer().commandsSupported, true);
  h.close();
});

test('onListCommands asks the crew for this window; sent drafts clear only on acceptance', async () => {
  const asked = [];
  const h = await appHarness({
    listCommands: async id => { asked.push(id); return { known: true, commands: [] }; },
  });
  await h.composer().onListCommands();
  assert.deepEqual(asked, ['one']);

  h.composer().onChange('/usage');
  assert.equal(h.composer().value, '/usage');
  const rejected = h.composer().onSendCommand('/usage');
  h.gates.shift()[2]({ ok: false, status: 409, error: '/usage is unavailable in this shell' });
  assert.deepEqual(await rejected, { ok: false, status: 409, error: '/usage is unavailable in this shell' });
  assert.equal(h.composer().value, '/usage', 'a rejected command keeps the draft');

  const accepted = h.composer().onSendCommand('/usage');
  const [name, args, resolve] = h.gates.shift();
  assert.equal(name, 'sendCommand');
  assert.deepEqual(args, ['one', '/usage']);
  resolve({ ok: true });
  assert.deepEqual(await accepted, { ok: true });
  assert.equal(h.composer().value, '', 'an accepted command clears the draft');
  h.close();
});

test('全局设置选中远端时仍透本机client，关联按钮复用外壳的同一出码框', async t => {
  const h = await appHarness(); t.after(h.close);
  const local = { id: 'local', kind: 'local', state: 'ready' }, remote = { id: 'remote', kind: 'ssh', state: 'ready' };
  const localClient = { deviceId: 'local', bridge: { createDeviceLinkCode() {} }, api() {} };
  h.setDevice(remote);
  const settings = h.showSettings({ devices: [local, remote], deviceClient: id => id === 'local' ? localClient : h.client });
  assert.equal(settings.localClient, localClient);
  assert.equal(settings.bridge, localClient.bridge);
  settings.onLink(true);
  const dialog = h.nodes().find(node => node.type?.name === 'DeviceLinkCodeDialog');
  assert.equal(dialog.props.bridge, localClient.bridge);
  dialog.props.onClose();
  assert.equal(h.nodes().some(node => node.type?.name === 'DeviceLinkCodeDialog'), false);
});

test('a device App that is not the visible one never hands its window to useCrew', async () => {
  const h = await appHarness();
  h.choose('one');
  assert.equal(h.crewWindow(), 'one', 'the visible device works the window it shows');
  h.setActive(false);
  assert.equal(h.crewWindow(), null, 'switching to another device stops this one looking');
  h.setActive(true);
  assert.equal(h.crewWindow(), 'one', 'coming back resumes the window it still shows');
  h.close();
});
