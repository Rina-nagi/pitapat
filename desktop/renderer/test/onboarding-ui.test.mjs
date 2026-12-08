import test from 'node:test';
import assert from 'node:assert/strict';
import React from 'react';
import { all, button, failOnConsoleErrors, load, mount, settled, type } from './dom-harness.mjs';
import { initialOnboarding } from '../src/onboardingProgress.js';

const local = { id: 'local', kind: 'local', name: '这台电脑', state: 'ready', capabilities: ['login'] };
const remote = { id: 'remote', kind: 'ssh', name: '远端服务器', state: 'ready', capabilities: ['login'] };
const press = node => settled(() => node.click());
const unpressed = root => root.querySelector('button[aria-pressed="false"]');

failOnConsoleErrors();

async function show(t, file, initial) {
  const Component = load(file);
  let props = initial;
  const view = await mount(React.createElement(Component, props));
  t.after(view.unmount);
  await settled();
  return { root: view.container, text: () => view.container.textContent, unmount: view.unmount,
    rerender: async next => { await view.rerender(React.createElement(Component, props = { ...props, ...next })); await settled(); } };
}
const sshTo = async (h, address) => {
  await press(button(h.root, '另一台设备（服务器等） →')); await press(button(h.root, '输入 SSH 地址'));
  await type(h.root.querySelector('#onboarding-ssh'), address);
};

test('Tailscale reads exactly once while mounted, and rereads only on reentry', async t => {
  let count = 0;
  const reply = { state: 'ok', peers: [{ name: 'Server', address: 'server.example', os: 'linux', online: false }] };
  const connected = [], ssh = [], props = { source: { async listTailscalePeers() { count++; return reply; } }, onConnect: (...args) => connected.push(args), onSsh: value => ssh.push(value) };
  const h = await show(t, 'OnboardingTailscale.jsx', props);
  for (let i = 0; i < 5; i++) await h.rerender({});
  assert.equal(count, 1); assert.match(h.text(), /不在线/);
  await press(unpressed(h.root));
  await press(button(h.root, '改填 SSH 地址')); assert.deepEqual(ssh, ['server.example']);
  await press(button(h.root, '连接这台')); assert.deepEqual(connected, [['server.example', 'Server']]);
  await h.unmount();
  await show(t, 'OnboardingTailscale.jsx', props);
  assert.equal(count, 2);
});
for (const [reason, title] of [['needs_key', '需要密码'], ['unknown_host', '第一次连接这台设备'], ['unreachable', '连不上那台设备'], ['no_backend', '那台还没有安装后台']]) {
  test(`remote failure ${reason} uses authoritative state and offers existing retry component`, async t => {
    let devices = [local]; const calls = [], choice = [], retries = [];
    const source = { devices: () => devices, async add(value) { calls.push(value); const item = { ...remote, sshTarget: value.sshTarget, state: 'offline', reason }; devices = [...devices, item]; return item; }, async remove(id) { calls.push(['remove', id]); devices = devices.filter(item => item.id !== id); }, retry: id => { retries.push(id); } };
    const h = await show(t, 'OnboardingDevice.jsx', { devices, source, onChoose: id => choice.push(id) });
    await sshTo(h, 'user@server.example');
    const form = h.root.querySelector('form');
    await settled(() => { form.requestSubmit(); form.requestSubmit(); });
    await h.rerender({ devices });
    assert.equal(calls.length, 1, 'duplicate add is locked');
    assert.match(h.text(), new RegExp(title));
    const status = h.root.querySelector('.device-connection-status');
    assert.ok(status, 'connection screen shows the shared device status block');
    await press(button(status, '处理后重试')); assert.deepEqual(retries, ['remote']);
    await press(button(h.root, '改用本机'));
    assert.deepEqual(calls.at(-1), ['remove', 'remote']); assert.deepEqual(choice, ['local']);
  });
}
test('rejected onboarding connection keeps the typed SSH address and permits a successful retry', async t => {
  let attempts = 0; const devices = [local, remote];
  const source = { devices: () => devices, async add() { if (++attempts === 1) throw Error('connection refused'); return remote; } };
  const h = await show(t, 'OnboardingDevice.jsx', { devices, source });
  await sshTo(h, 'user@server.example');
  const submit = () => settled(() => h.root.querySelector('form').requestSubmit());
  await submit();
  assert.equal(h.root.querySelector('#onboarding-ssh').value, 'user@server.example');
  assert.ok(h.root.querySelector('[role="alert"]'));
  await submit();
  assert.equal(attempts, 2); assert.match(h.text(), /远端服务器已连接/);
});

test('previously connected or preexisting devices are never removed when going back', async t => {
  for (const preexisting of [true, false]) {
    let devices = preexisting ? [local, { ...remote, state: 'offline' }] : [local]; const removed = [];
    const source = { devices: () => devices, async add() { devices.push(remote); return remote; }, async remove(id) { removed.push(id); }, retry() {} };
    const h = await show(t, 'OnboardingDevice.jsx', { devices, source, onChoose() {} });
    if (preexisting) await press(button(h.root, '远端服务器 · 未连接'));
    else {
      await sshTo(h, 'server.example');
      await settled(() => h.root.querySelector('form').requestSubmit()); await h.rerender({ devices });
      devices = [local, { ...remote, state: 'offline' }]; await h.rerender({ devices });
    }
    await press(button(h.root, '改用本机')); assert.deepEqual(removed, []);
    await h.unmount();
  }
});
test('workspace choices prioritize and recommend only companion, preserve other ordering, and never set main agent', async t => {
  const calls = [], chosen = [];
  const client = { revision: () => 0, async api(route, options) { calls.push([route, options]); return { workspaces: ['other', 'auditor', 'companion', 'backend', 'frontend', 'architect'].map(id => ({ id, displayName: id, companion: id === 'companion' })) }; } };
  const h = await show(t, 'OnboardingWorkspace.jsx', { client, device: remote, onChoose: id => chosen.push(id) });
  const options = all(h.root, 'button[aria-pressed]');
  assert.deepEqual(options.map(node => node.textContent.replace('建议当主 agent', '')), ['companion', 'other', 'auditor', 'backend', 'frontend', 'architect']);
  assert.deepEqual(options.filter(node => node.querySelector('small')).map(node => node.textContent), ['companion建议当主 agent']);
  await press(button(h.root, '继续，选模型')); assert.deepEqual(chosen, ['companion']);
  assert.deepEqual(calls.map(([route]) => route), ['/api/workspaces']); assert.equal(calls.some(([, options]) => options?.method === 'PUT'), false);
});
test('onboarding workspace defaults to the first companion workspace regardless of id, and leaves none selected when absent', async t => {
  const chosen = [];
  const withCompanion = { revision: () => 0, async api() { return { workspaces: [{ id: 'companion', displayName: '旧名字', companion: false }, { id: 'my-buddy', displayName: '小搭子', companion: true, defaultCompactKind: 'work-companion' }, { id: 'second-buddy', displayName: '二号', companion: true }] }; } };
  const h = await show(t, 'OnboardingWorkspace.jsx', { client: withCompanion, device: remote, onChoose: (id, row) => chosen.push([id, row]) });
  await press(button(h.root, '继续，选模型'));
  assert.equal(chosen[0][0], 'my-buddy');
  assert.equal(chosen[0][1].defaultCompactKind, 'work-companion');

  const withoutCompanion = { revision: () => 0, async api() { return { workspaces: [{ id: 'companion', displayName: '不是陪伴', companion: false }, { id: 'desk', displayName: '工位', companion: false }] }; } };
  const emptyChoice = await show(t, 'OnboardingWorkspace.jsx', { client: withoutCompanion, device: remote, onChoose() {} });
  assert.equal(all(emptyChoice.root, 'button[aria-pressed="true"]').length, 0);
  assert.equal(button(emptyChoice.root, '继续，选模型').disabled, true);
});
test('changing the onboarding device keeps the new workspace choices after the old device replies', async t => {
  let oldReply;
  const oldClient = { revision: () => 0, api: () => new Promise(resolve => { oldReply = resolve; }) };
  const newClient = { revision: () => 0, api: async () => ({ workspaces: [{ id: 'companion', displayName: 'Second-device workspace', companion: true }] }) };
  const choices = [];
  const h = await show(t, 'OnboardingWorkspace.jsx', { client: oldClient, device: local, onChoose: id => choices.push(id) });
  await h.rerender({ client: newClient, device: remote });
  assert.match(h.text(), /Second-device workspace/);
  await settled(() => oldReply({ workspaces: [{ id: 'old', displayName: 'First-device workspace' }] }));
  assert.match(h.text(), /Second-device workspace/);
  assert.doesNotMatch(h.text(), /First-device workspace/);
  await press(button(h.root, '继续，选模型')); assert.deepEqual(choices, ['companion']);
});

test('model reads fail closed, subscription and API choices are explicit and stale responses cannot win', async t => {
  let resolveModel;
  const selected = [], settings = [], calls = [];
  const client = { revision: () => 0, api(route) { calls.push(route); return new Promise(done => { if (route !== '/api/device/prerequisites') resolveModel = done; }); } };
  const h = await show(t, 'OnboardingModel.jsx', { client, device: remote, workspaceId: 'companion', onChoose: model => selected.push(model), onSettings: () => settings.push('remote') });
  await settled(() => resolveModel({ providers: [{ id: 'api', name: 'API service', authTypes: ['api_key'], credential: 'key', loggedIn: true }] }));
  assert.equal(selected.length, 0); assert.equal(button(h.root, '允许这个主窗用 API').disabled, true);
  await press(unpressed(h.root));
  assert.equal(selected.length, 0);
  await press(button(h.root, '允许这个主窗用 API')); assert.equal(selected[0].metered, true);
  await press(button(h.root, 'API 去设置单独填')); assert.deepEqual(settings, ['remote']);
  await h.rerender({ device: { ...remote, state: 'offline' } }); assert.match(h.text(), /连不上那台了/); assert.equal(button(h.root, '允许这个主窗用 API'), undefined);
  await h.rerender({ device: remote }); const stale = resolveModel;
  await h.rerender({ device: { ...remote, state: 'offline' } }); await settled(() => stale({ providers: [{ id: 'claude', authTypes: ['oauth'], loggedIn: true }] }));
  assert.match(h.text(), /连不上那台了/); assert.equal(button(h.root, '使用选中的，继续配说明书'), undefined);
});
for (const file of ['OnboardingModel.jsx', 'OnboardingWorkspace.jsx']) {
  for (const reason of ['needs_key', 'unknown_host']) {
    test(`${file} retries disconnected ${reason} through the existing device retry, then rereads only on readiness`, async t => {
      const calls = [], retries = [];
      const client = { revision: () => 0, async api(route) { calls.push(route); return { providers: [], workspaces: [] }; } };
      const onRetry = async id => { retries.push(id); };
      const h = await show(t, file, { client, device: { ...remote, state: 'offline', reason }, workspaceId: 'companion', onRetry });
      const status = h.root.querySelector('.device-connection-status');
      assert.ok(status, 'disconnected screen must expose a real device retry');
      await press(button(status, '再试一次'));
      assert.deepEqual(retries, ['remote']); assert.deepEqual(calls, []);
      await h.rerender({ device: remote });
      assert.deepEqual(calls, file === 'OnboardingModel.jsx' ? ['/api/login/providers', '/api/device/prerequisites'] : ['/api/workspaces']);
    });
  }
  test(`${file} retries a failed read without reconnecting a ready device`, async t => {
    let failed = true; const calls = [], retries = [];
    const client = { revision: () => 0, async api(route) { calls.push(route); if (failed) throw Error('read failed'); return { providers: [], workspaces: [] }; } };
    const h = await show(t, file, { client, device: remote, onRetry: id => retries.push(id) }); failed = false;
    await press(button(h.root, '再试一次'));
    assert.equal(calls.filter(route => route === (file === 'OnboardingModel.jsx' ? '/api/login/providers' : '/api/workspaces')).length, 2);
    assert.deepEqual(retries, []);
  });
}
test('pending window result blocks choosing another model while preserving device retry', async t => {
  const h = await show(t, 'OnboardingModel.jsx', { client: { revision: () => 0, async api() { return { providers: [{ id: 'openai', authTypes: ['api_key'], credential: 'key', loggedIn: true }] }; } }, device: remote, pendingResult: { id: 'already-created' } });
  assert.equal(button(h.root, '允许这个主窗用 API'), undefined);
  assert.equal(button(h.root, '登录'), undefined);
  assert.match(h.text(), /窗口已经建好/);
});
test('onboarding shell wires the same source retry into both downstream screens', async t => {
  const retries = [], source = { retry: id => { retries.push(id); } };
  const offline = { ...remote, state: 'offline', reason: 'needs_key' };
  const target = { revision: () => 0, async api(route) { throw Error(`an offline device is not read: ${route}`); } };
  for (const step of ['model', 'workspace']) {
    const h = await show(t, 'Onboarding.jsx', { record: { ...initialOnboarding(), step, deviceId: 'remote' }, client: { deviceId: 'local' }, devices: [offline], deviceClient: () => target, source, save() {}, onHome() {} });
    const retry = button(h.root.querySelector('.device-connection-status'), '再试一次');
    assert.ok(retry, `${step} step offers the device retry`);
    await press(retry); assert.deepEqual(retries, ['remote']);
    retries.length = 0; await h.unmount();
  }
});
test('Kiro in onboarding requires the existing point-consent button and never enters subscriptions', async t => {
  const selected = [];
  const client = { revision: () => 0, async api() { return { providers: [{ id: 'kiro', name: 'Kiro', authTypes: ['oauth'], credential: 'kiro', loggedIn: true }] }; } };
  const h = await show(t, 'OnboardingModel.jsx', { client, device: remote, workspaceId: 'companion', onChoose: model => selected.push(model) });
  assert.equal(selected.length, 0); assert.match(h.text(), /扣账号点数/); assert.doesNotMatch(h.text(), /订阅已可用/);
  await press(unpressed(h.root));
  assert.equal(selected.length, 0); await press(button(h.root, '允许这个主窗使用 Kiro 账号的点数'));
  assert.equal(selected[0].provider, 'kiro'); assert.equal(selected[0].authType, 'oauth'); assert.equal(selected[0].metered, true);
});
test('onboarding shell mounts step four and still skips durably', async t => {
  const saved = [], homes = [], calls = [];
  const client = { deviceId: 'local', revision: () => 0, async api(route) { calls.push(route); throw Error('docs unavailable'); }, fileService: { async file(...args) { calls.push(args.join(':')); return { type: 'missing' }; } } };
  const base = { record: { ...initialOnboarding(), step: 'docs', deviceId: 'local', workspaceId: 'companion', model: { provider: 'claude', metered: false } }, save: value => saved.push(value), client, devices: [local], onHome: () => homes.push(true) };
  const h = await show(t, 'Onboarding.jsx', base);
  assert.match(h.root.querySelector('h1').textContent, /给 Claude 配说明书/);
  assert.ok(calls.includes('/api/workspaces/companion/docs'), 'step four reads the chosen workspace through the selected device client');
  assert.equal(saved.length, 0);
  await press(button(h.root, '跳过引导')); assert.equal(saved[0].state, 'skipped'); assert.equal(homes.length, 1);
});

const providers = { providers: [{ id: 'openai', authTypes: ['api_key'], credential: 'key', loggedIn: true }] };
const readingPrerequisites = value => ({ revision: () => 0, async api(route) { return route === '/api/device/prerequisites' ? value : providers; } });
const warnings = h => all(h.root, 'p[role="status"]').map(node => node.textContent);

test('the model step hands missing prerequisites to the shared block and keeps going', async t => {
  const missing = await show(t, 'OnboardingModel.jsx', { client: readingPrerequisites({ platform: 'win32', gitBash: { found: false }, python: { state: 'missing' } }), device: remote });
  assert.ok(warnings(missing).some(line => line.startsWith('这台还没有 Python 3.9 以上')));
  assert.ok(button(missing.root, '允许这个主窗用 API'), '缺件只提示，不挡继续');
  const ready = await show(t, 'OnboardingModel.jsx', { client: readingPrerequisites({ platform: 'win32', gitBash: { found: true }, python: { state: 'ok', version: '3.9.6' } }), device: remote });
  assert.equal(warnings(ready).some(line => /Git for Windows|Python/.test(line)), false);
});

test('a failed prerequisites read says nothing and keeps the model step usable', async t => {
  const client = { revision: () => 0, async api(route) { if (route === '/api/device/prerequisites') throw Error('404'); return providers; } };
  const h = await show(t, 'OnboardingModel.jsx', { client, device: remote });
  assert.doesNotMatch(h.text(), /Git for Windows|Python 3\.9|读不到这台的登录状态/);
  assert.ok(button(h.root, '允许这个主窗用 API'));
});

test('the prerequisites read happens once while the model step stays open', async t => {
  const calls = [];
  const client = { revision: () => 0, async api(route) { calls.push(route); return route === '/api/device/prerequisites' ? { platform: 'darwin', gitBash: null, python: { state: 'missing' } } : providers; } };
  const h = await show(t, 'OnboardingModel.jsx', { client, device: remote });
  for (let i = 0; i < 5; i++) await h.rerender({});
  assert.equal(calls.filter(route => route === '/api/device/prerequisites').length, 1);
});

const mac = { id: 'mac', kind: 'link', role: 'main', name: 'Mac', state: 'ready', capabilities: ['login'] };
test('picking a linked device opens its main window only when it already has one; otherwise the full flow goes on', async t => {
  for (const [reply, opened] of [[{ workspace: 'companion', window: 'main-1' }, true], [{ workspace: null, window: null, problem: 'missing' }, false], [Error('forbidden'), false]]) {
    const saved = [], selected = [], homes = [];
    const target = { revision: () => 0, async api(route) { assert.equal(route, '/api/main-agent'); if (reply instanceof Error) throw reply; return reply; } };
    const h = await show(t, 'Onboarding.jsx', { record: initialOnboarding(), save: value => saved.push(value), client: { deviceId: 'local' }, devices: [local, mac], deviceClient: () => target,
      source: { devices: () => [local, mac], retry() {} }, onSelectDevice: (...args) => selected.push(args), onHome: () => homes.push(true) });
    await press(button(h.root, 'Mac · 已连接'));
    if (opened) {
      assert.deepEqual(selected, [['mac', { name: 'conversation', windowId: 'main-1' }]]); assert.equal(homes.length, 1);
      assert.deepEqual([saved.at(-1).state, saved.at(-1).step, saved.at(-1).deviceId, saved.at(-1).mainWindowId], ['active', 'device', 'mac', 'main-1']);
    } else {
      assert.deepEqual(selected, []); assert.deepEqual(saved, []);
      await press(button(h.root, '继续，选那台的工作区'));
      assert.deepEqual(selected, []); assert.equal(saved.at(-1).state, 'active'); assert.equal(saved.at(-1).step, 'workspace'); assert.equal(saved.at(-1).deviceId, 'mac');
    }
    await h.unmount();
  }
});
test('the login step tells a linked device apart from a backend without login, and a dropped link still says it is unreachable', async t => {
  const client = { revision: () => 0, async api(route) { throw Error(`a device that cannot log in here is not read: ${route}`); } };
  for (const [device, said, unsaid] of [[mac, /关联的设备不能在这里登录模型，到那台上去登录。.*换设备/, /后台太旧/], [{ ...remote, capabilities: [] }, /这台的后台太旧，还不能登录。/, /关联的设备/],
    [{ ...local, capabilities: [] }, /这台的后台太旧，还不能登录。/, /关联的设备/], [{ ...mac, state: 'offline' }, /连不上那台了/, /关联的设备|后台太旧/]]) {
    const h = await show(t, 'OnboardingModel.jsx', { client, device, workspaceId: 'companion', onRetry() {} });
    assert.match(h.text(), said); assert.doesNotMatch(h.text(), unsaid);
    await h.unmount();
  }
  const devices = await show(t, 'LoginDevices.jsx', { devices: [mac, { ...remote, capabilities: [] }], deviceClient: () => client, onChoose() {} });
  const [linked, old] = all(devices.root, 'button').map(node => node.textContent);
  assert.match(linked, /关联的设备不能在这里登录模型/); assert.doesNotMatch(linked, /后台太旧/);
  assert.match(old, /这台的后台太旧/);
});
