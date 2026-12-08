import test from 'node:test';
import assert from 'node:assert/strict';
import React from 'react';
import { mentionMembers, insertMention } from '../src/mentions.js';
import { act, all, button, click, dispatch, failOnConsoleErrors, load, mount, settled, submit, type } from './dom-harness.mjs';

failOnConsoleErrors();
async function shown(t, file, props) {
  const Component = load(file), view = await mount(React.createElement(Component, props)); t.after(view.unmount);
  return { root: view.container, rerender: next => view.rerender(React.createElement(Component, Object.assign(props, next))) };
}
const rightClick = node => dispatch(node, new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 10, clientY: 20, button: 2 }));

test('mention picker opens an avatar/name list, inserts the chosen token and closes; group has no model controls', async t => {
  const selected = [], { root, rerender } = await shown(t, 'MentionPicker.jsx', { agents: { one: { displayName: 'One' }, two: { displayName: 'Two' } }, avatars: { one: 'blob:one' }, onSelect: value => selected.push(value) });
  assert.equal(root.querySelector('[role="menu"]') === null, true);
  await click(button(root, '唤醒群成员')); assert.equal(all(root, '[role="menuitem"]').length, 2);
  assert.ok(all(root, 'img').some(n => n.getAttribute('src') === 'blob:one'));
  await click(button(root, 'Two')); assert.deepEqual(selected, ['Two']); assert.equal(root.querySelector('[role="menu"]') === null, true);
  await rerender({ disabled: true }); assert.equal(button(root, '唤醒群成员').disabled, true);
});
test('mention insertion replaces selection, preserves suffix and disambiguates duplicate display names', () => {
  assert.deepEqual(insertMention('ask old next', 4, 7, 'One'), { text: 'ask @One  next', cursor: 9 });
  assert.deepEqual(insertMention('hello', 5, 5, 'One'), { text: 'hello @One ', cursor: 11 });
  assert.deepEqual(mentionMembers({ a: { displayName: 'Same' }, b: { displayName: 'Same' } }).map(m => m.token), ['a', 'b']);
});
test('group member context actions open existing dialogs and busy/offline members cannot be archived', async t => {
  let calls = 0;
  const renamed = [], rename = async value => { renamed.push(value); }, archive = async () => { calls++; };
  const { root, rerender } = await shown(t, 'GroupMemberMenu.jsx', { name: 'One', status: 'idle', onRename: rename, onArchive: archive });
  const label = root.querySelector('.group-member-label'), menu = () => all(root, '[role="menu"]').find(node => node.matches(':popover-open'));
  assert.equal((await rightClick(label)).defaultPrevented, true); assert.ok(menu(), 'right click opens the member menu');
  const renameDialog = () => root.querySelector('dialog.rename-dialog');
  await click(button(menu(), '重命名')); assert.ok(renameDialog()); await click(button(renameDialog(), '取消')); assert.equal(renameDialog() === null, true);
  await rightClick(label); assert.ok(menu(), 'right click opens the member menu again'); await click(button(menu(), '重命名'));
  await type(renameDialog().querySelector('input'), 'Uno'); await submit(renameDialog().querySelector('form')); await settled();
  assert.deepEqual(renamed, ['Uno'], 'the dialog saves through this member\'s rename'); assert.equal(renameDialog() === null, true);
  const dialogForArchive = () => root.querySelector('dialog[aria-labelledby="archive-title"]');
  await rightClick(label); assert.ok(menu(), 'right click opens the member menu for archive'); await click(button(menu(), '归档')); assert.ok(dialogForArchive()); assert.equal(calls, 0);
  for (const status of ['stuck', 'needs_input']) { await rerender({ status }); assert.equal(button(root, '归档').disabled, true); }
  await rerender({ status: 'busy' }); assert.equal(button(root, '归档').disabled, true);
  const confirm = () => button(dialogForArchive(), '确认归档');
  assert.equal(confirm().disabled, true); await click(confirm()); await settled(); assert.equal(calls, 0);
  await rerender({ status: 'idle' }); const enabled = confirm();
  await act(async () => { enabled.click(); enabled.click(); }); await settled();
  assert.equal(calls, 1); assert.equal(dialogForArchive() === null, true);
  await rerender({ pending: true }); assert.equal(button(root, '归档').disabled, true);
});
