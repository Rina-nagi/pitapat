import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { readFileSync } from 'node:fs';
import React from 'react';
import { act, all, button, click, failOnConsoleErrors, load, mount, settle, settled } from './dom-harness.mjs';
import { appHarness } from './app-harness.mjs';
import { createDeviceSource } from '../src/deviceSource.js';
import { createTerminalStore, DEVICE_TERMINAL_OWNER, deviceTerminalOffline, terminalOffline } from '../src/terminalState.js';

failOnConsoleErrors();
const DevicePage = load('DevicePage.jsx'), BackendRecovery = load('BackendRecovery.jsx'), RestartBackendDialog = load('RestartBackendDialog.jsx'), DeviceLogRow = load('DeviceLogs.jsx', 'DeviceLogRow');
const deferred = () => { let resolve, reject; const promise = new Promise((yes, no) => { resolve = yes; reject = no; }); return { promise, resolve, reject }; };
const flush = async () => { await settled(); await settle(); };
function fixture(kind = 'ssh', state = 'ready') {
  const calls = [], listeners = new Set(); let device = { id: kind === 'local' ? 'local' : 'R', kind, state, name: '远处', enabled: true }, revision = 0;
  const client = { deviceId: device.id, device: () => device, revision: () => revision, subscribe(fn) { listeners.add(fn); return () => listeners.delete(fn); }, health: async () => ({ ok: true, capabilities: [] }), bridge: { restartBackend: async id => { calls.push(['restart', id]); return kind === 'local' ? { ok: true, via: 'menu' } : { ok: true }; }, backendTail: async id => { calls.push(['tail', id]); return { log: { lines: [] }, service: { state: 'unknown' } }; } } };
  const set = value => { device = { ...device, state: value }; revision++; listeners.forEach(fn => fn()); };
  return { client, calls, set, async change(value) { await act(async () => set(value)); await flush(); },
    restarts: () => calls.filter(([what]) => what === 'restart'), tails: () => calls.filter(([what]) => what === 'tail').length };
}
async function page(t, kind = 'ssh', state = 'ready', extra = {}) {
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval'] });
  const f = fixture(kind, state), notices = [], opens = [];
  let props = { client: f.client, agents: {}, workspaces: [], active: true, setNotice: value => notices.push(value), onOpenTerminal: () => opens.push(true), ...extra };
  let view = await mount(React.createElement(DevicePage, props)); t.after(() => view.unmount()); await flush();
  return { ...f, notices, opens, root: () => view.container, button: label => button(view.container, label),
    dialog: () => view.container.querySelector('dialog.device-restart-dialog'), recovery: () => view.container.querySelector('.device-recovery-tail'),
    async render(next = {}) { props = { ...props, ...next }; await view.rerender(React.createElement(DevicePage, props)); await flush(); },
    async remount() { await view.unmount(); view = await mount(React.createElement(DevicePage, props)); await flush(); } };
}
async function recovery(t, kind, state, backendTail, props = {}) {
  const f = fixture(kind, state); if (backendTail) f.client.bridge.backendTail = backendTail;
  let current = { client: f.client, agents: {}, refresh: 0, ...props };
  const view = await mount(React.createElement(BackendRecovery, current)); t.after(() => view.unmount()); await flush();
  return { ...f, root: view.container, html: () => view.container.innerHTML, unmount: () => view.unmount(),
    async render(next) { current = { ...current, ...next }; await view.rerender(React.createElement(BackendRecovery, current)); await flush(); } };
}
async function outer(element) { const view = await mount(element); const html = view.container.firstElementChild.outerHTML; await view.unmount(); return html; }

for (const kind of ['local', 'ssh']) for (const state of ['offline', 'connecting', 'disabled']) test(`${kind} ${state}: backend actions disabled and no tail`, async t => {
  const p = await page(t, kind, 'ready'), restart = p.button('重启后台'), terminal = p.button('终端');
  await act(async () => { p.set(state); restart.click(); terminal.click(); }); await flush();
  assert.deepEqual(p.calls, [], 'a click landing as the device drops is stopped by the handler'); assert.deepEqual(p.opens, kind === 'local' ? [true] : []);
  assert.equal(restart.disabled, true); await click(restart);
  assert.ok(p.button('终端')); assert.equal(terminal.disabled, kind === 'ssh'); await click(terminal);
  await flush(); assert.deepEqual(p.calls, []); assert.deepEqual(p.opens, kind === 'local' ? [true, true] : []); assert.equal(p.recovery(), null);
});
test('local ready delegates once to menu, without renderer confirmation, tail or notice', async t => {
  const p = await page(t, 'local'); await click(p.button('重启后台')); await flush();
  assert.deepEqual(p.calls, [['restart', 'local']]); assert.equal(p.dialog(), null); assert.equal(p.recovery(), null); assert.equal(p.button('终端').disabled, false); assert.deepEqual(p.notices, []);
});
for (const state of ['ready', 'backend_down', 'connecting']) test(`local ${state}: device button opens a home terminal once and hidden page cannot reopen it`, async t => {
  const requests = [], surface = { enable() {}, disable() {}, write() {} }; let store;
  const p = await page(t, 'local', state, { onOpenTerminal() {
    store.show(DEVICE_TERMINAL_OWNER, undefined, '这台电脑');
    store.attach(store.windows.get(DEVICE_TERMINAL_OWNER).selected, surface, 80, 24);
  } });
  store = createTerminalStore({ openTerminal: async args => { requests.push(args); return { id: 'local-home' }; }, closeTerminal: async () => {} }, p.client.device); t.after(() => store.dispose());
  const terminal = p.button('终端'); assert.equal(terminal.disabled, false); await click(terminal); await flush();
  assert.deepEqual(requests, [{ cols: 80, rows: 24, scope: 'device' }]);
  assert.equal([...store.tabs.values()][0].status, 'running');
  await click(p.button('终端')); await flush(); assert.equal(store.tabs.size, 1); assert.equal(requests.length, 1);
  await store.close([...store.tabs.keys()][0]); await p.render({ visible: false });
  assert.equal(p.button('终端').disabled, true); await click(terminal); assert.equal(store.tabs.size, 0);
  await p.render({ visible: true, active: false }); assert.equal(p.button('终端').disabled, true); await click(terminal); assert.equal(store.tabs.size, 0);
});

test('remote ready must confirm, cancellation never calls bridge; confirm uses current ready device', async t => {
  const p = await page(t); await click(p.button('重启后台')); assert.ok(p.dialog()); assert.deepEqual(p.calls, []);
  await click(button(p.dialog(), '取消')); await flush(); assert.equal(p.dialog(), null); assert.deepEqual(p.calls, []);
  await click(p.button('重启后台')); await click(button(p.dialog(), '确认重启')); await flush(); assert.deepEqual(p.calls, [['restart', 'R']]); assert.equal(p.recovery(), null);
});
test('remote backend_down: recovery card and terminal work without a confirmation', async t => {
  const p = await page(t, 'ssh', 'backend_down');
  assert.match(p.root().textContent, /那台的后台没在跑。这台设备本身连得上。/); assert.match(p.root().textContent, /日志走的是你那条 ssh/);
  assert.equal(p.button('开个终端自己看').disabled, false); await click(p.button('开个终端自己看')); assert.deepEqual(p.opens, [true]);
  assert.ok(p.recovery()); assert.equal(p.tails(), 1);
  assert.equal(p.button('重启后台').disabled, false); await click(p.button('重启后台')); await flush(); assert.deepEqual(p.restarts(), [['restart', 'R']]); assert.equal(p.dialog(), null); assert.equal(p.tails(), 2, 'the reply reads the tail once more');
});
test('remote ready terminal works', async t => {
  const remote = await page(t); await click(remote.button('终端')); assert.deepEqual(remote.opens, [true]);
});
for (const state of ['error', 'backend_down']) test(`local ${state}: recovery reads local tail and restart delegates once to the menu`, async t => {
  const p = await page(t, 'local', state);
  assert.match(p.root().textContent, /这台电脑的后台没起来。/); assert.match(p.root().textContent, /这一页上的重启就是现在菜单里那个/); assert.doesNotMatch(p.root().textContent, /ssh/);
  assert.ok(p.recovery()); assert.deepEqual(p.calls, [['tail', 'local']]);
  const restart = p.button('重启后台'); assert.equal(restart.disabled, false);
  await act(async () => { restart.click(); restart.click(); }); await flush();
  assert.deepEqual(p.calls, [['tail', 'local'], ['restart', 'local'], ['tail', 'local']]); assert.deepEqual(p.notices, []); assert.equal(p.dialog(), null);
  await p.render({ visible: false }); assert.equal(p.recovery(), null); await click(restart); await flush(); assert.equal(p.restarts().length, 1);
  await p.render({ visible: true, active: false }); assert.equal(p.recovery(), null);
  await p.render({ active: true }); await p.change('ready'); assert.equal(p.recovery(), null);
});
for (const [result, expected] of [
  [{ ok: true }, '已经让那台重启后台了，起来以后这一页会自己接上。'],
  [{ ok: false, reason: 'not_a_service' }, '那台的后台不是装成服务起的，这里重启不了。可以开个终端自己看看。'],
  [{ ok: false, reason: 'already_restarting' }, '上一次重启还没回话，等一下。'],
  [{ ok: false, reason: 'restart_failed', detail: 'Unit failed: <raw>' }, '重启没成功：Unit failed: <raw>'],
  [{ code: 'device_offline' }, '那台设备没连上。'],
]) test(`restart reply: ${result.reason || result.code || 'ok'}`, async t => {
  const p = await page(t, 'ssh', 'backend_down'); p.client.bridge.restartBackend = async () => { if (result.code) throw result; return result; };
  await click(p.button('重启后台')); await flush(); assert.deepEqual(p.notices, [expected]); assert.equal(p.tails(), 2, 'the reply reads the tail once more');
});
test('pending restart locks only its button, survives page remount and clears after failure', async t => {
  const p = await page(t, 'ssh', 'backend_down'), job = deferred(); let calls = 0;
  p.client.bridge.restartBackend = () => { calls++; return job.promise; };
  const restart = p.button('重启后台'); await act(async () => { restart.click(); restart.click(); }); await flush(); assert.equal(calls, 1);
  assert.equal(p.button('正在重启…').disabled, true); assert.equal(p.button('开个终端自己看').disabled, false); await click(p.button('开个终端自己看')); assert.deepEqual(p.opens, [true]);
  await p.remount(); assert.equal(p.button('正在重启…').disabled, true);
  const before = p.tails(); job.reject({ code: 'device_offline' }); await flush();
  assert.equal(p.button('重启后台').disabled, false); assert.deepEqual(p.notices, ['那台设备没连上。']); assert.equal(p.tails(), before + 1, 'the remounted page reads the tail once more');
});
test('restart reply in ready does not refresh a hidden tail; state transition cancels confirmation', async t => {
  const p = await page(t, 'ssh', 'backend_down'), job = deferred(); p.client.bridge.restartBackend = () => job.promise;
  await click(p.button('重启后台')); await p.change('ready'); const before = p.tails(); job.resolve({ ok: true }); await flush();
  assert.equal(p.recovery(), null); assert.equal(p.tails(), before); assert.equal(p.notices.length, 1);
  await click(p.button('重启后台')); const confirm = button(p.dialog(), '确认重启');
  await act(async () => { p.set('offline'); confirm.click(); }); await flush();
  assert.equal(p.dialog(), null); assert.equal(p.notices.length, 1);
  await p.change('ready'); assert.equal(p.dialog(), null, 'the cancelled confirmation does not come back once the device is ready again');
});
test('restart reply while device terminal is visible still shows notice, but reads no hidden tail', async t => {
  const p = await page(t, 'ssh', 'backend_down'), job = deferred(); p.client.bridge.restartBackend = () => job.promise;
  await click(p.button('重启后台')); await p.render({ visible: false }); assert.equal(p.root().querySelector('.device-page').hidden, true); assert.equal(p.recovery(), null);
  const hidden = p.tails(); job.resolve({ ok: true }); await flush(); assert.deepEqual(p.notices, ['已经让那台重启后台了，起来以后这一页会自己接上。']); assert.equal(p.tails(), hidden);
  await p.render({ visible: true }); assert.ok(p.recovery()); assert.equal(p.tails(), hidden + 1, 'showing the page again reads the tail once');
});

test('inactive device ignores a late restart reply and never refreshes its hidden recovery', async t => {
  const p = await page(t, 'ssh', 'backend_down'), job = deferred(); p.client.bridge.restartBackend = () => job.promise;
  await click(p.button('重启后台')); await p.render({ active: false }); const hidden = p.tails(); job.resolve({ ok: true }); await flush(); assert.deepEqual(p.notices, []); assert.equal(p.recovery(), null); assert.equal(p.tails(), hidden);
});

test('backend confirmation includes approval windows; the native menu keeps its own interruption list', async t => {
  const agents = Object.fromEntries(['busy', 'starting', 'waiting_approval', 'needs_input', 'idle', 'error'].map(state => [state, { id: state, transport: 'local', displayName: state, state }]));
  const view = await mount(React.createElement(RestartBackendDialog, { name: '远处', agents, onConfirm() {}, onClose() {} })); t.after(() => view.unmount());
  const selected = all(view.container, 'ul[aria-label="正在干活的小机"] li').map(node => node.textContent), messages = [], module = { exports: {} };
  const fromMain = name => { const loaded = { exports: {} }; vm.runInNewContext(readFileSync(new URL(`../../main/${name}`, import.meta.url), 'utf8'), { module: loaded }); return loaded.exports; };
  vm.runInNewContext(readFileSync(new URL('../../main/buildMenu.js', import.meta.url), 'utf8'), { module, process: { platform: 'linux' }, require: specifier => specifier === './agentsAtWork' ? fromMain('agentsAtWork.js') : ({ app: { isPackaged: false }, dialog: { showMessageBox: async (_, value) => { messages.push(value); return { response: 2 }; } }, Menu: { buildFromTemplate: value => value } }) });
  await module.exports({ statuses: async () => agents }).find(item => item.label === '服务').submenu[0].click();
  assert.deepEqual(selected, ['busy', 'starting', 'waiting_approval']); assert.equal(messages[0].message, 'busy, starting 仍在工作。');
});
for (const [tail, expected] of [
  [{ log: { unavailable: 'no_runtime_record' }, service: { state: 'not_installed' } }, ['没找到它留下的日志。', '那台没有装成系统服务。']],
  [{ log: { unavailable: 'read_failed' }, service: { state: 'unknown' } }, ['日志读不出来。', '不知道那台有没有装成系统服务。']],
  [{ log: { lines: [] }, service: { state: 'installed', journal: { unavailable: 'read_failed' } } }, ['系统日志读不出来（那台上这个用户可能没有读日志的权限）。']],
]) test(`tail unavailability ${JSON.stringify(tail)}`, async t => {
  const r = await recovery(t, 'ssh', 'backend_down', async () => tail); for (const value of expected) assert.ok(r.root.textContent.includes(value), value);
});
for (const deviceKind of ['local', 'ssh']) for (const [kind, remoteExpected, localExpected] of [
  ['port_in_use', '端口被别的程序占了。关掉占用的程序，或者改配置里的端口。'],
  ['config_invalid', '配置文件写坏了。下面那段写了是哪个文件。'],
  ['db_locked', '数据库被另一个程序占着。看看是不是还有一个后台在跑。'],
  ['db_corrupt', '数据库文件坏了。先别删它，找备份。'],
  ['server_active', '这台电脑上已经有一个后台在跑（后台版或另一份后台）。先停掉它，再重新启动后台。'],
  ['native_module_mismatch', '依赖和现在的 Node 版本对不上。在那台上跑 npm rebuild。', '依赖和现在的 Node 版本对不上。在这台上跑 npm rebuild。'],
  ['missing_dependency', '少了依赖。在那台上跑 npm install。', '少了依赖。在这台上跑 npm install。'],
  ['permission_denied', '没有权限读写数据目录。'],
  ['disk_full', '磁盘满了。'],
  ['health_timeout', '起了 15 秒没回话，被停掉了。'],
  ['unknown', '没认出是哪一种，原话在下面。'],
  ['future_kind', '没认出是哪一种，原话在下面。'],
  ['constructor', '没认出是哪一种，原话在下面。'],
]) test(`startup failure ${kind} (${deviceKind}): exact summary, time, version and expandable escaped original above unchanged logs`, async t => {
  const expected = deviceKind === 'local' && localExpected ? localExpected : remoteExpected;
  const at = '2026-11-02T01:00:00.000Z', message = 'Synthetic <script>alert(1)</script>\n/config/example.json';
  const r = await recovery(t, deviceKind, 'backend_down', async () => ({ startFailure: { at, version: '0.2.0', kind, message }, log: { lines: ['retained log'] }, service: { state: 'not_installed' } })), html = r.html();
  const summary = r.root.querySelector('.device-start-failure-heading'); assert.equal(summary.querySelector('p').textContent, expected);
  const time = summary.querySelector('time'); assert.equal(time.getAttribute('datetime'), at); assert.equal(time.textContent, new Date(at).toLocaleString('zh-CN', { hour12: false }));
  assert.match(summary.textContent, /版本 0.2.0/); const details = r.root.querySelector('details'); assert.ok(details); assert.equal(details.open, false);
  const toggle = details.querySelector('summary'); assert.equal(toggle.textContent, '看报错原话');
  let opened; await act(async () => { opened = new MouseEvent('click', { bubbles: true, cancelable: true }); toggle.dispatchEvent(opened); });
  assert.equal(opened.defaultPrevented, false); assert.equal(details.open, true); assert.equal(details.querySelector('pre').textContent, message);
  assert.ok(html.indexOf(expected) < html.indexOf('<h2>它最后留下的几十行')); assert.match(html, /&lt;script&gt;/); assert.doesNotMatch(html, /<script>/); assert.match(html, /retained log/);
});
for (const startFailure of [null, { unavailable: true }]) test(`missing startup failure ${JSON.stringify(startFailure)}: no summary or original, still renders logs`, async t => {
  const r = await recovery(t, 'local', 'error', async () => ({ startFailure, log: { lines: ['retained log'] }, service: { state: 'not_installed' } }));
  assert.equal(r.root.querySelector('.device-start-failure'), null); assert.equal(r.root.querySelector('details'), null); assert.match(r.html(), /retained log/);
});
test('local source bridge exposes and unwraps backendTail(local), including failure without optional version', async t => {
  const calls = [], tail = { startFailure: { at: '2026-11-02T01:00:00.000Z', kind: 'disk_full', message: 'ENOSPC' }, log: { unavailable: 'no_runtime_record' }, service: { state: 'not_installed' } };
  const source = createDeviceSource({ listDevices: async () => ({ ok: true, value: [{ id: 'local', kind: 'local', state: 'error' }] }), backendTail: async id => { calls.push(id); return { ok: true, value: tail }; } }); await source.ready; t.after(source.dispose);
  const client = { deviceId: 'local', device: () => source.devices()[0], bridge: source.localBridge('local') }, view = await mount(React.createElement(BackendRecovery, { client, agents: {}, refresh: 0 })); t.after(() => view.unmount()); await flush();
  const html = view.container.innerHTML; assert.deepEqual(calls, ['local']); assert.match(html, /磁盘满了。/); assert.match(html, /没找到它留下的日志。/); assert.doesNotMatch(html, /版本|undefined/);
});
for (const deviceKind of ['local', 'ssh']) for (const [service, expected] of [
  [{ state: 'not_installed' }, '那台没有装成系统服务。'],
  [{ state: 'unknown' }, '不知道那台有没有装成系统服务。'],
  [{ state: 'installed', journal: { lines: ['synthetic service journal'] } }, 'synthetic service journal'],
  [{ state: 'installed', journal: { unavailable: 'read_failed' } }, '系统日志读不出来（那台上这个用户可能没有读日志的权限）。'],
]) test(`service details ${deviceKind} ${JSON.stringify(service)}: only remote shows system service data`, async t => {
  const r = await recovery(t, deviceKind, 'backend_down', async () => ({ startFailure: null, log: { lines: ['runtime log stays'] }, service })), html = r.html();
  assert.match(html, /runtime log stays/);
  if (deviceKind === 'local') { assert.equal(html.includes(expected), false); assert.doesNotMatch(html, /系统|那台|synthetic service journal/); }
  else assert.ok(html.includes(expected));
});
test('tail preserves malformed and system lines literally and shares exact runtime row markup with original log', async t => {
  const entry = { seq: 7, ts: '2026-10-14T00:00:00Z', level: 'error', agent: 'gone', text: '<raw>\nline' }, raw = '{bad <script>', system = '2026-10-14 Unit failed: English unchanged';
  const r = await recovery(t, 'ssh', 'backend_down', async () => ({ log: { lines: [JSON.stringify(entry), raw, 'null'] }, service: { state: 'installed', journal: { lines: [system] } } })), html = r.html();
  assert.match(html, /\{bad &lt;script&gt;/); assert.match(html, />null</); assert.ok(html.includes(system)); assert.match(html, /系统/); assert.doesNotMatch(html, /<script>/);
  const shared = r.root.querySelector('.device-log-row[data-log-seq="7"]'); assert.ok(shared);
  const original = React.createElement('div', { className: `device-log-row log-${entry.level}`, 'data-log-seq': entry.seq }, React.createElement('time', { dateTime: entry.ts }, new Date(entry.ts).toLocaleTimeString('zh-CN', { hour12: false, hour: '2-digit', minute: '2-digit', second: '2-digit' })), React.createElement('span', { className: 'device-log-who' }, 'gone'), React.createElement('span', { className: 'device-log-text' }, React.createElement('span', { className: 'device-log-level' }, '报错 · '), entry.text));
  const expectedRow = await outer(original);
  assert.equal(shared.outerHTML, expectedRow);
  assert.equal(await outer(React.createElement(DeviceLogRow, { entry, agents: {} })), expectedRow);
});
// Mock timers wrapped so the live ones can be counted.
function timerLedger(t) {
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval'] });
  const mocked = { setTimeout: globalThis.setTimeout, clearTimeout: globalThis.clearTimeout, setInterval: globalThis.setInterval, clearInterval: globalThis.clearInterval }, live = new Set();
  Object.assign(globalThis, {
    setTimeout(fn, ms, ...args) { const id = mocked.setTimeout((...values) => { live.delete(id); fn(...values); }, ms, ...args); live.add(id); return id; },
    clearTimeout(id) { live.delete(id); mocked.clearTimeout(id); },
    setInterval(fn, ms, ...args) { const id = mocked.setInterval(fn, ms, ...args); live.add(id); return id; },
    clearInterval(id) { live.delete(id); mocked.clearInterval(id); },
  });
  t.after(() => { Object.assign(globalThis, mocked); });
  return live;
}
test('tail reads once on appearance and reply only, rejects superseded and unmounted responses, with no polling', async t => {
  const live = timerLedger(t);
  const reads = [], r = await recovery(t, 'ssh', 'backend_down', id => { const job = deferred(); reads.push({ id, ...job }); return job.promise; });
  await r.render({ refresh: 0 }); await r.render({ refresh: 0 }); assert.equal(reads.length, 1); assert.equal(live.size, 0, 'nothing is scheduled to read again');
  await act(async () => { t.mock.timers.tick(10 * 60 * 1000); }); await flush(); assert.equal(reads.length, 1, 'ten minutes later it has not read again');
  await r.render({ refresh: 1 }); assert.equal(reads.length, 2); reads[1].resolve({ log: { lines: ['new'] }, service: { state: 'unknown' } }); await flush(); reads[0].resolve({ log: { lines: ['old'] } }); await flush(); assert.match(r.html(), />new</); assert.doesNotMatch(r.html(), />old</); assert.equal(live.size, 0);
  await r.render({ refresh: 2 }); assert.equal(reads.length, 3); await r.unmount(); reads[2].reject(Error('late')); await flush();
});
test('device bridge fixes identity for recovery calls and terminal open; backend_down is only allowed for device owner', async () => {
  const calls = [], source = createDeviceSource({ listDevices: async () => ({ ok: true, value: [{ id: 'R', kind: 'ssh', state: 'backend_down' }] }), restartBackend: async id => ({ ok: true, value: calls.push(['restart', id]) }), backendTail: async id => ({ ok: true, value: calls.push(['tail', id]) }), openTerminal: async args => ({ ok: true, value: calls.push(['terminal', args]) }) }); await source.ready;
  const bridge = source.localBridge('R'); await bridge.restartBackend('wrong'); await bridge.backendTail('wrong'); await bridge.openTerminal({ deviceId: 'wrong', cols: 80, rows: 24 });
  assert.deepEqual(calls, [['restart', 'R'], ['tail', 'R'], ['terminal', { deviceId: 'R', cols: 80, rows: 24 }]]);
  assert.equal(deviceTerminalOffline(source.devices()[0]), false); assert.equal(terminalOffline(source.devices()[0]), true); source.dispose();
});
for (const action of ['disable', 'remove']) test(`successful ${action} closes all tabs only for that device; failed operation and roster changes do not`, async () => {
  const closed = [], job = deferred(); let roster, serial = 0;
  const source = createDeviceSource({ listDevices: async () => ({ ok: true, value: ['R', 'S'].map(id => ({ id, kind: 'ssh', state: 'ready' })) }), onDevicesEvent: fn => { roster = fn; return () => {}; }, openTerminal: async args => ({ ok: true, value: { id: `${args.deviceId}-${++serial}` } }), closeTerminal: async id => ({ ok: true, value: closed.push(id) }), onTerminalEvent: () => () => {}, setDeviceEnabled: async () => ({ ok: true, value: await job.promise }), removeDevice: async () => ({ ok: true, value: await job.promise }) }); await source.ready;
  const r = createTerminalStore(source.localBridge('R'), () => source.devices()[0]), s = createTerminalStore(source.localBridge('S'), () => source.devices()[1]); r.connect(); s.connect();
  const surface = { enable() {}, disable() {}, write() {} };
  for (const store of [r, s]) { store.show(DEVICE_TERMINAL_OWNER, undefined, 'name'); for (let i = 0; i < 2; i++) { if (i) store.add(DEVICE_TERMINAL_OWNER); await store.attach(store.windows.get(DEVICE_TERMINAL_OWNER).selected, surface, 80, 24); } }
  roster(source.devices().map(d => ({ ...d, state: 'disabled' }))); assert.equal(r.tabs.size, 2); assert.deepEqual(closed, []);
  const pending = action === 'disable' ? source.setEnabled('R', false) : source.remove('R'); assert.equal(r.tabs.size, 2); job.resolve(); await pending; await flush();
  assert.equal(r.tabs.size, 0); assert.equal(s.tabs.size, 2); assert.deepEqual(closed.sort(), ['R-1', 'R-2']); r.dispose(); s.dispose(); source.dispose();
  const failure = createDeviceSource({ listDevices: async () => ({ ok: true, value: [{ id: 'R', kind: 'ssh' }] }), setDeviceEnabled: async () => ({ ok: false, error: { code: 'device_offline', message: 'failed' } }), removeDevice: async () => ({ ok: false, error: { code: 'device_offline', message: 'failed' } }) }); await failure.ready;
  let notified = false; failure.localBridge('R').onDeviceTerminalsClosed(() => { notified = true; }); await assert.rejects(action === 'disable' ? failure.setEnabled('R', false) : failure.remove('R')); assert.equal(notified, false); failure.dispose();
});
const healthAt = capabilities => ({ ok: true, now: '2026-10-13T18:00:00Z', startedAt: '2026-10-13T17:59:00Z', capabilities });
const themeNames = ['--canvas', '--mono', '--term-fg', '--term-accent', '--term-selection', ...['black', 'red', 'green', 'yellow', 'blue', 'magenta', 'cyan', 'white'].flatMap(color => [`--term-${color}`, `--term-bright-${color}`])];
function terminalTheme(t) {
  const style = document.documentElement.style;
  for (const name of themeNames) style.setProperty(name, name === '--mono' ? 'monospace' : '#123456');
  style.setProperty('--font-code', '13px'); style.setProperty('font-size', '16px');
  t.after(() => { for (const name of [...themeNames, '--font-code', 'font-size']) style.removeProperty(name); });
}
// node's mock timers give a setTimeout without a delay a NaN due time, so it stays queued behind any pending timer; xterm schedules its writes that way and browsers run them at 0.
function browserTimerDelays(t) {
  let mocked;
  t.after(() => { if (mocked) globalThis.setTimeout = mocked; });
  return () => { mocked = globalThis.setTimeout; globalThis.setTimeout = (callback, delay, ...args) => mocked(callback, Math.max(0, Number(delay) || 0), ...args); };
}
// The fixture checks the device token before every reply, but /healthz is read without one (the real backend serves it open), so health is answered ahead of the fixture.
async function terminalApp(t) {
  terminalTheme(t);
  const opened = [], closed = [], delays = browserTimerDelays(t); let fixtureFetch, serial = 0;
  t.after(() => { if (fixtureFetch) globalThis.fetch = fixtureFetch; });
  const a = await appHarness(t, { reply: async args => args.route === '/api/logs' ? Response.json({ entries: [], oldest: null, newest: null }) : undefined, bridge: { styleNonce: 'fixture-nonce',
    openTerminal: async options => { opened.push(options); return { ok: true, value: { id: `synthetic-terminal-${++serial}` } }; },
    closeTerminal: async id => { closed.push(id); return { ok: true }; },
    onTerminalEvent: () => () => {}, resizeTerminal: async () => ({ ok: true }), writeTerminal: async () => ({ ok: true }) } });
  fixtureFetch = globalThis.fetch;
  globalThis.fetch = async (url, init) => new URL(url).pathname === '/healthz' ? Response.json(healthAt(['logs'])) : fixtureFetch(url, init);
  delays();
  const views = id => { const app = a.app(id); return { app, page: () => app.querySelector('.device-page'), workspace: () => app.querySelector('.terminal-workspace'), shown: () => app.querySelector('.terminal-panel:not([hidden])'), sessions: () => all(app, '.terminal-panel').length }; };
  const disconnect = async id => {
    await click(a.root.querySelector('[data-device]:not([hidden]) button.connection-trigger'));
    await click(document.querySelector(`.connection-popover [data-connection-device="${id}"] .connection-device-more`));
    await click(button(document.querySelector(`[role="menu"][aria-label="${id}的操作"]`), '断开')); await a.settle();
  };
  const devicePage = async id => { await click(document.querySelector(`[data-sidebar-device="${id}"] .sidebar-device-name`)); await a.settle(); };
  return { a, opened, closed, views, disconnect, devicePage };
}
const rosterDevice = (id, extra = {}) => ({ id, name: id, kind: id === 'local' ? 'local' : 'ssh', state: 'ready', enabled: true, capabilities: ['login', 'agent-live-feed'], ...extra });
test('actual App local device terminal is visible through backend transitions and navigation with the device label', async t => {
  const { a, opened, views } = await terminalApp(t);
  await a.roster([rosterDevice('local', { name: '这台电脑' }), rosterDevice('B')]); await a.selectDevice('local');
  const { app, page, workspace, shown, sessions } = views('local');
  await click(button(app, '终端')); await a.settle(); const session = shown();
  assert.ok(session); assert.equal(opened.length, 1); assert.equal(app.querySelector('.terminal-workspace-name').textContent, '这台电脑'); assert.ok(button(app, '回到设备页'), 'the device terminal returns to the device page, not a conversation');
  assert.equal(page().hidden, true); assert.equal(workspace().hidden, false);
  for (const state of ['backend_down', 'connecting', 'offline', 'ready']) {
    await a.state('local', state); assert.equal(workspace().hidden, false); assert.equal(shown(), session); assert.equal(app.querySelector('.terminal-add').disabled, false); assert.equal(sessions(), 1);
  }
  assert.match(workspace().textContent, /这台电脑/);
  await click(button(app, '回到设备页')); await a.settle();
  assert.equal(page().hidden, false); await click(button(app, '终端')); await a.settle(); assert.equal(sessions(), 1); assert.equal(opened.length, 1); assert.equal(shown(), session);
  await a.chooseWindow('local'); assert.equal(workspace().hidden, true); await a.selectDevice('local');
  await click(button(app, '终端')); await a.settle(); assert.equal(workspace().hidden, false); assert.equal(shown(), session); assert.equal(opened.length, 1);
});

test('actual App device terminal has a distinct owner, persists across navigation and backend state changes, and returns to device page', async t => {
  const { a, opened, closed, views, disconnect, devicePage } = await terminalApp(t);
  await a.selectDevice('B');
  const { app, page, workspace, shown, sessions } = views('B');
  await click(button(app, '终端')); await a.settle(); const session = shown();
  assert.ok(session); assert.deepEqual(opened, [{ cols: 80, rows: 24, scope: 'device', deviceId: 'B' }]); assert.equal(sessions(), 1); assert.equal(page().hidden, true); assert.ok(button(app, '回到设备页'));
  assert.equal(app.querySelector('.dashboard-caption').textContent, 'B');
  for (const state of ['backend_down', 'ready', 'offline']) { await a.state('B', state); assert.equal(workspace().hidden, false); assert.equal(shown(), session); assert.equal(sessions(), 1); assert.equal(app.querySelector('.terminal-add').disabled, state === 'offline'); }
  await a.state('B', 'ready'); await a.chooseWindow('B'); assert.equal(workspace().hidden, true); await devicePage('B'); assert.equal(workspace().hidden, false); assert.equal(shown(), session);
  await click(button(app, '回到设备页')); await a.settle(); assert.equal(page().hidden, false); assert.equal(sessions(), 1);
  await click(button(app, '终端')); await a.settle(); assert.equal(sessions(), 1); assert.equal(opened.length, 1); assert.equal(shown(), session);
  await disconnect('B'); assert.equal(sessions(), 0); assert.deepEqual(closed, ['synthetic-terminal-1']); assert.equal(page().hidden, false);
});
