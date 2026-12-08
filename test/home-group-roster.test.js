const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const express = require('express');
const HomeBridge = require('../src/lib/HomeBridge');
const homeTargets = require('../src/lib/homeTargets');
const { createHomeGroupRouter } = require('../src/routes/home-group');
const { LogBook } = require('../src/lib/logbook');

let mounted, text, createHomeGroupState;
test.before(async () => {
  ({ mounted, text } = await import('../desktop/renderer/test/board-test-harness.mjs'));
  ({ createHomeGroupState } = await import('../desktop/renderer/src/homeGroupState.js'));
});
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
async function until(check) {
  for (let i = 0; i < 400; i++) { if (check()) return; await sleep(10); }
  assert.fail('home roster condition did not settle');
}
const main = () => ({ id: 'ui-main', transport: 'local', displayName: '梅',
  homeIdentity: { id: 'fixture-mouse', aliases: ['梅'] },
  workspaceIdentity: { id: 'fixture-mouse', name: '梅', aliases: ['梅'] }, state: 'offline' });
const side = (suffix = '12345678', collected = false) => ({ ...main(), id: `ui-${suffix}`,
  displayName: collected ? '梅 · 已收' : '梅 · 壳子 · 名单',
  homeIdentity: { id: `fixture-mouse-s${suffix}`, aliases: [collected ? '梅 · 已收' : '梅 · 壳子 · 名单'] },
  side: { parent: 'ui-main', parentThread: '壳子 · 名单', collected } });

async function fixture(t) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'home-roster-view-'));
  const calls = [], remotes = new Set();
  let windows = [side(), side('87654321', true), main()];
  const upstream = http.createServer(async (req, res) => {
    let raw = ''; for await (const chunk of req) raw += chunk;
    calls.push({ path: req.url, body: raw ? JSON.parse(raw) : null });
    if (req.url.includes('/events')) {
      res.writeHead(200, { 'Content-Type': 'text/event-stream' }); res.write(': connected\n\n');
      remotes.add(res); res.on('close', () => remotes.delete(res));
    } else if (req.url.startsWith('/api/group/history')) res.end('{"messages":[]}');
    else if (req.url === '/api/dm/pending') res.end('{"pending":[]}');
    else { res.setHeader('Content-Type', 'application/json'); res.end('{"ok":true}'); }
  });
  await new Promise(resolve => upstream.listen(0, '127.0.0.1', resolve));
  const url = `http://127.0.0.1:${upstream.address().port}`, tokenFile = path.join(directory, 'token.json');
  fs.writeFileSync(tokenFile, JSON.stringify({ token: 'fixture-roster-only' }), { mode: 0o600 });
  const logbook = new LogBook(directory);
  const bridge = new HomeBridge({ directory, logbook,
    config: { privateUrl: url, publicUrl: url, tokenFile,
      group: { room: 'fixture', name: '家群', members: ['梅', '远端鼠', '后端', '审计', '书记员'] } },
    manager: { list: () => windows, status: () => ({}) },
    // 非流请求的超时给足：全量负载下事件循环能被压住 300 毫秒以上，界面状态只读一次，读到断线那一刻就等不回来
    timing: { poll: 60, presence: 30, retry: 20, request: 3000 } });
  const app = express(); app.use(express.json());
  app.use(createHomeGroupRouter({ group: bridge.group, device: () => bridge.rosterDevice(), requireToken: (req, res, next) => req.headers.authorization === 'Bearer fixture-local-only' ? next() : res.sendStatus(401) }));
  const local = app.listen(0, '127.0.0.1'); await new Promise(resolve => local.once('listening', resolve));
  const api = async (route, options = {}) => {
    const response = await fetch(`http://127.0.0.1:${local.address().port}${route}`, { ...options,
      headers: { Authorization: 'Bearer fixture-local-only', 'Content-Type': 'application/json' },
      ...(options.body ? { body: JSON.stringify(options.body) } : {}) });
    assert.equal(response.status, 200); return response.json();
  };
  t.after(async () => {
    bridge.destroy(); logbook.close(); local.closeAllConnections(); upstream.closeAllConnections();
    await Promise.all([new Promise(resolve => local.close(resolve)), new Promise(resolve => upstream.close(resolve))]);
    fs.rmSync(directory, { recursive: true, force: true });
  });
  bridge.start(); await until(() => bridge.connected);
  return { api, bridge, calls, local, windows: () => windows, setWindows: value => { windows = value; } };
}
function groupView(h, state) {
  return mounted('HomeGroup.jsx', { group: { ...state.snapshot(), ...state }, client: { deviceId: 'fixture' }, active: true });
}
function agentsOf(view) { return view.node(node => node.type?.name === 'Composer').props.mentionAgents; }
function pickerFor(t, agents, onSelect = () => {}) {
  const picker = mounted('MentionPicker.jsx', { agents, onSelect }); t.after(picker.close);
  picker.all('button').find(node => node.props['aria-label'] === '唤醒群成员').props.onClick();
  return picker;
}
function namesOf(picker) { return picker.all('button').filter(node => node.props.role === 'menuitem').map(text); }

async function stateFor(t, h) {
  const client = { api: h.api, device: () => ({ state: 'ready' }), subscribe: () => () => {}, connection() {} };
  const state = createHomeGroupState(client, () => {}, { stream: () => ({ close() {} }) });
  state.setLocalReady(true); t.after(() => state.close());
  await until(() => state.snapshot().connected); return state;
}

test('home snapshot forwards kind unchanged and removes it when a later snapshot omits it', async t => {
  const reply = { enabled: true, connected: true, kind: 'mousecrew', name: '家群', messages: [] };
  let events;
  const client = { api: async route => { assert.equal(route, '/api/home-group'); return reply; },
    device: () => ({ state: 'ready' }), subscribe: () => () => {}, connection() {} };
  const state = createHomeGroupState(client, () => {}, { stream: handlers => { events = handlers; return { close() {} }; } });
  t.after(() => state.close()); state.setLocalReady(true);
  await until(() => state.snapshot().connected && events);
  assert.equal(state.snapshot().kind, 'mousecrew');
  const previous = state.snapshot();
  events.onEvent({ ...reply, type: 'snapshot', kind: 'external' });
  assert.equal(state.snapshot().kind, 'external');
  assert.equal(previous.kind, 'mousecrew', 'new snapshots do not mutate already published state');
  events.onEvent({ type: 'snapshot', enabled: true, connected: true, messages: [] });
  assert.equal(Object.hasOwn(state.snapshot(), 'kind'), false);
});

test('home roster menu hides collected sides, keeps offline mains and deduplicates legacy configuration', async t => {
  const h = await fixture(t), state = await stateFor(t, h), view = groupView(h, state); t.after(view.close);
  const snapshot = await h.api('/api/home-group');
  assert.deepEqual(snapshot.members, ['远端鼠', '后端', '审计', '书记员']);
  assert.equal(snapshot.roster.length, 3, 'hidden rows stay in the full addressing roster');
  assert.deepEqual(namesOf(pickerFor(t, agentsOf(view))), ['梅', '梅 · 壳子 · 名单', '远端鼠', '后端', '审计', '书记员']);
  assert.equal(agentsOf(view)['fixture-mouse-s12345678'].workspace, 'fixture-mouse');
  assert.equal(agentsOf(view)['ui-12345678'], undefined, 'UI window ids never become mention addresses');
});

test('real roster push updates local SSE after collect, wake and a new mouse without reopening', async t => {
  const h = await fixture(t), events = [];
  const response = await fetch(`http://127.0.0.1:${h.local.address().port}/api/home-group/events`, { headers: { Authorization: 'Bearer fixture-local-only' } });
  const reader = response.body.getReader(); let buffer = '';
  const reading = (async () => { while (true) {
    const chunk = await reader.read(); if (chunk.done) return;
    buffer += Buffer.from(chunk.value).toString(); let end;
    while ((end = buffer.indexOf('\n\n')) >= 0) { const frame = buffer.slice(0, end); buffer = buffer.slice(end + 2); if (frame.startsWith('data: ')) events.push(JSON.parse(frame.slice(6))); }
  } })();
  t.after(async () => { await reader.cancel(); await reading; });
  await until(() => events.some(event => event.type === 'snapshot'));
  h.setWindows([main(), { ...side(), side: { ...side().side, collected: true } }]);
  await until(() => events.some(event => event.type === 'roster' && event.roster.find(row => row.id === side().homeIdentity.id)?.collected));
  const melon = { ...main(), id: 'ui-melon', displayName: '新鼠', homeIdentity: { id: 'melon', aliases: ['新鼠'] }, workspaceIdentity: { id: 'melon', name: '新鼠', aliases: ['新鼠'] } };
  h.setWindows([main(), side(), melon]);
  await until(() => events.some(event => event.type === 'roster' && event.roster.some(row => row.name === '新鼠')));
  const latest = events.filter(event => event.type === 'roster').at(-1);
  assert.equal(latest.roster.find(row => row.id === side().homeIdentity.id).collected, false);
  assert.deepEqual((await h.api('/api/home-group')).roster, latest.roster);
  assert.equal(h.bridge.group.listenerCount('roster'), 1);
  await reader.cancel(); await reading;
  await until(() => h.bridge.group.listenerCount('roster') === 0);
});

test('selected home side full name survives the real composer and chat path without waking its main', async t => {
  const h = await fixture(t), state = await stateFor(t, h), view = groupView(h, state); t.after(view.close);
  const composer = mounted('Composer.jsx', view.node(node => node.type?.name === 'Composer').props, 'default', { requestAnimationFrame: fn => fn() }); t.after(composer.close);
  composer.all('textarea')[0].props.ref.current = { selectionStart: 0, selectionEnd: 0, focus() {}, setSelectionRange() {}, style: {}, scrollHeight: 24 };
  const picker = pickerFor(t, agentsOf(view), composer.node(node => node.type?.name === 'MentionPicker').props.onSelect);
  picker.all('button').find(node => node.props.role === 'menuitem' && text(node) === side().displayName).props.onClick();
  assert.equal(state.snapshot().draft, `@${side().displayName} `);
  composer.render({ value: state.snapshot().draft }); composer.all('form')[0].props.onSubmit({ preventDefault() {} });
  await until(() => h.calls.some(call => call.path === '/api/group/chat'));
  const body = h.calls.find(call => call.path === '/api/group/chat').body;
  assert.deepEqual(body, { message: `@${side().displayName} `, room: 'fixture' });
  assert.deepEqual(homeTargets.resolve(h.windows(), { content: body.message }, 'group'), { windowTargets: [side().id], mouseTargets: [] });
  composer.render({ value: state.snapshot().draft });
  const mainPicker = pickerFor(t, agentsOf(view), composer.node(node => node.type?.name === 'MentionPicker').props.onSelect);
  mainPicker.all('button').find(node => node.props.role === 'menuitem' && text(node) === main().displayName).props.onClick();
  assert.equal(state.snapshot().draft, `@${main().displayName} `);
  assert.ok(homeTargets.resolve(h.windows(), { content: state.snapshot().draft }, 'group').mouseTargets.includes(main().id));
  assert.ok(homeTargets.resolve(h.windows(), { content: '@梅 看看' }, 'group').mouseTargets.includes(main().id));
  assert.deepEqual(homeTargets.resolve(h.windows(), { content: `${body.message}@远端鼠 同一条` }, 'group'), { windowTargets: [side().id], mouseTargets: [] });
});

test('duplicate home names insert the home address, including when the other duplicate is collected', async t => {
  const h = await fixture(t); h.setWindows([main(), side(), { ...side('87654321', true), displayName: side().displayName, homeIdentity: { ...side('87654321', true).homeIdentity, aliases: [side().displayName] } }]);
  const state = await stateFor(t, h), view = groupView(h, state); t.after(view.close);
  let token; const picker = pickerFor(t, agentsOf(view), value => { token = value; });
  picker.all('button').find(node => node.props.role === 'menuitem' && text(node).startsWith(side().displayName)).props.onClick();
  assert.equal(token, side().homeIdentity.id);
  assert.deepEqual(homeTargets.resolve(h.windows(), { content: `@${token} 看看` }, 'group'), { windowTargets: [side().id], mouseTargets: [] });
});

test('mobile home wrapper shares the roster and inserts side full names using the actual mobile menu', async t => {
  const h = await fixture(t), state = await stateFor(t, h);
  const mobile = mounted('../mobile/MobileGroups.jsx', { group: { ...state.snapshot(), ...state }, client: { deviceId: 'fixture' } }, 'MobileHomeGroup'); t.after(mobile.close);
  const view = mounted('HomeGroup.jsx', mobile.node(node => node.type?.name === 'HomeGroup').props); t.after(view.close);
  const wrapper = view.node(node => node.type?.name === 'HomeComposer');
  const composer = mounted('../mobile/MobileComposer.jsx', wrapper.type(wrapper.props).props, 'default', { requestAnimationFrame: fn => fn() }); t.after(composer.close);
  composer.node(node => node.props.label === '选择要@的成员').props.onClick();
  const menu = composer.node(node => node.props.className === 'mobile-mention-menu');
  assert.ok(menu); const buttons = (await import('../desktop/renderer/test/board-test-harness.mjs')).nodes(menu).filter(node => node.type === 'button');
  assert.equal(buttons.length, 6); assert.ok(!buttons.some(node => text(node).includes('已收')));
  buttons.find(node => text(node).endsWith(side().displayName)).props.onClick();
  assert.equal(state.snapshot().draft, `@${side().displayName} `);
});
