import test from 'node:test';
import assert from 'node:assert/strict';
import React from 'react';
import { button, click, failOnConsoleErrors, load, mount, settled } from './dom-harness.mjs';

const Page = load('GlobalSettingsPage.jsx');
const h = React.createElement;
const ok = value => ({ ok: true, value });
const localDevice = { id: 'local', kind: 'local', state: 'ready' };
const remote = { id: 'remote', kind: 'link', role: 'main', state: 'ready' };
const api = async route => route === '/api/main-agent' ? { workspace: 'remote-workspace', window: 'remote-window' } : route === '/api/delivery-flow' ? { default: null, projects: {} } : route === '/api/projects' ? [] : route.startsWith('/api/voice/') ? Promise.reject(Object.assign(new Error('not found'), { status: 404 })) : {};
const crew = { profile: { name: '测试用户' }, readWorkspaceArchives: async () => ({ archives: [] }) };
failOnConsoleErrors();

async function page(t, { enabled = false, disabled = false, message = '', devices = [localDevice], localMain = null, hubHome = 'local' } = {}) {
  const reads = [], writes = [], links = [];
  const bridge = {
    getHub: async () => ok({ homeDeviceId: hubHome, devices: [], locked: null, busy: false }), onHubEvent: () => () => {},
    createDeviceLinkCode() {},
    getAppLoginItem: async () => { reads.push('system'); return ok({ enabled, disabled, message, supported: true }); },
    setAppLoginItem: async value => { writes.push(value); enabled = value; return ok({ enabled, disabled: false, message: '' }); },
  };
  const localClient = { bridge, api: async route => { assert.equal(route, '/api/main-agent'); reads.push('local-main'); return { workspace: localMain, window: localMain && 'local-window', problem: null }; } };
  const props = { api, bridge, localClient, onLink: value => links.push(value), devices, workspaces: [], agents: {}, crew };
  const view = await mount(h(Page, props)); t.after(view.unmount); await settled();
  return { ...view, reads, writes, links, props, switch: () => view.container.querySelector('[role=switch]'), hub: () => view.container.querySelector('[aria-labelledby=settings-hub-title]') };
}

for (const scenario of [
  { enabled: false, reminder: true }, { enabled: true, reminder: false },
  { enabled: false, disabled: true, message: '从源码运行，用不了开机自己打开', reminder: true },
  { enabled: false, disabled: true, message: '这台装了后台版的开机服务，两个只能开一个：先在终端敲 mousecrew-server service uninstall', reminder: true },
]) test(`这台 App 系统状态 ${JSON.stringify(scenario)}`, async t => {
  const f = await page(t, scenario);
  assert.equal(f.switch().getAttribute('aria-checked'), String(scenario.enabled));
  assert.equal(f.switch().disabled, !!scenario.disabled);
  assert.match(f.hub().textContent, /这台是主设备。/);
  assert.equal(f.hub().textContent.includes('建议打开'), scenario.reminder);
  assert.equal(f.container.textContent.includes('主 agent 住这里。'), false, 'remote main-agent reply is not a local fact');
  if (scenario.message) assert.ok(f.container.textContent.includes(scenario.message));
  assert.ok(f.reads.includes('local-main'));
});

test('开关等待写回读再显示，重开页重新读取系统；主agent与关联入口只认本机事实', async t => {
  const f = await page(t, { localMain: 'local-workspace' });
  assert.match(f.hub().textContent, /主 agent 住这里。/);
  await click(f.switch()); await settled(); assert.deepEqual(f.writes, [true]);
  assert.equal(f.switch().getAttribute('aria-checked'), 'true');
  assert.equal(f.hub().textContent.includes('建议打开'), false);
  await click(button(f.hub(), '关联一台设备')); assert.deepEqual(f.links, [true]);
  await f.unmount();
  const second = await mount(h(Page, f.props)); t.after(second.unmount); await settled();
  assert.equal(f.reads.filter(value => value === 'system').length, 2);
  assert.equal(second.container.querySelector('[role=switch]').getAttribute('aria-checked'), 'true');
});

test('已关联别的主设备时不放出码按钮；已有member时这台仍是主设备', async t => {
  const f = await page(t, { devices: [localDevice, remote], hubHome: null });
  assert.equal(!!button(f.hub(), '关联一台设备'), false);
  assert.equal(f.hub().textContent.includes('这台是主设备。'), false);
  await f.rerender(h(Page, { ...f.props, devices: [localDevice, { id: 'member', kind: 'link', role: 'member', revoked: false }] }));
  await settled(); assert.ok(button(f.hub(), '关联一台设备')); assert.match(f.hub().textContent, /这台是主设备。/);
});
