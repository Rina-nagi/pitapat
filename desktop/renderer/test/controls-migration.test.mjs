import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { controlComponents, controlScopes, checkControlScopes } from './control-scope.mjs';
import { controlNodes, controlReact } from './control-fixture.mjs';
import { checkNativeButtons, readNativeFile } from './native-button-contract.mjs';
const read = file => readFileSync(new URL(`../${file}`, import.meta.url), 'utf8');

test('原生按钮统一门：所有JSX新增原生button都走同一份冻结账检查', () => {
  assert.deepEqual(checkNativeButtons(), []);
});

test('only migrated control scopes require shared components, including login while leaving unrelated controls alone', () => {
  assert.deepEqual(checkControlScopes(), []);
  assert.doesNotMatch(read('src/login.css'), /login-primary|login-secondary/);
  assert.deepEqual(controlScopes.filter(entry => entry.file.includes('Login')).map(entry => entry.file), ['src/LoginDialog.jsx', 'src/LoginDialog.jsx', 'src/LoginDialog.jsx', 'src/LoginDialog.jsx', 'src/LoginDialog.jsx', 'src/LoginDialog.jsx', 'src/LoginApiSettings.jsx', 'src/LoginPrompt.jsx', 'src/LoginProviderChoices.jsx', 'src/LoginProviderChoices.jsx', 'src/LoginNotification.jsx', 'src/LoginExpiryBanner.jsx']);
  assert.deepEqual(controlScopes.filter(entry => entry.file === 'src/DeviceConnectionStatus.jsx').map(entry => entry.start), ['<span className="device-retry">']);
  const status = read('src/DeviceConnectionStatus.jsx');
  assert.match(status, /<button type="button" className="device-copy-command"/);
  const copy = status.replace('className="device-copy-command"', 'className="device-copy-command" data-negative-control="native-copy"');
  assert.deepEqual(checkControlScopes(controlScopes, controlComponents, file => file === 'src/DeviceConnectionStatus.jsx' ? copy : read(file)), []);
});
for (const file of ['src/WindowSettings.jsx', 'src/ApprovalCard.jsx']) test(`raw button cannot enter migrated scope ${file}`, () => {
  const scope = controlScopes.find(entry => entry.file === file);
  const anchor = file === 'src/WindowSettings.jsx' ? '<p className="profile-description">' : scope.start;
  assert.ok(read(file).includes(anchor));
  const altered = read(file).replace(anchor, `${anchor}<button>绕过组件</button>`);
  assert.ok(checkNativeButtons(name => name === file ? altered : readNativeFile(name)).some(issue => issue.includes('原生 button')));
});
test('sidebar tabs and selectable rows both reject newly added raw buttons through the native gate', () => {
  const source = read('src/DesktopSidebar.jsx');
  const anchor = '<SegmentedControl className="tabs" pill aria-label="侧栏分类">';
  assert.ok(source.includes(anchor));
  const tabs = source.replace(anchor, anchor + '<button>变异</button>');
  assert.ok(checkNativeButtons(name => name === 'src/DesktopSidebar.jsx' ? tabs : readNativeFile(name)).some(issue => /src\/DesktopSidebar\.jsx:\d+.*原生 button/.test(issue)));
  assert.ok(checkNativeButtons(name => name === 'src/WindowRow.jsx' ? read(name) + '\nconst selectableRow = <button>列表行</button>;' : readNativeFile(name)).some(issue => /src\/WindowRow\.jsx:\d+.*原生 button/.test(issue)));
  assert.ok(!controlScopes.some(entry => entry.file === 'src/WindowRow.jsx'));
});
test('profile sync permits exactly its native checkbox, not arbitrary settings inputs', () => {
  assert.deepEqual(checkControlScopes(), []);
  const file = 'src/GlobalSettingsPage.jsx', source = read(file), anchor = '<h1>全局设置</h1>';
  const changed = source.replace(anchor, anchor + '<input type="text" />');
  assert.ok(checkControlScopes(controlScopes, controlComponents, name => name === file ? changed : read(name)).includes(`${file} 已迁移范围出现原生 input`));
});
test('invalid control scope or marker is a broken registry, not a silently empty scan', () => {
  assert.throws(() => checkControlScopes([{ ...controlScopes[0], start: 'missing-scope' }]), /名单读坏/);
  assert.throws(() => checkControlScopes(controlScopes, [{ ...controlComponents[0], marker: 'missing-marker' }]), /名单读坏/);
  assert.throws(() => checkControlScopes([{ ...controlScopes[0], file: 'src/missing.jsx' }]), /名单读坏/);
});
test('presentation traversal executes controls and rejects hooks with the component name', () => {
  const hooks = controlReact(React);
  function Button(props) { return React.createElement('button', props); }
  assert.equal(controlNodes(React.createElement(Button, { 'data-ui-control': 'button' }))[0].type, 'button');
  function Switch() { hooks.useState(false); return null; }
  assert.throws(() => controlNodes(React.createElement(Switch)), /共享控件 Switch 使用了 hook useState/);
});
test('callback fixture preserves supplied hooks and real React, memoizes missing fake callbacks, and keeps presentation hooks forbidden', () => {
  const ref = { current: undefined }, first = () => 'first', next = () => 'next';
  const hooks = controlReact({ ...React, useRef: () => ref });
  assert.equal(hooks.useCallback(first, ['same']), first);
  assert.equal(hooks.useCallback(next, ['same']), first);
  assert.equal(hooks.useCallback(next, ['changed']), next);
  const calls = [], deps = [];
  const supplied = controlReact({ ...React, useRef() { throw Error('supplied callback must not use this ref'); }, useCallback(...args) { calls.push(args); return first; } });
  assert.equal(supplied.useCallback(next, deps), first);
  assert.deepEqual(calls, [[next, deps]]);
  const native = controlReact(React);
  function NativeCallback() {
    const value = native.useRef('native');
    return React.createElement('span', null, native.useCallback(() => value.current, [])());
  }
  assert.equal(renderToStaticMarkup(React.createElement(NativeCallback)), '<span>native</span>');
  function Switch() { hooks.useCallback(first, []); return null; }
  assert.throws(() => controlNodes(React.createElement(Switch)), /共享控件 Switch 使用了 hook useCallback/);
});
