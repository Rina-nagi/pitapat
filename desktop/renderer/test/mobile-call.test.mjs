import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { viteFileUrl } from './vite-file-url.mjs';
import { act, all, button, click, dispatch, evaluate, failOnConsoleErrors, mount, replaceGlobal, require, settle, text } from './dom-harness.mjs';

failOnConsoleErrors();

const React = require('react');
const { build } = require('esbuild');
const mobileDir = fileURLToPath(new URL('../mobile/', import.meta.url));

const { outputFiles: [{ text: code }] } = await build({
  stdin: { contents: "export { default as MobileCallLayer, MobileCallDock } from './MobileCallLayer.jsx'; export { default as MobileWindowMenu } from './MobileWindowMenu.jsx';", resolveDir: mobileDir, sourcefile: 'mobile-call-entry.js', loader: 'js' },
  bundle: true, platform: 'browser', format: 'cjs', write: false, external: ['react', 'react-dom'], loader: { '.css': 'empty', '.md': 'text' }, plugins: [viteFileUrl],
});
const { MobileCallLayer, MobileCallDock, MobileWindowMenu } = evaluate({ entry: path.join(mobileDir, 'mobile-call-entry.js'), code });

class FakeSocket {
  static CONNECTING = 0; static OPEN = 1; static CLOSING = 2; static CLOSED = 3;
  constructor(url) { Object.assign(this, { url: String(url), readyState: FakeSocket.CONNECTING, sent: [] }); FakeSocket.opened.push(this); }
  send(data) { this.sent.push(data); }
  close() {
    if (this.readyState === FakeSocket.CLOSED) return;
    this.readyState = FakeSocket.CLOSED;
    queueMicrotask(() => this.onclose?.({ code: 1000 }));
  }
  open() { this.readyState = FakeSocket.OPEN; this.onopen?.(); }
  receive(event) { this.onmessage?.({ data: JSON.stringify(event) }); }
  texts() { return this.sent.filter(data => typeof data === 'string').map(data => JSON.parse(data)); }
}

class FakeAudioContext {
  constructor() {
    Object.assign(this, { currentTime: 0, destination: {}, sampleRate: 48000, state: 'suspended' });
    this.audioWorklet = { addModule: async () => {} };
    FakeAudioContext.made.push(this);
  }
  resume() { this.state = 'running'; return Promise.resolve(); }
  createMediaStreamSource() { return { connect() {} }; }
  createBuffer() { return { copyToChannel() {} }; }
  createBufferSource() { return { connect() {}, start() {}, stop() {} }; }
  close() { this.state = 'closed'; return Promise.resolve(); }
}

class FakeWorkletNode { constructor() { this.port = {}; } }

function phoneRoom(t, { microphone = true } = {}) {
  FakeSocket.opened = [];
  FakeAudioContext.made = [];
  const asked = [];
  replaceGlobal(t, 'WebSocket', FakeSocket);
  replaceGlobal(t, 'AudioContext', FakeAudioContext);
  replaceGlobal(t, 'AudioWorkletNode', FakeWorkletNode);
  const getUserMedia = async constraints => { asked.push(constraints); return { getTracks: () => [{ stop() {} }] }; };
  const prior = Object.getOwnPropertyDescriptor(navigator, 'mediaDevices');
  Object.defineProperty(navigator, 'mediaDevices', { configurable: true, value: microphone ? { getUserMedia } : undefined });
  t.after(() => { if (prior) Object.defineProperty(navigator, 'mediaDevices', prior); else delete navigator.mediaDevices; });
  const tickets = [];
  const client = {
    async api(route, options = {}) {
      if (route.endsWith('/call-ticket')) { tickets.push([options.method, route, options.body]); return { ticket: `t${tickets.length}` }; }
      if (route.includes('/rounds?')) return { rounds: [] };
      throw new Error(`unexpected api ${route}`);
    },
    async connection() { return { baseUrl: 'https://mac.tail0.ts.net:4100', token: 'phone-key', phone: true }; },
    async fetch() { return new Response(null, { status: 404 }); },
    async readWindowAvatar() { return null; },
  };
  return { client, tickets, asked, socket: () => FakeSocket.opened.at(-1) };
}

const caller = (room, agentId, canCall = true) => ({ client: room.client, deviceId: 'home', agentId, name: agentId === 'w1' ? '样鼠' : '甲', agent: { canCall } });

function Windows({ callers }) {
  return React.createElement(MobileCallLayer, null, React.createElement(MobileCallDock), callers.map(one =>
    React.createElement('header', { key: one.agentId, 'data-window': one.agentId },
      React.createElement(MobileWindowMenu, { caller: one, onSettings: () => {} }))));
}

async function showWindows(t, callers) {
  const view = await mount(React.createElement(Windows, { callers }));
  t.after(() => view.unmount());
  const windowAt = agentId => view.container.querySelector(`[data-window="${agentId}"]`);
  const menuOf = async agentId => {
    const at = windowAt(agentId), trigger = button(at, '窗口菜单');
    if (!trigger) return all(at, 'button').map(node => node.getAttribute('aria-label'));
    await click(trigger);
    const labels = all(at, '[role="menuitem"]').map(node => node.textContent);
    await dispatch(at.querySelector('[role="menu"]'), new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    assert.equal(at.querySelector('[role="menu"]'), null);
    return labels;
  };
  const choose = async (agentId, label) => {
    const at = windowAt(agentId);
    await click(button(at, '窗口菜单'));
    await click(all(at, '[role="menuitem"]').find(node => node.textContent === label));
  };
  const page = () => view.container.querySelector('.mobile-call');
  const pill = () => view.container.querySelector('.mobile-call-pill');
  return { view, menuOf, choose, page, pill };
}

const hear = (room, event) => act(async () => room.socket().receive(event));

async function dial(room, choose, agentId) {
  await choose(agentId, '打电话');
  await settle();
  await act(async () => room.socket().open());
  await settle();
  await hear(room, { type: 'call', id: 'c1' });
  await hear(room, { type: 'phase', phase: 'listen' });
  await settle();
}


test('窗口菜单只在这扇窗口打得了电话、手机拿得到麦克风时才列「打电话」，判据就是电话按钮那个 canCall', async t => {
  const room = phoneRoom(t);
  const { menuOf } = await showWindows(t, [caller(room, 'w1'), caller(room, 'w2', false)]);
  assert.deepEqual((await menuOf('w1')), ['打电话', '窗口设置']);
  assert.deepEqual((await menuOf('w2')), ['窗口设置']);

  const deaf = phoneRoom(t, { microphone: false });
  const { menuOf: deafMenu } = await showWindows(t, [caller(deaf, 'w1')]);
  assert.deepEqual((await deafMenu('w1')), ['窗口设置']);
});

test('点「打电话」开通话页：拿一张电话票、走同源 wss 那条声音连接，放声在这一下就建好', async t => {
  const room = phoneRoom(t);
  const { choose, page, pill } = await showWindows(t, [caller(room, 'w1')]);
  await dial(room, choose, 'w1');
  assert.deepEqual(room.tickets, [['POST', '/api/agents/w1/call-ticket', undefined]]);
  assert.equal(room.socket().url, 'wss://mac.tail0.ts.net:4100/ws/call/w1?ticket=t1');
  assert.equal(FakeAudioContext.made[0].state, 'running', 'the playback context was created and resumed inside the tap');
  assert.equal(page().hidden, false);
  assert.ok(page().querySelector('[role="dialog"][aria-label="和样鼠通话"]'));
  assert.equal(text(page().querySelector('.call-log .call-time')), '锁屏或切到别的 App 会暂停，回来自动接上');
});

test('最小化回对话页浮一颗胶囊，颜色跟着通话状态走，点它回通话页', async t => {
  const room = phoneRoom(t);
  const { choose, page, pill } = await showWindows(t, [caller(room, 'w1')]);
  await dial(room, choose, 'w1');
  await click(button(page(), '最小化'));
  await settle();
  assert.equal(page().hidden, true);
  assert.equal(pill().dataset.tone, undefined);
  assert.match(pill().getAttribute('aria-label'), /回到和样鼠的通话：在听/);

  await hear(room, { type: 'connection', connection: { state: 'reconnecting', attempt: 1 } });
  await settle();
  assert.equal(pill().dataset.tone, 'warn');

  await click(pill());
  await settle();
  assert.equal(page().hidden, false);
  assert.equal(pill(), null);
});

test('通话断了胶囊变红、不自己消失，回通话页按「关闭」才没', async t => {
  const room = phoneRoom(t);
  const { choose, page, pill } = await showWindows(t, [caller(room, 'w1')]);
  await dial(room, choose, 'w1');
  await click(button(page(), '最小化'));
  await hear(room, { type: 'connection', connection: { state: 'dropped', message: '窗口停了，这通电话收掉了。' } });
  await settle();
  assert.equal(pill().dataset.tone, 'bad');
  assert.match(pill().getAttribute('aria-label'), /通话断了/);

  await click(pill());
  await settle();
  assert.match(text(page()), /窗口停了，这通电话收掉了。/);
  await click(button(page(), '关闭'));
  await settle();
  assert.equal(page(), null);
  assert.equal(pill(), null);
});

test('一部手机一通：别的窗口通着时不列「打电话」，那通断了以后又列', async t => {
  const room = phoneRoom(t);
  const { menuOf, choose, page } = await showWindows(t, [caller(room, 'w1'), caller(room, 'w2')]);
  await dial(room, choose, 'w1');
  assert.deepEqual((await menuOf('w2')), ['窗口设置']);
  assert.deepEqual((await menuOf('w1')), ['打电话', '窗口设置'], 'its own window can still bring the call back up');

  await hear(room, { type: 'connection', connection: { state: 'dropped', message: '和后台的连接断了。' } });
  await settle();
  assert.deepEqual((await menuOf('w2')), ['打电话', '窗口设置']);
});

test('切走再回到前台一律重开麦克风，不判旧的还好不好', async t => {
  const room = phoneRoom(t);
  const { choose, page, pill } = await showWindows(t, [caller(room, 'w1')]);
  await dial(room, choose, 'w1');
  assert.equal(room.asked.length, 1);
  const visibility = state => act(async () => {
    Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => state });
    document.dispatchEvent(new Event('visibilitychange'));
  });
  t.after(() => { delete document.visibilityState; });
  await visibility('hidden');
  await visibility('visible');
  await settle();
  assert.equal(room.asked.length, 2);
  assert.equal(FakeSocket.opened.length, 1, 'the line was still open, so no new ticket or connection');
  assert.match(text(page()), /走开了/);
});

test('转文字 key 错时手机上只有那行小字，没有「语音设置」按钮', async t => {
  const room = phoneRoom(t);
  const { choose, page, pill } = await showWindows(t, [caller(room, 'w1')]);
  await dial(room, choose, 'w1');
  await hear(room, { type: 'turn', turn: { id: 'me1', side: 'me', text: '', at: Date.now(), error: { kind: 'transcribe', message: '在线转文字的 key 不对。' } } });
  await settle();
  assert.match(text(page()), /在线转文字的 key 不对。/);
  assert.match(text(page()), /key 在电脑上的「语音设置」里换。/);
  assert.equal(button(page(), '语音设置'), undefined);
});
