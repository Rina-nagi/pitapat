import test from 'node:test';
import assert from 'node:assert/strict';
import { act, button, click, dispatch, failOnConsoleErrors, load, mountHook, settled } from './dom-harness.mjs';
import { appHarness } from './app-harness.mjs';

failOnConsoleErrors();
const useConversationMenu = load('useConversationMenu.js');

test('私聊「⋯」会话菜单：Esc 关并把焦点还给按钮，点外面也关，点「会话记录」关', async t => {
  const h = await appHarness(t);
  const app = h.app('local');
  await h.chooseWindow('local');
  const trigger = () => app.querySelector('[aria-label="会话菜单"]');
  const popup = () => app.querySelector('.menu-anchor .popup');
  await click(trigger()); await settled();
  assert.ok(popup(), 'menu opens');
  assert.equal(trigger().getAttribute('aria-expanded'), 'true');
  const escape = await dispatch(trigger(), new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
  assert.equal(popup(), null, 'Escape closes the menu');
  assert.equal(escape.defaultPrevented, true);
  assert.equal(document.activeElement, trigger(), 'focus goes back to the menu button');
  await click(trigger()); await settled();
  assert.ok(popup(), 'menu opens again');
  await dispatch(document.body, new PointerEvent('pointerdown', { bubbles: true, cancelable: true }));
  assert.equal(popup(), null, 'pressing outside closes the menu');
  await click(trigger()); await settled();
  await click(button(popup(), '会话记录')); await h.settle();
  assert.equal(popup(), null, 'choosing an item closes the menu');
});

test('从会话菜单开的新会话确认框，Esc、取消、写交接再开关掉以后焦点都回会话菜单键', async t => {
  const h = await appHarness(t, { statuses: { local: { capabilities: { resume: true }, compactKind: 'work' } } });
  const app = h.app('local');
  await h.chooseWindow('local');
  const trigger = () => app.querySelector('[aria-label="会话菜单"]');
  const ask = async () => {
    await click(trigger()); await settled();
    const item = button(app.querySelector('.menu-anchor .popup'), '新会话');
    await act(async () => item.focus()); await click(item); await settled();
    const dialog = document.querySelector('dialog[aria-labelledby="new-session-title"]');
    assert.ok(dialog, 'the choice dialog opens');
    return dialog;
  };
  await dispatch(await ask(), new Event('cancel', { cancelable: true })); await settled();
  assert.equal(document.activeElement, trigger(), 'Esc');
  await click(button(await ask(), '取消')); await settled();
  assert.equal(document.activeElement, trigger(), '取消');
  await click((await ask()).querySelector('[aria-labelledby="new-session-handoff"]')); await h.settle();
  assert.equal(document.activeElement, trigger(), '写交接再开');
});

test('切走的设备上开着的会话菜单退场：不接这台的 Esc、不抢焦点，切回去也不再冒出来', async t => {
  const h = await appHarness(t);
  await h.chooseWindow('local');
  await h.selectDevice('B');
  await h.chooseWindow('B');
  const away = h.app('B'), popup = () => away.querySelector('.menu-anchor .popup');
  await click(away.querySelector('[aria-label="会话菜单"]')); await settled();
  assert.ok(popup(), 'menu opens on B');
  await h.enabled('B', false);
  assert.equal(away.hidden, true, 'B stays mounted as a hidden pane');
  const focused = document.activeElement;
  const escape = await dispatch(document.body, new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
  assert.equal(escape.defaultPrevented, false, 'the hidden menu does not take Escape on this device');
  assert.equal(document.activeElement, focused, 'focus stays where it was');
  assert.equal(popup(), null, 'the menu on the device switched away is gone');
  await h.enabled('B', true);
  await h.selectDevice('B');
  assert.equal(popup(), null, 'coming back does not bring the menu back');
});

test('会话菜单换了窗口或页面（scope 变）就关，开着时点按钮本身只是开关', async t => {
  const trigger = { current: document.body.appendChild(document.createElement('button')) };
  t.after(() => trigger.current.remove());
  const hook = await mountHook(useConversationMenu, { trigger, scope: 'w1:conversation', active: true });
  t.after(hook.unmount);
  await settled(() => hook.current.toggle());
  assert.equal(hook.current.open, true);
  await hook.rerender({ scope: 'w1:conversation' });
  assert.equal(hook.current.open, true, 'same scope keeps it open');
  await hook.rerender({ scope: 'w2:conversation' });
  assert.equal(hook.current.open, false, 'another window closes it');
  await settled(() => hook.current.toggle());
  await settled(() => hook.current.toggle());
  assert.equal(hook.current.open, false, 'the button toggles it shut');
  await settled(() => hook.current.toggle());
  await hook.rerender({ scope: 'w2:conversation', active: false });
  assert.equal(hook.current.open, false, 'an inactive app shows no menu');
  await hook.rerender({ scope: 'w2:conversation', active: true });
  assert.equal(hook.current.open, false, 'reactivating does not reopen it');
});
