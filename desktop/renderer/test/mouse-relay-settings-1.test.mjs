import test from 'node:test';
import assert from 'node:assert/strict';
import React from 'react';
import { button, click, failOnConsoleErrors, load, mount, settled } from './dom-harness.mjs';

failOnConsoleErrors();
const h = React.createElement;
const workspace = { id: 'desk', displayName: '工作区', mouseName: '小机', homeIdentity: { id: 'mouse-m' }, windows: [] };
const local = { id: 'local', name: '主力机', kind: 'local', state: 'ready' };
const remote = { id: 'new-device', name: '新设备', kind: 'ssh', state: 'ready' };
const deferred = () => { let resolve; const promise = new Promise(done => { resolve = done; }); return { promise, resolve }; };
const relay = (patch = {}) => ({ available: true, writable: true, copied: true, enabled: false, active: null, ...patch });

function fixture(read, { member = false } = {}) {
  const calls = [];
  const client = {
    deviceId: 'local', revision: () => 1, device: () => local, bridge: {},
    async api(route, options = {}) {
      calls.push({ route, options });
      if (route.endsWith('/relay')) return read(options);
      if (route === '/api/home-group') return member ? { kind: 'mousecrew', device: 'body-b' } : { kind: 'none' };
      if (route === '/api/mouse-bodies?limit=200') return { mice: [{ mouse: 'mouse-m', devices: [{ device: 'body-b' }] }] };
      if (route.startsWith('/api/mouse-copy/candidates')) return { candidates: [{ workspaceId: 'desk', mouse: 'mouse-m', state: 'new', clashes: [] }] };
      if (route.endsWith('/docs')) return { docs: {}, baseSource: 'app', mainAgentSource: 'app' };
      throw new Error(`unexpected route ${route}`);
    },
  };
  return { client, calls, deviceClient: () => ({ api: async () => ({ kind: 'mousecrew', device: 'body-new' }) }) };
}

function scene(client, deviceClient) {
  const useMouseCopyHost = load('useMouseCopyHost.jsx'), Settings = load('WorkspaceSettingsDialog.jsx');
  function Host() {
    const host = useMouseCopyHost({ client, devices: [local, remote], deviceClient, crew: { workspaces: [workspace] } });
    return h(Settings, { workspace, client, windowNames: {}, sideWindowWorkspaces: [], onSave() {}, onArchive() {}, onClose() {}, ...host.settingsExtras(workspace, false) });
  }
  return h(Host);
}

test('其他设备里的接力显示家中三种状态和成员只读；读取未知不伪造关闭', async t => {
  const OtherDevices = load('WorkspaceOtherDevices.jsx');
  const cases = [
    { state: relay({ copied: false }), disabled: true, checked: 'false', text: '要先把这个工作区复制到另一台设备，才能打开。' },
    { state: relay(), disabled: false, checked: 'false', text: '关闭时，群消息、任务和定时唤醒只发往原来那台，其他设备只在你直接找它时回复。记忆两台共用。' },
    { state: relay({ enabled: true, active: { device: 'body-b' }, activeDeviceName: '笔记本' }), disabled: false, checked: 'true', text: '当前接力设备：笔记本' },
    { state: relay({ enabled: true, writable: false }), disabled: true, checked: 'true', text: '这台改不了，到主设备的工作区设置里改。' },
    { state: { available: false, writable: false }, disabled: true, checked: null, text: '' },
    { state: { available: false, writable: false }, readError: true, disabled: true, checked: null, text: '' },
    { state: { available: false, writable: false }, member: true, disabled: true, checked: null, text: '这台改不了，到主设备的工作区设置里改。' },
  ];
  for (const entry of cases) {
    const f = fixture(() => { if (entry.readError) throw new Error('fixture_read_failed'); return entry.state; }, entry);
    const view = await mount(h(OtherDevices, { workspace, client: f.client, devices: [local], deviceClient: f.deviceClient, onSavingChange: () => true }));
    t.after(view.unmount);
    await settled(); await settled();
    const row = view.container.querySelector('.workspace-cross-device-relay');
    const toggle = row.querySelector('[role=switch]');
    assert.equal(toggle.disabled, entry.disabled);
    assert.equal(toggle.getAttribute('aria-checked'), entry.checked);
    assert.ok(row.textContent.includes(entry.text));
    if (!entry.state.available) assert.equal(row.textContent, `跨设备接力${entry.text}`);
    if (entry.state.enabled && entry.state.activeDeviceName) assert.ok(row.textContent.includes('在哪台设备上发消息，就由哪台接着聊。群消息、任务和定时唤醒也会转到那台。'));
    await view.unmount();
  }
});

test('真实设置拼装共用父写锁，单次PATCH后GET确认才更新接力开关', async t => {
  const patch = deferred(), readback = deferred();
  let updated = false;
  const f = fixture(async options => {
    if (options.method === 'PATCH') { await patch.promise; updated = true; return { enabled: true, active: { device: 'body-b' } }; }
    return updated ? readback.promise : relay();
  });
  const view = await mount(scene(f.client, f.deviceClient));
  t.after(async () => { await view.unmount(); localStorage.clear(); sessionStorage.clear(); });
  await settled(); await settled();
  const root = view.container, toggle = () => root.querySelector('.workspace-cross-device-relay [role=switch]');
  const writes = () => f.calls.filter(call => call.options.method === 'PATCH');
  assert.equal(button(root, '保存名字').disabled, false);
  assert.equal(button(root, '复制到其他设备…').disabled, false);
  assert.equal(toggle().getAttribute('aria-checked'), 'false');
  await click(toggle());
  assert.equal(writes().length, 1);
  assert.equal(writes()[0].route, '/api/mouse-bodies/mouse-m/relay');
  assert.deepEqual(writes()[0].options.body, { enabled: true });
  assert.equal(button(root, '保存名字').disabled, true);
  assert.equal(button(root, '复制到其他设备…').disabled, true);
  assert.equal(button(root, '关闭工作区设置').disabled, true);
  await click(toggle());
  assert.equal(writes().length, 1);
  await settled(() => patch.resolve());
  assert.equal(toggle().getAttribute('aria-checked'), 'false');
  assert.equal(button(root, '保存名字').disabled, true);
  await settled(() => readback.resolve(relay({ enabled: true, active: { device: 'body-b' }, activeDeviceName: '笔记本' })));
  assert.equal(toggle().getAttribute('aria-checked'), 'true');
  assert.equal(button(root, '保存名字').disabled, false);
  assert.match(root.textContent, /当前接力设备：笔记本/);
  assert.deepEqual(f.calls.filter(call => call.route.endsWith('/relay')).map(call => call.options.method || 'GET'), ['GET', 'PATCH', 'GET']);
  assert.equal(f.calls.filter(call => call.options.method && !call.route.endsWith('/relay')).length, 0);
});
