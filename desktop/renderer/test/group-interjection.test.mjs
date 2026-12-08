import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import React from 'react';
import { load, mount, settle, click, type, submit, dispatch, all, button, text } from './dom-harness.mjs';

const GroupInterjectionDialog = load('GroupInterjectionDialog.jsx');
const defaults = () => ({ groups: { app: { senders: ['human'], fallbackMinutes: 10 }, home: { senders: [], fallbackMinutes: 10 } } });
const plain = value => JSON.parse(JSON.stringify(value));
const boxes = root => all(root, 'input[type="checkbox"]');
const box = (root, id) => boxes(root).find(node => node.value === id);
const toggle = root => root.querySelector('[role="switch"]');
const minutes = root => root.querySelector('input[inputmode="numeric"]');
const dialogs = root => all(root, 'dialog');
const labels = root => all(root, 'label').map(text);
const save = root => submit(root.querySelector('dialog form'));
async function check(root, id, checked) { if (box(root, id).checked !== checked) await click(box(root, id)); }

async function fixture(api, extra = {}) {
  const props = { api, group: 'app', name: 'App 群', profile: { name: 'Example User' }, agents: { pilot: { displayName: 'Pilot Window' }, system: { displayName: 'System Window' } }, ...extra };
  const view = await mount(React.createElement(GroupInterjectionDialog, props));
  view.update = next => view.rerender(React.createElement(GroupInterjectionDialog, { ...props, ...next }));
  return view;
}
async function open(view, name = 'App 群') { await click(button(view.container, `${name}插话设置`)); await settle(); }

for (const group of ['app', 'home']) test(`${group} saves only its sender identifiers and off means null; old identifiers remain removable`, async t => {
  const data = defaults(), writes = [];
  data.groups[group].senders = ['retired-id', 'system'];
  const view = await fixture(async (_route, options) => {
    if (options.method === 'PUT') writes.push(plain(options.body));
    return data;
  }, { group, messages: [{ sender: 'builder-id', displayName: 'Builder Display' }, { sender: 'system', displayName: 'System Display' }], members: ['Not A Sender'] });
  t.after(view.unmount);
  const root = view.container;
  await open(view);
  assert.equal(box(root, 'retired-id').checked, true);
  assert.ok(labels(root).includes('retired-id'));
  assert.equal(box(root, 'system'), undefined);
  assert.doesNotMatch(text(root), /System Window|System Display|Not A Sender/);
  await check(root, 'retired-id', false);
  assert.equal(box(root, 'retired-id').checked, false, 'unselected old id stays available until the dialog closes');
  const id = group === 'app' ? 'pilot' : 'builder-id';
  assert.ok(labels(root).includes(group === 'app' ? 'Pilot Window' : 'Builder Display'));
  if (group === 'app') assert.ok(labels(root).includes('Example User'));
  await check(root, id, true); await click(toggle(root)); await settle();
  assert.equal(dialogs(root).length, 1, 'the fallback switch does not submit the form'); assert.deepEqual(writes, []);
  await save(root); await settle();
  assert.deepEqual(writes, [{ group, senders: [id], fallbackMinutes: null }]);
  assert.equal(dialogs(root).length, 0);
});

test('loading and read failure expose no fake default or editable fields; retry reads the server value', async t => {
  let reject, calls = 0;
  const view = await fixture(() => ++calls === 1 ? new Promise((_yes, no) => { reject = no; }) : Promise.resolve({ groups: { app: { senders: [], fallbackMinutes: 27 } } }));
  t.after(view.unmount);
  const root = view.container;
  await open(view);
  assert.match(text(root), /正在读取/); assert.equal(minutes(root), null); assert.equal(boxes(root).length, 0); assert.equal(button(root, '保存'), undefined);
  reject(Error('read unavailable')); await settle();
  assert.match(text(root), /读取失败：read unavailable/);
  assert.doesNotMatch(text(root), /10/); assert.equal(minutes(root), null); assert.equal(toggle(root), null);
  assert.equal(all(root, 'input').some(node => node.value === '10'), false);
  await click(button(root, '重试')); await settle();
  assert.equal(minutes(root).value, '27'); assert.equal(calls, 2);
});

test('save failure keeps the dialog and draft, prevents duplicate writes and guards every close path while pending', async t => {
  let reject, writes = 0;
  const view = await fixture(async (_route, options) => options.method === 'PUT' ? (writes++, new Promise((_yes, no) => { reject = no; })) : defaults());
  t.after(view.unmount);
  const root = view.container;
  await open(view); await check(root, 'pilot', true); await type(minutes(root), '23');
  await save(root); await save(root); assert.equal(writes, 1);
  assert.equal(button(root, '关闭插话设置').disabled, true);
  await click(button(root, '取消'));
  const cancel = await dispatch(dialogs(root)[0], new Event('cancel', { cancelable: true }));
  assert.equal(cancel.defaultPrevented, true);
  assert.equal(dialogs(root).length, 1);
  reject(Error('disk unavailable')); await settle();
  assert.equal(dialogs(root).length, 1, 'save failure must not close');
  assert.match(text(root), /保存失败：disk unavailable/);
  assert.equal(box(root, 'pilot').checked, true);
  assert.equal(minutes(root).value, '23'); assert.equal(button(root, '保存').disabled, false);
  await click(button(root, '取消')); assert.equal(dialogs(root).length, 0);
});

test('bad minutes show an immediate field error and never send PUT; disabled fallback ignores stale bad input', async t => {
  const writes = [];
  const view = await fixture(async (_route, options) => { if (options.method === 'PUT') writes.push(plain(options.body)); return defaults(); });
  t.after(view.unmount);
  const root = view.container;
  await open(view);
  for (const invalid of ['', '0', '-3', '1.5', 'no', '1e3', 'Infinity', '9007199254740993']) {
    await type(minutes(root), invalid);
    assert.equal(minutes(root).getAttribute('aria-invalid'), 'true', invalid);
    assert.equal(text(root.querySelector('[role="alert"]')), '请输入大于 0 的整数分钟数。');
    await save(root); await settle(); assert.equal(writes.length, 0, invalid);
  }
  await click(toggle(root)); await save(root); await settle();
  assert.equal(writes[0].fallbackMinutes, null);
});

test('turning fallback on from a persisted null uses the default 10 only after a successful read', async t => {
  const data = defaults(), writes = []; data.groups.app.fallbackMinutes = null;
  const view = await fixture(async (_route, options) => { if (options.method === 'PUT') writes.push(plain(options.body)); return data; });
  t.after(view.unmount);
  const root = view.container;
  await open(view); assert.equal(minutes(root), null); assert.equal(toggle(root).getAttribute('aria-checked'), 'false');
  await click(toggle(root)); assert.equal(minutes(root).value, '10'); await save(root); await settle();
  assert.deepEqual(writes, [{ group: 'app', senders: ['human'], fallbackMinutes: 10 }]);
});

test('cancelled reads and unmounted writes cannot affect a later dialog session', async () => {
  let resolveRead, resolveWrite, reads = 0;
  const view = await fixture((_route, options) => options.method === 'PUT' ? new Promise(yes => { resolveWrite = yes; }) : ++reads === 1 ? new Promise(yes => { resolveRead = yes; }) : Promise.resolve({ groups: { app: { senders: ['pilot'], fallbackMinutes: 42 } } }));
  const root = view.container;
  await open(view); await click(button(root, '取消')); await open(view);
  resolveRead(defaults()); await settle(); assert.equal(minutes(root).value, '42');
  assert.equal(box(root, 'pilot').checked, true);
  await save(root); await view.unmount(); resolveWrite(defaults()); await settle();
});

test('replacing the settings read during a save does not unlock the form early or show the old failure', async t => {
  let reject, writes = 0;
  const view = await fixture((_route, options) => options.method === 'PUT'
    ? (writes++, new Promise((_yes, no) => { reject = no; })) : Promise.resolve(defaults()));
  t.after(view.unmount);
  const root = view.container;
  await open(view); await type(minutes(root), '23');
  await save(root); const failFirst = reject;
  await view.update({ api: async (_route, options) => {
    if (options.method === 'PUT') writes++;
    const data = defaults(); data.groups.app.fallbackMinutes = 42; return data;
  } });
  await settle();
  assert.equal(minutes(root).value, '42');
  await save(root); await settle();
  assert.equal(writes, 1, '回执未到时，读取换代不能让第二次保存穿过');
  failFirst(new Error('old save failed')); await settle();
  assert.equal(dialogs(root).length, 1);
  assert.doesNotMatch(text(root), /old save failed/);
  assert.equal(button(root, '保存').disabled, false);
  await save(root); await settle();
  assert.equal(writes, 2); assert.equal(dialogs(root).length, 0);
});

test('desktop wires one settings entry per actual group heading, without adding a mobile entry', () => {
  const main = readFileSync(new URL('../src/main.jsx', import.meta.url), 'utf8');
  assert.match(main, /homeGroup.enabled && <GroupInterjectionDialog key="home" api=\{api\} group="home" name=\{homeGroup.name \|\| '家里的群'\} messages=\{homeGroup.messages\}/);
  assert.match(main, /<GroupInterjectionDialog key="app" api=\{api\} group="app" name=\{name\} profile=\{crew.profile\} agents=\{roster\}/);
  assert.equal((main.match(/<GroupInterjectionDialog /g) || []).length, 2);
  assert.doesNotMatch(readFileSync(new URL('../mobile/MobileCrewHeader.jsx', import.meta.url), 'utf8'), /GroupInterjectionDialog/);
});
