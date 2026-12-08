import test from 'node:test';
import assert from 'node:assert/strict';
import React from 'react';
import { act, button, click, failOnConsoleErrors, load, mount, settled, submit, type } from './dom-harness.mjs';

failOnConsoleErrors();
const h = React.createElement;
const deferred = () => { let resolve, reject; const promise = new Promise((a, b) => { resolve = a; reject = b; }); return { promise, resolve, reject }; };

async function dialog(t, props) {
  const Component = load('SidebarCreateDialog.jsx'), view = await mount(h(Component, props));
  t.after(view.unmount); await settled();
  const root = view.container;
  return {
    root,
    form: () => root.querySelector('form'),
    field: label => root.querySelector(`[aria-label="${label}"]`),
    label: name => [...root.querySelectorAll('label')].find(node => node.textContent === name),
    submitButton: () => root.querySelector('button[type="submit"]'),
    async update(next) { props = { ...props, ...next }; await view.rerender(h(Component, props)); await settled(); },
  };
}

test('workspace modal handles directory cancel, duplicate submit, failure retention and a later successful save', async t => {
  const calls = [], picks = []; let closed = 0, request;
  const d = await dialog(t, { kind: 'workspace', connected: true, onClose: () => closed++, pickDirectory: async current => { picks.push(current); return null; }, onCreateWorkspace: value => { calls.push(value); request = deferred(); return request.promise; } });
  await type(d.field('工作区名字'), 'My desk'); await type(d.field('默认工作文件夹'), '/tmp/desk');
  await click(button(d.root, '选择工作文件夹')); await settled(); assert.deepEqual(picks, ['/tmp/desk']); assert.equal(d.field('默认工作文件夹').value, '/tmp/desk');
  await act(async () => { d.form().requestSubmit(); d.form().requestSubmit(); }); assert.equal(calls.length, 1);
  await act(async () => { request.reject(new Error('Cannot save')); }); await settled();
  assert.match(d.root.textContent, /Cannot save/); assert.equal(d.field('工作区名字').value, 'My desk'); assert.equal(closed, 0);
  await submit(d.form()); assert.equal(calls.length, 2); await act(async () => { request.resolve({ id: 'new' }); }); await settled();
  assert.equal(closed, 1); assert.deepEqual(calls[0], { displayName: 'My desk', workDir: '/tmp/desk' });
});
test('new group opens straight on the meeting form: opening and members in chosen order, no host, terminals left out', async t => {
  const calls = [], d = await dialog(t, { kind: 'group', connected: true, agents: { host: { displayName: 'Host', transport: 'local' }, guest: { displayName: 'Guest', transport: 'remote' }, terminal: { displayName: 'Terminal', transport: 'terminal' } }, onRequestMeeting: value => calls.push(value), onClose() {} });
  await type(d.field('会议室名称'), 'Review');
  assert.ok(d.label('Guest') && d.label('Host'), 'the member list is drawn'); assert.equal(d.label('Terminal') === undefined, true);
  assert.equal(d.field('主持窗口') === null, true);
  const pick = name => click(d.label(name).querySelector('input[type="checkbox"]'));
  await pick('Guest'); await pick('Host');
  await submit(d.form()); assert.equal(calls.length, 0);
  await type(d.field('开场白'), 'First words');
  assert.equal(d.submitButton().disabled, false);
  await submit(d.form()); assert.deepEqual(calls, [{ topic: 'Review', opening: 'First words', members: ['guest', 'host'] }]);
  await d.update({ connected: false }); assert.equal(d.submitButton().disabled, true);
});

test('the new group dialog shows no workgroup at all, whether opened from the group list or the meeting list', async t => {
  const agents = { host: { displayName: 'Host', transport: 'local' }, guest: { displayName: 'Guest', transport: 'remote' } };
  for (const kind of ['group', 'meeting']) {
    const d = await dialog(t, { kind, connected: true, agents, onRequestMeeting() {}, onClose() {} });
    const shown = d.root.textContent;
    assert.doesNotMatch(shown, /工作群|群聊名称|讨论主题|群成员|至少选择一个窗口/);
    assert.match(shown, /会议室名称/); assert.match(shown, /开场白/); assert.match(shown, /参会成员/);
    assert.equal(d.root.querySelector('img') === null, true);
    assert.equal(d.root.querySelector('button[aria-pressed]') === null, true);
    assert.equal(d.submitButton().textContent, '开会');
    await d.update({ agents: {} }); assert.match(d.root.textContent, /先创建一个可以参会的窗口/);
  }
});
