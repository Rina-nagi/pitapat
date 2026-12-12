import test from 'node:test';
import assert from 'node:assert/strict';
import React from 'react';
import { act, all, button as buttonIn, click, failOnConsoleErrors, idle, load, mount, settled } from './dom-harness.mjs';

const h = React.createElement;
const GlobalSettingsPage = load('GlobalSettingsPage.jsx');
const devices = [
  { id: 'local', kind: 'local', name: '本机旧名字', state: 'ready' },
  { id: 'A', kind: 'ssh', name: '服务器甲', state: 'ready' },
  { id: 'B', kind: 'ssh', name: '服务器乙', state: 'ready' },
  { id: 'off', kind: 'ssh', name: '已断开设备', state: 'disabled', enabled: false },
];
const member = (state, extra) => ({ deviceId: 'B', role: 'member', route: 'direct', state, reason: null, message: null, ...extra });
const state = extra => ({ homeDeviceId: 'A', locked: null, busy: false, devices: [{ deviceId: 'A', role: 'home', route: 'self', state: 'home', reason: null, message: null }, member('connected')], ...extra });
const ok = value => ({ ok: true, value });
const bad = (code, message = `后台原话 ${code}`) => ({ ok: false, error: { code, message } });
const deferred = () => { let resolve; const promise = new Promise(done => { resolve = done; }); return { promise, resolve }; };

failOnConsoleErrors();

const section = root => root.querySelector('[aria-labelledby="settings-hub-title"]');
const select = root => root.querySelector('#settings-hub');
const button = (root, name) => buttonIn(section(root), name);
const rows = root => all(section(root), 'li.settings-hub-device');
const restarts = root => all(section(root), 'p').find(node => node.textContent.startsWith('会重启：'))?.textContent;
const choose = async (root, id) => {
  const node = select(root), setter = Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value').set;
  await act(async () => { setter.call(node, id); node.dispatchEvent(new Event('change', { bubbles: true })); });
};
const press = async (root, name) => { await click(button(root, name)); await settled(); };
const api = async route => route === '/api/main-agent' ? { workspace: null } : route === '/api/delivery-flow' ? { default: null, projects: {} } : route === '/api/projects' ? [] : route.startsWith('/api/voice/') ? Promise.reject(Object.assign(new Error('not found'), { status: 404 })) : {};
const crew = { profile: { name: '测试用户' }, readWorkspaceArchives: async () => ({ archives: [], nextCursor: null }) };

async function page(t, props) {
  const view = await mount(h(GlobalSettingsPage, props)); t.after(view.unmount);
  return Object.assign(view, { root: view.container, update: async next => { props = { ...props, ...next }; await view.rerender(h(GlobalSettingsPage, props)); await settled(); } });
}

async function fixture(t, value = state(), overrides = {}) {
  const calls = [], listeners = new Set(); let reads = 0, unsubscribes = 0;
  const bridge = {
    getHub: async () => { reads++; return ok(value); },
    setHub: async id => { calls.push(['set', id]); return ok(state({ homeDeviceId: id })); },
    retryHub: async () => { calls.push(['retry']); return ok(state()); },
    onHubEvent(fn) { listeners.add(fn); return () => { listeners.delete(fn); unsubscribes++; }; },
    ...overrides,
  };
  const view = await page(t, { api, bridge, devices, workspaces: [], agents: {}, crew });
  return { view, root: view.container, calls, bridge, listeners, reads: () => reads, unsubscribes: () => unsubscribes, emit: next => act(async () => { for (const fn of listeners) fn(next); }) };
}

for (const [status, copy] of [['home', '主设备'], ['joining', '正在连到主设备…'], ['connected', '已连上主设备'], ['waiting', '正在连主设备：桥正在重连'], ['failed', '没连上：桥正在重连']]) {
  test(`显示表 state=${status} 展示状态和后台message`, async t => {
    const { root } = await fixture(t, state({ devices: [member(status, { message: '桥正在重连' })] })); await settled();
    assert.equal(rows(root)[0].textContent, `服务器乙${copy}`);
  });
  test(`显示表 relay 与 ${status} 同时展示，中转说明在状态之后`, async t => {
    const { root } = await fixture(t, state({ devices: [member(status, { route: 'relay', message: '桥正在重连' })] })); await settled();
    assert.equal(rows(root)[0].textContent, `服务器乙${copy}经这台电脑中转，电脑 App 开着时才连得上`);
  });
}
for (const reason of ['device_offline', 'backend_too_old', 'hand_written_config', 'key_failed', 'write_failed', 'restart_failed', 'not_a_service', 'tunnel_failed', 'home_unreachable']) {
  test(`reason=${reason} 不在界面翻译，原样显示message且按纯文本呈现`, async t => {
    const message = `原话 <img onerror="fixture"> ${reason}`;
    const { root } = await fixture(t, state({ devices: [member('failed', { reason, message })] })); await settled();
    assert.ok(section(root).textContent.includes(`没连上：${message}`));
    assert.ok(!section(root).querySelector('img'), 'the backend message is plain text');
  });
}

test('生死表：打开只读一次，初读前显示读取中；2分钟仅主agent轮询，Hub靠事件', async t => {
  const timers = new Map(), gate = deferred(); let clock = 0, reads = 0;
  t.mock.method(globalThis, 'setInterval', (fn, ms) => { timers.set(fn, { ms, next: clock + ms }); return fn; });
  t.mock.method(globalThis, 'clearInterval', fn => { timers.delete(fn); });
  const f = await fixture(t, state(), { getHub: async () => { reads++; await gate.promise; return ok(state()); } });
  assert.match(section(f.root).textContent, /正在读取中枢信息…/); assert.ok(!select(f.root), 'no picker before the first read');
  await settled(() => gate.resolve()); assert.equal(reads, 1); assert.equal(f.listeners.size, 1); assert.equal(select(f.root).value, 'A');
  assert.deepEqual([...timers.values()].map(timer => timer.ms), [10000]);
  for (clock = 10000; clock <= 120000; clock += 10000) for (const [fn, timer] of timers) if (clock >= timer.next) { timer.next += timer.ms; await settled(fn); }
  assert.equal(reads, 1);
  await f.emit(state({ homeDeviceId: 'local' })); assert.equal(select(f.root).value, 'local');
});

for (const [enabled, copy] of [[undefined, '正在读取中枢信息…'], [false, '这台电脑'], [true, '服务器']]) test(`老bridge生死表：homeEnabled=${enabled} 不读取或报错`, async t => {
  const bridge = { getHub: undefined, onHubEvent() { assert.fail('不得订阅'); } };
  const { root } = await page(t, { api, bridge, devices, workspaces: [], agents: {}, crew, homeEnabled: enabled }); await settled();
  assert.equal(section(root).textContent, `中枢${copy}`); assert.ok(!select(root), 'no picker without getHub');
});

test('getHub失败原话与重新读取；重新读取成功才出选择框', async t => {
  let calls = 0;
  const { root } = await fixture(t, state(), { getHub: async () => ++calls === 1 ? bad('read_failed', '读不到中枢原话') : ok(state()) }); await settled();
  assert.match(section(root).textContent, /读不到中枢原话/); assert.ok(!select(root), 'no picker after a failed read');
  await press(root, '重新读取'); assert.equal(select(root).value, 'A'); assert.equal(calls, 2);
  assert.doesNotMatch(section(root).textContent, /读不到中枢原话/);
});

for (const [failure, fail] of [['ok:false', () => bad('read_failed', '旧读失败原话')], ['throw', () => { throw Error('旧读失败原话'); }]]) {
  test(`getHub在途收到事件后${failure}，旧读失败不污染新HubState`, async t => {
    const read = deferred(); let reads = 0;
    const f = await fixture(t, state(), { getHub: async () => { reads++; await read.promise; return fail(); } });
    await f.emit(state({ homeDeviceId: 'local' })); assert.equal(select(f.root).value, 'local');
    await settled(() => read.resolve());
    assert.equal(select(f.root).value, 'local'); assert.doesNotMatch(section(f.root).textContent, /旧读失败原话/); assert.equal(reads, 1);
  });
  test(`getHub ${failure}且未收过HubState时保留原话和重新读取`, async t => {
    let reads = 0;
    const f = await fixture(t, state(), { getHub: async () => ++reads === 1 ? fail() : ok(state()) }); await settled();
    assert.match(section(f.root).textContent, /旧读失败原话/); assert.ok(!select(f.root), 'no picker after a failed read'); assert.ok(button(f.root, '重新读取'));
    await press(f.root, '重新读取'); assert.equal(select(f.root).value, 'A'); assert.doesNotMatch(section(f.root).textContent, /旧读失败原话/);
  });
}

for (const [failure, fail] of [['ok:false', () => bad('read_failed', '重读失败原话')], ['throw', () => { throw Error('重读失败原话'); }]]) {
  test(`重新读取在途收到事件后${failure}，保留新状态且不显示重读失败或重新读取`, async t => {
    const read = deferred(); let reads = 0;
    const f = await fixture(t, state(), { getHub: async () => { if (++reads === 1) return bad('read_failed', '初读失败原话'); await read.promise; return fail(); } }); await settled();
    assert.match(section(f.root).textContent, /初读失败原话/); assert.ok(!select(f.root), 'no picker after a failed read'); assert.ok(button(f.root, '重新读取'));
    await click(button(f.root, '重新读取')); assert.equal(reads, 2); assert.match(section(f.root).textContent, /正在读取中枢信息/);
    await f.emit(state({ homeDeviceId: 'B', devices: [{ ...state().devices[0], deviceId: 'B' }] }));
    assert.equal(select(f.root).value, 'B'); assert.ok(!button(f.root, '重新读取'), 'a pushed state hides the retry');
    await settled(() => read.resolve());
    assert.equal(select(f.root).value, 'B'); assert.doesNotMatch(section(f.root).textContent, /初读失败原话|重读失败原话/);
    assert.ok(!button(f.root, '重新读取'), 'a late failure does not bring the retry back'); assert.equal(reads, 2);
  });
}

test('getHub失败后推来新HubState，清旧读错；写失败保留到下一份新状态', async t => {
  const f = await fixture(t, state(), { getHub: async () => bad('read_failed', '读不到中枢原话'), setHub: async () => bad('write_failed', '写失败原话') }); await settled();
  assert.match(section(f.root).textContent, /读不到中枢原话/);
  await f.emit(state()); assert.equal(select(f.root).value, 'A'); assert.doesNotMatch(section(f.root).textContent, /读不到中枢原话/);
  await choose(f.root, 'B'); await press(f.root, '确认更换');
  assert.match(section(f.root).textContent, /写失败原话/); assert.equal(select(f.root).value, 'A');
  await f.emit(state({ homeDeviceId: 'B' })); assert.equal(select(f.root).value, 'B'); assert.doesNotMatch(section(f.root).textContent, /写失败原话/);
});

test('不设家确认只列当前已连接的成员乙丙，不列原家甲和断开设备', async t => {
  const f = await fixture(t, state({ devices: [state().devices[0], member('connected'), member('connected', { deviceId: 'C' }), member('failed', { deviceId: 'off' })] })); await settled();
  await f.view.update({ devices: [devices[1], devices[2], { id: 'C', name: '服务器丙', state: 'ready' }, devices[3]] });
  await choose(f.root, ''); assert.equal(restarts(f.root), '会重启：服务器乙、服务器丙');
});

test('选成员乙当家确认包含原家甲和新家乙；未设家选甲只列甲以外已连接设备', async t => {
  const f = await fixture(t); await settled(); await f.view.update({ devices: [devices[1], devices[2], devices[3]] });
  await choose(f.root, 'B'); assert.equal(restarts(f.root), '会重启：服务器甲、服务器乙');
  await press(f.root, '取消');
  await f.emit(state({ homeDeviceId: null, devices: [] })); await choose(f.root, 'A');
  assert.equal(restarts(f.root), '会重启：服务器乙');
});

test('locked：选择灰掉，原话可见，不列逐台且不写不重试', async t => {
  const f = await fixture(t, state({ locked: { reason: 'hand_written_config', message: '这份手写配置请手动改' }, devices: [member('failed')] })); await settled();
  assert.equal(select(f.root).disabled, true); assert.match(section(f.root).textContent, /这份手写配置请手动改/);
  assert.ok(!section(f.root).querySelector('.settings-hub-devices'), 'no device rows while locked'); assert.ok(!button(f.root, '重试'), 'no retry while locked');
  await choose(f.root, 'local'); assert.ok(!button(f.root, '确认更换'), 'no confirmation while locked'); assert.deepEqual(f.calls, []);
});

test('busy：选择和重试灰掉，正在切换，不得打开确认或调用重试', async t => {
  const f = await fixture(t, state({ busy: true, devices: [member('failed')] })); await settled();
  assert.equal(select(f.root).disabled, true); assert.equal(button(f.root, '重试').disabled, true); assert.match(section(f.root).textContent, /正在切换…/);
  await choose(f.root, 'local'); await press(f.root, '重试'); assert.ok(!button(f.root, '确认更换'), 'no confirmation while busy'); assert.deepEqual(f.calls, []);
});

test('null：不设被选中，空devices不列逐台或重试，仍能选择另一台', async t => {
  const f = await fixture(t, state({ homeDeviceId: null, devices: [] })); await settled();
  assert.equal(select(f.root).value, ''); assert.ok(!section(f.root).querySelector('.settings-hub-devices'), 'no device rows'); assert.ok(!button(f.root, '重试'), 'no retry');
  await choose(f.root, 'local'); assert.ok(button(f.root, '确认更换')); assert.deepEqual(f.calls, []);
});

test('null：残留failed逐台列出还没收拾好原话，重试一次后空回包清掉行和按钮', async t => {
  const calls = [];
  const f = await fixture(t, state({ homeDeviceId: null, devices: [member('failed', { reason: 'restart_failed', message: '撤出时后台重启失败' })] }), { retryHub: async () => { calls.push(['retry']); return ok(state({ homeDeviceId: null, devices: [] })); } }); await settled();
  assert.equal(select(f.root).value, ''); assert.ok(section(f.root).querySelector('.settings-hub-devices'));
  assert.equal(rows(f.root)[0].textContent, '服务器乙还没收拾好：撤出时后台重启失败');
  assert.doesNotMatch(section(f.root).textContent, /没连上：/); assert.ok(button(f.root, '重试')); assert.deepEqual(calls, []);
  await press(f.root, '重试'); assert.deepEqual(calls, [['retry']]); assert.equal(f.reads(), 1); assert.equal(select(f.root).value, '');
  assert.ok(!section(f.root).querySelector('.settings-hub-devices'), 'the empty reply clears the rows'); assert.ok(!button(f.root, '重试'), 'and the retry');
});

test('null且locked：残留failed仍不列逐台或重试', async t => {
  const f = await fixture(t, state({ homeDeviceId: null, locked: { reason: 'hand_written_config', message: '手写配置锁' }, devices: [member('failed')] })); await settled();
  assert.equal(select(f.root).value, ''); assert.equal(select(f.root).disabled, true); assert.match(section(f.root).textContent, /手写配置锁/);
  assert.ok(!section(f.root).querySelector('.settings-hub-devices'), 'no device rows while locked'); assert.ok(!button(f.root, '重试'), 'no retry while locked'); assert.deepEqual(f.calls, []);
});

test('选择另一台先确认、列会重启的成员，取消不写且原值不变', async t => {
  const f = await fixture(t); await settled(); await choose(f.root, 'A'); assert.ok(!button(f.root, '确认更换'), 'choosing the current home asks nothing');
  await choose(f.root, 'local'); assert.equal(select(f.root).value, 'A'); assert.deepEqual(f.calls, []);
  assert.match(f.root.textContent, /换主设备会重启这几台的后台，上面正在跑的鼠会被打断/);
  assert.match(f.root.textContent, /会重启：服务器甲、服务器乙/); assert.doesNotMatch(f.root.textContent, /会重启：[^。]*已断开设备/);
  await press(f.root, '取消'); assert.ok(!button(f.root, '确认更换'), 'cancel closes the confirmation'); assert.equal(select(f.root).value, 'A'); assert.deepEqual(f.calls, []);
});

for (const id of ['local', 'B', '']) test(`确认才调用一次setHub，参数=${id || 'null'}，回包前禁用且回包后按服务端落值`, async t => {
  const gate = deferred(), writes = [];
  const f = await fixture(t, state({ devices: [member('failed')] }), { setHub: id => { writes.push(id); return gate.promise; } }); await settled();
  await choose(f.root, id); const confirm = button(f.root, '确认更换');
  await act(async () => { confirm.click(); confirm.click(); }); assert.deepEqual(writes, [id || null]);
  assert.equal(select(f.root).value, 'A'); assert.equal(select(f.root).disabled, true); assert.equal(button(f.root, '重试').disabled, true);
  await settled(() => gate.resolve(ok(state({ homeDeviceId: id || null }))));
  assert.equal(select(f.root).value, id); assert.equal(select(f.root).disabled, false);
});

for (const code of ['busy', 'locked', 'device_offline', 'unknown_device', 'backend_too_old']) test(`setHub ${code}：原话显示且选择回原值，不追加读取`, async t => {
  const f = await fixture(t, state(), { setHub: async () => bad(code) }); await settled();
  await choose(f.root, 'B'); await press(f.root, '确认更换');
  assert.equal(select(f.root).value, 'A'); assert.equal(select(f.root).disabled, false); assert.match(section(f.root).textContent, new RegExp(`后台原话 ${code}`)); assert.equal(f.reads(), 1);
});

test('重试只在failed出现，连点只发一次，失败保原状态与原话，成功采用回包', async t => {
  const gate = deferred(); let writes = 0;
  const f = await fixture(t, state(), { retryHub: () => { writes++; return writes === 1 ? gate.promise : Promise.resolve(ok(state({ devices: [member('connected')] }))); } }); await settled();
  assert.ok(!button(f.root, '重试'), 'no retry without a failed device');
  await f.emit(state({ devices: [member('waiting')] })); assert.ok(!button(f.root, '重试'), 'waiting is not failed');
  await f.emit(state({ devices: [member('failed', { message: '原失败' })] })); const retry = button(f.root, '重试');
  await act(async () => { retry.click(); retry.click(); }); assert.equal(writes, 1); assert.equal(button(f.root, '重试').disabled, true);
  await settled(() => gate.resolve(bad('retry_failed', '重试失败原话')));
  assert.match(section(f.root).textContent, /没连上：原失败.*重试失败原话/); assert.equal(button(f.root, '重试').disabled, false);
  await press(f.root, '重试'); assert.equal(writes, 2); assert.match(section(f.root).textContent, /已连上主设备/); assert.ok(!button(f.root, '重试'), 'a connected reply hides the retry');
});

test('事件随时重画home/busy/state/relay/locked；离页真正取消订阅且旧回调无作用', async t => {
  const f = await fixture(t); await settled(); const callback = [...f.listeners][0];
  await f.emit(state({ homeDeviceId: 'B', busy: true, devices: [member('joining', { route: 'relay' })] }));
  assert.equal(select(f.root).value, 'B'); assert.equal(select(f.root).disabled, true); assert.match(section(f.root).textContent, /正在切换….*正在连到主设备….*经这台电脑中转/);
  await f.emit(state({ devices: [member('waiting', { message: '等桥重连' })] })); assert.equal(select(f.root).disabled, false); assert.match(section(f.root).textContent, /正在连主设备：等桥重连/);
  await f.emit(state({ locked: { reason: 'hand_written_config', message: '手写锁' } })); assert.equal(select(f.root).disabled, true); assert.match(section(f.root).textContent, /手写锁/);
  await f.view.unmount(); assert.equal(f.unsubscribes(), 1); assert.equal(f.listeners.size, 0);
  await act(async () => { callback(state({ homeDeviceId: 'local' })); });
});

test('设备清单增删即时更新选项，删除当前家不自行改HubState', async t => {
  const f = await fixture(t); await settled();
  assert.deepEqual([...select(f.root).options].map(node => [node.value, node.textContent]), [['', '不设（每台各用各的）'], ['local', '这台电脑'], ['A', '服务器甲'], ['B', '服务器乙'], ['off', '已断开设备']]);
  await f.view.update({ devices: [...devices.filter(d => d.id !== 'A'), { id: 'new', name: '新设备', kind: 'ssh', state: 'ready' }] });
  assert.equal(select(f.root).value, 'A'); assert.match(select(f.root).textContent, /A（已不在列表里）.*新设备/); assert.equal(f.reads(), 1);
  await f.emit(state({ homeDeviceId: null })); assert.equal(select(f.root).value, ''); assert.doesNotMatch(select(f.root).textContent, /已不在列表里/);
});

test('初读、事件与写回包按抵达次序取最近的HubState，不自行推测', async t => {
  const read = deferred(), write = deferred();
  const f = await fixture(t, state(), { getHub: () => read.promise, setHub: () => write.promise });
  await f.emit(state({ homeDeviceId: 'local' })); assert.equal(select(f.root).value, 'local');
  await settled(() => read.resolve(ok(state({ homeDeviceId: 'A' })))); assert.equal(select(f.root).value, 'A');
  await choose(f.root, 'B'); await click(button(f.root, '确认更换'));
  await f.emit(state({ homeDeviceId: 'local', busy: true })); assert.equal(select(f.root).value, 'local');
  await settled(() => write.resolve(ok(state({ homeDeviceId: 'B' })))); assert.equal(select(f.root).value, 'B');
  await f.emit(state({ homeDeviceId: null })); assert.equal(select(f.root).value, '');
});

for (const kind of ['busy', 'locked']) test(`确认框开着时事件变${kind}，不能继续提交，取消仍可用`, async t => {
  const f = await fixture(t); await settled(); await choose(f.root, 'B');
  await f.emit(state(kind === 'busy' ? { busy: true } : { locked: { reason: 'hand_written_config', message: '锁住了' } }));
  assert.equal(button(f.root, '确认更换').disabled, true); await press(f.root, '确认更换'); assert.deepEqual(f.calls, []);
  await press(f.root, '取消'); assert.ok(!button(f.root, '确认更换'), 'cancel still closes the confirmation');
});

test('bridge换了或卸载，旧读写不能污染新设置页，App级中枢不跟随设备disabled重读', async t => {
  const read = deferred(), write = deferred();
  const f = await fixture(t, state(), { getHub: () => read.promise, setHub: () => write.promise });
  await f.emit(state()); await choose(f.root, 'B'); await click(button(f.root, '确认更换'));
  const replacement = { ...f.bridge, getHub: async () => ok(state({ homeDeviceId: 'local' })) };
  await f.view.update({ bridge: replacement }); assert.equal(select(f.root).value, 'local'); assert.equal(select(f.root).disabled, false);
  await settled(() => { read.resolve(ok(state({ homeDeviceId: 'off' }))); write.resolve(ok(state({ homeDeviceId: 'B' }))); });
  assert.equal(select(f.root).value, 'local');
  await f.view.update({ disabled: true }); assert.equal(select(f.root).disabled, false);
});

test('版本那行：从源码跑说人话、点检查更新走 checkAppUpdate、六种状态各一句', async t => {
  const versions = { id: 'local', kind: 'local', state: 'ready', version: '9.0.1' };
  let push, checks = 0;
  const bridge = {
    getHub: async () => ok(state()),
    onHubEvent() { return () => {}; },
    getAppUpdate: async () => ({ supported: false, state: 'idle', version: null, error: null }),
    checkAppUpdate: async () => { checks += 1; return { supported: true, state: 'checking', version: null, error: null }; },
    onAppUpdate(listener) { push = listener; return () => { push = null; }; },
  };
  const view = await page(t, { api, bridge, devices: [versions], workspaces: [], agents: {}, crew }), root = view.root;
  const versionLine = () => all(root, 'p').find(node => node.textContent.startsWith('版本 '));
  const statusLine = () => versionLine().querySelector('span[role="status"]');
  const send = snapshot => act(async () => { push(snapshot); });
  await settled();
  assert.equal(versionLine().textContent, '版本 9.0.1 从源码运行，不自动更新');
  assert.ok(!buttonIn(root, '检查更新'), 'no check button when running from source');
  assert.equal(typeof push, 'function');
  const cases = [
    [{ state: 'checking' }, '正在检查…'],
    [{ state: 'latest' }, '已是最新'],
    [{ state: 'downloading', version: '9.0.2' }, '发现 9.0.2，正在下载…'],
    [{ state: 'ready', version: '9.0.2' }, '9.0.2 已下好，没在干活时会问你重启'],
    [{ state: 'error', version: null, error: '连不上公开仓，检查网络后再试。' }, '检查失败：连不上公开仓，检查网络后再试。'],
    [{ state: 'idle' }, ''],
  ];
  for (const [snapshot, copy] of cases) {
    await send({ supported: true, version: null, error: null, ...snapshot });
    assert.equal(statusLine() ? statusLine().textContent.trim() : '', copy, snapshot.state);
    assert.ok(buttonIn(root, '检查更新'), snapshot.state);
  }
  await send({ supported: true, state: 'latest', version: null, error: null });
  await click(buttonIn(root, '检查更新')); await settled();
  assert.equal(checks, 1);
  assert.equal(statusLine().textContent.trim(), '正在检查…');
  await view.unmount();
  assert.equal(push, null);
});

test('版本那行：已下好但手动检查失败，原因照说', async t => {
  let push;
  const bridge = { getHub: async () => ok(state()), onHubEvent() { return () => {}; },
    getAppUpdate: async () => ({ supported: true, state: 'idle', version: null, error: null }),
    checkAppUpdate: async () => ({ supported: true, state: 'ready', version: '9.0.2', error: '连不上公开仓，检查网络后再试。' }),
    onAppUpdate(listener) { push = listener; return () => { push = null; }; } };
  const { root } = await page(t, { api, bridge, devices: [{ id: 'local', kind: 'local', state: 'ready', version: '9.0.1' }], workspaces: [], agents: {}, crew });
  await settled();
  await act(async () => { push({ supported: true, state: 'ready', version: '9.0.2', error: '连不上公开仓，检查网络后再试。' }); });
  const status = all(root, 'p').find(node => node.textContent.startsWith('版本 ')).querySelector('span[role="status"]');
  assert.equal(status.textContent.trim(), '检查失败：连不上公开仓，检查网络后再试。');
});
