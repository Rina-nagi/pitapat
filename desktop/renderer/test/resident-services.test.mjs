import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import React from 'react';
import { nodes, flush } from './device-harness.mjs';
import { canRestartService, healthStatus, launchdStatus, lastResultText, logFileName, restartConfirmation, restartErrorText, restartResultText, scheduledTaskStatus, serviceStatus } from '../src/resident-services.js';

const require = createRequire(import.meta.url), { buildSync } = require('esbuild'), codes = new Map();
const text = tree => typeof tree === 'string' || typeof tree === 'number' ? String(tree) : React.Children.toArray(tree?.props?.children).map(text).join('');
function load(file, hooks = React, env = {}) {
  if (!codes.has(file)) codes.set(file, buildSync({ entryPoints: [fileURLToPath(new URL(`../src/${file}`, import.meta.url))], bundle: true, platform: 'node', format: 'cjs', write: false, external: ['react', 'react-dom'], loader: { '.css': 'empty' } }).outputFiles[0].text);
  const module = { exports: {} };
  vm.runInNewContext(codes.get(file), { module, exports: module.exports, require: name => name === 'react' ? hooks : require(name), AbortController, URL, URLSearchParams, performance, structuredClone, ...env });
  return module.exports.default;
}
function mounted(file, props) {
  let slots = [], cleanups = []; let cursor = 0, effects = [], intervalCalls = 0, timeoutCalls = 0;
  function effect(fn, deps) { const i = cursor++; if (!slots[i] || deps.some((x, j) => !Object.is(x, slots[i][j]))) { slots[i] = deps; effects.push(() => { cleanups[i]?.(); cleanups[i] = fn(); }); } }
  const hooks = { ...React,
    useState(initial) { const i = cursor++; if (!(i in slots)) slots[i] = typeof initial === 'function' ? initial() : initial; return [slots[i], value => slots[i] = typeof value === 'function' ? value(slots[i]) : value]; },
    useRef(value) { return slots[cursor++] ||= { current: value }; },
    useEffect: effect, useLayoutEffect: effect,
  };
  const Component = load(file, hooks, {
    setInterval() { intervalCalls += 1; return intervalCalls; }, clearInterval() {},
    setTimeout() { timeoutCalls += 1; return timeoutCalls; }, clearTimeout() {},
    performance: { now: () => 0 },
    document: { activeElement: { focus() {} }, addEventListener() {}, removeEventListener() {} },
  });
  const render = next => {
    props = { ...props, ...next }; cursor = 0; effects = [];
    const tree = Component(props);
    for (const node of nodes(tree)) if (node.props?.ref && typeof node.type === 'string') node.props.ref.current ||= { showModal() {}, close() {}, focus() {} };
    effects.forEach(fn => fn());
    return tree;
  };
  const close = () => { cleanups.forEach(fn => fn?.()); };
  return { render, intervals: () => intervalCalls, timeouts: () => timeoutCalls, close,
    remount(next = {}) { close(); slots = []; cleanups = []; return render(next); },
  };
}

const service = (overrides = {}) => ({
  id: 'proxy', name: '本地模型代理', logs: 2,
  launchd: { state: 'running', pid: 41827, runs: 3, lastExitCode: null, raw: 'running' },
  health: { state: 'ok', status: 200, ms: 42 }, ...overrides,
});
const listing = services => ({ checkedAt: '2026-10-20T19:24:16', registry: { ok: true }, services });
function fixture({ list = listing([service()]), logs, restart, listError } = {}) {
  const calls = []; let revision = 0;
  const client = {
    deviceId: 'D', revision: () => revision,
    async api(route, options) {
      calls.push({ route, options });
      if (route === '/api/services') { if (listError) throw listError; return typeof list === 'function' ? list() : list; }
      if (route.includes('/logs?')) { if (logs instanceof Error) throw logs; return logs; }
      if (route.endsWith('/restart')) { if (restart instanceof Error) throw restart; return typeof restart === 'function' ? restart() : restart; }
      throw new Error(`unexpected ${route}`);
    },
  };
  return { client, calls, bump() { revision += 1; } };
}
async function settled(f, props = {}) {
  const h = mounted('ResidentServices.jsx', { client: f.client, connected: true, ...props });
  h.render(); await flush(); return { h, tree: h.render() };
}

const launchCases = [
  [{ state: 'running', pid: 8, runs: 3 }, /在跑.*pid 8.*已启动 3 次/],
  [{ state: 'not_running', lastExitCode: 1 }, /没在跑.*上次退出码 1.*launchd 会照自己的规则重起/],
  [{ state: 'not_loaded' }, /launchd 里找不到.*不能在这里重启/],
  [{ state: 'unsupported' }, /这台没有 launchd.*仍可看健康检查和日志/],
  [{ state: 'unknown', raw: 'waiting for debugger' }, /认不出.*launchd 原话：waiting for debugger/],
];
const healthCases = [
  [{ state: 'ok', status: 200, ms: 42 }, /通.*200.*42 ms/],
  [{ state: 'http_error', status: 503, ms: 31 }, /不通.*503.*31 ms/],
  [{ state: 'refused' }, /连不上.*本机端口没有应答/],
  [{ state: 'timeout' }, /超时.*超过 3 秒/],
  [{ state: 'key_unreadable' }, /钥匙读不到.*未读取或显示钥匙内容/],
  [{ state: 'none' }, /没配.*没有健康检查/],
];
test('five launchd and six health states keep their separate human wording', () => {
  for (const [input, pattern] of launchCases) assert.match(`${launchdStatus(input).label} ${launchdStatus(input).detail}`, pattern);
  for (const [input, pattern] of healthCases) assert.match(`${healthStatus(input).label} ${healthStatus(input).detail}`, pattern);
  assert.equal(canRestartService(service({ launchd: { state: 'not_loaded' } })), false);
  assert.equal(canRestartService(service({ launchd: { state: 'unsupported' } })), false);
  assert.equal(logFileName('/tmp/private/out.log'), 'out.log');
  assert.deepEqual(restartConfirmation('本地模型代理'), {
    title: '重启“本地模型代理”？',
    launchd: 'launchd 会停掉现在的进程，再按原来的服务配置把它起起来。',
    warning: '这可能打断正在使用它的请求。Pitapat 不会安装、删除或改它的 launchd 配置。',
  });
});

test('list renders launchd and health as two cells, keeps disabled reasons in-row, and never polls', async t => {
  const f = fixture({ list: listing([
    service(),
    service({ id: 'missing', name: '没有载入的服务', logs: 0, launchd: { state: 'not_loaded' }, health: { state: 'none' } }),
    service({ id: 'server', name: '服务器服务', launchd: { state: 'unsupported' }, health: { state: 'ok', status: 200, ms: 9 } }),
  ]) });
  const { h, tree } = await settled(f); t.after(h.close);
  const rows = nodes(tree).filter(node => node.props?.className === 'resident-service-row');
  assert.equal(rows.length, 3);
  for (const row of rows) {
    const statuses = nodes(row).filter(node => node.type?.name === 'ServiceStatus');
    assert.equal(statuses.length, 2, 'launchd and health are two rendered cells');
    assert.equal(statuses[0].props.title, 'launchd'); assert.equal(statuses[1].props.title, '健康检查');
  }
  const missingStatus = nodes(rows[1]).find(node => node.type?.name === 'ServiceStatus' && node.props.title === 'launchd');
  assert.deepEqual({ ...missingStatus.props.value }, { label: 'launchd 里找不到', detail: '不能在这里重启' });
  assert.equal(nodes(rows[1]).find(node => node.type === 'button' && text(node) === '重启').props.disabled, true);
  const unsupportedStatus = nodes(rows[2]).find(node => node.type?.name === 'ServiceStatus' && node.props.title === 'launchd');
  assert.deepEqual({ ...unsupportedStatus.props.value }, { label: '这台没有 launchd', detail: '仍可看健康检查和日志' });
  assert.equal(nodes(rows[2]).find(node => node.type === 'button' && text(node) === '重启').props.disabled, true);
  assert.equal(h.intervals(), 0); assert.equal(h.timeouts(), 0);
  assert.deepEqual(f.calls.map(call => call.route), ['/api/services']);
  nodes(tree).find(node => node.type === 'button' && text(node) === '重新检查').props.onClick();
  await flush(); h.render();
  assert.deepEqual(f.calls.map(call => call.route), ['/api/services', '/api/services']);
});

test('empty registry and invalid registry each retain the block with the contracted words', async t => {
  const empty = fixture({ list: listing([]) }), bad = fixture({ list: { checkedAt: '2026-10-20T19:24:16', registry: { ok: false, error: '第 2 项的 health.url 只能是这台设备本机的地址。' }, services: [] } });
  const one = await settled(empty), two = await settled(bad); t.after(one.h.close); t.after(two.h.close);
  assert.match(text(one.tree), /这台设备还没有登记常驻服务 · 登记表由本机文件维护；这一版没有增删界面/);
  assert.match(text(two.tree), /常驻服务登记表没读进来.*第 2 项的 health.url 只能是这台设备本机的地址/);
});

test('logs start closed, request exactly 200 lines on open, switch files, and hide a 500 raw error', async t => {
  const f = fixture({ logs: { id: 'proxy', files: [
    { path: '/tmp/secret/out.log', exists: true, lines: ['one', 'two'], truncated: true },
    { path: '/tmp/secret/err.log', exists: true, lines: ['bad'], truncated: false },
  ] } });
  const first = await settled(f); t.after(first.h.close);
  assert.equal(f.calls.some(call => call.route.includes('/logs?')), false, 'closed by default');
  nodes(first.tree).find(node => node.type === 'button' && text(node) === '看日志').props.onClick();
  await flush(); let tree = first.h.render();
  assert.equal(f.calls.at(-1).route, '/api/services/proxy/logs?lines=200');
  assert.match(text(tree), /out\.log[\s\S]*err\.log[\s\S]*one[\s\S]*two[\s\S]*只显示最后 200 行/);
  nodes(tree).find(node => node.type === 'button' && text(node) === 'err.log').props.onClick();
  tree = first.h.render(); assert.match(text(tree), /bad/); assert.doesNotMatch(text(tree), /one/);

  const secret = 'sensitive backend detail: permission denied';
  const failed = await settled(fixture({ logs: Object.assign(new Error(secret), { status: 500 }) })); t.after(failed.h.close);
  nodes(failed.tree).find(node => node.type === 'button' && text(node) === '看日志').props.onClick();
  await flush(); tree = failed.h.render();
  assert.match(text(tree), /这台的日志读不出来/);
  assert.doesNotMatch(text(tree), /sensitive backend detail|permission denied/, 'raw backend error must not reach the UI');
});

function deferred() { let resolve, reject; const promise = new Promise((yes, no) => { resolve = yes; reject = no; }); return { promise, resolve, reject }; }
test('restart waits for confirmation, locks duplicate confirms synchronously, and reports confirmed/unconfirmed', async t => {
  const gate = deferred();
  const f = fixture({ restart: () => gate.promise });
  const view = await settled(f); t.after(view.h.close);
  nodes(view.tree).find(node => node.type === 'button' && text(node) === '重启').props.onClick();
  let tree = view.h.render();
  assert.equal(f.calls.filter(call => call.route.endsWith('/restart')).length, 0, 'opening confirmation does not POST');
  const dialog = nodes(tree).find(node => node.type?.name === 'RestartServiceDialog');
  assert.ok(dialog, 'restart first opens the confirmation component');
  assert.equal(dialog.props.service.name, '本地模型代理');
  dialog.props.onConfirm(); dialog.props.onConfirm();
  assert.equal(f.calls.filter(call => call.route.endsWith('/restart')).length, 1, 'synchronous lock stops a second POST');
  tree = view.h.render(); assert.match(text(tree), /正在重启…/);
  gate.resolve({ ok: true, before: { pid: 41827, runs: 3 }, after: { pid: 41906, runs: 4 }, confirmed: true });
  await flush(); tree = view.h.render();
  assert.match(text(tree), /已重启“本地模型代理” · 进程 41827 → 41906 · 启动次数 3 → 4/);

  const unconfirmed = await settled(fixture({ restart: { ok: true, before: { pid: 1, runs: 1 }, after: { pid: 1, runs: 1 }, confirmed: false } })); t.after(unconfirmed.h.close);
  nodes(unconfirmed.tree).find(node => node.type === 'button' && text(node) === '重启').props.onClick();
  tree = unconfirmed.h.render(); nodes(tree).find(node => node.type?.name === 'RestartServiceDialog').props.onConfirm();
  await flush(); tree = unconfirmed.h.render();
  assert.match(text(tree), /已请 launchd 重启“本地模型代理”，但 5 秒内没确认到新进程/);
  assert.ok(nodes(tree).some(node => node.type === 'button' && text(node) === '重新检查'));
});

test('restart lock survives remounts and stays scoped to one client and service', async t => {
  const gate = deferred();
  const f = fixture({
    list: listing([service(), service({ id: 'other', name: '另一个服务' })]),
    restart: () => gate.promise,
  });
  const view = await settled(f); t.after(view.h.close);
  const restartButton = (tree, id) => {
    const row = nodes(tree).find(node => node.props?.className === 'resident-service-row' && text(node).includes(id));
    return nodes(row).find(node => node.type === 'button' && /重启/.test(text(node)));
  };
  restartButton(view.tree, 'proxy').props.onClick();
  let tree = view.h.render();
  nodes(tree).find(node => node.type?.name === 'RestartServiceDialog').props.onConfirm();
  assert.equal(f.calls.filter(call => call.route.endsWith('/restart')).length, 1);

  tree = view.h.remount(); await flush(); tree = view.h.render();
  assert.equal(restartButton(tree, 'proxy').props.disabled, true);
  assert.match(text(restartButton(tree, 'proxy')), /正在重启/);
  assert.equal(restartButton(tree, 'other').props.disabled, false, 'another service is not locked');
  restartButton(tree, 'proxy').props.onClick();
  assert.equal(nodes(view.h.render()).some(node => node.type?.name === 'RestartServiceDialog'), false);
  assert.equal(f.calls.filter(call => call.route.endsWith('/restart')).length, 1, 'remount cannot submit a second restart');

  const otherClient = fixture({ list: listing([service()]) });
  tree = view.h.remount({ client: otherClient.client }); await flush(); tree = view.h.render();
  assert.equal(restartButton(tree, 'proxy').props.disabled, false, 'another client is not locked');

  tree = view.h.remount({ client: f.client }); await flush(); tree = view.h.render();
  assert.equal(restartButton(tree, 'proxy').props.disabled, true, 'the original client keeps its lock');
  gate.resolve({ ok: true, before: { pid: 41827, runs: 3 }, after: { pid: 41906, runs: 4 }, confirmed: true });
  await flush(); tree = view.h.render();
  assert.equal(restartButton(tree, 'proxy').props.disabled, false);
  assert.equal(text(restartButton(tree, 'proxy')), '重启');
});

test('restart maps 409, 502 and 404 without leaking backend wording', async t => {
  for (const [status, message, expected] of [
    [409, 'not_loaded', /launchd 里找不到，不能重启/],
    [409, 'unsupported', /这台没有 launchd，不能重启/],
    [502, '/private/bin launchctl exploded', /重启“本地模型代理”没成功，请稍后再试/],
    [404, 'service not found at /private/registry', /已不在登记表里，请重新检查/],
  ]) {
    const error = Object.assign(new Error(message), { status });
    const f = fixture({ restart: error }), view = await settled(f); t.after(view.h.close);
    nodes(view.tree).find(node => node.type === 'button' && text(node) === '重启').props.onClick();
    let tree = view.h.render(); nodes(tree).find(node => node.type?.name === 'RestartServiceDialog').props.onConfirm();
    await flush(); tree = view.h.render();
    assert.match(text(tree), expected);
    if (status >= 500 || status === 404) assert.doesNotMatch(text(tree), /private|exploded|service not found/);
  }
  assert.match(restartResultText(service(), { confirmed: false }), /5 秒内没确认到新进程/);
  assert.match(restartErrorText(service(), Object.assign(new Error('not_loaded'), { status: 409 })), /launchd 里找不到/);
});

function pageClient(capabilities, kind = 'local') {
  const listeners = new Set(); let device = { id: 'D', name: '这台电脑', kind, state: 'ready' }, revision = 0;
  return { client: {
    deviceId: 'D', device: () => device, revision: () => revision,
    health: async () => ({ ok: true, now: '2026-10-20T19:24:16Z', startedAt: '2026-10-20T18:24:16Z', capabilities }),
    api: async () => ({ entries: [], oldest: null, newest: null }),
    subscribe(fn) { listeners.add(fn); return () => listeners.delete(fn); },
  }, change(state) { device = { ...device, state }; revision += 1; listeners.forEach(fn => fn()); } };
}
async function page(f, extra = {}) {
  const h = mounted('DevicePage.jsx', { client: f.client, agents: {}, workspaces: [], active: true, ...extra });
  h.render(); await flush(); return { h, tree: h.render() };
}
test('DevicePage shows the block only for capable desktop devices, between backend and keys, never mobile or recovery', async t => {
  const capable = pageClient(['resident-services', 'login-key-only']), old = pageClient(['login-key-only']);
  const desktop = await page(capable), without = await page(old), mobile = await page(capable, { mobileView: 'device' });
  t.after(desktop.h.close); t.after(without.h.close); t.after(mobile.h.close);
  const flat = nodes(desktop.tree), resident = flat.find(node => node.type?.name === 'ResidentServices'), keys = flat.find(node => node.type?.name === 'DeviceKeys');
  assert.ok(resident); assert.equal(resident.props.client, capable.client); assert.ok(flat.indexOf(resident) < flat.indexOf(keys));
  assert.equal(nodes(without.tree).some(node => node.type?.name === 'ResidentServices'), false);
  assert.equal(nodes(mobile.tree).some(node => node.type?.name === 'ResidentServices'), false);
  const remote = pageClient(['resident-services'], 'ssh'), recovery = await page(remote); t.after(recovery.h.close);
  remote.change('backend_down'); await flush();
  assert.equal(nodes(recovery.h.render()).some(node => node.type?.name === 'ResidentServices'), false);
});


const winService = (overrides = {}) => ({
  id: 'demo', name: '演示服务', logs: 1,
  scheduledTask: { state: 'running', pid: 19416, lastRunTime: '2026-11-14 08:13:54', lastResult: '0x00041301', raw: null },
  health: { state: 'ok', status: 200, ms: 42 }, ...overrides,
});
const winListing = services => ({ checkedAt: '2026-11-14T08:14:00', platform: 'win32', registry: { ok: true }, services });

test('windows and linux each get their own words, and an older backend keeps the mac ones', async t => {
  const states = [
    [{ state: 'running', pid: 19416, lastResult: '0x00041301' }, /在跑.*pid 19416.*上次那一份还在跑/],
    [{ state: 'not_running', lastResult: '0x00041306' }, /没在跑.*上次被停了.*这是这次查到的状态，Pitapat 不管它的起停/],
    [{ state: 'not_running', lastResult: '0x00000000' }, /没在跑.*上次跑成功了/],
    [{ state: 'not_running', lastResult: '0x00000001' }, /没在跑.*上次结果 0x00000001/],
    [{ state: 'not_found' }, /计划任务里找不到.*不能在这里重启/],
    [{ state: 'disabled' }, /计划任务里被停用了.*在计划任务里启用以后才能重启/],
    [{ state: 'not_current_user' }, /不归当前用户.*Pitapat 不会动别人的任务/],
    [{ state: 'owner_unknown' }, /认不出这份计划任务归谁.*认不出归属就不动它/],
    [{ state: 'other_platform' }, /这台上没有它登记的那种常驻方式.*仍可看健康检查和日志/],
    [{ state: 'unknown', raw: 'The RPC server is unavailable.' }, /认不出.*计划任务原话：The RPC server is unavailable\./],
  ];
  for (const [input, pattern] of states) {
    assert.match(`${scheduledTaskStatus(input).label} ${scheduledTaskStatus(input).detail}`, pattern);
  }
  assert.equal(lastResultText('0x00041303'), '还没跑过');
  assert.equal(lastResultText(null), '');

  const win = await settled(fixture({ list: winListing([winService()]) })); t.after(win.h.close);
  const winCell = nodes(win.tree).find(node => node.type?.name === 'ServiceStatus');
  assert.equal(winCell.props.title, '计划任务');
  assert.deepEqual({ ...winCell.props.value }, { label: '在跑', detail: 'pid 19416 · 上次那一份还在跑' });
  assert.doesNotMatch(text(win.tree), /launchd/);
  assert.equal(win.h.intervals(), 0); assert.equal(win.h.timeouts(), 0);

  const disabled = await settled(fixture({ list: winListing([winService({
    scheduledTask: { state: 'disabled', pid: null, lastRunTime: '2026-11-14 08:13:54', lastResult: '0x00041306', raw: null },
  })]) })); t.after(disabled.h.close);
  assert.equal(nodes(disabled.tree).find(node => node.type === 'button' && text(node) === '重启').props.disabled, true);
  assert.equal(canRestartService(winService({ scheduledTask: { state: 'not_found' } }), 'win32'), false);
  assert.equal(canRestartService(winService({ scheduledTask: { state: 'disabled' } }), 'win32'), false);
  assert.equal(canRestartService(winService({ scheduledTask: { state: 'not_current_user' } }), 'win32'), false);
  assert.equal(canRestartService(winService({ scheduledTask: { state: 'owner_unknown' } }), 'win32'), false);
  assert.equal(canRestartService(winService({ scheduledTask: { state: 'unknown', raw: '查询超时' } }), 'win32'), false);
  assert.equal(canRestartService(winService(), 'win32'), true);

  const linux = await settled(fixture({ list: { checkedAt: '2026-11-14T08:14:00', platform: 'linux', registry: { ok: true }, services: [service({ launchd: { state: 'unsupported' } })] } }));
  t.after(linux.h.close);
  const linuxCell = nodes(linux.tree).find(node => node.type?.name === 'ServiceStatus');
  assert.equal(linuxCell.props.title, '系统常驻');
  assert.equal(linuxCell.props.value.detail, '这台系统这一版不支持看和重启常驻服务');
  assert.doesNotMatch(text(linux.tree), /launchd/);
  assert.equal(nodes(linux.tree).find(node => node.type === 'button' && text(node) === '重启').props.disabled, true);
  assert.equal(serviceStatus({ launchd: { state: 'unsupported' } }, 'linux').value.label, '这一版不支持');

  const older = await settled(fixture({ list: listing([service({ launchd: { state: 'unsupported' } })]) }));
  t.after(older.h.close);
  assert.equal(nodes(older.tree).find(node => node.type?.name === 'ServiceStatus').props.value.label, '这台没有 launchd');
  assert.equal(serviceStatus(service(), undefined).title, 'launchd');
  assert.equal(canRestartService(winService({ scheduledTask: undefined }), 'win32'), false, 'a windows entry without a task name cannot restart');
});

test('windows restart asks about the scheduled task, not about launchd, and maps its 409 codes', async t => {
  assert.deepEqual(restartConfirmation('演示服务', 'win32'), {
    title: '重启“演示服务”？',
    scheduledTask: '计划任务会停掉现在的那一份，再按原来的任务设置起一份。',
    warning: '这可能打断正在使用它的请求。Pitapat 不会新建、删除或改它的计划任务，也不会启用或停用它。',
  });
  const view = await settled(fixture({ list: winListing([winService()]) })); t.after(view.h.close);
  nodes(view.tree).find(node => node.type === 'button' && text(node) === '重启').props.onClick();
  let tree = view.h.render();
  const dialog = nodes(tree).find(node => node.type?.name === 'RestartServiceDialog');
  assert.equal(dialog.props.platform, 'win32', 'the dialog is told which system this is');
  assert.equal(restartConfirmation(dialog.props.service.name, dialog.props.platform).scheduledTask,
    '计划任务会停掉现在的那一份，再按原来的任务设置起一份。');
  assert.match(restartResultText(winService(), { confirmed: true, before: { pid: 19416, lastRunTime: '2026-11-14 08:13:54' }, after: { pid: 19888, lastRunTime: '2026-11-14 08:14:31' } }, 'win32'),
    /已重启“演示服务” · 进程 19416 → 19888 · 上次运行 2026-11-14 08:13:54 → 2026-11-14 08:14:31/);
  assert.match(restartResultText(winService(), { confirmed: false }, 'win32'), /已请计划任务重启“演示服务”，但 5 秒内没确认到新的一份/);
  assert.match(restartErrorText(winService(), Object.assign(new Error('not_found'), { status: 409 }), 'win32'), /在计划任务里找不到，不能重启/);
  assert.match(restartErrorText(winService(), Object.assign(new Error('disabled'), { status: 409 }), 'win32'), /在计划任务里被停用了，先到计划任务里启用再重启/);
  assert.match(restartErrorText(winService(), Object.assign(new Error('other_platform'), { status: 409 }), 'win32'), /这台上没有“演示服务”登记的那种常驻方式/);
  assert.match(restartErrorText(winService(), Object.assign(new Error('unknown'), { status: 409 }), 'win32'), /读不出“演示服务”这条计划任务现在是什么状态.*先不动它/);

  const failing = fixture({ list: winListing([winService()]), restart: Object.assign(new Error('disabled'), { status: 409, code: 'disabled' }) });
  const failed = await settled(failing); t.after(failed.h.close);
  nodes(failed.tree).find(node => node.type === 'button' && text(node) === '重启').props.onClick();
  tree = failed.h.render(); nodes(tree).find(node => node.type?.name === 'RestartServiceDialog').props.onConfirm();
  await flush(); tree = failed.h.render();
  assert.match(text(tree), /在计划任务里被停用了，先到计划任务里启用再重启/);
  assert.doesNotMatch(text(tree), /launchd/);
});
