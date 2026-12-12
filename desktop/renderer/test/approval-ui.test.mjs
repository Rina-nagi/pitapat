import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { controlNodes as nodes, controlReact, controlLoader } from './control-fixture.mjs';
import { load as loadLive, mount } from './dom-harness.mjs';
const require = createRequire(import.meta.url);
const { buildSync } = require('esbuild');
const codes = new Map();
function load(file, hooks = React, environment = {}) {
  if (!codes.has(file)) codes.set(file, buildSync({ entryPoints: [fileURLToPath(new URL(`../src/${file}`, import.meta.url))], bundle: true, platform: 'node', format: 'cjs', write: false, external: ['react', 'react-dom'], loader: controlLoader }).outputFiles[0].text);
  const module = { exports: {} };
  vm.runInNewContext(codes.get(file), { module, exports: module.exports, AbortController, require: name => name === 'react' ? controlReact(hooks) : require(name), document: { activeElement: { focus() {} } }, ...environment });
  return module.exports.default;
}
const text = node => typeof node === 'string' ? node : React.Children.toArray(node?.props?.children).map(text).join('');
function mounted(file, initial, environment = {}) {
  const slots = [], cleanups = [], listeners = new Map(); let cursor = 0, effects = [], props = { onReadKimiCu: async () => ({ installed: false }), ...initial };
  const hooks = { ...React,
    useImperativeHandle(ref, create) { cursor++; if (ref) ref.current = create(); },
    useState(value) { const i = cursor++; if (!(i in slots)) slots[i] = value; return [slots[i], update => slots[i] = typeof update === 'function' ? update(slots[i]) : update]; },
    useRef(value) { const i = cursor++; return slots[i] ||= { current: value }; },
    useEffect(fn, deps) { const i = cursor++; if (!slots[i] || deps.some((item, at) => !Object.is(item, slots[i][at]))) { slots[i] = deps; effects.push(fn); } },
  };
  hooks.useLayoutEffect = hooks.useEffect;
  const Component = load(file, hooks, { window: { addEventListener: (name, fn) => listeners.set(name, fn), removeEventListener: name => listeners.delete(name) }, ...environment });
  function render(next) {
    if (next) props = { ...props, ...next }; cursor = 0; effects = [];
    const tree = Component(props);
    for (const node of nodes(tree)) if (node.props?.ref) node.props.ref.current ||= { showModal() {}, close() {} };
    for (const effect of effects) { const cleanup = effect(); if (cleanup) cleanups.push(cleanup); }
    return tree;
  }
  return { render, focus: () => listeners.get('focus')?.(), close: () => cleanups.forEach(fn => fn()), button: label => nodes(render()).find(node => node.type === 'button' && (text(node) === label || node.props['aria-label'] === label)), switch: id => nodes(render()).find(node => node.props?.['aria-labelledby'] === id) };
}
const request = { requestId: 'r1', tool: 'mcp__docs__read', title: 'Read selected document', source: 'mcp', server: 'Claude Docs', input: { document: '<draft>' } };
const Card = load('ApprovalCard.jsx');

test('approval card names the window and MCP server, escapes parameters, and retires every resolved outcome', () => {
  const markup = renderToStaticMarkup(React.createElement(Card, { name: 'Example', request, onAnswer() {} }));
  assert.match(markup, /Example · 工具确认/); assert.match(markup, /MCP · Claude Docs/); assert.match(markup, /&lt;draft&gt;/); assert.match(markup, /查看参数/);
  for (const decision of ['allow', 'deny', 'allow_session', 'cancelled', 'resolved']) {
    const html = renderToStaticMarkup(React.createElement(Card, { name: 'Example', request: { ...request, decision }, onAnswer() {} }));
    assert.doesNotMatch(html, /<button/); assert.doesNotMatch(html, /data-approval-pending/);
  }
});

test('the three buttons send only their corresponding decision', async () => {
  for (const [label, decision] of [['允许', 'allow'], ['拒绝', 'deny'], ['这次会话都允许这个工具', 'allow_session']]) {
    const calls = []; const h = mounted('ApprovalCard.jsx', { name: 'Example', request, onAnswer: async value => calls.push(value) });
    h.render(); await h.button(label).props.onClick(); assert.deepEqual(calls, [decision]);
  }
});

test('pending/disconnected cards cannot answer twice and a failed save exposes retry', async () => {
  let reject; let count = 0;
  const h = mounted('ApprovalCard.jsx', { name: 'Example', request, onAnswer: () => { count++; return new Promise((_resolve, no) => reject = no); } });
  h.render(); const button = h.button('允许'); const pending = button.props.onClick();
  await button.props.onClick(); assert.equal(count, 1);
  assert.ok(nodes(h.render()).filter(node => node.type === 'button').every(node => node.props.disabled));
  reject(new Error('Offline')); await pending;
  assert.match(text(h.render()), /Offline/); assert.equal(h.button('允许').props.disabled, false);
  h.render({ disabled: true }); await h.button('允许').props.onClick(); assert.equal(count, 1);
  h.render({ request: { ...request, decision: 'cancelled' } });
  assert.equal(nodes(h.render()).filter(node => node.type === 'button').length, 0);
});

const flush = async () => { for (let i = 0; i < 20; i++) await Promise.resolve(); };
const settings = { name: 'Example', permissions: 'ask', kimiCu: true, onClose() {} };

for (const [label, props, expected] of [
  ['pi', { runner: 'pi', provider: 'kimi-coding', model: 'kimi-k3' }, 'pi · Kimi · kimi-k3'],
  ['Claude default', { runner: 'claude', provider: 'claude', capabilities: { modelRequired: false }, model: null, launchReady: true }, 'Claude · 默认模型'],
  ['Claude explicit', { runner: 'claude', provider: 'claude', model: 'claude-example' }, 'Claude · claude-example'],
  ['missing model', { runner: 'pi', provider: 'unknown-provider' }, 'pi · unknown-provider · —'],
  ['unread Claude', { runner: 'claude', provider: 'claude', model: null, launchReady: false }, 'Claude · —'],
  ['missing fields', { provider: '' }, '— · — · —'],
]) test(`brain summary ${label} uses only public window fields`, () => {
  const h = mounted('WindowSettings.jsx', { ...settings, transport: 'local', ...props, apiKey: 'DO-NOT-SHOW' });
  const tree = h.render(), summary = nodes(tree).find(n => n.props['aria-label'] === '当前模型');
  assert.equal(text(summary), expected); assert.doesNotMatch(renderToStaticMarkup(tree), /DO-NOT-SHOW/); h.close();
});
for (const transport of ['remote', 'terminal', undefined]) test(`non-local transport ${transport} has no brain section or provider request`, async () => {
  let called = false; const h = mounted('WindowSettings.jsx', { ...settings, transport, runner: 'pi', provider: 'deepseek', client: { device: () => ({ state: 'ready', capabilities: ['login'] }), api: () => { called = true; } } });
  assert.doesNotMatch(text(h.render()), /脑子|换模型/); await flush(); assert.equal(called, false); h.close();
});
test('brain summary reads the window device provider name, ignores late replies, and falls back to id on failure', async () => {
  let resolve, revision = 0;
  const calls = [], client = { device: () => ({ state: 'ready', capabilities: ['login'] }), revision: () => revision, api: route => { calls.push(route); return new Promise(yes => { resolve = yes; }); } };
  const h = mounted('WindowSettings.jsx', { ...settings, transport: 'local', runner: 'pi', provider: 'custom', model: 'model', client });
  h.render(); resolve({ providers: [{ id: 'custom', name: 'Custom Provider', account: 'PRIVATE-ACCOUNT', apiKey: 'DO-NOT-SHOW' }] }); await flush();
  assert.match(text(h.render()), /pi · Custom Provider · model/); assert.doesNotMatch(text(h.render()), /PRIVATE-ACCOUNT|DO-NOT-SHOW/);
  h.render({ provider: 'next' }); revision++; resolve({ providers: [{ id: 'next', name: 'stale' }] }); await flush(); assert.match(text(h.render()), /pi · next · model/);
  client.api = async () => { throw Error('offline'); }; h.render({ provider: 'third' }); await flush(); assert.match(text(h.render()), /pi · third · model/);
  assert.deepEqual(calls, ['/api/login/providers', '/api/login/providers']); h.close();
});
test('brain summary names the account from the login provider list and says what changing can do', async () => {
  const client = { device: () => ({ state: 'ready', capabilities: ['login'] }), revision: () => 0, api: async () => ({ providers: [{ id: 'claude', name: 'Claude', accounts: [{ id: 'second', name: 'second@example.test' }] }] }) };
  const offline = { ...client, api: async () => { throw Error('offline'); } };
  for (const [account, expected, device] of [['second', 'Claude · second@example.test · opus', client], [undefined, 'Claude · 默认号 · opus', client], ['second', 'Claude · second · opus', offline], [undefined, 'Claude · opus', offline]]) {
    const h = mounted('WindowSettings.jsx', { ...settings, transport: 'local', runner: 'claude', provider: 'claude', model: 'opus', account, client: device });
    h.render(); await flush();
    assert.equal(text(nodes(h.render()).find(n => n.props['aria-label'] === '当前模型')), expected);
    assert.match(text(h.render()), /可以换型号、切换账号、登一个新号，或换成其他服务商/); h.close();
  }
});
test('brain button calls existing flow entry', () => {
  let calls = 0; const h = mounted('WindowSettings.jsx', { ...settings, transport: 'local', runner: 'pi', onChangeBrain: () => calls++ });
  h.render(); const button = h.button('换模型'); assert.equal(button.props.disabled, false); button.props.onClick(); assert.equal(calls, 1); h.close();
});

test('mobile settings require permission confirmation, hide computer-only controls and retain save failures', async () => {
  const calls = []; let reads = 0;
  const h = mounted('WindowSettings.jsx', { ...settings, mobile: true, runner: 'pi', transport: 'local', provider: 'custom', model: 'example', client: { revision: () => 0, device() { throw Error('no login reads'); } }, onChangeBrain() { throw Error('no brain change'); }, onReadKimiCu: async () => { reads++; return { installed: true }; }, onSave: async value => { calls.push(value); if (calls.length === 1) throw Error('Disk full'); return {}; } });
  const tree = h.render(); await flush(); assert.equal(reads, 0); h.focus(); assert.equal(reads, 0);
  assert.doesNotMatch(renderToStaticMarkup(tree), /KimiCU|kimi-cu-label/);
  assert.equal(nodes(tree).find(n => n.type?.name === 'SettingsTabs').props.note, '仅用于这个窗口');
  assert.equal(nodes(tree).some(n => n.type === 'legend'), false);
  assert.equal(h.switch('local-mcp-label'), undefined);
  assert.equal(text(nodes(tree).find(n => n.props['aria-label'] === '当前模型')), 'pi · custom · example');
  assert.doesNotMatch(text(tree), /改的是电脑上同一只小机的设置|换模型 \/ 登录 \/ 换钥匙回电脑上做/);
  h.switch('permission-label').props.onClick(); assert.equal(calls.length, 0); assert.match(text(h.render()), /关掉以后它可能不问你就直接动手，确定吗？/);
  h.button('取消').props.onClick(); assert.equal(calls.length, 0); assert.equal(h.switch('permission-label').props['aria-checked'], true);
  h.switch('permission-label').props.onClick(); await h.button('确定关闭').props.onClick(); assert.equal(calls.length, 1); assert.match(text(h.render()), /Disk full/); assert.equal(h.switch('permission-label').props['aria-checked'], true);
  h.switch('permission-label').props.onClick(); await h.button('确定关闭').props.onClick(); assert.equal(calls.length, 2); assert.equal(calls[1].permissions, 'never');
  h.render({ permissions: 'never' }); await h.switch('permission-label').props.onClick(); assert.equal(calls[2].permissions, 'ask'); assert.equal(h.button('确定关闭'), undefined); h.close();
});

test('SSH settings explain unavailable KimiCU without detection, switches or installation', async () => {
  for (const withReader of [false, true]) {
    let reads = 0;
    const h = mounted('WindowSettings.jsx', { ...settings, client: { device: () => ({ kind: 'ssh' }) }, onReadKimiCu: withReader ? async () => { reads++; return { installed: false }; } : undefined });
    h.render(); await flush(); await h.focus();
    const row = nodes(h.render()).find(node => node.props.className === 'window-setting-row' && text(node).includes('KimiCU'));
    assert.ok(row); assert.match(text(row), /只在这台电脑的工位上有/); assert.equal(text(h.switch('kimi-cu-label')), '这台没有');
    assert.equal(nodes(row).some(node => node.type === 'button'), false);
    assert.equal(h.button('未安装 · 安装'), undefined); assert.equal(h.button('打开终端安装'), undefined); assert.equal(h.button('重新检测'), undefined);
    assert.equal(reads, 0); h.close();
  }
});

test('local KimiCU keeps its switch and missing local bridge is not a remote device', async () => {
  const calls = [], client = { device: () => ({ kind: 'local' }) };
  const h = mounted('WindowSettings.jsx', { ...settings, client, onReadKimiCu: async () => ({ installed: true }), onSave: async value => calls.push(value) });
  h.render(); await flush();
  assert.equal(h.switch('kimi-cu-label').props.role, 'switch'); assert.doesNotMatch(text(h.render()), /这台没有/);
  await h.switch('kimi-cu-label').props.onClick(); assert.equal(calls[0].kimiCu, false); h.close();
  for (const device of [{ kind: 'local' }, { kind: 'other' }, undefined]) {
    const old = mounted('WindowSettings.jsx', { ...settings, client: { device: () => device }, onReadKimiCu: undefined });
    assert.doesNotMatch(text(old.render()), /KimiCU|这台没有/); old.close();
  }
});

test('settings without mobile flag keep desktop DOM and immediate permission save', async () => {
  const calls = [], h = mounted('WindowSettings.jsx', { ...settings, transport: 'local', onSave: async value => calls.push(value) });
  const html = renderToStaticMarkup(h.render()); assert.equal(html, renderToStaticMarkup(h.render({ mobile: false })));
  assert.match(html, /仅用于这个窗口/); assert.match(html, /kimi-cu-label/); assert.ok(h.button('换模型')); assert.doesNotMatch(html, /本机 MCP/);
  await h.switch('permission-label').props.onClick(); assert.equal(calls[0].permissions, 'never'); assert.equal(h.button('确定关闭'), undefined); h.close();
});

test('both switches save their own setting; queued restart and never consequences are shown', async () => {
  const calls = []; const h = mounted('WindowSettings.jsx', { ...settings, onReadKimiCu: async () => ({ installed: true }), onSave: async value => { calls.push(value); return { restart: { queued: true } }; } });
  h.render(); await flush();
  for (const id of ['permission-label', 'kimi-cu-label']) await h.switch(id).props.onClick();
  assert.deepEqual(JSON.parse(JSON.stringify(calls)), [{ permissions: 'never' }, { kimiCu: false }]);
  assert.match(text(h.render()), /不经确认直接执行，包括发消息、改文件/);
  assert.match(text(h.render()), /等这一轮结束后生效/);
  assert.doesNotMatch(text(h.render()), /样例|还没接上|未安装/);
  h.close();
});

test('installation requires visible disclosure, calls the bridge once, and focus rechecks detection', async () => {
  let installed = false, resolveInstall, calls = 0;
  const h = mounted('WindowSettings.jsx', { ...settings, onReadKimiCu: async () => ({ installed }), onInstallKimiCu: () => { calls++; return new Promise(resolve => resolveInstall = resolve); } });
  h.render(); await flush(); h.button('未安装 · 安装').props.onClick();
  assert.equal(calls, 0);
  assert.match(text(h.render()), /月之暗面/); assert.match(text(h.render()), /辅助功能/); assert.match(text(h.render()), /屏幕录制/); assert.match(text(h.render()), /电脑密码/);
  const button = h.button('打开终端安装'), pending = button.props.onClick(); await button.props.onClick(); assert.equal(calls, 1);
  resolveInstall({ opened: true }); await pending;
  assert.match(text(h.render()), /完成后回到 App/); assert.equal(h.switch('kimi-cu-label')?.type, undefined);
  installed = true; await h.focus(); assert.equal(h.switch('kimi-cu-label').props['aria-checked'], true);
  assert.equal(h.button('未安装 · 安装'), undefined); h.close();
});

test('Windows installation copy names PowerShell and drops the macOS permissions', async () => {
  const h = mounted('WindowSettings.jsx', { ...settings, onReadKimiCu: async () => ({ installed: false }), onInstallKimiCu: async () => ({ opened: true }) }, { navigator: { platform: 'Win32' } });
  h.render(); await flush(); h.button('未安装 · 安装').props.onClick();
  const label = text(h.render());
  assert.match(label, /PowerShell 窗口/); assert.doesNotMatch(label, /辅助功能|屏幕录制|电脑密码|安装终端/);
  await h.button('打开 PowerShell 窗口安装').props.onClick();
  assert.match(text(h.render()), /已打开 PowerShell 窗口。装完回到 App/);
  h.close();
});

test('detection failure is not an uninstalled result, retries and stale focus responses are safe', async () => {
  const reads = [];
  const h = mounted('WindowSettings.jsx', { ...settings, onReadKimiCu: () => new Promise((resolve, reject) => reads.push({ resolve, reject })) });
  h.render(); assert.equal(h.button('未安装 · 安装'), undefined);
  reads[0].reject(new Error('Offline')); await flush();
  assert.match(text(h.render()), /Offline/); assert.equal(h.button('未安装 · 安装'), undefined);
  const retry = h.button('重新检测').props.onClick();
  const focus = h.focus(); reads[2].resolve({ installed: true }); await focus;
  reads[1].resolve({ installed: false }); await retry;
  assert.ok(h.switch('kimi-cu-label')); assert.equal(h.button('未安装 · 安装'), undefined);
  h.close(); assert.equal(h.focus(), undefined);
});

test('failed installation can be retried without claiming successful installation', async () => {
  let count = 0;
  const h = mounted('WindowSettings.jsx', { ...settings, onInstallKimiCu: async () => { if (!count++) throw new Error('Terminal unavailable'); return { opened: true }; } });
  h.render(); await flush(); h.button('未安装 · 安装').props.onClick();
  await h.button('打开终端安装').props.onClick(); assert.match(text(h.render()), /Terminal unavailable/);
  assert.equal(h.button('打开终端安装').props.disabled, false);
  await h.button('打开终端安装').props.onClick(); assert.equal(count, 2); assert.ok(h.button('未安装 · 安装')); h.close();
});

test('settings prevent concurrent saves and keep real values on a failed switch save', async () => {
  let reject, count = 0;
  const h = mounted('WindowSettings.jsx', { ...settings, onReadKimiCu: async () => ({ installed: true }), onSave: () => { count++; return new Promise((_resolve, no) => reject = no); } });
  h.render(); await flush();
  const pending = h.switch('kimi-cu-label').props.onClick();
  await h.switch('permission-label').props.onClick(); assert.equal(count, 1);
  assert.equal(h.switch('kimi-cu-label').props.disabled, true);
  reject(new Error('Disk full')); await pending;
  assert.equal(h.switch('kimi-cu-label').props['aria-checked'], true); assert.match(text(h.render()), /Disk full/);
  h.close();
});

test('window settings keep the old permission after a failed update', async () => {
  const h = mounted('WindowSettings.jsx', { name: 'Example', permissions: 'ask', onSave: async () => { throw new Error('Disk full'); }, onClose() {} });
  h.render(); await h.switch('permission-label').props.onClick();
  assert.equal(h.switch('permission-label').props['aria-checked'], true); assert.match(text(h.render()), /Disk full/);
});

test('Telegram pairing validates a hidden token, opens trusted links and disconnects the saved bot', async () => {
  const calls = [], links = [];
  const h = mounted('TelegramPairingDialog.jsx', {
    name: 'Example', onClose() {},
    onRead: async () => ({ available: true, state: 'disconnected' }),
    onConnect: async token => {
      calls.push(['connect', token]);
      return { available: true, state: 'connected', username: 'mouse_bot', url: 'https://t.me/mouse_bot', bound: false };
    },
    onDisconnect: async () => { calls.push(['disconnect']); return { available: true, state: 'disconnected' }; },
    onOpenLink: url => links.push(url),
  });
  h.render(); await flush();
  let tree = h.render();
  const input = nodes(tree).find(node => node.type === 'input');
  assert.equal(input.props.type, 'password');
  input.props.onChange({ target: { value: 'private-token' } });
  tree = h.render();
  const submit = nodes(tree).find(node => node.type === 'form').props.onSubmit;
  const event = { preventDefault() {} };
  await Promise.all([submit(event), submit(event)]);
  assert.deepEqual(calls, [['connect', 'private-token']]);
  assert.doesNotMatch(text(h.render()), /private-token/);
  assert.match(text(h.render()), /已连接/);
  assert.match(text(h.render()), /发送第一条消息/);
  await h.button('在手机打开 t.me/mouse_bot').props.onClick();
  assert.deepEqual(links, ['https://t.me/mouse_bot']);
  const disconnect = h.button('断开连接').props.onClick;
  await Promise.all([disconnect(), submit(event), disconnect()]);
  assert.deepEqual(calls, [['connect', 'private-token'], ['disconnect']]);
  await h.button('生成新 Bot · 打开 BotFather').props.onClick();
  assert.deepEqual(links, ['https://t.me/mouse_bot', 'https://t.me/BotFather']);
  h.close();
});

test('Telegram pairing preserves a failed token for correction without claiming success', async () => {
  const h = mounted('TelegramPairingDialog.jsx', {
    name: 'Example', onClose() {},
    onRead: async () => ({ available: true, state: 'disconnected' }),
    onConnect: async () => { throw new Error('Token 无效'); },
    onDisconnect: async () => ({ available: true, state: 'disconnected' }),
    onOpenLink() {},
  });
  h.render(); await flush();
  let tree = h.render();
  nodes(tree).find(node => node.type === 'input').props.onChange({ target: { value: 'retry-token' } });
  tree = h.render();
  await nodes(tree).find(node => node.type === 'form').props.onSubmit({ preventDefault() {} });
  tree = h.render();
  assert.equal(nodes(tree).find(node => node.type === 'input').props.value, 'retry-token');
  assert.match(text(tree), /连接失败/);
  assert.match(text(tree), /Token 无效/);
  assert.doesNotMatch(text(tree), /已连接/);
  h.close();
});

test('Telegram pairing keeps the draft and validation state while retrying after a failed status read', async t => {
  const draft = 'retry-fixture', calls = [];
  let failRetry;
  const h = mounted('TelegramPairingDialog.jsx', {
    name: 'Example', onClose() {}, onOpenLink() {},
    onRead: async () => { throw new Error('读取失败'); },
    onConnect: async token => {
      calls.push(token);
      if (calls.length === 1) throw new Error('Token 无效');
      return new Promise((_, reject) => { failRetry = reject; });
    },
  });
  t.after(h.close);
  const find = type => nodes(h.render()).find(node => node.type === type);
  const event = { preventDefault() {} };
  h.render(); await flush();
  assert.match(text(h.render()), /读取失败/);
  find('input').props.onChange({ target: { value: draft } });
  await find('form').props.onSubmit(event);
  assert.equal(find('input').props.value, draft);
  assert.match(text(h.render()), /Token 无效/);
  const submit = find('form').props.onSubmit;
  const retry = submit(event);
  await submit(event);
  assert.deepEqual(calls, [draft, draft]);
  assert.equal(find('input')?.props.value, draft);
  assert.equal(find('input').props.disabled, true);
  assert.equal(h.button('正在验证…').props.disabled, true);
  assert.doesNotMatch(text(h.render()), /正在读取连接状态/);
  failRetry(new Error('还是没连上')); await retry;
  assert.equal(find('input').props.value, draft);
  assert.equal(find('input').props.disabled, false);
  assert.match(text(h.render()), /还是没连上/);
});

test('the sidebar row advertises pending requests and does not archive a waiting turn', async t => {
  const view = await mount(React.createElement(loadLive('WindowRow.jsx'), { id: 'one', name: 'Example', displayName: 'Example', status: 'waiting_approval', approvalCount: 2 }));
  t.after(() => view.unmount());
  const html = view.container.innerHTML;
  assert.match(html, /Example有2个工具请求等你确认/); assert.match(html, /Needs approval · 2/);
  assert.match(html, /<button(?=[^>]*aria-description="等这只鼠忙完再归档")(?=[^>]*disabled="")/);
});


test('life settings default to work/off/default, persist three fields and normalize blank wake messages', async () => {
  const calls = [];
  const h = mounted('WindowSettings.jsx', { ...settings, onSave: async value => { calls.push(value); return value; } });
  h.render(); await flush();
  const input = () => nodes(h.render()).find(node => node.type === 'textarea');
  const mode = () => nodes(h.render()).find(node => node.type?.name === 'HandoffModeSelector');
  assert.equal(mode().props.value, 'work');
  assert.equal(h.switch('lifetick-label').props['aria-checked'], false);
  assert.equal(input().props.value, '');
  await mode().props.onChange('companion'); await h.switch('lifetick-label').props.onClick();
  input().props.onChange({ target: { value: '醒来看看花。' } });
  await h.button('保存').props.onClick();
  for (const blank of ['', '  \n  ']) {
    input().props.onChange({ target: { value: blank } });
    await h.button('保存').props.onClick();
  }
  assert.deepEqual(JSON.parse(JSON.stringify(calls)), [
    { compactKind: 'companion' }, { lifetick: true }, { wakeMessage: '醒来看看花。' }, { wakeMessage: null }, { wakeMessage: null },
  ]);
  h.render({ compactKind: 'companion', lifetick: true, wakeMessage: '服务器保存的叫醒话' });
  assert.equal(input().props.value, '服务器保存的叫醒话');
  assert.equal(mode().props.value, 'companion');
  assert.equal(h.switch('lifetick-label').props['aria-checked'], true);
  await h.button('恢复默认').props.onClick();
  assert.equal(input().props.value, ''); assert.equal(calls.at(-1).wakeMessage, null);
  h.close();
});

test('persistent windows expose the idle sleep switch and exec windows do not', async () => {
  const calls = [];
  const h = mounted('WindowSettings.jsx', {
    ...settings, runner: 'pi', capabilities: { idleShutdown: true }, idleShutdown: true,
    onSave: async value => { calls.push(value); return value; },
  });
  h.render(); await flush();
  assert.equal(h.switch('idle-shutdown-label').props['aria-checked'], true);
  assert.match(text(h.render()), /闲满一小时/);
  assert.match(text(h.render()), /会话不丢/);
  assert.match(text(h.render()), /多占一些内存/);
  await h.switch('idle-shutdown-label').props.onClick();
  assert.deepEqual(JSON.parse(JSON.stringify(calls)), [{ idleShutdown: false }]);
  h.render({ runner: 'exec', capabilities: { idleShutdown: false } });
  assert.equal(h.switch('idle-shutdown-label'), undefined);
  h.close();
});

test('wake text over 2000 cannot save; rejected saves retain the draft and recover', async () => {
  let calls = 0;
  const h = mounted('WindowSettings.jsx', { ...settings, onSave: async () => { calls++; throw Error('保存失败'); } });
  h.render(); await flush();
  const input = () => nodes(h.render()).find(node => node.type === 'textarea');
  input().props.onChange({ target: { value: '字'.repeat(2001) } });
  assert.equal(input().props['aria-invalid'], true);
  assert.equal(h.button('保存').props.disabled, true);
  await h.button('保存').props.onClick(); assert.equal(calls, 0);
  input().props.onChange({ target: { value: '字'.repeat(2000) } });
  assert.equal(h.button('保存').props.disabled, false);
  await h.button('保存').props.onClick(); assert.equal(calls, 1);
  assert.equal(input().props.value.length, 2000); assert.match(text(h.render()), /保存失败/);
  h.close();
});

const washRules = [
  { modes: ['tokens'], fixedLimit: 200000, hintTokens: 200000, hintOnlyWhenOff: true },
  { modes: ['tokens'], fixedLimit: null, hintTokens: 800000, hintOnlyWhenOff: false },
  { modes: ['compactions'], fixedLimit: null, hintTokens: null, hintOnlyWhenOff: false },
  { modes: ['tokens', 'compactions'], fixedLimit: null, hintTokens: null, hintOnlyWhenOff: false },
  { modes: ['tokens', 'compactions'], fixedLimit: null, hintTokens: null, hintOnlyWhenOff: false },
  { modes: [], fixedLimit: null, hintTokens: null, hintOnlyWhenOff: false },
];

test('wash controls follow supplied rules, fixed limits and availability without inspecting runner or model', async () => {
  for (const [i, washRule] of washRules.entries()) {
    const h = mounted('WindowSettings.jsx', { ...settings, washRule, autoWash: { enabled: true, by: washRule.modes[0], limit: washRule.fixedLimit || 3 }, autoCompact: false, autoCompactAvailable: i === 3, context: { tokens: null }, compactions: 0 });
    h.render(); await flush();
    assert.equal(Boolean(h.switch('auto-wash-label')), i !== 5);
    assert.equal(Boolean(h.switch('auto-compact-label')), i === 3);
    const input = nodes(h.render()).find(n => n.props?.id === 'auto-wash-limit');
    if (i === 0) { assert.equal(input.props.value, '200'); assert.equal(input.props.disabled, true); }
    if (i === 1 || i === 2) assert.equal(input.props.disabled, false);
    assert.equal(Boolean(nodes(h.render()).find(n => n.props?.id === 'auto-wash-mode')), (i === 3 || i === 4));
    assert.match(text(h.render()), /当前上下文：—/); assert.match(text(h.render()), /本会话已压缩：0 次/);
    h.close();
  }
});

test('wash mode selection uses the chosen unit and writes token limits in tokens, not k', async () => {
  const calls = [], h = mounted('WindowSettings.jsx', { ...settings, washRule: washRules[3], autoWash: { enabled: true, by: 'tokens', limit: 300000 }, onSave: async v => { calls.push(v); return v; } });
  const field = id => nodes(h.render()).find(n => n.props?.id === id);
  h.render(); await flush(); assert.equal(field('auto-wash-limit').props.value, '300');
  field('auto-wash-limit').props.onChange({ target: { value: '245.5' } });
  await h.button('保存洗脸阈值').props.onClick();
  assert.deepEqual(JSON.parse(JSON.stringify(calls.at(-1))), { autoWash: { enabled: true, by: 'tokens', limit: 245500 } });
  field('auto-wash-mode').props.onChange({ target: { value: 'compactions' } });
  assert.equal(field('auto-wash-limit').props.value, '');
  assert.equal(h.button('保存洗脸阈值').props.disabled, true);
  field('auto-wash-limit').props.onChange({ target: { value: '2' } });
  await h.button('保存洗脸阈值').props.onClick();
  assert.deepEqual(JSON.parse(JSON.stringify(calls.at(-1))), { autoWash: { enabled: true, by: 'compactions', limit: 2 } });
  field('auto-wash-limit').props.onChange({ target: { value: '2.5' } });
  assert.equal(h.button('保存洗脸阈值').props.disabled, true);
  h.close();
});

test('automatic wash hides its settings when off and restores them only after enabling on desktop and mobile', async () => {
  for (const mobile of [false, true]) for (const washRule of [washRules[0], washRules[3]]) {
    const calls = [], autoWash = { enabled: false, by: 'tokens', limit: washRule.fixedLimit ?? 300000 };
    const h = mounted('WindowSettings.jsx', { ...settings, mobile, washRule, autoWash, onSave: async value => { calls.push(value); return value; } });
    const controls = () => nodes(h.render()).find(n => n.props.className === 'auto-wash-controls');
    h.render(); await flush();
    assert.equal(controls(), undefined); assert.doesNotMatch(text(h.render()), /当前固定为/);
    assert.equal(h.switch('auto-wash-label').props.disabled, false);
    await h.switch('auto-wash-label').props.onClick();
    assert.deepEqual(JSON.parse(JSON.stringify(calls.at(-1))), { autoWash: { ...autoWash, enabled: true } });
    assert.equal(controls(), undefined);
    h.render({ autoWash: { ...autoWash, enabled: true } });
    assert.ok(controls()); if (washRule.fixedLimit) assert.match(text(h.render()), /当前固定为/);
    await h.switch('auto-wash-label').props.onClick();
    assert.equal(calls.at(-1).autoWash.enabled, false);
    h.render({ autoWash }); assert.equal(controls(), undefined); assert.doesNotMatch(text(h.render()), /当前固定为/);
    h.close();
  }
});

test('missing wash threshold opens an unsaved setup, supports cancellation, and enables only on a valid successful save', async () => {
  for (const mobile of [false, true]) {
    const calls = [], autoWash = { enabled: false, by: 'tokens', limit: null }; let reject = true;
    const h = mounted('WindowSettings.jsx', { ...settings, mobile, washRule: washRules[3], autoWash,
      onSave: async value => { calls.push(value); if (reject) throw Error('保存失败'); return value; } });
    const field = () => nodes(h.render()).find(n => n.props.id === 'auto-wash-limit'), save = () => h.button(mobile ? '保存' : '保存洗脸阈值');
    h.render(); await flush(); assert.equal(field(), undefined); assert.equal(h.switch('auto-wash-label').props.disabled, false);
    await h.switch('auto-wash-label').props.onClick();
    assert.equal(field().props.value, ''); assert.equal(save().props.disabled, true); assert.equal(calls.length, 0);
    field().props.onChange({ target: { value: '123' } });
    await h.switch('auto-wash-label').props.onClick();
    assert.equal(field(), undefined); assert.equal(calls.length, 0);
    await h.switch('auto-wash-label').props.onClick();
    assert.equal(field().props.value, ''); assert.equal(calls.length, 0);
    field().props.onChange({ target: { value: '200' } }); await save().props.onClick();
    assert.equal(field().props.value, '200'); assert.match(text(h.render()), /保存失败/); assert.doesNotMatch(text(h.render()), /已保存/);
    reject = false; await save().props.onClick();
    assert.deepEqual(JSON.parse(JSON.stringify(calls.at(-1))), { autoWash: { enabled: true, by: 'tokens', limit: 200000 } });
    h.render({ autoWash: calls.at(-1).autoWash }); await h.switch('auto-wash-label').props.onClick();
    assert.equal(calls.at(-1).autoWash.enabled, false);
    h.render({ autoWash: calls.at(-1).autoWash }); assert.equal(field(), undefined); h.close();
  }
});

test('rejected automatic settings preserve switches and show server reason without saved status', async () => {
  const calls = [], h = mounted('WindowSettings.jsx', { ...settings, washRule: washRules[3], autoWash: { enabled: false, by: 'tokens', limit: 300000 }, autoCompactAvailable: true, autoCompact: true,
    onSave: async value => { calls.push(value); throw Object.assign(Error('这个窗口不能使用该阈值'), { status: 400 }); } });
  h.render(); await flush();
  await h.switch('auto-wash-label').props.onClick();
  assert.equal(h.switch('auto-wash-label').props['aria-checked'], false);
  assert.match(text(h.render()), /这个窗口不能使用该阈值/); assert.doesNotMatch(text(h.render()), /已保存/);
  await h.switch('auto-compact-label').props.onClick();
  assert.equal(h.switch('auto-compact-label').props['aria-checked'], true);
  assert.deepEqual(JSON.parse(JSON.stringify(calls.at(-1))), { autoCompact: false });
  h.render({ washRule: washRules[5], autoCompactAvailable: false });
  assert.equal(h.switch('auto-wash-label'), undefined); assert.equal(h.switch('auto-compact-label'), undefined);
  h.close();
});


test('inactive stored-on rule is visibly suspended and can be corrected without claiming it is off', async () => {
  const calls = [], h = mounted('WindowSettings.jsx', { ...settings, washRule: washRules[0], autoWash: { enabled: true, by: 'compactions', limit: 2 }, autoWashActive: false, onSave: async value => { calls.push(value); return value; } });
  h.render(); await flush();
  assert.equal(h.switch('auto-wash-label').props['aria-checked'], true);
  assert.match(text(h.render()), /已停用：当前型号不适用，请重新设置/);
  await h.button('保存洗脸阈值').props.onClick();
  assert.deepEqual(JSON.parse(JSON.stringify(calls[0])), { autoWash: { enabled: true, by: 'tokens', limit: 200000 } });
  h.render({ washRule: washRules[5] });
  assert.equal(h.switch('auto-wash-label').props['aria-checked'], true);
  assert.equal(h.switch('auto-wash-label').props.disabled, true);
  assert.match(text(h.render()), /当前型号不适用/);
  h.close();
});
