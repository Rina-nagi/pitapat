import test from 'node:test';
import assert from 'node:assert/strict';
import React from 'react';
import { all, button, click, failOnConsoleErrors, load, mount, submit, text, type } from './dom-harness.mjs';
import { appHarness } from './app-harness.mjs';
import { crewHarness } from './crew-harness.mjs';
import { sideWindowFor, sideWindowLimit, workspaceWindowGroups } from '../src/sideWindows.js';

failOnConsoleErrors();
const hint = '这只副窗收了，发一句话就叫回来';
const json = (value, status = 200) => Response.json(value, { status });

function side(parentThread, collected = false) {
  return { parent: 'main', branch: `branch-${parentThread}`, parentThread, collected };
}

const section = id => document.querySelector(`[data-sidebar-device="${id}"]`);
const rowOf = id => section(id).querySelector('.window-row[data-window="x"]');
const composer = h => h.app('local').querySelector('textarea.composer-textarea');
const resumeButtons = () => all(document, 'button').filter(node => /叫回/.test(`${node.textContent} ${node.getAttribute('aria-label') || ''}`));
const ordinaryY = ({ id, route }) => {
  if (id !== 'local') return;
  if (route === '/api/agents/status') return json({ x: { state: 'idle', transport: 'local' }, y: { state: 'idle', transport: 'local' } });
  if (route === '/api/workspaces') return json({ workspaces: [{ id: 'desk', displayName: 'local', windows: ['x', 'y'] }] });
  if (route === '/api/agent/y/history') return json({ messages: [] });
  if (route === '/api/agents/y/sessions') return json({ sessions: [] });
  if (route === '/api/agent/y/rounds') return json({ rounds: [] });
};
// Window x on the local device is a collected side; open its group and select its row.
async function collectedSide(t, sideWindow = {}, reply) {
  const h = await appHarness(t, { sideWindows: { local: { side: side('主线甲', true), limit: 3, ...sideWindow } }, reply });
  await click(section('local').querySelector('.collected-side-toggle')); await h.settle();
  const row = section('local').querySelector('.collected-side-list .window-row[data-window="x"]');
  assert.equal(row?.dataset.collected, 'true', 'the collected group lists window x as collected');
  await click(row.querySelector('button.window-select')); await h.settle();
  return h;
}
async function openGroup(h) {
  await click(button(h.app('local'), 'group')); await h.settle();
  await click(section('local').querySelector('button.session')); await h.settle();
}

test('side APIs keep the contracted routes and encode resume ids', async t => {
  const id = 'side/one';
  const h = await crewHarness(t, { reply: ({ route, options }) => {
    if (route === `/api/side-windows/${encodeURIComponent(id)}/resume` && options.method === 'POST') return json({ ok: true, id, resumed: true });
  } });
  assert.ok(h.requests.some(request => request.route === '/api/side-windows' && request.url.search === '' && (request.options.method || 'GET') === 'GET'), 'the side list is read on its contracted route');
  const before = h.requests.length;
  await h.call(crew => crew.resumeSideWindow(id));
  const resume = h.requests.slice(before).filter(request => request.route.endsWith('/resume'));
  assert.deepEqual(resume.map(request => [request.options.method, request.url.pathname]), [['POST', '/api/side-windows/side%2Fone/resume']]);
});

test('collected-side restrictions stay in the selected conversation and notices are keyed by window', async t => {
  const h = await collectedSide(t, {}, ordinaryY);
  assert.equal(composer(h).placeholder, hint);
  assert.equal(button(h.app('local'), '切换到终端'), undefined, 'a collected side has no terminal switch');
  assert.deepEqual(resumeButtons(), [], 'no resume button and no second way to call it back');
  await openGroup(h);
  assert.ok(h.app('local').querySelector('.group-heading'), 'the group conversation is shown');
  assert.notEqual(composer(h).placeholder, hint, 'the group composer does not carry the collected hint');
  await click(button(h.app('local'), 'workspace')); await h.settle();
  const select = id => section('local').querySelector(`.window-row[data-window="${id}"] button.window-select`);
  await click(select('y')); await h.settle();
  assert.equal(select('y').getAttribute('aria-current'), 'page', 'window y on the same device is now the selected conversation');
  assert.ok(composer(h), 'window y has its composer');
  assert.notEqual(composer(h).placeholder, hint, 'another window on the same device does not carry the collected hint');
  assert.ok(button(h.app('local'), '切换到终端'), 'another window on the same device keeps its terminal switch');
  const fold = section('local').querySelector('.collected-side-toggle');
  if (fold.getAttribute('aria-expanded') !== 'true') { await click(fold); await h.settle(); }
  await click(select('x')); await h.settle();
  assert.equal(composer(h).placeholder, hint, 'back on the collected side, its hint returns');
  assert.equal(button(h.app('local'), '切换到终端'), undefined, 'back on the collected side, the terminal switch is gone again');
});

test('side identity comes only from the side snapshot; dotted main-window names remain ordinary', () => {
  const agents = { main: { displayName: '鼠名 · 普通主窗' }, awake: {}, collected: {} };
  const sides = [
    { id: 'awake', workspace: 'desk', side: side('线一') },
    { id: 'collected', workspace: 'desk', side: side('线二', true) },
  ];
  assert.equal(sideWindowFor(sides, 'main'), null);
  assert.equal(sideWindowFor(sides, 'awake').side.parentThread, '线一');
  assert.deepEqual(workspaceWindowGroups({ id: 'desk', windows: ['main', 'awake', 'collected'] }, agents, sides), {
    awake: [{ id: 'main', side: null }, { id: 'awake', side: sides[0] }],
    collected: [{ id: 'collected', side: sides[1] }],
  });
  assert.deepEqual(workspaceWindowGroups({ id: 'desk', windows: ['main'] }, agents, null), { awake: [{ id: 'main', side: null }], collected: [] });
  assert.equal(sideWindowLimit([{ workspace: 'desk', limit: 2 }], 'desk'), 2);
});

test('collected-side group is absent at zero, defaults closed, shows N and keeps its fold locally', async t => {
  const Group = load('CollectedSideWindows.jsx');
  const view = await mount(React.createElement(Group, { count: 0 }, 'hidden'));
  t.after(view.unmount);
  assert.equal(view.container.innerHTML, '');
  await view.rerender(React.createElement(Group, { count: 2 }, React.createElement('span', null, '两只副窗')));
  const toggle = () => view.container.querySelector('button.collected-side-toggle');
  assert.equal(text(view.container), '已收起 · 2');
  assert.equal(toggle().getAttribute('aria-expanded'), 'false');
  await click(toggle());
  assert.equal(toggle().getAttribute('aria-expanded'), 'true');
  assert.match(view.container.innerHTML, /两只副窗/);
  await view.rerender(React.createElement(Group, { count: 3 }, React.createElement('span', null, '三只副窗')));
  assert.equal(toggle().getAttribute('aria-expanded'), 'true', 'the fold stays open across a new count');
  assert.match(text(view.container), /已收起 · 3三只副窗/);
});

test('resume failures keep their sentences on the send path', async t => {
  for (const [refusal, sentence] of [
    [{ status: 409, body: { error: '这个工作区的副窗满了（3）', code: 'side_limit' } }, '这个工作区的副窗满了（3），等有副窗收了再叫'],
    [{ status: 409, body: { error: 'collect in flight', code: 'collect_in_flight' } }, '正在收，稍等再叫'],
    [{ status: 500, body: { error: '后台没回' } }, '后台没回'],
    [{ thrown: '' }, '这只副窗暂时叫不回来。'],
  ]) {
    const h = await crewHarness(t, { active: 'x', reply: ({ route, options }) => {
      if (route !== '/api/agent/x/chat' || options.method !== 'POST') return;
      if ('thrown' in refusal) throw new Error(refusal.thrown);
      return json(refusal.body, refusal.status);
    } });
    assert.equal(await h.call(crew => crew.send('x', '叫回来')), false, sentence);
    assert.equal(h.crew().notice, sentence);
    const failed = h.crew().rooms.x.messages.filter(message => message.text === '叫回来');
    assert.deepEqual(failed.map(message => [message.sendFailed, message.localOnly]), [[sentence, true]], 'the sentence stays on the line that was refused');
  }
});

test('awake side shows its held thread, while a missing side endpoint leaves a dotted main row ordinary', async t => {
  const h = await appHarness(t, { names: { local: '旧名字 · 普通窗', B: '鼠名 · 普通主窗' }, sideWindows: { local: { displayName: '副窗鼠 · 主线甲', side: side('主线甲') }, B: { listError: 'old backend', listStatus: 404 } } });
  const awake = rowOf('local');
  assert.equal(awake.querySelector('button.window-select').getAttribute('aria-label'), '副窗鼠 · 主线甲');
  assert.equal(text(awake.querySelector('.window-side-thread')), '「主线甲」');
  assert.equal(awake.dataset.collected, undefined);
  const fallback = rowOf('B');
  assert.equal(fallback.querySelector('.window-side-thread'), null, 'a dotted main name does not grow a thread label');
  assert.equal(fallback.querySelector('button.window-select').getAttribute('aria-label'), '鼠名 · 普通主窗');
  assert.equal(text(fallback.querySelector('.window-name')), '鼠名 · 普通主窗', 'the dotted main name is shown whole');
  assert.equal(fallback.dataset.collected, undefined);
  assert.equal(section('B').querySelector('.collected-side-windows'), null, 'no collected group without a side list');
  assert.equal(h.app('B').querySelector('.live-notice'), null);
});

test('a collected side keeps its composer with the resume hint and disables wash', async t => {
  const h = await appHarness(t, { sideWindows: { local: { side: side('主线甲', true), limit: 3 } } });
  assert.equal(text(section('local').querySelector('.collected-side-toggle')), '已收起 · 1');
  await click(section('local').querySelector('.collected-side-toggle')); await h.settle();
  const row = section('local').querySelector('.collected-side-list .window-row[data-window="x"]');
  assert.equal(row.dataset.collected, 'true');
  await click(row.querySelector('button.window-select')); await h.settle();
  const app = h.app('local');
  assert.ok(composer(h), 'a collected side keeps its input');
  assert.equal(composer(h).placeholder, hint);
  assert.deepEqual(resumeButtons(), [], 'no resume button');
  assert.equal(button(app, '切换到终端'), undefined);
  assert.equal(button(app, '新会话').disabled, true);
});

test('a refused sentence stays in the desktop box, with the existing reason', async t => {
  const h = await collectedSide(t, { chatError: { message: '正在收，稍等再叫', code: 'collect_in_flight', status: 409 } });
  assert.equal(composer(h).placeholder, hint);
  await type(composer(h), '这句被挡了');
  await submit(h.app('local').querySelector('form.composer')); await h.settle();
  assert.ok(h.requests.some(request => request.route === '/api/agent/x/chat' && request.options.method === 'POST'), 'the sentence was sent');
  assert.equal(composer(h).value, '这句被挡了', '被挡时那句留在框里');
  const notice = h.app('local').querySelector('.live-notice');
  assert.ok(notice, 'the refusal is shown');
  assert.match(text(notice), /正在收，稍等再叫/);
});

test('group chat keeps its composer after visiting a collected side window', async t => {
  const h = await collectedSide(t);
  assert.equal(composer(h).placeholder, hint);
  await openGroup(h);
  assert.ok(h.app('local').querySelector('.group-heading'), 'the group conversation is shown');
  assert.ok(composer(h), 'the group conversation keeps its composer');
});
