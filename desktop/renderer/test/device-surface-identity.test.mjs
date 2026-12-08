import test, { mock } from 'node:test';
import assert from 'node:assert/strict';
import React from 'react';
import { act, button, click, failOnConsoleErrors, load, mount, settled } from './dom-harness.mjs';
import { appHarness } from './app-harness.mjs';

failOnConsoleErrors();
const Agents = load('DeviceAgents.jsx');
const name = '旧别称 · 设备页 · 很长的完整地址', mouseName = '清晨花园里的奶糖小仓鼠', thread = '设备页 · 很长的工作线名字';
const side = { id: 'x', displayName: name, mouseName, side: { parentThread: thread } };
const agent = { displayName: name, state: 'idle', activity: null, turn: null, process: null, processAlive: true };
const firstText = node => node.nodeType === 3 ? node : firstText(node.childNodes[0]);
for (const mobile of [false, true]) for (const [state, sides, expected, line] of [
  ['matched', [side], mouseName, thread], ['unavailable', null, name, null],
  ['unmatched', [{ ...side, id: 'other' }], name, null], ['legacy', [{ ...side, mouseName: undefined }], name, null],
]) test(`device side identity ${mobile ? 'mobile' : 'desktop'} ${state}`, async t => {
  const view = await mount(React.createElement(Agents, { agents: { x: agent }, sideWindows: sides, workspaces: [], detailed: true, now: 0, mobile })); t.after(() => view.unmount());
  const heading = view.container.querySelector(mobile ? 'h3' : 'th[scope=row]');
  assert.equal(heading.getAttribute('aria-label'), name);
  assert.equal(firstText(heading).textContent, expected);
  assert.equal(heading.querySelector('small')?.textContent ?? null, line);
});
test('device side identity travels through actual desktop App wiring', async t => {
  let fixtureFetch;
  t.after(() => { if (fixtureFetch) globalThis.fetch = fixtureFetch; });
  const h = await appHarness(t, { names: { local: name }, sideWindows: { local: side } });
  // The fixture checks the device token before every reply, but /healthz is read without one, so health is answered ahead of it.
  fixtureFetch = globalThis.fetch;
  globalThis.fetch = async (url, init) => new URL(url).pathname === '/healthz' ? Response.json({ ok: true, capabilities: ['agent-status-detail'] }) : fixtureFetch(url, init);
  await h.chooseWindow('local');
  await click(h.app('local').querySelector('.inspector-toggle')); await settled(); await h.settle();
  const inspector = h.app('local').querySelector('.right-inspector');
  await click(button(inspector, 'Console')); await settled(); await h.settle();
  const card = inspector.querySelector('.console-agent[data-agent="x"] .console-agent-name');
  assert.equal(card.getAttribute('aria-label'), name);
  assert.equal(card.textContent, mouseName, 'desktop Console shows the mouse name from the side-window roster');
});
test('device side identity travels through actual MobileDashboard wiring', async t => {
  const h = await appHarness(t, { mobile: true, names: { home: name }, sideWindows: { home: side }, reply: ({ route }) => route === '/api/logs' ? Response.json({ entries: [], oldest: null, newest: null }) : undefined });
  await click(button(h.root, 'Dashboard')); await settled(); await h.settle();
  await act(async () => { mock.timers.tick(400); }); await settled(); await h.settle();
  await click(button(h.root, '设备·状态')); await settled(); await h.settle();
  const heading = h.root.querySelector('.device-page .mobile-agent-card[data-agent="x"] h3');
  assert.equal(heading.getAttribute('aria-label'), name);
  assert.equal(firstText(heading).textContent, mouseName, 'mobile DevicePage shows the mouse name from the side-window roster');
});
