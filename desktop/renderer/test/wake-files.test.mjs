import test from 'node:test';
import assert from 'node:assert/strict';
import React from 'react';
import vm from 'node:vm';
import { buildSync } from 'esbuild';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { mounted, nodes, text, flush, plain } from './board-test-harness.mjs';
import { absoluteWakePath } from '../src/wakeFiles.js';

test('a failed workspace-root reread revokes the old file choices until reread succeeds', async t => {
  const paths = []; let workDir = '/first';
  const client = {
    deviceId: 'local', revision: () => 0, device: () => ({ name: 'Local', state: 'ready' }),
    async api(route) {
      assert.equal(route, '/api/workspaces');
      if (!workDir) throw Object.assign(Error('fixture workspace read failed'), { status: 500 });
      return { workspaces: [{ id: 'desk', workDir }] };
    },
    fileService: { async directory() { return { entries: [{ kind: 'file', name: 'notes.txt' }] }; } },
    projectService: {},
  };
  const h = mounted('WakeFilePicker.jsx', { client, workspaceId: 'desk', onSelect: item => paths.push(item.path), onClose() {} });
  t.after(h.close);
  const grid = () => nodes(h.render()).find(node => node.props?.entries?.some(item => item.name === 'notes.txt') && typeof node.props?.onOpen === 'function');
  const reread = () => nodes(h.render()).find(node => text(node) === '重新读取' && typeof node.props?.onClick === 'function').props.onClick();
  const settle = async () => { h.render(); await flush(); h.render(); await flush(); };
  await settle();
  const old = grid(); assert.ok(old);
  workDir = ''; reread(); old.props.onOpen(old.props.entries[0]);
  await settle(); assert.match(text(h.render()), /暂时读不了，请刷新后再试/);
  assert.equal(grid(), undefined); old.props.onOpen(old.props.entries[0]); assert.deepEqual(paths, []);
  workDir = '/second'; reread(); await settle();
  const fresh = grid(); assert.ok(fresh); fresh.props.onOpen(fresh.props.entries[0]);
  assert.deepEqual(paths, ['/second/notes.txt']);
});

const require = createRequire(import.meta.url);
const source = buildSync({ stdin: { contents: 'export{default}from "./OnboardingBuild.jsx";export{onboardingProgress,initialOnboarding}from "./onboardingProgress.js";', resolveDir: fileURLToPath(new URL('../src/', import.meta.url)), loader: 'jsx' }, bundle: true, platform: 'node', format: 'cjs', write: false, external: ['react', 'react-dom'], loader: { '.css': 'empty' } }).outputFiles[0].text;
const selected = [{ name: 'notes.md', mode: 'file', path: '/fixture/notes.md', maxBytes: 9000 }];
function buildHarness(refresh, wakeStatus, rejectWrite) {
  const slots = [], cleanups = []; let cursor = 0, effects = [], failed = rejectWrite, seat = [], busy = false, seatCapabilities;
  const effect = (fn, deps) => { const at = cursor++; if (!slots[at] || deps.some((value, n) => !Object.is(value, slots[at][n]))) { slots[at] = deps; effects.push(() => { cleanups[at]?.(); cleanups[at] = fn(); }); } };
  const hooks = { ...React,
    useState(value) { const at = cursor++; if (!(at in slots)) slots[at] = typeof value === 'function' ? value() : value; return [slots[at], next => { slots[at] = typeof next === 'function' ? next(slots[at]) : next; }]; },
    useRef(value) { return slots[cursor++] ||= { current: value }; },
    useEffect: effect, useLayoutEffect: effect,
  };
  const module = { exports: {} };
  vm.runInNewContext(source, { module, exports: module.exports, AbortController, require: name => name === 'react' ? hooks : require(name) });
  const store = module.exports.onboardingProgress, calls = [];
  store.save({ ...module.exports.initialOnboarding(), step: 'build', deviceId: 'local', workspaceId: 'desk', mainWindowId: 'main', model: { provider: 'claude' }, wakeItems: selected, wakeStatus, sessionRefresh: refresh });
  const client = { deviceId: 'local', async api(route, options = {}) {
    calls.push([route, options.method || 'GET', options.body]);
    if (route.endsWith('/docs')) return { baseSource: 'app', docs: {} };
    if (route === '/api/workspaces') return { workspaces: [{ id: 'desk', windows: ['main'] }] };
    if (route === '/api/agents/status') return { main: {} };
    if (route === '/api/side-windows' || route.startsWith('/api/side-windows?ids=')) return { sides: [] };
    if (route === '/api/main-agent') return { workspace: 'desk', problem: null };
    if (route.endsWith('/seat')) return { wakeItems: seat, capabilities: seatCapabilities };
    if (route.endsWith('/settings')) { if (failed) throw Object.assign(Error('wakeItems[0].path must be a non-empty string'), { status: 400 }); seat = options.body.wakeItems; return { ok: true }; }
    if (route.endsWith('/sessions')) return { currentLocalSessionId: 'before' };
    if (route.endsWith('/session/new')) { if (busy) throw Object.assign(Error('窗口正忙，请稍后重试。'), { code: 'agent_busy' }); return { ok: true }; }
    assert.fail(route);
  } };
  const render = () => { cursor = 0; effects = []; const result = module.exports.default({ record: store.read(), client, device: { name: 'Local' }, save: store.save, onReady() {}, login: { confirm: async () => ({ id: 'main' }) } }); effects.forEach(fn => fn()); return result; };
  return { calls, store, render, capabilities(value) { seatCapabilities = value; }, seed(items) { seat = items; }, busy(value) { busy = value; }, block() { return nodes(render()).find(node => node.type?.name === 'WakeFiles'); }, recover() { failed = false; }, async continue() { const button = nodes(render()).find(node => node.type === 'button' && ['使用这个主窗，继续', '再试一次'].includes(text(node))); assert.equal(button.props.disabled, false); await button.props.onClick(); }, close() { cleanups.forEach(fn => fn?.()); } };
}
test('step five hides unsupported wake files by live capability and continues without PATCHing them', async t => {
  const h = buildHarness('done', 'pending', false); t.after(h.close);
  h.store.save({ ...h.store.read(), model: { provider: 'kiro', authType: 'oauth', metered: true } });
  h.capabilities({ wakeItems: false }); h.render(); await flush();
  assert.equal(h.block(), undefined); await h.continue();
  assert.equal(h.calls.some(([route]) => route.endsWith('/settings')), false);
  assert.equal(h.store.read().wakeStatus, 'pending'); assert.deepEqual(plain(h.store.read().wakeItems), selected);
  assert.equal(h.calls.some(([route]) => route.endsWith('/session/new')), false); assert.equal(h.store.read().step, 'guide');
});
test('step five follows a live false wake capability instead of assuming support from a provider name', async t => {
  const h = buildHarness('done', 'pending', false); t.after(h.close); h.capabilities({ wakeItems: false });
  h.render(); await flush(); assert.equal(h.block(), undefined); await h.continue();
  assert.equal(h.calls.some(([route]) => route.endsWith('/settings')), false); assert.equal(h.store.read().step, 'guide');
});
for (const refresh of ['pending', 'requested', 'done']) test(`fifth step writes files before opening a new session from ${refresh}`, async t => {
  const h = buildHarness(refresh, 'pending', false); t.after(h.close); h.render(); await flush();
  await h.continue();
  const writes = h.calls.filter(([, method]) => ['POST', 'PATCH'].includes(method));
  assert.deepEqual(writes.map(([route]) => route), ['/api/agents/main/settings', '/api/agents/main/session/new']);
  assert.deepEqual(plain(writes[0][2]), { wakeItems: selected }); assert.equal(h.store.read().wakeStatus, 'saved'); assert.equal(h.store.read().step, 'guide');
});
test('failed wake write retains selection, never opens a session, and retry resumes writing', async t => {
  const h = buildHarness('done', 'pending', true); t.after(h.close); h.render(); await flush();
  await h.continue(); assert.equal(h.store.read().step, 'build'); assert.equal(h.store.read().wakeStatus, 'pending');
  const block = nodes(h.render()).find(node => node.type?.name === 'WakeFiles');
  assert.match(block.props.error, /第 1 项开窗文件的路径 不能为空/); assert.deepEqual(plain(block.props.items), selected);
  assert.equal(h.calls.some(([route]) => route.endsWith('/session/new')), false);
  h.recover(); await h.continue(); assert.equal(h.store.read().step, 'guide');
});
test('resumed saved files only finish the pending new session without writing twice', async t => {
  const h = buildHarness('pending', 'saved', false); t.after(h.close); h.render(); await flush(); await h.continue();
  assert.equal(h.calls.some(([route]) => route.endsWith('/settings')), false);
  assert.equal(h.calls.filter(([route]) => route.endsWith('/session/new')).length, 1);
});

test('saved files can be cleared after a busy session, with an empty PATCH before retrying the session', async t => {
  const h = buildHarness('pending', 'saved', false); t.after(h.close); h.seed(selected); h.busy(true); h.render(); await flush(); await h.continue();
  assert.equal(h.store.read().step, 'build'); h.block().props.onSkip();
  assert.equal(h.store.read().wakeStatus, 'pending'); assert.deepEqual(plain(h.store.read().wakeItems), []);
  h.busy(false); h.calls.length = 0; await h.continue();
  const writes = h.calls.filter(([, method]) => ['POST', 'PATCH'].includes(method));
  assert.deepEqual(writes.map(([route]) => route), ['/api/agents/main/settings', '/api/agents/main/session/new']);
  assert.deepEqual(plain(writes[0][2]), { wakeItems: [] }); assert.equal(h.store.read().wakeStatus, 'saved');
});
for (const original of [
  { name: 'existing.md', mode: 'file', path: '/fixture/existing.md', maxBytes: 9000 },
  { name: 'manual', mode: 'command', command: ['echo', 'original'], maxBytes: 9000, timeoutMs: 500 },
  { name: 'latest', mode: 'latest', path: '/fixture/notes', maxBytes: 9000 },
]) test(`skip removes the fifth-step addition after saving but preserves the original ${original.mode} item`, async t => {
  const h = buildHarness('pending', 'pending', false); t.after(h.close); h.seed([original]); h.busy(true); h.render(); await flush();
  assert.deepEqual(plain(h.block().props.items), [original, ...selected]); await h.continue();
  assert.equal(h.store.read().wakeStatus, 'saved'); assert.deepEqual(plain(h.store.read().wakeItems), selected);
  h.block().props.onSkip(); h.busy(false); h.calls.length = 0; await h.continue();
  const writes = h.calls.filter(([, method]) => ['POST', 'PATCH'].includes(method));
  assert.deepEqual(writes.map(([route]) => route), ['/api/agents/main/settings', '/api/agents/main/session/new']);
  assert.deepEqual(plain(writes[0][2]), { wakeItems: [original] });
});
test('reopening after an unsubmitted skip preserves all seat items without a PATCH', async t => {
  const original = { name: 'existing.md', mode: 'file', path: '/fixture/existing.md', maxBytes: 9000 };
  const before = buildHarness('pending', 'saved', false); before.seed([original, ...selected]); before.render(); await flush();
  before.block().props.onSkip(); const record = plain(before.store.read());
  assert.equal(before.calls.some(([route]) => route.endsWith('/settings')), false); before.close();
  const after = buildHarness('pending', 'pending', false); t.after(after.close); after.seed([original, ...selected]); after.store.save(record); after.render(); await flush();
  assert.deepEqual(plain(after.block().props.items), [original, ...selected]);
  assert.equal(after.calls.some(([route]) => route.endsWith('/settings')), false);
});
test('an untouched empty fifth-step list does not write settings on skip', async t => {
  const h = buildHarness('pending', 'none', false); t.after(h.close); h.store.save({ ...h.store.read(), wakeItems: [], wakeStatus: 'none' }); h.render(); await flush();
  h.block().props.onSkip(); await h.continue(); assert.equal(h.calls.some(([route]) => route.endsWith('/settings')), false);
});

test('main settings preserve command items, retain failed edits and state the next-session boundary', async t => {
  const command = { name: 'manual', mode: 'command', command: ['echo', 'hello'], timeoutMs: 500, maxBytes: 9000 }, calls = [];
  let failed = true;
  const client = { device: () => ({ kind: 'local', state: 'ready' }), async api(route, options) {
    calls.push([route, options]);
    if (route.endsWith('/seat')) return { wakeItems: [command] };
    if (failed) throw Object.assign(Error('wakeItems[1].path must be a non-empty string'), { status: 400 });
    return { ok: true };
  } };
  const h = mounted('WindowSettings.jsx', { client, name: 'Main', windowId: 'main', workspaceId: 'desk', isMainWindow: true, runner: 'claude', transport: 'local', capabilities: { wakeItems: true }, onClose() {} }); t.after(h.close);
  h.render(); await flush();
  const block = () => nodes(h.render()).find(node => node.type?.name === 'WakeFiles');
  block().props.onChange([...block().props.items, ...selected]);
  const save = () => nodes(h.render()).find(node => node.type === 'button' && text(node) === '保存开窗文件').props.onClick();
  await save(); assert.match(block().props.error, /第 2 项/); assert.deepEqual(plain(block().props.items), [command, ...selected]);
  failed = false; await save();
  assert.deepEqual(plain(calls.at(-1)[1].body.wakeItems), [command, ...selected]);
  assert.match(text(h.render()), /改好了。下一个新会话起带上；这一段对话里不补发。/);
});
test('window settings shares one pending write across install, wake files, and tool permissions', async t => {
  let finish, installs = 0;
  const writes = [];
  const client = { device: () => ({ kind: 'local' }), api: async (_route, options) => {
    if (!options?.method) return { wakeItems: selected };
    writes.push(options.body); return { ok: true };
  } };
  const h = mounted('WindowSettings.jsx', { client, windowId: 'main', isMainWindow: true, transport: 'local', name: 'Main', permissions: 'ask', capabilities: { wakeItems: true }, onClose() {}, onSave: async input => writes.push(input),
    onReadKimiCu: async () => ({ installed: false }), onInstallKimiCu: () => ++installs === 1 ? new Promise(resolve => { finish = resolve; }) : Promise.resolve({ opened: true }),
  });
  t.after(h.close); h.render(); await flush();
  h.node(n => n.type?.name === 'SettingsTabs').props.onSelect('tools');
  h.node(n => n.type === 'button' && text(n) === '未安装 · 安装').props.onClick();
  const installButton = () => h.node(n => n.type === 'button' && /打开.*安装/.test(text(n)));
  const install = installButton().props.onClick;
  const files = h.node(n => n.type === 'button' && text(n) === '保存开窗文件').props.onClick;
  const permissions = h.node(n => n.props['aria-labelledby'] === 'permission-label' && n.type === 'button').props.onClick;
  const first = install(); await Promise.all([install(), files(), permissions()]);
  assert.equal(installs, 1); assert.deepEqual(writes, []); assert.equal(installButton().props.disabled, true);
  finish({ opened: false }); await first;
  assert.match(text(h.render()), /未能打开.*，请重试/);
  await installButton().props.onClick();
  assert.equal(installs, 2); assert.match(text(h.render()), /已打开.*检查安装状态/);
  await files(); await permissions(); assert.equal(writes.length, 2);
});
for (const [provider, canWake] of [['claude', true], ['example', true], ['kiro', false]]) test(`window settings uses wake capability for ${provider}`, async t => {
  const calls = [], client = { device: () => ({ kind: 'local', state: 'ready' }), async api(route) { calls.push(route); return { wakeItems: [] }; } };
  const h = mounted('WindowSettings.jsx', { client, name: 'Main', windowId: 'main', workspaceId: 'desk', isMainWindow: true, runner: canWake ? 'claude' : 'acp', provider, transport: 'local', capabilities: { wakeItems: canWake }, onClose() {} }); t.after(h.close);
  h.render(); await flush();
  assert.equal(nodes(h.render()).some(node => node.type?.name === 'WakeFiles'), canWake);
  assert.equal(calls.some(route => route.endsWith('/seat')), canWake);
});
for (const props of [{ isMainWindow: false }, { mobile: true }]) test(`wake settings are absent and unread for ${JSON.stringify(props)}`, async t => {
  let reads = 0;
  const h = mounted('WindowSettings.jsx', { client: { device: () => ({ kind: 'local' }), api: async () => { reads++; } }, name: 'Window', windowId: 'main', isMainWindow: true, runner: 'claude', transport: 'local', onClose() {}, ...props }); t.after(h.close);
  h.render(); await flush(); assert.equal(reads, 0); assert.equal(nodes(h.render()).some(node => node.type?.name === 'WakeFiles'), false);
});
for (const [root, relative, expected] of [['/remote/workspace', 'docs/a.md', '/remote/workspace/docs/a.md'], ['C:\\workspace', 'docs/a.md', 'C:\\workspace\\docs\\a.md'], ['/', 'tmp/a.md', '/tmp/a.md']]) test(`file path stays on the selected device root ${root}`, () => {
  assert.equal(absoluteWakePath(root, relative), expected);
});

test('receipt reports the seat contents rather than the progress selection', async t => {
  const client = { async api(route) { return route.endsWith('/seat') ? { wakeItems: [{ name: 'actual.md' }] } : { docs: Object.fromEntries(['system', 'user', 'base', 'mainAgent', 'claude', 'agents'].map(key => [key, { key, state: 'missing' }])), baseSource: 'app', mainAgentSource: 'app', mainAgentInclude: true, mainAgent: { workspace: 'desk', name: 'Desk' } }; } };
  const h = mounted('OnboardingGuide.jsx', { client, record: { state: 'active', guide: 'receipt', workspaceId: 'desk', mainWindowId: 'main', model: { provider: 'claude' }, wakeItems: selected }, device: { name: 'Local' } }); t.after(h.close);
  h.render(); await flush(); assert.match(text(h.render()), /开窗文件：1 项 · actual.md/); assert.doesNotMatch(text(h.render()), /notes.md/);
});
