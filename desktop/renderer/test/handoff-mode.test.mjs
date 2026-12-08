import test from 'node:test';
import assert from 'node:assert/strict';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { load, mounted, nodes, text, flush } from './board-test-harness.mjs';
import { handoffModes, defaultHandoffMode } from '../src/handoffModes.js';
import { openingFixture, openingLogin } from './login-window-opening-fixture.mjs';

const Selector = load('HandoffModeSelector.jsx');
for (const mode of handoffModes) test(`handoff selector labels, explains and emits ${mode.value}`, () => {
  const changed = [], props = { id: 'mode', label: '交接模式', options: handoffModes, value: mode.value, onChange: value => changed.push(value) };
  const tree = Selector(props), inputs = nodes(tree).filter(node => node.type === 'input');
  assert.equal(inputs.length, 3); assert.deepEqual(inputs.filter(input => input.props.checked).map(input => input.props.value), [mode.value]);
  const html = renderToStaticMarkup(React.createElement(Selector, props));
  for (const option of handoffModes) { assert.ok(html.includes(option.description)); assert.ok(html.includes(`mode-${option.value}-hint`)); }
  inputs.find(input => input.props.value === mode.value).props.onChange(); assert.deepEqual(changed, [mode.value]);
  assert.ok(nodes(Selector({ ...props, disabled: true })).filter(node => node.type === 'input').every(input => input.props.disabled));
});

test('handoff defaults read workspace defaultCompactKind, never workspace id or name', () => {
  assert.equal(defaultHandoffMode({ id: 'my-buddy', companion: true, defaultCompactKind: 'work-companion' }), 'work-companion');
  assert.equal(defaultHandoffMode({ id: 'companion', companion: false, defaultCompactKind: 'work' }), 'work');
  assert.equal(defaultHandoffMode({ id: 'companion' }), 'work');
  assert.equal(defaultHandoffMode({ id: 'frontend', defaultCompactKind: 'unknown' }), 'work');
  assert.equal(defaultHandoffMode(null), 'work');
  assert.equal(defaultHandoffMode(undefined), 'work');
});

for (const mobile of [false, true]) test(`window settings ${mobile ? 'mobile' : 'desktop'} saves mode with the existing lock and server value`, async t => {
  let release, failed = false; const writes = [];
  const h = mounted('WindowSettings.jsx', { mobile, name: '样鼠', permissions: 'ask', compactKind: 'work', onClose() {}, onSave: value => { writes.push(value); return new Promise((resolve, reject) => { release = () => failed ? reject(Error('保存失败')) : resolve(value); }); } });
  t.after(h.close); h.render(); await flush();
  const mode = () => nodes(h.render()).find(node => node.type?.name === 'HandoffModeSelector');
  const pending = mode().props.onChange('work-companion');
  assert.equal(mode().props.disabled, true); assert.equal(mode().props.value, 'work');
  await mode().props.onChange('companion'); assert.equal(writes.length, 1);
  failed = true; release(); await pending; assert.match(text(h.render()), /保存失败/); assert.equal(mode().props.value, 'work');
  failed = false; const retry = mode().props.onChange('work-companion'); release(); await retry;
  h.render({ compactKind: 'work-companion' }); assert.equal(mode().props.value, 'work-companion');
  assert.deepEqual(JSON.parse(JSON.stringify(writes)), [{ compactKind: 'work-companion' }, { compactKind: 'work-companion' }]);
});

for (const value of handoffModes.map(mode => mode.value)) test(`login new main sends ${value}, without putting mode into launch options`, async t => {
  const h = openingFixture({ workspaceId: 'other' }); t.after(() => h.flow.dispose()); await h.flow.connect();
  h.flow.setLaunch('compactKind', value); await openingLogin(h.flow);
  const body = h.requests.find(row => row.route === '/api/login').body;
  assert.equal(body.compactKind, value); assert.equal(Object.hasOwn(h.flow.launchInput(), 'compactKind'), false);
});
for (const side of [false, true]) test(`login ${side ? 'side' : 'replacement'} omits handoff mode`, async t => {
  const h = openingFixture({ windowId: side ? '' : 'main' }); t.after(() => h.flow.dispose()); await h.flow.connect();
  if (side) { h.flow.opening.set('windowKind', 'side'); h.flow.opening.set('topic', '新主题'); }
  h.flow.setLaunch('compactKind', 'work-companion'); await openingLogin(h.flow);
  assert.equal(Object.hasOwn(h.requests.find(row => row.route === '/api/login').body, 'compactKind'), false);
});

test('login workspace switch resets the mode to the new workspace defaultCompactKind', async t => {
  const h = openingFixture(); t.after(() => h.flow.dispose()); await h.flow.connect();
  h.flow.setWorkspaces([
    ...h.flow.state.workspaces,
    { id: 'my-buddy', companion: true, defaultCompactKind: 'work-companion', windows: [] },
    { id: 'companion', companion: false, defaultCompactKind: 'work', windows: [] },
  ]);
  await h.flow.chooseWorkspace('my-buddy'); assert.equal(h.flow.state.compactKind, 'work-companion');
  h.flow.setLaunch('compactKind', 'companion'); await h.flow.chooseWorkspace('companion'); assert.equal(h.flow.state.compactKind, 'work');
  await h.flow.chooseWorkspace('other'); assert.equal(h.flow.state.compactKind, 'work');
});

test('onboarding header and progress follow the chosen workspace defaultCompactKind', t => {
  const Onboarding = load('Onboarding.jsx');
  const saved = [];
  const base = {
    save: next => saved.push(next),
    client: { deviceId: 'local' },
    devices: [{ id: 'local', name: '这台电脑', kind: 'local', state: 'ready' }],
    source: { retry() {} },
    onSelectDevice() {}, onHome() {}, onSettings() {}, onLogin() {}, onReady() {}, onTour() {}, onFinish() {}, onFullGuide() {},
  };
  const chooseStep = Onboarding({ ...base, record: { version: 1, state: 'active', step: 'workspace', deviceId: 'local', workspaceId: '', compactKind: null, defaultCompactKind: null } });
  const chooser = nodes(chooseStep).find(node => node.type?.name === 'OnboardingWorkspace');
  chooser.props.onChoose('my-buddy', { id: 'my-buddy', companion: true, defaultCompactKind: 'work-companion' });
  assert.equal(saved[0].defaultCompactKind, 'work-companion');
  assert.equal(saved[0].compactKind, null);

  const companionModel = Onboarding({ ...base, record: saved[0] });
  assert.match(text(companionModel), /3 \/ 8 .*向量 key/);

  const workModel = Onboarding({ ...base, record: { ...saved[0], workspaceId: 'companion', defaultCompactKind: null } });
  assert.match(text(workModel), /3 \/ 7 /);
  assert.doesNotMatch(text(workModel), /向量 key/);
});
