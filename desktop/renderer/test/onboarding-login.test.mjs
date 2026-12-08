import test, { afterEach } from 'node:test';
import assert from 'node:assert/strict';
import React, { useEffect, useState } from 'react';
import { button, evaluateTogether, failOnConsoleErrors, idle, mount, mountHook, settled } from './dom-harness.mjs';

const plain = value => JSON.parse(JSON.stringify(value));

failOnConsoleErrors();
afterEach(() => { localStorage.clear(); });

function harness(t) {
  const [{ default: useOnboardingLogin }, { default: OnboardingBuild }, { onboardingProgress: store, initialOnboarding }] = evaluateTogether('useOnboardingLogin.js', 'OnboardingBuild.jsx', 'onboardingProgress.js');
  store.save({ ...initialOnboarding(), step: 'model', deviceId: 'remote', workspaceId: 'companion' });
  const calls = [], starts = [], settings = [];
  let settingsError = false;
  let seat = { workspace: 'companion', modelProvider: 'claude', claudeHome: '/sample/accounts/actual-account', claudeHomeExplicit: true }, sides = [], fail = false, deferred, loginError, lockedMouse = 'Saved';
  let providers = [{ id: 'claude', authTypes: ['oauth'], credential: 'claude', loggedIn: true, accounts: [{ id: 'actual-account', name: 'Actual', loggedIn: true }] }, { id: 'openai', authTypes: ['api_key'], loggedIn: true, credential: 'key' }];
  const client = { deviceId: 'remote', device: () => ({ id: 'remote', kind: 'ssh', state: 'ready', capabilities: ['login'] }), revision: () => 0, async api(route, options) {
    calls.push(route);
    if (route === '/api/workspaces') return { workspaces: [{ id: 'companion', lockedMouse, windows: [] }] };
    if (route === '/api/agents/status') return {};
    if (route.endsWith('/settings')) { settings.push(options.body); if (settingsError) throw Error('settings failed'); seat = { ...seat, ...options.body }; return options.body; }
    if (route === '/api/login/providers') return { providers };
    if (route === '/api/login') { starts.push(options.body); if (loginError) throw loginError; return { loginId: 'saved-login' }; }
    if (route === '/api/login/state') return { last: { type: 'login_completed', loginId: 'saved-login', windowId: 'new-window' } };
    if (route.endsWith('/seat')) { if (fail) throw Error('unavailable'); return deferred || seat; }
    if (route === '/api/side-windows') return { sides };
    if (route.startsWith('/api/side-windows?ids=')) { const ids = decodeURIComponent(route.slice('/api/side-windows?ids='.length)).split(','); return { sides: sides.filter(item => ids.includes(item.id)) }; }
    throw Error(route);
  } };
  return { store, client, calls, starts, settings, useOnboardingLogin, OnboardingBuild,
    async login() { const view = await mountHook(useOnboardingLogin); t.after(view.unmount); return view; },
    rejectSettings(value) { settingsError = value; }, unlocked() { lockedMouse = false; }, rejectLogin(error) { loginError = error; }, setProviders(value) { providers = value; },
    setSeat(value) { seat = value; }, side() { sides = [{ id: 'new-window' }]; }, fail(value) { fail = value; }, defer(value) { deferred = value; } };
}

test('saved Kiro window requires point consent and records OAuth rather than subscription or API key', async t => {
  const h = harness(t); h.setSeat({ workspace: 'companion', modelProvider: 'kiro', runner: 'acp' });
  h.setProviders([{ id: 'kiro', authTypes: ['oauth'], credential: 'kiro', loggedIn: true }]);
  const view = await h.login();
  await settled(() => view.current.open(h.client, 'kiro')); await settled(() => view.current.dialog.flow.next());
  assert.equal(h.store.read().step, 'model'); assert.equal(view.current.pendingResult.model.metered, true);
  assert.match(view.current.notice, /Kiro 账号的点数/); assert.doesNotMatch(view.current.notice, /API|订阅/);
  await settled(() => view.current.allowApi()); assert.equal(h.store.read().step, 'docs'); assert.equal(h.store.read().model.authType, 'oauth'); assert.equal(h.store.read().model.metered, true);
});
test('Kiro build omits saved wake files before its window capabilities are available', async t => {
  const h = harness(t); h.unlocked(); h.setSeat({ workspace: 'companion', modelProvider: 'kiro', runner: 'acp' });
  h.setProviders([{ id: 'kiro', authTypes: ['oauth'], credential: 'kiro', loggedIn: true }]);
  const model = { provider: 'kiro', authType: 'oauth', claudeAccountId: '', metered: true };
  h.store.save({ ...h.store.read(), step: 'build', model, wakeItems: [{ name: 'old', mode: 'file', path: '/remote/old' }], wakeStatus: 'pending' });
  const view = await h.login(); let result;
  await settled(async () => { result = await view.current.build(h.client, model, ''); }); assert.equal(result.id, 'new-window');
  assert.equal(Object.hasOwn(h.starts[0], 'wakeItems'), false); assert.equal(h.starts[0].provider, 'kiro'); assert.equal(h.starts[0].authType, 'oauth');
});
test('unmodified dialog starts at workspace and completion records actual target seat and account', async t => {
  const h = harness(t), view = await h.login();
  await settled(() => view.current.open(h.client, 'claude'));
  const { dialog } = view.current;
  assert.equal(dialog.flow.state.step, 0); assert.equal(dialog.flow.state.workspaceId, 'companion');
  await settled(() => dialog.flow.onCompleted('new-window'));
  assert.equal(h.store.read().mainWindowId, 'new-window'); assert.equal(h.store.read().model.claudeAccountId, 'actual-account');
  assert.equal(h.store.read().deviceId, 'remote'); assert.equal(h.store.read().step, 'docs');
});
test('onboarding preparation and completion exclude one another and failed preparation can retry', async t => {
  const h = harness(t), view = await h.login();
  const api = h.client.api, status = () => h.calls.filter(route => route === '/api/agents/status').length;
  h.client.api = (route, options) => route === '/api/workspaces' ? Promise.reject(Error('fixture offline')) : api(route, options);
  await settled(() => view.current.open(h.client, 'claude'));
  assert.match(view.current.notice, /读不到那台的工作区或窗口/); assert.equal(view.current.dialog, null);
  h.client.api = api;
  let concurrent;
  await settled(async () => {
    const { open } = view.current, preparing = open(h.client, 'claude');
    await open(h.client, 'claude'); concurrent = status(); await preparing;
  });
  assert.equal(concurrent, 2, 'one failed preparation and one retry');
  const { dialog } = view.current, before = h.calls.length;
  await settled(() => view.current.open(h.client, 'claude')); assert.equal(h.calls.length, before);
  let resolve; h.defer(new Promise(done => { resolve = done; }));
  await settled(() => dialog.flow.onCompleted('new-window'));
  assert.equal(view.current.dialog, null);
  const finishing = h.calls.length;
  await settled(() => view.current.open(h.client, 'claude')); assert.equal(h.calls.length, finishing);
  await settled(() => resolve({ workspace: 'companion', modelProvider: 'claude', claudeHomeExplicit: true, claudeHome: '/fixture/actual-account' }));
  assert.equal(h.store.read().mainWindowId, 'new-window'); assert.equal(view.current.pendingResult, null);
});

test('failed seat read retains window result for retry instead of creating another window', async t => {
  const h = harness(t), view = await h.login(); h.fail(true);
  await settled(() => view.current.open(h.client, 'claude')); await settled(() => view.current.dialog.flow.onCompleted('new-window'));
  assert.equal(h.store.read().step, 'model'); assert.ok(view.current.pendingResult);
  const before = h.calls.length; await settled(() => view.current.open(h.client, 'claude')); assert.equal(h.calls.length, before);
  h.fail(false); await settled(() => view.current.retry()); assert.equal(h.store.read().mainWindowId, 'new-window');
});
test('side window cannot become mainWindowId', async t => {
  const h = harness(t), view = await h.login(); h.side();
  await settled(() => view.current.open(h.client, 'claude')); await settled(() => view.current.dialog.flow.onCompleted('new-window'));
  assert.equal(h.store.read().mainWindowId, ''); assert.match(view.current.notice, /副窗/);
});
test('a changed selection rejects a late completion without overwriting progress', async t => {
  const h = harness(t), view = await h.login(); let resolve; h.defer(new Promise(done => { resolve = done; }));
  await settled(() => view.current.open(h.client, 'claude')); await settled(() => view.current.dialog.flow.onCompleted('new-window'));
  h.store.save({ ...h.store.read(), workspaceId: 'architect' });
  await settled(() => resolve({ workspace: 'companion', modelProvider: 'claude' }));
  assert.equal(h.store.read().workspaceId, 'architect'); assert.equal(h.store.read().mainWindowId, ''); assert.equal(view.current.pendingResult, null);
});
for (const [explicit, home, account] of [[false, '/fixture/home/.claude', ''], [true, '/fixture/accounts/actual-account', 'actual-account']]) {
  test(`real saved-window completion resolves Claude account explicit=${explicit}`, async t => {
    const h = harness(t), view = await h.login();
    h.setSeat({ workspace: 'companion', modelProvider: 'claude', claudeHome: home, claudeHomeExplicit: explicit });
    await settled(() => view.current.open(h.client, 'claude')); await settled(() => view.current.dialog.flow.next());
    assert.equal(h.store.read().step, 'docs'); assert.equal(h.store.read().model.claudeAccountId, account);
    assert.equal(h.store.read().model.authType, 'oauth'); assert.equal(h.store.read().mainWindowId, 'new-window');
  });
}
for (const loggedIn of [false, true]) {
  test(`saved API window ignores OAuth preselection and requires verified credentials and consent (loggedIn=${loggedIn})`, async t => {
    const h = harness(t), view = await h.login(); h.setSeat({ workspace: 'companion', modelProvider: 'openai', runner: 'pi' });
    const providers = ready => [{ id: 'claude', authTypes: ['oauth'], loggedIn: false }, { id: 'openai', authTypes: ['api_key'], loggedIn: ready, credential: 'key' }];
    h.setProviders(providers(loggedIn));
    await settled(() => view.current.open(h.client, 'claude')); const { flow } = view.current.dialog;
    assert.equal(flow.state.authType, 'oauth'); await settled(() => flow.next());
    assert.deepEqual(plain(h.starts), [{ workspaceId: 'companion' }]);
    assert.equal(h.store.read().step, 'model'); assert.equal(h.store.read().model, null);
    assert.ok(view.current.pendingResult);
    if (!loggedIn) {
      assert.equal(view.current.pendingResult.model, undefined);
      h.setProviders(providers(true)); await settled(() => view.current.retry());
    }
    assert.equal(view.current.pendingResult.model.authType, 'api_key');
    assert.equal(h.store.read().step, 'model', 'rereading never grants metered consent');
    await settled(() => view.current.allowApi());
    assert.equal(h.store.read().model.authType, 'api_key'); assert.equal(h.store.read().model.metered, true);
    assert.equal(h.store.read().mainWindowId, 'new-window'); assert.equal(h.store.read().step, 'docs');
    assert.equal(h.starts.length, 1, 'confirmation reuses the already-created window');
  });
}
test('API approval cannot authorize a different provider after the window configuration changes', async t => {
  const h = harness(t), view = await h.login(); h.setSeat({ workspace: 'companion', modelProvider: 'openai' });
  await settled(() => view.current.open(h.client, 'claude')); await settled(() => view.current.dialog.flow.next());
  h.setSeat({ workspace: 'companion', modelProvider: 'other-api' });
  h.setProviders([{ id: 'other-api', authTypes: ['api_key'], loggedIn: true, credential: 'key' }]);
  await settled(() => view.current.allowApi());
  assert.equal(h.store.read().step, 'model'); assert.equal(view.current.pendingResult.model.provider, 'other-api');
  await settled(() => view.current.allowApi()); assert.equal(h.store.read().model.provider, 'other-api');
});
test('step five keeps the original build pending until a failed seat read is explicitly retried', async t => {
  const h = harness(t), view = await h.login();
  const model = { provider: 'claude', authType: 'oauth', claudeAccountId: 'actual-account', metered: false };
  h.store.save({ ...h.store.read(), step: 'build', model }); h.fail(true);
  let settledBuild = false, built, second, first;
  await settled(() => { built = view.current.build(h.client, model, '').then(value => { settledBuild = true; return value; }); });
  assert.equal(h.starts.length, 1); assert.equal(settledBuild, false); assert.ok(view.current.pendingResult);
  assert.equal(h.store.read().step, 'build'); assert.equal(h.store.read().mainWindowId, '');
  await settled(async () => { second = await Promise.race([view.current.build(h.client, model, ''), idle().then(() => 'still waiting')]); });
  assert.equal(second, null, 'a second build returns at once instead of starting another'); assert.equal(h.starts.length, 1);
  h.fail(false); await settled(() => view.current.retry());
  await settled(async () => { first = await built; });
  assert.equal(first.id, 'new-window'); assert.equal(h.store.read().step, 'build'); assert.equal(h.starts.length, 1);
});
test('step five detects a mismatched existing model without adopting or creating a window', async t => {
  const h = harness(t), view = await h.login();
  const model = { provider: 'openai', authType: 'api_key', claudeAccountId: '', metered: true };
  h.store.save({ ...h.store.read(), step: 'build', model });
  let result; await settled(async () => { result = await view.current.confirm(h.client, 'new-window', model); });
  assert.equal(result.replace, true); assert.equal(h.store.read().model.provider, 'openai');
  assert.equal(h.store.read().mainWindowId, ''); assert.equal(h.starts.length, 0);
});

test('step five sends selected files on initial creation and records saved only after completion', async t => {
  const h = harness(t), view = await h.login(); h.unlocked();
  const model = { provider: 'claude', authType: 'oauth', claudeAccountId: 'actual-account', metered: false };
  const wakeItems = [{ name: 'first.md', mode: 'file', path: '/remote/first.md', maxBytes: 9000 }];
  h.store.save({ ...h.store.read(), step: 'build', model, wakeItems, wakeStatus: 'pending' });
  let result; await settled(async () => { result = await view.current.build(h.client, model, ''); });
  assert.equal(result.id, 'new-window');
  assert.deepEqual(plain(h.starts[0].wakeItems), wakeItems);
  assert.equal(h.store.read().wakeStatus, 'saved'); assert.equal(h.store.read().sessionRefresh, 'none');
  assert.equal(h.calls.some(route => route.endsWith('/settings')), false);
});

for (const compactKind of ['work', 'companion', 'work-companion']) test(`step five creates a main with ${compactKind} and confirms it via settings`, async t => {
  const h = harness(t), view = await h.login(); h.unlocked();
  const model = { provider: 'claude', authType: 'oauth', claudeAccountId: 'actual-account', metered: false };
  h.store.save({ ...h.store.read(), step: 'build', model, compactKind });
  let result; await settled(async () => { result = await view.current.build(h.client, model, ''); }); assert.equal(result.id, 'new-window');
  assert.equal(h.starts[0].compactKind, compactKind); assert.equal(h.store.read().compactKind, compactKind);
  assert.deepEqual(plain(h.settings), [{ compactKind }]);
});
test('existing main saves the selected handoff mode without a login or duplicated writes', async t => {
  const h = harness(t), view = await h.login();
  const model = { provider: 'claude', authType: 'oauth', claudeAccountId: 'actual-account', metered: false };
  h.store.save({ ...h.store.read(), step: 'build', model, compactKind: 'work-companion' });
  for (let i = 0; i < 2; i++) {
    let result; await settled(async () => { result = await view.current.confirm(h.client, 'new-window', model); });
    assert.equal(result.id, 'new-window');
  }
  assert.deepEqual(plain(h.settings), [{ compactKind: 'work-companion' }]); assert.equal(h.starts.length, 0);
});
test('handoff save failure keeps the existing window and chosen mode for retry', async t => {
  const h = harness(t), view = await h.login();
  const model = { provider: 'claude', authType: 'oauth', claudeAccountId: 'actual-account', metered: false };
  h.store.save({ ...h.store.read(), step: 'build', model, compactKind: 'work-companion' }); h.rejectSettings(true);
  await settled(() => view.current.confirm(h.client, 'new-window', model));
  assert.match(view.current.notice, /交接模式还没确认保存/); assert.ok(view.current.pendingResult); assert.equal(h.store.read().step, 'build');
  assert.equal(h.store.read().compactKind, 'work-companion'); assert.equal(h.starts.length, 0);
  h.rejectSettings(false); await settled(() => view.current.retry()); assert.equal(view.current.pendingResult, null); assert.equal(h.store.read().mainWindowId, 'new-window'); assert.equal(h.starts.length, 0);
});

function BuildStep({ useLogin, Build, store, probe, ...props }) {
  const [record, setRecord] = useState(store.read);
  useEffect(() => { const unsubscribe = store.subscribe(setRecord); setRecord(store.read()); return unsubscribe; }, [store]);
  const login = probe.login = useLogin();
  return React.createElement(Build, { key: `${props.device.id}:${record.workspaceId}`, ...props, record, login, save: store.save });
}

for (const compactKind of ['work', 'companion', 'work-companion']) for (const keep of [true, false]) {
  test(`build keeps the dialog choice ${compactKind} after failed login and main-agent keep=${keep}`, async t => {
    const h = harness(t);
    const workspaceId = compactKind === 'work-companion' ? 'architect' : 'my-buddy', initialMode = workspaceId === 'my-buddy' ? 'work-companion' : 'work';
    const model = { provider: 'claude', authType: 'oauth', claudeAccountId: '', metered: false };
    const device = { id: 'remote', name: '选中设备', kind: 'ssh', state: 'ready', capabilities: ['login'] };
    const starts = [], settings = [], mainWrites = [], ready = [];
    let main = '', mode = '', mainWorkspace = 'other';
    const client = { deviceId: device.id, device: () => device, revision: () => 0, async api(route, options = {}) {
      if (route === '/api/workspaces') return { workspaces: [{ id: workspaceId, companion: workspaceId === 'my-buddy', defaultCompactKind: initialMode, windows: main ? [main] : [] }, { id: 'other', companion: false, defaultCompactKind: 'work', windows: ['other-main'] }] };
      if (route === '/api/agents/status') return main ? { [main]: {} } : {};
      if (route === '/api/side-windows' || route.startsWith('/api/side-windows?ids=')) return { sides: [] };
      if (route === '/api/login/providers') return { providers: [{ id: 'claude', installed: true, loggedIn: true, credential: 'claude', authTypes: ['oauth'] }] };
      if (route === '/api/window-open-options') return { workspaces: [{ workspace: workspaceId, threads: [], sideWindows: [], canOpen: { main: { ok: true }, side: { ok: false } } }] };
      if (route === '/api/projects?archived=all') return [];
      if (route === '/api/login') { starts.push(options.body.compactKind); if (starts.length === 1) throw Error('暂时断连'); main = 'new-main'; mode = options.body.compactKind; return { loginId: 'fixture' }; }
      if (route === '/api/login/state') return { last: { type: 'login_completed', loginId: 'fixture', windowId: main } };
      if (route.endsWith('/docs')) return { baseSource: 'app', docs: {} };
      if (route.endsWith('/seat')) return { workspace: workspaceId, modelProvider: 'claude', claudeHomeExplicit: false, compactKind: mode, wakeItems: [], capabilities: { wakeItems: true } };
      if (route.endsWith('/settings')) { mode = options.body.compactKind; settings.push(mode); return { compactKind: mode }; }
      if (route === '/api/main-agent') { if (options.method === 'PUT') { mainWorkspace = options.body.workspace; mainWrites.push(mainWorkspace); } return { workspace: mainWorkspace, window: 'other-main', problem: null }; }
      throw Error(route);
    } };
    h.store.save({ ...h.store.read(), step: 'build', workspaceId, model });
    const probe = {};
    const view = await mount(React.createElement(BuildStep, { useLogin: h.useOnboardingLogin, Build: h.OnboardingBuild, store: h.store, probe, client, device, onReady: () => ready.push(true) }));
    t.after(view.unmount);
    await settled();
    await settled(() => button(view.container, '建立主窗').click());
    assert.deepEqual(starts, [initialMode]);
    const { flow } = probe.login.dialog;
    await settled(async () => { await flow.opening.load(); await flow.next(); await flow.next(); flow.chooseProvider('claude'); await flow.next(); });
    assert.equal(flow.state.step, 3);
    await settled(async () => { flow.setLaunch('compactKind', compactKind); await flow.start(); });
    assert.deepEqual(starts, [initialMode, compactKind]); assert.equal(mode, compactKind); assert.equal(h.store.read().compactKind, compactKind);
    assert.equal(view.container.querySelector('input[name="onboarding-compact-kind"]:checked').value, compactKind);
    const confirmation = view.container.querySelector('dialog[aria-labelledby="onboarding-main-agent"]');
    assert.ok(confirmation, 'main agent lives elsewhere, so building asks before changing it');
    const action = button(confirmation, keep ? '不换，继续' : '换成这个工作区');
    assert.ok(action); await settled(() => action.click());
    assert.equal(h.store.read().step, compactKind === 'work' ? 'guide' : 'vector'); assert.equal(h.store.read().compactKind, compactKind); assert.equal(mode, compactKind);
    assert.deepEqual(settings, [], 'the created window already has the last selection; continuing must not overwrite it');
    assert.deepEqual(mainWrites, keep ? [] : [workspaceId]); assert.deepEqual(ready, compactKind === 'work' ? [true] : []); assert.equal(starts.length, 2);
  });
}

test('step five returns wake validation failure to its file block without hanging or losing selection', async t => {
  const h = harness(t), view = await h.login(); h.unlocked();
  const model = { provider: 'claude', authType: 'oauth', claudeAccountId: 'actual-account', metered: false };
  const wakeItems = [{ name: 'bad.md', mode: 'file', path: '', maxBytes: 9000 }];
  h.store.save({ ...h.store.read(), step: 'build', model, wakeItems, wakeStatus: 'pending' });
  h.rejectLogin(Object.assign(Error('wakeItems[0].path must be a non-empty string'), { code: 'invalid_wake_items', status: 400 }));
  let result; await settled(async () => { result = await view.current.build(h.client, model, ''); });
  assert.match(result.wakeError, /第 1 项开窗文件的路径 不能为空/);
  assert.equal(view.current.dialog, null); assert.equal(h.store.read().wakeStatus, 'pending');
  assert.deepEqual(plain(h.store.read().wakeItems), wakeItems);
  assert.equal(h.store.read().mainWindowId, ''); assert.equal(h.calls.some(route => route.endsWith('/session/new')), false);
});
