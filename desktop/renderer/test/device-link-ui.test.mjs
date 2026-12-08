import test from 'node:test';
import assert from 'node:assert/strict';
import React from 'react';
import { act, all, button, click, dispatch, failOnConsoleErrors, load, mount, settled, submit, type } from './dom-harness.mjs';
import { appHarness } from './app-harness.mjs';
import { deviceConnection } from '../src/deviceConnection.js';

failOnConsoleErrors();
const h = React.createElement;
const local = { id: 'local', name: '本机现用名字', kind: 'local', state: 'ready' };
const main = { id: 'link-main', name: '公司电脑', kind: 'link', role: 'main', state: 'ready' };
const member = { id: 'link-member', name: '另一台', kind: 'link', role: 'member', state: 'ready' };
const ok = value => ({ ok: true, value });
const bad = (code, message = `原话 ${code}`) => ({ ok: false, error: { code, message } });
const deferred = () => { let resolve; const promise = new Promise(done => { resolve = done; }); return { promise, resolve }; };
const cancel = () => new Event('cancel', { cancelable: true });
const press = async node => { await dispatch(node, new PointerEvent('pointerdown', { bubbles: true })); await click(node); };
const resolve = async (gate, value) => { await act(async () => { gate.resolve(value); }); await settled(); };

function stub(t, target, key, value) {
  const prior = Object.getOwnPropertyDescriptor(target, key);
  Object.defineProperty(target, key, { configurable: true, writable: true, value });
  t.after(() => { if (prior) Object.defineProperty(target, key, prior); else delete target[key]; });
}
const clipboard = (t, writeText) => stub(t, navigator, 'clipboard', { writeText });

async function view(t, file, props) {
  const Component = load(file), mounted = await mount(h(Component, props));
  t.after(mounted.unmount); await settled();
  const root = mounted.container;
  return {
    root,
    text: () => root.textContent,
    button: label => button(root, label),
    field: id => root.querySelector(`#${id}`),
    form: () => root.querySelector('form'),
    dialog: () => root.querySelector('dialog'),
    steps: () => all(root, 'ol[aria-label="关联进度"] li'),
    choice: title => all(root, 'button.device-add-choice').find(node => node.querySelector('strong')?.textContent === title),
    async update(next) { props = { ...props, ...next }; await mounted.rerender(h(Component, props)); await settled(); },
  };
}
const states = d => d.steps().map(node => node.dataset.state);

async function joinFixture(t, bridge, extra = {}) {
  const calls = [], source = { devices: () => [local, main] };
  const d = await view(t, 'DeviceLinkForm.jsx', { bridge, devices: [local, main], source, deviceClient: () => ({ api: async () => ({ window: 'main-window', problem: null }) }), onOpenMain: (...args) => calls.push(args), onClose() {}, ...extra });
  return Object.assign(d, { calls, fill: () => type(d.field('device-link-input'), '\n  fixture-complete-code \n'), submit: async () => { await submit(d.form()); await settled(); } });
}

test('出码：只有明确点击才索取，整段复制；重出失败不留旧码，关闭后不再可读', async t => {
  const gate = deferred(), copied = []; let issues = 0, closed = 0;
  clipboard(t, async value => copied.push(value));
  const bridge = { createDeviceLinkCode() { issues++; return issues === 1 ? gate.promise : Promise.resolve(bad('door_conflict', '这扇门被占用了')); } };
  const d = await view(t, 'DeviceLinkCodeDialog.jsx', { bridge, onClose: () => closed++ });
  assert.equal(issues, 0); assert.match(d.text(), /会打开这台的 Tailscale 门/);
  const issue = d.button('生成关联码'); await act(async () => { issue.click(); issue.click(); }); assert.equal(issues, 1);
  await dispatch(d.dialog(), cancel()); assert.equal(closed, 0);
  await resolve(gate, ok({ linkCode: 'fixture-whole-one-time-code', expiresAt: new Date(Date.now() + 86400000).toISOString() }));
  assert.match(d.text(), /只能用一次/); assert.match(d.text(), /重出会顶掉上一段/);
  await click(d.button('复制关联码')); await settled(); assert.deepEqual(copied, ['fixture-whole-one-time-code']); assert.ok(d.button('复制关联码')); assert.match(d.text(), /已复制/);
  await click(d.button('重出一段关联码')); await settled(); assert.match(d.text(), /这扇门被占用了/); assert.doesNotMatch(d.text(), /fixture-whole-one-time-code/); assert.equal(d.button('复制关联码') === undefined, true);
  await click(d.button('关闭')); assert.equal(closed, 1); assert.equal(issues, 2);
});

test('出码：按实际到期时间倒计时，过期以后即使拿旧点击回调也不复制', async t => {
  t.mock.timers.enable({ apis: ['setInterval', 'Date'], now: 1000 });
  const copied = []; clipboard(t, async value => copied.push(value));
  const d = await view(t, 'DeviceLinkCodeDialog.jsx', { bridge: { createDeviceLinkCode: async () => ok({ linkCode: 'fixture-expiring-code', expiresAt: new Date(11000).toISOString() }) }, onClose() {} });
  await click(d.button('生成关联码')); await settled(); assert.match(d.text(), /00:00:10/); const copy = d.button('复制关联码');
  t.mock.timers.setTime(11001); await click(copy); await settled();
  await act(async () => { t.mock.timers.tick(1000); }); await settled();
  assert.equal(d.button('复制关联码') === undefined, true); assert.deepEqual(copied, []); assert.ok(d.button('重新生成关联码')); assert.doesNotMatch(d.text(), /fixture-expiring-code/);
});

test('出码：复制旧码的晚回话不能给新一段贴上已复制', async t => {
  const copy = deferred(); let issue = 0;
  clipboard(t, () => copy.promise);
  const d = await view(t, 'DeviceLinkCodeDialog.jsx', { bridge: { createDeviceLinkCode: async () => ok({ linkCode: `fixture-generation-${++issue}`, expiresAt: new Date(Date.now() + 10000).toISOString() }) }, onClose() {} });
  await click(d.button('生成关联码')); await settled(); await click(d.button('复制关联码')); await click(d.button('重出一段关联码')); await settled(); await resolve(copy);
  assert.match(d.text(), /fixture-generation-2/); assert.doesNotMatch(d.text(), /已复制/); assert.ok(d.button('复制关联码'));
});

test('出码：剪贴板拒绝不显示已复制，仍保留可手动选择的整段', async t => {
  clipboard(t, async () => { throw Error('denied'); });
  const d = await view(t, 'DeviceLinkCodeDialog.jsx', { bridge: { createDeviceLinkCode: async () => ok({ linkCode: 'fixture-manual-copy', expiresAt: new Date(Date.now() + 10000).toISOString() }) }, onClose() {} });
  await click(d.button('生成关联码')); await settled(); await click(d.button('复制关联码')); await settled(); assert.doesNotMatch(d.text(), /已复制/); assert.match(d.text(), /剪贴板暂时不可用.*手动复制/); assert.match(d.text(), /fixture-manual-copy/);
});

test('关联：默认本机名、空码禁点；首尾换行去掉，真锁防双发，回话前没成功也没取消', async t => {
  const gate = deferred(), inputs = []; let closed = 0;
  const d = await joinFixture(t, { joinDeviceLink: (...args) => { inputs.push(args); return gate.promise; } }, { onClose: () => closed++ });
  assert.equal(d.field('device-link-name').value, local.name); assert.equal(d.button('关联并重起这台后台').disabled, true);
  assert.match(d.text(), /会重起这台的后台，正在跑的那一轮会被掐掉/); assert.match(d.text(), /会打开这台的 Tailscale 门/);
  await d.fill(); await type(d.field('device-link-name'), '  测试那台  ');
  const form = d.form(); await act(async () => { form.requestSubmit(); form.requestSubmit(); }); assert.deepEqual(inputs, [['fixture-complete-code', '测试那台']]); assert.equal(d.button('取消') === undefined, true); assert.doesNotMatch(d.text(), /已关联到主设备/);
  await dispatch(d.dialog(), cancel()); assert.equal(closed, 0);
  await resolve(gate, ok({ mainName: '公司电脑', memberOffer: { state: 'offered', message: '卡已递给主设备，等主设备收下。' } }));
  assert.match(d.text(), /卡已递给主设备，等主设备收下。/); assert.ok(d.button('去私聊主 agent')); assert.equal(d.field('device-link-input') === null, true);
});

test('C-003三行只按主进程进度打勾：读失败不补勾，全勾递卡时仍锁着，结束停止轮询', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const join = deferred(); let reply = ok({ operation: 'join', completedSteps: 0 }), reads = 0;
  const d = await view(t, 'DeviceLinkForm.jsx', { bridge: { joinDeviceLink: () => join.promise, getDeviceLink: async () => { reads++; return reply; } }, devices: [local], source: { devices: () => [local] }, onClose() {} });
  await type(d.field('device-link-input'), 'fixture-code'); await submit(d.form()); await settled();
  assert.deepEqual(states(d), ['waiting', 'waiting', 'waiting']); assert.equal(reads, 1);
  const tick = async () => { await act(async () => { t.mock.timers.tick(300); }); await settled(); };
  reply = ok({ operation: 'join', completedSteps: 2 }); await tick(); assert.deepEqual(states(d), ['done', 'done', 'waiting']);
  reply = bad('ipc_unavailable'); await tick(); assert.deepEqual(states(d), ['done', 'done', 'waiting']);
  reply = ok({ operation: 'join', completedSteps: 3 }); await tick(); assert.deepEqual(states(d), ['done', 'done', 'done']); assert.match(d.text(), /正在关联/); assert.equal(d.button('关闭') === undefined, true); assert.equal(d.button('去私聊主 agent') === undefined, true);
  assert.deepEqual(d.steps().map(node => node.textContent.slice(1)), ['已换到这台自己的钥匙', '两台互相看的设置已备好', '正在重起这台后台，等它接上主设备']);
  await resolve(join, ok({ memberOffer: { message: '已递卡' } })); const done = reads; await tick(); await tick(); assert.equal(reads, done); assert.ok(d.button('去私聊主 agent'));
});

test('C-003重试连接一开始前两行就是勾，不会再次用关联码', async t => {
  const retry = deferred(), read = deferred(); let joins = 0;
  const d = await joinFixture(t, { retryDeviceLink: () => retry.promise, joinDeviceLink() { joins++; }, getDeviceLink: () => read.promise }, { initialStatus: { address: 'https://fixture-main.test' } });
  await click(d.button('重试连接')); assert.deepEqual(states(d), ['done', 'done', 'waiting']); assert.equal(joins, 0);
  await resolve(read, ok({ operation: 'retry', completedSteps: 2 })); await resolve(retry, bad('not_connected')); assert.ok(d.button('重试连接'));
});

for (const code of ['invalid_pairing_code', 'unreachable', 'tailscale_not_installed', 'tailscale_not_running', 'tailscale_no_address', 'tailscale_lookup_failed', 'tailscale_peer_offline']) test(`关联失败${code}：只用后台统一人话，保留完整输入`, async t => {
  const d = await joinFixture(t, { joinDeviceLink: async () => bad(code, '这次后台给的人话，不拆码的原因') }); await d.fill(); await d.submit();
  assert.match(d.text(), /这次后台给的人话，不拆码的原因/); assert.equal(d.field('device-link-input').value, '\n  fixture-complete-code \n'); assert.equal(d.button('关联并重起这台后台').disabled, false); assert.equal(d.button('去私聊主 agent') === undefined, true);
});

for (const code of ['not_connected', 'restart_failed']) test(`重起后${code}：只重试连接，不再使用关联码，退出先确认`, async t => {
  let joins = 0, retries = 0, leaves = 0;
  const d = await joinFixture(t, { joinDeviceLink: async () => { joins++; return bad(code); }, retryDeviceLink: async () => { retries++; return ok({ memberOffer: { message: '主设备已收下。' } }); }, leaveDeviceLink: async () => { leaves++; return ok({}); } }); await d.fill(); await d.submit();
  assert.ok(d.button('退出这次连接')); assert.equal(leaves, 0); assert.match(d.text(), /不会自动重跑/); await click(d.button('重试连接')); await settled(); assert.equal(joins, 1); assert.equal(retries, 1); assert.match(d.text(), /主设备已收下/);
});

test('丢关联回话：先只读状态，未确认以前不能重复换码，已有设置改走连接重试', async t => {
  let joins = 0, reads = 0;
  const d = await joinFixture(t, { joinDeviceLink: async () => { joins++; return bad('local_backend_unavailable'); }, getDeviceLink: async () => { reads++; return ok({ linked: false, address: 'https://fixture.test' }); } }); await d.fill(); await d.submit();
  const before = reads;
  assert.ok(d.button('检查连接状态')); assert.equal(d.button('关联并重起这台后台') === undefined, true); await click(d.button('检查连接状态')); await settled(); assert.equal(reads, before + 1); assert.equal(joins, 1); assert.ok(d.button('重试连接'));
});

for (const result of [{ window: 'main-window', problem: null }, { window: null, problem: 'no_window' }]) test(`成功入口只用主设备现存主agent结果：${result.problem || '有窗口'}`, async t => {
  const asked = [];
  const d = await joinFixture(t, { joinDeviceLink: async () => ok({ memberOffer: { message: '已递卡' } }) }, { deviceClient: id => ({ api: async route => { asked.push([id, route]); return result; } }) }); await d.fill(); await d.submit(); await click(d.button('去私聊主 agent')); await settled();
  assert.deepEqual(asked, [[main.id, '/api/main-agent']]); assert.deepEqual(d.calls, [[main.id, result.window]]); assert.equal(d.root.querySelector('[role="alert"]') === null, true);
});

test('关联表单三种动作互挡；检查在途时下一次 Esc 不关框', async t => {
  const checkGate = deferred(), mainGate = deferred(), writes = [];
  let close = 0, reads = 0;
  const bridge = { joinDeviceLink: (...args) => { writes.push(args); return ok({ mainName: main.name }); }, getDeviceLink: () => { reads++; return checkGate.promise; } };
  const d = await joinFixture(t, bridge, { onClose: () => close++, deviceClient: () => ({ api: () => mainGate.promise }) });
  await d.fill();
  await d.update({ bridge: { ...bridge, joinDeviceLink: async () => bad('ipc_unavailable') } });
  await d.submit();
  const check = d.button('检查连接状态'), form = d.form(), before = reads;
  await act(async () => { check.click(); check.click(); form.requestSubmit(); });
  await dispatch(d.dialog(), cancel());
  assert.equal(close, 0); assert.equal(reads, before + 1); assert.deepEqual(writes, []);
  await resolve(checkGate, ok({ operation: null, address: null }));
  await d.update({ bridge }); await d.submit();
  const open = d.button('去私聊主 agent'), opened = reads;
  await act(async () => { open.click(); open.click(); form.requestSubmit(); });
  assert.equal(reads, opened); assert.equal(writes.length, 1); assert.deepEqual(d.calls, []);
  await resolve(mainGate, { window: 'fixture-main', problem: null });
  assert.deepEqual(d.calls, [[main.id, 'fixture-main']]);
});

for (const [file, label, method, target] of [['DeviceLinkLeaveDialog.jsx', '退出连接并重起这台后台', 'leaveDeviceLink', undefined], ['CancelMemberDialog.jsx', '取消关联这台', 'cancelMemberDevice', member.id]]) test(`${file}：取消零写、确认只动指定那台，失败留着，成功回话以前不先报完成`, async t => {
  const gate = deferred(), calls = [], completed = []; let closed = 0;
  const d = await view(t, file, { bridge: { [method]: (...args) => { calls.push(args); return gate.promise; } }, device: member, mainName: main.name, onClose: () => closed++, onDone: value => completed.push(value) });
  await click(d.button('取消')); assert.equal(closed, 1); assert.deepEqual(calls, []);
  const confirm = d.button(label); await act(async () => { confirm.click(); confirm.click(); }); assert.deepEqual(calls, target ? [[target]] : [[]]); assert.deepEqual(completed, []);
  await dispatch(d.dialog(), cancel()); assert.equal(closed, 1);
  await resolve(gate, bad('fixture_failure', '后台没答应，原记录保留')); assert.match(d.text(), /后台没答应，原记录保留/); assert.deepEqual(completed, []); assert.equal(d.button(label).disabled, false);
  await d.update({ bridge: { [method]: async () => ok({ message: '完成了' }) } }); await click(d.button(label)); await settled(); assert.deepEqual(completed, [{ message: '完成了' }]);
});

test('C-008退出说明不点名在被取消后已不存在的按钮', async t => {
  const d = await view(t, 'DeviceLinkLeaveDialog.jsx', { bridge: {}, mainName: main.name, onClose() {}, onDone() {} });
  const content = d.text();
  assert.match(content, /主设备上的记录不会在这里删/);
  assert.match(content, /需要收回关联或删掉旧记录时.*设备 → 已关联设备.*处理/);
  assert.doesNotMatch(content, /里取消关联这台/);
});

test('两类清单：本机只是标记、方式是小字；关联行⋯里不出普通断开删掉，旧记录只可删记录', async t => {
  const cancelled = [], deleted = [], ssh = { id: 'ssh-one', name: '服务器', kind: 'ssh', sshTarget: 'fixture-host', state: 'ready' }, old = { ...member, id: 'old', name: '旧电脑', revoked: true, enabled: false, state: 'offline', reason: 'revoked' };
  const d = await view(t, 'ConnectionDevices.jsx', { devices: [local, main, member, ssh, old], source: { remove: async id => deleted.push(id) }, linked: true, onSelect() {}, onLeave: () => cancelled.push(main.id), onCancelMember: value => cancelled.push(value.id) });
  const moreItems = async name => { await press(d.button(`${name}的更多操作`)); return Object.fromEntries(all(d.root, '[role="menuitem"]').map(node => [node.textContent, { onSelect: async () => { await click(node); await settled(); } }])); };
  assert.deepEqual(all(d.root, 'h3').map(node => node.textContent), ['主设备', '已关联设备']);
  for (const item of [main, member]) { const labels = Object.keys(await moreItems(item.name)); assert.equal(labels.some(label => /断开|删掉/.test(label)), false); assert.ok(labels.includes('改名')); }
  assert.deepEqual(Object.keys(await moreItems('旧电脑')), ['删掉这条记录…']);
  await (await moreItems(main.name))['退出连接…'].onSelect(); await (await moreItems(member.name))['取消关联这台…'].onSelect(); assert.deepEqual(cancelled, [main.id, member.id]);
  await (await moreItems('旧电脑'))['删掉这条记录…'].onSelect(); assert.deepEqual(deleted, []); await click(d.button('确认删掉')); await settled(); assert.deepEqual(deleted, ['old']);
  assert.equal(deviceConnection({ ...main, state: 'offline', reason: 'revoked' }).text, '主设备已取消这台的关联'); assert.equal(deviceConnection(old).text, '已取消关联'); assert.equal(deviceConnection({ ...main, state: 'offline', reason: 'revoked' }).retry, false);
});

test('添加设备：读失败不猜未关联；已有半截设置不出码、仍能退出；撤销后指去行⋯退出', async t => {
  let value = bad('read_failed', '读不到这台关联状态'), left = 0;
  const d = await view(t, 'DeviceLinkPanel.jsx', { bridge: { getDeviceLink: async () => value }, devices: [local], source: {}, onSelect() {}, onLeave: () => left++, onClose() {} });
  assert.match(d.text(), /读不到这台关联状态/); assert.ok(d.choice('用 SSH 连一台服务器')); assert.equal(d.choice('让另一台电脑关联到这台') === undefined, true); assert.equal(d.choice('把这台关联到主设备') === undefined, true);
  value = ok({ linked: false, address: 'https://fixture-main.test' }); await click(d.button('重新读取关联状态')); await settled();
  assert.equal(d.choice('让另一台电脑关联到这台') === undefined, true); await click(d.button('退出连接')); assert.equal(left, 1); assert.ok(d.button('查看连接状态'));
  await d.update({ devices: [local, { ...main, state: 'offline', reason: 'revoked' }] }); assert.match(d.text(), /主设备已取消这台的关联.*「⋯」里退出连接/); assert.equal(d.button('退出连接') === undefined, true); assert.equal(d.button('查看连接状态') === undefined, true);
});

test('添加设备：没关联时给两种关联；有未撤成员时不能再关联到主设备；已关联时指去行⋯', async t => {
  const d = await view(t, 'DeviceLinkPanel.jsx', { bridge: { getDeviceLink: async () => ok({ linked: false, address: null }) }, devices: [local], source: {}, onSelect() {}, onLeave() {}, onClose() {} });
  assert.equal(d.choice('让另一台电脑关联到这台').disabled, false); assert.equal(d.choice('把这台关联到主设备').disabled, false);
  await click(d.choice('让另一台电脑关联到这台')); assert.ok(d.button('生成关联码')); await click(d.button('关闭')); await settled();
  await d.update({ devices: [local, member] }); assert.equal(d.choice('把这台关联到主设备').disabled, true);
  await d.update({ devices: [local, main] }); assert.match(d.text(), /已关联到主设备「公司电脑」.*「⋯」里/); assert.equal(d.choice('让另一台电脑关联到这台') === undefined, true); assert.equal(d.button('查看连接状态') === undefined, true);
});

test('首次引导与日常入口共用同一表单，本机按钮普通，关联后进私聊先记下要开的主窗', async t => {
  const source = { localBridge: () => ({ joinDeviceLink: async () => ok({ mainName: main.name }) }), devices: () => [local, main] }, destinations = [], saved = [];
  const device = await view(t, 'OnboardingDevice.jsx', { source, devices: [local], onChoose() {}, onOpenMain() {} });
  assert.equal(device.button('就这台电脑').dataset.uiControl, 'button'); await click(device.button('关联到主设备')); assert.ok(device.root.querySelector('dialog[aria-labelledby="device-link-join-title"]'));
  const shell = await view(t, 'Onboarding.jsx', { record: { deviceId: 'local', step: 'device' }, client: { deviceId: 'local' }, source, devices: [local, main], deviceClient: () => ({ api: async () => ({ window: 'main-window', problem: null }) }), save: value => saved.push(value), onHome() {}, onSelectDevice: (...args) => destinations.push(args) });
  await click(shell.button('关联到主设备')); await type(shell.field('device-link-input'), 'fixture-code'); await submit(shell.form()); await settled(); await click(shell.button('去私聊主 agent')); await settled();
  assert.deepEqual(saved, [{ deviceId: main.id, step: 'device', mainWindowId: 'main-window' }]); assert.deepEqual(destinations, [[main.id, { name: 'conversation', windowId: 'main-window' }]]);
});

for (const [window, late] of [['x', false], ['x', true], ['gone', false]]) test(`引导选已关联的设备：主窗 ${window}${late ? '、名册晚到' : ''}，真进了主窗才算引导走完`, async t => {
  const key = 'mousecrew:onboarding', gate = deferred();
  localStorage.setItem(key, JSON.stringify({ version: 1, state: 'active', step: 'device', deviceId: '' })); t.after(() => localStorage.removeItem(key));
  const a = await appHarness(t, { reply: async ({ id, route }) => {
    if (id === 'B' && route === '/api/agents/status' && late) await gate.promise;
    if (id === 'B' && route === '/api/main-agent') return Response.json({ workspace: 'desk', window, problem: null });
  } });
  await a.roster([{ id: 'local', name: 'local', kind: 'local', state: 'ready', enabled: true, capabilities: ['login', 'agent-live-feed'] }, { id: 'B', name: 'B', kind: 'link', role: 'main', state: 'ready', enabled: true, capabilities: ['login', 'agent-live-feed'] }]);
  await act(async () => button(a.app('local'), 'B · 已连接').click()); await a.settle();
  const state = () => JSON.parse(localStorage.getItem(key)).state;
  if (late) { assert.equal(state(), 'active'); await act(async () => gate.resolve()); await a.settle(); }
  const tree = a.app('B'); assert.equal(tree.hidden, false);
  assert.equal(!!tree.querySelector('.private-caption'), window === 'x'); assert.equal(!!tree.querySelector('.dashboard-surface'), window !== 'x');
  assert.equal(state(), window === 'x' ? 'done' : 'active');
  assert.equal(!!button(document.body, '回到引导'), window !== 'x');
});

for (const windowId of ['x', 'no-longer-a-window', 'toString', null]) test(`C-002跨设备导航：${windowId || '没读到窗口'}，只进名册存在的私聊，否则主设备默认页`, async t => {
  let restore; t.after(() => restore?.());
  const a = await appHarness(t, { bridge: { getDeviceLink: async () => ok({ linked: false, address: null, operation: null }), joinDeviceLink: async () => ok({ mainName: 'B' }) } });
  const fake = globalThis.fetch; restore = () => { globalThis.fetch = fake; };
  globalThis.fetch = async (url, options = {}) => {
    if (new URL(url).pathname !== '/api/main-agent') return fake(url, options);
    a.requests.push({ id: 'B', route: '/api/main-agent', options });
    return Response.json(windowId ? { window: windowId, problem: null } : { window: null, problem: 'no_window' });
  };
  const home = a.app('local');
  await click(home.querySelector('button.connection-trigger')); await click(button(home, '＋ 添加设备…')); await a.settle();
  await click(all(document, 'button.device-add-choice').find(node => node.querySelector('strong')?.textContent === '把这台关联到主设备'));
  await type(document.getElementById('device-link-input'), 'fixture-code'); await submit(document.getElementById('device-link-input').form); await a.settle();
  await a.roster([{ id: 'local', name: 'local', kind: 'local', state: 'ready', enabled: true, capabilities: ['login', 'agent-live-feed'] }, { id: 'B', name: 'B', kind: 'link', role: 'main', state: 'ready', enabled: true, capabilities: ['login', 'agent-live-feed'] }]);
  await click(button(document.body, '去私聊主 agent')); await a.settle();
  const tree = a.app('B'); assert.equal(tree.hidden, false); assert.equal(!!tree.querySelector('.private-caption'), windowId === 'x'); assert.equal(!!tree.querySelector('.dashboard-surface'), windowId !== 'x');
  assert.ok(a.requests.some(request => request.route === '/api/main-agent'));
  assert.equal(a.requests.some(request => request.options.method === 'POST'), false);
});
