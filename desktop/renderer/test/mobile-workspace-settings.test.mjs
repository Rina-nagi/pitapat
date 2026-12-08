import test from 'node:test';
import assert from 'node:assert/strict';
import React from 'react';
import { all, button, click, dispatch, failOnConsoleErrors, load, mount, settled, submit, type } from './dom-harness.mjs';
import { phoneWindowGroups } from '../mobile/phoneWindowGroups.js';

failOnConsoleErrors();
const h = React.createElement;
const keys = ['system', 'user', 'base', 'claude', 'agents'];
const docsRead = () => ({ docs: Object.fromEntries(keys.map(key => [key, { key, state: 'missing', bytes: 0, symlink: false }])), baseSource: 'app' });
const deferred = () => { let resolve; const promise = new Promise(done => { resolve = done; }); return { promise, resolve }; };
const page = () => document.body;
const discardDialog = () => page().querySelector('dialog[aria-labelledby="workspace-doc-discard-title"]');
const cancel = () => new Event('cancel', { cancelable: true });

async function view(t, file, props) {
  const Component = load(file), mounted = await mount(h(Component, props));
  t.after(mounted.unmount); await settled();
  return { root: mounted.container, text: () => mounted.container.textContent };
}

function phoneClient(routes = {}) {
  const calls = [], device = { id: 'home', kind: 'web', name: '家', state: 'ready' };
  const defaults = {
    'GET /api/workspaces/desk/docs-sync': { enabled: true, connected: true, conflicts: [] },
    'GET /api/workspaces/desk/docs': docsRead(),
    'GET /api/main-agent/workspaces/desk/fallback': { fallback: null, swaps: [] },
    'GET /api/main-agent/brains': { providers: [] },
  };
  const answers = { ...defaults, ...routes };
  return { calls, deviceId: 'home', device: () => device, revision: () => 0, subscribe: () => () => {},
    async api(route, options = {}) {
      const key = `${options.method || 'GET'} ${route}`;
      calls.push({ key, body: options.body });
      const answer = answers[key];
      if (answer === undefined) throw Error(`unexpected ${key}`);
      if (answer instanceof Error) throw answer;
      return typeof answer === 'function' ? answer(options) : answer;
    } };
}

function phoneCrew(extra = {}) {
  const writes = [];
  return { writes, transport: 'ready', projectsReady: true, agents: { one: { displayName: '一号', transport: 'local' } }, avatars: {}, sideWindows: [], sideWindowWorkspaces: [{ workspace: 'desk', limit: 2, awake: 1, archive: false }], refreshSideWindows: async () => {},
    saveWorkspace: async (id, input) => { writes.push(['save', id, input]); return { id, ...input }; },
    saveWorkspaceAvatar: async id => { writes.push(['avatar', id]); },
    archiveWorkspace: async id => { writes.push(['archive', id]); },
    ...extra };
}

async function workspaceSettings(t, { client = phoneClient(), crew = phoneCrew(), fromWindow = null } = {}) {
  const workspace = { id: 'desk', displayName: '桌面', mouseName: '桌鼠', windows: ['one'] };
  const events = [];
  const layer = { target: { deviceId: 'home', fromWindow, client, crew, workspace }, close: () => events.push('close'), leave: { current: null } };
  const v = await view(t, '../mobile/MobileWorkspaceSettings.jsx', { layer, devices: [{ id: 'home', state: 'ready' }], deviceClient: () => client, onLeaveWindow: () => events.push('leave-window') });
  const tab = async label => { await click(all(page(), '[role="tab"]').find(node => node.textContent === label)); await settled(); };
  return Object.assign(v, { client, crew, layer, events, tab, dialog: () => page().querySelector('dialog.workspace-settings-dialog') });
}

async function draftDoc(title, value) {
  await click(button(page().querySelector(`.workspace-doc-row[aria-label="${title}"]`), '现在去写')); await settled();
  const editor = page().querySelector('dialog.workspace-doc-editor');
  await type(editor.querySelector('textarea'), value);
  await click(button(editor, '保存草稿')); await settled();
}

test('小机列表：有窗口、没窗口、别的设备的工作区都有入口；回落组和住在别处的窗口没有', async t => {
  const agent = name => ({ displayName: name, state: 'idle', processAlive: true, transport: 'local' });
  const devices = [{ id: 'home', name: '家', state: 'ready' }, { id: 'office', name: '公司', state: 'ready', residenceDevice: 'office-r' }, { id: 'old', name: '旧电脑', state: 'offline', residenceDevice: 'old-r' }];
  const home = { transport: 'ready', agentsReady: true, rooms: {}, avatars: {}, sideWindows: [],
    agents: { one: agent('一号'), stray: { displayName: '住在旧电脑', residence: { device: 'old-r', name: '旧电脑', mouse: 'm', kind: 'main' } }, far: { displayName: '住在别处', online: true, residence: { device: 'far-r', name: '别处', mouse: 'n', kind: 'main' } } },
    workspaces: [{ id: 'desk', displayName: '桌面', windows: ['one'] }, { id: 'empty', displayName: '空的', windows: [] }] };
  const states = { office: { transport: 'ready', agentsReady: true, rooms: {}, avatars: {}, sideWindows: [], agents: { two: agent('二号') }, workspaces: [{ id: 'work', displayName: '工作', windows: ['two'] }] } };
  const opened = [];
  const v = await view(t, '../mobile/MobileWindows.jsx', { crew: home, connected: true, groups: phoneWindowGroups(devices, home, states), onSelect() {}, onWorkspaceSettings: (...args) => opened.push(args) });
  const entries = () => all(v.root, 'button.mobile-workspace-settings').map(node => node.getAttribute('aria-label'));
  assert.deepEqual(entries(), ['桌面 的工作区设置', '空的 的工作区设置', '工作 的工作区设置']);
  assert.ok(v.root.querySelector('[data-workspace="empty"] h3'), 'an empty workspace still shows its heading');
  for (const section of all(v.root, '[data-resident-device]')) assert.equal(section.querySelector('button.mobile-workspace-settings'), null);
  assert.equal(v.root.querySelector('[data-phone-device="old"] button.mobile-workspace-settings'), null);
  assert.ok(v.root.querySelector('[data-phone-device="old"] [data-window="stray"]'), 'the fallback group still lists its windows');
  await click(button(v.root, '空的 的工作区设置')); await click(button(v.root, '工作 的工作区设置'));
  assert.deepEqual(opened, [['home', 'empty'], ['office', 'work']]);
});

test('手机工作区设置：改名走那台设备的 crew，左上返回关层，桌面那句「关闭」钮不出现', async t => {
  const s = await workspaceSettings(t);
  assert.ok(button(s.dialog(), '返回')); assert.equal(button(s.dialog(), '关闭工作区设置'), undefined);
  assert.match(s.dialog().querySelector('#workspace-settings-title').textContent, /工作区设置.*桌面/);
  await type(s.root.querySelector('#workspace-settings-name'), '新桌面');
  await submit(s.dialog().querySelector(':scope > form')); await settled();
  assert.deepEqual(s.crew.writes, [['save', 'desk', { displayName: '新桌面' }]]); assert.deepEqual(s.events, ['close']);
  await click(button(s.dialog(), '返回')); assert.deepEqual(s.events, ['close', 'close']);
});

test('模型和环境：读备用模型和模型清单，环境变量只一行、不发 /env', async t => {
  const s = await workspaceSettings(t);
  await s.tab('模型和环境');
  const reads = s.client.calls.map(call => call.key);
  assert.ok(reads.includes('GET /api/main-agent/workspaces/desk/fallback')); assert.ok(reads.includes('GET /api/main-agent/brains'));
  assert.match(s.text(), /环境变量在电脑上改/);
  assert.equal(s.client.calls.filter(call => /\/env\b/.test(call.key)).length, 0);
});

for (const [label, answer, shown] of [['conflicts 不空', { enabled: true, connected: true, conflicts: [{ key: 'system' }] }, true], ['conflicts 空', { enabled: true, connected: true, conflicts: [] }, false], ['读失败', Error('offline'), false]]) {
  test(`说明书冲突那一行：${label}`, async t => {
    const s = await workspaceSettings(t, { client: phoneClient({ 'GET /api/workspaces/desk/docs-sync': answer }) });
    await s.tab('系统提示词');
    const notice = /两台设备的说明书不一致，请到电脑上处理。/;
    if (shown) assert.match(s.text(), notice); else assert.doesNotMatch(s.text(), notice);
    assert.ok(page().querySelector('.workspace-doc-row[aria-label="SP 第一段"]'), 'the documents still render');
    assert.equal(s.client.calls.filter(call => call.key.includes('docs-sync/resolve')).length, 0);
  });
}

test('有待保存的说明书：左上返回和系统返回都先问，取消留着，切页签不问也不丢，放弃并继续只关一层', async t => {
  const s = await workspaceSettings(t);
  await s.tab('系统提示词'); await draftDoc('SP 第一段', '草稿');
  await click(button(s.dialog(), '返回')); assert.ok(discardDialog()); assert.deepEqual(s.events, []);
  await dispatch(discardDialog(), cancel()); await settled(); assert.equal(discardDialog(), null);
  await settled(() => s.layer.leave.current()); assert.ok(discardDialog(), 'the system back path asks too'); assert.deepEqual(s.events, []);
  await dispatch(discardDialog(), cancel()); await settled();
  await s.tab('基本信息'); await s.tab('系统提示词');
  assert.equal(discardDialog(), null); assert.match(s.text(), /待保存：/);
  await click(button(s.dialog(), '返回')); await click(button(discardDialog(), '放弃并继续')); await settled();
  assert.deepEqual(s.events, ['close']);
});

test('说明书正在保存时，系统返回和左上返回都不关', async t => {
  const put = deferred();
  const s = await workspaceSettings(t, { client: phoneClient({ 'PUT /api/workspaces/desk/docs/system': () => put.promise }) });
  await s.tab('系统提示词'); await draftDoc('SP 第一段', '草稿');
  await click(button(page().querySelector('section.workspace-docs'), '保存这次选择'));
  await settled(() => s.layer.leave.current());
  assert.equal(button(s.dialog(), '返回').disabled, true); assert.equal(discardDialog(), null); assert.deepEqual(s.events, []);
  await settled(() => put.resolve({}));
});

for (const [fromWindow, from] of [['one', '从私聊'], ['held', '从收起副窗（工作区默认不回它）的私聊'], [null, '']]) {
  test(`归档：确认框写「小机」列表，归档成了关层${from ? `、${from}进来的回小机列表` : ''}`, async t => {
    const s = await workspaceSettings(t, { fromWindow, crew: phoneCrew({ sideWindows: [{ id: 'held', workspace: 'desk', side: { collected: true } }] }) });
    await s.tab('数据管理');
    assert.equal(button(s.dialog(), '导出原话'), undefined);
    await click(button(s.dialog(), '归档工作区')); await settled();
    const confirm = page().querySelector('dialog[aria-labelledby="workspace-archive-title"]');
    assert.match(confirm.textContent, /从「小机」列表里移走/); assert.doesNotMatch(confirm.textContent, /侧栏/);
    await click(button(confirm, '确认归档工作区')); await settled();
    assert.deepEqual(s.crew.writes, [['archive', 'desk']]);
    assert.deepEqual(s.events, fromWindow ? ['leave-window', 'close'] : ['close']);
  });
}

test('手机设置页：主 Agent 发 PUT 带工作区，读不到能重读；归档列表翻页、恢复调 restoreWorkspace', async t => {
  const calls = []; let failMainAgent = true;
  const api = async (route, options = {}) => {
    calls.push({ route, method: options.method, body: options.body });
    if (route !== '/api/main-agent') throw Error(`unexpected ${route}`);
    if (options.method === 'PUT') return { workspace: options.body.workspace };
    if (failMainAgent) throw Error('主 agent 读不到');
    return { workspace: null };
  };
  const pages = { '': { archives: [{ id: 'a1', workspaceName: '旧一', windowCount: 1, archivedAt: 1, workDirExists: true }], nextCursor: 'c2' }, c2: { archives: [{ id: 'a2', workspaceName: '旧二', windowCount: 2, archivedAt: 2, workDirExists: true }], nextCursor: null } };
  const restored = [];
  const crew = { workspaces: [{ id: 'desk', displayName: '桌面', windows: ['one'] }, { id: 'lab', displayName: '实验', windows: [] }], agents: { one: { displayName: '一号' } },
    readWorkspaceArchives: async cursor => pages[cursor || ''],
    restoreWorkspace: async id => { restored.push(id); return { archive: { ...pages[''].archives.concat(pages.c2.archives).find(row => row.id === id), restoredAt: 3 } }; } };
  const v = await view(t, '../mobile/MobileSettings.jsx', { client: { api, subscribe: () => () => {} }, connected: true, crew, devices: [] });
  assert.match(v.text(), /主 agent 读不到/);
  failMainAgent = false; await click(button(v.root, '重新读取')); await settled();
  const select = v.root.querySelector('#settings-main-agent');
  assert.equal(select.disabled, false);
  select.value = 'lab'; await dispatch(select, new Event('change', { bubbles: true })); await settled();
  assert.deepEqual(calls.filter(call => call.method === 'PUT'), [{ route: '/api/main-agent', method: 'PUT', body: { workspace: 'lab' } }]);
  assert.match(v.text(), /旧一/); assert.doesNotMatch(v.text(), /旧二/);
  await click(button(v.root, '更早的归档')); await settled();
  assert.match(v.text(), /旧二/);
  const second = all(v.root, 'article.settings-archive').find(node => /旧二/.test(node.textContent));
  await click(button(second, '恢复')); await settled();
  assert.deepEqual(restored, ['a2']); assert.match(second.textContent, /已恢复/);
  assert.match(v.text(), /小机的窗口设置在对话页右上角/); assert.doesNotMatch(v.text(), /这里只管这台手机/);
});

test('手机工作区设置的页签横排：读屏报 horizontal，左右键切页，上下键不动', async t => {
  const s = await workspaceSettings(t);
  const list = page().querySelector('.workspace-settings-dialog [role="tablist"]');
  assert.equal(list.getAttribute('aria-orientation'), 'horizontal');
  const press = async key => { await dispatch(document.activeElement, new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true })); await settled(); };
  await settled(() => page().querySelector('#workspace-settings-tab-basic').focus());
  await press('ArrowRight');
  assert.equal(document.activeElement.id, 'workspace-settings-tab-side'); assert.equal(page().querySelector('#workspace-settings-panel-side').hidden, false);
  await press('ArrowDown');
  assert.equal(document.activeElement.id, 'workspace-settings-tab-side');
  await press('ArrowLeft');
  assert.equal(document.activeElement.id, 'workspace-settings-tab-basic'); assert.equal(page().querySelector('#workspace-settings-panel-basic').hidden, false);
  assert.ok(s.dialog());
});
