import test from 'node:test';
import assert from 'node:assert/strict';
import React from 'react';
import { act, all, button, click, dispatch, failOnConsoleErrors, load, mount, replaceGlobal, settled, submit, type } from './dom-harness.mjs';

failOnConsoleErrors();
const h = React.createElement;
const workspace = { id: 'desk', displayName: '工作区', mouseName: '主鼠', windows: ['codex'] };
const fail = code => Object.assign(new Error('backend detail'), { code });
const deferred = () => { let resolve; const promise = new Promise(done => { resolve = done; }); return { promise, resolve }; };
const docsRead = { docs: Object.fromEntries(['system', 'user', 'base', 'claude', 'agents'].map(key => [key, { key, state: 'missing', bytes: 0, symlink: false }])), baseSource: 'app' };

async function view(t, file, props) {
  const Component = load(file), mounted = await mount(h(Component, props));
  t.after(mounted.unmount); await settled();
  const root = mounted.container;
  return {
    root, text: () => root.textContent, button: label => button(root, label),
    async update(next) { props = { ...props, ...next }; await mounted.rerender(h(Component, props)); await settled(); },
  };
}

async function dialog(t, extra) {
  const v = await view(t, 'WorkspaceSettingsDialog.jsx', { workspace, avatar: 'portrait.png', client: { bridge: {} }, onSave() {}, onSaveAvatar() {}, hasNonLocalWindows: false, onArchive() {}, onClose() {}, ...extra });
  const field = id => v.root.querySelector(`#${id}`);
  return Object.assign(v, {
    field, avatar: () => v.root.querySelector('button.editable-avatar'), dialogs: () => all(v.root, 'dialog'),
    edit: async (id, value) => { await type(field(id), value); },
    save: async () => { await submit(v.root.querySelector('dialog.workspace-settings-dialog > form')); await settled(); },
  });
}

function paintable(t, png) {
  const before = Object.getOwnPropertyDescriptor(globalThis, 'createImageBitmap');
  Object.defineProperty(globalThis, 'createImageBitmap', { configurable: true, writable: true, value: async () => ({ width: 64, height: 64, close() {} }) });
  t.after(() => { if (before) Object.defineProperty(globalThis, 'createImageBitmap', before); else delete globalThis.createImageBitmap; });
  const context = { scale() {}, beginPath() {}, arc() {}, clip() {}, drawImage() {}, clearRect() {} };
  t.mock.method(HTMLCanvasElement.prototype, 'getContext', () => context);
  t.mock.method(HTMLCanvasElement.prototype, 'toBlob', callback => callback(png));
}
async function saveAvatar(root, name) {
  await click(button(root, `更换${name}的头像`)); await settled();
  const editor = root.querySelector('dialog.avatar-dialog'), picker = editor.querySelector('input[type="file"]');
  Object.defineProperty(picker, 'files', { configurable: true, value: [new File(['png'], 'avatar.png', { type: 'image/png' })] });
  await dispatch(picker, new Event('change', { bubbles: true })); await settled();
  await click(button(editor, '保存头像')); await settled();
}

test('工作区弹窗名字和鼠名一起提交，头像独立保存；输入法回车不提交', async t => {
  const writes = [], images = [], png = new Blob(['png']); let closes = 0;
  paintable(t, png);
  const d = await dialog(t, { onSave: async value => writes.push(value), onSaveAvatar: async blob => images.push(blob), onClose: () => closes++ });
  await d.edit('workspace-settings-name', '新工作区');
  await d.edit('workspace-settings-mouse', '新鼠');
  const enter = await dispatch(d.field('workspace-settings-name'), new KeyboardEvent('keydown', { key: 'Enter', isComposing: true, bubbles: true, cancelable: true }));
  assert.equal(enter.defaultPrevented, true); assert.equal(writes.length, 0);
  await saveAvatar(d.root, '主鼠');
  assert.equal(images[0], png); assert.equal(closes, 0);
  await d.save();
  assert.deepEqual(writes, [{ displayName: '新工作区', mouseName: '新鼠' }]); assert.equal(closes, 1);
});

for (const [label, input, expected] of [
  ['只改工作区名', { displayName: ' 新工作区 ' }, { displayName: '新工作区' }],
  ['只改鼠名', { mouseName: '新鼠' }, { mouseName: '新鼠' }],
  ['没改任何字段', {}, null],
  ['编辑后改回原值', { displayName: '工作区', mouseName: '主鼠' }, null],
]) {
  test(`名字保存只包含变化字段：${label}`, async t => {
    const writes = []; let closes = 0;
    const d = await dialog(t, { onSave: async value => writes.push(value), onClose: () => closes++ });
    for (const [key, value] of Object.entries(input)) {
      const id = key === 'displayName' ? 'workspace-settings-name' : 'workspace-settings-mouse';
      await d.edit(id, '临时输入');
      await d.edit(id, value);
    }
    await d.save();
    assert.deepEqual(writes, expected ? [expected] : []); assert.equal(closes, 1);
  });
}

test('打开后名册刷新，未编辑的字段不带回旧值', async t => {
  const writes = [];
  const d = await dialog(t, { onSave: async value => writes.push(value) });
  await d.update({ workspace: { ...workspace, displayName: '外部新工作区', mouseName: '外部新鼠' } });
  await d.edit('workspace-settings-name', '我的修改');
  await d.save();
  assert.deepEqual(writes, [{ displayName: '我的修改' }]);
});

for (const id of ['workspace-settings-name', 'workspace-settings-mouse']) {
  test(`编辑字段清空时不提交：${id}`, async t => {
    let writes = 0, closes = 0;
    const d = await dialog(t, { onSave: async () => writes++, onClose: () => closes++ });
    await d.edit(id, ' ');
    await d.save();
    assert.equal(writes, 0); assert.equal(closes, 0); assert.match(d.text(), /都要填写/);
  });
}

test('空工作区禁用头像并解释，名字仍可保存', async t => {
  let saved;
  const d = await dialog(t, { workspace: { ...workspace, windows: [] }, onSave: async value => { saved = value; } });
  assert.equal(d.avatar().disabled, true);
  assert.match(d.text(), /先新建一个窗口，再设置头像/);
  assert.equal(d.button('保存名字').disabled, false);
  await d.edit('workspace-settings-name', '新工作区');
  await d.save();
  assert.deepEqual(saved, { displayName: '新工作区' }); assert.equal(d.button('归档工作区').disabled, false);
});

test('混合工作区可上传并说明非本机窗口不跟着换，纯本机不显示限制', async t => {
  let writes = 0;
  paintable(t, new Blob(['png']));
  const d = await dialog(t, { hasNonLocalWindows: true, onSaveAvatar: async () => writes++ });
  assert.equal(d.avatar().disabled, false);
  assert.match(d.text(), /不在这台电脑上的窗口不跟着换/);
  await saveAvatar(d.root, '主鼠'); assert.equal(writes, 1);
  await d.update({ hasNonLocalWindows: false });
  assert.doesNotMatch(d.text(), /不在这台电脑上的窗口不跟着换/);
});

test('全非本机工作区禁用头像并解释，改名归档仍可用', async t => {
  const d = await dialog(t, { hasNonLocalWindows: true, onSaveAvatar: undefined });
  assert.equal(d.avatar().disabled, true);
  assert.match(d.text(), /这个工作区的窗口不在这台电脑上，头像改不了/);
  assert.equal(d.button('保存名字').disabled, false); assert.equal(d.button('归档工作区').disabled, false);
});

test('保存名字请求有同步锁，失败保留输入，保存中 Escape 不关', async t => {
  const gate = deferred(); let calls = 0, closes = 0;
  const d = await dialog(t, { onSave: async () => { calls++; await gate.promise; throw Error('名字冲突'); }, onClose: () => closes++ });
  await d.edit('workspace-settings-name', '新名字');
  const form = d.root.querySelector('dialog.workspace-settings-dialog > form');
  await act(async () => { form.requestSubmit(); form.requestSubmit(); });
  await dispatch(d.dialogs()[0], new Event('cancel', { cancelable: true }));
  assert.equal(calls, 1); assert.equal(closes, 0);
  await settled(() => gate.resolve());
  assert.match(d.text(), /名字冲突/); assert.equal(d.field('workspace-settings-name').value, '新名字'); assert.equal(closes, 0);
});

for (const [code, copy] of Object.entries({ workspace_busy: '窗口正在工作', workspace_queued: '副窗在排队或正在打开', main_agent_workspace: '更换主 agent', last_workspace: '最后一个', window_not_local: '有不在这台电脑的窗口', archive_write_failed: '归档文件没有写成功', session_save_failed: '会话记录没有保存成功' })) {
  test(`归档 ${code} 显示人话并保留确认与工作区弹窗`, async t => {
    let calls = 0, closes = 0;
    const d = await dialog(t, { onArchive: async () => { calls++; throw fail(code); }, onClose: () => closes++ });
    await click(d.button('归档工作区')); assert.equal(calls, 0);
    assert.match(d.text(), /工作区文件夹、会话和聊天记录不删除/);
    await click(d.button('确认归档工作区')); await settled();
    assert.equal(calls, 1); assert.equal(closes, 0); assert.equal(d.dialogs().length, 2);
    assert.match(d.text(), new RegExp(copy));
    assert.equal(d.field('workspace-settings-name').value, '工作区');
  });
}

test('取消归档无调用，确认成功后才关；连续确认只发一次', async t => {
  const gate = deferred(); let calls = 0, closes = 0;
  const d = await dialog(t, { onArchive: async () => { calls++; await gate.promise; }, onClose: () => closes++ });
  await click(d.button('归档工作区'));
  await dispatch(d.dialogs().at(-1), new Event('cancel', { cancelable: true }));
  assert.equal(calls, 0); assert.equal(closes, 0);
  await click(d.button('归档工作区')); const confirm = d.button('确认归档工作区');
  await act(async () => { confirm.click(); confirm.click(); }); assert.equal(calls, 1); assert.equal(closes, 0);
  await settled(() => gate.resolve()); assert.equal(closes, 1);
});

test('备用模型申请同一把工作区写锁，保存中名字、归档和关闭均被锁住', async t => {
  const put = deferred(), writes = []; let closes = 0;
  const fallback = { brain: { runner: 'codex', provider: 'openai-codex', model: 'gpt-5' }, at: 95 };
  const api = async (route, options) => {
    if (options?.method) { writes.push(route); return route.endsWith('/fallback') ? put.promise : { workspace: 'desk', limit: 2, awake: 1, archive: true }; }
    if (route === '/api/workspaces/desk/docs') return docsRead;
    if (route === '/api/main-agent/workspaces/desk/fallback') return { fallback, swaps: [] };
    if (route === '/api/main-agent/brains') return { providers: [{ id: 'openai-codex', name: 'Codex', loggedIn: true, billing: 'subscription', models: [{ id: 'gpt-5' }] }] };
    return {};
  };
  const d = await dialog(t, { client: { bridge: {}, api }, sideWindowWorkspaces: [{ workspace: 'desk', limit: 2, awake: 1, archive: false }], refreshSideWindows() {}, onClose: () => closes++ });
  const clear = d.button('清除设置');
  await act(async () => { clear.click(); });
  assert.deepEqual(writes, ['/api/main-agent/workspaces/desk/fallback']);
  assert.equal(d.button('保存名字').disabled, true);
  assert.equal(d.button('归档工作区').disabled, true);
  await dispatch(d.dialogs()[0], new Event('cancel', { cancelable: true }));
  assert.equal(closes, 0);
  await settled(() => put.resolve({ fallback: null })); await settled();
  assert.equal(d.button('保存名字').disabled, false);
});

const row = { id: 'archive-1', workspaceId: 'desk', workspaceName: '工作区', mouseName: '主鼠', workDir: '/tmp/example', windowCount: 2, archivedAt: '2026-11-01T00:00:00Z', restoredAt: null, active: false, workDirExists: true, avatarSkipped: true };
async function archives(t, extra) {
  replaceGlobal(t, 'IntersectionObserver', undefined);
  const v = await view(t, 'ArchivedWorkspaces.jsx', { onRead: async () => ({ archives: [row] }), onRestore() {}, ...extra });
  return Object.assign(v, { articles: () => all(v.root, 'article'), restores: () => all(v.root, 'button').filter(node => node.textContent === '恢复') });
}
for (const [code, copy] of Object.entries({ already_active: '已经在列表里', workdir_missing: '不在原来的位置', workdir_taken: '别的工作区使用', roster_conflict: '配置与当前工作区冲突', already_restored: '已经恢复过了', archive_unreadable: '归档文件读不出来' })) {
  test(`恢复 ${code} 保留归档，说明具体原因`, async t => {
    const ids = []; const a = await archives(t, { onRestore: async id => { ids.push(id); throw fail(code); } });
    await click(a.button('恢复')); await settled();
    assert.deepEqual(ids, ['archive-1']); assert.match(a.text(), new RegExp(copy)); assert.ok(a.button('恢复'));
  });
}
test('归档列表展示完整信息，恢复成功采用回包，在飞的旧页不覆盖恢复，刷新从第一页重来', async t => {
  const late = deferred(), cursors = []; let restores = 0;
  const a = await archives(t, { onRead: async (cursor = null) => { cursors.push(cursor); return cursor === 'more' ? late.promise : { archives: [row], nextCursor: 'more' }; }, onRestore: async () => { restores++; return { archive: { ...row, restoredAt: '2026-11-02T00:00:00Z' } }; } });
  const initial = a.text(); for (const copy of ['主鼠', '/tmp/example', '2 只', '还在原来的位置', '归档时没有存下头像']) assert.ok(initial.includes(copy));
  await click(a.button('更早的归档'));
  await click(a.button('恢复')); await settled();
  assert.equal(restores, 1); assert.match(a.text(), /已恢复/);
  await settled(() => late.resolve({ archives: [row], nextCursor: null }));
  assert.equal(restores, 1); assert.match(a.text(), /已恢复/); assert.ok(!a.button('恢复'), 'a restored row has no restore button');
  await click(a.button('刷新')); await settled();
  assert.deepEqual(cursors, [null, 'more', null]); assert.equal(restores, 1);
});
test('已归档的工作区各自锁住恢复，失败只留在对应的一行', async t => {
  const second = { ...row, id: 'archive-2', workspaceName: '另一工作区' }, firstWrite = deferred();
  const writes = [], a = await archives(t, { onRead: async () => ({ archives: [row, second] }), onRestore: async id => {
    writes.push(id);
    if (id === row.id) { await firstWrite.promise; throw fail('workdir_missing'); }
    return { archive: { ...second, restoredAt: '2026-11-02T00:00:00Z' } };
  } });
  const [first, other] = a.restores();
  await act(async () => { first.click(); first.click(); other.click(); }); await settled();
  assert.deepEqual(writes, [row.id, second.id]); assert.equal(a.button('刷新').disabled, true);
  await settled(() => firstWrite.resolve());
  const [failed, succeeded] = a.articles();
  assert.match(failed.textContent, /暂时不能恢复/); assert.match(succeeded.textContent, /已恢复/); assert.doesNotMatch(succeeded.textContent, /暂时不能恢复/);
  assert.equal(a.button('恢复').disabled, false);
});
test('归档列表读取失败不是空列表，刷新可以重试；坏归档不能恢复', async t => {
  let failRead = true;
  const a = await archives(t, { onRead: async () => { if (failRead) throw Error('读取失败'); return { archives: [{ id: 'broken', unreadable: true }], nextCursor: null }; } });
  assert.match(a.text(), /读取失败/); assert.doesNotMatch(a.text(), /还没有归档/);
  failRead = false; await click(a.button('刷新')); await settled();
  assert.match(a.text(), /归档文件读不出来/); assert.equal(a.button('恢复').disabled, true);
});
test('归档翻下一页失败时保留已显示的，底边再读一次', async t => {
  let failing = true; const cursors = [];
  const second = Array.from({ length: 10 }, (_, i) => ({ ...row, id: `archive-${i + 2}`, workspaceName: `以前的第 ${i + 2} 个` }));
  const a = await archives(t, { onRead: async (cursor = null) => {
    cursors.push(cursor);
    if (cursor === null) return { archives: [row], nextCursor: 'p1' };
    if (failing) throw Error('这一页读不到');
    return { archives: [row, ...second], nextCursor: null };
  } });
  await click(a.button('更早的归档')); await settled();
  assert.match(a.text(), /归档列表没读到/); assert.ok(a.button('再读一次')); assert.match(a.text(), /主鼠/); assert.equal(a.articles().length, 1);
  failing = false; await click(a.button('再读一次')); await settled();
  assert.deepEqual(cursors, [null, 'p1', 'p1']); assert.equal(a.articles().length, 11); assert.doesNotMatch(a.text(), /归档列表没读到/);
});
test('恢复第二页那一行仍停在第二页，普通重渲染不从头读', async t => {
  const cursors = [], second = { ...row, id: 'archive-2', workspaceName: '第二页的工作区' };
  const read = async (cursor = null) => { cursors.push(cursor); return cursor === null ? { archives: [row], nextCursor: 'p1' } : { archives: [second], nextCursor: null }; };
  const a = await archives(t, { onRead: read, onRestore: async () => ({ archive: { ...second, restoredAt: '2026-11-02T00:00:00Z' } }) });
  await click(a.button('更早的归档')); await settled();
  assert.deepEqual(cursors, [null, 'p1']); assert.equal(a.articles().length, 2);
  await a.update({ onRead: async (cursor = null) => read(cursor) });
  assert.deepEqual(cursors, [null, 'p1']); assert.equal(a.articles().length, 2);
  await click(a.restores().at(-1)); await settled();
  assert.deepEqual(cursors, [null, 'p1']); assert.equal(a.articles().length, 2);
  assert.match(a.text(), /已恢复/);
});

const flowRoutes = route => route === '/api/delivery-flow' ? { default: null, projects: {} } : route === '/api/projects' ? [] : route.startsWith('/api/voice/') ? Promise.reject(Object.assign(new Error('not found'), { status: 404 })) : undefined;
const chooseOption = async (node, value) => {
  const setter = Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value').set;
  await act(async () => { setter.call(node, value); node.dispatchEvent(new Event('change', { bubbles: true })); });
};
const archiveReads = { readWorkspaceArchives: async () => ({ archives: [], nextCursor: null }) };

test('主agent保存中断连再连，旧回包不覆盖且保存按钮重新可用', async t => {
  const gate = deferred(); let value = { workspace: 'desk' };
  const api = async (route, options) => flowRoutes(route) ?? (options?.method ? gate.promise : value);
  const g = await view(t, 'GlobalSettingsPage.jsx', { api, workspaces: [workspace, { id: 'other', displayName: '另一个' }], agents: {}, crew: { profile: { name: '示例用户' }, ...archiveReads }, homeEnabled: true });
  await chooseOption(g.root.querySelector('#settings-main-agent'), 'other');
  await g.update({ disabled: true }); value = { workspace: null }; await g.update({ disabled: false });
  await settled(() => gate.resolve({ workspace: 'other' })); await settled();
  const field = g.root.querySelector('#settings-main-agent');
  assert.equal(field.value, ''); assert.equal(field.disabled, false);
});

const quietApi = async route => flowRoutes(route) ?? { workspace: null };
test('资料同步：默认勾着，取消勾直接保存，再勾上先确认，取消不写、确认才写', async t => {
  const writes = [], crew = { profile: { name: 'Person', avatar: null }, profileSynced: true, ...archiveReads, setProfileSync: async value => { writes.push(value); crew.profileSynced = value; } };
  const g = await view(t, 'GlobalSettingsPage.jsx', { api: quietApi, workspaces: [], agents: {}, crew });
  const checkbox = () => g.root.querySelector('.settings-profile-sync input[type="checkbox"]');
  assert.equal(checkbox().checked, true);
  await click(checkbox()); await settled();
  assert.deepEqual(writes, [false]); assert.equal(checkbox().checked, false);
  await click(checkbox());
  assert.deepEqual(writes, [false]); assert.equal(checkbox().checked, false);
  assert.match(g.text(), /侧栏顶上的头像和名字会换成“我的资料”.*不再保留/);
  await click(g.button('取消')); assert.deepEqual(writes, [false]);
  assert.ok(!g.root.querySelector('#profile-sync-description'), 'cancelling closes the confirmation');
  await click(checkbox()); const confirm = g.button('确认同步');
  await act(async () => { confirm.click(); confirm.click(); }); await settled();
  assert.deepEqual(writes, [false, true]); assert.equal(checkbox().checked, true);
});

test('同步写失败仍显示原状态和错误；保存中禁止重复写，坏文件警告显示在设置页', async t => {
  const gate = deferred(), writes = [], crew = { profile: { name: 'Person' }, profileSynced: true, ...archiveReads, profileSyncError: { message: '同步设置读不出来，原文件没有改动' }, setProfileSync: async value => { writes.push(value); await gate.promise; throw Error('仍保留原来的资料和同步设置'); } };
  const g = await view(t, 'GlobalSettingsPage.jsx', { api: quietApi, workspaces: [], agents: {}, crew });
  const checkbox = () => g.root.querySelector('.settings-profile-sync input[type="checkbox"]');
  await act(async () => { checkbox().click(); checkbox().click(); });
  assert.equal(checkbox().disabled, true);
  assert.deepEqual(writes, [false]);
  await settled(() => gate.resolve()); await settled();
  assert.equal(checkbox().checked, true); assert.equal(checkbox().disabled, false);
  assert.match(g.text(), /同步设置读不出来/); assert.match(g.text(), /仍保留原来的资料和同步设置/);
});

test('全局设置复用唯一个人资料动作，老bridge中枢保持三态只读，旧看板只留项目发现不再读主agent', async t => {
  const names = [], images = [], writes = [], png = new Blob(['png']);
  paintable(t, png);
  const crew = { profile: { name: '示例用户', avatar: 'blob:user' }, ...archiveReads, saveProfileName: async name => { names.push(name); }, saveProfileAvatar: async blob => { images.push(blob); } };
  const g = await view(t, 'GlobalSettingsPage.jsx', { api: async (route, options) => { if (options?.method) writes.push(route); return quietApi(route); }, workspaces: [], agents: {}, crew, homeEnabled: true });
  await click(g.button('修改示例用户的名字'));
  await type(g.root.querySelector('input[aria-label="新的名字"]'), '新名字');
  await submit(g.root.querySelector('.editable-name form')); await settled();
  assert.deepEqual(names, ['新名字']); assert.deepEqual(writes, [], 'the name goes through the shared profile action only');
  await saveAvatar(g.root, '示例用户');
  assert.deepEqual(images, [png]); assert.deepEqual(writes, [], 'the avatar goes through the shared profile action only');
  assert.ok(g.root.querySelector('[aria-labelledby="archived-workspaces-title"]'));
  assert.match(g.text(), /我的资料.*中枢.*服务器.*主 agent/);
  await g.update({ homeEnabled: false }); assert.match(g.text(), /这台电脑/);
  await g.update({ homeEnabled: undefined }); assert.match(g.text(), /正在读取中枢信息/);
  assert.ok(!g.root.querySelector('#settings-hub'), 'an old bridge has no hub picker');
  assert.doesNotMatch(g.text(), /换中枢在多设备那一版/);
  const requests = [];
  const board = await view(t, 'board/BoardSettings.jsx', { api: async route => requests.push(route), workspaces: [], agents: {}, sideWindowWorkspaces: [], refreshSideWindows() {}, discovery: { consent: 'no', status: 'idle', busy: false, changeConsent() {} } });
  assert.doesNotMatch(board.text(), /主 Agent 工作区|主 agent/);
  assert.match(board.text(), /允许查看文件夹记录/); assert.doesNotMatch(board.text(), /副窗/); assert.equal(requests.length, 0);
});

test('基本信息页签的陪伴开关当场存、在途锁对话框，开/关后副窗设置里的对话接力跟着出现/消失', async t => {
  const gate = deferred(), writes = []; let closes = 0;
  let current = { ...workspace, companion: false, lockedMouse: null };
  let nextPromise = gate.promise;
  const d = await dialog(t, {
    workspace: current,
    onClose: () => closes++,
    onSave: async input => {
      writes.push(input);
      current = await nextPromise;
      return current;
    },
  });
  const toggle = () => d.root.querySelector('#workspace-companion-switch');
  assert.equal(toggle().getAttribute('aria-checked'), 'false');
  assert.match(d.text(), /开着时可以开几扇主窗，你跟哪扇说话哪扇醒着，其余休眠。/);
  assert.equal(d.root.querySelector('.workspace-conversation-relay'), null);
  await act(async () => { toggle().click(); toggle().click(); });
  assert.deepEqual(writes, [{ companion: true }]);
  assert.equal(toggle().disabled, true);
  assert.equal(d.button('保存名字').disabled, true);
  assert.equal(d.button('归档工作区').disabled, true);
  await dispatch(d.dialogs()[0], new Event('cancel', { cancelable: true }));
  assert.equal(closes, 0);
  await settled(() => gate.resolve({ ...current, companion: true, conversationRelay: { enabled: true, content: 'messages' } }));
  await d.update({ workspace: current });
  assert.equal(toggle().getAttribute('aria-checked'), 'true');
  assert.equal(toggle().disabled, false);
  assert.equal(d.button('保存名字').disabled, false);
  assert.ok(d.root.querySelector('.workspace-conversation-relay'));
  const off = deferred();
  nextPromise = off.promise;
  await act(async () => { toggle().click(); });
  await settled(() => off.resolve({ ...workspace, companion: false, lockedMouse: null }));
  await d.update({ workspace: current });
  assert.deepEqual(writes, [{ companion: true }, { companion: false }]);
  assert.equal(toggle().getAttribute('aria-checked'), 'false');
  assert.equal(d.root.querySelector('.workspace-conversation-relay'), null);
});

test('陪伴开关存不成时留原样：两种 409 显示后台原句，500 与断网显示通用连接提示', async t => {
  const locked409 = '这个工作区已锁定，只能开一扇主窗，不能开启陪伴。';
  const multiMain409 = '这个工作区开着 2 扇主窗，先关到只剩一扇再关陪伴。';
  let failure = null;
  const d = await dialog(t, {
    workspace: { ...workspace, companion: false, lockedMouse: null },
    onSave: async () => { throw failure; },
  });
  const toggle = () => d.root.querySelector('#workspace-companion-switch');
  failure = Object.assign(new Error(locked409), { status: 409 });
  await click(toggle()); await settled();
  assert.equal(toggle().getAttribute('aria-checked'), 'false');
  assert.match(d.text(), new RegExp(locked409));

  await d.update({ workspace: { ...workspace, companion: true, lockedMouse: null } });
  failure = Object.assign(new Error(multiMain409), { status: 409 });
  await click(toggle()); await settled();
  assert.equal(toggle().getAttribute('aria-checked'), 'true');
  assert.match(d.text(), new RegExp(multiMain409));

  failure = Object.assign(new Error('工作区设置未能保存，请重试。'), { status: 500 });
  await click(toggle()); await settled();
  assert.equal(toggle().getAttribute('aria-checked'), 'true');
  assert.match(d.text(), /没保存成功，设置保持原样；请检查连接后再试。/);
  assert.doesNotMatch(d.text(), /工作区设置未能保存，请重试。/);

  failure = new Error('fetch failed');
  await click(toggle()); await settled();
  assert.equal(toggle().getAttribute('aria-checked'), 'true');
  assert.match(d.text(), /没保存成功，设置保持原样；请检查连接后再试。/);
  assert.doesNotMatch(d.text(), /fetch failed/);
});

test('锁定工作区陪伴关着时置灰不可点并说明；陪伴开着的锁定工作区照常能关，关完后置灰', async t => {
  const writes = [];
  const d = await dialog(t, {
    workspace: { ...workspace, companion: false, lockedMouse: '示例鼠' },
    onSave: async input => { writes.push(input); },
  });
  const toggle = () => d.root.querySelector('#workspace-companion-switch');
  assert.equal(toggle().disabled, true);
  assert.equal(toggle().getAttribute('aria-checked'), 'false');
  assert.match(d.text(), /这个工作区锁定了一只鼠，不能开陪伴。/);
  await click(toggle()); await settled();
  assert.deepEqual(writes, []);

  await d.update({
    workspace: { ...workspace, companion: true, lockedMouse: '示例鼠' },
    onSave: async input => { writes.push(input); return { ...workspace, companion: false, lockedMouse: '示例鼠' }; },
  });
  assert.equal(toggle().disabled, false);
  assert.equal(toggle().getAttribute('aria-checked'), 'true');
  assert.doesNotMatch(d.text(), /这个工作区锁定了一只鼠，不能开陪伴。/);
  await click(toggle()); await settled();
  await d.update({ workspace: { ...workspace, companion: false, lockedMouse: '示例鼠' } });
  assert.deepEqual(writes, [{ companion: false }]);
  assert.equal(toggle().getAttribute('aria-checked'), 'false');
  assert.equal(toggle().disabled, true);
  assert.match(d.text(), /这个工作区锁定了一只鼠，不能开陪伴。/);
});

test('桌面工作区设置和窗口设置的页签仍是竖排：报 vertical，上下键切页，左右键不动', async t => {
  const press = async key => { await dispatch(document.activeElement, new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true })); await settled(); };
  const v = await dialog(t);
  assert.equal(v.root.querySelector('.workspace-settings-dialog [role="tablist"]').getAttribute('aria-orientation'), 'vertical');
  assert.ok(v.root.querySelector('#workspace-settings-tab-hooks'), 'this computer shows the Hook page');
  v.root.querySelector('#workspace-settings-tab-basic').focus(); await settled();
  await press('ArrowRight'); assert.equal(document.activeElement.id, 'workspace-settings-tab-basic');
  await press('ArrowDown'); assert.equal(document.activeElement.id, 'workspace-settings-tab-side'); assert.equal(v.root.querySelector('#workspace-settings-panel-side').hidden, false);
  const w = await view(t, 'WindowSettings.jsx', { client: { device: () => ({ kind: 'local' }), api: async () => ({}) }, name: 'Window', windowId: 'main', isMainWindow: false, runner: 'claude', transport: 'local', onClose() {} });
  assert.equal(w.root.querySelector('[role="tablist"]').getAttribute('aria-orientation'), 'vertical');
  const first = w.root.querySelector('[role="tab"]'); first.focus(); await settled();
  await press('ArrowRight'); assert.equal(document.activeElement, first);
  await press('ArrowDown'); assert.equal(document.activeElement, all(w.root, '[role="tab"]')[1]);
});

test('Hook 页的「打开」先照关闭那条路关掉工作区设置，再在侧栏开清单', async t => {
  const events = [];
  const hooks = { manifest: { path: '.agents/hooks.json', status: 'ready' }, brands: [], entries: [], unattributed: [], unsupported: [], unknownTools: [], journalProblems: [] };
  const client = { bridge: {}, deviceId: 'local', revision: () => 0, api: async route => { assert.equal(route, '/api/workspaces/desk/hooks'); return hooks; } };
  const v = await dialog(t, { client, onClose: () => events.push('close'), onOpenFile: file => events.push(['open', file.path]) });
  await click(v.root.querySelector('#workspace-settings-tab-hooks')); await settled();
  await click(v.button('打开')); await settled();
  assert.deepEqual(events, ['close', ['open', '.agents/hooks.json']]);
});
