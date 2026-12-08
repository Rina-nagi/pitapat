import test from 'node:test';
import assert from 'node:assert/strict';
import React from 'react';
import LoginFlow from '../src/LoginFlow.js';
import ImportFlow from '../src/ImportFlow.js';
import { load, mount, settle, click, dispatch, all, button, text } from './dom-harness.mjs';

const LoginDialog = load('LoginDialog.jsx'), ImportDialog = load('ImportDialog.jsx');
const workspaces = [{ id: 'sample', displayName: '样张', windows: ['sample'] }], windows = { sample: { runner: 'claude', displayName: '样鼠', launchReady: true, state: 'idle' } };
const device = { id: 'sample', kind: 'local', state: 'ready', capabilities: ['login'] };
const client = { deviceId: 'sample', device: () => device, revision: () => 0, bridge: {} };
const cancel = dialog => dispatch(dialog, new Event('cancel', { cancelable: true }));
const beforeUnload = () => dispatch(window, new Event('beforeunload', { cancelable: true }));
const footerButtons = root => all(root.querySelector('footer'), 'button').map(node => text(node).trim());

for (const state of ['idle', 'busy', 'cancelling', 'disconnected']) for (const input of ['mount', 'cross', 'escape', 'unmount']) test(`login lifecycle ${state} × ${input}`, async () => {
  let connected = 0, disposed = 0, closed = 0; const cancelled = [];
  const flow = new LoginFlow({ client, transport: {}, workspaces, windows });
  flow.connect = () => connected++; flow.dispose = () => disposed++;
  flow.cancel = async force => { cancelled.push(force); return state !== 'cancelling'; };
  flow.update({ busy: state !== 'idle', cancelling: state === 'cancelling', disconnected: state === 'disconnected' });
  const props = { flow, client, workspaces, windows, skipDevice: true, onClose: () => closed++ };
  const view = await mount(React.createElement(LoginDialog, props)), root = view.container;
  assert.equal(connected, 1); await view.rerender(React.createElement(LoginDialog, props)); assert.equal(connected, 1);
  const cross = button(root, '关闭登录');
  assert.equal(cross.disabled, state === 'cancelling');
  if (input === 'cross') { await click(cross); await settle(); }
  if (input === 'escape') { const event = await cancel(root.querySelector('dialog.login-shell')); await settle(); assert.equal(event.defaultPrevented, true); }
  const invoked = input === 'escape' || input === 'cross' && state !== 'cancelling';
  assert.deepEqual(cancelled, invoked ? [true] : []); assert.equal(closed, invoked && state !== 'cancelling' ? 1 : 0);
  await view.unmount(); assert.equal(disposed, 1);
});

for (const state of ['idle', 'busy', 'compression', 'closeAfterCancel']) for (const input of ['cross', 'escape', 'beforeunload', 'unmount']) test(`import lifecycle ${state} × ${input}`, async () => {
  let disposed = 0, closed = 0, cancelled = 0;
  const flow = new ImportFlow({ bridge: {}, windows, workspaces, windowId: 'sample' });
  flow.dispose = () => disposed++; flow.cancelCompression = () => cancelled++;
  flow.patch({ step: state === 'idle' ? 0 : 4, busy: state === 'idle' ? '' : 'importing', compression: ['compression', 'closeAfterCancel'].includes(state) ? { id: 'item', phase: 'running', completed: 0, totalChunks: 2 } : null, results: [{ id: 'item', kind: 'compression', title: '合成会话', text: '压缩中' }] });
  const view = await mount(React.createElement(ImportDialog, { flow, client, windows, workspaces, onClose: () => closed++ })), root = view.container;
  const cross = () => button(root, '关闭导入');
  assert.equal(cross().disabled, state === 'busy');
  if (state === 'closeAfterCancel') { await click(cross()); await click(button(root, '取消并关闭')); assert.equal(cancelled, 1); assert.ok(button(root, '正在取消…').disabled); }
  if (input === 'cross') await click(cross());
  if (input === 'escape') assert.equal((await cancel(root.querySelector('dialog'))).defaultPrevented, true);
  if (input === 'beforeunload') assert.equal((await beforeUnload()).defaultPrevented, !!flow.state.compression);
  const requested = input !== 'unmount';
  assert.equal(!!root.querySelector('[role="alertdialog"]'), state === 'closeAfterCancel' || state === 'compression' && requested);
  assert.equal(closed, state === 'idle' && ['cross', 'escape'].includes(input) ? 1 : 0);
  await view.unmount(); assert.equal(disposed, 1); assert.equal((await beforeUnload()).defaultPrevented, false);
});

test('login and import actions stay in the shared footer, never a second body footer', async () => {
  for (let step = 0; step < 5; step++) {
    const flow = new ImportFlow({ bridge: {}, windows, workspaces, windowId: 'sample' }); flow.patch({ step });
    const view = await mount(React.createElement(ImportDialog, { flow, client, windows, workspaces, onClose() {} })), root = view.container;
    assert.equal(all(root, 'footer').length, 1); assert.equal(root.querySelector('footer').className, 'ui-dialog-actions');
    assert.deepEqual(footerButtons(root), [...(step > 0 && step < 4 ? ['返回'] : []), ['继续', '继续', '读取会话', '导入选中的会话', '完成'][step]]);
    await view.unmount();
  }
  for (let step = 0; step < 4; step++) {
    const flow = new LoginFlow({ client, transport: {}, workspaces, windows }); flow.connect = () => {}; flow.update({ step });
    const view = await mount(React.createElement(LoginDialog, { flow, client, windows, workspaces, skipDevice: true, onClose() {} })), root = view.container;
    assert.equal(all(root, 'footer').length, 1); assert.deepEqual(footerButtons(root), [...(step ? ['返回'] : []), step === 3 ? '新建窗口' : '继续']);
    await view.unmount();
  }
});
