import test from 'node:test';
import assert from 'node:assert/strict';
import React from 'react';
import { act, button, click, dispatch, failOnConsoleErrors, load, mount, settled, submit, type } from './dom-harness.mjs';
import * as api from '../src/workspaceDocs.js';
import { workspaceDocTemplates as templates } from '../src/workspaceDocTemplates.js';

failOnConsoleErrors();
const h = React.createElement;
const keys = ['system', 'user', 'base', 'mainAgent', 'claude', 'agents'];
const snapshot = () => ({ docs: Object.fromEntries(keys.map(key => [key, { key, state: 'missing', bytes: 0, symlink: false }])), baseSource: 'app', mainAgentSource: 'app', mainAgentInclude: true, mainAgent: null });
const part = key => api.docParts.find(item => item.key === key);
const deferred = () => { let resolve, reject; const promise = new Promise((a, b) => { resolve = a; reject = b; }); return { promise, resolve, reject }; };
const page = () => document.body;
const docsSection = () => page().querySelector('section.workspace-docs');
const row = title => page().querySelector(`.workspace-doc-row[aria-label="${title}"]`);
const rowButton = (title, label) => button(row(title), label);
const docsButton = label => button(docsSection(), label);
const confirmDialog = titleId => page().querySelector(`dialog[aria-labelledby="${titleId}"]`);
const cancel = () => new Event('cancel', { cancelable: true });

async function view(t, file, props) {
  const Component = load(file), mounted = await mount(h(Component, props));
  t.after(mounted.unmount); await settled();
  return {
    root: mounted.container, unmount: mounted.unmount,
    async update(next) { props = { ...props, ...next }; await mounted.rerender(h(Component, props)); await settled(); },
  };
}
const docs = (t, client, extra) => view(t, 'WorkspaceDocs.jsx', { client, workspaceId: 'desk', devices: [], deviceClient() {}, onSaved() {}, onCancel() {}, onPendingChange() {}, ...extra });
const onboarding = (t, client, save) => view(t, 'OnboardingDocs.jsx', { record: { workspaceId: 'desk', model: { provider: 'codex' } }, client, device: { name: 'Fixture' }, save });
const picker = (t, props) => view(t, 'WorkspaceDocPicker.jsx', { part: api.docParts[0], onSelect() {}, onError() {}, onClose() {}, ...props });
const editor = (t, props) => view(t, 'WorkspaceDocEditor.jsx', { workspaceId: 'desk', onClose() {}, ...props });
const listing = (...names) => async () => ({ entries: names.map(name => ({ kind: 'file', name })) });

async function draft(title, value) {
  await click(rowButton(title, '现在去写')); await settled();
  const dialog = page().querySelector('dialog.workspace-doc-editor');
  await type(dialog.querySelector('textarea'), value);
  await click(button(dialog, '保存草稿')); await settled();
}

test('a late document snapshot cannot replace the workspace that is now open', async t => {
  const old = deferred(), calls = [];
  const newer = snapshot(); newer.docs.system = { key: 'system', state: 'ready', bytes: 23 };
  const v = await docs(t, { api(route) { calls.push(route); return route === '/api/workspaces/desk/docs' ? old.promise : Promise.resolve(newer); } });
  await v.update({ workspaceId: 'studio' });
  assert.match(row('SP 第一段').textContent, /已有 · 23 B/);
  await settled(() => old.resolve(snapshot()));
  assert.match(row('SP 第一段').textContent, /已有 · 23 B/);
  assert.deepEqual(calls, ['/api/workspaces/desk/docs', '/api/workspaces/studio/docs']);
});

test('onboarding save and continue handles a failed post-save refresh through the real document reader', async t => {
  const gate = deferred(), steps = []; let reads = 0, writes = 0;
  const client = { async api(route, options) {
    if (options) { writes++; await gate.promise; return {}; }
    if (++reads > 1) throw Error('refresh unavailable');
    return snapshot();
  } };
  await onboarding(t, client, record => steps.push(record.step));
  await draft('SP 第一段', 'original text');
  await click(button(page(), '说明书就这样，继续'));
  const go = button(page(), '保存并继续');
  await act(async () => { go.click(); go.click(); });
  assert.equal(writes, 1); assert.deepEqual(steps, []);
  await settled(() => gate.resolve());
  assert.equal(reads, 2); assert.deepEqual(steps, ['build']);
  assert.ok(docsSection().querySelector('[role="alert"]'), 'the reader surfaces the refresh error');
});

test('failed onboarding document write stays on this step with the draft and retries before continuing', async t => {
  const steps = []; let writes = 0;
  const client = { async api(route, options) {
    if (!options) return snapshot();
    if (++writes === 1) throw Object.assign(Error('document write denied'), { status: 500, code: 'doc_write_failed' });
    return {};
  } };
  await onboarding(t, client, record => steps.push(record.step));
  await draft('SP 第一段', 'original text');
  const save = async () => { await click(button(page(), '说明书就这样，继续')); await click(button(page(), '保存并继续')); await settled(); };
  await save(); assert.deepEqual(steps, []); assert.match(docsSection().textContent, /document write denied/);
  assert.match(docsSection().textContent, /待保存/);
  await save(); assert.equal(writes, 2); assert.deepEqual(steps, ['build']);
});

test('switching workspaces during a document save cannot release the current write before its receipt', async t => {
  const old = deferred(), calls = [], locks = []; let saved = 0;
  const v = await docs(t, { api: async (route, options) => {
    if (!options) return snapshot();
    calls.push(route); return route.includes('/desk/') ? old.promise : {};
  } }, { onSavingChange: value => { locks.push(value); }, onSaved: () => saved++ });
  await draft('SP 第一段', 'old draft'); await click(docsButton('保存这次选择'));
  await v.update({ workspaceId: 'studio' });
  assert.equal(rowButton('SP 第一段', '现在去写').disabled, true, '换工作区不能提前解除上一份写入的互斥');
  await settled(() => old.resolve({}));
  assert.equal(saved, 0); assert.doesNotMatch(docsSection().textContent, /已保存 ·/);
  await draft('SP 第一段', 'new draft'); await click(docsButton('保存这次选择')); await settled();
  assert.deepEqual(calls, ['/api/workspaces/desk/docs/system', '/api/workspaces/studio/docs/system']);
  assert.deepEqual(locks, [true, false, true, false]); assert.equal(saved, 1);
});

for (const [state, label, enabled] of [
  ['missing', '先空着', [true, true, false]], ['empty', '先空着', [true, true, true]],
  ['ready', '已有 · 11 B', [true, true, true]], ['too_large', '超过 256 KiB', [true, true, true]],
  ['not_file', '不是文件；开窗会失败', [false, false, false]], ['unreadable', '读不到；开窗会失败', [false, false, false]],
]) test(`状态表 ${state}`, () => {
  const result = api.docState({ key: 'system', state, bytes: state === 'too_large' ? 262149 : 11 }, part('system'), undefined);
  assert.ok(result.label.includes(label)); assert.deepEqual([result.choose, result.edit, result.clear], enabled);
});
for (const state of ['ready', 'unreadable', 'too_large', 'missing']) test(`软链优先于${state}`, () => {
  const result = api.docState({ key: 'base', state, symlink: true, pointer: true }, part('base'), 'workspace');
  assert.match(result.label, /软链.*跟 AGENTS.md 是同一份/); assert.deepEqual([result.choose, result.edit, result.clear], [false, false, false]);
});
test('用不上 Claude 时平常的状态只写那句，文件有毛病照旧说原因、按钮照旧', () => {
  const unused = doc => api.partState({ ...snapshot(), usesClaude: false, docs: { ...snapshot().docs, claude: { key: 'claude', bytes: 11, ...doc } } }, part('claude'));
  for (const state of ['missing', 'empty', 'ready']) assert.equal(unused({ state }).label, api.CLAUDE_UNUSED);
  for (const [doc, reason, enabled] of [
    [{ state: 'ready', symlink: true, pointer: true }, '软链，是你自己链的，App 不替你改 · 跟 AGENTS.md 是同一份', false],
    [{ state: 'not_file' }, '不是文件；Claude 窗口读不到它', false], [{ state: 'unreadable' }, '读不到；Claude 窗口读不到它', false],
    [{ state: 'too_large', bytes: 262149 }, '超过 256 KiB，这里打不开；开窗照常用它', true], [{ state: 'ready', pointer: true }, '跟 AGENTS.md 是同一份', true],
  ]) {
    const result = unused(doc);
    assert.ok(result.label.startsWith(`${api.CLAUDE_UNUSED} · `) && result.label.includes(reason), result.label);
    assert.equal(result.unused, true); assert.equal(result.edit, enabled);
  }
});
test('来源只看这一格自己的来源，指针与失败提示按格说', () => {
  for (const key of ['base', 'mainAgent']) {
    assert.match(api.docState({ key, state: 'missing', bytes: 0 }, part(key), 'app').label, /App 自带/);
    assert.match(api.docState({ key, state: 'ready', bytes: 10 }, part(key), 'workspace').label, /用的是你自己的/);
  }
  assert.match(api.docState({ key: 'claude', state: 'ready', pointer: true, bytes: 11 }, part('claude'), undefined).label, /跟 AGENTS.md 是同一份/);
  assert.match(api.docState({ key: 'agents', state: 'not_file' }, part('agents'), undefined).label, /Claude 以外的窗口会开不起来/);
  assert.match(api.docState({ key: 'mainAgent', state: 'unreadable' }, part('mainAgent'), 'workspace').label, /主 agent 窗口会开不起来/);
  for (const [error, message] of [[{ status: 404 }, '那台设备的后台还没有这一块，先更新它'], [{ code: 'workspace_not_found' }, '工作区没了'], [{ code: 'workspace_unavailable' }, '文件夹不在了']]) assert.equal(api.docsError(error), message);
});
for (const [file, message] of [
  [{ type: 'image' }, '只能用文本文件'], [{ type: 'binary' }, '只能用文本文件'],
  [{ type: 'text', truncated: true, content: '�' }, '超过 256 KiB，用不了'],
  [{ type: 'text', truncated: false, content: '' }, '这份是空的'],
  [{ type: 'text', truncated: false, content: '你好�' }, '读不出来的字'],
]) test(`选文件拒收 ${message} ${file.type}`, async t => {
  let writes = 0, selected = 0, error;
  const device = { id: 'local', kind: 'local', state: 'ready' };
  const client = { device: () => device, fileService: { directory: listing('sample.md'), file: async () => file }, api: () => writes++ };
  const v = await picker(t, { client, devices: [device], deviceClient: () => client, onSelect: () => selected++, onError: value => error = value });
  await click(button(v.root, 'sample.md'));
  await click(button(v.root, '用这份')); await settled();
  assert.match(v.root.textContent, new RegExp(message)); assert.match(error, new RegExp(message)); assert.equal(selected, 0); assert.equal(writes, 0);
});
test('跨设备选择只读一次，保存只写目标；清空新草稿撤销，不发DELETE', async t => {
  const calls = [], state = snapshot(), target = { id: 'target', kind: 'ssh', name: '目标设备', state: 'ready' }, source = { id: 'local', kind: 'local', state: 'ready' };
  const client = { device: () => target, api: async (route, options) => { calls.push({ route, ...options }); return options ? {} : state; }, fileService: { directory: listing() } };
  const other = { device: () => source, fileService: { directory: listing('source.md'), file: async (location, path) => { calls.push({ source: true, location, path }); return { type: 'text', content: '完整原文\n', truncated: false }; } } };
  const v = await docs(t, client, { devices: [target, source], deviceClient: () => other });
  for (let i = 0; i < 4; i++) await v.update({}); assert.equal(calls.length, 1);
  await click(rowButton('SP 第一段', '选已有文件')); await settled();
  const dialog = page().querySelector('dialog.workspace-doc-picker'), device = dialog.querySelector('#workspace-doc-source-device');
  await act(async () => { device.value = 'local'; device.dispatchEvent(new Event('change', { bubbles: true })); }); await settled();
  await click(button(dialog, 'source.md'));
  await click(button(dialog, '用这份')); await settled();
  assert.equal(calls.filter(c => c.method).length, 0); assert.match(docsSection().textContent, /待保存：这台电脑的 source.md 拷来/);
  await click(docsButton('保存这次选择')); await settled();
  assert.deepEqual(calls.filter(c => c.method), [{ route: '/api/workspaces/desk/docs/system', method: 'PUT', body: { content: '完整原文\n' } }]);
  await draft('SP 第二段', '未存'); await click(rowButton('SP 第二段', '先空着')); assert.equal(docsButton('保存这次选择').disabled, true);
  assert.equal(calls.filter(c => c.source).length, 1);
});
test('三块先攒不写、取消清零；逐块等待，失败继续，再存只重试失败块', async t => {
  const state = snapshot(); state.docs.claude = { key: 'claude', state: 'ready', bytes: 11 };
  const calls = [], counts = [], locks = [], first = deferred(); let fail = true, saved = 0, canceled = 0;
  const client = { api: async (route, options) => {
    calls.push({ route, ...options });
    if (!options) return state;
    if (route.endsWith('/system')) await first.promise;
    if (route.endsWith('/user') && fail) throw Object.assign(Error('写入失败，旧文件没动'), { status: 500, code: 'doc_write_failed' });
    return { backedUp: options.method === 'DELETE' ? 'old.md' : null, deleted: false };
  } };
  await docs(t, client, { onPendingChange: n => counts.push(n), onSavingChange: n => { locks.push(n); return true; }, onSaved: () => saved++, onCancel: () => canceled++ });
  const collect = async () => { await draft('SP 第一段', 'one'); await draft('SP 第二段', 'two'); await click(rowButton('CLAUDE.md', '先空着')); await click(button(confirmDialog('workspace-doc-clear-title'), '先空着')); };
  await collect(); assert.equal(counts.at(-1), 3); assert.equal(calls.length, 1);
  await click(docsButton('取消')); assert.equal(counts.at(-1), 0); assert.equal(canceled, 1); assert.equal(calls.length, 1);
  await collect(); const save = docsButton('保存这次选择');
  await act(async () => { save.click(); save.click(); }); assert.equal(calls.filter(c => c.method).length, 1); assert.equal(docsButton('取消').disabled, true);
  await settled(() => first.resolve());
  assert.deepEqual(calls.filter(c => c.method).map(c => [c.route.split('/').at(-1), c.method]), [['system', 'PUT'], ['user', 'PUT'], ['claude', 'DELETE']]);
  assert.equal(counts.at(-1), 1); assert.equal(saved, 0); assert.match(docsSection().textContent, /写入失败，旧文件没动/); assert.match(docsSection().textContent, /旧的已留底/);
  fail = false; await click(docsButton('保存这次选择')); await settled();
  assert.equal(saved, 1); assert.equal(counts.at(-1), 0); assert.equal(calls.filter(c => c.method).length, 4); assert.deepEqual(locks, [true, false, true, false]);
  assert.equal(calls.filter(c => !c.method).length, 3);
});
test('第三段从自带读；模板确认、空内容不存、草稿不写盘', async t => {
  const calls = []; let value;
  const v = await editor(t, { client: { api: async route => { calls.push(route); return { content: 'App 自带正文' }; } }, part: part('base'), doc: snapshot().docs.base, source: 'app', onSave: content => value = content });
  const area = () => v.root.querySelector('textarea');
  assert.deepEqual(calls, ['/api/workspaces/desk/docs/base?source=app']);
  assert.equal(area().value, 'App 自带正文');
  await click(button(v.root, '点击使用模版编辑')); await click(button(v.root, '使用模板'));
  assert.equal(area().value, templates.base);
  await type(area(), ''); await click(button(v.root, '保存草稿')); assert.equal(value, undefined); assert.match(v.root.textContent, /还没写内容/);
  await type(area(), '编辑完成'); await click(button(v.root, '保存草稿')); assert.equal(value, '编辑完成'); assert.equal(calls.length, 1);
});
test('工作区设置关闭/Esc/保存名字先确认，说明书共用写锁', async t => {
  const put = deferred(), writes = []; let closes = 0, names = 0;
  const client = { bridge: {}, api: async (route, options) => { if (options?.method) { writes.push(route); return put.promise; } return route === '/api/workspaces/desk/docs' ? snapshot() : {}; } };
  const v = await view(t, 'WorkspaceSettingsDialog.jsx', { workspace: { id: 'desk', windows: [], displayName: '旧名' }, client, onClose: () => closes++, onSave: async () => names++, onArchive() {} });
  const settings = () => page().querySelector('dialog.workspace-settings-dialog');
  await draft('SP 第一段', 'one'); await draft('SP 第二段', 'two');
  await dispatch(settings(), cancel()); assert.equal(closes, 0); assert.match(page().textContent, /说明书有 2 块还没保存/);
  await dispatch(confirmDialog('workspace-doc-discard-title'), cancel());
  await type(v.root.querySelector('#workspace-settings-name'), '新名');
  await submit(settings().querySelector(':scope > form')); assert.equal(names, 0);
  await click(button(confirmDialog('workspace-doc-discard-title'), '放弃并继续')); await settled(); assert.equal(names, 1); assert.equal(closes, 1);
  await click(docsButton('保存这次选择')); assert.deepEqual(writes, ['/api/workspaces/desk/docs/system'], 'the dialog hands the workspace lock to the documents');
  assert.equal(button(v.root, '保存名字').disabled, true); await dispatch(settings(), cancel()); assert.equal(closes, 1);
  await settled(() => put.resolve({}));
});
test('编辑读取失败只提供重读，输入校验失败不能用重读覆盖草稿', async t => {
  let failed = true, reads = 0, saved;
  const v = await editor(t, { client: { api: async () => { reads++; if (failed) throw Object.assign(Error('读不到'), { status: 422 }); return { content: '旧内容' }; } }, part: api.docParts[0], doc: { key: 'system', state: 'ready' }, onSave: value => saved = value });
  const area = () => v.root.querySelector('textarea');
  assert.equal(area().disabled, true); assert.equal(button(v.root, '保存草稿').disabled, true);
  failed = false; await click(button(v.root, '重新读取')); await settled();
  assert.equal(area().value, '旧内容'); assert.equal(reads, 2);
  await type(area(), ''); await click(button(v.root, '保存草稿'));
  assert.match(v.root.textContent, /还没写内容/); assert.ok(!button(v.root, '重新读取'), 'a validation error offers no reread over the draft');
  await click(button(v.root, '点击使用模版编辑')); await click(button(v.root, '保存草稿'));
  assert.equal(saved, templates.system); assert.doesNotMatch(v.root.textContent, /还没写内容/); assert.equal(reads, 2);
});
test('选文件在读取中断线再连接，旧回包不选入也不解开新读锁', async t => {
  const old = deferred(), next = deferred(), selected = []; let reads = 0;
  const device = { id: 'local', kind: 'local', state: 'ready' };
  const client = { device: () => device, fileService: { directory: listing('old.md', 'new.md'), file: () => (++reads === 1 ? old.promise : next.promise) } };
  const v = await picker(t, { client, devices: [device], deviceClient: () => client, onSelect: value => selected.push(value) });
  await click(button(v.root, 'old.md')); await click(button(v.root, '用这份'));
  await v.update({ devices: [{ ...device, state: 'offline' }] });
  await v.update({ devices: [device] });
  await click(button(v.root, 'new.md')); const use = button(v.root, '用这份'); assert.ok(use, 'reconnecting drops the stale read, so the new file is not stuck behind it');
  await act(async () => { use.click(); use.click(); });
  await settled(() => old.resolve({ type: 'text', content: '旧回包', truncated: false }));
  assert.equal(use.getAttribute('aria-busy'), 'true', 'the late old reply leaves the new read locked');
  await click(use); assert.equal(reads, 2); assert.deepEqual(selected, []);
  await settled(() => next.resolve({ type: 'text', content: '新回包', truncated: false })); assert.deepEqual(selected, ['新回包']);
});
test('卸载后晚到写回不调用onSaved，不继续下一块，仍释放共享锁', async t => {
  const gate = deferred(), calls = [], locks = []; let saved = 0;
  const v = await docs(t, { api: async (route, options) => { calls.push(route); return options ? gate.promise : snapshot(); } }, { onSaved: () => saved++, onSavingChange: active => { locks.push(active); } });
  await draft('SP 第一段', 'one'); await draft('SP 第二段', 'two'); await click(docsButton('保存这次选择')); await v.unmount(); await settled(() => gate.resolve({}));
  assert.equal(saved, 0); assert.equal(calls.length, 2); assert.deepEqual(locks, [true, false]);
});

test('主 agent 那格：没有「先空着」；关掉只攒着，保存才写「带上」设置', async t => {
  const state = { ...snapshot(), mainAgent: { workspace: 'desk', name: '桌子' } }, calls = [];
  await docs(t, { api: async (route, options) => { if (!options) return state; calls.push({ route, ...options }); return { include: false }; } });
  const cell = row('主 agent 提示词'), box = cell.querySelector('[role="switch"]');
  assert.match(cell.textContent, /App 自带/); assert.equal(box.getAttribute('aria-checked'), 'true');
  assert.equal([...cell.querySelectorAll('button')].some(item => item.textContent === '先空着'), false);
  assert.doesNotMatch(cell.textContent, /只有主 agent 工作区才带/);
  await click(box); assert.match(cell.textContent, /待保存：不带/); assert.equal(calls.length, 0);
  await click(docsButton('保存这次选择')); await settled();
  assert.deepEqual(calls, [{ route: '/api/workspaces/desk/docs/mainAgentInclude', method: 'PUT', body: { include: false } }]);
  assert.match(cell.textContent, /已保存/);
});
test('不是主 agent 的工作区，那格说清现在谁是主 agent', async t => {
  await docs(t, { api: async () => ({ ...snapshot(), mainAgent: { workspace: 'studio', name: '工作室' } }) });
  assert.match(row('主 agent 提示词').textContent, /只有主 agent 工作区才带；现在的主 agent 是「工作室」/);
});
for (const [name, change, expected] of [
  ['带出厂那份', { mainAgent: { workspace: 'desk', name: '桌子' } }, /主 agent 提示词：带上 · App 自带/],
  ['带自己改的那份', { mainAgent: { workspace: 'desk', name: '桌子' }, mainAgentSource: 'workspace', docs: { ...snapshot().docs, mainAgent: { key: 'mainAgent', state: 'ready', bytes: 12 } } }, /主 agent 提示词：带上 · 用的是你自己的 · 12 B/],
  ['关着', { mainAgent: { workspace: 'desk', name: '桌子' }, mainAgentInclude: false }, /主 agent 提示词：不带 · 「带上」关着/],
  ['不是主 agent', { mainAgent: { workspace: 'studio', name: '工作室' } }, /主 agent 提示词：不带 · 这里现在还不是主 agent/],
]) test(`引导摘要的主 agent 那格照实说：${name}`, async t => {
  const client = { api: async route => (route.endsWith('/docs') ? { ...snapshot(), ...change } : { wakeItems: [] }) };
  const v = await view(t, 'OnboardingGuide.jsx', { client, record: { state: 'active', guide: 'receipt', workspaceId: 'desk', mainWindowId: 'main', model: { provider: 'claude' } }, device: { name: 'Fixture' } });
  assert.match(v.root.textContent, expected); assert.doesNotMatch(v.root.textContent, /主 agent 提示词：未配置/);
  assert.match(v.root.textContent, /第二段：未配置，跳过/);
});
test('工作区用不上 Claude：第三段、CLAUDE.md 灰掉写清用不上，按钮照旧能点；别的格不动', async t => {
  await docs(t, { api: async () => ({ ...snapshot(), usesClaude: false }) });
  for (const title of ['SP 第三段', 'CLAUDE.md']) {
    const cell = row(title);
    assert.ok(cell.classList.contains('is-unused'));
    assert.equal(cell.querySelector('.workspace-doc-state').textContent, '这个工作区现在没有 Claude 窗口，用不上');
    assert.equal(rowButton(title, '现在去写').disabled, false);
  }
  for (const title of ['SP 第一段', 'SP 第二段', '主 agent 提示词', 'AGENTS.md']) assert.equal(row(title).classList.contains('is-unused'), false);
});
for (const [name, usesClaude] of [['用得上 Claude', true], ['那台旧后台没回这个字段', undefined]]) test(`${name}：第三段、CLAUDE.md 跟原来一样`, async t => {
  await docs(t, { api: async () => ({ ...snapshot(), usesClaude }) });
  for (const title of ['SP 第三段', 'CLAUDE.md']) {
    assert.equal(row(title).classList.contains('is-unused'), false);
    assert.doesNotMatch(row(title).textContent, /用不上/);
  }
});
test('引导摘要里用不上 Claude 的两格也照实说', async t => {
  const client = { api: async route => (route.endsWith('/docs') ? { ...snapshot(), usesClaude: false } : { wakeItems: [] }) };
  const v = await view(t, 'OnboardingGuide.jsx', { client, record: { state: 'active', guide: 'receipt', workspaceId: 'desk', mainWindowId: 'main', model: { provider: 'kimi' } }, device: { name: 'Fixture' } });
  assert.match(v.root.textContent, /第三段：这个工作区现在没有 Claude 窗口，用不上/);
  assert.match(v.root.textContent, /CLAUDE\.md：这个工作区现在没有 Claude 窗口，用不上/);
});
