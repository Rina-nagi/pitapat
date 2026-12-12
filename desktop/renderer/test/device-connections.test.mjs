import test from 'node:test';
import assert from 'node:assert/strict';
import React from 'react';
import { connectionHealth, connectionSummary, connectionProgress, deviceConnection, retrySeconds } from '../src/deviceConnection.js';
import { act, all, button, click, dispatch, failOnConsoleErrors, load, mount, settled, submit, type } from './dom-harness.mjs';
import { appHarness } from './app-harness.mjs';

failOnConsoleErrors();
const h = React.createElement;
const local = { id: 'local', kind: 'local', name: '这台电脑', state: 'ready', enabled: true };
const remote = { id: 'R', kind: 'ssh', name: '远处', sshTarget: 'fixture-host', state: 'ready', enabled: true, missing: [] };
const deferred = () => { let reject; const promise = new Promise((_, no) => { reject = no; }); return { promise, reject }; };
const fail = async (gate, error) => { await act(async () => { gate.reject(error); }); await settled(); };
const cancel = () => new Event('cancel', { cancelable: true });
const press = async node => { await dispatch(node, new PointerEvent('pointerdown', { bubbles: true })); await click(node); };
const roster = (b = {}) => [{ id: 'local', name: 'local', kind: 'local', state: 'ready', enabled: true, capabilities: ['login', 'agent-live-feed'] }, { id: 'B', name: 'B', kind: 'ssh', state: 'ready', enabled: true, capabilities: ['login', 'agent-live-feed'], ...b }];

function stub(t, target, key, value) {
  const prior = Object.getOwnPropertyDescriptor(target, key);
  Object.defineProperty(target, key, { configurable: true, writable: true, value });
  t.after(() => { if (prior) Object.defineProperty(target, key, prior); else delete target[key]; });
}
function intervals(t) {
  const running = new Map(); let serial = 0;
  t.mock.method(globalThis, 'setInterval', fn => { running.set(++serial, fn); return serial; });
  t.mock.method(globalThis, 'clearInterval', id => { running.delete(id); });
  return { get size() { return running.size; }, fire: () => act(async () => { [...running.values()].forEach(fn => fn()); }) };
}

async function view(t, file, props) {
  const Component = load(file), mounted = await mount(h(Component, props));
  t.after(mounted.unmount); await settled();
  const root = mounted.container;
  return {
    root, unmount: mounted.unmount,
    text: () => root.textContent,
    button: (label, scope = root) => button(scope, label),
    field: label => root.querySelector(`input[aria-label="${label}"]`),
    row: id => root.querySelector(`[data-connection-device="${id}"]`),
    async update(next) { props = { ...props, ...next }; await mounted.rerender(h(Component, props)); await settled(); },
  };
}
const markup = async (t, file, props, children) => { const mounted = await mount(h(load(file), props, children)); t.after(mounted.unmount); await settled(); return mounted.container.innerHTML; };
const menuItems = d => Object.fromEntries(all(d.root, '[role="menuitem"]').map(node => [node.textContent, { onSelect: async () => { await click(node); await settled(); } }]));
const openMore = async (d, name) => { await press(d.button(`${name}的更多操作`)); return menuItems(d); };
const openRow = d => id => click(d.row(id).querySelector('.connection-target'));

const table = [
  ['ready', remote, '连着', ''],
  ['old', { ...remote, missing: ['logs'] }, '连着 · 那台的后台旧了', '那台缺这边要用的：看日志。先把那台的后台升一下。'],
  ['app old', { ...remote, protocolGap: 'app_old' }, '连着 · 这个 App 旧了', '那台的后台比这个 App 新，有些地方可能用不了。先更新 App。'],
  ['backend old protocol', { ...remote, protocolGap: 'backend_old' }, '连着 · 那台的后台旧了', '那台的后台接口比这个 App 旧，先把那台的后台升一下。'],
  ['app old and missing', { ...remote, protocolGap: 'app_old', missing: ['logs'] }, '连着 · 这个 App 旧了', '那台的后台比这个 App 新，有些地方可能用不了。先更新 App。那台缺这边要用的：看日志。先把那台的后台升一下。'],
  ['unknown capabilities', { ...remote, unknownCapabilities: ['time-travel'] }, '连着', '那台的后台有这个 App 还不认得的新功能，更新 App 就能用上'],
  ['connecting', { ...remote, state: 'connecting', stage: 'backend' }, '正在连…', ''],
  ['needs_key', { ...remote, state: 'offline', reason: 'needs_key' }, '需要密码', 'SSH 已找到这台，但当前登录方式需要密码。Pitapat 不替你输密码；先在终端里自己连一次：ssh fixture-host，处理好登录方式后回来重试。'],
  ['unknown_host', { ...remote, state: 'offline', reason: 'unknown_host' }, '第一次连接这台设备', '先通过可信渠道核对服务器的主机指纹，再决定是否信任；不要默认接受。Pitapat 不替你点「信任」。在终端里连接：ssh fixture-host，核对后回来重试。'],
  ['unresolved', { ...remote, state: 'offline', reason: 'unresolved' }, '地址认不出来', ''],
  ['unreachable', { ...remote, state: 'offline', reason: 'unreachable' }, '连不上这台', ''],
  ['dropped', { ...remote, state: 'offline', reason: 'dropped' }, '连不上这台：网络断了', ''],
  ['no_backend', { ...remote, state: 'backend_down', reason: 'no_backend' }, '那台上没找到 Pitapat 的后台', '那台上还没有 Pitapat 的后台，或者它没在跑。在那台上起好再点「再试一次」。'],
  ['backend_unhealthy', { ...remote, state: 'backend_down', reason: 'backend_unhealthy' }, '那台的后台没应答', ''],
  ['forward_failed', { ...remote, state: 'backend_down', reason: 'forward_failed' }, '接不回这台电脑', ''],
  ['disabled', { ...remote, state: 'disabled', reason: 'user', enabled: false }, '断开了', ''],
  ['local backend down', { ...local, state: 'backend_down', reason: 'backend_unhealthy', detail: '本机的原说明' }, '后台没在跑', ''],
  ['removed', undefined, '设备已不在清单里', ''],
];
for (const [name, device, word, extra] of table) test(`shared status table: ${name} in menu and expanded dialog/page`, async t => {
  const status = deviceConnection(device); assert.equal(status.text, word); assert.equal(status.extra, extra);
  const menu = await markup(t, 'DeviceConnectionStatus.jsx', { device, onRetry() {} });
  const withExtra = await markup(t, 'DeviceConnectionStatus.jsx', { device, onRetry() {}, showExtra: true });
  const expanded = await markup(t, 'DeviceConnectionStatus.jsx', { device, onRetry() {}, expanded: true });
  assert.ok(menu.includes(word)); assert.ok(withExtra.includes(word)); assert.ok(expanded.includes(word));
  if (extra) { assert.ok(expanded.includes(extra)); assert.ok(withExtra.includes(extra)); assert.ok(!menu.includes(extra)); }
  if (device?.kind === 'local' || device?.state === 'disabled') assert.doesNotMatch(expanded, /现在重连/);
  if (device?.detail) assert.ok(expanded.includes(device.detail));
});
test('known missing capabilities have human names and unknown capabilities retain their name', () => {
  assert.equal(deviceConnection({ ...remote, missing: ['files', 'logs', 'agent-status-detail', 'agent-restart-wake', 'standalone-tools', 'future'] }).extra, '那台缺这边要用的：看文件、看日志、看小机在干什么、重启小机、小机的看板和待办工具、future。先把那台的后台升一下。');
});
test('retryAt present counts down, absent still offers retry, and copy only writes the command', async t => {
  const retry = [], copied = [], timers = intervals(t), down = { ...remote, state: 'offline', reason: 'needs_key', retryAt: 6000 };
  stub(t, navigator, 'clipboard', { writeText: async value => copied.push(value) });
  assert.equal(retrySeconds(down, 1000), 5); assert.equal(retrySeconds({ ...down, retryAt: null }, 1000), null);
  for (const retryAt of [Date.now() + 60000, null]) {
    copied.length = 0;
    const d = await view(t, 'DeviceConnectionStatus.jsx', { device: { ...down, retryAt }, expanded: true, onRetry: async id => retry.push(id) });
    assert.equal(timers.size, retryAt === null ? 0 : 1);
    assert.equal(/秒后再试/.test(d.text()), retryAt !== null); assert.doesNotMatch(d.text(), /不会再试/);
    await click(d.button('现在重连')); await settled(); await click(d.root.querySelector('.device-copy-command')); await settled();
    assert.deepEqual(copied, ['ssh fixture-host']);
    assert.match(d.root.querySelector('.copy-action').textContent, /复制已复制/);
    await d.unmount();
  }
  assert.deepEqual(retry, ['R', 'R']);
});
test('retry ignores a same-frame repeat and shows the failure before letting the user retry', async t => {
  const first = deferred(), calls = [];
  const d = await view(t, 'DeviceConnectionStatus.jsx', { device: { ...remote, state: 'offline', reason: 'dropped' }, onRetry(id) { calls.push(id); return calls.length === 1 ? first.promise : Promise.resolve(); } });
  const retry = d.button('现在重连'); await act(async () => { retry.click(); retry.click(); });
  assert.deepEqual(calls, ['R']); assert.equal(d.button('正在重连…').disabled, true);
  await fail(first, new Error('还连不上，请再试'));
  assert.match(d.text(), /还连不上，请再试/);
  await click(d.button('现在重连')); await settled();
  assert.deepEqual(calls, ['R', 'R']); assert.doesNotMatch(d.text(), /还连不上，请再试/);
});
for (const [devices, summary, tone, state] of [
  [[local], '这台电脑', 'ready', '已连接'], [[local, remote], '2 台设备', 'ready', '已连接'], [[local, { ...remote, state: 'offline' }], '2 台设备', 'partial', '1 台断了'], [[local, { ...remote, state: 'disabled', reason: 'user', enabled: false }], '2 台设备', 'partial', '1 台已断开'],
  [[local, { ...remote, state: 'offline' }, { ...remote, id: 'S', state: 'disabled', reason: 'user', enabled: false }], '3 台设备', 'partial', '1 台断了'],
  ...['connecting', 'unknown'].map(state => [[local, { ...remote, state }], '2 台设备', 'partial', '1 台断了']),
  [[{ ...local, state: 'backend_down' }, { ...remote, state: 'disabled', reason: 'user', enabled: false }], '2 台设备', 'down', '1 台断了'],
]) test(`menu summary: ${summary} · ${tone} · ${state}`, () => { assert.equal(connectionSummary(devices), summary); assert.deepEqual(connectionHealth(devices), { tone, text: state }); });
test('menu rows open the overview, actions sit behind ⋯, delete confirms, local only has rename, outside/Escape close', async t => {
  const calls = [], selected = [], source = Object.fromEntries(['setEnabled', 'rename', 'remove', 'retry'].map(name => [name, async (...args) => calls.push([name, ...args])]));
  const d = await view(t, 'ConnectionMenu.jsx', { devices: [remote, local], source, onSelect: (...args) => selected.push(args) });
  const trigger = d.button('连接菜单'); await click(trigger);
  const rows = all(d.root, '[data-connection-device]'); assert.equal(rows[0].dataset.connectionDevice, 'local');
  assert.deepEqual(all(rows[0], 'button').map(node => node.getAttribute('aria-label')), ['打开这台电脑的设备页', '这台电脑的更多操作']);
  assert.match(rows[0].textContent, /本机 · 一直在/); assert.match(rows[1].textContent, /SSH · fixture-host ·/);
  assert.deepEqual(Object.keys(await openMore(d, '这台电脑')), ['改名']);
  assert.deepEqual(Object.keys(await openMore(d, '远处')), ['改名', '断开', '从清单删掉…']);
  await menuItems(d)['断开'].onSelect(); await d.update({ devices: [local, { ...remote, enabled: false, state: 'disabled' }] }); await (await openMore(d, '远处'))['连上'].onSelect();
  await (await openMore(d, '远处'))['改名'].onSelect(); await type(d.field('新的设备名字'), '新名'); await submit(d.root.querySelector('form.connection-rename')); await settled();
  await (await openMore(d, '远处'))['从清单删掉…'].onSelect(); assert.equal(calls.some(call => call[0] === 'remove'), false); assert.match(d.text(), /从清单里拿掉，不动那台设备上的任何东西/);
  await click(d.button('确认删掉')); await settled(); assert.deepEqual(calls, [['setEnabled', 'R', false], ['setEnabled', 'R', true], ['rename', 'R', '新名'], ['remove', 'R']]);
  await openRow(d)('R'); assert.deepEqual(selected, [['R', 'overview']]); assert.equal(trigger.getAttribute('aria-expanded'), 'false');
  await click(trigger); await dispatch(document.body, new PointerEvent('pointerdown', { bubbles: true })); assert.equal(trigger.getAttribute('aria-expanded'), 'false');
  await click(trigger); assert.equal(document.activeElement === trigger, false);
  await dispatch(trigger, new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true })); assert.equal(trigger.getAttribute('aria-expanded'), 'false'); assert.equal(document.activeElement === trigger, true);
});
test('link rows keep their own actions; a revoked record opens nothing and only offers deleting the record', async t => {
  const left = [], cancelled = [], selected = [];
  const main = { id: 'M', kind: 'link', role: 'main', name: '主机', state: 'ready' }, member = { id: 'B', kind: 'link', role: 'member', name: '副机', state: 'ready' }, old = { id: 'O', kind: 'link', role: 'member', name: '旧机', state: 'offline', reason: 'revoked', revoked: true };
  const d = await view(t, 'ConnectionDevices.jsx', { devices: [local, main, member, old], source: {}, linked: true, onSelect: (...args) => selected.push(args), onLeave: () => left.push(1), onCancelMember: device => cancelled.push(device.id) });
  assert.deepEqual(Object.keys(await openMore(d, '主机')), ['改名', '退出连接…']); await menuItems(d)['退出连接…'].onSelect();
  assert.deepEqual(Object.keys(await openMore(d, '副机')), ['改名', '取消关联这台…']); await menuItems(d)['取消关联这台…'].onSelect();
  assert.deepEqual(Object.keys(await openMore(d, '旧机')), ['删掉这条记录…']);
  assert.equal(d.button('打开旧机的设备页').disabled, true);
  await openRow(d)('O');
  assert.deepEqual([left, cancelled, selected], [[1], ['B'], []]);
});
test('local rename waits for the stored name; cancel, blanks and failure do not replace it', async t => {
  const calls = [], source = { async rename(id, name) {
    calls.push([id, name]);
    if (calls.length === 1) throw new Error('没能保存设备显示名');
  } };
  const d = await view(t, 'ConnectionDevices.jsx', { devices: [local], source, onSelect() {} });
  const form = () => d.root.querySelector('form') ?? undefined;
  const send = async () => { await submit(form()); await settled(); };
  await (await openMore(d, '这台电脑'))['改名'].onSelect(); await type(d.field('新的设备名字'), '   ');
  assert.equal(d.button('保存').disabled, true);
  await send(); assert.deepEqual(calls, []);
  await type(d.field('新的设备名字'), '取消时不写'); await click(d.button('取消'));
  assert.equal(form() === undefined, true); assert.deepEqual(calls, []);
  await (await openMore(d, '这台电脑'))['改名'].onSelect(); await type(d.field('新的设备名字'), '  样张电脑  ');
  await send(); assert.match(d.text(), /没能保存设备显示名/);
  assert.ok(d.button('这台电脑'));
  assert.equal(form().querySelector('input').value, '  样张电脑  ');
  await send(); assert.equal(form() === undefined, true);
  assert.deepEqual(calls, [['local', '样张电脑'], ['local', '样张电脑']]);
  assert.ok(d.button('这台电脑'), 'no optimistic name before the roster event');
  await d.update({ devices: [{ ...local, name: '样张电脑' }] });
  assert.equal(d.button('样张电脑').getAttribute('aria-label'), '打开样张电脑的设备页');
});
test('a pending device rename blocks only that device and leaves one error with the draft on failure', async t => {
  const renameGate = deferred(), otherGate = deferred(), calls = [];
  const source = { rename(id, name) { calls.push([id, name]); return renameGate.promise; }, setEnabled(id, enabled) { calls.push([id, enabled]); return otherGate.promise; } };
  const d = await view(t, 'ConnectionDevices.jsx', { devices: [local, remote], source });
  await (await openMore(d, '这台电脑'))['改名'].onSelect(); await type(d.field('新的设备名字'), '原草稿');
  const form = d.row('local').querySelector('form'); await act(async () => { form.requestSubmit(); form.requestSubmit(); });
  assert.equal(d.button('保存', d.row('local')).disabled, true); assert.equal(d.button('这台电脑的更多操作').disabled, true);
  assert.equal(d.button('远处的更多操作').disabled, false);
  await (await openMore(d, '远处'))['断开'].onSelect();
  assert.deepEqual(calls, [['local', '原草稿'], ['R', false]]);
  await fail(otherGate, new Error('断开失败'));
  await fail(renameGate, new Error('改名失败，请重试'));
  assert.deepEqual(all(d.root, '[role="alert"]').map(node => node.textContent), ['改名失败，请重试']);
  assert.equal(d.field('新的设备名字').value, '原草稿');
  assert.equal(d.button('保存', d.row('local')).disabled, false);
});
test('the connection menu shows the extra line under a device: unknown capabilities hint is visible', async t => {
  const source = Object.fromEntries(['setEnabled', 'rename', 'remove', 'retry'].map(name => [name, async () => {}]));
  const d = await view(t, 'ConnectionDevices.jsx', { devices: [local, { ...remote, unknownCapabilities: ['time-travel'] }, { ...remote, id: 'K', name: '要密码的', state: 'offline', reason: 'needs_key' }], source, linked: false, onSelect() {} });
  assert.match(d.row('R').querySelector('.device-connection-status').textContent, /那台的后台有这个 App 还不认得的新功能，更新 App 就能用上/);
  assert.match(d.row('K').textContent, /需要密码/); assert.equal(d.root.querySelector('.device-copy-command') === null, true);
});
test('add dialog follows authoritative progress, reads only added device, cancel keeps roster', async t => {
  let devices = [local], closed = 0; const calls = [], client = { api: async route => { calls.push(['read-R', route]); return route === '/api/workspaces' ? { workspaces: [{}, {}] } : { x: {}, y: {}, z: {} }; } };
  const source = { add: async input => { calls.push(['add', input]); devices = [local, { ...remote, state: 'connecting', stage: 'ssh' }]; return devices[1]; }, retry: async id => calls.push(['retry', id]) };
  const d = await view(t, 'AddDeviceDialog.jsx', { devices, source, deviceClient: id => { assert.equal(id, 'R'); return client; }, onClose: () => closed++ });
  await type(d.field('设备地址'), 'fixture-host'); await type(d.field('设备名字'), '远处'); await submit(d.root.querySelector('form')); await settled(); assert.equal(closed, 0);
  for (const [index, stage] of ['ssh', 'backend', 'forward', 'check'].entries()) {
    devices = [local, { ...remote, state: 'connecting', stage }]; await d.update({ devices });
    const steps = all(d.root, 'li'); assert.equal(steps.length, 4); assert.equal(steps.filter(node => node.dataset.state === 'done').length, index); assert.equal(steps[index].dataset.state, 'current');
  }
  await d.update({ devices: [local, { ...remote, state: 'backend_down', reason: 'no_backend' }] });
  await click(d.button('再试一次')); await settled();
  devices = [local, remote]; await d.update({ devices }); assert.match(d.text(), /读到 2 个工位、3 个窗口/); assert.equal(all(d.root, 'li').filter(node => node.dataset.state === 'done').length, 4);
  assert.deepEqual(calls, [['add', { sshTarget: 'fixture-host', name: '远处' }], ['retry', 'R'], ['read-R', '/api/workspaces'], ['read-R', '/api/agents/status']]);
  await click(d.button('取消')); assert.equal(closed, 1); assert.equal(devices.length, 2);
});
test('the trigger is a plain toggle showing the count and a health dot, and rows open the overview', async t => {
  const selected = [], d = await view(t, 'ConnectionMenu.jsx', { devices: [local, { ...remote, state: 'offline' }], source: {}, onSelect: (...args) => selected.push(args) });
  const trigger = d.button('连接菜单');
  assert.equal(trigger.getAttribute('aria-expanded'), 'false');
  assert.equal(trigger.textContent, '2 台设备');
  const dot = trigger.querySelector('i'); assert.deepEqual([dot.dataset.tone, dot.getAttribute('aria-label')], ['partial', '1 台断了']);
  await click(trigger); assert.equal(trigger.getAttribute('aria-expanded'), 'true');
  await click(trigger); assert.equal(trigger.getAttribute('aria-expanded'), 'false');
  await click(trigger);
  await click(d.button('打开这台电脑的设备页')); assert.deepEqual(selected, [['local', 'overview']]);
});
test('choosing a row or opening 添加设备 from the menu hands focus back to the menu button, and closing 添加设备 by Esc or its close button lands there too', async t => {
  const d = await view(t, 'ConnectionMenu.jsx', { devices: [local, remote], source: {}, onSelect() {} });
  const trigger = d.button('连接菜单');
  const choose = async label => { await click(trigger); const item = d.button(label); item.focus(); await click(item); await settled(); };
  await choose('打开这台电脑的设备页');
  assert.equal(document.activeElement, trigger, 'a chosen row');
  await choose('＋ 添加设备…');
  await dispatch(d.root.querySelector('dialog'), cancel()); await settled();
  assert.equal(document.activeElement, trigger, '添加设备 closed by Esc');
  await choose('＋ 添加设备…');
  await click(d.button('关闭添加设备')); await settled();
  assert.equal(document.activeElement, trigger, '添加设备 closed by its close button');
});
test('local sidebar never hides children under an old folded state and retains backend status', async t => {
  const html = await markup(t, 'DeviceSidebarSection.jsx', { device: { ...local, state: 'backend_down' }, source: {}, collapsed: true, onToggle() { assert.fail('no local toggle'); }, onSelect() {} }, 'local workspace');
  assert.doesNotMatch(html, /sidebar-device-heading|sidebar-device-toggle|sidebar-device-name|hidden=/);
  assert.match(html, /local workspace/); assert.match(html, /后台没在跑/);
});
for (const [code, word] of [['invalid_target', '地址不合法'], ['duplicate_target', '这个地址已经在清单里了']]) test(`add refusal ${code} stays editable and never changes roster`, async t => {
  const devices = [local], failure = deferred(); let closes = 0, count = 0;
  const d = await view(t, 'AddDeviceDialog.jsx', { devices, source: { add: () => { count++; return failure.promise; } }, onClose: () => closes++ }); await type(d.field('设备地址'), 'bad'); await type(d.field('设备名字'), '原草稿');
  const form = d.root.querySelector('form'); await act(async () => { form.requestSubmit(); form.requestSubmit(); });
  assert.equal(count, 1);
  await fail(failure, Object.assign(new Error('raw'), { code }));
  assert.ok(d.text().includes(word)); assert.equal(devices.length, 1); assert.equal(closes, 0); assert.equal(d.button('完成').disabled, false);
  assert.deepEqual(all(d.root, 'input').map(node => node.value), ['bad', '原草稿']);
});
test('failed stage mapping and missing version are not reported as completed', () => {
  for (const [reason, index] of [['needs_key', 0], ['unknown_host', 0], ['unresolved', 0], ['unreachable', 0], ['dropped', 0], ['no_backend', 1], ['forward_failed', 2], ['backend_unhealthy', 3]]) {
    const steps = connectionProgress({ ...remote, state: 'offline', reason }); assert.equal(steps[index].state, 'failed'); assert.equal(steps.filter(step => step.state === 'done').length, index);
  }
  assert.equal(connectionProgress({ ...remote, missing: ['logs'] })[3].state, 'failed');
  assert.equal(connectionProgress({ ...remote, protocolGap: 'app_old' })[3].state, 'failed');
  assert.equal(connectionProgress({ ...remote, unknownCapabilities: ['time-travel'] })[3].state, 'done');
  assert.equal(connectionProgress(remote)[3].state, 'done');
});
test('App on a remote hides privileged surfaces despite transport local and copies chat links', async t => {
  const a = await appHarness(t), prior = globalThis.fetch; globalThis.fetch = async (url, options) => new URL(url).pathname === '/api/integrations/kimi-cu' ? Response.json({ installed: false }) : prior(url, options);
  for (const [id, available] of [['local', true], ['B', false]]) {
    const app = a.app(id), card = label => all(app, 'button.dashboard-card').find(node => node.querySelector('h2')?.textContent === label); if (id === 'B') { await a.selectDevice('B'); await click(app.querySelector('button.sidebar-home')); await a.settle(); }
    assert.equal(!!card('导入对话'), available);
    assert.ok(card('登录'));
    for (const [label, selector] of [['登录', 'dialog.login-shell'], ...(available ? [['导入对话', 'dialog.import-dialog']] : [])]) {
      await click(card(label)); await a.settle();
      const dialog = app.querySelector(selector); assert.ok(dialog, label); await dispatch(dialog, cancel()); await a.settle(); assert.equal(app.querySelector(selector) === null, true);
    }
    assert.ok(all(document, `[data-device]:not([hidden]) [data-sidebar-device="${id}"] button[aria-label]`).some(node => node.getAttribute('aria-label').startsWith('在') && node.getAttribute('aria-label').endsWith('新建窗口')));
    assert.equal(app.querySelector('button.sidebar-home').getAttribute('aria-current'), 'page');
    await a.chooseWindow(id);
    assert.equal(!!app.querySelector('button[aria-label="打开浏览器"]'), available); assert.ok(app.querySelector('aside.side-panel')); assert.equal(!!app.querySelector('section.browser-content'), available);
    assert.ok(app.querySelector('button[aria-label="切换到终端"]'));
    await click(app.querySelector('button[aria-label="窗口设置"]')); await a.settle();
    assert.equal(app.textContent.includes('月之暗面的软件，让鼠看屏幕、操作 App。'), available); assert.equal(app.textContent.includes('只在这台电脑的工位上有'), !available);
    const installs = () => a.bridgeCalls.filter(call => call[0] === 'installKimiCu').length, before = installs(), entry = button(app, '未安装 · 安装'); assert.equal(!!entry, available); if (entry) { await click(entry); await a.settle(); await click(app.querySelector('.settings-install-info button')); await a.settle(); } assert.equal(installs() - before, available ? 1 : 0); await dispatch(app.querySelector('dialog:last-of-type'), cancel()); await a.settle();
  }
  const events = a.streams.get('B:/api/agents/events'), link = 'https://example.test/path';
  events.send({ type: 'chunk', text: link, windowId: 'x', seq: 1 }, '1'); events.send({ type: 'reply', text: link, windowId: 'x', seq: 2 }, '2'); await a.settle();
  await click(a.app('B').querySelector(`.message-markdown a[href="${link}"]`)); await a.settle();
  assert.deepEqual(a.copied, [link]); assert.equal(a.bridgeCalls.some(call => call[0] === 'navigateBrowser'), false);
  assert.match(a.app('B').querySelector('.live-notice').textContent, /链接已复制（这台设备的窗口里不开内置浏览器）/);
});
test('only the old backend shows the live update notice in a private conversation', async t => {
  const a = await appHarness(t);
  await a.roster(roster({ capabilities: ['login'] }));
  for (const [id, unsupported] of [['local', false], ['B', true]]) {
    if (id === 'B') await a.selectDevice('B');
    await a.chooseWindow(id);
    const app = a.app(id);
    assert.ok(app.querySelector('.private-caption'));
    assert.equal(app.querySelector('.live-feed-notice[role="status"]')?.textContent, unsupported ? '这里的消息不会实时更新，那台的后台升级以后才实时。' : undefined);
  }
});

test('terminal board switching keeps the shared browser and file side panel open', async t => {
  const a = await appHarness(t); await a.chooseWindow('local');
  await click(a.app('local').querySelector('button[aria-label="打开浏览器"]')); await a.settle();
  assert.match(a.app('local').className, /side-panel-open/);
  await click(a.app('local').querySelector('button[aria-label="切换到终端"]')); await a.settle();
  assert.match(a.app('local').className, /side-panel-open/);
});
test('remote App retains the drawing switch without opening shells while its device is not ready', async t => {
  const a = await appHarness(t); await a.selectDevice('B'); await a.chooseWindow('B');
  for (const state of ['offline', 'connecting', 'backend_down', 'disabled']) {
    await a.state('B', state); const app = a.app('B'), toggle = app.querySelector('button[aria-label="切换到终端"], button[aria-label="回到对话"]');
    assert.ok(toggle);
    if (toggle.getAttribute('aria-label') === '切换到终端') { await click(toggle); await a.settle(); }
    assert.equal(all(app, '.terminal-tab').length, 0); assert.equal(a.bridgeCalls.some(call => call[0] === 'openTerminal'), false);
  }
  await a.state('B', 'ready'); assert.ok(a.app('B').querySelector('button[aria-label="切换到终端"], button[aria-label="回到对话"]'));
});

for (const change of ['remove', 'disable']) test(`selected device ${change} returns to local and remains local after reconnect`, async t => {
  const a = await appHarness(t);
  await a.selectDevice('B');
  assert.equal(a.app('B').hidden, false);
  await a.roster(change === 'remove' ? roster().filter(device => device.id === 'local') : roster({ enabled: false, state: 'disabled', reason: 'user' }));
  assert.equal(a.app('local').hidden, false);
  await a.roster(roster()); assert.equal(a.app('B').hidden, true);
});
test('a user can explicitly inspect an already disabled device without reconnecting it', async t => {
  const a = await appHarness(t);
  await a.roster(roster({ enabled: false, state: 'disabled', reason: 'user' }));
  await a.selectDevice('B');
  assert.equal(a.app('B').hidden, false);
  assert.ok(a.app('B').querySelector('.device-page'));
  assert.equal(a.bridgeCalls.some(call => call[0] === 'setDeviceEnabled'), false);
});
test('remote settings never read/install KimiCU; remote folder picker hidden; model list uses backend', async t => {
  const settings = await view(t, 'WindowSettings.jsx', { name: 'remote', onClose() {} });
  assert.doesNotMatch(settings.text(), /KimiCU|正在检测|操作 App/);
  const folder = await view(t, 'SidebarCreateDialog.jsx', { kind: 'workspace', connected: true }); assert.equal(folder.button('选择工作文件夹') === undefined, true); await type(folder.field('默认工作文件夹'), '/remote/desk'); assert.equal(folder.field('默认工作文件夹').value, '/remote/desk');
  const saved = [], model = await view(t, 'ModelControls.jsx', { client: { revision: () => 0, api: async route => { assert.equal(route, '/api/login/models?provider=claude'); return { models: [{ id: 'remote-model', name: 'Remote' }] }; } }, runner: 'claude', provider: 'claude', capabilities: { modelSelection: true, modelRequired: false }, ready: true, model: 'old', onSave: async value => saved.push(value) }); await click(model.button('选择模型')); await settled(); assert.equal(all(model.root, '.choice-option').length, 2);
  await type(model.root.querySelector('#composer-model'), 'remote-model'); await click(model.button('保存型号')); await settled(); assert.equal(saved[0].model, 'remote-model');
});

test('sidebar reuses status wording for down with and without countdown; disabled enables rather than retries', async t => {
  let now = 1000;
  t.mock.method(Date, 'now', () => now); const timers = intervals(t);
  for (const retryAt of [6000, null]) {
    const device = { ...remote, state: 'offline', reason: 'dropped', retryAt };
    const html = await markup(t, 'DeviceSidebarSection.jsx', { device, source: { retry() {} }, collapsed: false, onToggle() {}, onSelect() {} }, h('span', null, 'cached window'));
    assert.match(html, /data-disconnected="true"/); assert.match(html, /连不上这台：网络断了/); assert.match(html, /现在重连/); assert.match(html, /cached window/);
    assert.equal(html.includes('5 秒后再试'), retryAt !== null);
  }
  const calls = [], down = await view(t, 'DeviceConnectionStatus.jsx', { device: { ...remote, state: 'offline', reason: 'dropped', retryAt: 6000 }, onRetry: async id => calls.push(['retry', id]) });
  assert.match(down.text(), /5 秒后再试/); now = 3000; await timers.fire(); assert.match(down.text(), /3 秒后再试/);
  await click(down.button('现在重连')); await settled(); assert.deepEqual(calls, [['retry', 'R']]);
  const enabled = [], d = await view(t, 'DeviceConnectionStatus.jsx', { device: { ...remote, state: 'disabled', reason: 'user', enabled: false }, onRetry: async () => { throw Error('wrong operation'); }, onEnable: async id => enabled.push(id) });
  assert.match(d.text(), /断开了/); assert.doesNotMatch(d.text(), /秒后再试|现在重连/);
  await click(d.button('连上')); await settled(); assert.deepEqual(enabled, ['R']);
});

test('local backend starting: sidebar counts seconds from the backend start, elsewhere 正在启动… without seconds, ready drops the row and its tick', async t => {
  let now = Date.parse('2026-12-12T10:00:10Z');
  t.mock.method(Date, 'now', () => now); const timers = intervals(t);
  const starting = { ...local, state: 'connecting', stage: 'check', startingSince: Date.parse('2026-12-12T10:00:00Z') };
  const sidebar = await view(t, 'DeviceSidebarSection.jsx', { device: starting, source: { retry() {} }, collapsed: false, onToggle() {}, onSelect() {}, children: h('span', null, 'cached window') });
  assert.match(sidebar.text(), /正在启动…（已 10 秒）/, '一出来就从起后台那一刻算'); assert.equal(timers.size, 1);
  now += 1000; await timers.fire(); assert.match(sidebar.text(), /正在启动…（已 11 秒）/);
  now += 2000; await timers.fire(); assert.match(sidebar.text(), /正在启动…（已 13 秒）/);
  assert.equal(deviceConnection(starting).text, '正在启动…');
  const page = await view(t, 'DeviceConnectionStatus.jsx', { device: starting, expanded: true });
  assert.equal(page.text(), '正在启动…'); assert.equal(timers.size, 1, '不带秒数的地方不刷新');
  await sidebar.update({ device: { ...local, state: 'ready', startingSince: null } });
  assert.doesNotMatch(sidebar.text(), /正在启动/); assert.match(sidebar.text(), /cached window/); assert.equal(timers.size, 0, '好了就停');
});

test('sidebar enable failure stays recoverable and concurrent clicks do not send twice', async t => {
  let release, calls = 0;
  const d = await view(t, 'DeviceConnectionStatus.jsx', { device: { ...remote, state: 'disabled', enabled: false }, onEnable: () => { calls++; return new Promise((resolve, reject) => { release = reject; }); } });
  const enable = d.button('连上'); await act(async () => { enable.click(); enable.click(); }); assert.equal(calls, 1); assert.equal(d.button('正在重连…').disabled, true);
  await act(async () => { release(Error('fixture enable failed')); }); await settled(); assert.match(d.text(), /fixture enable failed/); assert.equal(d.button('连上').disabled, false);
});

test('create dialog names current device only when supplied, for workspace and group', async t => {
  for (const [kind, title] of [['workspace', '新建工作区'], ['group', '新建群聊']]) {
    const d = await view(t, 'SidebarCreateDialog.jsx', { kind, connected: true, onClose() {} });
    assert.equal(d.root.querySelector('h2').textContent, title);
    await d.update({ deviceName: '服务器' }); assert.equal(d.root.querySelector('h2').textContent, `在 服务器 上${title}`);
  }
});
