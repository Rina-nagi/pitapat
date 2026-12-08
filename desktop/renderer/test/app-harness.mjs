import assert from 'node:assert/strict';
import { mock } from 'node:test';
import { act, compile, evaluate, require, settle } from './dom-harness.mjs';
import { deviceWorld } from './device-backend-fixture.mjs';
import { phoneStorageKey } from '../mobile/webDeviceSource.js';

const client = require('react-dom/client');

export async function appHarness(t, { mobile = false, apiVersions, initialStates = {}, sideWindows = {}, names = {}, statuses = {}, userNotifications = {}, bridge = {}, reply } = {}) {
  const devices = (mobile ? ['home'] : ['local', 'B']).map(id => ({ id, name: id, kind: id === 'local' ? 'local' : 'ssh', state: initialStates[id] || 'ready', enabled: initialStates[id] !== 'disabled', capabilities: ['login', 'agent-live-feed'] }));
  const world = deviceWorld({ devices, mobile, apiVersions, sideWindows, names, statuses, userNotifications, bridge, reply });
  const { requests, connections, streams, closed, bridgeCalls } = world, copied = [], notifications = [];

  const roots = [], restores = [];
  const replace = (target, key, value) => {
    const prior = Object.getOwnPropertyDescriptor(target, key);
    Object.defineProperty(target, key, { configurable: true, writable: true, value });
    restores.push(() => prior ? Object.defineProperty(target, key, prior) : delete target[key]);
  };
  t.after(async () => {
    for (const value of roots) await act(async () => value.unmount());
    for (const restore of restores.reverse()) restore();
    mock.timers.reset();
    assert.deepEqual(world.outsideApiV1, [], 'the phone only calls routes listed in api v1');
  });
  mock.timers.enable({ apis: ['setTimeout', 'setInterval'] });
  replace(globalThis, 'fetch', world.fetch);
  replace(globalThis, 'Notification', function Notification(title, options) { const value = { title, ...options, close() { value.closed = true; } }; notifications.push(value); return value; });
  replace(navigator, 'clipboard', { writeText: async value => { copied.push(value); } });
  replace(window, 'focus', () => bridgeCalls.push(['focus']));
  if (mobile) { localStorage.setItem(phoneStorageKey, 'fixture-home'); restores.push(() => localStorage.removeItem(phoneStorageKey)); }
  else replace(window, 'mousecrew', world.bridge);
  document.body.innerHTML = '<div id="root"></div>';
  const resolve = name => name === 'react-dom/client' ? { ...client, createRoot: (...args) => { const root = client.createRoot(...args); roots.push(root); return root; } } : require(name);
  await act(async () => { evaluate(compile(mobile ? '../mobile/main.jsx' : 'main.jsx'), resolve); });
  await settle(80);
  const root = document.getElementById('root');
  const app = id => root.querySelector(`[data-device="${id}"]`);
  return { requests, connections, streams, closed, copied, bridgeCalls, notifications, root, app, settle: () => settle(80),
    async selectDevice(id) {
      await act(async () => root.querySelector('[data-device]:not([hidden]) button.connection-trigger').click());
      await act(async () => document.querySelector(`.connection-popover [data-connection-device="${id}"] .connection-device-name`).click());
      await settle(80);
    },
    windowButton: id => document.querySelector(`[data-sidebar-device="${id}"] .window-row[data-window="x"] button.window-select`),
    async chooseWindow(id) { await act(async () => this.windowButton(id).click()); await settle(80); },
    async roster(values) { await act(async () => world.roster(values)); await settle(80); },
    async state(id, state) { await this.roster(world.devices().map(device => device.id === id ? { ...device, state } : device)); },
    async enabled(id, enabled) { await this.roster(world.devices().map(device => device.id === id ? { ...device, enabled, state: enabled ? 'ready' : 'disabled' } : device)); },
  };
}
