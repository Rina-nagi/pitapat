import test, { after, afterEach, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import React from 'react';
import { button, click, consoleErrorText, countedConsoleErrors, load, mount, settle, text, type } from './dom-harness.mjs';

const consoleError = console.error;
beforeEach(t => t.mock.method(console, 'error', (...args) => consoleError(...args)));
afterEach(t => t.after(() => {
  // 基点同样把菜单div放进p；只认这两条已复现的旧告警，其余仍失败。
  for (const args of countedConsoleErrors()) {
    const child = args[0] === 'In HTML, %s cannot be a descendant of <%s>.\nThis will cause a hydration error.%s'
      && args[1] === '<div>' && args[2] === 'p' && String(args[3]).includes('sidebar-search-scope') && String(args[3]).includes('ContextMenu');
    const parent = args[0] === '<%s> cannot contain a nested %s.\nSee this log for the ancestor stack trace.'
      && args[1] === 'p' && args[2] === '<div>';
    assert.ok(t.name.startsWith('sidebar total=') && (child || parent), consoleErrorText(args));
  }
}));
const css = CSS, priorCss = Object.getOwnPropertyDescriptor(globalThis, 'CSS');
const priorHighlight = Object.getOwnPropertyDescriptor(globalThis, 'Highlight');
// happy-dom没有CSS Highlights；这里只核计数与导航，仍挂真实组件。
Object.defineProperty(globalThis, 'CSS', { configurable: true, value: Object.assign(Object.create(css), { highlights: new Map() }) });
Object.defineProperty(globalThis, 'Highlight', { configurable: true, value: class {} });
after(() => {
  if (priorCss) Object.defineProperty(globalThis, 'CSS', priorCss); else delete globalThis.CSS;
  if (priorHighlight) Object.defineProperty(globalThis, 'Highlight', priorHighlight); else delete globalThis.Highlight;
});
const ConversationSearchBar = load('ConversationSearchBar.jsx');
const SidebarSearchResults = load('SidebarSearchResults.jsx');
const createChatSearch = load('chatSearchReader.js', 'createChatSearch');
const hit = id => ({ id, cursor: `cursor-${id}`, kind: 'window', windowId: 'window', windowName: '测试窗',
  role: 'user', sender: null, localSessionId: null, ts: `2026-12-03T00:00:0${id}.000Z`, snippet: 'needle', marks: [[0, 6]] });

for (const total of [null, 2]) test(`conversation total=${total}: one hit keeps the list and next page usable`, async t => {
  const device = { id: 'member', name: '成员', state: 'ready' }, calls = [], jumps = [];
  const client = { device: () => device, revision: () => 0, api: async route => {
    const before = new URL(route, 'http://device').searchParams.get('before');
    calls.push(before);
    return { hits: [hit(before ? 2 : 1)], more: !before, total: before ? null : total, indexing: false };
  } };
  const view = await mount(React.createElement(ConversationSearchBar, { client, windowId: 'window', name: '测试窗',
    open: true, active: true, onOpen: () => {}, onClose: () => {}, onJump: value => jumps.push(value.id) }));
  t.after(view.unmount);
  await type(view.container.querySelector('input'), 'needle');
  await settle();
  const count = () => text(view.container.querySelector('.conversation-search-count'));
  assert.equal(count(), total === null ? '第 1 条' : '第 1 条 / 共 2 条');
  assert.equal(text(view.container).includes('这扇窗里没有'), false);
  assert.equal(button(view.container, '列表').disabled, false);
  assert.equal(button(view.container, '更早的一条').disabled, false);
  await click(button(view.container, '列表'));
  assert.equal(view.container.querySelectorAll('[role="listitem"]').length, 1);
  await click(button(view.container, '更早的一条'));
  await settle();
  assert.deepEqual(calls, [null, 'cursor-1']);
  assert.deepEqual(jumps, [1, 2]);
  assert.equal(count(), total === null ? '第 2 条' : '第 2 条 / 共 2 条');
  assert.equal(button(view.container, '更新的一条').disabled, false);
});

for (const total of [null, 1]) test(`sidebar total=${total}: only known counts appear in heading, end and device menu`, async t => {
  const devices = [{ id: 'member', name: '成员', state: 'ready' }, { id: 'home', name: '家', state: 'ready' }];
  const search = createChatSearch({ devices: () => devices, clientOf: id => ({ revision: () => 0,
    api: async () => ({ hits: [hit(id === 'member' ? 1 : 2)], more: false, total: id === 'member' ? total : 1, indexing: false }) }) });
  t.after(search.dispose);
  await search.search('needle');
  const directory = new Map(devices.map(device => [device.id, { windows: [] }]));
  const view = await mount(React.createElement(SidebarSearchResults, { state: search.snapshot(), search, devices,
    directory: { subscribe: () => () => {}, snapshot: () => directory }, onOpenHit: () => {}, onOpenWindow: () => {}, onDevicePage: () => {} }));
  t.after(view.unmount);
  const section = view.container.querySelector('[aria-label="消息"]');
  assert.equal(text(section.querySelector('h3 small')), total === null ? '新的在前' : '共 2 条 · 新的在前');
  assert.equal(text(section.querySelector('.sidebar-search-end')), total === null ? '到底了' : '到底了 · 共 2 条');
  assert.equal(section.querySelectorAll('.sidebar-search-hit').length, 2);
  await click(view.container.querySelector('[aria-haspopup="menu"]'));
  const labels = [...document.querySelectorAll('[role="menuitem"]')].map(node => text(node).trim());
  assert.ok(labels.includes(total === null ? '成员' : '成员 · 1 条'));
  assert.ok(labels.includes('家 · 1 条'));
  assert.equal(labels.includes('成员 · 0 条'), false);
});
