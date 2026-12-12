import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';
import { readFileSync } from 'node:fs';
import { loginText } from '../src/login-text.js';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import LoginFlow from '../src/LoginFlow.js';
import { mounted } from './board-test-harness.mjs';
import { mountLoginImport } from './login-import-fixture.mjs';
import { createLoginTransport } from '../src/loginTransport.js';
const require = createRequire(import.meta.url);
const { buildSync } = require('esbuild');
const compiled = buildSync({ entryPoints: [fileURLToPath(new URL('../src/LoginDialog.jsx', import.meta.url))], bundle: true, platform: 'node', format: 'cjs', write: false, external: ['react', 'react-dom'], loader: { '.css': 'empty' } }).outputFiles[0].text;
const module = { exports: {} };
vm.runInNewContext(compiled, { module, exports: module.exports, require });
const LoginDialog = module.exports.default;
const workspaces = [
  { id: 'empty', displayName: 'Empty', windows: [] },
  { id: 'occupied', displayName: 'Occupied', windows: ['window-one'] },
  { id: 'locked', displayName: 'Frontend', lockedMouse: 'TestMouse', windows: [] },
  { id: 'locked-occupied', displayName: 'Frontend busy', lockedMouse: 'TestMouse', windows: ['locked-one'] },
  { id: 'carry', displayName: 'Carry', windows: ['carry-one', 'default-one'] },
];
const launchDefaults = { workDir: '', permissions: 'ask', extraArgs: [], model: '', effort: '' };
const providers = [
  { id: 'kimi-coding', name: 'Example', authTypes: ['api_key', 'oauth'], loggedIn: false, baseUrl: 'https://api.kimi.com/coding/v1', api: 'anthropic-messages' },
  { id: 'claude', name: 'Claude', authTypes: ['oauth'], loggedIn: true, installed: true },
  { id: 'openai-codex', name: 'OpenAI (ChatGPT Plus/Pro)', authTypes: ['oauth'], loggedIn: false },
  { id: 'deepseek', name: 'DeepSeek', authTypes: ['api_key'], loggedIn: false, baseUrl: 'https://api.deepseek.com', api: 'openai-completions' },
  { id: 'anthropic', name: 'Anthropic', authTypes: ['api_key'], loggedIn: false, baseUrl: 'https://api.anthropic.com', api: 'anthropic-messages' },
  { id: 'mousecrew-saved', name: 'Saved Relay', authTypes: ['api_key'], loggedIn: true, credential: 'key', custom: true, baseUrl: 'https://saved.example/v1', api: 'openai-completions' },
];
const flush = async () => { for (let i = 0; i < 16; i++) await Promise.resolve(); };
const deferred = () => { let resolve, reject; const promise = new Promise((a, b) => { resolve = a; reject = b; }); return { promise, resolve, reject }; };
const markup = flow => renderToStaticMarkup(React.createElement(LoginDialog, { workspaces, flow, onClose() {} }));
async function setup(overrides = {}, workspaceId = '', windowId = '', reloginWindowId = '') {
  let callback, serial = 0, id; const calls = [], completed = [], warnings = [];
  const gate = deferred(); let snapshot = { active: null, last: null, links: [] };
  const emit = event => {
    event = { loginId: id, ...event };
    if (event.type === 'login_notification') snapshot.active?.notifications.push(event.notification);
    if (event.type === 'login_prompt') snapshot.active?.prompts.push({ promptId: event.promptId, prompt: event.prompt });
    if (event.type === 'login_prompt_closed' && snapshot.active) snapshot.active.prompts = snapshot.active.prompts.filter(p => p.promptId !== event.promptId);
    if (['login_completed', 'login_cancelled', 'login_error'].includes(event.type)) snapshot = { active: null, last: event, links: [] };
    callback?.(event);
  };
  const device = { id: 'local', kind: 'local', state: 'ready', capabilities: overrides.capabilities || ['login', 'login-custom-providers'] };
  const client = { deviceId: 'local', device: () => device, revision: () => 0, subscribe: () => () => {}, connection: async () => ({}),
    bridge: { ...Object.fromEntries(['listLoginProviders', 'listLoginModels', 'startLogin', 'respondLoginPrompt', 'cancelPrompt', 'cancelLogin', 'onLoginEvent', 'openLoginLink'].map(name => [name, () => assert.fail(`old preload ${name}`)])),
      openDeviceLoginLink: async (...args) => { calls.push(['open', ...args]); return { ok: true }; }, pickLoginDirectory: overrides.pickLoginDirectory },
    async api(route, options = {}) {
      if (route === '/api/window-open-options') return { workspaces: workspaces.map(workspace => ({ workspace: workspace.id })) };
      if (route === '/api/login/providers' && !options.method) return { pi: { available: true }, providers: overrides.listLoginProviders ? await overrides.listLoginProviders() : providers };
      if (route.startsWith('/api/login/models?')) { const provider = new URLSearchParams(route.split('?')[1]).get('provider'); calls.push(['models', provider]); return { models: overrides.listLoginModels ? await overrides.listLoginModels(provider) : [{ id: 'one', name: 'First' }, { id: 'two', name: 'Second' }] }; }
      if (route === '/api/login/state') return structuredClone(snapshot);
      if (route === '/api/login/providers' && options.method === 'POST') {
        calls.push(['add-provider', options.body]);
        if (overrides.addProvider) return { provider: await overrides.addProvider(options.body) };
        return { provider: { id: 'mousecrew-new', authTypes: ['api_key'], loggedIn: false, credential: null, custom: true, ...options.body, models: undefined } };
      }
      if (route.startsWith('/api/login/providers/') && options.method === 'PUT') {
        const providerId = decodeURIComponent(route.split('/').at(-1)); calls.push(['update-provider', providerId, options.body]);
        return { provider: { id: providerId, authTypes: ['api_key'], loggedIn: true, credential: 'key', custom: true, ...options.body, models: undefined } };
      }
      if (route === '/api/login/models/probe') { calls.push(['probe-models', options.body]); return { models: overrides.probeModels ? await overrides.probeModels(options.body) : ['remote-one', 'remote-two'] }; }
      if (route === '/api/login/relogin') {
        id = `fixture-${++serial}`; snapshot = { active: { loginId: id, notifications: [], prompts: [] }, last: null, links: [] };
        calls.push(['relogin', options.body]);
        if (overrides.relogin) { const result = await overrides.relogin(options.body); emit({ type: 'login_completed', ...result }); }
        else gate.promise.then(result => emit({ type: 'login_completed', ...result }), () => { if (snapshot.active) emit({ type: 'login_error', message: 'Login failed: Error' }); });
        return { loginId: id };
      }
      if (route === '/api/login') {
        id = `fixture-${++serial}`; snapshot = { active: { loginId: id, notifications: [], prompts: [] }, last: null, links: [] };
        calls.push(['start', options.body]);
        if (overrides.startLogin) { const result = await overrides.startLogin(options.body); emit({ type: 'login_completed', ...result }); }
        else if (serial === 1) gate.promise.then(result => emit({ type: 'login_completed', ...result }), () => { if (snapshot.active) emit({ type: 'login_error', message: 'Login failed: Error' }); });
        return { loginId: id };
      }
      if (route.startsWith('/api/login/prompts/')) {
        const promptId = decodeURIComponent(route.split('/').at(-1)); calls.push(['answer', promptId, options.body.value]);
        if (overrides.answer) return overrides.answer(promptId, options.body.value);
        emit({ type: 'login_prompt_closed', promptId }); return { ok: true };
      }
      if (options.method === 'DELETE') { calls.push(['cancel']); emit({ type: 'login_cancelled' }); return { ok: true }; }
      assert.fail(route);
    },
  };
  const transport = createLoginTransport(client, options => { callback = options.onEvent; options.onEvent({ type: 'login_state', ...snapshot }); return { close() { callback = null; } }; });
  const flow = new LoginFlow({ client, transport, workspaces, sides: [{ id: 'held-one', workspace: 'occupied', side: { collected: true } }], workspaceId, windowId, windows: {
    'window-one': { displayName: 'Existing', runner: 'pi' },
    'held-one': { displayName: 'Held', runner: 'pi' },
    'locked-one': { displayName: 'TestMouse', runner: 'pi', launchReady: true, permissions: 'never', workDir: '/tmp/frontend', workDirOverride: '/tmp/frontend' },
    'carry-one': { displayName: 'Carry', runner: 'claude', claudeAccount: 'account-one', launchReady: true, permissions: 'never', workDir: '/tmp/frontend', workDirOverride: '/tmp/frontend' },
    'default-one': { displayName: 'Default', runner: 'claude', launchReady: true, permissions: 'never', workDir: '/tmp/frontend', workDirOverride: '/tmp/frontend' },
  }, reloginWindowId, onCompleted: id => completed.push(id), onWarning: warning => warnings.push(warning) });
  await flow.connect();
  return { flow, calls, completed, warnings, gate, emit };
}
async function chooseAccount(flow, provider = 'kimi-coding') {
  await flow.opening.pending;
  if (flow.state.step === 0) await flow.next();
  if (flow.state.step === 1) { flow.chooseConnection('account'); await flow.next(); }
  flow.chooseAccountProvider(provider); await flow.next();
}
async function authorize(flow, provider = 'kimi-coding') {
  flow.chooseWorkspace('empty'); await chooseAccount(flow, provider);
  if (provider !== 'claude') { assert.equal(flow.canNext(), true); flow.chooseModel('two'); }
}

const claudeAccounts = [
  { id: 'account-one', name: 'sample-one@example.test', loggedIn: true },
  { id: 'account-two', name: '合成组织 · 未登录', loggedIn: false },
];
const withClaudeAccounts = accounts => providers.map(provider => provider.id === 'claude' ? { ...provider, accounts } : provider);
async function claudeChoices(accounts) {
  const h = await setup({ listLoginProviders: async () => withClaudeAccounts(accounts) });
  await h.flow.chooseWorkspace('empty'); await h.flow.next(); h.flow.chooseConnection('account'); await h.flow.next(); h.flow.chooseAccountProvider('claude');
  return h;
}
const accountRows = flow => [...(markup(flow).match(/<section class="login-claude-accounts"[\s\S]*?<\/section>/)?.[0] || '').matchAll(/<button\b[^>]*>[\s\S]*?<\/button>/g)].map(match => match[0]);

for (const accounts of [undefined, null, {}, [], claudeAccounts]) test(`Claude account choices respect the advertised list: ${JSON.stringify(accounts)}`, async () => {
  const { flow } = await claudeChoices(accounts);
  const rows = accountRows(flow);
  assert.equal(rows.length, Array.isArray(accounts) ? accounts.length + 2 : 0);
  assert.equal(flow.state.claudeAccountId, '');
  if (rows.length) {
    assert.match(rows[0], /aria-pressed="true"/); assert.match(rows[0], /用这台已有的登录<small>已登录/);
    assert.equal(rows.filter(row => row.includes('aria-pressed="true"')).length, 1);
    assert.match(rows.at(-1), /用别的账号登录/); assert.match(rows.at(-1), /会打开浏览器登录，单独存一份，不影响这台已有的登录/);
    if (accounts.length) { assert.match(rows[1], /sample-one@example.test<small>已登录/); assert.match(rows[2], /合成组织 · 未登录<small>没登录/); }
  }
  flow.chooseAccountProvider('kimi-coding'); assert.deepEqual(accountRows(flow), []);
  flow.chooseAccountProvider('openai-codex'); assert.deepEqual(accountRows(flow), []);
  flow.chooseConnection('api'); assert.deepEqual(accountRows(flow), []);
  flow.dispose();
});

for (const windowId of ['', 'window-one']) for (const selected of ['', 'account-one', 'account-two', 'new']) test(`Claude ${selected || 'default'} payload for ${windowId || 'new window'} is exact`, async () => {
  const h = await setup({ listLoginProviders: async () => withClaudeAccounts(claudeAccounts) }, 'occupied', windowId);
  await chooseAccount(h.flow, 'claude'); h.flow.back(); h.flow.chooseClaudeAccount(selected); await h.flow.next();
  assert.equal(markup(h.flow).includes('已登录，继续即可连接这个窗口。'), ['', 'account-one'].includes(selected));
  await h.flow.start();
  assert.deepEqual(h.calls.find(call => call[0] === 'start')[1], {
    ...launchDefaults, workspaceId: 'occupied', ...(windowId ? { windowId } : { compactKind: 'work' }), provider: 'claude', authType: 'oauth', ...(selected ? { claudeAccountId: selected } : {}),
    ...(selected === 'new' ? { inheritClaudeSettings: true } : {}),
  });
  h.flow.chooseClaudeAccount('new'); assert.equal(h.flow.state.claudeAccountId, selected, 'busy selection cannot change');
  await h.flow.cancel(); h.flow.dispose();
});

test('Claude 沿用勾：新号默认勾上，已有号默认不勾，默认号没有勾', async () => {
  const h = await claudeChoices(claudeAccounts);
  const { flow } = h;
  assert.doesNotMatch(markup(flow), /沿用这台的设置|从默认号再拷一次设置/);
  flow.chooseClaudeAccount('new');
  assert.match(markup(flow), /沿用这台的设置/);
  assert.match(markup(flow), /<input type="checkbox" checked=""/);
  assert.equal(flow.state.claudeInherit, true);
  flow.chooseClaudeAccount('account-one');
  assert.match(markup(flow), /从默认号再拷一次设置/);
  assert.doesNotMatch(markup(flow), /checked=""/);
  assert.equal(flow.state.claudeInherit, false);
  flow.chooseClaudeAccount('new');
  flow.update({ claudeInherit: false });
  await flow.next(); await flow.start();
  assert.equal(h.calls.find(call => call[0] === 'start')[1].inheritClaudeSettings, undefined);
  flow.dispose();
});

test('已有号勾上「从默认号再拷一次设置」：请求里带继承', async () => {
  const h = await setup({ listLoginProviders: async () => withClaudeAccounts(claudeAccounts) }, 'occupied');
  await authorize(h.flow, 'claude');
  h.flow.chooseClaudeAccount('account-one');
  assert.equal(h.flow.state.claudeInherit, false, '已有号默认不勾');
  h.flow.update({ step: 3, claudeAccountId: 'account-one', claudeInherit: true });
  await h.flow.start();
  const payload = h.calls.find(call => call[0] === 'start')[1];
  assert.equal(payload.inheritClaudeSettings, true, '显式勾上就要提交');
  assert.equal(payload.claudeAccountId, 'account-one');
  h.flow.dispose();
});

test('勾只在选新号时跟着请求走：返回、改成默认号都不带', async () => {
  const h = await setup({ listLoginProviders: async () => withClaudeAccounts(claudeAccounts) }, 'occupied');
  await authorize(h.flow, 'claude');
  h.flow.chooseClaudeAccount('new');
  assert.equal(h.flow.state.claudeInherit, true);
  h.flow.back();
  assert.equal(h.flow.state.claudeInherit, false, '返回以后勾跟着清掉');
  assert.equal(h.flow.state.claudeAccountId, '');
  h.flow.update({ step: 3, claudeAccountId: '', claudeInherit: true });
  await h.flow.start();
  assert.equal(h.calls.find(call => call[0] === 'start')[1].inheritClaudeSettings, undefined, '默认号不带沿用');
  h.flow.dispose();
});

test('副窗排队 + 有没拷成的：一句里两件事都在', async () => {
  const h = await setup({ listLoginProviders: async () => withClaudeAccounts(claudeAccounts), startLogin: async () => ({ queued: true, thread: 'sample-thread', inheritWarning: 'settings.json：这个号自己改过，没盖' }) }, 'occupied');
  await authorize(h.flow, 'claude');
  h.flow.chooseClaudeAccount('new');
  await h.flow.next();
  await h.flow.start();
  await flush();
  assert.ok(h.warnings.length >= 1);
  for (const warning of h.warnings) { assert.match(warning, /这个号自己改过，没盖/); assert.match(warning, /排上队了/); }
  h.flow.dispose();
});

test('登录成功回话里带 inheritWarning：先走 onWarning，再收窗口', async () => {
  const h = await setup({ listLoginProviders: async () => withClaudeAccounts(claudeAccounts), startLogin: async () => ({ windowId: 'created', inheritWarning: 'settings.json：这个号自己改过，没盖' }) }, 'occupied');
  await authorize(h.flow, 'claude'); h.flow.back(); h.flow.chooseClaudeAccount('new'); await h.flow.next(); await h.flow.start(); await flush();
  assert.deepEqual(h.warnings, ['settings.json：这个号自己改过，没盖']);
  assert.deepEqual(h.completed, ['created']);
  h.flow.dispose();
});

test('Claude back and provider changes clear account selection before the next request', async () => {
  const h = await claudeChoices(claudeAccounts), { flow } = h;
  flow.chooseClaudeAccount('new'); await flow.next(); flow.back();
  assert.equal(flow.state.claudeAccountId, ''); assert.match(accountRows(flow)[0], /aria-pressed="true"/);
  flow.chooseClaudeAccount('account-two'); flow.chooseAccountProvider('kimi-coding');
  assert.equal(flow.state.claudeAccountId, ''); await flow.next(); await flow.start();
  assert.deepEqual(h.calls.find(call => call[0] === 'start')[1], { ...launchDefaults, compactKind: 'work', workspaceId: 'empty', provider: 'kimi-coding', authType: 'oauth', modelId: '' });
  await flow.cancel(); flow.back(); flow.chooseAccountProvider('claude'); assert.equal(flow.state.claudeAccountId, '');
  flow.chooseClaudeAccount('account-one'); flow.back(); assert.equal(flow.state.claudeAccountId, '');
  flow.dispose();
});

test('Claude default and selected status use refreshed providers without mutating their state', async () => {
  const { flow } = await claudeChoices(claudeAccounts);
  flow.mergeProvider({ id: 'claude', loggedIn: false }); assert.match(accountRows(flow)[0], /<small>没登录/);
  await flow.next(); assert.doesNotMatch(markup(flow), /已登录，继续即可连接这个窗口。/);
  flow.back(); flow.chooseClaudeAccount('account-one'); await flow.next(); assert.match(markup(flow), /已登录，继续即可连接这个窗口。/);
  assert.equal(flow.provider().loggedIn, false);
  flow.mergeProvider({ id: 'claude', accounts: claudeAccounts.map(account => ({ ...account, loggedIn: false })) });
  assert.doesNotMatch(markup(flow), /已登录，继续即可连接这个窗口。/); flow.dispose();
});

test('Claude completion refreshes the account list while the dialog remains mounted', async () => {
  let accounts = [], reads = 0;
  const h = await setup({ listLoginProviders: async () => { reads++; return withClaudeAccounts(accounts); } });
  await authorize(h.flow, 'claude'); h.flow.back(); h.flow.chooseClaudeAccount('new'); await h.flow.next(); await h.flow.start();
  accounts = claudeAccounts; h.gate.resolve({ windowId: 'created' }); await flush();
  assert.equal(reads, 2); assert.deepEqual(h.flow.provider().accounts, claudeAccounts);
  h.flow.back(); assert.equal(accountRows(h.flow).length, 4); h.flow.dispose();
});

test('expired Claude relogin targets only the original window and reuses login events', async () => {
  const h = await setup({}, '', '', 'window-one'); await flush();
  assert.deepEqual(h.calls.filter(call => ['start', 'relogin'].includes(call[0])), [['relogin', { windowId: 'window-one' }]]);
  assert.equal(h.calls.some(call => call[0] === 'start'), false);
  assert.equal(h.flow.state.busy, true); assert.match(markup(h.flow), /重新登录 Claude/);
  h.emit({ type: 'login_notification', notification: { type: 'device_code', userCode: 'RELOGIN-CODE', verificationUri: 'https://example.test/device' } });
  assert.match(markup(h.flow), /RELOGIN-CODE/);
  h.gate.resolve({ windowId: 'window-one' }); await flush();
  assert.deepEqual(h.completed, ['window-one']); h.flow.dispose();
});

for (const [workspaceId, windowId] of [['occupied', 'window-one'], ['locked-occupied', 'locked-one'], ['occupied', 'held-one']]) test(`direct replacement ${workspaceId}/${windowId} begins at connection choice and retains normal completion payload`, async () => {
  const h = await setup({}, workspaceId, windowId), flow = h.flow;
  assert.equal(flow.state.workspaceId, workspaceId); assert.equal(flow.state.windowId, windowId); assert.equal(flow.state.step, 1);
  assert.match(markup(flow), /选怎么连/); assert.doesNotMatch(markup(flow), /<h2[^>]*>选择工作区和窗口/);
  await chooseAccount(flow, 'claude'); await flow.next();
  const payload = h.calls.find(call => call[0] === 'start')[1]; assert.equal(payload.workspaceId, workspaceId); assert.equal(payload.windowId, windowId); assert.equal(payload.provider, 'claude');
  h.gate.resolve({ windowId }); await flush(); assert.deepEqual(h.completed, [windowId]); flow.dispose();
});
test('direct replacement does not create when its target is missing and still waits for launch settings', async () => {
  const missing = await setup({}, 'occupied', 'not-in-workspace');
  assert.equal(missing.flow.state.step, 0); assert.equal(missing.flow.state.workspaceId, ''); assert.equal(missing.flow.canNext(), false); assert.match(missing.flow.state.error, /已移走/); missing.flow.dispose();
  const h = await setup({}, 'occupied', 'window-one'), flow = h.flow;
  flow.setWindows({ 'window-one': { launchReady: false } }); flow.chooseConnection('account'); await flow.next(); flow.chooseAccountProvider('kimi-coding'); assert.equal(flow.canNext(), false);
  flow.setWindows({ 'window-one': { launchReady: true, model: 'saved-model', permissions: 'never' } }); await flow.next();
  assert.equal(flow.state.modelOverride, 'saved-model'); assert.equal(flow.state.permissions, 'never'); assert.equal(flow.state.step, 2); assert.equal(flow.canNext(), true);
  flow.setWorkspaces(workspaces.map(w => ({ ...w, windows: [] }))); assert.equal(flow.state.step, 0); assert.equal(flow.canNext(), false); assert.match(flow.state.error, /已移走/); flow.dispose();
});
test('direct replacement preserves the existing busy error instead of adding an entry block', async () => {
  const h = await setup({ startLogin: async () => { throw Object.assign(Error('window is busy'), { status: 409 }); } }, 'occupied', 'window-one');
  assert.equal(h.flow.state.step, 1); await chooseAccount(h.flow, 'claude'); await h.flow.next();
  assert.equal(h.calls.filter(call => call[0] === 'start').length, 1); assert.equal(h.flow.state.busy, false); assert.equal(h.flow.state.error, '未能完成登录，请重试。'); h.flow.dispose();
});

test('real workspaces offer four steps and account login forces oauth after window settings', async () => {
  const { flow, calls } = await setup();
  assert.match(markup(flow), /Empty/);
  flow.chooseWorkspace('empty'); assert.match(markup(flow), /aria-label="新窗口名字"/); assert.doesNotMatch(markup(flow), /在这个工作区再开一只鼠/);
  await flow.chooseWorkspace('occupied');
  await flow.next(); assert.match(markup(flow), /登录账号/); assert.match(markup(flow), /填 API/);
  flow.chooseConnection('account'); await flow.next(); const providerHtml = markup(flow);
  assert.ok(providerHtml.indexOf('>Claude<') < providerHtml.indexOf('>Kimi<'));
  assert.match(providerHtml, /已登录/); assert.doesNotMatch(providerHtml, /DeepSeek/);
  flow.chooseAccountProvider('kimi-coding'); await flow.next();
  assert.equal(flow.canNext(), true); flow.chooseModel('two');
  assert.doesNotMatch(markup(flow), /API 密钥/); assert.doesNotMatch(markup(flow), /登录方式/);
  const pending = flow.start(); await flush();
  assert.deepEqual(calls.at(-1), ['start', {
    ...launchDefaults, compactKind: 'work', workspaceId: 'occupied', provider: 'kimi-coding', authType: 'oauth', modelId: 'two',
  }]);
  await flow.cancel(); await pending; flow.dispose();
});

const openaiProvider = { id: 'openai', name: 'Upstream OpenAI name', authTypes: ['api_key', 'oauth'], loggedIn: true, authSource: 'stored', credential: 'oauth', baseUrl: 'https://api.openai.com/v1', api: 'openai-responses' };

test('new OpenAI login has distinct account/API names, canonical names and an explicit model example', async () => {
  const { flow } = await setup({ listLoginProviders: async () => [...providers, openaiProvider] });
  assert.deepEqual(flow.state.providers.slice(0, 4).map(p => [p.id, p.name]), [['claude', 'Claude'], ['openai-codex', 'Codex（旧登录）'], ['openai', 'OpenAI'], ['kimi-coding', 'Kimi']]);
  await flow.chooseWorkspace('empty'); await flow.next(); flow.chooseConnection('account'); await flow.next();
  let html = markup(flow);
  assert.match(html, />ChatGPT<small/); assert.match(html, />Codex（旧登录）<small/);
  assert.ok(html.indexOf('>Codex（旧登录）<') < html.indexOf('>ChatGPT<'));
  assert.doesNotMatch(html, />OpenAI<small|Upstream OpenAI name/);
  flow.chooseAccountProvider('openai'); await flow.next();
  assert.match(markup(flow), /placeholder="gpt-6-astra"/);
  assert.equal(flow.state.authType, 'oauth'); assert.equal(flow.state.modelOverride, '');
  flow.back(); flow.back(); flow.chooseConnection('api'); await flow.next();
  html = markup(flow); assert.match(html, />OpenAI<small/); assert.doesNotMatch(html, /ChatGPT|Codex（旧登录）/);
  flow.dispose();
});

for (const [name, lines] of [
  ['ChatGPT', ['已登录', 'OpenAI 正式开给第三方应用的登录，用的是你订阅里的额度。', '需要本机安装并登录 Codex，才能显示实时用量。']],
  ['Codex（旧登录）', ['登录后连接', '沿用 Codex 命令行的登录方式（老办法），用量会跟着回话自动显示。']],
  ['Kimi', ['登录后连接']],
  ['Claude', ['已登录']],
]) test(`account choice ${name} keeps its status first and only its own explanation below`, async () => {
  const { flow } = await setup({ listLoginProviders: async () => [...providers, openaiProvider] });
  await flow.chooseWorkspace('empty'); await flow.next(); flow.chooseConnection('account'); await flow.next();
  const row = [...markup(flow).matchAll(/<button\b[^>]*\bclass="(?:[^"]*\s)?login-option(?:\s[^"]*)?"[^>]*>([\s\S]*?)<\/button>/g)]
    .find(match => match[1].startsWith(`<span>${name}<small>`))?.[1];
  assert.ok(row, `${name} account choice is present`);
  assert.deepEqual([...row.matchAll(/<small>([\s\S]*?)<\/small>/g)].map(match => match[1]), lines);
  flow.dispose();
});

test('OpenAI API choice has only its key status and none of the subscription explanations', async () => {
  const { flow } = await setup({ listLoginProviders: async () => [...providers, { ...openaiProvider, credential: 'key' }] });
  await flow.chooseWorkspace('empty'); await flow.next(); flow.chooseConnection('api'); await flow.next();
  const html = markup(flow);
  const row = [...html.matchAll(/<button\b[^>]*\bclass="(?:[^"]*\s)?login-option(?:\s[^"]*)?"[^>]*>([\s\S]*?)<\/button>/g)]
    .find(match => match[1].startsWith('<span>OpenAI<small>'))?.[1];
  assert.ok(row, 'OpenAI API choice is present');
  assert.deepEqual([...row.matchAll(/<small>([\s\S]*?)<\/small>/g)].map(match => match[1]), ['已登录']);
  assert.doesNotMatch(html, /第三方应用的登录|安装并登录 Codex|沿用 Codex 命令行/);
  flow.dispose();
});

for (const credential of ['key', 'oauth']) for (const method of ['account', 'api']) {
  test(`openai stored ${credential} in ${method} only claims the matching login`, async () => {
    const { flow } = await setup({ listLoginProviders: async () => [{ ...openaiProvider, credential }] });
    const matches = credential === (method === 'account' ? 'oauth' : 'key');
    await flow.chooseWorkspace('empty'); await flow.next(); flow.chooseConnection(method); await flow.next();
    assert.equal(markup(flow).includes('<small>已登录</small>'), matches);
    if (method === 'account') { flow.chooseAccountProvider('openai'); await flow.next(); }
    else {
      await flow.api.openProvider('openai', 'preset');
      assert.equal(markup(flow).includes('已存钥匙不会回填；保存时请重新填写'), credential === 'key');
      flow.completeApiConnection(flow.state.providers[0], 'one');
    }
    assert.equal(markup(flow).includes('已登录，继续即可连接这个窗口。'), matches);
    assert.equal(flow.state.providers[0].credential, credential);
    assert.equal(flow.state.providers[0].loggedIn, true, 'presentation must not change backend status');
    flow.dispose();
  });
}

test('legacy Codex oauth still shows already logged in', async () => {
  const { flow } = await setup({ listLoginProviders: async () => [{ ...providers[2], loggedIn: true, credential: 'oauth' }] });
  await authorize(flow, 'openai-codex');
  assert.match(markup(flow), /已登录，继续即可连接这个窗口。/);
  flow.dispose();
});

test('new OpenAI browser instructions and redirect prompt render in Chinese without changing the URL', async () => {
  const { flow, emit } = await setup({ listLoginProviders: async () => [openaiProvider] });
  await authorize(flow, 'openai'); const pending = flow.start(); await flush();
  emit({ type: 'login_notification', notification: { type: 'auth_url', url: 'https://example.test/new-login', instructions: 'Complete sign-in in your browser. If the callback does not complete, paste the final redirect URL here.' } });
  emit({ type: 'login_prompt', promptId: 'new-door-code', prompt: { type: 'manual_code', message: 'Complete login in your browser, or paste the final redirect URL here:', placeholder: 'http://localhost:1455/auth/callback' } });
  const html = markup(flow);
  assert.match(html, /请在浏览器中完成登录。如果没有自动完成回调，请在这里粘贴最终的回调地址。/);
  assert.match(html, /请在浏览器中完成登录，或在这里粘贴最终的回调地址：/);
  assert.doesNotMatch(html, /Complete sign-in|Complete login/);
  assert.match(html, /https:\/\/example.test\/new-login/); assert.match(html, /placeholder="http:\/\/localhost:1455\/auth\/callback"/);
  await flow.cancel(); await pending; flow.dispose();
});

test('a locked workspace creates its mouse in one step without login configuration', async () => {
  let providerRead = false;
  const h = await setup({ listLoginProviders: async () => { providerRead = true; throw new Error('unused'); } }, 'locked');
  assert.equal(providerRead, false);
  const html = markup(h.flow);
  assert.match(html, /创建TestMouse/);
  assert.match(html, /按工作区保存的配置直接创建/);
  assert.doesNotMatch(html, /登录|连接你的账号|服务商|命令设置|授权账号|新窗口名字|选择模型/);
  const pending = h.flow.next();
  await flush();
  assert.deepEqual(h.calls.at(-1), ['start', { workspaceId: 'locked' }]);
  h.gate.resolve({ ok: true, workspaceId: 'locked', windowId: 'locked-window' });
  await pending;
  assert.deepEqual(h.completed, ['locked-window']);
  h.flow.dispose();

  const occupied = await setup();
  occupied.flow.chooseWorkspace('locked-occupied');
  assert.equal(occupied.flow.canNext(), true);
  assert.match(markup(occupied.flow), /给TestMouse更换模型/);
  occupied.flow.dispose();
});

test('an occupied locked workspace replaces its brain through the existing login path', async () => {
  let providerReads = 0;
  const h = await setup({ listLoginProviders: async () => { providerReads++; return providers; } }, 'locked-occupied');
  assert.equal(providerReads, 1);
  assert.equal(h.flow.canNext(), true);
  assert.match(markup(h.flow), /人格不变|更换模型/);
  await h.flow.next();
  assert.equal(h.flow.state.windowId, 'locked-one');
  assert.equal(h.flow.state.step, 1);
  await chooseAccount(h.flow, 'kimi-coding'); h.flow.chooseModel('two');
  assert.equal(h.flow.state.step, 3);
  const launchHtml = markup(h.flow);
  assert.doesNotMatch(launchHtml, /工作目录|权限模式/);
  assert.match(launchHtml, /推理档位|额外参数/);
  assert.match(markup(h.flow), /将更换 TestMouse 的模型|更换模型/);
  const pending = h.flow.start(); await flush();
  assert.deepEqual(h.calls.at(-1), ['start', {
    ...launchDefaults, permissions: 'never', workDir: '/tmp/frontend',
    workspaceId: 'locked-occupied', windowId: 'locked-one',
    provider: 'kimi-coding', authType: 'oauth', modelId: 'two',
  }]);
  h.gate.resolve({ ok: true, workspaceId: 'locked-occupied', windowId: 'locked-one' });
  await pending;
  assert.deepEqual(h.completed, ['locked-one']);
  h.flow.dispose();
});

test('a locked workspace becoming occupied while open loads providers for brain replacement', async () => {
  let providerReads = 0;
  const h = await setup({ listLoginProviders: async () => { providerReads++; return providers; } }, 'locked');
  assert.equal(providerReads, 0);
  h.flow.setWindows({ ...h.flow.state.windows,
    'locked-late': { displayName: 'TestMouse', runner: 'pi', launchReady: true },
  });
  h.flow.setWorkspaces(h.flow.state.workspaces.map(workspace => (
    workspace.id === 'locked' ? { ...workspace, windows: ['locked-late'] } : workspace
  )));
  await flush();
  assert.equal(providerReads, 1);
  assert.equal(h.flow.canNext(), true);
  await h.flow.next();
  assert.equal(h.flow.state.windowId, 'locked-late');
  assert.equal(h.flow.state.step, 1);
  assert.deepEqual(h.flow.state.providers.map(provider => provider.id), ['claude', 'openai-codex', 'kimi-coding', 'deepseek', 'anthropic', 'mousecrew-saved']);
  assert.equal(h.flow.canNext(), false);
  h.flow.chooseConnection('account');
  assert.equal(h.flow.canNext(), true);
  h.flow.dispose();
});

test('switching between locked and regular workspaces restores and reuses provider choices', async () => {
  let providerReads = 0;
  const fromLocked = await setup({ listLoginProviders: async () => { providerReads++; return providers; } }, 'locked');
  assert.equal(providerReads, 0);
  fromLocked.flow.chooseWorkspace('empty'); await flush();
  assert.equal(providerReads, 1);
  await fromLocked.flow.next();
  assert.equal(fromLocked.flow.state.step, 1);
  assert.deepEqual(fromLocked.flow.state.providers.map(provider => provider.id), ['claude', 'openai-codex', 'kimi-coding', 'deepseek', 'anthropic', 'mousecrew-saved']);
  fromLocked.flow.chooseConnection('account');
  assert.equal(fromLocked.flow.canNext(), true);
  fromLocked.flow.dispose();

  providerReads = 0;
  const fromRegular = await setup({ listLoginProviders: async () => { providerReads++; return providers; } }, 'empty');
  assert.equal(providerReads, 1);
  fromRegular.flow.chooseWorkspace('locked');
  assert.equal(fromRegular.flow.canNext(), true);
  fromRegular.flow.chooseWorkspace('empty'); await flush();
  assert.equal(providerReads, 1);
  await fromRegular.flow.next();
  assert.equal(fromRegular.flow.state.step, 1);
  fromRegular.flow.chooseConnection('account');
  assert.equal(fromRegular.flow.canNext(), true);
  fromRegular.flow.dispose();
});

for (const notification of [
  { type: 'auth_url', url: 'https://example.test/login', instructions: 'Sign in here' },
  { type: 'device_code', userCode: 'TEST-CODE', verificationUri: 'https://example.test/device' },
  { type: 'info', message: 'Information message' },
  { type: 'progress', message: 'Progress message' },
]) test(`renders ${notification.type} from the actual event subscription`, async () => {
  const { flow, emit } = await setup(); await authorize(flow); const pending = flow.start(); await flush();
  emit({ type: 'login_notification', notification });
  const html = markup(flow);
  if (notification.type === 'auth_url') { assert.match(html, /浏览器没有打开？点这里继续/); assert.match(html, /https:\/\/example.test\/login/); }
  else if (notification.type === 'device_code') { assert.match(html, /TEST-CODE/); assert.match(html, /复制验证码/); assert.match(html, /打开验证页面/); }
  else assert.ok(html.includes(notification.message));
  await flow.cancel(); await pending; flow.dispose();
});

for (const type of ['text', 'secret', 'select', 'manual_code']) test(`${type} prompt renders and closes only for its matching event`, async () => {
  const { flow, emit, calls } = await setup(); await authorize(flow); const pending = flow.start(); await flush();
  emit({ type: 'login_prompt', promptId: 'p1', prompt: { type, message: 'Answer here', options: [{ id: 'a', label: 'Option A' }] } });
  const html = markup(flow);
  assert.match(html, /Answer here/);
  assert.match(html, type === 'select' ? /Option A/ : new RegExp(`type="${type === 'secret' ? 'password' : 'text'}"`));
  emit({ type: 'login_prompt_closed', promptId: 'older' }); assert.ok(flow.state.prompt);
  await flow.respond('p1', 'synthetic-answer');
  assert.deepEqual(calls.at(-1), ['answer', 'p1', 'synthetic-answer']);
  assert.equal(flow.state.prompt, null); assert.doesNotMatch(markup(flow), /Answer here|synthetic-answer/);
  assert.equal(JSON.stringify(flow.state).includes('synthetic-answer'), false);
  await flow.cancel(); await pending; flow.dispose();
});

test('failed login answer keeps the original input and only an accepted retry clears it', async t => {
  const first = deferred(); let attempts = 0;
  const { flow, emit, calls } = await setup({ answer: () => ++attempts === 1 ? first.promise : { ok: true } });
  t.after(() => flow.dispose());
  await authorize(flow); await flow.start();
  emit({ type: 'login_prompt', promptId: 'p1', prompt: { type: 'secret', message: 'Answer here' } });
  const dialog = mountLoginImport('LoginDialog.jsx', { workspaces, flow, onClose() {} }); t.after(dialog.close);
  const entry = dialog.nodes(dialog.render()).find(node => node.type?.name === 'LoginPrompt');
  assert.ok(entry);
  const h = mounted('LoginPrompt.jsx', entry.props); t.after(h.close);
  const input = () => h.node(node => node.props.id === 'login-answer');
  input().props.onChange({ target: { value: 'synthetic-answer' } });
  const submit = h.all('form')[0].props.onSubmit, event = { preventDefault() {} };
  const pending = submit(event); await submit(event);
  assert.equal(calls.filter(([kind]) => kind === 'answer').length, 1);
  first.reject(Error('temporary failure')); await pending;
  assert.match(flow.state.error, /./);
  assert.equal(input().props.value, 'synthetic-answer');
  await h.all('form')[0].props.onSubmit(event);
  assert.deepEqual(calls.filter(([kind]) => kind === 'answer'), [['answer', 'p1', 'synthetic-answer'], ['answer', 'p1', 'synthetic-answer']]);
  assert.equal(input().props.value, '');
});

test('already configured completion during start navigates once and Claude visits launch configuration without fetching models', async () => {
  let h;
  h = await setup({ startLogin: async args => {
    assert.deepEqual(args, { ...launchDefaults, compactKind: 'work', workspaceId: 'empty', provider: 'claude', authType: 'oauth' });
    const result = { type: 'login_completed', ok: true, workspaceId: args.workspaceId, windowId: 'new-window', provider: args.provider };
    h.emit(result); return result;
  } });
  await authorize(h.flow, 'claude'); assert.equal(h.flow.state.step, 3);
  assert.equal(h.calls.some(c => c[0] === 'models'), false);
  await h.flow.start(); assert.deepEqual(h.completed, ['new-window']); h.flow.dispose();
});

test('missing Claude installation offers the API link and blocks advancing', async () => {
  const { flow } = await setup({ listLoginProviders: async () => [{ ...providers[1], installed: false, loggedIn: false, installUrl: 'https://example.test/setup' }] });
  await flow.chooseWorkspace('empty'); await flow.next(); flow.chooseConnection('account'); await flow.next(); flow.chooseAccountProvider('claude');
  assert.equal(flow.canNext(), false); await flow.next(); assert.equal(flow.state.step, 2);
  assert.match(markup(flow), /安装说明/); assert.match(markup(flow), /https:\/\/example.test\/setup/); flow.dispose();
});

test('cancel settles from the matching backend event, then a new dialog can start without stale events', async () => {
  const { flow, emit, completed } = await setup(); await authorize(flow); const pending = flow.start(); await flush();
  emit({ type: 'login_prompt', promptId: 'p', prompt: { type: 'secret', message: 'Secret' } });
  assert.equal(await flow.cancel(), false); await pending;
  assert.equal(flow.state.busy, false); assert.equal(flow.state.prompt, null); assert.deepEqual(completed, []);
  flow.dispose(); emit({ type: 'login_completed', ok: true, windowId: 'new-window' }); assert.deepEqual(completed, []);
  const reopened = await setup(); await authorize(reopened.flow); assert.equal(reopened.flow.canNext(), true); reopened.flow.dispose();
});

test('service error uses its safe message and never echoes rejected IPC/provider details', async () => {
  const { flow, emit, gate } = await setup(); await authorize(flow); const pending = flow.start(); await flush();
  emit({ type: 'login_error', message: 'Login failed: Error' }); gate.reject(new Error('private-provider-detail'));
  await pending; assert.match(markup(flow), /登录失败： Error/); assert.doesNotMatch(markup(flow), /private-provider-detail/); flow.dispose();
});

test('model results from an abandoned provider do not overwrite the new selection', async () => {
  const gate = deferred(); const { flow } = await setup({ listLoginModels: () => gate.promise });
  await flow.chooseWorkspace('empty'); await flow.next(); flow.chooseConnection('account'); await flow.next(); flow.chooseAccountProvider('kimi-coding'); const waiting = flow.next();
  flow.chooseAccountProvider('claude'); gate.resolve([{ id: 'old' }]); await waiting;
  assert.equal(flow.state.provider, 'claude'); assert.deepEqual(flow.state.models, []); assert.equal(flow.state.loading, false); flow.dispose();
});

test('typed secret stays in password input state, never DOM text, and clears on the accepted receipt', async t => {
  const gate = deferred(), calls = [];
  const h = mounted('LoginPrompt.jsx', { prompt: { id: 'secret', type: 'secret', message: 'Enter Kimi API key' },
    onRespond: (...args) => { calls.push(args); return gate.promise; } }); t.after(h.close);
  const input = () => h.all('input')[0];
  input().props.onChange({ target: { value: 'private-key-example' } });
  assert.equal(h.all('label')[0].props.children, '请输入 Kimi API 密钥');
  assert.equal(input().props.type, 'password');
  assert.equal(input().props.autoComplete, 'off');
  const html = renderToStaticMarkup(h.render()); assert.doesNotMatch(html.replace(/<[^>]*>/g, ''), /private-key-example/);
  const pending = h.all('form')[0].props.onSubmit({ preventDefault() {} });
  assert.deepEqual(calls, [['secret', 'private-key-example']]);
  assert.equal(input().props.value, 'private-key-example'); assert.equal(input().props.disabled, true);
  gate.resolve(true); await pending;
  assert.equal(input().props.value, '');
});

test('progress does not hide a device code or authorization link still needed by the user', async () => {
  const { flow, emit } = await setup(); await authorize(flow); const pending = flow.start(); await flush();
  emit({ type: 'login_notification', notification: { type: 'device_code', userCode: 'TEST-CODE', verificationUri: 'https://example.test/device' } });
  emit({ type: 'login_notification', notification: { type: 'progress', message: 'Still waiting' } });
  assert.match(markup(flow), /TEST-CODE/); assert.match(markup(flow), /Still waiting/);
  await flow.cancel(); await pending; flow.dispose();
});

test('new login uses the chosen workspace and optional trimmed name; existing target carries only windowId', async () => {
  const h = await setup(); h.flow.chooseWorkspace('occupied'); h.flow.setDisplayName('  Fresh  ');
  await chooseAccount(h.flow, 'claude');
  const pending = h.flow.start(); await flush();
  assert.deepEqual(h.calls.at(-1), ['start', { ...launchDefaults, compactKind: 'work', workspaceId: 'occupied', displayName: 'Fresh', provider: 'claude', authType: 'oauth' }]);
  await h.flow.cancel(); await pending; h.flow.dispose();
  const old = await setup(); old.flow.chooseWorkspace('occupied'); old.flow.chooseWindow('window-one');
  assert.match(markup(old.flow), /更换运行器.*会清掉当前会话/);
  await chooseAccount(old.flow, 'claude');
  const running = old.flow.start(); await flush();
  assert.deepEqual(old.calls.at(-1), ['start', { ...launchDefaults, workspaceId: 'occupied', windowId: 'window-one', provider: 'claude', authType: 'oauth' }]);
  await old.flow.cancel(); await running; old.flow.dispose();
});

test('removed replacement target forces a new choice instead of silently creating a window', async () => {
  const h = await setup(); h.flow.chooseWorkspace('occupied'); h.flow.chooseWindow('window-one');
  h.flow.setWorkspaces([{ id: 'occupied', displayName: 'Occupied', windows: [] }]);
  assert.equal(h.flow.canNext(), false); assert.equal(h.flow.state.step, 0);
  assert.match(h.flow.state.error, /已移走/); h.flow.dispose();
});

test('launch fields restore on selection, survive polling and model changes, and reset for a new window', async () => {
  const { flow } = await setup();
  flow.setWindows({ 'window-one': { runner: 'claude', model: 'sonnet[1m]', workDir: '/tmp/custom work', workDirOverride: '/tmp/custom work', permissions: 'never', effort: 'high', extraArgs: ['--max-turns', '4'] } });
  flow.chooseWorkspace('occupied'); flow.chooseWindow('window-one');
  await chooseAccount(flow, 'claude');
  assert.equal(flow.state.step, 3); assert.match(markup(flow), /工作目录/);
  assert.match(flow.preview(), /sonnet\[1m\]/); assert.match(flow.preview(), /--max-turns 4/);
  flow.setLaunch('workDir', '/tmp/edited'); flow.setWindows({ 'window-one': { workDir: '/tmp/stale', workDirOverride: '/tmp/stale' } });
  assert.equal(flow.state.workDir, '/tmp/edited');
  flow.back(); flow.chooseAccountProvider('kimi-coding'); await flow.next(); flow.chooseModel('two');
  assert.equal(flow.state.effort, 'high'); assert.equal(flow.state.permissions, 'never');
  flow.setLaunch('extraArgs', '--mode rpc'); assert.equal(flow.canNext(), false); assert.match(markup(flow), /由应用管理/);
  flow.setLaunch('extraArgs', ''); assert.match(markup(flow), /工作目录/);
  flow.chooseWindow(''); assert.deepEqual(flow.launchInput(), { ...launchDefaults, provider: 'kimi-coding', extraArgs: '' }); flow.dispose();
});

for (const workDirOverride of ['', '/tmp/custom']) test(`launch directory preserves override ${workDirOverride || 'inheritance'} without persisting the effective path`, async () => {
  const { flow, calls, gate } = await setup();
  flow.setWorkspaces(workspaces.map(workspace => ({ ...workspace, workDir: '/tmp/default-desk' })));
  flow.setWindows({ 'window-one': { runner: 'claude', launchReady: true, workDir: workDirOverride || '/tmp/default-desk', workDirOverride } });
  flow.chooseWorkspace('occupied'); flow.chooseWindow('window-one');
  await chooseAccount(flow, 'claude');
  assert.equal(flow.state.workDir, workDirOverride);
  const input = markup(flow).match(/<input[^>]*placeholder="\/tmp\/default-desk"[^>]*>/)?.[0];
  assert.ok(input); assert.ok(input.includes(`value="${workDirOverride}"`));
  const pending = flow.start(); await flush();
  assert.equal(calls.at(-1)[1].workDir, workDirOverride);
  gate.resolve({ ok: true, windowId: 'window-one' }); await pending; flow.dispose();
});

test('replacement waits for saved launch settings before letting an empty draft overwrite them', async () => {
  const { flow } = await setup();
  flow.setWindows({ 'window-one': { displayName: 'Existing', launchReady: false } });
  flow.chooseWorkspace('occupied'); flow.chooseWindow('window-one');
  assert.equal(flow.canNext(), false); assert.match(markup(flow), /正在读取窗口设置/);
  flow.setWindows({ 'window-one': { launchReady: true, workDir: '/tmp/restored', workDirOverride: '/tmp/restored', extraArgs: ['--max-turns', '4'], permissions: 'never' } });
  assert.equal(flow.canNext(), true); assert.equal(flow.state.workDir, '/tmp/restored');
  flow.setLaunch('workDir', '/tmp/draft');
  flow.setWindows({ 'window-one': { launchReady: true, workDir: '/tmp/old', workDirOverride: '/tmp/old' } });
  assert.equal(flow.state.workDir, '/tmp/draft'); flow.dispose();
});

test('provider choices keep canonical names and split oauth from the four API blocks', async () => {
  const { flow } = await setup();
  assert.deepEqual(flow.state.providers.map(p => [p.id, p.name]), [
    ['claude', 'Claude'], ['openai-codex', 'Codex（旧登录）'], ['kimi-coding', 'Kimi'], ['deepseek', 'DeepSeek'], ['anthropic', 'Anthropic'], ['mousecrew-saved', 'Saved Relay'],
  ]);
  await flow.chooseWorkspace('empty'); await flow.next(); flow.chooseConnection('account'); await flow.next();
  assert.match(markup(flow), />Claude<|>Kimi</); assert.doesNotMatch(markup(flow), /DeepSeek|Anthropic|Saved Relay/);
  flow.back(); assert.match(markup(flow), /用本机的 magpie 自动拉取模型，或手动填写 API 设置和 key。/); flow.chooseConnection('api'); await flow.next(); const html = markup(flow);
  assert.match(html, /Claude API|Anthropic 官方|Claude 中转站|自定义|我加的|预设|DeepSeek|Saved Relay/);
  assert.equal((html.match(/Anthropic 官方/g) || []).length, 1); assert.doesNotMatch(html, />Anthropic<small/);
  flow.dispose();
  const missing = await setup({ listLoginProviders: async () => [providers[2]] });
  assert.deepEqual(missing.flow.state.providers.map(p => p.id), ['openai-codex']);
  missing.flow.dispose();
});

const magpieModels = JSON.parse(readFileSync(new URL('./fixtures/magpie-models.json', import.meta.url), 'utf8')).models;
const magpieProvider = { ...providers[5], id: 'local-magpie', name: 'magpie', magpie: true, credential: null };
for (const swap of [false, true]) test(`magpie chooses a supplier and model before ${swap ? 'replacing' : 'creating'} a window`, async () => {
  const h = await setup({ listLoginProviders: async () => [...providers, magpieProvider], listLoginModels: async id => id === magpieProvider.id ? magpieModels : [{ id: 'ordinary-first' }] });
  const { flow, calls } = h;
  await flow.chooseWorkspace(swap ? 'occupied' : 'empty'); if (swap) flow.chooseWindow('window-one');
  await flow.next(); assert.match(markup(flow), /用本机的 magpie 自动拉取模型，或手动填写 API 设置和 key。/); flow.chooseConnection('api'); await flow.next();
  const choices = markup(flow).match(/<article\b[^>]*>.*?<\/article>/g)?.find(article => article.includes('<strong>magpie</strong>'));
  assert.ok(choices); assert.match(choices, /使用本机 magpie/); assert.doesNotMatch(choices, /没存钥匙|改设置/);
  assert.match(markup(flow), /Saved Relay.*改设置/s);
  await flow.api.direct('local-magpie');
  assert.equal(flow.state.step, 2, 'reading magpie models must not skip the selection');
  assert.equal(flow.state.apiModels.length, 116);
  assert.equal(flow.state.apiDraft.supplier, magpieModels[0].supplier);
  assert.equal(flow.state.apiDraft.model, magpieModels[0].id);
  assert.match(markup(flow), /自动路由/); assert.doesNotMatch(markup(flow), /routing group/);
  flow.api.set('supplier', 'devin');
  const devin = magpieModels.filter(item => item.supplier === 'devin');
  assert.equal(flow.state.apiDraft.model, devin[0].id);
  const html = markup(flow), selected = devin.at(-1);
  assert.ok(html.includes(devin[0].name)); assert.equal(html.includes('value="' + magpieModels[0].id + '"'), false);
  flow.api.chooseModel(selected.id); await flow.api.save('');
  assert.equal(flow.state.step, 3); assert.equal(flow.state.model, selected.id);
  const pending = flow.start(); await flush();
  const request = calls.filter(call => call[0] === 'start').at(-1)[1];
  assert.equal(request.provider, 'local-magpie'); assert.equal(request.modelId, selected.id);
  assert.equal(request.windowId, swap ? 'window-one' : undefined);
  h.gate.resolve({ ok: true, windowId: swap ? 'window-one' : 'created-window' }); await pending;
  flow.dispose();
});

test('magpie re-reads on entry, falls back to supplier ids, and ordinary direct use stays unchanged', async () => {
  let reads = 0;
  const h = await setup({ listLoginProviders: async () => [...providers, magpieProvider], listLoginModels: async id => {
    if (id !== 'local-magpie') return [{ id: 'ordinary-first' }, { id: 'ordinary-second' }];
    reads++; return magpieModels.map(item => ({ ...item, supplierName: null }));
  } });
  const { flow } = h;
  await flow.chooseWorkspace('empty'); await flow.next(); flow.chooseConnection('api'); await flow.next();
  await flow.api.direct('mousecrew-saved'); assert.equal(flow.state.step, 3); assert.equal(flow.state.model, 'ordinary-first');
  flow.back(); await flow.api.direct('local-magpie');
  assert.match(markup(flow), />devin<|>codex</); assert.match(markup(flow), />自动路由</);
  flow.back(); await flow.api.direct('local-magpie'); assert.equal(reads, 2);
  flow.dispose();
});

test('preset models are a locked pi list and an arbitrary model cannot reach key testing', async () => {
  const h = await setup(), { flow, calls } = h;
  await flow.chooseWorkspace('empty'); await flow.next(); flow.chooseConnection('api'); await flow.next();
  await flow.api.openProvider('deepseek', 'preset');
  let html = markup(flow);
  assert.match(html, /选择模型/);
  assert.doesNotMatch(html, /手填模型|模型 ID/);
  flow.api.set('model', 'not-in-provider-model-list');
  await flow.api.save('[redacted-preset]');
  assert.equal(flow.state.apiErrors.model, '请选择列表里的模型。');
  assert.equal(calls.some(call => call[0] === 'start'), false);
  flow.api.chooseModel('two');
  await flow.api.save('[redacted-preset]'); await flush();
  assert.deepEqual(calls.find(call => call[0] === 'start')[1], { provider: 'deepseek', authType: 'api_key', keyOnly: true });
  flow.dispose();
});

test('restoring a forked preset URL restores its format, model list and model context', async () => {
  const { flow } = await setup({ listLoginModels: async () => [{ id: 'preset-a', name: 'Preset A', contextWindow: 128000 }, { id: 'preset-b', name: 'Preset B' }] });
  await flow.chooseWorkspace('empty'); await flow.next(); flow.chooseConnection('api'); await flow.next();
  await flow.api.openProvider('deepseek', 'preset');
  flow.api.set('baseUrl', 'https://relay.example/v1');
  flow.api.set('api', 'anthropic-messages'); flow.api.set('model', 'relay-model'); flow.api.set('contextWindow', '64000');
  flow.update({ apiModels: [{ id: 'relay-model', name: 'Relay model' }] });
  flow.api.set('baseUrl', 'https://api.deepseek.com');
  assert.deepEqual({ kind: flow.state.apiDraft.kind, api: flow.state.apiDraft.api, model: flow.state.apiDraft.model, contextWindow: flow.state.apiDraft.contextWindow }, {
    kind: 'preset', api: 'openai-completions', model: 'preset-a', contextWindow: '128000',
  });
  assert.deepEqual(flow.state.apiModels.map(model => model.id), ['preset-a', 'preset-b']);
  flow.dispose();
});

test('editing while a model probe is pending invalidates the old result without restoring the old draft', async () => {
  const gate = deferred();
  const { flow } = await setup({ probeModels: () => gate.promise });
  await flow.chooseWorkspace('empty'); await flow.next(); flow.chooseConnection('api'); await flow.next(); flow.api.openCustom();
  for (const [field, value] of [['name', 'A'], ['baseUrl', 'https://a.example/v1'], ['model', 'a']]) flow.api.set(field, value);
  const pending = flow.api.probe('[redacted-probe]');
  flow.api.set('name', 'B'); flow.api.set('baseUrl', 'https://b.example/v1');
  gate.resolve(['a-model']); await pending;
  assert.equal(flow.state.apiDraft.name, 'B'); assert.equal(flow.state.apiDraft.baseUrl, 'https://b.example/v1');
  assert.deepEqual(flow.state.apiModels, []); assert.equal(flow.state.apiProbing, false);
  flow.dispose();
});

test('a provider saved after leaving the API route remains listed but cannot start key testing', async () => {
  const gate = deferred();
  const h = await setup({ addProvider: () => gate.promise }), { flow, calls } = h;
  await flow.chooseWorkspace('empty'); await flow.next(); flow.chooseConnection('api'); await flow.next(); flow.api.openCustom();
  for (const [field, value] of [['name', 'Late Relay'], ['baseUrl', 'https://late.example/v1'], ['model', 'late-model']]) flow.api.set(field, value);
  const saving = flow.api.save('[redacted-late]');
  flow.back(); flow.back(); flow.chooseConnection('account');
  gate.resolve({ id: 'mousecrew-late', name: 'Late Relay', authTypes: ['api_key'], loggedIn: false, credential: null, custom: true, baseUrl: 'https://late.example/v1', api: 'openai-completions' });
  await saving; await flush();
  assert.equal(flow.state.connectionMethod, 'account'); assert.equal(flow.state.step, 1); assert.equal(flow.state.busy, false); assert.equal(flow.state.apiSaving, false);
  assert.equal(calls.some(call => call[0] === 'start'), false);
  assert.ok(flow.state.providers.some(provider => provider.id === 'mousecrew-late'));
  flow.dispose();
});

test('a provider save that returns after device loss cannot leak the old device into reset state', async () => {
  const gate = deferred();
  const h = await setup({ addProvider: () => gate.promise }), { flow, calls } = h;
  await flow.chooseWorkspace('empty'); await flow.next(); flow.chooseConnection('api'); await flow.next(); flow.api.openCustom();
  for (const [field, value] of [['name', 'Old Device Relay'], ['baseUrl', 'https://old-device.example/v1'], ['model', 'old-model']]) flow.api.set(field, value);
  const saving = flow.api.save('[redacted-old-device]');
  flow.client.device = () => ({ id: 'local', kind: 'local', state: 'offline', capabilities: ['login', 'login-custom-providers'] });
  flow.deviceChanged();
  gate.resolve({ id: 'mousecrew-old-device', name: 'Old Device Relay', authTypes: ['api_key'], loggedIn: false, custom: true, baseUrl: 'https://old-device.example/v1', api: 'openai-completions' });
  await saving; await flush();
  assert.equal(flow.state.disconnected, true); assert.equal(flow.state.providers.some(provider => provider.id === 'mousecrew-old-device'), false);
  assert.equal(calls.some(call => call[0] === 'start'), false);
  flow.dispose();
});

test('closing while a provider save is pending cannot start key testing after unmount', async () => {
  const gate = deferred();
  const h = await setup({ addProvider: () => gate.promise }), { flow, calls } = h;
  await flow.chooseWorkspace('empty'); await flow.next(); flow.chooseConnection('api'); await flow.next(); flow.api.openCustom();
  for (const [field, value] of [['name', 'Closing Relay'], ['baseUrl', 'https://closing.example/v1'], ['model', 'closing-model']]) flow.api.set(field, value);
  const saving = flow.api.save('[redacted-closing]'); flow.dispose();
  gate.resolve({ id: 'mousecrew-closing', name: 'Closing Relay', authTypes: ['api_key'], loggedIn: false, custom: true, baseUrl: 'https://closing.example/v1', api: 'openai-completions' });
  await saving; await flush();
  assert.equal(calls.some(call => call[0] === 'start'), false);
});

test('late provider-list and direct-model results cannot return to an abandoned API route', async () => {
  let gate = deferred();
  let h = await setup({ listLoginModels: () => gate.promise });
  await h.flow.chooseWorkspace('empty'); await h.flow.next(); h.flow.chooseConnection('api'); await h.flow.next();
  const opening = h.flow.api.openProvider('deepseek', 'preset'); h.flow.back(); h.flow.back(); h.flow.chooseConnection('account');
  gate.resolve([{ id: 'late-preset' }]); await opening;
  assert.equal(h.flow.state.connectionMethod, 'account'); assert.equal(h.flow.state.step, 1); assert.equal(h.flow.state.apiDraft, null); assert.equal(h.flow.state.loading, false); h.flow.dispose();

  gate = deferred(); h = await setup({ listLoginModels: () => gate.promise });
  await h.flow.chooseWorkspace('empty'); await h.flow.next(); h.flow.chooseConnection('api'); await h.flow.next();
  const direct = h.flow.api.direct('mousecrew-saved'); h.flow.back(); h.flow.chooseConnection('account');
  gate.resolve([{ id: 'late-direct' }]); await direct;
  assert.equal(h.flow.state.connectionMethod, 'account'); assert.equal(h.flow.state.step, 1); assert.equal(h.flow.state.provider, ''); assert.equal(h.flow.state.loading, false); h.flow.dispose();
});

test('stored-key probing requires credential key, not merely loggedIn, and relay format is fixed', async () => {
  const envProvider = { id: 'mousecrew-env', name: 'Environment Relay', authTypes: ['api_key'], loggedIn: true, credential: 'environment', custom: true, baseUrl: 'https://env.example/v1', api: 'openai-completions' };
  const h = await setup({ listLoginProviders: async () => [...providers, envProvider] }), { flow, calls } = h;
  await flow.chooseWorkspace('empty'); await flow.next(); flow.chooseConnection('api'); await flow.next();
  await flow.api.openProvider('mousecrew-env', 'edit'); await flow.api.probe('');
  assert.equal(flow.state.apiErrors.key, '请先填写 key，或者直接手填模型。');
  assert.equal(calls.some(call => call[0] === 'probe-models'), false);
  flow.api.backToProviders(); flow.api.openCustom('relay'); flow.api.set('api', 'openai-completions');
  assert.equal(flow.state.apiDraft.api, 'anthropic-messages');
  flow.dispose();
});

test('API route auto-feeds the first secret, reuses the waiting wrong-key prompt, then fixes the model in window settings', async () => {
  const h = await setup(), { flow, calls, emit } = h;
  await flow.chooseWorkspace('empty'); await flow.next(); flow.chooseConnection('api'); await flow.next();
  assert.equal(flow.state.step, 2); assert.match(markup(flow), /Claude API|Anthropic 官方|预设/);
  await flow.api.openProvider('anthropic', 'official'); flow.api.chooseModel('two');
  await flow.api.save('[redacted-one]'); await flush();
  assert.deepEqual(calls.find(call => call[0] === 'start')[1], { provider: 'anthropic', authType: 'api_key', keyOnly: true });
  emit({ type: 'login_prompt', promptId: 'key-one', prompt: { type: 'secret', message: 'Enter Anthropic API key' } }); await flush();
  assert.deepEqual(calls.find(call => call[0] === 'answer'), ['answer', 'key-one', '[redacted-one]']);
  assert.equal(JSON.stringify(flow.state).includes('[redacted-one]'), false);
  emit({ type: 'login_prompt', promptId: 'key-two', prompt: { type: 'secret', message: '这把钥匙不通：服务商不收这把钥匙（HTTP 401）。再填一次。' } });
  assert.equal(flow.state.prompt.id, 'key-two');
  await flow.respond('key-two', '[redacted-two]');
  assert.deepEqual(calls.filter(call => call[0] === 'answer').at(-1), ['answer', 'key-two', '[redacted-two]']);
  emit({ type: 'login_completed', ok: true, keyOnly: true, provider: 'anthropic' }); await flush();
  assert.equal(flow.state.step, 3); assert.deepEqual(h.completed, []);
  const html = markup(flow); assert.match(html, /连接.*Anthropic.*Claude 格式.*two/s); assert.doesNotMatch(html, /选择模型|手填模型/);
  const pending = flow.start(); await flush();
  assert.deepEqual(calls.filter(call => call[0] === 'start').at(-1)[1], { ...launchDefaults, compactKind: 'work', workspaceId: 'empty', provider: 'anthropic', authType: 'api_key', modelId: 'two' });
  assert.equal(calls.filter(call => typeof call[1] === 'string' && call[1].includes('[redacted')).length, 0, 'keys never enter a URL');
  await flow.cancel(); await pending; flow.dispose();
});

test('custom provider remains in My providers when key testing is cancelled', async () => {
  const h = await setup(), { flow, calls, emit } = h;
  await flow.chooseWorkspace('empty'); await flow.next(); flow.chooseConnection('api'); await flow.next(); flow.api.openCustom();
  for (const [field, value] of [['name', 'New Relay'], ['baseUrl', 'https://new.example/v1'], ['model', 'new-model']]) flow.api.set(field, value);
  await flow.api.save('[redacted-new]'); await flush();
  assert.equal(calls.filter(call => call[0] === 'add-provider').length, 1);
  emit({ type: 'login_prompt', promptId: 'first', prompt: { type: 'secret', message: 'Enter API key' } }); await flush();
  emit({ type: 'login_prompt', promptId: 'choice', prompt: { type: 'select', message: '这把钥匙没测通：连接超时。', options: [{ id: 'retry' }, { id: 'store' }, { id: 'cancel' }] } });
  await flow.respond('choice', 'cancel'); emit({ type: 'login_cancelled' }); await flush();
  assert.equal(flow.state.step, 2); assert.equal(flow.state.apiView, 'providers'); assert.ok(flow.state.providers.some(provider => provider.id === 'mousecrew-new'));
  assert.equal(calls.some(call => call[0] === 'delete-provider'), false); assert.match(markup(flow), /New Relay.*没存钥匙/s); flow.dispose();
});

test('editing a stored provider with an empty key updates settings without testing or replacing the stored key', async () => {
  const h = await setup(), { flow, calls } = h;
  await flow.chooseWorkspace('empty'); await flow.next(); flow.chooseConnection('api'); await flow.next();
  await flow.api.openProvider('mousecrew-saved', 'edit'); flow.api.chooseModel('two');
  await flow.api.save(''); await flush();
  assert.equal(calls.filter(call => call[0] === 'update-provider').length, 1);
  assert.equal(calls.some(call => call[0] === 'start'), false);
  assert.equal(flow.state.step, 3); assert.equal(flow.state.provider, 'mousecrew-saved'); assert.equal(flow.state.model, 'two');
  flow.dispose();
});

for (const input of [['text', 'image'], ['text']]) test(`stored model selection owns its image input after ${input.join(',')}`, async t => {
  const targetInput = input.includes('image') ? ['text'] : ['text', 'image'];
  const models = [{ id: 'first', reasoning: true, input }, { id: 'selected', reasoning: true, input: targetInput }];
  const { flow, calls } = await setup({ listLoginModels: async () => models });
  t.after(() => flow.dispose());
  await flow.chooseWorkspace('empty'); await flow.next(); flow.chooseConnection('api'); await flow.next();
  await flow.api.openProvider('mousecrew-saved', 'edit');
  flow.api.chooseModel('selected');
  assert.deepEqual(flow.state.apiDraft.input, targetInput);
  assert.equal(flow.state.apiDraft.reasoning, true);
  const toggle = markup(flow).match(/<button[^>]*aria-labelledby="login-api-image-label"[^>]*>/)?.[0];
  assert.ok(toggle); assert.ok(toggle.includes(`aria-checked="${targetInput.includes('image')}"`));
  flow.api.chooseModel('first'); flow.api.set('model', ' selected ');
  assert.deepEqual(flow.state.apiDraft.input, targetInput);
  await flow.api.save('');
  assert.deepEqual(calls.find(call => call[0] === 'update-provider')[2].models, [{ id: 'selected', reasoning: true, input: targetInput }]);
});

for (const input of [['text', 'image'], ['text']]) for (const automatic of [false, true]) test(`stored model selection after a generic probe keeps its own image input: ${automatic ? 'automatic' : 'manual'} from ${input.join(',')}`, async t => {
  const targetInput = input.includes('image') ? ['text'] : ['text', 'image'];
  const models = [{ id: 'first', reasoning: true, input }, { id: 'selected', reasoning: true, input: targetInput }];
  const { flow, calls } = await setup({ listLoginModels: async () => models, probeModels: async () => automatic ? ['selected'] : ['first', 'selected'] });
  t.after(() => flow.dispose());
  await flow.chooseWorkspace('empty'); await flow.next(); flow.chooseConnection('api'); await flow.next();
  await flow.api.openProvider('mousecrew-saved', 'edit');
  await flow.api.probe('');
  assert.deepEqual(calls.find(call => call[0] === 'probe-models')[1], { providerId: 'mousecrew-saved' });
  assert.ok(flow.state.apiModels.every(model => !Object.hasOwn(model, 'input')));
  if (!automatic) flow.api.chooseModel('selected');
  assert.equal(flow.state.apiDraft.model, 'selected');
  assert.deepEqual(flow.state.apiDraft.input, targetInput);
  assert.equal(flow.state.apiDraft.reasoning, true);
  const toggle = markup(flow).match(/<button[^>]*aria-labelledby="login-api-image-label"[^>]*>/)?.[0];
  assert.ok(toggle); assert.ok(toggle.includes(`aria-checked="${targetInput.includes('image')}"`));
  if (!automatic) {
    flow.api.chooseModel('first');
    assert.deepEqual(flow.state.apiDraft.input, input);
    flow.api.set('model', ' selected ');
    assert.deepEqual(flow.state.apiDraft.input, targetInput);
  }
  await flow.api.save('');
  assert.deepEqual(calls.find(call => call[0] === 'update-provider')[2].models, [{ id: 'selected', reasoning: true, input: targetInput }]);
});

test('an explicit image edit on the selected stored model survives selecting its same id', async t => {
  const { flow, calls } = await setup({ listLoginModels: async () => [{ id: 'first', input: ['text', 'image'] }, { id: 'selected', input: ['text'] }], probeModels: async () => ['first', 'selected'] });
  t.after(() => flow.dispose());
  await flow.chooseWorkspace('empty'); await flow.next(); flow.chooseConnection('api'); await flow.next();
  await flow.api.openProvider('mousecrew-saved', 'edit');
  flow.api.chooseModel('selected'); flow.api.set('input', ['text', 'image']); await flow.api.probe(''); flow.api.chooseModel('selected'); flow.api.set('model', ' selected ');
  await flow.api.save('');
  assert.deepEqual(calls.find(call => call[0] === 'update-provider')[2].models[0].input, ['text', 'image']);
});

for (const input of [['text', 'image'], ['text']]) test(`generic probe selection resets unknown model image input to text from ${input.join(',')}`, async t => {
  const { flow, calls } = await setup({ listLoginModels: async () => [{ id: 'stored', reasoning: true, input }] });
  t.after(() => flow.dispose());
  await flow.chooseWorkspace('empty'); await flow.next(); flow.chooseConnection('api'); await flow.next();
  await flow.api.openProvider('mousecrew-saved', 'edit');
  await flow.api.probe('');
  assert.deepEqual(flow.state.apiDraft.input, ['text']);
  flow.api.set('input', ['text', 'image']);
  flow.api.chooseModel('remote-two');
  assert.deepEqual(flow.state.apiDraft.input, ['text']);
  await flow.api.save('');
  assert.deepEqual(calls.find(call => call[0] === 'update-provider')[2].models, [{ id: 'remote-two', reasoning: true, input: ['text'] }]);
});

for (const [probed, expected] of [
  [['other', 'vision'], { id: 'vision', reasoning: true, input: ['text'] }],
  [['other'], { id: 'other', reasoning: true, input: ['text', 'image'] }],
]) test(`a padded model id after a generic probe ${probed.includes('vision') ? 'stays on its listed id' : 'falls back to the first listed id'}`, async t => {
  const { flow, calls } = await setup({ listLoginModels: async () => [{ id: 'vision', reasoning: true, input: ['text', 'image'] }, { id: 'other', reasoning: true, input: ['text', 'image'] }], probeModels: async () => probed });
  t.after(() => flow.dispose());
  await flow.chooseWorkspace('empty'); await flow.next(); flow.chooseConnection('api'); await flow.next();
  await flow.api.openProvider('mousecrew-saved', 'edit');
  flow.api.set('input', ['text']); flow.api.set('model', ' vision ');
  await flow.api.probe('');
  assert.equal(flow.state.apiDraft.model, expected.id);
  assert.deepEqual(flow.state.apiDraft.input, expected.input);
  flow.api.set('model', ` ${expected.id} `);
  const list = markup(flow).match(/<select[^>]*id="login-api-model-list"[^>]*>.*?<\/select>/s)?.[0];
  assert.match(list, new RegExp(`<option value="${expected.id}" selected=""`));
  await flow.api.save('');
  assert.deepEqual(calls.find(call => call[0] === 'update-provider')[2].models, [expected]);
});

test('editing a stored provider with a new key still updates first and tests the replacement', async () => {
  const h = await setup(), { flow, calls, emit } = h;
  await flow.chooseWorkspace('empty'); await flow.next(); flow.chooseConnection('api'); await flow.next();
  await flow.api.openProvider('mousecrew-saved', 'edit'); flow.api.chooseModel('two');
  await flow.api.save('[redacted-edit]'); await flush();
  assert.equal(calls.filter(call => call[0] === 'update-provider').length, 1);
  assert.deepEqual(calls.filter(call => call[0] === 'start').at(-1)[1], { provider: 'mousecrew-saved', authType: 'api_key', keyOnly: true });
  emit({ type: 'login_prompt', promptId: 'edit-key', prompt: { type: 'secret', message: 'Enter API key' } }); await flush();
  assert.deepEqual(calls.filter(call => call[0] === 'answer').at(-1), ['answer', 'edit-key', '[redacted-edit]']);
  assert.equal(JSON.stringify(flow.state).includes('[redacted-edit]'), false); flow.dispose();
});

test('model probing uses endpoint settings or an existing stored key and keeps manual entry on failure', async () => {
  const seen = [];
  const h = await setup({ probeModels: async body => { seen.push(body); if (seen.length === 2) throw Object.assign(Error('private upstream body'), { code: 'model_list_unavailable', upstreamStatus: 404 }); return ['probe-a', 'probe-b']; } });
  const { flow } = h;
  await flow.chooseWorkspace('empty'); await flow.next(); flow.chooseConnection('api'); await flow.next(); flow.api.openCustom();
  flow.api.set('baseUrl', 'https://probe.example/v1'); await flow.api.probe('[redacted-probe]');
  assert.deepEqual(seen[0], { baseUrl: 'https://probe.example/v1', api: 'openai-completions', key: '[redacted-probe]' });
  assert.deepEqual(flow.state.apiModels.map(model => model.id), ['probe-a', 'probe-b']);
  flow.api.backToProviders(); await flow.api.openProvider('mousecrew-saved', 'edit'); await flow.api.probe('');
  assert.deepEqual(seen[1], { providerId: 'mousecrew-saved' }); assert.match(flow.state.apiProbeError, /没有提供模型列表（HTTP 404）/);
  assert.doesNotMatch(flow.state.apiProbeError, /private upstream body/); assert.match(markup(flow), /模型 ID/); flow.dispose();
});

test('a backend without custom-provider capability greys only the API card', async () => {
  const { flow } = await setup({ capabilities: ['login'] }); await flow.chooseWorkspace('empty'); await flow.next();
  const html = markup(flow); assert.match(html, /登录账号/); assert.match(html, /填 API/); assert.match(html, /这台后台太旧/);
  flow.chooseConnection('api'); assert.equal(flow.state.connectionMethod, '');
  flow.chooseConnection('account'); assert.equal(flow.canNext(), true); flow.dispose();
});

for (const [provider, example] of [['claude', 'claude-sonnet-4-6[1m]'], ['openai-codex', 'gpt-6-astra'], ['kimi-coding', 'k3']]) {
  test(`${provider} model example remains a placeholder, never an implicit model override`, async () => {
    const { flow, calls } = await setup();
    await authorize(flow, provider); flow.chooseModel('');
    const html = markup(flow);
    assert.ok(html.includes(`placeholder="${example}"`));
    assert.match(html, /工作目录|权限模式|推理档位|额外参数|命令预览/);
    assert.doesNotMatch(html, /Model override|Working directory|Continue|Back|Provider default/);
    assert.equal(flow.state.modelOverride, '');
    assert.equal(flow.preview().includes(example), false);
    flow.setLaunch('modelOverride', 'custom-model');
    assert.match(markup(flow), /value="custom-model"/);
    flow.setLaunch('modelOverride', '');
    assert.ok(markup(flow).includes(`placeholder="${example}"`));
    const pending = flow.start(); await flush();
    assert.equal(calls.at(-1)[1].model, '');
    await flow.cancel(); await pending; flow.dispose();
  });
}

test('saved values remain editable values; clearing them restores placeholders without stale hydration', async () => {
  const { flow } = await setup();
  flow.setWindows({ 'window-one': { model: 'saved-model', workDir: '/tmp/project', workDirOverride: '/tmp/project', extraArgs: ['--verbose'], launchReady: true } });
  flow.chooseWorkspace('occupied'); flow.chooseWindow('window-one');
  await chooseAccount(flow, 'claude');
  let html = markup(flow);
  for (const value of ['saved-model', '/tmp/project', '--verbose']) assert.ok(html.includes(`value="${value}"`));
  assert.doesNotMatch(html, /readonly|readOnly/);
  for (const field of ['modelOverride', 'workDir', 'extraArgs']) flow.setLaunch(field, '');
  flow.setWindows({ 'window-one': { model: 'saved-model', workDir: '/tmp/project', workDirOverride: '/tmp/project', launchReady: true } });
  html = markup(flow);
  assert.doesNotMatch(html, /value="saved-model"|value="\/tmp\/project"/);
  assert.match(html, /placeholder="claude-sonnet-4-6\[1m\]"/);
  assert.equal(flow.launchInput().workDir, '');
  flow.dispose();
});

test('Chinese authorization display preserves option IDs, links, codes and unknown provider text', async () => {
  const { flow, emit, calls } = await setup(); await authorize(flow, 'openai-codex');
  const pending = flow.start(); await flush();
  emit({ type: 'login_prompt', promptId: 'choice', prompt: { type: 'select', message: 'Select OpenAI Codex login method:', options: [
    { id: 'browser', label: 'Browser login (default)' }, { id: 'device_code', label: 'Device code login (headless)' },
  ] } });
  let html = markup(flow);
  assert.match(html, /选择 Codex 登录方式：/); assert.match(html, /浏览器登录（默认）/);
  assert.match(html, /value="device_code"/); assert.match(html, /请选择/); assert.match(html, /提交/);
  await flow.respond('choice', 'device_code'); assert.deepEqual(calls.at(-1), ['answer', 'choice', 'device_code']);
  emit({ type: 'login_notification', notification: { type: 'auth_url', url: 'https://example.test/auth?state=keep', instructions: 'A browser window should open. Complete login to finish.' } });
  emit({ type: 'login_prompt', promptId: 'code', prompt: { type: 'manual_code', message: 'Complete login in your browser, or paste the authorization code / redirect URL here:', placeholder: 'http://localhost:1455/auth/callback' } });
  html = markup(flow);
  assert.match(html, /浏览器即将打开/); assert.match(html, /授权码／回调地址/);
  assert.match(html, /https:\/\/example.test\/auth\?state=keep/); assert.match(html, /placeholder="http:\/\/localhost:1455\/auth\/callback"/);
  assert.match(html, /正在等待授权…/); assert.match(html, />取消</);
  assert.equal(loginText('Unexpected provider detail 123'), 'Unexpected provider detail 123');
  assert.equal(loginText('Paste the authorization code from the browser.'), '请粘贴浏览器中的授权码。');
  flow.setLaunch('workDir', 'relative'); // Busy drafts cannot change.
  await flow.cancel(); await pending; flow.dispose();
});

test('launch validation is translated without changing command syntax, and placeholders have a scoped grey style', async () => {
  const { flow } = await setup(); await authorize(flow, 'claude');
  for (const [field, value, message] of [
    ['workDir', 'relative', '请填写绝对路径'], ['extraArgs', '"unfinished', '请补全额外参数中的引号'],
    ['extraArgs', '--model managed', '由应用管理'],
  ]) {
    flow.setLaunch('workDir', ''); flow.setLaunch('extraArgs', ''); flow.setLaunch(field, value);
    assert.ok(flow.launchError().includes(message)); assert.equal(flow.canNext(), false);
  }
  flow.setLaunch('extraArgs', ''); flow.setLaunch('effort', 'high');
  assert.match(flow.preview(), /--effort high/);
  const css = readFileSync(new URL('../src/login.css', import.meta.url), 'utf8');
  assert.match(readFileSync(new URL('../src/field.css', import.meta.url), 'utf8'), /\.ui-field-control::placeholder\s*\{\s*color:\s*var\(--ink-muted\)\s*\}/);
  assert.doesNotMatch(css, /\.login-shell input::placeholder|\.login-dialog input::placeholder/);
  flow.dispose();
});


test('login input select-all works with Mac and other desktop shortcuts without swallowing ordinary keys', () => {
  const select = module.exports.selectLoginInput;
  for (const modifier of ['metaKey', 'ctrlKey']) {
    let selected = 0, prevented = 0;
    select({ key: 'a', [modifier]: true, target: { tagName: 'INPUT', select() { selected++; } }, preventDefault() { prevented++; } });
    assert.equal(selected, 1); assert.equal(prevented, 1);
  }
  const unexpected = () => assert.fail('ordinary key or non-input should keep its default behavior');
  for (const event of [{ key: 'a' }, { key: 'x', metaKey: true }, { key: 'a', metaKey: true, altKey: true }, { key: 'a', metaKey: true, isComposing: true }]) {
    select({ target: { tagName: 'INPUT', select: unexpected }, preventDefault: unexpected, ...event });
  }
  select({ key: 'a', metaKey: true, target: { tagName: 'SELECT' }, preventDefault: unexpected });
});

for (const provider of ['openai-codex', 'kimi-coding']) {
  test(`${provider} model controls are mutually exclusive and an empty choice submits the default`, async () => {
    const { flow, calls } = await setup();
    flow.chooseWorkspace('empty'); await chooseAccount(flow, provider);
    assert.equal(flow.canNext(), true);
    flow.chooseModel('one');
    assert.match(markup(flow), /<input disabled="" placeholder=/);
    flow.setLaunch('modelOverride', 'ignored'); assert.equal(flow.state.modelOverride, '');
    flow.chooseModel(''); flow.setLaunch('modelOverride', 'custom-model');
    assert.match(markup(flow), /<select aria-label="选择模型" disabled=""/);
    flow.chooseModel('two'); assert.equal(flow.state.model, '');
    let pending = flow.start(); await flush();
    assert.equal(calls.at(-1)[1].modelId, 'custom-model');
    assert.equal(calls.at(-1)[1].model, 'custom-model');
    await flow.cancel(); await pending;
    flow.setLaunch('modelOverride', '');
    assert.equal(flow.canNext(), true); assert.doesNotMatch(markup(flow), /<input disabled|<select aria-label="选择模型" disabled/);
    pending = flow.start(); await flush();
    assert.equal(calls.at(-1)[1].modelId, ''); assert.equal(calls.at(-1)[1].model, '');
    await flow.cancel(); await pending; flow.dispose();
  });
}

test('a provider without a model list keeps manual/default entry available', async () => {
  const { flow } = await setup({ listLoginModels: async () => [] });
  flow.chooseWorkspace('empty'); await chooseAccount(flow, 'kimi-coding');
  assert.equal(flow.canNext(), true); assert.doesNotMatch(markup(flow), /aria-label="选择模型"/);
  flow.setLaunch('modelOverride', 'custom'); assert.equal(flow.canNext(), true); flow.dispose();
});

test('Claude bracket model reaches IPC unchanged; effort labels follow runner and incompatible values reset', async () => {
  const { flow, calls } = await setup(); await authorize(flow, 'claude');
  assert.doesNotMatch(markup(flow), /aria-label="选择模型"|value="off"|value="minimal"/);
  assert.match(markup(flow), /value="xhigh">xhigh/);
  flow.setLaunch('modelOverride', 'claude-sonnet-4-6[1m]');
  assert.equal(flow.launchError(), '');
  const pending = flow.start(); await flush(); assert.equal(calls.at(-1)[1].model, 'claude-sonnet-4-6[1m]');
  await flow.cancel(); await pending;
  flow.back(); flow.chooseAccountProvider('openai-codex'); await flow.next();
  assert.match(markup(flow), /value="off">off/); assert.match(markup(flow), /value="minimal">minimal/);
  flow.setLaunch('effort', 'off'); assert.match(flow.preview(), /--thinking off/);
  flow.back(); flow.chooseAccountProvider('kimi-coding'); await flow.next(); assert.equal(flow.state.effort, 'off');
  flow.back(); flow.chooseAccountProvider('claude'); await flow.next(); assert.equal(flow.state.effort, '');
  flow.dispose();
});

test('folder picker fills a chosen path, cancellation preserves edits, and a late result cannot overwrite another target', async () => {
  let gate = deferred(); const calls = [];
  const { flow } = await setup({ pickLoginDirectory: async start => { calls.push(start); return gate.promise; } });
  flow.chooseWorkspace('empty'); flow.setLaunch('workDir', '/tmp/start');
  let pending = flow.pickDirectory(); assert.equal(flow.canNext(), false);
  await flow.pickDirectory(); assert.equal(calls.length, 1);
  gate.resolve('/tmp/chosen folder'); await pending;
  assert.equal(flow.state.workDir, '/tmp/chosen folder'); assert.equal(flow.state.pickingDirectory, false);
  gate = deferred(); pending = flow.pickDirectory(); gate.resolve(null); await pending;
  assert.equal(flow.state.workDir, '/tmp/chosen folder');
  gate = deferred(); pending = flow.pickDirectory(); flow.setLaunch('workDir', '/tmp/typed'); gate.resolve('/tmp/late'); await pending;
  assert.equal(flow.state.workDir, '/tmp/typed');
  gate = deferred(); pending = flow.pickDirectory(); flow.chooseWorkspace('occupied'); gate.resolve('/tmp/wrong-target'); await pending;
  assert.equal(flow.state.workDir, '');
  flow.client.bridge.pickLoginDirectory = async () => { throw new Error('private OS error'); };
  await flow.pickDirectory(); assert.match(flow.state.error, /直接填写路径/); assert.equal(flow.state.pickingDirectory, false);
  flow.setLaunch('workDir', '/tmp/manual'); assert.equal(flow.state.workDir, '/tmp/manual'); flow.dispose();
});

for (const brain of [null, { runner: 'claude', provider: 'claude', model: 'sonnet', account: 'offline' }, { runner: 'broken' }, { runner: 'claude', provider: 'claude', model: 'sonnet', unknown: true }]) {
  test(`workspace default explains unavailable settings ${JSON.stringify(brain)}`, async () => {
    const { flow } = await setup({}, 'empty');
    flow.setWorkspaces(workspaces.map(item => item.id === 'empty' ? { ...item, brain } : item));
    await flow.next(); assert.equal(flow.state.workspaceModel, false); assert.ok(flow.defaultModel().reason);
    assert.match(markup(flow), /用工作区默认模型/); flow.dispose();
  });
}

test('workspace default keeps model/account/permissions/effort and sends wake files in initial login', async () => {
  const { flow, calls } = await setup({ listLoginProviders: async () => [{ id: 'claude', name: 'Claude', authTypes: ['oauth'], loggedIn: false, accounts: [{ id: 'named', loggedIn: true }] }] }, 'empty');
  flow.setWorkspaces(workspaces.map(item => item.id === 'empty' ? { ...item, brain: { runner: 'claude', provider: 'claude', model: 'sonnet', account: 'named', effort: 'high', permissions: 'never' } } : item));
  await flow.next(); assert.equal(flow.state.workspaceModel, true);
  await flow.next(); assert.equal(flow.state.step, 3); assert.doesNotMatch(markup(flow), /id="login-model-override"/);
  const wakeItems = [{ name: 'notes.md', mode: 'file', path: '/tmp/notes.md', maxBytes: 9000 }];
  flow.setWakeItems(wakeItems); await flow.start();
  const args = calls.find(call => call[0] === 'start')[1];
  assert.equal(args.provider, 'claude'); assert.equal(args.model, 'sonnet'); assert.equal(args.claudeAccountId, 'named');
  assert.equal(args.permissions, 'never'); assert.equal(args.effort, 'high'); assert.deepEqual(args.wakeItems, wakeItems);
  await flow.cancel(); flow.dispose();
});

test('workspace default Claude model shows in the command preview and matches the start request', async () => {
  const { flow, calls } = await setup({ listLoginProviders: async () => [{ id: 'claude', name: 'Claude', authTypes: ['oauth'], loggedIn: true }] }, 'empty');
  flow.setWorkspaces(workspaces.map(item => item.id === 'empty' ? { ...item, brain: { runner: 'claude', provider: 'claude', model: 'sonnet', effort: 'high' } } : item));
  await flow.next(); assert.equal(flow.state.workspaceModel, true);
  await flow.next(); assert.equal(flow.state.step, 3);
  assert.match(flow.preview(), /--model sonnet/);
  await flow.start(); const args = calls.find(call => call[0] === 'start')[1];
  assert.equal(args.model, 'sonnet');
  await flow.cancel(); flow.dispose();
});

test('API workspace default requires consent and then goes straight to launch options', async () => {
  const { flow, calls } = await setup({}, 'empty');
  flow.setWorkspaces(workspaces.map(item => item.id === 'empty' ? { ...item, brain: { runner: 'pi', provider: 'mousecrew-saved', model: 'chosen-model' } } : item));
  await flow.next(); assert.equal(flow.state.workspaceModel, true); assert.equal(flow.canNext(), false);
  await flow.next(); assert.equal(flow.state.step, 1); assert.equal(calls.some(call => call[0] === 'start'), false);
  flow.update({ allowWorkspaceApi: true }); await flow.next(); assert.equal(flow.state.step, 3);
  await flow.start(); const args = calls.find(call => call[0] === 'start')[1];
  assert.equal(args.modelId, 'chosen-model'); assert.equal(args.authType, 'api_key');
  await flow.cancel(); flow.dispose();
});

test('取消时带回「只拷了一部分」：弹窗那句里取消和拷贝结果都在', async () => {
  const h = await setup(), { flow, emit } = h;
  flow.loginId = 'login-1';
  emit({ loginId: 'login-1', type: 'login_cancelled', inheritWarning: '取消了，设置只拷了一部分（2 份），下次勾「从默认号再拷一次设置」能补齐' });
  await flush();
  assert.match(flow.state.error, /取消/);
  assert.match(flow.state.error, /只拷了一部分（2 份）/);
  flow.dispose();
});

async function carryStep({ runner, provider, account, windowId }) {
  const h = await setup({ listLoginProviders: async () => [...withClaudeAccounts(claudeAccounts), { id: 'kiro', name: 'Kiro', authTypes: ['oauth'], installed: true, loggedIn: true }] }, 'carry', windowId);
  h.flow.setWindows({ ...h.flow.state.windows, [windowId]: { ...h.flow.state.windows[windowId], runner } });
  await h.flow.next();
  h.flow.chooseConnection('account'); await h.flow.next();
  h.flow.chooseAccountProvider(provider);
  if (provider === 'claude') h.flow.chooseClaudeAccount(account);
  else h.flow.chooseModel('two');
  if (provider === 'kiro') h.flow.update({ allowPoints: true });
  await h.flow.next();
  assert.equal(h.flow.state.step, 3);
  return h;
}

const carryScenarios = [
  { name: 'Claude 到 pi', runner: 'claude', provider: 'kimi-coding', show: true },
  { name: 'pi 到 Claude', runner: 'pi', provider: 'claude', account: 'account-two', show: true },
  { name: 'Claude 换号', runner: 'claude', provider: 'claude', account: 'account-two', show: true },
  { name: 'Claude 新登一个号', runner: 'claude', provider: 'claude', account: 'new', show: true },
  { name: '默认号到显式号', runner: 'claude', provider: 'claude', account: 'account-two', windowId: 'default-one', show: true },
  { name: '同号只换型号', runner: 'claude', provider: 'claude', account: 'account-one', show: false },
  { name: '默认号只换型号', runner: 'claude', provider: 'claude', account: '', windowId: 'default-one', show: false },
  { name: 'pi 到 pi', runner: 'pi', provider: 'kimi-coding', show: false },
  { name: '换入 Kiro', runner: 'claude', provider: 'kiro', show: false },
  { name: '换出 Kiro', runner: 'acp', provider: 'claude', account: 'account-two', show: false },
];
for (const scenario of carryScenarios) test(`${scenario.name}：显示和发送共用接续资格，隐藏后也不发残留选择`, async t => {
  const h = await carryStep({ ...scenario, windowId: scenario.windowId || 'carry-one' });
  t.after(() => h.flow.dispose());
  const html = markup(h.flow);
  assert.equal(html.includes('这段对话怎么接'), scenario.show);
  assert.equal(html.includes('更换运行器会清掉当前会话'), !scenario.show);
  assert.equal(h.flow.state.carryMode, 'handoff');
  h.flow.setLaunch('carryMode', 'transcribe');
  await h.flow.start();
  const args = h.calls.find(call => call[0] === 'start')[1];
  assert.equal(Object.hasOwn(args, 'carry'), scenario.show);
  if (scenario.show) assert.equal(args.carry, 'transcribe');
  assert.equal(Object.hasOwn(args, 'sessionCarry'), false);
  assert.equal(h.calls.filter(call => call[0] === 'start').length, 1);
});

for (const target of ['account', 'provider']) test(`返回改选 ${target} 后默认交接，重新手选继续才发送转写`, async t => {
  const h = await carryStep({ runner: 'claude', provider: 'claude', account: 'account-two', windowId: 'default-one' });
  t.after(() => h.flow.dispose());
  h.flow.setLaunch('carryMode', 'transcribe');
  assert.match(markup(h.flow).match(/<input[^>]*value="transcribe"[^>]*>/)[0], /checked=""/);
  h.flow.back();
  if (target === 'account') h.flow.chooseClaudeAccount('account-one');
  else h.flow.chooseAccountProvider('kimi-coding');
  await h.flow.next();
  assert.equal(h.flow.state.step, 3);
  assert.match(markup(h.flow).match(/<input[^>]*value="handoff"[^>]*>/)[0], /checked=""/);
  await h.flow.next();
  const first = h.calls.find(call => call[0] === 'start')[1];
  assert.equal(Object.hasOwn(first, 'carry'), false);
  assert.equal(first.provider, target === 'account' ? 'claude' : 'kimi-coding');
  if (target === 'account') assert.equal(first.claudeAccountId, 'account-one');
  await h.flow.cancel();
  h.flow.setLaunch('carryMode', 'transcribe');
  await h.flow.next();
  const { carry, ...sameTarget } = h.calls.filter(call => call[0] === 'start')[1][1];
  assert.equal(carry, 'transcribe');
  assert.deepEqual(sameTarget, first);
});

test('换号默认交接：一组单选取代按钮下旧说明，请求不带 carry', async t => {
  const h = await carryStep({ runner: 'claude', provider: 'claude', account: 'account-two', windowId: 'carry-one' });
  t.after(() => h.flow.dispose());
  const html = markup(h.flow);
  assert.match(html, /交接开新会话/);
  assert.match(html, /让旧模型写一份交接，新会话从交接和最近的原话开始。/);
  assert.match(html, /继续这个会话/);
  assert.match(html, /洗成兼容格式带过去接着聊/);
  assert.match(html.match(/<input[^>]*value="handoff"[^>]*>/)[0], /checked=""/);
  assert.doesNotMatch(html, /login-carry-note|login-carry-choice|换到另一个号：/);
  assert.doesNotMatch(html.replace(/<[^>]*>/g, ''), /\b(?:runner|acp|transcribe|carry)\b/);
  await h.flow.start();
  assert.equal(Object.hasOwn(h.calls.find(call => call[0] === 'start')[1], 'carry'), false);
});

for (const [mode, title, hint] of [
  ['handoff', '正在请旧模型写交接…', '最长等三分钟，不用重复点更换。'],
  ['transcribe', '正在整理这段对话…', '装得下时通常只需几秒；太长时，需要先整理前面一截。'],
]) test(`${mode} 等待保留选择并锁住选项，不演成成功`, async t => {
  const h = await carryStep({ runner: 'claude', provider: 'claude', account: 'account-two', windowId: 'carry-one' });
  t.after(() => h.flow.dispose());
  h.flow.setLaunch('carryMode', mode);
  await h.flow.start();
  h.emit({ type: 'login_state', active: { loginId: h.flow.loginId, phase: 'switching', notifications: [], prompts: [] }, last: null, links: [] });
  const html = markup(h.flow);
  assert.ok(html.includes(title)); assert.ok(html.includes(hint)); assert.match(html, /正在更换…/);
  assert.ok([...html.matchAll(/<input[^>]*type="radio"[^>]*>/g)].every(match => match[0].includes('disabled=""')));
  h.flow.setLaunch('carryMode', mode === 'handoff' ? 'transcribe' : 'handoff');
  assert.equal(h.flow.state.carryMode, mode);
  assert.equal(h.flow.state.busy, true); assert.equal(h.completed.length, 0);
});

test('未收到授权提示时不提前显示交接等待', async t => {
  const h = await carryStep({ runner: 'claude', provider: 'claude', account: 'new', windowId: 'carry-one' });
  t.after(() => h.flow.dispose());
  const starting = h.flow.next();
  assert.equal(markup(h.flow).includes('正在请旧模型写交接'), false, '开始授权不等于已进入更换');
  assert.match(markup(h.flow), /正在开始登录/);
  await starting;
  assert.equal(h.flow.state.prompt, null);
  assert.equal(h.flow.state.notification, null);
  assert.match(markup(h.flow), /正在等待授权/);
  assert.equal(markup(h.flow).includes('正在请旧模型写交接'), false, '没有授权提示也不能猜成更换');
});

test('手动授权进入更换后收起自动开浏览器失败提醒', async t => {
  const h = await carryStep({ runner: 'claude', provider: 'claude', account: 'new', windowId: 'carry-one' });
  t.after(() => h.flow.dispose());
  h.flow.setLaunch('carryMode', 'transcribe');
  h.flow.client.bridge.openDeviceLoginLink = async () => ({ ok: false });
  await h.flow.next();
  const notification = { type: 'auth_url', url: 'https://example.test/authorize' };
  h.emit({ type: 'login_notification', notification });
  await flush();
  assert.match(markup(h.flow), /没能打开浏览器，可以点链接再试/);
  assert.ok(markup(h.flow).includes(notification.url));
  h.emit({ type: 'login_prompt', promptId: 'authorization', prompt: { type: 'manual_code', message: 'Paste the authorization code from the browser.' } });
  await h.flow.respond('authorization', 'sample-authorization-code');
  h.emit({ type: 'login_state', active: { loginId: h.flow.loginId, phase: 'switching', notifications: [], prompts: [] }, last: null, links: [notification.url] });
  assert.equal(markup(h.flow).includes('没能打开浏览器，可以点链接再试'), false, '进入更换后不得继续显示旧授权提醒');
  assert.equal(markup(h.flow).includes(notification.url), false);
  assert.match(markup(h.flow), /正在整理这段对话/);
  h.emit({ type: 'login_error', message: 'Login failed: Error' });
  assert.equal(markup(h.flow).includes('没能打开浏览器，可以点链接再试'), false, '更换结束也不恢复过期的授权提醒');
});

for (const [mode, title] of [['handoff', '正在请旧模型写交接…'], ['transcribe', '正在整理这段对话…']]) test(`${mode} 授权验证完才进入更换等待，状态重放不退回授权`, async t => {
  const h = await carryStep({ runner: 'claude', provider: 'claude', account: 'new', windowId: 'carry-one' });
  t.after(() => h.flow.dispose());
  h.flow.setLaunch('carryMode', mode);
  await h.flow.next();
  const notification = { type: 'auth_url', url: 'https://example.test/authorize' };
  h.emit({ type: 'login_notification', notification });
  h.emit({ type: 'login_prompt', promptId: 'authorization', prompt: { type: 'manual_code', message: 'Paste the authorization code from the browser.' } });
  h.emit({ type: 'login_prompt_closed', promptId: 'authorization' });
  assert.match(markup(h.flow), /正在等待授权/);
  assert.ok(markup(h.flow).includes(notification.url));
  const snapshot = { active: { loginId: h.flow.loginId, phase: 'switching', notifications: [], prompts: [] }, last: null, links: [notification.url] };
  const api = h.flow.client.api;
  h.flow.client.api = async (route, ...args) => route === '/api/login/state' ? structuredClone(snapshot) : api(route, ...args);
  h.emit({ type: 'login_state', ...snapshot });
  for (const reconnect of [false, true]) {
    if (reconnect) await h.flow.syncState();
    const html = markup(h.flow);
    assert.ok(html.includes(title));
    assert.doesNotMatch(html, /正在等待授权|浏览器没有打开/);
    assert.equal(h.flow.state.busy, true);
    assert.equal(h.completed.length, 0);
  }
  await h.flow.cancel();
  assert.equal(h.flow.state.busy, false);
});

for (const [code, message] of [
  ['transcribe_unreadable', '读不到旧会话，什么都没换。可以改选“交接开新会话”再试。'],
  ['transcribe_size_unknown', '读不到这个型号的对话容量，什么都没换。可以改选“交接开新会话”再试。'],
  ['transcribe_unsupported', '这种模型不支持继续这个会话，什么都没换。可以改选“交接开新会话”再试。'],
]) test(`${code} 留在最后一步，保留选择和全部设置，不自动重试`, async t => {
  const h = await carryStep({ runner: 'claude', provider: 'claude', account: 'account-two', windowId: 'carry-one' });
  t.after(() => h.flow.dispose());
  const draft = { carryMode: 'transcribe', modelOverride: 'sonnet', effort: 'high', extraArgs: '--debug', workDir: '/tmp/frontend', permissions: 'never' };
  for (const [key, value] of Object.entries(draft)) h.flow.setLaunch(key, value);
  assert.equal(h.flow.canNext(), true, h.flow.launchError());
  await h.flow.start();
  assert.equal(h.flow.state.busy, true);
  assert.equal(h.calls.find(call => call[0] === 'start')[1].carry, 'transcribe');
  h.emit({ type: 'login_error', code: 'window_failed', window: { code, error: 'internal detail' } });
  assert.equal(h.flow.state.step, 3); assert.equal(h.flow.state.busy, false);
  assert.equal(h.flow.state.error, message);
  for (const [key, value] of Object.entries(draft)) assert.equal(h.flow.state[key], value, key);
  assert.equal(h.flow.state.claudeAccountId, 'account-two'); assert.equal(h.flow.state.windowId, 'carry-one');
  const html = markup(h.flow);
  assert.ok(html.includes(message)); assert.doesNotMatch(html, /internal detail|transcribe_(?:unreadable|size_unknown|unsupported)/);
  assert.match(html.match(/<input[^>]*value="transcribe"[^>]*>/)[0], /checked=""/);
  assert.equal(h.calls.filter(call => call[0] === 'start').length, 1);
  assert.equal(h.completed.length, 0);
});
