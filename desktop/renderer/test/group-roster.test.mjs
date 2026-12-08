import test from 'node:test';
import assert from 'node:assert/strict';
import React from 'react';
import { selectableMembers, mentionMembers } from '../src/mentions.js';
import { all, button, click, dispatch, failOnConsoleErrors, load, mount, settled, submit, text, type } from './dom-harness.mjs';
import { appHarness } from './app-harness.mjs';

failOnConsoleErrors();
const roster = {
  bs: { displayName: 'B 副窗', workspace: 'B', side: { collected: false } },
  collected: { displayName: 'A 已收', workspace: 'A', side: { collected: true } },
  as: { displayName: 'A 副窗', workspace: 'A', side: { collected: false } },
  b: { displayName: 'B 主窗', workspace: 'B' },
  a: { displayName: 'A 主窗', workspace: 'A' },
  orphan: { displayName: '独立副窗', workspace: 'C', side: { collected: false } },
};
const ids = ['b', 'bs', 'a', 'as', 'orphan'], names = ids.map(id => roster[id].displayName);
const memberLabels = root => all(root, 'label').filter(node => node.querySelector('input[type="checkbox"]')).map(text);
const members = root => all(root, '[data-member]').map(node => node.dataset.member);
async function shown(t, file, props, name) {
  const view = await mount(React.createElement(load(file, name), props)); t.after(view.unmount);
  return view.container;
}

test('one structured roster filter preserves main order, puts each side next to its main and never guesses string identities', () => {
  assert.deepEqual(selectableMembers(roster).map(([id]) => id), ids);
  assert.deepEqual(Object.keys(roster), ['bs', 'collected', 'as', 'b', 'a', 'orphan']);
  const strings = { 'A · 已收': { displayName: 'A · 已收' }, 'A 主窗': { displayName: 'A 主窗' } };
  assert.deepEqual(selectableMembers(strings).map(([id]) => id), Object.keys(strings));
  const duplicate = { ...roster, collected: { ...roster.collected, displayName: roster.a.displayName } };
  assert.equal(mentionMembers(duplicate).find(member => member.id === 'a').token, 'a', 'hidden duplicate still affects actual backend addressing');
});

test('actual mention picker, interjection settings and group creation expose the same visible window order', async t => {
  const picker = await shown(t, 'MentionPicker.jsx', { agents: roster, onSelect() {} });
  await click(button(picker, '唤醒群成员'));
  assert.deepEqual(all(picker, '[role="menuitem"]').map(text), names);
  const writes = [];
  const interjection = await shown(t, 'GroupInterjectionDialog.jsx', { group: 'app', name: '工单群', agents: roster, profile: { name: '你' }, api: async (_route, options) => {
    if (options.method === 'PUT') writes.push(options.body);
    return { groups: { app: { senders: ['human', 'collected'], fallbackMinutes: 10 } } };
  } });
  const entry = button(interjection, '工单群插话设置'); assert.equal(text(entry), '', 'entry is an accessible icon, not the old text button');
  await click(entry); await settled();
  assert.deepEqual(memberLabels(interjection), ['你', ...names]);
  await type(all(interjection, 'input').find(node => node.getAttribute('inputmode') === 'numeric'), '21');
  await submit(interjection.querySelector('form')); await settled();
  assert.deepEqual(writes, [{ group: 'app', senders: ['human', 'collected'], fallbackMinutes: 21 }], 'hidden collected member is not removed from saved configuration');
  const create = await shown(t, 'SidebarCreateDialog.jsx', { kind: 'group', connected: true, agents: roster, onClose() {} });
  assert.deepEqual(memberLabels(create), names);
});

test('desktop top hides every side window while shared mobile membership keeps its existing roster', async t => {
  assert.deepEqual(members(await shown(t, 'ConversationHeader.jsx', { agents: roster, connected: true }, 'GroupMembers')), ['b', 'a']);
  assert.deepEqual(load('ConversationHeader.jsx', 'groupMembers')({ agents: roster, connected: true }).map(member => member.id), Object.keys(roster));
  const phone = await shown(t, '../mobile/MobileCrewHeader.jsx', { name: '新的工单群名', connected: true, crew: { agents: roster, rooms: {}, avatars: {}, orders: [], ordersReady: true } });
  assert.deepEqual(members(phone), Object.keys(roster));
  assert.match(text(phone), /新的工单群名/);
});

test('right-click on an inactive device group activates its actual App owner before offering writes', async t => {
  const a = await appHarness(t); t.after(() => localStorage.clear());
  const local = a.app('local');
  await click(button(local, 'group')); await a.settle();
  assert.equal(a.app('B').hidden, true);
  const row = local.querySelector('[data-sidebar-device="B"] button.session');
  assert.ok(row, 'B lists its group in the visible sidebar');
  const opened = await dispatch(row, new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 20, clientY: 30, button: 2 })); await a.settle();
  assert.equal(opened.defaultPrevented, true);
  assert.equal(a.app('B').hidden, false, 'meeting rename rejects writes from inactive owners');
  assert.equal(local.hidden, true);
  assert.equal(a.app('B').querySelector('[role="menu"][aria-label="群聊菜单"]')?.matches(':popover-open'), true, 'the writes are offered by the owner that just became active');
});
