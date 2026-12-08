import test from 'node:test';
import assert from 'node:assert/strict';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { readFileSync } from 'node:fs';
import { createDeviceSource } from '../src/deviceSource.js';
import { createTerminalStore, DEVICE_TERMINAL_OWNER } from '../src/terminalState.js';
import { connectionProgress, deviceConnection } from '../src/deviceConnection.js';
import { load, mounted, nodes, text, flush } from './board-test-harness.mjs';

const remote = { id: 'R', kind: 'ssh', name: '小服务器', state: 'backend_down', reason: 'no_backend', install: { kind: 'none', offer: 'install', appVersion: '0.3.0', version: null, reason: null, linger: true, lingerCommand: null, progress: null, result: null } };
const bridge = { installBackend: async () => ({ ok: true }), upgradeBackend: async () => ({ ok: true }) };
const Install = load('RemoteBackendInstall.jsx');
const render = (install, extra = {}) => renderToStaticMarkup(React.createElement(Install, { device: { ...remote, install: { ...remote.install, ...install } }, bridge, ...extra }));

test('remote bridge passes both plain refusals unchanged, binds the device, and unsubscribes its byte events', async t => {
  const listeners = new Set(), calls = [], refusal = { ok: false, reason: '原样拒绝，不能换成设备操作失败。' };
  const source = createDeviceSource({ listDevices: async () => ({ ok: true, value: [remote] }),
    installBackend: async id => { calls.push(['install', id]); return refusal; },
    upgradeBackend: async id => { calls.push(['upgrade', id]); return refusal; },
    onInstallProgress(fn) { listeners.add(fn); return () => listeners.delete(fn); },
  });
  t.after(source.dispose); await source.ready;
  const scoped = source.localBridge('R');
  assert.equal(await scoped.installBackend(), refusal); assert.equal(await scoped.upgradeBackend(), refusal);
  assert.deepEqual(calls, [['install', 'R'], ['upgrade', 'R']]);
  const received = [], unsubscribe = scoped.onInstallProgress(event => received.push(event));
  for (const deviceId of ['S', 'R']) for (const fn of listeners) fn({ deviceId, step: 'send', bytes: 12, total: 24 });
  assert.deepEqual(received, [{ deviceId: 'R', step: 'send', bytes: 12, total: 24 }]);
  unsubscribe(); assert.equal(listeners.size, 0);
});

for (const [install, yes, no] of [
  [{ offer: 'install' }, '替我装上', /升级到|先更新 App/],
  [{ kind: 'app', offer: 'upgrade', version: '0.2.0' }, '升级到 0.3.0', /替我装上|先更新 App/],
  [{ kind: 'app', offer: 'update_app', version: '0.4.0' }, '先更新 App', /替我装上|升级到/],
  [{ kind: 'self', offer: null, reason: '后台是你自己装的，App 不会改动它。' }, '后台是你自己装的，App 不会改动它。', /<button/],
  [{ kind: 'unknown', offer: null, reason: '暂时读不到这台设备的安装状态。' }, '暂时读不到这台设备的安装状态。', /<button|正在看/],
  [{ kind: 'unsupported', offer: null, reason: '这台装不了，原话保留。' }, '这台装不了，原话保留。', /<button/],
]) test(`authoritative offer ${install.offer}/${install.kind || 'none'} has only its own action`, () => {
  const html = render(install); assert.ok(html.includes(yes)); assert.doesNotMatch(html, no);
});

test('mobile, absent install and a bridge without installer hide the whole section', () => {
  assert.match(render({}), /装后台/);
  for (const extra of [{ mobileView: 'device' }, { device: { ...remote, install: null } }, { device: { id: 'local', kind: 'local' } }, { bridge: {} }]) assert.equal(render({}, extra), '');
});

test('no_backend points to installation only when that device offers install', () => {
  assert.match(deviceConnection(remote).extra, /点「替我装上」/);
  for (const offer of ['upgrade', 'update_app', null]) assert.equal(deviceConnection({ ...remote, install: { ...remote.install, offer } }).extra, '那台上还没有 Pitapat 的后台，或者它没在跑。在那台上起好再点「再试一次」。');
});

test('installation keeps onboarding and add-dialog connection steps waiting without their old retry action', async t => {
  const installing = { ...remote, install: { ...remote.install, progress: { step: 'send' } } };
  assert.equal(connectionProgress(remote)[1].state, 'failed');
  assert.deepEqual(connectionProgress(installing).map(step => step.state), ['done', 'waiting', 'waiting', 'waiting']);
  assert.deepEqual(connectionProgress({ ...installing, state: 'ready', reason: null }).map(step => step.state), ['done', 'done', 'done', 'done']);
  const source = { devices: () => [remote], add: async () => remote };
  const guide = mounted('OnboardingDevice.jsx', { devices: [remote], source }); t.after(guide.close);
  await nodes(guide.render()).find(node => node.type === 'button' && text(node) === '小服务器 · 未连接').props.onClick(); await flush();
  const hasRetryStatus = tree => nodes(tree).some(node => node.type?.name === 'DeviceConnectionStatus');
  assert.equal(hasRetryStatus(guide.render()), true);
  assert.equal(hasRetryStatus(guide.render({ devices: [installing] })), false);
  const dialog = mounted('AddDeviceDialog.jsx', { devices: [remote], source }); t.after(dialog.close);
  nodes(dialog.render()).find(node => node.props['aria-label'] === '设备地址').props.onChange({ target: { value: 'synthetic' } });
  await nodes(dialog.render()).find(node => node.type === 'form').props.onSubmit({ preventDefault() {} });
  assert.equal(hasRetryStatus(dialog.render()), true);
  assert.equal(hasRetryStatus(dialog.render({ devices: [installing] })), false);
});

test('byte display uses the active device and step, then stops its subscription on change and unmount', t => {
  const listeners = new Set(), progressBridge = { onInstallProgress(fn) { listeners.add(fn); return () => listeners.delete(fn); } };
  const h = mounted('RemoteInstallProgress.jsx', { deviceId: 'R', bridge: progressBridge, step: 'send' }); t.after(h.close);
  h.render();
  const emit = event => { for (const fn of listeners) fn(event); };
  emit({ deviceId: 'R', step: 'send', bytes: 25 * 1024 ** 2, total: 53 * 1024 ** 2 });
  assert.match(text(h.render()), /已送 25 MB \/ 共 53 MB/);
  emit({ deviceId: 'S', step: 'send', bytes: 51 * 1024 ** 2, total: 53 * 1024 ** 2 });
  emit({ deviceId: 'R', step: 'fetch', bytes: 49 * 1024 ** 2, total: 53 * 1024 ** 2 });
  assert.match(text(h.render()), /已送 25 MB \/ 共 53 MB/);
  h.render({ deviceId: 'S' }); assert.equal(listeners.size, 1);
  emit({ deviceId: 'S', step: 'send', bytes: 26 * 1024 ** 2, total: 53 * 1024 ** 2 });
  assert.match(text(h.render()), /已送 26 MB/);
  h.close(); assert.equal(listeners.size, 0);
});

for (const [step, name] of Object.entries({ inspect: '看那台', fetch: '下包', send: '送包', unpack: '解包', start: '起', verify: '核对', rollback: '换回', cleanup: '删旧版' })) test(`snapshot progress ${step} survives a fresh mount and has no installer action`, () => {
  const html = render({ progress: { step } });
  assert.ok(html.includes(`正在${name}…`)); assert.doesNotMatch(html, />替我装上<|>升级到|取消/);
});

test('upgrade waits for the target roster, then lists busy and starting but not idle', async t => {
  let finish;
  const calls = [], h = mounted('UpgradeBackendDialog.jsx', { device: remote, client: { api(route) { calls.push(route); return new Promise(resolve => { finish = resolve; }); } } }); t.after(h.close);
  const upgrade = tree => nodes(tree).find(node => node.type === 'button' && text(node) === '升级到 0.3.0');
  assert.equal(upgrade(h.render()).props.disabled, true); await flush();
  assert.match(text(h.render()), /正在读那台正在干活的小机/);
  assert.doesNotMatch(text(h.render()), /现在没有正在干活的小机/);
  finish({ a: { transport: 'local', state: 'busy', displayName: '忙的' }, b: { transport: 'local', state: 'starting', displayName: '刚起的' }, c: { transport: 'local', state: 'idle', displayName: '闲的' } }); await flush();
  assert.match(text(h.render()), /忙的/); assert.match(text(h.render()), /刚起的/); assert.doesNotMatch(text(h.render()), /闲的/);
  assert.equal(upgrade(h.render()).props.disabled, false);
  assert.deepEqual(calls, ['/api/agents/status']);
});

for (const fails of [false, true]) test(`upgrade ${fails ? 'read failure stays blocked' : 'verified empty roster permits confirmation'}`, async t => {
  const h = mounted('UpgradeBackendDialog.jsx', { device: remote, client: { async api() { if (fails) throw Error('target roster unavailable'); return {}; } } }); t.after(h.close);
  const upgrade = tree => nodes(tree).find(node => node.type === 'button' && text(node) === '升级到 0.3.0');
  assert.equal(upgrade(h.render()).props.disabled, true); await flush();
  assert.equal(upgrade(h.render()).props.disabled, fails);
  assert.equal(text(h.render()).includes('现在没有正在干活的小机'), !fails);
  assert.equal(text(h.render()).includes('读不到那台正在干活的小机'), fails);
});

test('main device terminal callback writes the exact linger command once and ordinary terminal writes nothing', async t => {
  const main = readFileSync(new URL('../src/main.jsx', import.meta.url), 'utf8');
  const body = main.match(/const openDeviceTerminal = (command => \{[^]*?\n  \});/)[1];
  const writes = [], device = { ...remote, state: 'backend_down' };
  const store = createTerminalStore({ async openTerminal() { return { id: 'remote-pty' }; }, async writeTerminal(id, data) { writes.push([id, data]); }, async closeTerminal() {} }, () => device); t.after(store.dispose);
  const prefill = main.match(/const prefillDeviceTerminal = (command => [^\n]+);/)[1];
  const client = { device: () => device };
  const prefillDeviceTerminal = new Function('client', 'terminals', 'DEVICE_TERMINAL_OWNER', `return (${prefill})`)(client, store, DEVICE_TERMINAL_OWNER);
  const open = new Function('client', 'terminals', 'deviceTerminalOffline', 'prefillDeviceTerminal', 'DEVICE_TERMINAL_OWNER', `return (${body})`)(client, store, () => false, prefillDeviceTerminal, DEVICE_TERMINAL_OWNER);
  const attach = async () => { const tab = store.tabs.get(store.windows.get(DEVICE_TERMINAL_OWNER).selected); await store.attach(tab.key, { enable() {}, disable() {} }, 80, 24); };
  open(); await attach(); assert.deepEqual(writes, []);
  const command = "sudo loginctl enable-linger 'server-user'";
  open(command); await attach(); assert.deepEqual(writes, [['remote-pty', command]]);
  assert.equal(writes[0][1].includes('\n'), false);
});

test('all three update-App actions use device navigation and the add dialog closes before routing', async t => {
  const main = readFileSync(new URL('../src/main.jsx', import.meta.url), 'utf8');
  const view = main.match(/\n    setView\((section === 'settings'[^\n]+)\);/)[1];
  assert.equal(new Function('section', `return (${view});`)('settings'), 'settings');
  const callback = main.match(/onOpenSettings=\{(\(\) => onSelectDevice\(deviceId, 'settings'\))\}/)[1];
  const pageCalls = [];
  new Function('onSelectDevice', 'deviceId', `return (${callback});`)((...args) => pageCalls.push(args), 'R')();
  assert.deepEqual(pageCalls, [['R', 'settings']]);
  const calls = [], source = { devices: () => [remote], add: async () => remote };
  const guide = mounted('OnboardingDevice.jsx', { devices: [remote], source, onSelectDevice: (...args) => calls.push(args) }); t.after(guide.close);
  await nodes(guide.render()).find(node => node.type === 'button' && text(node) === '小服务器 · 未连接').props.onClick(); await flush();
  nodes(guide.render()).find(node => node.type?.name === 'RemoteBackendInstall').props.onOpenSettings();
  assert.deepEqual(calls, [['R', 'settings']]);
  const dialogCalls = [], dialogDevices = [remote], dialog = mounted('AddDeviceDialog.jsx', { devices: dialogDevices, source, onClose: () => dialogCalls.push('close'), onSelect: (...args) => dialogCalls.push(args) }); t.after(dialog.close);
  nodes(dialog.render()).find(node => node.props['aria-label'] === '设备地址').props.onChange({ target: { value: 'synthetic' } });
  await nodes(dialog.render()).find(node => node.type === 'form').props.onSubmit({ preventDefault() {} });
  nodes(dialog.render()).find(node => node.type?.name === 'RemoteBackendInstall').props.onOpenSettings();
  assert.deepEqual(dialogCalls, ['close', ['R', 'settings']]);
  dialogDevices.length = 0;
  assert.doesNotThrow(() => dialog.render());
});
