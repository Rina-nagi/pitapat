import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import React from 'react';
import { act, all, button, click, compile, dispatch, evaluate, failOnConsoleErrors, load, mount, settled, submit, text, type } from './dom-harness.mjs';

failOnConsoleErrors();
const loadState = () => load('sidePanelTabs.js', '*');
const FilePreview = load('FilePreview.jsx'), FileTabContent = load('FileTabContent.jsx');
const plain = value => JSON.parse(JSON.stringify(value));

function memoryStorage(initial = {}) {
  const values = new Map(Object.entries(initial));
  return { values, getItem: key => values.get(key) ?? null, setItem: (key, value) => values.set(key, String(value)) };
}

const stored = () => JSON.stringify(Array.from({ length: localStorage.length }, (_, index) => localStorage.key(index)).sort().map(key => [key, localStorage.getItem(key)]));
const box = ({ left, top, right, bottom }) => ({ left, top, right, bottom, x: left, y: top, width: right - left, height: bottom - top });
const layouts = new WeakMap();
// happy-dom has no layout: the workspace around the panel is window-sized unless a test says otherwise, and a test can give the panel and the browser viewport their own boxes.
function measure(t, { workspace = { left: 0, top: 0, right: 1400, bottom: 900 }, panel, viewport } = {}) {
  if (!layouts.has(t)) {
    const boxes = {}, original = HTMLElement.prototype.getBoundingClientRect;
    layouts.set(t, boxes);
    t.mock.method(HTMLElement.prototype, 'getBoundingClientRect', function () {
      if (this.classList.contains('test-workspace')) return boxes.workspace;
      if (boxes.panel && this.matches('aside.side-panel')) return boxes.panel;
      if (boxes.viewport && this.matches('.browser-viewport')) return boxes.viewport;
      return original.call(this);
    });
  }
  Object.assign(layouts.get(t), { workspace: box(workspace), panel: panel && box(panel), viewport: viewport && box(viewport) });
}

async function sidePanel(t, props, { stored: initial = {}, ...boxes } = {}) {
  measure(t, boxes);
  localStorage.clear();
  for (const [key, value] of Object.entries(initial)) localStorage.setItem(key, value);
  // Each mount evaluates its own copy: the panel keeps its tab state at module level and reads localStorage once, like a fresh App.
  const module = evaluate(compile('SidePanel.jsx'));
  const element = next => React.createElement('div', { className: 'test-workspace' }, React.createElement(module.default, next));
  const view = await mount(element(props));
  t.after(async () => { await view.unmount(); localStorage.clear(); delete window.openFileInSidePanel; });
  await settled();
  return {
    module, container: view.container, unmount: view.unmount,
    panel: () => view.container.querySelector('aside.side-panel'),
    async rerender(next) { await view.rerender(element(props = { ...props, ...next })); await settled(); },
    async run(fn) { let result; await settled(() => { result = fn(); }); return result; },
  };
}

async function fileTab(t, props) {
  const element = next => React.createElement(FileTabContent, next);
  const view = await mount(element(props));
  t.after(view.unmount);
  await settled();
  return { container: view.container, unmount: view.unmount, async rerender(next) { await view.rerender(element(props = { ...props, ...next })); await settled(); } };
}

async function filePreview(t, props) {
  const view = await mount(React.createElement(FilePreview, props));
  t.after(view.unmount);
  await settled();
  return view;
}

const shown = root => root.querySelector('.document-scroll') ? 'formatted' : root.querySelector('.file-source') ? 'raw' : null;
const sourceText = root => all(root, '.file-source-line').map(line => line.lastChild.textContent).join('').replace(/\n$/, '');
const targetLine = root => root.querySelector('.file-source-line-target .file-line-number')?.textContent ?? null;
const modeButton = root => root.querySelector('.file-preview-mode');
const htmlPreview = root => Boolean(root.querySelector('.side-panel-html-preview'));
const withText = (root, words) => all(root, 'button').find(node => node.textContent.includes(words));
const titled = (root, hint) => all(root, 'button').filter(node => (node.getAttribute('aria-description') ?? node.getAttribute('aria-label')) === hint);
const labelled = (root, label) => all(root, 'button').find(node => node.getAttribute('aria-label') === label);

for (const mode of ['docked', 'floating', 'full']) test(`popout roundtrip preserves ${mode} and the original pre-full shape without persisting popout`, () => {
  const s = loadState(), store = memoryStorage(), rect = { x: 430, y: 110, width: 620, height: 410 };
  let state = s.selectBrowserTab(s.emptySidePanelState(), 'A');
  if (mode !== 'docked') state = s.setPanelRect(s.setPanelMode(state, 'A', 'floating'), 'A', rect);
  if (mode === 'full') state = s.setPanelMode(state, 'A', 'full');
  const before = plain(s.panelLayout(state, 'A'));
  state = s.setPanelPopout(state, 'A', true);
  assert.equal(s.devicePanel(state, 'A').popout, true);
  assert.deepEqual(plain(s.panelLayout(state, 'A')), before);
  s.writeSidePanelState(store, state);
  const restored = s.readSidePanelState(store);
  assert.equal(Boolean(s.devicePanel(restored, 'A').popout), false);
  assert.doesNotMatch(store.getItem(s.SIDE_PANEL_PREFERENCES_KEY), /popout/);
  assert.equal(s.panelLayout(restored, 'A').mode, mode === 'full' ? 'floating' : mode);
  state = s.setPanelPopout(state, 'A', false);
  assert.deepEqual(plain(s.panelLayout(state, 'A')), before);
  if (mode === 'full') assert.deepEqual(plain(s.panelLayout(s.setPanelMode(state, 'A', 'restore'), 'A')), { mode: 'floating', rect, beforeFull: null });
});

test('collapsing popout placeholder preserves full and does not affect popout lifetime', () => {
  const s = loadState();
  let state = s.setPanelMode(s.selectBrowserTab(s.emptySidePanelState(), 'A'), 'A', 'full');
  const before = plain(s.panelLayout(state, 'A'));
  state = s.setPanelOpen(s.setPanelPopout(state, 'A', true), 'A', false);
  assert.equal(s.devicePanel(state, 'A').popout, true);
  assert.equal(s.devicePanel(state, 'A').open, false);
  assert.deepEqual(plain(s.panelLayout(state, 'A')), before);
  state = s.setPanelPopout(state, 'A', false);
  assert.equal(s.devicePanel(state, 'A').open, false);
  assert.deepEqual(plain(s.panelLayout(state, 'A')), before);
});

test('desktop layout restores the exact docked or floating shape, persists only the pre-full mode and stays device-local', () => {
  const s = loadState(), store = memoryStorage(), rect = { x: 430, y: 110, width: 620, height: 410 };
  let state = s.selectBrowserTab(s.emptySidePanelState(), 'A');
  assert.equal(s.panelLayout(state, 'A').mode, 'docked');
  state = s.setPanelMode(state, 'A', 'full');
  assert.deepEqual(plain(s.panelLayout(state, 'A').beforeFull), { mode: 'docked', rect: null });
  state = s.setPanelMode(state, 'A', 'restore');
  assert.equal(s.panelLayout(state, 'A').mode, 'docked');
  state = s.setPanelRect(s.setPanelMode(state, 'A', 'floating'), 'A', rect);
  state = s.setPanelMode(state, 'A', 'full');
  assert.equal(s.panelLayout(state, 'B').mode, 'docked');
  s.writeSidePanelState(store, state);
  assert.deepEqual(plain(s.panelLayout(s.readSidePanelState(store), 'A')), { mode: 'floating', rect, beforeFull: null });
  assert.deepEqual(plain(s.panelLayout(s.setPanelMode(state, 'A', 'restore'), 'A')), { mode: 'floating', rect, beforeFull: null });
  state = s.setPanelOpen(state, 'A', false);
  assert.equal(s.devicePanel(state, 'A').open, false);
  assert.deepEqual(plain(s.panelLayout(state, 'A')), { mode: 'floating', rect, beforeFull: null });
  state = s.selectBrowserTab(state, 'A');
  assert.equal(s.panelLayout(state, 'A').mode, 'floating');
  assert.equal(s.devicePanel(state, 'A').active, 'browser');
  state = s.setPanelMode(s.setPanelMode(state, 'A', 'full'), 'A', 'docked');
  assert.equal(s.panelLayout(state, 'A').mode, 'docked');
  assert.equal(s.panelLayout(state, 'A').beforeFull, null);
  const mobile = s.readStoredFileTabs(store);
  assert.equal(Object.values(mobile.devices).some(panel => panel.layout), false);
  assert.equal('layouts' in mobile, false);
  const corrupt = memoryStorage({ [s.SIDE_PANEL_PREFERENCES_KEY]: JSON.stringify({ layouts: { A: { mode: 'full' }, B: { mode: 'floating', rect: { x: 0, y: 0, width: -1, height: 400 } } } }) });
  assert.equal(s.panelLayout(s.readSidePanelState(corrupt), 'A').mode, 'docked');
  assert.equal(s.panelLayout(s.readSidePanelState(corrupt), 'B').rect, null);
});

test('geometry clamps a floating titlebar on wide resize and keeps docked and floating narrow panels above input', () => {
  const g = load('sidePanelLayout.js', '*');
  const wide = g.panelArea({ left: 330, top: 44, right: 1400, bottom: 900 }, 740, false);
  const resizedWide = g.panelArea({ left: 330, top: 44, right: 1120, bottom: 620 }, 460, false);
  const old = { x: 960, y: 500, width: 420, height: 360 };
  const clamped = g.clampPanelRect(old, resizedWide);
  assert.ok(clamped.x >= resizedWide.left && clamped.x + clamped.width <= resizedWide.right);
  assert.ok(clamped.y >= resizedWide.top && clamped.y + clamped.height <= resizedWide.bottom);
  assert.equal(wide.bottom, 886, 'wide floating does not reserve input');
  const narrow = g.panelArea({ left: 0, top: 44, right: 1100, bottom: 900 }, 710, true);
  const docked = g.dockedPanelRect(narrow, 690), floating = g.movePanelRect(old, 900, 900, narrow);
  assert.ok(docked.y + docked.height <= 698);
  assert.ok(floating.y + floating.height <= 698);
  for (const edge of ['n', 'ne', 'e', 'se', 's', 'sw', 'w', 'nw']) {
    for (const delta of [-5000, 5000]) {
      const rect = g.resizePanelRect(docked, edge, delta, delta, narrow);
      assert.ok(rect.width >= g.PANEL_MIN_WIDTH && rect.height >= g.PANEL_MIN_HEIGHT);
      assert.ok(rect.x >= narrow.left && rect.x + rect.width <= narrow.right);
      assert.ok(rect.y >= narrow.top && rect.y + rect.height <= narrow.bottom);
    }
  }
  const tiny = g.clampPanelRect(old, { left: 20, top: 40, right: 250, bottom: 240 });
  assert.deepEqual(plain(tiny), { x: 20, y: 40, width: 230, height: 200 });
});

test('file tabs keep opening order while selection, reopening, eviction and restoration use visits', () => {
  const s = loadState(), store = memoryStorage(); let state = s.emptySidePanelState();
  const open = (path, line) => { const result = s.openFileTab(state, { deviceId: 'A', location: 'home', path, line }); state = result.state; return result; };
  const a = open('A.txt').tab, b = open('B.txt').tab, c = open('C.txt').tab;
  state = s.selectPanelTab(state, 'A', a.key);
  assert.deepEqual(plain(s.devicePanel(state, 'A').tabs.map(tab => tab.path)), ['A.txt', 'B.txt', 'C.txt']);
  assert.equal(s.devicePanel(state, 'A').active, a.key);
  const reopened = open('B.txt', 9);
  assert.equal(reopened.tab.requestId, b.requestId + 1); assert.equal(reopened.tab.line, 9);
  assert.deepEqual(plain(s.devicePanel(state, 'A').tabs.map(tab => tab.path)), ['A.txt', 'B.txt', 'C.txt']);
  assert.equal(s.devicePanel(state, 'A').active, b.key);
  state = s.closePanelTab(state, 'A', b.key);
  assert.equal(s.devicePanel(state, 'A').active, a.key);
  s.writeSidePanelState(store, state);
  const restored = s.devicePanel(s.readSidePanelState(store), 'A');
  assert.deepEqual(plain(restored.tabs.map(tab => tab.path)), ['A.txt', 'C.txt']); assert.equal(restored.active, a.key);
  for (let i = 0; i < 8; i++) open(`file-${i}.txt`);
  state = s.selectPanelTab(state, 'A', a.key);
  const evicted = open('eleventh.txt').evicted;
  assert.equal(evicted.key, c.key); assert.equal(s.devicePanel(state, 'A').tabs.length, 10);
  assert.equal(s.devicePanel(state, 'A').tabs[0].key, a.key);
  state = s.openFileTab(state, { deviceId: 'B', location: 'home', path: 'A.txt' }).state;
  assert.equal(s.devicePanel(state, 'B').tabs.length, 1); assert.equal(s.devicePanel(state, 'A').tabs.length, 10);
});

test('task and file tabs share one stable order, scope cleanup and visit order without persisting tasks', () => {
  const s = loadState(), store = memoryStorage(); let state = s.emptySidePanelState();
  const task = { taskId: 'task-a', sessionId: 's1', runId: 'r1', kind: 'agent', subagentType: 'fork', description: '查看请求' };
  const input = { deviceId: 'A', windowId: 'one', scope: 'one:s1', task };
  state = s.openFileTab(state, { deviceId: 'A', location: 'home', path: 'first.md' }).state;
  state = s.openTaskTab(state, input);
  state = s.openFileTab(state, { deviceId: 'A', location: 'home', path: 'last.md' }).state;
  const order = s.devicePanel(state, 'A').tabs.map(tab => tab.key), taskKey = order[1];
  state = s.openTaskTab(state, input); assert.deepEqual(plain(s.devicePanel(state, 'A').tabs.map(tab => tab.key)), plain(order));
  state = s.selectBrowserTab(state, 'A'); assert.deepEqual(plain(s.devicePanel(state, 'A').tabs.map(tab => tab.key)), plain(order));
  state = s.selectPanelTab(state, 'A', taskKey); assert.equal(s.devicePanel(state, 'A').active, taskKey);
  state = s.selectPanelTab(state, 'A', order[0]);
  s.writeSidePanelState(store, state);
  assert.doesNotMatch(JSON.stringify([...store.values]), /task-a|查看请求|one:s1/);
  const restored = s.devicePanel(s.readSidePanelState(store), 'A');
  assert.deepEqual(plain(restored.tabs.map(tab => tab.path)), ['first.md', 'last.md']); assert.equal(restored.active, order[0]);
  state = s.closePanelTab(state, 'A', order[0]); assert.equal(s.devicePanel(state, 'A').active, taskKey);
  state = s.retainTaskScope(state, 'A', 'two:s1');
  assert.deepEqual(plain(s.devicePanel(state, 'A').tabs.map(tab => tab.key)), [order[2]]); assert.equal(s.devicePanel(state, 'A').active, order[2]);
  assert.equal(s.retainTaskScope(state, 'A', 'one:s1'), state);
  state = s.openTaskTab(state, input); state = s.retainTaskScope(state, 'A', null);
  assert.equal(s.devicePanel(state, 'A').tabs.length, 1);
});

test('side panel renders task details with the owner, keeps file order, and closes only labels', async t => {
  const reads = [], sends = [];
  const task = { taskId: 'task-a', sessionId: 's1', runId: 'r1', kind: 'agent', subagentType: 'fork', description: '查看请求' };
  const client = { deviceId: 'A', api: async path => { reads.push(path); return { sessionId: 's1', taskId: 'task-a', runId: 'r1', kind: 'agent', steps: [] }; }, device: () => ({ kind: 'local' }) };
  const h = await sidePanel(t, { room: { current: null }, client, bridge: {}, active: true, taskScope: 'one:s1', taskRoom: { backgroundTasks: { sessionId: 's1', tasks: [task] } }, onTaskSend: (...args) => sends.push(args), onOpenChange() {}, onActivate() {} });
  await h.run(() => h.module.openFileInSidePanel({ deviceId: 'A', location: 'home', path: 'note.md' }));
  await h.run(() => h.module.openBackgroundTaskInSidePanel({ deviceId: 'A', windowId: 'one', scope: 'one:s1', task }));
  const detail = () => h.container.querySelector('.background-task-detail');
  assert.ok(detail()); assert.deepEqual(reads, ['/api/agent/one/background-tasks/task-a/output']);
  assert.equal(text(detail().querySelector('header span')), '正在运行');
  await h.rerender({ taskRoom: { backgroundTasks: { sessionId: 's1', tasks: [] } } });
  assert.equal(text(detail().querySelector('header span')), '已结束');
  await h.rerender({ taskRoom: { backgroundTasks: { sessionId: 's1', tasks: [task] } } });
  await type(detail().querySelector('textarea'), '原话'); await submit(detail().querySelector('form')); await settled();
  assert.deepEqual(sends, [['one', '请将下面这段话转交给任务 task-a（查看请求）。这是请求主对话处理，尚未确认该任务收到。\n\n原话']]); sends.length = 0;
  assert.equal(titled(h.container, '查看请求')[0].getAttribute('aria-selected'), 'true');
  await click(titled(h.container, 'note.md')[0]);
  assert.equal(Boolean(detail()), false);
  await click(titled(h.container, '查看请求')[0]);
  await click(labelled(h.container, '关闭任务标签 查看请求'));
  assert.equal(Boolean(detail()), false); assert.deepEqual(sends, []);
  assert.equal(all(h.container, '.side-panel-file-tab').length, 1);
  await h.run(() => h.module.openBackgroundTaskInSidePanel({ deviceId: 'A', windowId: 'one', scope: 'one:s1', task }));
  await h.rerender({ taskScope: 'two:s1' });
  assert.equal(Boolean(detail()), false);
  await h.rerender({ taskScope: 'one:s1' });
  assert.equal(Boolean(detail()), false);
});

test('mobile storage reuses file tab rules without desktop preferences', () => {
  const s = loadState(), store = memoryStorage(); let state = s.emptySidePanelState();
  for (let i = 0; i < 10; i++) state = s.openFileTab(state, { deviceId: 'A', location: 'home', path: `note-${i}.txt` }).state;
  state = s.openFileTab(state, { deviceId: 'A', location: 'home', path: 'note-10.txt' }).state;
  assert.equal(s.devicePanel(state, 'A').tabs.length, 10); assert.equal(s.devicePanel(state, 'A').tabs.some(tab => tab.path === 'note-0.txt'), false);
  const current = s.devicePanel(state, 'A').tabs.at(-1);
  state = s.openFileTab(state, { deviceId: 'A', location: 'home', path: current.path, line: 9 }).state;
  assert.equal(s.devicePanel(state, 'A').tabs.length, 10); assert.equal(s.devicePanel(state, 'A').tabs.at(-1).line, 9);
  const closed = s.devicePanel(state, 'A').tabs[0];
  state = s.closePanelTab(state, 'A', closed.key);
  assert.equal(s.devicePanel(state, 'A').tabs.length, 9);
  state = s.openFileTab(state, { deviceId: closed.deviceId, location: closed.location, path: closed.path }).state;
  assert.equal(s.devicePanel(state, 'A').tabs.length, 10); assert.equal(s.devicePanel(state, 'A').tabs.at(-1).path, closed.path);
  assert.equal(s.writeStoredFileTabs(store, state, 'mobile-recent'), true);
  assert.equal(store.values.has(s.SIDE_PANEL_PREFERENCES_KEY), false); assert.equal(store.values.has(s.SIDE_PANEL_WIDTH_KEY), false);
  const restored = s.devicePanel(s.readStoredFileTabs(store, 'mobile-recent'), 'A');
  assert.equal(restored.tabs.length, 10); assert.equal(restored.tabs.at(-1).path, closed.path);
});

test('attachment file tabs preserve the original name through saved rows without changing deduplication', () => {
  const s = loadState(), storedPath = '/workspace/uploads/20261022-1-quarterly-report.md'; let state = s.emptySidePanelState();
  let opened = s.openFileTab(state, { deviceId: 'A', location: 'upload:mouse-one', path: storedPath, name: 'quarterly-report.md' }); state = opened.state;
  assert.equal(opened.tab.name, 'quarterly-report.md'); assert.equal(s.devicePanel(state, 'A').tabs.length, 1);
  opened = s.openFileTab(state, { deviceId: 'A', location: 'upload:mouse-one', path: storedPath, name: 'renamed-report.md' }); state = opened.state;
  assert.equal(s.devicePanel(state, 'A').tabs.length, 1); assert.equal(opened.tab.name, 'renamed-report.md');
  assert.equal(opened.tab.key, JSON.stringify(['A', 'upload:mouse-one', storedPath]));
  const store = memoryStorage(); s.writeSidePanelState(store, state);
  assert.deepEqual(plain(JSON.parse(store.values.get(s.SIDE_PANEL_FILES_KEY))), [{ deviceId: 'A', location: 'upload:mouse-one', path: storedPath, line: null, name: 'renamed-report.md', lastViewed: 2 }]);
  const restored = s.devicePanel(s.readSidePanelState(store), 'A');
  assert.equal(restored.tabs.length, 1); assert.equal(restored.tabs[0].name, 'renamed-report.md');
});

test('saved rows include display names; legacy rows restore with basenames, protected rows stay out and corrupt storage restores empty', () => {
  const s = loadState(), store = memoryStorage(); let state = s.emptySidePanelState();
  let first = s.openFileTab(state, { deviceId: 'A', location: 'disk', path: 'tmp/a.txt', line: 4 }); state = s.markFileTabPersistable(first.state, 'A', first.tab.key, true);
  const protectedTab = s.openFileTab(state, { deviceId: 'A', location: 'home', path: '.ssh/id_ed25519', line: 1 }); state = s.markFileTabPersistable(protectedTab.state, 'A', protectedTab.tab.key, false);
  state = s.selectPanelTab(state, 'A', first.tab.key);
  const remote = s.openFileTab(state, { deviceId: 'B', location: 'home', path: 'notes/b.txt', line: 8 }); state = s.markFileTabPersistable(remote.state, 'B', remote.tab.key, true);
  state = s.setPanelOpen(s.setPanelWidth(state, 520, 1400), 'B', false); s.writeSidePanelState(store, state);
  assert.deepEqual(plain(JSON.parse(store.values.get(s.SIDE_PANEL_FILES_KEY))), [{ deviceId: 'A', location: 'disk', path: 'tmp/a.txt', line: 4, name: 'a.txt', lastViewed: 3 }, { deviceId: 'B', location: 'home', path: 'notes/b.txt', line: 8, name: 'b.txt', lastViewed: 1 }]);
  assert.equal(store.values.get(s.SIDE_PANEL_WIDTH_KEY), '520');
  const restored = s.readSidePanelState(store), panel = s.devicePanel(restored, 'A'), remotePanel = s.devicePanel(restored, 'B');
  assert.equal(restored.width, 520); assert.equal(panel.tabs.length, 1); assert.equal(panel.active, panel.tabs[0].key); assert.equal(panel.open, true);
  assert.equal(remotePanel.tabs.length, 1); assert.equal(remotePanel.active, remotePanel.tabs[0].key); assert.equal(remotePanel.open, false);
  assert.equal(panel.tabs[0].name, 'a.txt'); assert.equal(remotePanel.tabs[0].name, 'b.txt');
  const legacy = memoryStorage({ [s.SIDE_PANEL_FILES_KEY]: JSON.stringify([{ deviceId: 'A', location: 'upload:one', path: '/uploads/20261022-1-report.md', line: null }]) });
  assert.equal(s.devicePanel(s.readSidePanelState(legacy), 'A').tabs[0].name, '20261022-1-report.md');
  const broken = memoryStorage({ [s.SIDE_PANEL_FILES_KEY]: '{bad', [s.SIDE_PANEL_PREFERENCES_KEY]: '[]', [s.SIDE_PANEL_WIDTH_KEY]: '120' });
  assert.deepEqual(plain(s.readSidePanelState(broken)), { width: 480, devices: {} });
  assert.equal(s.readSidePanelState(memoryStorage({ 'mousecrew:side-panel-width:v1': '58' })).width, 480, 'an old percentage is never read as pixels');
  assert.equal(s.setPanelWidth(restored, 5, 1400).width, 360); assert.equal(s.setPanelWidth(restored, 9999, 1400).width, 1400 - 20 - 560);
});

test('tabs opened while a device is offline are saved and restored before their first read', () => {
  const s = loadState(), store = memoryStorage();
  const opened = s.openFileTab(s.emptySidePanelState(), { deviceId: 'offline-device', location: 'home', path: 'waiting.txt', line: 5 });
  s.writeSidePanelState(store, opened.state);
  assert.deepEqual(plain(JSON.parse(store.values.get(s.SIDE_PANEL_FILES_KEY))), [{ deviceId: 'offline-device', location: 'home', path: 'waiting.txt', line: 5, name: 'waiting.txt', lastViewed: 1 }]);
  const restored = s.devicePanel(s.readSidePanelState(store), 'offline-device');
  assert.equal(restored.open, true); assert.equal(restored.tabs.length, 1); assert.equal(restored.tabs[0].path, 'waiting.txt'); assert.equal(restored.tabs[0].line, 5);
});

test('the single open-file entry opens the device panel and adds one visible file tab', async t => {
  const reads = [], bridge = { navigateBrowser() {} };
  const client = { deviceId: 'A', revision: () => 1, device: () => ({ id: 'A', state: 'ready', enabled: true, capabilities: ['files-anywhere'] }), fileService: { file: async (location, path) => { reads.push([location, path]); return { name: path.split('/').at(-1), type: 'text', content: 'note body' }; } }, projectService: {} };
  let activations = 0;
  const h = await sidePanel(t, { room: { current: null }, client, bridge, active: true, narrow: false, agents: {}, avatars: {}, onOpenChange() {}, onActivate() { activations++; }, layoutKey: 'one' });
  assert.equal(typeof window.openFileInSidePanel, 'function');
  const result = await h.run(() => window.openFileInSidePanel({ deviceId: 'A', location: 'disk', path: 'tmp/20261022-1-note.txt', name: 'note.txt', line: 12 }));
  const tabs = () => h.container.querySelector('.side-panel-tabs');
  assert.equal(result.ok, true); assert.equal(activations, 1); assert.equal(h.panel().hidden, false); assert.match(text(tabs()), /note\.txt/); assert.doesNotMatch(text(tabs()), /20261022-1-note\.txt/);
  const chrome = h.container.cloneNode(true); chrome.querySelector('.side-panel-content').remove(); assert.doesNotMatch(text(chrome), /20261022-1-note\.txt/);
  assert.equal(h.container.querySelector('.side-panel-file-path').getAttribute('aria-description'), 'tmp/20261022-1-note.txt'); assert.deepEqual(reads, [['disk', 'tmp/20261022-1-note.txt']]);
  await h.run(() => window.openFileInSidePanel({ deviceId: 'A', location: 'disk', path: 'tmp/20261022-1-note.txt', name: 'note.txt', line: 12 }));
  assert.equal(all(h.container, '.side-panel-file-tab').length, 1); assert.equal(reads.length, 2);
  const browserTab = h.container.querySelector('.side-panel-browser-tab'), firstFile = h.container.querySelector('.side-panel-file-tab');
  assert.ok(browserTab.compareDocumentPosition(firstFile) & Node.DOCUMENT_POSITION_FOLLOWING);
  assert.deepEqual(JSON.parse(localStorage.getItem('mousecrew:side-panel-files:v1')), [{ deviceId: 'A', location: 'disk', path: 'tmp/20261022-1-note.txt', line: 12, name: 'note.txt', lastViewed: 2 }]);
  const glyph = '👩🏽‍💻', long = `${glyph.repeat(15)}.md`;
  await h.run(() => window.openFileInSidePanel({ deviceId: 'A', location: 'disk', path: `tmp/${long}`, name: long }));
  const label = labelled(h.container, long);
  assert.equal(text(label).trim(), `${glyph.repeat(12)}…`);
  assert.equal(label.getAttribute('aria-description'), `tmp/${long}`);
  assert.equal(text(labelled(h.container, 'note.txt')).trim(), 'note.txt');
});

test('a folder path lists its entries and a tile opens as its own tab', async t => {
  const reads = [], notFile = () => Object.assign(Error('path is not a file'), { code: 'not_file' });
  const client = { deviceId: 'A', revision: () => 1, device: () => ({ id: 'A', state: 'ready', enabled: true, capabilities: ['files-anywhere'] }), projectService: {}, fileService: {
    file: async (location, path) => { reads.push(['file', location, path]); if (path === 'tmp/notes/') throw notFile(); return { name: path.split('/').at(-1), type: 'text', content: 'inside body' }; },
    directory: async (location, path) => { reads.push(['directory', location, path]); return { entries: [{ name: 'a.txt', kind: 'file', size: 11 }, { name: 'sub', kind: 'directory' }], total: 2, returned: 2 }; },
  } };
  const h = await sidePanel(t, { room: { current: null }, client, bridge: { navigateBrowser() {} }, active: true, narrow: false, agents: {}, avatars: {}, onOpenChange() {}, onActivate() {}, layoutKey: 'folder' });
  await h.run(() => window.openFileInSidePanel({ deviceId: 'A', location: 'disk', path: 'tmp/notes/' }));
  const content = () => h.container.querySelector('.side-panel-content');
  assert.doesNotMatch(text(content()), /不是文件/);
  assert.deepEqual(all(content(), '.file-tile .file-name').map(text), ['sub', 'a.txt']);
  await h.run(() => click(content().querySelector('.file-tile[aria-label="a.txt"]')));
  assert.equal(all(h.container, '.side-panel-file-tab').length, 2);
  assert.match(text(content()), /inside body/);
  assert.deepEqual(reads, [['file', 'disk', 'tmp/notes/'], ['directory', 'disk', 'tmp/notes/'], ['file', 'disk', 'tmp/notes/a.txt']]);
});

test('SSH browser tab is explicitly unavailable, disabled and has no activation handler', async t => {
  for (const bridge of [undefined, { navigateBrowser() {} }]) {
    let activations = 0;
    const client = { deviceId: 'remote', device: () => ({ kind: 'ssh' }) };
    const h = await sidePanel(t, { room: { current: null }, client, bridge, active: true, onOpenChange() {}, onActivate() { activations++; } });
    await h.run(() => h.module.setSidePanelVisible('remote', true));
    const tab = h.container.querySelector('.side-panel-browser-tab');
    assert.equal(Boolean(labelled(h.container, '弹出')), false);
    assert.ok(tab); assert.equal(text(tab).trim(), '浏览器 · 这台没有'); assert.equal(tab.getAttribute('aria-description'), '只在这台电脑的工位上有');
    assert.equal(tab.disabled, true); assert.equal(tab.getAttribute('aria-pressed'), null); assert.equal(tab.getAttribute('aria-selected'), 'false');
    const before = stored(); await click(tab);
    assert.equal(activations, 0); assert.equal(stored(), before);
    assert.equal(Boolean(h.container.querySelector('.browser-viewport')), false); await h.unmount();
  }
});

test('remote layouts and reading records survive device switches without a browser bridge', async t => {
  const rect = { x: 440, y: 70, width: 500, height: 400 }, content = Array.from({ length: 40 }, (_, index) => `line ${index + 1}`).join('\n');
  const client = { deviceId: 'remote', revision: () => 1, device: () => ({ kind: 'ssh', state: 'ready', enabled: true, capabilities: ['files-anywhere'] }), fileService: { file: async (_location, path) => ({ name: path, type: 'text', content }) }, projectService: {} };
  const h = await sidePanel(t, { room: { current: null }, client, active: true, onOpenChange() {}, onActivate() {} }, { stored: { 'mousecrew:side-panel-preferences:v1': JSON.stringify({ open: ['remote'], layouts: { remote: { mode: 'floating', rect } } }) } });
  const panel = h.panel, press = label => click(labelled(h.container, label)), source = () => h.container.querySelector('.file-source');
  assert.match(panel().className, /is-floating/);
  assert.equal(all(h.container, '.side-panel-resize').length, 8);
  await press('铺满'); assert.match(panel().className, /is-full/);
  await press('还原'); assert.match(panel().className, /is-floating/);
  assert.deepEqual(JSON.parse(localStorage.getItem('mousecrew:side-panel-preferences:v1')).layouts.remote, { mode: 'floating', rect });
  await h.run(() => window.openFileInSidePanel({ deviceId: 'remote', location: 'home', path: 'reading.txt' }));
  source().scrollTop = 180; await dispatch(source(), new Event('scroll'));
  await h.rerender({ client: { deviceId: 'other', device: () => ({ kind: 'ssh' }) } });
  assert.equal(panel().hidden, true); assert.doesNotMatch(panel().className, /is-floating|is-full/); assert.equal(Boolean(source()), false);
  await h.rerender({ client });
  assert.deepEqual([source().scrollTop, source().scrollLeft], [180, 0]);
  await press('收起'); assert.equal(panel().hidden, true);
  await h.run(() => h.module.setSidePanelVisible('remote', true)); assert.match(panel().className, /is-floating/);
  await press('停回右边'); assert.doesNotMatch(panel().className, /is-floating|is-full/);
  assert.equal(Boolean(h.container.querySelector('.browser-viewport')), false);
});

test('local browser stays selectable and missing local bridge does not get an SSH explanation', async t => {
  let activations = 0;
  const client = { deviceId: 'local', device: () => ({ kind: 'local' }) };
  const h = await sidePanel(t, { room: { current: null }, client, bridge: { navigateBrowser() {} }, active: true, onOpenChange() {}, onActivate() { activations++; } });
  const tab = h.container.querySelector('.side-panel-browser-tab');
  assert.equal(text(tab).trim(), '浏览器'); assert.notEqual(tab.disabled, true);
  await click(tab); assert.equal(activations, 1); assert.equal(h.module.sidePanelIsOpen('local'), true); await h.unmount();
  for (const device of [{ kind: 'local' }, { kind: 'other' }, undefined]) {
    const old = await sidePanel(t, { room: { current: null }, client: { ...client, device: () => device }, bridge: {}, onOpenChange() {}, onActivate() {} });
    assert.equal(Boolean(old.container.querySelector('.side-panel-browser-tab')), false); await old.unmount();
  }
});

test('FilePreview starts Markdown in preview even with a line and preserves the chosen format within its tag', async t => {
  const file = { name: 'notes.md', type: 'text', content: '# Reading' };
  const plainFile = await filePreview(t, { file });
  assert.equal(shown(plainFile.container), 'formatted'); await plainFile.unmount();
  const markdownDocument = { name: 'notes.md', markdown: '# Reading' };
  const formattedDoc = await filePreview(t, { document: markdownDocument });
  assert.equal(shown(formattedDoc.container), 'formatted'); await formattedDoc.unmount();
  const locatedDoc = await filePreview(t, { document: markdownDocument, line: 1 });
  assert.equal(shown(locatedDoc.container), 'formatted');
  await click(modeButton(locatedDoc.container));
  assert.deepEqual([shown(locatedDoc.container), targetLine(locatedDoc.container)], ['raw', '1']); await locatedDoc.unmount();
  const readingPosition = {}, h = await filePreview(t, { file, readingPosition });
  await click(modeButton(h.container));
  assert.equal(readingPosition.formatted, false); await h.unmount();
  const reopened = await filePreview(t, { file, readingPosition });
  assert.equal(shown(reopened.container), 'raw'); await reopened.unmount();
  const plainText = await filePreview(t, { file: { name: 'notes.txt', type: 'text', content: 'plain' } });
  assert.deepEqual([shown(plainText.container), Boolean(modeButton(plainText.container))], ['raw', false]); await plainText.unmount();
});

test('file content toolbar remains desktop-default and can be omitted by the mobile page', async t => {
  const base = { deviceId: 'A', location: 'home', path: 'note.txt', requestId: 1, key: '["A","home","note.txt"]', name: 'note.txt' };
  const client = { revision: () => 1, fileService: {}, projectService: {} };
  const h = await fileTab(t, { tab: base, client, connected: false, capabilities: [], onClose() {}, onPersistable() {} });
  assert.ok(h.container.querySelector('.side-panel-file-toolbar'));
  await h.rerender({ toolbar: false });
  assert.equal(Boolean(h.container.querySelector('.side-panel-file-toolbar')), false);
});

test('a late file reply cannot replace the new tab or update the old recent entry', async t => {
  let resolveOld;
  const old = new Promise(resolve => { resolveOld = resolve; });
  const persist = [], calls = [];
  const tab = path => ({ deviceId: 'A', location: 'workspace:desk', path, key: path, name: path });
  const client = { revision: () => 1, fileService: { file: async (_location, path) => {
    calls.push(path);
    return path === 'old.txt' ? old : { type: 'text', name: path, content: 'latest content' };
  } }, projectService: {} };
  const h = await fileTab(t, { tab: tab('old.txt'), client, connected: true, capabilities: [], onClose() {}, onPersistable: (...values) => persist.push(values) });
  await h.rerender({ tab: tab('new.txt') });
  assert.equal(sourceText(h.container), 'latest content');
  await settled(() => resolveOld({ type: 'text', name: 'old.txt', content: 'outdated content' }));
  assert.equal(sourceText(h.container), 'latest content');
  assert.deepEqual(calls, ['old.txt', 'new.txt']);
  assert.deepEqual(persist, [['new.txt', true]]);
});

test('a file tab that closes while its reply settles cannot mark the old file as recent', async t => {
  const timings = [];
  for (const gap of [0, 2, 3, 4, 7]) {
    let resolveOld;
    const old = new Promise(resolve => { resolveOld = resolve; }), trace = [];
    const tab = path => ({ deviceId: 'A', location: 'workspace:desk', path, key: path, name: path });
    const client = { revision: () => 1, fileService: { file(_location, path) {
      return path === 'old.txt' ? old : Promise.resolve({ type: 'text', name: path, content: 'current file' });
    } }, projectService: {} };
    const props = { client, connected: true, capabilities: [], onClose() {}, onPersistable: (key, allowed) => trace.push([key, allowed]) };
    const oldView = await fileTab(t, { ...props, tab: tab('old.txt') });
    let beforeSwitch;
    await act(async () => {
      resolveOld({ type: 'text', name: 'old.txt', content: 'old file' });
      for (let step = 0; step < gap; step++) await Promise.resolve();
      beforeSwitch = trace.length;
      await oldView.unmount();
    });
    const newView = await fileTab(t, { ...props, tab: tab('new.txt') });
    assert.equal(sourceText(newView.container), 'current file');
    assert.deepEqual(trace.slice(beforeSwitch), [['new.txt', true]], `gap ${gap}`);
    timings.push(trace.slice(0, beforeSwitch).some(([key, allowed]) => key === 'old.txt' && allowed));
    await newView.unmount();
  }
  assert.ok(timings.some(Boolean));
  assert.ok(timings.some(value => !value));
});

test('file content reads through the existing services and keeps explicit offline, old-backend and protected states', async t => {
  const calls = [], persist = [], located = [], content = 'one\ntwo\nthree\nfour\nfive\nsix\nseven\neight';
  const base = { deviceId: 'A', location: 'disk', path: 'tmp/note.txt', line: 7, requestId: 1, key: '["A","disk","tmp/note.txt"]', name: 'note.txt' };
  const client = { revision: () => 1, fileService: { file: async (location, path) => { calls.push([location, path]); return { name: 'note.txt', type: 'text', content, size: content.length }; } }, projectService: {} };
  t.mock.method(HTMLElement.prototype, 'scrollIntoView', function () { located.push(this.querySelector('.file-line-number')?.textContent); });
  let h = await fileTab(t, { tab: base, client, connected: true, capabilities: ['files-anywhere'], onClose() {}, onPersistable: (key, value) => persist.push([key, value]) });
  assert.deepEqual(calls, [['disk', 'tmp/note.txt']]); assert.equal(targetLine(h.container), '7'); assert.deepEqual(located, ['7']); assert.equal(persist.at(-1)[1], true);
  await h.rerender({ tab: { ...base, requestId: 2 } });
  assert.deepEqual(calls, [['disk', 'tmp/note.txt'], ['disk', 'tmp/note.txt']]); assert.deepEqual(located, ['7', '7']); await h.unmount();

  let reads = 0;
  h = await fileTab(t, { tab: base, client: { ...client, fileService: { file: async () => { reads++; return {}; } } }, connected: true, capabilities: [], onClose() {}, onPersistable() {} });
  assert.match(text(h.container), /这台后台太旧，读不了工位外面的文件/); assert.equal(reads, 0); await h.unmount();

  let retried = 0;
  h = await fileTab(t, { tab: base, client, connected: false, capabilities: ['files-anywhere'], onClose() {}, onPersistable() {}, onRetryDevice() { retried++; } });
  assert.match(text(h.container), /那台设备断开了/); await click(withText(h.container, '重新连接')); assert.equal(retried, 1); await h.unmount();

  const protectedPersistence = [];
  h = await fileTab(t, { tab: base, client: { ...client, fileService: { file: async () => { throw Object.assign(Error('secret'), { code: 'protected_path' }); } } }, connected: true, capabilities: ['files-anywhere'], onClose() {}, onPersistable: (key, value) => protectedPersistence.push(value) });
  assert.match(text(h.container), /只显示错误，不会放进最近文件/); assert.equal(protectedPersistence.at(-1), false); assert.doesNotMatch(text(h.container), /secret/); await h.unmount();

  let missingReads = 0, closed = 0;
  h = await fileTab(t, { tab: base, client: { ...client, fileService: { file: async () => { missingReads++; throw Object.assign(Error('gone'), { code: 'path_not_found' }); } } }, connected: true, capabilities: ['files-anywhere'], onClose() { closed++; }, onPersistable() {} });
  assert.match(text(h.container), /文件已经不在了/);
  assert.ok(withText(h.container, '重新读取')); assert.ok(withText(h.container, '关掉标签'));
  await click(withText(h.container, '重新读取')); await settled(); assert.equal(missingReads, 2); await click(withText(h.container, '关掉标签')); assert.equal(closed, 1); await h.unmount();
});

test('Windows drive file tabs keep the original outside-workspace capability gate and service address', async t => {
  for (const location of ['disk:C', 'disk:d']) {
    const calls = [], tab = { deviceId: 'windows', location, path: 'notes/a.md', name: 'a.md', key: location, requestId: 1 };
    const client = { revision: () => 1, fileService: { file: async (...args) => { calls.push(args.slice(0, 2)); return { name: 'a.md', type: 'text', content: 'drive file', size: 10 }; } }, projectService: {} };
    let h = await fileTab(t, { tab, client, connected: true, capabilities: [], onClose() {}, onPersistable() {} });
    assert.match(text(h.container), /这台后台太旧，读不了工位外面的文件/); assert.deepEqual(calls, []); await h.unmount();
    h = await fileTab(t, { tab, client, connected: true, capabilities: ['files-anywhere'], onClose() {}, onPersistable() {} });
    assert.deepEqual(calls, [[location, 'notes/a.md']]);
    assert.equal(text(h.container.querySelector('.document-markdown')).trim(), 'drive file'); await h.unmount();
  }
});

test('side-panel HTML chooses isolated web mode, keeps raw line mode and maps capability or preview failures', async t => {
  const reads = [], previews = [], persist = [];
  const page = (failure) => ({ revision: () => 2, fileService: {
    file: async (location, path) => { reads.push([location, path]); return { name: path.split('/').at(-1), type: 'text', content: 'one\ntwo\nthree\nfour\nfive', size: 24, returnedBytes: 24 }; },
    preview: async (location, path) => { previews.push([location, path]); if (failure) throw failure; return { url: `http://127.0.0.1:4567/preview/${String(previews.length).padStart(32, 'a')}` }; },
  }, projectService: {} });
  const client = page();
  const base = { deviceId: 'A', location: 'disk', path: 'tmp/page.html', requestId: 1, key: '["A","disk","tmp/page.html"]', name: 'page.html' };
  let h = await fileTab(t, { tab: base, client, connected: true, capabilities: ['files-anywhere', 'file-preview'], onClose() {}, onPersistable: (key, value) => persist.push([key, value]) });
  assert.ok(htmlPreview(h.container)); assert.equal(reads.length, 0); assert.deepEqual(previews, [['disk', 'tmp/page.html']]);
  assert.equal(modeButton(h.container).getAttribute('aria-pressed'), 'false');
  await click(labelled(h.container, '重新读取文件')); await settled();
  assert.ok(htmlPreview(h.container)); assert.equal(previews.length, 2);
  await click(modeButton(h.container)); await settled();
  assert.deepEqual(reads, [['disk', 'tmp/page.html']]); assert.equal(shown(h.container), 'raw'); assert.equal(modeButton(h.container).getAttribute('aria-pressed'), 'true');
  await click(modeButton(h.container)); await settled(); assert.ok(htmlPreview(h.container)); assert.equal(modeButton(h.container).getAttribute('aria-pressed'), 'false'); await h.unmount();

  h = await fileTab(t, { tab: { ...base, name: 'PAGE.HTM', path: 'tmp/PAGE.HTM', key: '["A","disk","tmp/PAGE.HTM"]' }, client, connected: true, capabilities: ['files-anywhere', 'file-preview'], onClose() {}, onPersistable() {} });
  assert.ok(htmlPreview(h.container)); await h.unmount();

  h = await fileTab(t, { tab: { ...base, line: 5 }, client, connected: true, capabilities: ['files-anywhere', 'file-preview'], onClose() {}, onPersistable() {} });
  assert.ok(htmlPreview(h.container)); assert.equal(modeButton(h.container).getAttribute('aria-pressed'), 'false');
  await click(modeButton(h.container)); await settled();
  assert.equal(targetLine(h.container), '5'); assert.equal(modeButton(h.container).getAttribute('aria-pressed'), 'true'); await h.unmount();

  h = await fileTab(t, { tab: base, client, connected: true, capabilities: ['files-anywhere'], onClose() {}, onPersistable() {} });
  assert.match(text(h.container), /这台后台太旧，HTML 只能看原样/); assert.equal(htmlPreview(h.container), false); assert.equal(modeButton(h.container).disabled, true); await h.unmount();

  h = await fileTab(t, { tab: base, client: page(Object.assign(Error('large'), { code: 'too_large' })), connected: true, capabilities: ['files-anywhere', 'file-preview'], onClose() {}, onPersistable: (key, value) => persist.push([key, value]) });
  assert.match(text(h.container), /文件太大，只能看原样/); assert.equal(shown(h.container), 'raw'); await h.unmount();

  h = await fileTab(t, { tab: base, client: page(Object.assign(Error('/secret/backend/path'), { code: 'protected_path' })), connected: true, capabilities: ['files-anywhere', 'file-preview'], onClose() {}, onPersistable: (key, value) => persist.push([key, value]) });
  assert.match(text(h.container), /受保护的文件/); assert.doesNotMatch(text(h.container), /secret\/backend/); assert.equal(persist.at(-1)[1], false); await h.unmount();

  h = await fileTab(t, { tab: base, client: page(Object.assign(Error('/gone/path'), { code: 'path_not_found' })), connected: true, capabilities: ['files-anywhere', 'file-preview'], onClose() {}, onPersistable() {} });
  assert.match(text(h.container), /文件已经不在了/); assert.doesNotMatch(text(h.container), /gone\/path/); await h.unmount();

  h = await fileTab(t, { tab: { ...base, path: 'tmp/plain.txt', name: 'plain.txt', key: '["A","disk","tmp/plain.txt"]' }, client, connected: true, capabilities: ['files-anywhere', 'file-preview'], onClose() {}, onPersistable() {} });
  assert.equal(shown(h.container), 'raw'); assert.equal(Boolean(modeButton(h.container)), false); await h.unmount();
});

test('complete side panel retries HTML previews after file-tab and browser round trips', async t => {
  let calls = 0;
  const client = { deviceId: 'A', revision: () => 1, device: () => ({ id: 'A', state: 'ready', enabled: true, capabilities: ['files-anywhere', 'file-preview'] }), fileService: {
    file: async (_location, path) => ({ name: path.split('/').at(-1), type: 'text', content: 'plain text', size: 10, returnedBytes: 10 }),
    preview: async (_location, path) => { calls++; if (calls === 1) throw Object.assign(Error('gone'), { code: 'path_not_found' }); return { url: `http://127.0.0.1:4567/preview/${'a'.repeat(32)}` }; },
  }, projectService: {} };
  const props = { room: { current: null }, client, bridge: {}, active: true, narrow: false, agents: {}, avatars: {}, onOpenChange() {}, onActivate() {}, layoutKey: 'files' };
  let h = await sidePanel(t, props);
  await h.run(() => window.openFileInSidePanel({ deviceId: 'A', location: 'disk', path: 'tmp/a.html' }));
  assert.match(text(h.container), /文件已经不在了/); assert.equal(calls, 1);
  await h.run(() => window.openFileInSidePanel({ deviceId: 'A', location: 'disk', path: 'tmp/b.txt' }));
  assert.match(text(h.container), /plain text/);
  await click(titled(h.container, 'tmp/a.html')[0]); await settled();
  assert.equal(calls, 2); assert.ok(h.container.querySelector('iframe')); assert.doesNotMatch(text(h.container), /文件已经不在了/);
  await h.unmount();

  calls = 0;
  const browserClient = { ...client, fileService: { ...client.fileService, preview: async () => { calls++; return { url: `http://127.0.0.1:4567/preview/${String(calls).padStart(32, 'b')}` }; } } };
  const bridge = { navigateBrowser() {} };
  h = await sidePanel(t, { ...props, client: browserClient, bridge, layoutKey: 'browser' });
  await h.run(() => window.openFileInSidePanel({ deviceId: 'A', location: 'disk', path: 'tmp/a.html' }));
  assert.equal(calls, 1); assert.ok(h.container.querySelector('iframe'));
  await click(h.container.querySelector('.side-panel-browser-tab'));
  assert.equal(Boolean(h.container.querySelector('iframe')), false);
  await click(titled(h.container, 'tmp/a.html')[0]); await settled();
  assert.equal(calls, 2); assert.ok(h.container.querySelector('iframe'));
});

for (const extension of ['html', 'md']) test(`${extension}: message relocation retains the same tab's raw choice after switching away`, async t => {
  const path = `tmp/page.${extension}`, content = '# First line\nSecond line\nThird line';
  const client = { deviceId: 'A', revision: () => 1, device: () => ({ id: 'A', state: 'ready', enabled: true, capabilities: ['files-anywhere', 'file-preview'] }), fileService: {
    file: async (_location, value) => ({ name: value.split('/').at(-1), type: 'text', content, size: content.length, returnedBytes: content.length }),
    preview: async () => ({ url: `http://127.0.0.1:4567/preview/${'a'.repeat(32)}` }),
  }, projectService: {} };
  const h = await sidePanel(t, { room: { current: null }, client, bridge: {}, active: true, narrow: false, agents: {}, avatars: {}, onOpenChange() {}, onActivate() {}, layoutKey: 'relocate' });
  await h.run(() => window.openFileInSidePanel({ deviceId: 'A', location: 'disk', path, line: 1 }));
  assert.equal(h.container.querySelector('.file-preview-mode').getAttribute('aria-pressed'), 'false');
  assert.ok(h.container.querySelector(extension === 'html' ? 'iframe' : '.document-scroll'));
  await click(h.container.querySelector('.file-preview-mode')); await settled();
  assert.equal(h.container.querySelector('.file-preview-mode').getAttribute('aria-pressed'), 'true');
  assert.equal(h.container.querySelector('.file-source-line-target .file-line-number').textContent, '1');
  await h.run(() => window.openFileInSidePanel({ deviceId: 'A', location: 'disk', path: 'tmp/other.txt' }));
  await h.run(() => window.openFileInSidePanel({ deviceId: 'A', location: 'disk', path, line: 2 }));
  assert.equal(titled(h.container, path).length, 1);
  assert.equal(h.container.querySelector('.file-preview-mode').getAttribute('aria-pressed'), 'true');
  assert.equal(Boolean(h.container.querySelector('iframe')), false);
  assert.equal(h.container.querySelector('.file-source-line-target .file-line-number').textContent, '2');
});

test('HTML preview errors expire when the device revision changes', async t => {
  let revision = 1, previews = 0;
  const tab = { deviceId: 'A', location: 'disk', path: 'tmp/page.html', requestId: 1, key: '["A","disk","tmp/page.html"]', name: 'page.html' };
  const client = { revision: () => revision, fileService: { preview: async () => { previews++; if (previews === 1) throw Object.assign(Error('gone'), { code: 'path_not_found' }); return { url: `http://127.0.0.1:4567/preview/${'c'.repeat(32)}` }; } }, projectService: {} };
  const h = await fileTab(t, { tab, client, connected: true, capabilities: ['files-anywhere', 'file-preview'], onClose() {}, onPersistable() {} });
  assert.match(text(h.container), /文件已经不在了/);
  revision = 2; await h.rerender({});
  assert.doesNotMatch(text(h.container), /文件已经不在了/); assert.ok(htmlPreview(h.container));
});

test('narrow windows dock the file panel as a full column instead of floating it over the chat', async t => {
  const client = { deviceId: 'A', revision: () => 1, device: () => ({ id: 'A', state: 'ready', enabled: true, capabilities: [] }), fileService: { file: async () => ({ name: 'note.txt', type: 'text', content: 'note' }) }, projectService: {} };
  const h = await sidePanel(t, { room: { current: null }, client, bridge: {}, active: true, narrow: true, agents: {}, avatars: {}, onOpenChange() {}, onActivate() {}, layoutKey: 'narrow' });
  await h.run(() => window.openFileInSidePanel({ deviceId: 'A', location: 'workspace:desk', path: 'note.txt' }));
  const panel = h.panel();
  const css = readFileSync(new URL('../src/side-panel.css', import.meta.url), 'utf8');
  assert.doesNotMatch(panel.className, /\bis-overlay\b/); assert.match(css, /\.side-panel\.is-overlay\{position:fixed/); assert.doesNotMatch(css, /@media\(max-width:1100px\)\{[^}]*\.side-panel\{position:absolute/); assert.equal(panel.hidden, false);
});

test('explicit tags and scope cleanup preserve each layout, including a closed panel', () => {
  const s = loadState(), task = { taskId: 'task-a', sessionId: 's1', runId: 'r1', kind: 'agent', description: '查看请求' };
  for (const mode of ['docked', 'floating', 'full']) {
    let state = s.setPanelRect(s.selectBrowserTab(s.emptySidePanelState(), 'A'), 'A', { x: 450, y: 100, width: 600, height: 400 });
    state = s.setPanelMode(state, 'A', mode);
    const layout = plain(s.panelLayout(state, 'A'));
    const opened = s.openFileTab(state, { deviceId: 'A', location: 'home', path: 'keep.md' });
    state = opened.state;
    assert.equal(s.devicePanel(state, 'A').active, opened.tab.key); assert.deepEqual(plain(s.panelLayout(state, 'A')), layout);
    state = s.openTaskTab(state, { deviceId: 'A', windowId: 'one', scope: 'one:s1', task });
    assert.equal(s.devicePanel(state, 'A').tabs.find(tab => tab.key === s.devicePanel(state, 'A').active).type, 'task'); assert.deepEqual(plain(s.panelLayout(state, 'A')), layout);
    state = s.selectBrowserTab(state, 'A'); assert.equal(s.devicePanel(state, 'A').active, 'browser'); assert.deepEqual(plain(s.panelLayout(state, 'A')), layout);
    state = s.retainTaskScope(state, 'A', 'two:s1');
    assert.deepEqual(plain(s.devicePanel(state, 'A').tabs.map(tab => tab.path)), ['keep.md']); assert.deepEqual(plain(s.panelLayout(state, 'A')), layout);
    state = s.openTaskTab(state, { deviceId: 'A', windowId: 'two', scope: 'two:s1', task });
    state = s.setPanelOpen(state, 'A', false);
    const closedLayout = plain(s.panelLayout(state, 'A'));
    state = s.retainTaskScope(state, 'A', 'three:s1');
    assert.equal(s.devicePanel(state, 'A').open, false); assert.deepEqual(plain(s.devicePanel(state, 'A').tabs.map(tab => tab.path)), ['keep.md']); assert.deepEqual(plain(s.panelLayout(state, 'A')), closedLayout);
  }
});

test('switching device during a captured drag releases capture and drops the preview', async t => {
  const client = deviceId => ({ deviceId, device: () => ({ kind: 'local' }) });
  const native = [], bridge = { navigateBrowser() {}, captureBrowserPreview: async () => ({ ok: true, value: 'fixture-image' }), getBrowserState: async () => ({ url: 'http://127.0.0.1/page' }), onBrowserState: () => () => {}, hideBrowser: async () => native.push('hide'), setBrowserBounds: async () => {}, showBrowser: async () => native.push('show'), goBackBrowser() {}, reloadBrowser() {}, stopBrowser() {} };
  const h = await sidePanel(t, { room: { current: null }, client: client('A'), bridge, active: true, narrow: false, onOpenChange() {}, onActivate() {}, layoutKey: 'initial' }, { workspace: { left: 300, top: 40, right: 1400, bottom: 900 }, panel: { left: 900, top: 80, right: 1390, bottom: 800 }, viewport: { left: 900, top: 120, right: 1390, bottom: 800 } });
  // B already shows its browser, so the switch changes only the device and not the open tab or panel.
  await h.run(() => h.module.openBrowserInSidePanel('B'));
  await h.run(() => h.module.openBrowserInSidePanel('A'));
  const header = h.container.querySelector('.side-panel-titlebar'), release = t.mock.method(header, 'releasePointerCapture');
  await dispatch(header, new PointerEvent('pointerdown', { bubbles: true, cancelable: true, button: 0, pointerId: 1, clientX: 950, clientY: 95 })); await settled();
  assert.equal(h.container.querySelector('.browser-drag-preview')?.getAttribute('src'), 'fixture-image'); assert.equal(header.hasPointerCapture(1), true);
  await h.rerender({ client: client('B') });
  assert.equal(Boolean(h.container.querySelector('.browser-drag-preview')), false); assert.equal(header.hasPointerCapture(1), false); assert.equal(release.mock.callCount(), 1);
  await h.rerender({ client: client('A') });
  assert.equal(native.at(-1), 'show');
});
