import test from 'node:test';
import assert from 'node:assert/strict';
import React from 'react';
import { act, button, click, failOnConsoleErrors, load, mount, settled, type } from './dom-harness.mjs';
import { quotaSwapLabel } from '../src/quotaSwapLabel.js';
import { localResetTime } from '../src/localResetTime.js';
import { humanReviewHoldLabel } from '../src/humanReviewHoldLabel.js';
import { providerRunner } from '../src/providerRunner.js';

failOnConsoleErrors();
const h = React.createElement;
const providers = [
  { id: 'claude', name: 'Claude', loggedIn: true, billing: 'subscription', models: [], accounts: [{ id: 'daily', loggedIn: true, subscriptionType: 'Max' }, { id: 'spare', loggedIn: false }] },
  { id: 'codex', name: 'Codex', loggedIn: true, billing: 'subscription', models: [{ id: 'model-a', name: 'Model A', thinkingLevels: ['low', 'high'] }] },
  { id: 'api', name: 'API', loggedIn: true, billing: 'metered', models: [{ id: 'model-a', thinkingLevels: ['high'] }, { id: 'model-b', thinkingLevels: ['off'] }] },
  { id: 'unknown', name: 'Unknown', loggedIn: true, billing: 'unknown', models: [{ id: 'model-u', thinkingLevels: [] }] },
  { id: 'offline', name: 'Offline', loggedIn: false, billing: 'subscription', models: [] },
];
const brain = { runner: 'pi', provider: 'codex', model: 'model-a', effort: 'high' };
const field = (root, id) => root.querySelector(`#${id}`);
const radio = (root, provider) => root.querySelector(`input[type="radio"][value="${provider}"]`);
const chooseProvider = (root, provider) => click(radio(root, provider));
const checkbox = root => root.querySelector('input[type="checkbox"]');
const options = (root, id) => [...field(root, id).querySelectorAll('option')].map(node => node.value);
const press = async node => { await click(node); await settled(); };
async function change(root, id, value) {
  const node = field(root, id);
  if (node.tagName !== 'SELECT') return type(node, value);
  await act(async () => { node.value = value; node.dispatchEvent(new Event('change', { bubbles: true })); });
  assert.equal(node.value, value, `${id} offers ${value}`);
}
const deferred = () => { let resolve, reject; const promise = new Promise((yes, no) => { resolve = yes; reject = no; }); return { promise, resolve, reject }; };
async function setup(t, extra = {}) {
  const calls = [], controls = { fallback: null, swaps: [], writeError: null, readError: null, catalogError: null, gate: null, ...extra };
  let locked = false, revision = 1;
  const client = { revision: () => revision, api: async (route, options) => {
    calls.push({ route, options });
    if (route === '/api/main-agent/brains') { if (controls.catalogGate) await controls.catalogGate.promise; if (controls.catalogError) throw controls.catalogError; return { providers: controls.providers || providers }; }
    assert.equal(route, '/api/main-agent/workspaces/desk/fallback');
    if (options?.method === 'PUT') {
      if (controls.gate) await controls.gate.promise;
      if (controls.writeError) throw controls.writeError;
      controls.fallback = options.body.clear ? null : { brain: options.body.brain, at: controls.storedAt ?? options.body.at };
      return { workspace: 'desk', fallback: controls.fallback };
    }
    if (controls.readError) throw controls.readError;
    return { workspace: 'desk', fallback: controls.fallback, swaps: controls.swaps };
  } };
  const props = { workspace: { id: 'desk' }, client, windowNames: { one: 'Sample · main' }, onSavingChange(active) { if (active && locked) return false; locked = active; return true; } };
  const Component = load('WorkspaceFallback.jsx'), view = await mount(h(Component, props));
  t.after(view.unmount); await settled();
  return { root: view.container, calls, controls, rerender: async () => { await view.rerender(h(Component, { ...props })); await settled(); }, locked: () => locked, revision: () => ++revision, writes: () => calls.filter(item => item.options?.method === 'PUT') };
}

test('unset, configured and swap records are real GET states; no extra read on render', async t => {
  const { root, calls, rerender } = await setup(t);
  assert.match(root.textContent, /还没设置备用模型.*没设就不会自动换/);
  assert.match(root.textContent, /不在备用账号的窗口改用备用模型.*已在备用账号的窗口写交接后停到重置/);
  await rerender(); assert.equal(calls.length, 2);
  assert.ok(!button(root, '保存阈值'), 'an unset fallback has no threshold to save');
});
test('records show all five server states, failure reason, names and supplied reset time', async t => {
  const resetsAt = new Date(2026, 10, 12, 4, 51).toISOString();
  const swaps = [{ provider: 'claude', resetsAt, fallback: brain, windows: ['switching', 'away', 'failed', 'returning', 'collected'].map((state, index) => ({ agent: index ? `window-${index}` : 'one', state, ...(state === 'failed' ? { reason: 'unrestorable' } : {}) })) }];
  const { root } = await setup(t, { fallback: { brain, at: 95 }, swaps });
  const output = root.textContent;
  for (const copy of ['当前换用记录', 'Sample · main', '排着，还没换成', '已换过去', '没换成：换过去就没法原样换回，所以没换', '换回中', '收起了，接回再换', `约 ${localResetTime(resetsAt)} 换回`]) assert.ok(output.includes(copy), copy);
  assert.match(output, /这个窗口已不在名册里/);
  assert.doesNotMatch(output, /window-\d/);
  assert.equal(button(root, '保存阈值').disabled, true);
});
test('failed record codes become human explanations and unknown codes never leak', async t => {
  const swaps = [{ provider: 'claude', resetsAt: new Date().toISOString(), fallback: brain, windows: ['cybersecurity_hold', 'unsupported', 'roster_update_failed', 'unexpected_internal_code'].map((reason, index) => ({ agent: `case-${index}`, state: 'failed', reason })) }];
  const { root } = await setup(t, { swaps }); const output = root.textContent;
  for (const copy of ['窗口因安全问题停着，等人处理', '这个模型接不了交接', '窗口名册暂时写不进去', '这次没有换成，详情已记在后台日志']) assert.ok(output.includes(copy), copy);
  assert.doesNotMatch(output, /cybersecurity_hold|roster_update_failed|unexpected_internal_code/);
});
test('read failure is not unset and can be explicitly retried', async t => {
  const { root, controls } = await setup(t, { readError: Error('后台读取原话') });
  assert.match(root.textContent, /后台读取原话/); assert.doesNotMatch(root.textContent, /还没设置备用模型/);
  controls.readError = null; await press(button(root, '重新读取'));
  assert.match(root.textContent, /还没设置备用模型/);
});
test('catalog failure is independent of configured state and supports refresh', async t => {
  const { root, controls } = await setup(t, { fallback: { brain, at: 95 }, catalogError: Error('清单原话') });
  assert.match(root.textContent, /model-a.*清单原话/); assert.equal(button(root, '保存阈值').disabled, true);
  controls.catalogError = null; await press(button(root, '重新读取模型清单'));
  assert.doesNotMatch(root.textContent, /清单原话/);
});
test('Claude requires a listed logged-in account and a nonempty manual model; no permission input or window creation', async t => {
  const { root, calls, writes } = await setup(t);
  await click(button(root, '设置备用模型')); await chooseProvider(root, 'claude');
  assert.equal(button(root, '保存备用模型').disabled, true);
  await change(root, 'fallback-account', 'daily'); await change(root, 'fallback-model', '  ');
  assert.equal(button(root, '保存备用模型').disabled, true);
  await change(root, 'fallback-model', ' claude-sonnet-4-6[1m] '); await change(root, 'fallback-effort', 'max');
  assert.equal(root.querySelector('#fallback-account option[value="spare"]').disabled, true);
  assert.doesNotMatch(root.textContent, /权限模式|跳过审批/);
  await press(button(root, '保存备用模型'));
  assert.deepEqual(writes()[0].options.body, { brain: { runner: 'claude', provider: 'claude', account: 'daily', model: 'claude-sonnet-4-6[1m]', effort: 'max' }, at: 95 });
  assert.equal(calls.at(-1).options, undefined); assert.match(root.textContent, /当前设置已保存/);
  assert.equal(calls.some(item => /login|windows/.test(item.route)), false);
});
test('Claude default account is the first choice, follows its own login and saves without an account', async t => {
  const withDefault = providers.map(item => item.id === 'claude' ? { ...item, defaultLoggedIn: true } : item);
  const defaultOption = root => [...root.querySelectorAll('#fallback-account option')].find(node => node.value === '' && /默认号/.test(node.textContent));
  const loggedOut = (await setup(t)).root;
  await click(button(loggedOut, '设置备用模型')); await chooseProvider(loggedOut, 'claude'); await change(loggedOut, 'fallback-model', 'claude-opus');
  assert.equal(field(loggedOut, 'fallback-account').value, '');
  assert.match(defaultOption(loggedOut).textContent, /默认号 · 未登录/); assert.equal(defaultOption(loggedOut).disabled, true);
  assert.equal(button(loggedOut, '保存备用模型').disabled, true);
  const { root, writes } = await setup(t, { providers: withDefault });
  await click(button(root, '设置备用模型')); await chooseProvider(root, 'claude');
  assert.match(defaultOption(root).textContent, /默认号 · 已登录/); assert.equal(defaultOption(root).disabled, false);
  assert.equal(button(root, '保存备用模型').disabled, true);
  await change(root, 'fallback-model', 'claude-opus');
  await press(button(root, '保存备用模型'));
  assert.deepEqual(writes()[0].options.body, { brain: { runner: 'claude', provider: 'claude', model: 'claude-opus' }, at: 95 });
  assert.match(root.textContent, /当前设置已保存/);
  const saved = (await setup(t, { providers: withDefault, fallback: { brain: { runner: 'claude', provider: 'claude', model: 'claude-opus' }, at: 95 } })).root;
  await click(button(saved, '更换模型'));
  assert.equal(field(saved, 'fallback-account').value, '');
  assert.equal(button(saved, '保存备用模型').disabled, false);
  await change(saved, 'fallback-account', 'daily');
  assert.equal(field(saved, 'fallback-account').value, 'daily');
});
test('logged-in providers stay first and offline providers use a collapsed native disclosure without changing consent', async t => {
  const { root, controls } = await setup(t, { providers: [providers.at(-1), ...providers.slice(0, -1)] });
  await click(button(root, '设置备用模型'));
  const picker = () => root.querySelector('.fallback-picker');
  const offline = () => picker().querySelector('details');
  const radios = node => [...node.querySelectorAll('input[type="radio"]')];
  assert.equal(offline().open, false);
  assert.equal(offline().querySelector('summary').textContent, '未登录');
  assert.deepEqual(radios(offline()).map(node => node.value), ['offline']);
  assert.equal(radios(offline())[0].disabled, true);
  assert.deepEqual(radios(picker()).map(node => node.value), ['claude', 'codex', 'api', 'unknown', 'offline']);
  await chooseProvider(root, 'api'); await change(root, 'fallback-model', 'model-a');
  assert.equal(button(root, '保存备用模型').disabled, true);
  controls.providers = providers.map(item => item.id === 'offline' ? { ...item, loggedIn: true } : item);
  await press(button(root, '刷新列表'));
  assert.ok(!offline(), 'a provider that logged in leaves the offline disclosure');
  assert.equal(radios(picker()).find(node => node.value === 'offline').disabled, false);
});

test('Pi only selects returned models and the selected model thinking levels; unavailable provider disabled', async t => {
  const { root, controls, writes } = await setup(t);
  const refresh = async list => { controls.providers = list; await press(button(root, '刷新列表')); };
  const codex = patch => providers.map(item => item.id === 'codex' ? { ...item, ...patch(item) } : item);
  await click(button(root, '设置备用模型'));
  assert.equal(radio(root, 'offline').disabled, true);
  await chooseProvider(root, 'codex'); await change(root, 'fallback-model', 'model-a');
  await refresh(codex(() => ({ models: [{ id: 'model-z', thinkingLevels: [] }] })));
  assert.equal(button(root, '保存备用模型').disabled, true, 'a model the provider no longer returns cannot be saved');
  await refresh(providers);
  assert.deepEqual(options(root, 'fallback-effort'), ['', 'low', 'high']);
  await change(root, 'fallback-effort', 'high');
  await refresh(codex(item => ({ models: [{ ...item.models[0], thinkingLevels: ['low'] }] })));
  assert.equal(button(root, '保存备用模型').disabled, true, 'a thinking level the model no longer offers cannot be saved');
  await refresh(providers); await press(button(root, '保存备用模型'));
  assert.deepEqual(writes()[0].options.body, { brain, at: 95 });
});
for (const [provider, model] of [['api', 'model-a'], ['unknown', 'model-u']]) test(`${provider} requires explicit separate cost consent, sends allow_metered only after confirmation`, async t => {
  const { root, writes } = await setup(t);
  await click(button(root, '设置备用模型')); await chooseProvider(root, provider); await change(root, 'fallback-model', model);
  assert.equal(checkbox(root).checked, false); assert.equal(button(root, '保存备用模型').disabled, true);
  await press(button(root, '保存备用模型')); assert.equal(writes().length, 0);
  await click(checkbox(root));
  await press(button(root, '保存备用模型')); assert.equal(writes()[0].options.body.allow_metered, true);
});
test('Kiro backup uses ACP and the same point-consent gate with no additional effort choices', async t => {
  const { root, writes } = await setup(t, { providers: [{ id: 'kiro', name: 'Kiro', runner: 'acp', loggedIn: true, billing: 'metered', models: [{ id: 'fixture-model', name: 'Fixture', thinkingLevels: [] }] }] });
  await click(button(root, '设置备用模型')); await chooseProvider(root, 'kiro'); await change(root, 'fallback-model', 'fixture-model');
  assert.match(root.textContent, /Kiro 账号的点数/); assert.doesNotMatch(root.textContent, /产生额外费用|订阅已可用/);
  assert.deepEqual(options(root, 'fallback-effort'), ['']);
  assert.equal(button(root, '保存备用模型').disabled, true);
  await click(checkbox(root));
  await press(button(root, '保存备用模型'));
  assert.deepEqual(writes()[0].options.body, { brain: { runner: 'acp', provider: 'kiro', model: 'fixture-model' }, at: 95, allow_metered: true });
});
test('changing provider or model clears cost consent and changes the supported effort list', async t => {
  const { root } = await setup(t); await click(button(root, '设置备用模型')); await chooseProvider(root, 'api'); await change(root, 'fallback-model', 'model-a');
  await click(checkbox(root)); assert.equal(checkbox(root).checked, true); await change(root, 'fallback-model', 'model-b');
  assert.equal(checkbox(root).checked, false); assert.equal(button(root, '保存备用模型').disabled, true);
  assert.deepEqual(options(root, 'fallback-effort'), ['', 'off']);
  await click(checkbox(root)); assert.equal(checkbox(root).checked, true); await chooseProvider(root, 'unknown'); await change(root, 'fallback-model', 'model-u'); assert.equal(checkbox(root).checked, false);
});
for (const value of ['', '0', '101', '1.5', 'abc']) test(`threshold rejects ${JSON.stringify(value)} without a write`, async t => {
  const { root, writes } = await setup(t, { fallback: { brain, at: 95 } }); await change(root, 'fallback-at', value);
  assert.equal(button(root, '保存阈值').disabled, true); await press(button(root, '保存阈值')); assert.equal(writes().length, 0);
});
for (const [at, storedAt] of [[1, 2], [100, 99]]) test(`threshold accepts ${at}, PUT then GET and clear then GET`, async t => {
  const { root, calls, writes } = await setup(t, { fallback: { brain, at: 95 }, storedAt }); await change(root, 'fallback-at', String(at));
  await press(button(root, '保存阈值')); assert.equal(writes()[0].options.body.at, at); assert.equal(field(root, 'fallback-at').value, String(storedAt), 'the field shows what the re-read returned, not the typed draft'); assert.equal(calls.at(-1).options, undefined);
  await press(button(root, '清除设置')); assert.deepEqual(writes()[1].options.body, { clear: true }); assert.equal(calls.at(-1).options, undefined); assert.match(root.textContent, /还没设置备用模型/);
});
for (const status of [400, 409]) test(`save ${status} keeps backend words and draft`, async t => {
  const { root } = await setup(t, { fallback: { brain, at: 95 }, writeError: Object.assign(Error(`原话-${status}`), { status }) }); await change(root, 'fallback-at', '50');
  await press(button(root, '保存阈值')); assert.match(root.textContent, new RegExp(`原话-${status}`)); assert.equal(field(root, 'fallback-at').value, '50');
});
test('shared synchronous save lock prevents a double write and re-read happens only after write settles', async t => {
  const gate = deferred(), { root, calls, writes, locked } = await setup(t, { fallback: { brain, at: 95 }, gate }); await change(root, 'fallback-at', '50');
  const save = button(root, '保存阈值');
  await act(async () => { save.click(); save.click(); }); assert.equal(writes().length, 1); assert.equal(locked(), true); assert.equal(calls.length, 3);
  await settled(() => gate.resolve()); assert.equal(locked(), false); assert.equal(calls.length, 4);
});
test('late catalog reply from an old device revision is ignored', async t => {
  const { root, controls, revision } = await setup(t); const pending = deferred();
  await click(button(root, '设置备用模型'));
  controls.catalogGate = pending; controls.providers = [{ ...providers[0], name: 'Late invalid name' }];
  await click(button(root, '刷新列表')); revision(); await settled(() => pending.resolve());
  assert.doesNotMatch(root.textContent, /Late invalid name/);
  assert.match(root.textContent, /Claude/);
});

const Header = load('ConversationHeader.jsx'), Row = load('WindowRow.jsx');
const resetsAt = new Date(2026, 10, 12, 4, 51).toISOString();
const quotaSwap = { from: { runner: 'claude', provider: 'claude', model: 'claude-sonnet-4-6' }, to: brain, provider: 'claude', resetsAt, state: 'away' };
async function markup(Component, props) {
  const view = await mount(h(Component, props)), html = view.container.innerHTML.replace(/ id="_r_[^"]*_"/g, '');
  await view.unmount(); return html;
}
for (const Component of [Header, Row]) test(`${Component.name} keeps ordinary markup and places swap after the complete issue list`, async () => {
  const props = { name: 'Sample', displayName: 'Sample', presentation: { name: 'Sample' }, status: 'idle' };
  const render = extra => markup(Component, { ...props, ...extra });
  assert.equal(await render({ quotaSwap: null }), await render({})); assert.doesNotMatch(await render({}), /quota-swap-label/);
  const html = await render({ quotaSwap, humanReviewHold: { reason: 'cybersecurity' }, modelFailure: { message: 'model error' } });
  assert.ok(html.indexOf('被判停着') < html.indexOf('模型报错'));
  assert.ok(html.indexOf('模型报错') < html.indexOf('额度换用'));
  assert.match(html, /class="quota-swap-label"/); assert.ok(html.includes(quotaSwapLabel(quotaSwap)));
});
for (const Component of [Header, Row]) test(`${Component.name} shows only the four words for a model failure, never its message`, async () => {
  const message = 'Failed to authenticate: this login reached its time limit and cannot be renewed. Run `claude auth login` to sign in again';
  const html = await markup(Component, { name: 'Sample', displayName: 'Sample', presentation: { name: 'Sample' }, status: 'model-error', modelFailure: { message, at: '2026-11-21T06:28:00Z' } });
  assert.match(html, /class="human-review-hold-label">模型报错<\/small>/);
  assert.doesNotMatch(html, /Failed to authenticate|time limit/);
});
test('shared time extraction preserves quota hold output, including date and local 24-hour minute', () => {
  assert.equal(humanReviewHoldLabel({ reason: 'quota', releaseAt: resetsAt }), '额度用完 · 11/12 04:51重置');
  assert.equal(quotaSwapLabel(null), ''); assert.match(quotaSwapLabel(quotaSwap), /额度换用 · 原来是 Claude · claude-sonnet-4-6 · 约 11\/12 04:51 换回/);
  assert.equal(providerRunner('claude'), 'claude'); for (const provider of ['codex', 'api', 'unknown']) assert.equal(providerRunner(provider), 'pi');
});
