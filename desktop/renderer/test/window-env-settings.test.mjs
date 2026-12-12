import test, { beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { inspect } from 'node:util';
import React from 'react';
import { act, button, click, dispatch, failOnConsoleErrors, load, mount, settled, submit, type } from './dom-harness.mjs';

failOnConsoleErrors();
const h = React.createElement;
const deferred = () => { let resolve, reject; const promise = new Promise((yes, no) => { resolve = yes; reject = no; }); return { promise, resolve, reject }; };
const rules = { namePattern: '^[A-Z_][A-Z0-9_]*$', nameMaxLength: 64, valueMaxLength: 4096, maxEntries: 50, reservedPrefixes: ['MOUSECREW_'], reservedNames: ['HOME'] };
const route = '/api/agents/test-window/env';
const docsRead = { docs: Object.fromEntries(['system', 'user', 'base', 'claude', 'agents'].map(key => [key, { key, state: 'missing', bytes: 0, symlink: false }])), baseSource: 'app' };
const cancel = () => new Event('cancel', { cancelable: true });
const enter = () => new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true });

const logs = [];
beforeEach(t => { logs.length = 0; t.mock.method(Storage.prototype, 'setItem'); for (const name of ['log', 'info', 'warn', 'debug', 'trace', 'table', 'dir']) t.mock.method(console, name, (...args) => { logs.push(args); }); });
const consoleText = () => inspect([...logs, ...console.error.mock.calls.map(call => call.arguments)], { depth: Infinity, maxArrayLength: Infinity, maxStringLength: Infinity });
const stored = () => [...[localStorage, sessionStorage].flatMap(store => Array.from({ length: store.length }, (_, index) => `${store.key(index)}=${store.getItem(store.key(index))}`)), ...Storage.prototype.setItem.mock.calls.map(call => call.arguments.join('='))].join('\n');
function noLeak(root, secret) {
  assert.ok(!root.textContent.includes(secret), 'no secret in page text');
  for (const node of root.querySelectorAll('*')) for (const key of ['aria-label', 'title', 'aria-description']) assert.ok(!String(node.getAttribute(key) || '').includes(secret), `no secret in ${key}`);
  assert.ok(!stored().includes(secret), 'no secret in storage');
  assert.ok(!consoleText().includes(secret), 'no secret in console');
}

function envClient({ env = {}, readRules = rules, get, put, other } = {}) {
  const calls = [], writes = [];
  const client = { device: () => ({ kind: 'local' }), api: (path, options) => {
    if (options?.method) writes.push(path);
    if (!path.endsWith('/env')) return other?.(path, options) ?? Promise.resolve(path === '/api/workspaces/desk/docs' ? docsRead : {});
    calls.push([path, options]);
    return options?.method === 'PUT' ? (put ? put(options.body.env) : Promise.resolve({ env: options.body.env, restart: [] })) : (get ? get() : Promise.resolve({ env, rules: readRules }));
  } };
  return { client, calls, writes };
}
function envControls(scope) {
  const rowCount = kind => scope().querySelectorAll(`input[id^="window-env-${kind}-"]`).length;
  const controls = {
    button: label => button(scope(), label),
    input: (kind, n = 1) => scope().querySelectorAll(`input[id^="window-env-${kind}-"]`)[n - 1],
    edit: (kind, value, n = 1) => type(controls.input(kind, n), value),
    inputs: () => scope().querySelectorAll('input').length,
    controls: () => [...scope().querySelectorAll('input, button')],
    async add(name = 'EXAMPLE', value = 'sample') { await click(controls.button('添加环境变量')); await controls.edit('name', name, rowCount('name')); await controls.edit('value', value, rowCount('value')); },
    async save() { await click(controls.button('保存环境变量')); await settled(); },
  };
  return controls;
}
async function envView(t, { env, readRules, get, put, ...props } = {}) {
  const { client, calls } = envClient({ env, readRules, get, put }), locks = []; let held = false;
  const Component = load('WindowEnvSettings.jsx');
  let current = { client, windowId: 'test-window', disabled: false, onSavingChange(active) { locks.push(active); if (active && held) return false; held = active; return true; }, ...props };
  let view = await mount(h(Component, current));
  t.after(() => view.unmount());
  return Object.assign(envControls(() => view.container), {
    calls, locks, client, get root() { return view.container; },
    async render(next) { current = { ...current, ...next }; await view.rerender(h(Component, current)); await settled(); },
    unmount: () => view.unmount(),
    async remount() { await view.unmount(); view = await mount(h(Component, current)); await settled(); },
  });
}
async function ready(t, options) { const e = await envView(t, options); await settled(); return e; }

function textOutside(root, inner) {
  let out = '';
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
  for (let node = walker.nextNode(); node; node = walker.nextNode()) if (!inner?.contains(node)) out += node.data;
  return out;
}
const parentProps = { workspace: { id: 'desk', displayName: 'Example', mouseName: '鼠', windows: ['test-window'] }, windowId: 'test-window', onSaveAvatar: async () => {}, onArchive: async () => {}, onClose() {}, onSave: async () => ({}) };
async function dialogView(t, props) {
  const Component = load('WorkspaceSettingsDialog.jsx'); let current = props;
  const view = await mount(h(Component, current)); t.after(view.unmount); await settled();
  const root = view.container, envRoot = () => root.querySelector('fieldset.window-env-settings'), dialog = () => root.querySelector('dialog.workspace-settings-dialog');
  return {
    root, envRoot, dialog, unmount: view.unmount, env: envControls(envRoot),
    async render(next) { current = { ...current, ...next }; await view.rerender(h(Component, current)); await settled(); },
    closeButton: () => button(root, '关闭工作区设置'),
    nameField: () => root.querySelector('#workspace-settings-name'),
    nameForm: () => dialog().querySelector(':scope > form'),
    async submitName() { await submit(dialog().querySelector(':scope > form')); await settled(); },
    escape: () => dispatch(dialog(), cancel()),
    parentAlerts: () => [...root.querySelectorAll('[role="alert"]')].filter(node => !node.closest('[role="tabpanel"]')),
    parentText: () => textOutside(root, envRoot()),
  };
}
async function wired(t, options, overrides = {}) {
  const { client, calls, writes } = envClient(options);
  return Object.assign(await dialogView(t, { ...parentProps, client, ...overrides }), { calls, writes: () => writes });
}
const sideRows = [{ workspace: 'desk', limit: 2, awake: 1 }];
function paintable(t, png) {
  const before = Object.getOwnPropertyDescriptor(globalThis, 'createImageBitmap');
  Object.defineProperty(globalThis, 'createImageBitmap', { configurable: true, writable: true, value: async () => ({ width: 64, height: 64, close() {} }) });
  t.after(() => { if (before) Object.defineProperty(globalThis, 'createImageBitmap', before); else delete globalThis.createImageBitmap; });
  const context = { scale() {}, beginPath() {}, arc() {}, clip() {}, drawImage() {}, clearRect() {} };
  t.mock.method(HTMLCanvasElement.prototype, 'getContext', () => context);
  t.mock.method(HTMLCanvasElement.prototype, 'toBlob', callback => callback(png));
}
async function chooseAvatar(root, name) {
  await click(button(root, `更换${name}的头像`)); await settled();
  const editor = root.querySelector('dialog.avatar-dialog'), picker = editor.querySelector('input[type="file"]');
  Object.defineProperty(picker, 'files', { configurable: true, value: [new File(['png'], 'avatar.png', { type: 'image/png' })] });
  await dispatch(picker, new Event('change', { bubbles: true })); await settled();
  return editor;
}

test('read once, show scope, empty list, dirty comparison, full replacement and clear', async t => {
  const read = deferred(), e = await envView(t, { get: () => read.promise });
  assert.match(e.root.textContent, /环境变量.*主窗、副窗一起.*正忙的等这一轮做完/); assert.match(e.root.textContent, /正在读取…/); assert.ok(!e.button('保存环境变量'), 'nothing to save before the read');
  await settled(() => read.resolve({ env: {}, rules })); assert.equal(e.inputs(), 0); assert.equal(e.button('保存环境变量').disabled, true);
  await e.add('ALPHA', 'one'); assert.equal(e.button('保存环境变量').disabled, false); await e.save();
  assert.deepEqual(e.calls[1], [route, { method: 'PUT', body: { env: { ALPHA: 'one' } } }]);
  assert.match(e.root.textContent, /已保存。/); assert.equal(e.button('保存环境变量').disabled, true);
  await e.edit('value', 'two'); assert.equal(e.button('保存环境变量').disabled, false); await e.edit('value', 'one'); assert.equal(e.button('保存环境变量').disabled, true);
  await e.edit('name', 'BETA'); assert.equal(e.button('保存环境变量').disabled, false); await e.edit('name', 'ALPHA'); assert.equal(e.button('保存环境变量').disabled, true);
  await click(e.button('删除第 1 项')); await e.save(); assert.deepEqual(e.calls.at(-1)[1].body, { env: {} }); assert.equal(e.button('保存环境变量').disabled, true);
});

test('secret gate: hidden by default, only selected input reveals, remount hides, no text/storage/console/error leaks', async t => {
  const secret = 'liangfen-7731', error = Object.assign(Error(`保存被拒绝 ${secret}`), { details: [`检查失败 ${secret}`, '请修改名字。'] });
  const e = await ready(t, { env: { ALPHA: secret, BETA: 'other' }, put: async () => { throw error; } });
  assert.equal(e.input('value').type, 'password'); assert.equal(e.input('value').value, secret); noLeak(e.root, secret);
  await click(e.button('显示')); assert.equal(e.input('value').type, 'text'); assert.equal(e.input('value', 2).type, 'password'); noLeak(e.root, secret);
  await click(e.button('遮住')); assert.equal(e.input('value').type, 'password');
  await click(e.button('显示')); await e.edit('name', 'GAMMA'); await e.save(); noLeak(e.root, secret); assert.match(e.root.textContent, /保存被拒绝 \[已隐藏\]\n检查失败 \[已隐藏\]\n请修改名字。/); assert.equal(e.input('value').value, secret);
  await e.remount(); assert.equal(e.input('value').type, 'password'); noLeak(e.root, secret);
});

for (const [label, change, expected] of [
  ['empty name', e => e.edit('name', ''), /请填.*名字/],
  ['long name', e => e.edit('name', 'A'.repeat(65)), /名字最多 64/],
  ['bad format', e => e.edit('name', 'lower-case'), /名字格式不合规/],
  ['reserved name', e => e.edit('name', 'HOME'), /HOME 是 Pitapat 自己要用的名字，不能填/],
  ['reserved prefix', e => e.edit('name', 'MOUSECREW_TEST'), /MOUSECREW_TEST 是 Pitapat 自己要用的名字，不能填/],
  ['duplicate', e => e.add('ALPHA', 'second'), /ALPHA 重名了/],
  ['long value', e => e.edit('value', 'x'.repeat(4097)), /值最多 4096/],
]) test(`inline validation: ${label}`, async t => {
  const e = await ready(t, { env: { ALPHA: 'one' } }); await change(e); assert.match(e.root.textContent, expected); assert.equal(e.button('保存环境变量').disabled, true); await e.save(); assert.equal(e.calls.length, 1);
});

test('rules come only from response: names, prefix, pattern and all three limits', async t => {
  const e = await ready(t, { readRules: { ...rules, reservedNames: ['NEW_BLOCK'], reservedPrefixes: ['PRIVATE_'], maxEntries: 2 } });
  await e.add('HOME'); assert.equal(e.button('保存环境变量').disabled, false);
  await e.edit('name', 'NEW_BLOCK'); assert.match(e.root.textContent, /NEW_BLOCK 是 Pitapat /); await e.edit('name', 'PRIVATE_X'); assert.match(e.root.textContent, /PRIVATE_X 是 Pitapat /);
  await e.edit('name', 'HOME'); await e.add('SECOND'); assert.equal(e.button('添加环境变量').disabled, true); assert.match(e.root.textContent, /最多 2 项/); await click(e.button('添加环境变量')); assert.equal(e.inputs(), 4); await e.unmount();
  const alternate = await ready(t, { readRules: { ...rules, namePattern: '^[a-z]+$', nameMaxLength: 3, valueMaxLength: 2 } });
  await alternate.add('abc', 'ok'); assert.equal(alternate.button('保存环境变量').disabled, false);
  await alternate.edit('name', 'ABC'); assert.match(alternate.root.textContent, /格式不合规/); await alternate.edit('name', 'abcd'); assert.match(alternate.root.textContent, /名字最多 3/);
  await alternate.edit('name', 'abc'); await alternate.edit('value', 'big'); assert.match(alternate.root.textContent, /值最多 2/);
});

test('too many returned entries are editable but cannot save until reduced', async t => {
  const e = await ready(t, { env: { A: 'a', B: 'b', C: 'c' }, readRules: { ...rules, maxEntries: 2 } });
  assert.match(e.root.textContent, /最多 2 项，请删除多出的项/); await e.edit('value', 'changed'); assert.equal(e.button('保存环境变量').disabled, true);
  await click(e.button('删除第 1 项')); assert.equal(e.button('保存环境变量').disabled, false);
});

for (const [label, broken] of [
  ['missing names', { ...rules, reservedNames: undefined }], ['bad regex', { ...rules, namePattern: '[' }],
  ['missing rules', undefined], ['wrong pattern type', { ...rules, namePattern: 5 }],
  ['bad name length', { ...rules, nameMaxLength: '64' }], ['bad value length', { ...rules, valueMaxLength: -1 }],
  ['bad count', { ...rules, maxEntries: 1.5 }], ['bad prefixes', { ...rules, reservedPrefixes: 'MOUSECREW_' }], ['bad name entry', { ...rules, reservedNames: [null] }],
]) test(`unreadable rules fail closed: ${label}`, async t => {
  const e = await ready(t, { get: async () => ({ env: { HOME: 'must-not-edit' }, rules: broken }) });
  assert.match(e.root.textContent, /读不到环境变量/); assert.equal(e.inputs(), 0); assert.ok(!e.button('保存环境变量'), 'nothing to save without rules');
  for (let i = 0; i < 5; i++) await e.render({ disabled: !!(i % 2), permissions: `changed-${i}` }); assert.equal(e.calls.length, 1);
});

for (const [label, error, expected] of [
  ['not a workspace', Object.assign(Error('这个窗口不属于工作区，环境变量挂在工作区上'), { status: 400 }), '这个窗口不属于工作区，不能配环境变量。'],
  ['missing window', Object.assign(Error('没有这个窗口。'), { status: 404 }), '读不到环境变量。没有这个窗口。'],
  ['old remote backend', Object.assign(Error('HTTP 404'), { status: 404 }), '读不到环境变量。HTTP 404'],
  ['offline', new TypeError('Failed to fetch'), '读不到环境变量。'],
  ['connection not ready', Error('Desktop connection is not ready.'), '读不到环境变量。'],
  ['non-numeric status', Object.assign(Error('Failed to fetch'), { status: '404' }), '读不到环境变量。'],
]) test(`read failure stays closed without retry: ${label}`, async t => {
  const e = await ready(t, { get: async () => { throw error; } }); assert.deepEqual([...e.root.querySelectorAll('[role="alert"]')].map(node => node.textContent), [expected]);
  if (typeof error.status !== 'number') assert.doesNotMatch(e.root.textContent, /[A-Za-z]/);
  assert.ok(!e.button('添加环境变量'), 'no row can be added'); assert.ok(!e.button('保存环境变量'), 'nothing to save');
  await e.render({ disabled: true }); await e.render({ disabled: false }); assert.equal(e.calls.length, 1);
});

for (const [label, restart, expected] of [
  ['unchanged', [], /^已保存。$/],
  ['idle or stopped', [{ id: 'a', queued: false }], /^已保存。开着的窗口会重起用上新的，没开着的下次起来就带上。$/],
  ['queued', [{ id: 'a', queued: true }, { id: 'b', queued: false }, { id: 'c', queued: true }], /其中 2 只正忙，等这一轮做完再重起。$/],
]) test(`save receipt uses returned env and accurate restart wording: ${label}`, async t => {
  const e = await ready(t, { put: async () => ({ env: { NORMALIZED: 'server' }, restart }) }); await e.add(); await e.save();
  const statuses = [...e.root.querySelectorAll('[role="status"]')].map(node => node.textContent); assert.match(statuses.at(-1), expected); assert.doesNotMatch(e.root.textContent, /已重起 \d/);
  assert.equal(e.input('name').value, 'NORMALIZED'); assert.equal(e.input('value').value, 'server'); assert.equal(e.input('value').type, 'password'); assert.equal(e.button('保存环境变量').disabled, true);
  assert.deepEqual(e.locks, [true, false]);
});

for (const [label, failure] of [
  ['400 with details', Object.assign(Error('名字被后台拒绝'), { status: 400, details: ['第一条原因', '第二条原因'] })],
  ['500', Object.assign(Error('环境变量未能保存，请重试。'), { status: 500 })], ['offline', Error('断网了')],
]) test(`save rejection preserves draft and unlocks: ${label}`, async t => {
  const e = await ready(t, { put: async () => { throw failure; } }); await e.add('RETRY', 'draft'); await e.save(); assert.match(e.root.textContent, new RegExp(failure.message));
  for (const detail of failure.details || []) assert.ok(e.root.textContent.includes(detail));
  assert.equal(e.input('value').value, 'draft'); assert.equal(e.button('保存环境变量').disabled, false); assert.doesNotMatch(e.root.textContent, /已保存/); assert.deepEqual(e.locks, [true, false]);
});

for (const phase of ['reading', 'clean', 'dirty', 'saving']) test(`rerender x5 preserves ${phase}, disabled does not refetch or discard`, async t => {
  const read = deferred(), write = deferred(), e = await envView(t, { get: () => read.promise, put: () => write.promise });
  if (phase !== 'reading') await settled(() => read.resolve({ env: { ALPHA: 'one' }, rules }));
  if (phase === 'dirty' || phase === 'saving') await e.edit('value', 'draft');
  if (phase === 'saving') await click(e.button('保存环境变量'));
  for (let i = 0; i < 5; i++) await e.render({ disabled: i % 2 === 0, status: `status-${i}`, permissions: 'ask', wakeMessage: `message-${i}` });
  assert.equal(e.calls.filter(([, options]) => !options).length, 1);
  if (phase === 'reading') { assert.match(e.root.textContent, /正在读取…/); await settled(() => read.resolve({ env: { ALPHA: 'one' }, rules })); }
  if (phase === 'saving') { assert.match(e.root.textContent, /正在保存环境变量/); await settled(() => write.resolve({ env: { ALPHA: 'draft' }, restart: [] })); }
  assert.equal(e.input('value').value, phase === 'dirty' || phase === 'saving' ? 'draft' : 'one');
  assert.ok(e.controls().every(node => node.disabled));
  await e.render({ disabled: false }); assert.equal(e.button('保存环境变量').disabled, phase !== 'dirty');
});

test('shared acquisition rejects double click before rerender; local controls are locked while saving', async t => {
  const write = deferred(), e = await ready(t, { put: () => write.promise }); await e.add();
  const stale = e.button('保存环境变量');
  await act(async () => { stale.click(); stale.click(); });
  assert.equal(e.calls.filter(([, options]) => options?.method === 'PUT').length, 1);
  assert.ok(e.controls().every(node => node.disabled));
  await e.edit('value', 'ignored'); await click(e.button('删除第 1 项')); await click(e.button('显示')); await click(e.button('添加环境变量'));
  assert.equal(e.input('value').value, 'sample'); assert.equal(e.input('value').type, 'password');
  await settled(() => write.resolve({ env: { EXAMPLE: 'sample' }, restart: [] })); assert.equal(e.button('保存环境变量').disabled, true);
});

test('environment editing becomes available when an old save settles after the read source changed', async t => {
  const write = deferred(), e = await ready(t, { env: { ALPHA: 'one' }, put: () => write.promise });
  await e.edit('value', 'old draft'); await click(e.button('保存环境变量'));
  await e.render({ windowId: 'next-window', client: { api: async () => ({ env: { BETA: 'two' }, rules }) } });
  assert.equal(e.input('name').value, 'BETA');
  await settled(() => write.resolve({ env: { ALPHA: 'old draft' }, restart: [] }));
  assert.equal(e.input('value').value, 'two');
  assert.equal(e.input('value').disabled, false, '旧写入没有回执到新读口，仍须释放保存态');
  await e.edit('value', 'new draft'); assert.equal(e.button('保存环境变量').disabled, false);
  assert.deepEqual(e.locks, [true, false]);
});

test('other save blocks environment submit including a retained handler; no independent lock', async t => {
  let held = false; const e = await ready(t, { onSavingChange(active) { if (active && held) return false; held = active; return true; } }); await e.add(); const stale = e.button('保存环境变量');
  held = true; await click(stale); assert.equal(e.calls.length, 1, 'a handler rendered before the other save cannot take the shared lock');
  await e.render({ disabled: true }); assert.equal(e.button('保存环境变量').disabled, true); await e.save(); assert.equal(e.calls.length, 1);
  held = false; await e.render({ disabled: false }); assert.equal(e.button('保存环境变量').disabled, false);
});

for (const phase of ['reading', 'saving']) for (const outcome of ['resolve', 'reject']) test(`unmount during ${phase}: late ${outcome} handled`, async t => {
  const request = deferred(), e = await envView(t, phase === 'reading' ? { get: () => request.promise } : { put: () => request.promise }); await settled();
  if (phase === 'saving') { await e.add(); await click(e.button('保存环境变量')); }
  await e.unmount(); await settled(() => outcome === 'reject' ? request.reject(Error('late failure')) : request.resolve(phase === 'reading' ? { env: {}, rules } : { env: {}, restart: [] }));
  assert.equal(logs.length + console.error.mock.calls.length, 0); if (phase === 'saving') assert.deepEqual(e.locks, [true, false]);
});

test('typed secret gate: draft value never enters storage, console, errors or shared receipt', async t => {
  const secret = 'typed-only-liangfen-9182', write = deferred(), w = await wired(t, { put: () => write.promise });
  assert.equal(w.env.inputs(), 0);
  await w.env.add('TYPED_VALUE', secret); assert.equal(w.env.input('value').value, secret); assert.equal(w.env.input('value').type, 'password');
  const check = () => { noLeak(w.envRoot(), secret); noLeak(w.root, secret); };
  check(); await click(w.env.button('显示')); assert.equal(w.env.input('value').type, 'text'); check();
  await click(w.env.button('遮住')); assert.equal(w.env.input('value').type, 'password'); check();
  await click(w.env.button('保存环境变量')); check(); assert.equal(w.closeButton().disabled, true);
  await settled(() => write.reject(Object.assign(Error(`保存被拒绝 ${secret}`), { status: 400, details: [`检查失败 ${secret}`, '请修改名字。'] })));
  check(); assert.match(w.envRoot().textContent, /保存被拒绝 \[已隐藏\]\n检查失败 \[已隐藏\]\n请修改名字。/);
  assert.equal(w.env.input('value').value, secret); assert.equal(w.env.button('保存环境变量').disabled, false);
  assert.equal(w.parentAlerts().length, 0, 'the dialog itself raises no alert');
});

for (const phase of ['reading', 'clean', 'dirty', 'saving']) test(`wired parent rerender x5 preserves ${phase} with new saving callbacks`, async t => {
  const read = deferred(), write = deferred(), w = await wired(t, { get: () => read.promise, put: () => write.promise });
  if (phase !== 'reading') await settled(() => read.resolve({ env: { ALPHA: 'one' }, rules }));
  if (phase === 'dirty' || phase === 'saving') await w.env.edit('value', 'draft');
  if (phase === 'saving') await click(w.env.button('保存环境变量'));
  for (let i = 0; i < 5; i++) {
    await w.render({ disabled: i % 2 === 0, name: `Window ${i}`, model: `model-${i}`, context: { tokens: i * 1000 }, wakeMessage: `message-${i}` });
    assert.equal(w.calls.filter(([, options]) => !options).length, 1, 'parent updates must not refetch environment');
  }
  if (phase === 'reading') await settled(() => read.resolve({ env: { ALPHA: 'one' }, rules }));
  if (phase === 'saving') await settled(() => write.resolve({ env: { ALPHA: 'draft' }, restart: [] }));
  await w.render({ disabled: false });
  assert.equal(w.env.input('value').value, phase === 'dirty' || phase === 'saving' ? 'draft' : 'one');
  assert.equal(w.env.button('保存环境变量').disabled, phase !== 'dirty');
});

for (const envFailure of [false, true]) test(`env lock clears previous name error and keeps ${envFailure ? 'failure' : 'success'} receipt local`, async t => {
  const write = deferred(), w = await wired(t, { put: () => write.promise }, { onSave: async () => { throw Error('旧设置保存失败'); } });
  await type(w.nameField(), '新名字'); await w.submitName();
  assert.match(w.parentText(), /旧设置保存失败/);
  await w.env.add('NEXT_VALUE', 'next'); await click(w.env.button('保存环境变量'));
  assert.doesNotMatch(w.parentText(), /旧设置保存失败|已保存。/);
  assert.equal(w.closeButton().disabled, true);
  await settled(() => envFailure ? write.reject(Error('本次环境变量未保存')) : write.resolve({ env: { NEXT_VALUE: 'next' }, restart: [] }));
  assert.doesNotMatch(w.parentText(), /旧设置保存失败|已保存。|本次环境变量未保存/);
  assert.equal(w.parentAlerts().length, 0, 'the dialog itself raises no alert');
  assert.match(w.envRoot().textContent, envFailure ? /本次环境变量未保存/ : /已保存。/);
});
for (const [label, overrides, copy] of [
  ['empty', { workspace: { ...parentProps.workspace, windows: [] }, windowId: undefined }, '先新建一个窗口，再设置环境变量'],
  ['nonlocal', { windowId: undefined, onSaveAvatar: undefined }, '这个工作区的窗口不在这台电脑上，环境变量改不了'],
]) test(`workspace excludes environment and does not read: ${label}`, async t => {
  let reads = 0; const d = await dialogView(t, { ...parentProps, client: { api: async path => { if (path.endsWith('/env')) reads++; return path === '/api/workspaces/desk/docs' ? docsRead : {}; } }, ...overrides });
  assert.ok(!d.envRoot(), 'no environment editor'); assert.equal(reads, 0); assert.ok(d.root.textContent.includes(copy));
});
for (const mobile of [false, true]) test(`old window settings no longer mounts or reads environment: mobile=${mobile}`, async t => {
  let reads = 0; const Component = load('WindowSettings.jsx'), view = await mount(h(Component, { name: 'Example', mobile, transport: 'local', windowId: 'test-window', client: { device: () => ({ kind: 'local' }), api: async () => { reads++; } }, onClose() {} }));
  t.after(view.unmount); await settled();
  assert.match(view.container.textContent, /Example的窗口设置/);
  assert.ok(!view.container.querySelector('fieldset.window-env-settings'), 'no environment editor'); assert.doesNotMatch(view.container.textContent, /环境变量/); assert.equal(reads, 0);
});
for (const kind of ['local', 'ssh']) test(`workspace local handle on ${kind} device exposes same client and keyed id`, async t => {
  const reads = [], client = { device: () => ({ kind }), api: async path => {
    if (!path.endsWith('/env')) return path === '/api/workspaces/desk/docs' ? docsRead : {};
    reads.push(path); return { env: path === route ? { ALPHA: 'one' } : { BETA: 'two' }, rules };
  } };
  const d = await dialogView(t, { ...parentProps, client, hasNonLocalWindows: true });
  assert.ok(d.envRoot(), 'the workspace dialog mounts the environment editor');
  assert.deepEqual(reads, [route], 'the editor reads this window through the dialog client');
  assert.equal(d.env.button('添加环境变量').disabled, false);
  assert.match(d.root.textContent, /不在这台电脑上的窗口不带/);
  await d.render({ windowId: 'replacement' });
  assert.deepEqual(reads, [route, '/api/agents/replacement/env']);
  assert.equal(d.envRoot().querySelector('#window-env-name-1')?.value, 'BETA', 'a new window id remounts the editor rather than reusing its rows');
});

test('parent shared lock: env save locks close/Escape/cancel/name/avatar/archive/side-limit, retained handlers cannot write', async t => {
  const write = deferred(); let closed = 0, saves = 0;
  paintable(t, new Blob(['png']));
  const w = await wired(t, { put: () => write.promise }, { onClose: () => closed++, onSave: async () => saves++, onSaveAvatar: async () => saves++, sideWindowWorkspaces: sideRows, refreshSideWindows() {} });
  const editor = await chooseAvatar(w.root, '鼠'); await w.env.add();
  const save = w.env.button('保存环境变量'), more = button(w.root, '增加 Example 副窗上限');
  await act(async () => { save.click(); more.click(); });
  assert.deepEqual(w.writes(), [route], 'the side limit cannot take the lock the environment holds');
  assert.equal(w.closeButton().disabled, true); await w.escape(); await click(button(w.root, '取消')); assert.equal(closed, 0);
  assert.ok(w.env.controls().every(node => node.disabled)); assert.equal(button(w.root, '更换鼠的头像').disabled, true); assert.equal(more.disabled, true);
  assert.equal(button(w.root, '归档工作区').disabled, true); assert.equal(w.nameField().disabled, true);
  assert.equal(button(w.root, '保存名字').disabled, true);
  await w.submitName(); await click(button(editor, '保存头像')); await settled(); assert.match(editor.textContent, /正在保存，请稍后再试/); assert.equal(saves, 0);
  await settled(() => write.resolve({ env: { EXAMPLE: 'sample' }, restart: [] })); assert.equal(w.closeButton().disabled, false); await click(w.closeButton()); assert.equal(closed, 1);
  assert.equal(w.env.button('添加环境变量').disabled, false); assert.equal(w.parentAlerts().length, 0, 'the dialog itself raises no alert');
});

for (const action of ['name', 'avatar', 'side-limit']) test(`parent ${action} save disables env and retains draft`, async t => {
  const request = deferred(); let envSave;
  paintable(t, new Blob(['png']));
  const w = await wired(t, { other: (_path, options) => options?.method ? request.promise : undefined }, { onSave: () => request.promise, onSaveAvatar: () => { envSave.click(); return request.promise; }, sideWindowWorkspaces: sideRows, refreshSideWindows() {} });
  const editor = action === 'avatar' ? await chooseAvatar(w.root, '鼠') : null;
  await w.env.add('DRAFT', 'unchanged'); envSave = w.env.button('保存环境变量');
  if (action === 'name') { await type(w.nameField(), 'new name'); const form = w.nameForm(); await act(async () => { form.requestSubmit(); envSave.click(); }); }
  if (action === 'avatar') { await click(button(editor, '保存头像')); await settled(); }
  if (action === 'side-limit') { const more = button(w.root, '增加 Example 副窗上限'); await act(async () => { more.click(); envSave.click(); }); }
  assert.ok(w.env.controls().every(node => node.disabled), 'the parent save disables every environment control');
  await click(envSave); assert.equal(w.calls.length, 1);
  await settled(() => request.resolve({ workspace: 'desk', limit: 3, awake: 1 }));
  assert.equal(w.env.button('添加环境变量').disabled, false); assert.equal(w.envRoot().querySelector('p[role="status"]').textContent, ''); assert.equal(w.env.input('value').value, 'unchanged');
});

for (const phase of ['reading', 'failed', 'clean', 'dirty']) test(`parent and child close safely in ${phase}`, async t => {
  const read = deferred(); let closed = 0;
  const w = await wired(t, { get: () => read.promise }, { onClose() { closed++; } });
  if (phase === 'failed') await settled(() => read.reject(Error('HTTP 404')));
  else if (phase !== 'reading') await settled(() => read.resolve({ env: { ALPHA: 'saved' }, rules }));
  if (phase === 'dirty') await w.env.edit('value', 'unsaved');
  assert.match(w.envRoot().textContent, phase === 'reading' ? /正在读取/ : phase === 'failed' ? /读不到/ : /保存环境变量/);
  if (phase === 'dirty') assert.equal(w.env.input('value').value, 'unsaved');
  assert.equal(w.closeButton().disabled, false); await click(w.closeButton()); assert.equal(closed, 1);
  await w.unmount();
  if (phase === 'reading') await settled(() => read.reject(Error('closed read')));
  const next = await ready(t, { env: { ALPHA: 'saved' } }); assert.equal(next.input('value').value, 'saved'); assert.equal(next.input('value').type, 'password');
});

for (const failure of [false, true]) test(`wired child save ${failure ? 'failure' : 'success'} owns receipt, parent owns lock, shared note never gets values`, async t => {
  const secret = 'wired-secret-8429', write = deferred(); let closed = 0;
  const w = await wired(t, { env: { ALPHA: secret }, put: () => write.promise }, { onClose: () => closed++ });
  await w.env.edit('name', 'BETA'); await click(w.env.button('保存环境变量'));
  assert.equal(w.closeButton().disabled, true); await w.escape(); assert.equal(closed, 0);
  assert.equal(w.env.button('保存环境变量').disabled, true); noLeak(w.envRoot(), secret);
  await settled(() => failure ? write.reject(Object.assign(Error(`拒绝 ${secret}`), { status: 400 })) : write.resolve({ env: { BETA: secret }, restart: [{ id: 'same-window', queued: true }] }));
  assert.equal(w.closeButton().disabled, false);
  assert.equal(w.parentAlerts().length, 0, 'the dialog itself raises no alert'); assert.ok(!w.parentText().includes(secret)); noLeak(w.envRoot(), secret);
  assert.match(w.envRoot().textContent, failure ? /拒绝 \[已隐藏\]/ : /其中 1 只正忙/);
  assert.equal(w.env.button('保存环境变量').disabled, !failure);
});

for (const kind of ['name', 'value']) test(`environment ${kind} Enter cannot submit name or discard draft`, async t => {
  let saves = 0, closes = 0; const w = await wired(t, {}, { onSave: async () => saves++, onClose: () => closes++ });
  await w.env.add('DRAFT', 'keep-me');
  const key = await dispatch(w.env.input(kind), enter());
  if (!key.defaultPrevented) await w.submitName();
  assert.equal(key.defaultPrevented, true); assert.equal(saves, 0); assert.equal(closes, 0); assert.equal(w.env.input('value').value, 'keep-me');
});

test('workspace name Enter still saves name and closes, discarding unsaved env draft', async t => {
  const writes = []; let closes = 0; const w = await wired(t, { env: { ALPHA: 'saved' } }, { onSave: async value => writes.push(value), onClose: () => closes++ });
  await w.env.edit('value', 'discard');
  await type(w.nameField(), 'New name');
  const key = await dispatch(w.nameField(), enter());
  assert.equal(key.defaultPrevented, false); await w.submitName();
  assert.deepEqual(writes, [{ displayName: 'New name' }]); assert.equal(closes, 1); assert.equal(w.calls.length, 1); await w.unmount();
  const next = await ready(t, { env: { ALPHA: 'saved' } }); assert.equal(next.input('value').value, 'saved');
});
