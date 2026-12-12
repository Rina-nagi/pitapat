import test from 'node:test';
import assert from 'node:assert/strict';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { load, mounted, nodes, text, flush, plain } from './board-test-harness.mjs';
import { mountLoginImport } from './login-import-fixture.mjs';
import LoginFlow from '../src/LoginFlow.js';
import { effortLevels, launchPreview, formatArgs } from '../../../kit/launch-options.mjs';
import { providerAuthText } from '../src/login-text.js';
import { credentialText, canSwapKey } from '../src/device-keys.js';
import { windowLimitations } from '../src/windowLimitations.js';
import { onboardingModels } from '../src/onboardingModels.js';

const Dialog = load('LoginDialog.jsx');
const device = { id: 'remote', kind: 'ssh', state: 'ready', name: 'Fixture server', capabilities: ['login'] };
const provider = { id: 'kiro', name: 'Kiro', installed: true, loggedIn: true, credential: 'kiro', authTypes: ['oauth'], command: '/fixture/with space/kiro-cli' };
const button = (h, label) => h.nodes(h.render()).find(node => node.type === 'button' && text(node) === label);
async function setup(t, extra = {}, models = [{ id: 'fixture-model', name: 'Fixture' }]) {
  const calls = []; let providers = [provider];
  const spaces = [{ id: 'work', displayName: 'Work', workDir: '/fixture/work', windows: [], ...extra }];
  const client = { deviceId: device.id, device: () => device, revision: () => 0, subscribe: () => () => {}, async api() { throw Object.assign(Error('legacy'), { status: 404 }); } };
  const transport = { subscribe: () => () => {}, async providers() { calls.push(['providers']); return { providers, pi: { available: true } }; }, async models(id) { calls.push(['models', id]); return models; }, async start(body) { calls.push(['start', body]); return { loginId: 'fixture-login' }; }, async state() { return { active: null, last: { loginId: 'fixture-login', type: 'login_completed', windowId: 'new' } }; } };
  const flow = new LoginFlow({ client, workspaces: spaces, workspaceId: 'work', transport });
  await flow.connect(); t.after(() => flow.dispose());
  const markup = () => renderToStaticMarkup(React.createElement(Dialog, { flow, workspaces: spaces, client, skipDevice: true, onClose() {} }));
  return { flow, calls, client, spaces, markup, setProviders(value) { providers = value; } };
}

for (const [name, change, expected] of [
  ['missing', { installed: false, loggedIn: false, command: undefined, installUrl: 'https://kiro.dev/docs/cli/' }, '尚未安装 kiro-cli'],
  ['logged out', { loggedIn: false }, '尚未登录 · 需到终端登录'],
  ['logged in', {}, '已登录 · 扣账号点数'],
]) test(`Kiro account row: ${name}`, async t => {
  const h = await setup(t); h.flow.mergeProvider({ ...provider, ...change }); h.flow.update({ step: 2, connectionMethod: 'account', provider: 'kiro', authType: 'oauth' });
  assert.match(h.markup(), new RegExp(expected)); assert.doesNotMatch(h.markup(), /请先安装 Claude Code/);
  assert.equal(providerAuthText({ ...provider, ...change }, 'oauth'), expected);
  assert.equal(h.flow.canNext(), name === 'logged in');
  if (name !== 'logged in') { await h.flow.next(); assert.equal(h.calls.some(([kind]) => kind === 'models'), false); }
});

test('Kiro selects a returned model, strips stale launch fields and enforces explicit point consent', async t => {
  const h = await setup(t); h.flow.update({ effort: 'high', modelOverride: 'old', extraArgs: '--old', wakeItems: [{ name: 'old' }] });
  h.flow.chooseConnection('account'); h.flow.chooseAccountProvider('kiro'); h.flow.update({ step: 2 });
  await h.flow.next(); assert.equal(h.flow.state.step, 3); assert.deepEqual(h.calls.find(([kind]) => kind === 'models'), ['models', 'kiro']);
  assert.equal(h.flow.state.effort, ''); assert.equal(h.flow.state.modelOverride, ''); assert.equal(h.flow.state.extraArgs, ''); assert.deepEqual(h.flow.state.wakeItems, []);
  const html = h.markup(); assert.match(html, /login-model/); assert.doesNotMatch(html, /login-model-override|login-extra-args|开窗文件/); assert.match(html, /login-effort/);
  assert.match(html, /kiro-cli acp --agent-engine v2/); assert.doesNotMatch(html, /pi --provider kiro/);
  assert.equal(h.flow.canNext(), false); await h.flow.next(); assert.equal(h.calls.some(([kind]) => kind === 'start'), false);
  h.flow.chooseModel('fixture-model'); h.flow.update({ allowPoints: true }); await h.flow.next();
  const body = h.calls.find(([kind]) => kind === 'start')[1];
  assert.deepEqual(body, { workspaceId: 'work', provider: 'kiro', authType: 'oauth', modelId: 'fixture-model', workDir: '', permissions: 'ask', effort: '', compactKind: 'work' });
});

test('Kiro auto model and default brain remain available but never grant point consent on selection', async t => {
  const h = await setup(t, { brain: { runner: 'acp', provider: 'kiro' } });
  assert.equal(h.flow.defaultModel().points, true); assert.equal(h.flow.defaultModel().reason, undefined);
  await h.flow.next(); assert.equal(h.flow.state.step, 1); assert.equal(h.flow.canNext(), false);
  assert.match(h.markup(), /这个默认模型会消耗 Kiro 账号的点数/);
  h.flow.update({ allowWorkspaceApi: true }); await h.flow.next(); assert.equal(h.flow.state.step, 3); assert.equal(h.flow.state.model, '');
  await h.flow.next(); const body = h.calls.find(([kind]) => kind === 'start')[1];
  assert.equal(body.modelId, ''); assert.equal(body.authType, 'oauth'); assert.equal(body.effort, ''); assert.equal(body.extraArgs, undefined);
});

test('an ACP default brain that spends no points opens through the account path without an API consent', async t => {
  const h = await setup(t, { brain: { runner: 'acp', provider: 'antigravity', model: 'fixture-model' } });
  h.flow.mergeProvider({ id: 'antigravity', name: 'Antigravity', installed: true, loggedIn: true, credential: 'antigravity', authTypes: ['oauth'] });
  const choice = h.flow.defaultModel();
  assert.equal(choice.reason, undefined); assert.equal(choice.metered, false); assert.equal(choice.points, false); assert.equal(choice.authType, 'oauth');
  await h.flow.next(); assert.equal(h.flow.state.workspaceModel, true); assert.equal(h.flow.canNext(), true);
  assert.doesNotMatch(h.markup(), /按量付费|允许这次建窗/);
  await h.flow.next(); assert.equal(h.flow.state.connectionMethod, 'account');
  await h.flow.next(); const body = h.calls.find(([kind]) => kind === 'start')[1];
  assert.equal(body.provider, 'antigravity'); assert.equal(body.authType, 'oauth'); assert.equal(body.modelId, 'fixture-model');
});

test('terminal detour releases the native dialog, quotes the located executable and preserves the same flow', async t => {
  const f = await setup(t); f.flow.mergeProvider({ ...provider, loggedIn: false }); f.flow.chooseConnection('account'); f.flow.chooseAccountProvider('kiro'); f.flow.update({ step: 2 });
  const commands = [], h = mountLoginImport('LoginDialog.jsx', { flow: f.flow, workspaces: f.spaces, windows: {}, skipDevice: true, onClose() {}, onOpenTerminal: command => commands.push(command) }); t.after(h.close);
  h.render(); await flush(); f.flow.mergeProvider({ ...provider, loggedIn: false });
  button(h, '去终端登录 Kiro').props.onClick();
  assert.deepEqual(commands, [formatArgs([provider.command, 'login'])]); assert.doesNotMatch(commands[0], /[\r\n]/);
  assert.equal(h.nodes(h.render()).some(node => node.props.role === 'dialog'), false);
  button(h, '回到登录').props.onClick(); assert.equal(f.flow.state.provider, 'kiro'); assert.equal(f.flow.state.step, 2);
  f.setProviders([provider]); await button(h, '重新读取登录状态').props.onClick(); await flush();
  assert.equal(f.flow.canNext(), true); assert.equal(commands.length, 1);
});

test('the terminal button uses the selected device backend command without reformatting it', async t => {
  const f = await setup(t);
  const command = "& 'C:\\Tools with space\\one''s cli.exe' 'login'";
  const current = { ...provider, loggedIn: false, terminalLoginCommand: command };
  f.flow.mergeProvider(current); f.flow.chooseConnection('account'); f.flow.chooseAccountProvider('kiro'); f.flow.update({ step: 2 });
  const commands = [], h = mountLoginImport('LoginDialog.jsx', { flow: f.flow, workspaces: f.spaces, windows: {}, skipDevice: true, onClose() {}, onOpenTerminal: value => commands.push(value) }); t.after(h.close);
  h.render(); await flush(); f.flow.mergeProvider(current);
  button(h, '去终端登录 Kiro').props.onClick();
  assert.deepEqual(commands, [command]);
});

test('Kiro has no effort menu while ordinary providers keep their lists and model custom input', async t => {
  const env = { document: { addEventListener() {}, removeEventListener() {} } };
  const h = mounted('ModelControls.jsx', { runner: 'acp', provider: 'kiro', capabilities: { modelSelection: true, modelRequired: false }, ready: true, model: '', onSave() {} }, 'default', env); t.after(h.close);
  assert.match(text(h.render()), /默认模型/); assert.equal(nodes(h.render()).filter(node => node.props['data-choice'] === 'effort').length, 0);
  nodes(h.render()).find(node => node.props['data-choice'] === 'model').props.onClick(); await flush(); assert.match(text(h.render()), /自定义模型/);
  assert.deepEqual(effortLevels('kiro'), []); assert.deepEqual(effortLevels('claude'), ['low', 'medium', 'high', 'xhigh', 'max']);
  assert.deepEqual(effortLevels('example'), ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max']);
  assert.match(launchPreview({ provider: 'kiro', permissions: 'never', selectedModel: 'fixture-model' }), /--model fixture-model -a$/);
});

for (const family of [
  { id: 'kiro', name: 'Kiro', levels: ['none', 'low', 'high'], selected: 'none' },
  { id: 'antigravity', name: 'Antigravity', levels: ['low', 'xhigh'], selected: 'low' },
]) test(`${family.name} login uses the selected model's reported efforts and sends the selection`, async t => {
  const h = await setup(t, {}, [{ id: 'with-effort', thinkingLevels: family.levels }, { id: 'empty-effort', thinkingLevels: [] }]);
  h.flow.mergeProvider({ ...provider, id: family.id, name: family.name, credential: family.id });
  h.flow.chooseConnection('account'); h.flow.chooseAccountProvider(family.id); h.flow.update({ step: 2 });
  await h.flow.next();
  const options = () => [...(h.markup().match(/<select[^>]*id="login-effort"[^>]*>([\s\S]*?)<\/select>/)?.[1] || '').matchAll(/<option[^>]*value="([^"]*)"/g)].map(match => match[1]);
  assert.deepEqual(options(), ['']);
  h.flow.chooseModel('with-effort');
  assert.deepEqual(options(), ['', ...family.levels]);
  h.flow.setLaunch('effort', family.selected);
  if (family.id === 'kiro') assert.match(h.flow.preview(), /--effort none/);
  else assert.doesNotMatch(h.flow.preview(), /--effort|--thinking/);
  h.flow.chooseModel('empty-effort'); assert.equal(h.flow.state.effort, ''); assert.deepEqual(options(), ['']);
  h.flow.chooseModel(''); assert.deepEqual(options(), ['']);
  h.flow.chooseModel('with-effort'); h.flow.setLaunch('effort', family.selected); h.flow.update({ allowPoints: true });
  await h.flow.next();
  assert.equal(h.calls.find(([kind]) => kind === 'start')[1].effort, family.selected);
});

test('workspace ACP default accepts none without relaxing Pi default effort checks', async t => {
  const h = await setup(t, { brain: { runner: 'acp', provider: 'kiro', model: 'fixture-model', effort: 'none' } }, [{ id: 'fixture-model', thinkingLevels: ['none'] }]);
  assert.equal(h.flow.defaultModel().reason, undefined);
  await h.flow.next(); h.flow.update({ allowWorkspaceApi: true }); await h.flow.next();
  assert.equal(h.flow.state.effort, 'none'); assert.equal(h.flow.launchError(), '');
  h.flow.setWorkspaces(h.spaces.map(space => ({ ...space, brain: { runner: 'pi', provider: 'example', model: 'fixture-model', effort: 'none' } })));
  assert.equal(h.flow.defaultModel().reason, '默认模型的设置读不懂');
});

test('capability-only limitations and Kiro-owned credentials never imply API keys or subscription', () => {
  assert.equal(windowLimitations({ interjectMode: 'none', backgroundTasks: false, sessionFile: false }).length, 3);
  for (const caps of [undefined, {}, { interjectMode: 'live', backgroundTasks: true, sessionFile: true }]) assert.deepEqual(windowLimitations(caps), []);
  assert.equal(credentialText(provider), 'Kiro 自己保存的登录'); assert.equal(canSwapKey(provider), false);
  const rows = onboardingModels([provider]); assert.equal(rows.subscriptions.length, 0); assert.equal(rows.apis.length, 0);
  assert.deepEqual(plain(rows.points[0].model), { provider: 'kiro', authType: 'oauth', claudeAccountId: '', metered: true });
});
