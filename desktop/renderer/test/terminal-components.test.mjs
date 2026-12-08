import test from 'node:test';
import assert from 'node:assert/strict';
import React, { useEffect, useState } from 'react';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { all, button, click, failOnConsoleErrors, load, mount, mountHook, replaceGlobal, settled } from './dom-harness.mjs';
import { createTerminalStore } from '../src/terminalState.js';

const h = React.createElement;

failOnConsoleErrors();

function fakeSurface() {
  const instances = new Set(), events = [];
  function Surface(props) {
    const [instance] = useState(() => ({})), key = props.tab.key;
    instance.props = props;
    useEffect(() => { instances.add(instance); events.push(`mount ${key}`); return () => { instances.delete(instance); events.push(`unmount ${key}`); }; }, [instance, key]);
    return null;
  }
  return { Surface, events, live: () => [...instances].map(instance => instance.props) };
}

function hostSize(t, width, height) {
  for (const [name, value] of [['clientWidth', width], ['clientHeight', height]]) {
    const original = Object.getOwnPropertyDescriptor(HTMLElement.prototype, name);
    Object.defineProperty(HTMLElement.prototype, name, { ...original, get: () => value });
    t.after(() => Object.defineProperty(HTMLElement.prototype, name, original));
  }
}

test('board switch toggles both drawings through one icon without opening a terminal', async () => {
  const Switch = load('BoardSwitch.jsx'), changes = [];
  let mode = 'conversation';
  const onChange = value => { mode = value; changes.push(value); };
  const view = await mount(h(Switch, { mode, onChange }));
  for (const [label, pressed] of [['切换到终端', false], ['回到对话', true]]) {
    await view.rerender(h(Switch, { mode, onChange }));
    const buttons = all(view.container, 'button');
    assert.equal(buttons.length, 1); assert.equal(buttons[0].textContent, '');
    assert.equal(buttons[0].getAttribute('aria-label'), label); assert.equal(buttons[0].getAttribute('aria-pressed'), String(pressed));
    assert.ok(buttons[0].querySelector('svg'));
    await click(buttons[0]);
  }
  assert.deepEqual(changes, ['terminal', 'conversation']); assert.equal(mode, 'conversation');
  await view.unmount();
});

test('toolbar selects, creates, closes, returns to conversation; all screens stay mounted across window changes', async () => {
  const Workspace = load('TerminalWorkspace.jsx'), { Surface, events, live } = fakeSurface();
  const store = createTerminalStore({ closeTerminal: async () => {} }); store.show('a', '/fake/a', '工位甲'); const a = [...store.tabs.values()][0];
  store.add('a'); store.show('b', '/fake/b', '工位乙');
  const render = activeWindow => h(Workspace, { store, activeWindow, Surface });
  const view = await mount(render('a')), section = view.container.querySelector('section');
  assert.match(section.textContent, /工位甲/); assert.equal(live().length, 3);
  await click(all(view.container, '[role="tab"]')[0]); assert.equal(store.windows.get('a').selected, a.key);
  await view.rerender(render('a'));
  await click(button(view.container, '新建终端')); assert.equal(store.tabs.size, 4);
  await click(button(view.container, '回到对话')); assert.equal(store.visible('a'), false);
  await view.rerender(render(null)); assert.equal(section.hidden, true); assert.equal(live().length, 4);
  await view.rerender(render('b')); assert.equal(live().filter(props => props.active).length, 1);
  assert.equal(events.length, 4); assert.ok(events.every(event => event.startsWith('mount ')));
  a.status = 'ended'; a.exitCode = 2;
  await view.rerender(render('a')); assert.match(section.textContent, /终端 1 · 已结束/); assert.match(section.textContent, /退出码 2/);
  await click(button(view.container, '关闭终端 1')); await settled(); assert.equal(store.tabs.has(a.key), false);
  await view.rerender(render('a')); assert.deepEqual(events.slice(4), [`unmount ${a.key}`]);
  await view.unmount(); store.dispose();
});

test('toolbar labels one device unchanged and multiple devices explicitly; offline new tab is disabled and ended reason is readable', async () => {
  const Workspace = load('TerminalWorkspace.jsx'), { Surface } = fakeSurface(), store = createTerminalStore({}); store.show('x', '/remote', 'Research');
  const view = await mount(h(Workspace, { store, activeWindow: 'x', Surface }));
  const render = extra => view.rerender(h(Workspace, { store, activeWindow: 'x', Surface, ...extra }));
  const label = () => view.container.querySelector('.terminal-workspace-name').textContent;
  assert.equal(label(), 'Research');
  await render({ deviceName: '这台电脑' }); assert.equal(label(), '这台电脑 · Research');
  await render({ deviceName: '服务器' }); assert.equal(label(), '服务器 · Research');
  await render({ deviceName: '服务器', offline: true });
  const add = button(view.container, '新建终端');
  assert.equal(add.disabled, true); assert.equal(add.getAttribute('aria-description'), '那台设备没连上'); await click(add); assert.equal(store.tabs.size, 1);
  const tab = [...store.tabs.values()][0]; tab.status = 'ended'; tab.error = '和那台设备的连接断了，这个终端结束了，连上以后可以重新开一个。';
  await render(); assert.match(view.container.textContent, /和那台设备的连接断了/); assert.doesNotMatch(view.container.textContent, /退出码/);
  await view.unmount(); store.dispose();
});

test('workspace passes one device file target to every terminal surface', async () => {
  const Workspace = load('TerminalWorkspace.jsx'), { Surface, live } = fakeSurface(), store = createTerminalStore({}); store.show('x', undefined, '设备终端');
  const fileContext = { deviceId: 'mac' }, onOpenFile = () => {};
  const view = await mount(h(Workspace, { store, activeWindow: 'x', Surface, fileContext, onOpenFile }));
  const [surface] = live();
  assert.equal(surface.fileContext, fileContext); assert.equal(surface.onOpenFile, onOpenFile);
  await view.unmount(); store.dispose();
});

test('unmounting one device App closes only its terminals including a late open', async () => {
  const useTerminals = load('useTerminals.js'), calls = [];
  const create = owner => ({ onTerminalEvent: () => () => {}, openTerminal: async () => ({ id: `${owner}-pty` }), closeTerminal: async id => calls.push([owner, id]) });
  const a = await mountHook(useTerminals, create('A')), b = await mountHook(useTerminals, create('B'));
  const A = a.current, B = b.current;
  for (const store of [A, B]) await settled(async () => { store.show('x', '/desk', 'desk'); await store.attach([...store.tabs.keys()][0], {}, 80, 24); });
  let resolve, late;
  A.bridge.openTerminal = () => new Promise(done => { resolve = done; });
  await settled(() => { late = A.add('x'); A.attach(late.key, {}, 80, 24); });
  await a.unmount(); await settled(); assert.deepEqual(calls, [['A', 'A-pty']]); assert.equal(B.tabs.size, 1);
  resolve({ id: 'A-late' }); await settled(); assert.deepEqual(calls, [['A', 'A-pty'], ['A', 'A-late']]);
  await b.unmount(); await settled(); assert.deepEqual(calls.at(-1), ['B', 'B-pty']);
});

test('surface injects a fake terminal; keystrokes, resize, hidden output and cleanup reach the correct instance', async t => {
  const source = readFileSync(fileURLToPath(new URL('../src/TerminalSurface.jsx', import.meta.url)), 'utf8');
  assert.match(source, /module\.createTerminalView\(host, nonce, options\)/);
  const observers = [];
  let disconnect = 0;
  class FakeResizeObserver { constructor(fn) { this.fn = fn; observers.push(this); } observe(target) { this.target = target; } disconnect() { disconnect++; } }
  replaceGlobal(t, 'ResizeObserver', FakeResizeObserver);
  hostSize(t, 700, 350);
  let input, resized, destroyed = 0, inputDisposed = 0, resizeDisposed = 0, focused = 0, fitted = 0, listener;
  const calls = { open: [], write: [], resize: [], close: [], create: [] };
  const bridge = { styleNonce: 'test-only', onTerminalEvent: fn => { listener = fn; return () => {}; }, openTerminal: async args => { calls.open.push(args); return { id: 'one' }; }, writeTerminal: async (...args) => calls.write.push(args), resizeTerminal: async (...args) => calls.resize.push(args), closeTerminal: async id => calls.close.push(id) };
  const store = createTerminalStore(bridge); store.connect(); store.show('a', '/fake/desk', '工位'); const tab = [...store.tabs.values()][0];
  const terminal = { cols: 80, rows: 24, options: {}, output: '', onData(fn) { input = fn; return { dispose() { inputDisposed++; } }; }, onResize(fn) { resized = fn; return { dispose() { resizeDisposed++; } }; }, write(data) { this.output += data; }, focus() { focused++; }, dispose() { destroyed++; } };
  const view = { terminal, fit: { fit() { fitted++; } } };
  const fileContext = { deviceId: 'mac' }, onOpenFile = () => {};
  const createTerminal = (host, nonce, options) => { calls.create.push({ host, nonce, options }); return view; };
  const Surface = load('TerminalSurface.jsx');
  const render = active => h(Surface, { tab, store, active, createTerminal, fileContext, onOpenFile });
  const screen = await mount(render(true)); await settled();
  const host = screen.container.querySelector('.terminal-screen');
  assert.equal(calls.create.length, 1); assert.ok(calls.create[0].host === host, 'createTerminal gets the real host element'); assert.equal(calls.create[0].nonce, 'test-only');
  assert.equal(calls.create[0].options.fileContext, fileContext); assert.equal(calls.create[0].options.onOpenFile, onOpenFile);
  assert.equal(calls.open.length, 1); assert.equal(calls.open[0].cwd, undefined); assert.equal(calls.open[0].scope, 'device'); assert.equal(terminal.options.disableStdin, false);
  assert.equal(observers.length, 1); assert.ok(observers[0].target === host, 'the resize observer watches the real host element');
  await settled(() => { input('中文\x03\t\x1b[A'); resized({ cols: 99, rows: 32 }); });
  assert.deepEqual(calls.write, [['one', '中文\x03\t\x1b[A']]); assert.deepEqual(calls.resize, [['one', 99, 32]]);
  await screen.rerender(render(false)); await settled(() => listener({ id: 'one', type: 'data', data: 'hidden text' })); await screen.rerender(render(true));
  assert.equal(terminal.output, 'hidden text'); assert.equal(calls.create.length, 1); assert.equal(calls.open.length, 1); assert.equal(focused, 2);
  const beforeResize = fitted; observers[0].fn(); assert.equal(fitted, beforeResize + 1);
  await settled(() => { listener({ id: 'one', type: 'exit', exitCode: 0 }); input('ignored'); }); assert.equal(calls.write.length, 1); assert.equal(terminal.options.disableStdin, true);
  await screen.unmount(); store.dispose(); await settled();
  assert.equal(disconnect, 1); assert.equal(destroyed, 1); assert.equal(inputDisposed, 1); assert.equal(resizeDisposed, 1); assert.deepEqual(calls.close, ['one']);
});

test('app hook subscribes once across rerenders and unsubscribes on unmount', async () => {
  const useTerminals = load('useTerminals.js');
  let subscribed = 0, removed = 0;
  const hook = await mountHook(useTerminals, { onTerminalEvent() { subscribed++; return () => removed++; } });
  await hook.rerender({}); await hook.rerender({});
  assert.equal(hook.renders, 3); assert.equal(subscribed, 1);
  await hook.unmount(); assert.equal(removed, 1);
});
