import test from 'node:test';
import assert from 'node:assert/strict';
import React from 'react';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import { createDeviceClient } from '../src/api.js';
import { act, all, button, click, dispatch, evaluate, failOnConsoleErrors, load, mount, replaceGlobal, require, settled, type } from './dom-harness.mjs';
import { appHarness } from './app-harness.mjs';

const { buildSync } = require('esbuild');
const perms = require('../../../test/permission-fixture.js');
failOnConsoleErrors();
const h = React.createElement;
const sourceDir = fileURLToPath(new URL('../src/', import.meta.url));

function loadWith(file, fakes) {
  const entry = `${sourceDir}${file}`;
  const code = buildSync({ entryPoints: [entry], bundle: true, platform: 'browser', format: 'cjs', write: false, external: ['react', 'react-dom', ...Object.keys(fakes)], loader: { '.css': 'empty', '.md': 'text' } }).outputFiles[0].text;
  return evaluate({ entry, code }, name => fakes[name] || require(name)).default;
}

async function draw(t, Component, props) {
  const view = await mount(h(Component, props));
  t.after(view.unmount); await settled();
  const root = view.container;
  return {
    root, unmount: view.unmount,
    text: () => root.textContent,
    async update(next) { props = { ...props, ...next }; await view.rerender(h(Component, props)); await settled(); },
  };
}

const until = async check => { for (let i = 0; i < 300; i++) { if (check()) return; await settled(() => new Promise(resolve => setTimeout(resolve, 10))); } assert.fail('fixture did not settle'); };
const field = root => root.querySelector('textarea[aria-label="Message"]');
const drafts = root => all(root, '.attachment-list .attachment-card').length;
const notice = root => root.querySelector('p.attachment-notice[role="status"]')?.textContent;
async function addFiles(root, files) {
  const input = root.querySelector('input[type="file"]');
  Object.defineProperty(input, 'files', { configurable: true, value: files });
  await dispatch(input, new Event('change', { bubbles: true }));
}
const file = (parts, name, type) => new File(parts, name, { type });

// happy-dom has no layout: the message log gets its sizes and scroll offset per instance.
function geometry(node, values) {
  const box = { ...values };
  for (const key of ['scrollHeight', 'clientHeight']) Object.defineProperty(node, key, { configurable: true, get: () => box[key] });
  Object.defineProperty(node, 'scrollTop', { configurable: true, get: () => box.scrollTop, set: value => { box.scrollTop = value; } });
  node.getBoundingClientRect = () => ({ top: 0, bottom: box.clientHeight, left: 0, right: 0, width: 0, height: box.clientHeight });
  return box;
}
async function scrollStillMoving(node, box, deltaY, top) {
  await dispatch(node, new WheelEvent('wheel', { bubbles: true, cancelable: true, deltaY }));
  box.scrollTop = top;
  await dispatch(node, new Event('scroll'));
}
async function scrollBy(node, box, deltaY, top) {
  await scrollStillMoving(node, box, deltaY, top);
  await dispatch(node, new Event('scrollend'));
}

const http = require('node:http');
function nodeFetch(url, { method = 'GET', headers = {}, body, signal } = {}) {
  return new Promise((resolve, reject) => {
    const request = http.request(url, { method, headers }, response => {
      const chunks = [];
      response.on('data', chunk => chunks.push(chunk));
      response.on('end', () => resolve(new Response(Buffer.concat(chunks), { status: response.statusCode, headers: Object.entries(response.headers).filter(([, value]) => typeof value === 'string') })));
      response.on('error', reject);
    });
    request.on('error', reject);
    signal?.addEventListener('abort', () => request.destroy(Object.assign(new Error('aborted'), { name: 'AbortError' })));
    request.end(body);
  });
}

function recordingConnection(connection) {
  const calls = [], originals = {};
  for (const op of ['get', 'download', 'post']) {
    originals[op] = connection[op];
    connection[op] = function (...args) {
      const call = { op, endpoint: args[1], startedAt: Date.now() };
      calls.push(call);
      const out = originals[op].apply(connection, args);
      if (out && typeof out.then === 'function') out.then(() => { call.ok = true; },
        error => { call.ok = false; call.code = error && error.code ? String(error.code) : 'no-code'; });
      return out;
    };
  }
  return { calls, restore() { for (const [op, original] of Object.entries(originals)) connection[op] = original; } };
}

// 设「读不了」那一下在这台机器上是同步跑 icacls 的：事件循环整段停着，桥的定时器到点了也没跑，
// 所以停下以后第一次读 connected 读到的是停之前的状态。先让出一轮把积着的定时器跑完，再要求
// 桥连着的状态撑过一个安静窗口（两次轮询），这一段才是「设完读不了以后真跑过定时器」的那个状态。
async function bridgeSettled(bridge, calls, quietMs) {
  await new Promise(resolve => setImmediate(resolve));
  const mark = calls.length;
  for (let i = 0; i < 1000 && !(bridge.status().connected && calls.slice(mark).some(call => call.ok === true)); i++) {
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  if (!bridge.status().connected) return false;
  const startedAt = Date.now();
  while (Date.now() - startedAt < quietMs) {
    await new Promise(resolve => setTimeout(resolve, 10));
    if (!bridge.status().connected) return false;
  }
  return true;
}

function denialReport(label, connectedBefore, response, body, requests, transitions) {
  return `${label}: bridge connected=${connectedBefore} since-then=${JSON.stringify(transitions)} `
    + `status=${response.status} body=${JSON.stringify(body)} `
    + `requests=${JSON.stringify(requests.map(call => ({ op: call.op, endpoint: call.endpoint, ok: call.ok, code: call.code })))}`;
}

const message = (extra = {}) => ({ id: 'msg', sender: 'pilot', displayName: 'Pilot', content: 'hello', time: '2026-01-02T03:04:00Z', timeSource: 'local', attachments: [], ...extra });
const group = extra => ({ enabled: true, connected: true, name: 'Example Crew', members: ['Pilot'], messages: [], outbox: [], draft: '', setDraft() {}, send() {}, retry() {}, ...extra });
const HomeGroupMessage = load('HomeGroupMessage.jsx'), HomeGroup = load('HomeGroup.jsx'), HomeAttachment = load('HomeAttachment.jsx');
const encoderFake = encodeAttachment => loadWith('HomeGroup.jsx', { './attachmentEncode.js': { encodeAttachment } });

test('system and long ordinary messages fold and expand as plain text', async t => {
  const sys = await draw(t, HomeGroupMessage, { message: message({ system: true, content: 'first line\n**second line** <script>literal</script>' }) });
  assert.equal(sys.text().includes('second line'), false);
  await click(sys.root.querySelector('button.home-system-toggle'));
  assert.match(sys.text(), /second line/); assert.equal(sys.root.querySelector('script, strong') === null, true);
  const long = await draw(t, HomeGroupMessage, { message: message({ content: 'line\n'.repeat(7) + 'last line' }) });
  assert.equal(long.text().includes('last line'), false);
  await click(long.root.querySelector('button.home-expand'));
  assert.ok(long.text().includes('last line')); assert.ok(long.text().includes('收起全文'));
});

test('home group recognizes only complete absolute backtick paths after expansion', async t => {
  const opened = [], content = `${'line\n'.repeat(6)}合同在 \`/tmp/home.md\``;
  const view = await draw(t, HomeGroupMessage, { message: message({ content }), fileContext: { deviceId: 'local' }, onOpenFile: target => opened.push(target) });
  const pathNodes = () => all(view.root, '.message-path-link');
  assert.equal(pathNodes().length, 0);
  await click(view.root.querySelector('button.home-expand'));
  const links = pathNodes(); assert.equal(links.length, 1); assert.equal(links[0].textContent, '`/tmp/home.md`');
  await click(links[0]); assert.equal(JSON.stringify(opened), JSON.stringify([{ deviceId: 'local', location: 'disk', path: 'tmp/home.md' }]));
});

test('home group does not link a whole path line cut by the folded preview', async t => {
  const opened = [], content = `${'x'.repeat(590)}\n/tmp/x/home-cut.md`;
  const view = await draw(t, HomeGroupMessage, { message: message({ content }), fileContext: { deviceId: 'local' }, onOpenFile: target => opened.push(target) });
  const pathNodes = () => all(view.root, '.message-path-link');
  assert.ok(view.text().includes('/tmp/x/h')); assert.equal(view.text().includes('/tmp/x/home-cut.md'), false);
  assert.equal(pathNodes().length, 0);
  await click(view.root.querySelector('button.home-expand'));
  const links = pathNodes(); assert.equal(links.length, 1); assert.equal(links[0].textContent, '/tmp/x/home-cut.md');
  await click(links[0]); assert.equal(JSON.stringify(opened), JSON.stringify([{ deviceId: 'local', location: 'disk', path: 'tmp/x/home-cut.md' }]));
});

test('HomeGroup owns its draft and uses the shared composer without attachments or command mode', async t => {
  let requests = 0;
  const client = { deviceId: 'fixture', api: () => { requests++; } };
  const view = await draw(t, HomeGroup, { group: group({ draft: 'only here' }), client, active: true });
  assert.equal(field(view.root).value, 'only here');
  assert.equal(field(view.root).placeholder, '发到Example Crew，@ 谁就叫谁');
  const attach = view.root.querySelector('button.attach-button');
  assert.equal(attach.getAttribute('aria-label'), '群里暂不支持附件'); assert.equal(attach.disabled, true);
  assert.equal(button(view.root, '命令行') === undefined, true); assert.equal(requests, 0);
  await click(button(view.root, '唤醒群成员'));
  assert.deepEqual(all(view.root, '[role="menuitem"]').map(item => item.textContent), ['Pilot']);
  await view.update({ group: group({ connected: false, disconnectedAt: Date.now() }) });
  assert.equal(field(view.root).disabled, true); assert.equal(field(view.root).placeholder, '连上家以后才能发'); assert.match(view.text(), /消息停在这一刻/);
});

test('mousecrew home composer limits the attachment draft to the configured count', async t => {
  const client = { deviceId: 'fixture', api: async () => ({ count: 10 }) };
  const view = await draw(t, HomeGroup, { group: group({ kind: 'mousecrew' }), client, active: true });
  const files = Array.from({ length: 11 }, (_, i) => file(['x'], `file-${i}.txt`, 'text/plain'));
  await addFiles(view.root, files);
  assert.equal(notice(view.root), '一条最多 10 个，这次加了 10 个，1 个没加');
  assert.equal(drafts(view.root), 10);
  await addFiles(view.root, [file(['x'], 'extra.txt', 'text/plain')]);
  assert.equal(notice(view.root), '一条最多 10 个，先发掉或删掉几个');
  assert.equal(drafts(view.root), 10);
});

test('mousecrew home composer sends original file bytes when image decoding fails', async t => {
  const sent = [];
  replaceGlobal(t, 'Image', class BadImage { set src(_value) { this.onerror(); } });
  const client = { deviceId: 'fixture', api: async () => ({ count: 10 }) };
  const view = await draw(t, HomeGroup, { group: group({ kind: 'mousecrew', send: files => { sent.push(files); return true; } }), client, active: true });
  const attach = view.root.querySelector('button.attach-button');
  assert.equal(attach.getAttribute('aria-label'), '添加图片或文件'); assert.equal(attach.disabled, false);
  await addFiles(view.root, [file(['not-an-image'], 'image.png', 'image/png')]);
  assert.equal(drafts(view.root), 1);
  await click(button(view.root, 'Send message')); await until(() => !field(view.root).disabled);
  assert.equal(sent.length, 1);
  assert.equal(sent[0][0].data, Buffer.from('not-an-image').toString('base64'));
});

test('home group reads its draft files through the shared attachment encoder', async t => {
  const encoded = { name: 'shared.txt', type: 'text/plain', data: 'c2hhcmVk' }, calls = [], sent = [];
  const client = { deviceId: 'fixture', api: async () => ({ count: 10 }) };
  const view = await draw(t, encoderFake(async item => { calls.push(item); return encoded; }), { group: group({ kind: 'mousecrew', send: files => { sent.push(files); return true; } }), client, active: true });
  const shared = file(['shared'], 'shared.txt', 'text/plain');
  await addFiles(view.root, [shared]);
  await click(button(view.root, 'Send message')); await settled();
  assert.equal(calls.length, 1); assert.equal(calls[0].file, shared); assert.equal(sent.length, 1); assert.equal(sent[0][0], encoded);
});

test('two sends from the same composer frame encode and enqueue attachments once', async t => {
  let finish, encodes = 0;
  const encoded = { name: 'draft.txt', type: 'text/plain', data: 'YWJj' }, sent = [];
  const client = { deviceId: 'fixture', api: async () => ({ count: 10 }) };
  const view = await draw(t, encoderFake(() => { encodes++; return new Promise(resolve => { finish = resolve; }); }), { group: group({ kind: 'mousecrew', send: files => { sent.push(files); return true; } }), client, active: true });
  await addFiles(view.root, [file(['abc'], 'draft.txt', 'text/plain')]);
  const send = button(view.root, 'Send message');
  await act(async () => { send.click(); assert.equal(send.disabled, false, 'not re-rendered between the two clicks'); send.click(); });
  assert.equal(encodes, 1); assert.equal(send.disabled, true); assert.equal(field(view.root).disabled, true); assert.equal(sent.length, 0);
  await settled(() => finish(encoded));
  assert.equal(sent.length, 1); assert.equal(sent[0][0], encoded); assert.equal(drafts(view.root), 0);
});

test('attachment-only input reaches the real home group through the UI hook and member bridge', async t => {
  const os = require('node:os'), path = require('node:path');
  const root = fileURLToPath(new URL('../../../', import.meta.url));
  const express = require(path.join(root, 'node_modules/express'));
  const { open } = require(path.join(root, 'src/db'));
  const { GroupHub } = require(path.join(root, 'src/lib/group-hub'));
  const { buildIdentity } = require(path.join(root, 'src/lib/identity'));
  const { createGroupRouter } = require(path.join(root, 'src/routes/group'));
  const { createHomeGroupRouter } = require(path.join(root, 'src/routes/home-group'));
  const HomeBridge = require(path.join(root, 'src/lib/HomeBridge'));
  const HomeGroupSettings = require(path.join(root, 'src/lib/HomeGroupSettings'));
  const { LogBook } = require(path.join(root, 'src/lib/logbook'));
  const { EventEmitter } = require('node:events');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'home-group-ui-'));
  const homeDir = path.join(dir, 'home'), memberDir = path.join(dir, 'member');
  fs.mkdirSync(homeDir); fs.mkdirSync(memberDir);
  const store = open(path.join(homeDir, 'home.db'));
  const identity = buildIdentity([{ id: 'member', displayName: 'Member' }]);
  const hub = new GroupHub({ store, identity, archive: { append() {} } });
  const home = express(); home.use(express.json());
  let stallAttachment = false, stalledRequests = 0, stallChat = false, stalledChats = 0;
  home.use((req, _res, next) => {
    if (stallAttachment && req.path === '/api/group/attachment') { stalledRequests++; return; }
    if (stallChat && req.path === '/api/group/chat') { stalledChats++; return; }
    next();
  });
  home.get('/api/dm/pending', (_req, res) => res.json({ pending: [] }));
  home.get('/api/dm/events', (_req, res) => { res.writeHead(200, { 'Content-Type': 'text/event-stream' }); res.write(': ready\n\n'); });
  home.post('/api/agents/presence', (_req, res) => res.json({ ok: true }));
  home.use(createGroupRouter({ hub, identity, attachmentDir: homeDir, dispatcher: { dispatchMentions: () => [] }, requireToken: (req, res, next) => req.headers.authorization === 'Bearer fixture-home' ? next() : res.sendStatus(401) }));
  const start = app => new Promise(resolve => { const server = http.createServer(app); server.listen(0, '127.0.0.1', () => resolve(server)); });
  const homeServer = await start(home), homeUrl = `http://127.0.0.1:${homeServer.address().port}`;
  const tokenFile = path.join(memberDir, 'token.json'); fs.writeFileSync(tokenFile, JSON.stringify({ token: 'fixture-home' }), { mode: 0o600 });
  const logbook = new LogBook(memberDir), settings = new HomeGroupSettings(memberDir);
  const bridge = new HomeBridge({ directory: memberDir, logbook, config: { privateUrl: homeUrl, publicUrl: homeUrl, tokenFile, kind: 'mousecrew', senderNames: { fallback: 'Member' }, orderPrefixes: [], group: { room: 'all', name: 'Home', members: [] } }, manager: Object.assign(new EventEmitter(), { get: () => null, list: () => [], status: () => ({}) }), groupSettings: settings, timing: { poll: 100, probe: 3000, retry: 500, cap: 3000, request: 3000 } });
  const member = express(); member.use(express.json());
  member.use(createHomeGroupRouter({ group: bridge.group, settings, device: () => bridge.rosterDevice(), requireToken: (_req, _res, next) => next() }));
  const memberServer = await start(member), memberUrl = `http://127.0.0.1:${memberServer.address().port}`;
  t.after(() => { bridge.destroy(); homeServer.closeAllConnections(); memberServer.closeAllConnections(); homeServer.close(); memberServer.close(); hub.detach(); store.close(); logbook.close(); fs.rmSync(dir, { recursive: true, force: true }); });
  bridge.start();
  await until(() => bridge.status().connected);
  const client = { deviceId: 'fixture', device: () => ({ state: 'ready' }), subscribe: () => () => {}, connection: async () => ({ baseUrl: memberUrl }), api: async (route, options = {}) => {
    if (route === '/api/attachments/limits') return { count: 10 };
    const response = await nodeFetch(memberUrl + route, { method: options.method || 'GET', headers: { 'Content-Type': 'application/json' }, ...(options.body ? { body: JSON.stringify(options.body) } : {}) });
    const body = await response.json(); if (!response.ok) throw Object.assign(new Error(body.error), { status: response.status }); return body;
  } };
  const useHomeGroup = loadWith('useHomeGroup.js', { './sse.js': { subscribeSSE: () => ({ close() {} }) } });
  function Fixture({ client }) { const state = useHomeGroup(client, true, true); return state.messages ? h(HomeGroup, { group: state, client, active: true }) : null; }
  const view = await draw(t, Fixture, { client });
  await until(() => field(view.root) && !field(view.root).disabled);
  await addFiles(view.root, [file(['home-ui-attachment-proof'], 'proof.txt', 'text/plain')]);
  assert.equal(drafts(view.root), 1);
  await click(button(view.root, 'Send message'));
  await until(() => hub.history().length === 1);
  const [row] = hub.history(), [attachment] = JSON.parse(row.metadata).attachments;
  assert.equal(row.content, ''); assert.equal(attachment.name, 'proof.txt');
  assert.equal(fs.readFileSync(attachment.path, 'utf8'), 'home-ui-attachment-proof');
  await until(() => bridge.group.messages.some(item => item.attachments?.some(file => file.name === 'proof.txt')));
  const projected = bridge.group.messages.find(item => item.attachments?.some(file => file.name === 'proof.txt')).attachments[0];
  const delivery = name => all(view.root, 'article').find(node => node.textContent.includes(`附件 · ${name}`))?.querySelector('.home-delivery')?.textContent;
  await addFiles(view.root, [file([], 'empty.txt', 'text/plain')]);
  await click(button(view.root, 'Send message'));
  await until(() => delivery('empty.txt')?.startsWith('没发出去：'));
  assert.match(delivery('empty.txt'), /content must be base64/);
  assert.equal(hub.history().length, 1);
  const post = bridge.connection.post.bind(bridge.connection);
  bridge.connection.post = (base, endpoint, signal, body, options) => post(base, endpoint, signal, body,
    endpoint === '/api/group/chat' ? { ...options, timeoutMs: 100 } : options);
  stallChat = true;
  await addFiles(view.root, [file(['timeout'], 'timeout.txt', 'text/plain')]);
  await click(button(view.root, 'Send message'));
  await until(() => delivery('timeout.txt') !== undefined && delivery('timeout.txt') !== '发送中…');
  assert.equal(delivery('timeout.txt'), '没确认送到');
  assert.equal(stalledChats, 1); assert.equal(hub.history().length, 1);
  stallChat = false;
  const endpoint = `${memberUrl}/api/home-group/attachment?${new URLSearchParams({ path: projected.url })}`;
  bridge.connection.timeoutMs = 1000;
  stallAttachment = true;
  const device = { id: 'member', state: 'ready' };
  const deviceSource = { devices: () => [device], subscribe: () => () => {}, localBridge: () => undefined, connection: async () => ({ baseUrl: memberUrl, token: 'local' }) };
  const attachmentClient = createDeviceClient(deviceSource, 'member', nodeFetch); t.after(attachmentClient.dispose);
  const card = await draw(t, HomeAttachment, { attachment: projected, client: attachmentClient });
  await click(card.root.querySelector('button.home-attachment-load'));
  await type(field(view.root), '取件时仍能输入');
  assert.equal(field(view.root).value, '取件时仍能输入'); assert.match(card.text(), /读取中/);
  assert.ok(bridge.group.messages.some(item => item.attachments?.some(file => file.name === 'proof.txt')));
  await until(() => /附件现在读不到，请稍后再试。/.test(card.text()));
  assert.equal(stalledRequests, 1);
  stallAttachment = false; bridge.connection.timeoutMs = 3000;
  const connection = recordingConnection(bridge.connection); t.after(() => connection.restore());
  const transitions = []; const onConnection = state => transitions.push(state.connected ? '+' : '-');
  bridge.group.on('connection', onConnection); t.after(() => bridge.group.off?.('connection', onConnection));
  let denied, denialText, denialConnected, deniedRequests;
  // Windows 上 chmod 只改只读那一位、读权限不变 —— 用共用夹具造「读不了」（Windows 上拒访问控制表）。
  await perms.restrictingAsync(attachment.path, 0, 0o600, async () => {
    let settledBridge = false;
    for (let attempt = 0; attempt < 5 && !settledBridge; attempt++) settledBridge = await bridgeSettled(bridge, connection.calls, 200);
    assert.equal(settledBridge, true, 'bridge did not stay connected through a quiet window before the denial read');
    const mark = connection.calls.length;
    denialConnected = bridge.status().connected;
    denied = await nodeFetch(endpoint);
    denialText = await denied.text();
    deniedRequests = connection.calls.slice(mark);
  });
  assert.equal(denied.status, 502, denialReport('denied read', denialConnected, denied, denialText, deniedRequests, transitions));
  assert.ok(!denialText.includes(attachment.path));
  const originalRead = fs.createReadStream; let removed = false, missing, missingText, missingConnected, missingRequests;
  fs.createReadStream = function (name, ...args) {
    if (name === attachment.path) { removed = true; fs.unlinkSync(attachment.path); }
    return originalRead.call(this, name, ...args);
  };
  try {
    assert.equal(await bridgeSettled(bridge, connection.calls, 200), true,
      'bridge did not stay connected through a quiet window before the missing read');
    const mark = connection.calls.length;
    missingConnected = bridge.status().connected;
    missing = await nodeFetch(endpoint);
    missingText = await missing.text();
    missingRequests = connection.calls.slice(mark);
  } finally { fs.createReadStream = originalRead; }
  assert.equal(removed, true);
  assert.equal(missing.status, 502, denialReport('missing read', missingConnected, missing, missingText, missingRequests, transitions));
  assert.ok(!missingText.includes(attachment.path));
});

test('mousecrew home composer is disabled when home is disconnected', async t => {
  const client = { deviceId: 'fixture', api: async () => ({ count: 10 }) };
  const view = await draw(t, HomeGroup, { group: group({ kind: 'mousecrew', connected: false, disconnectedAt: Date.now() }), client, active: true });
  assert.equal(view.root.querySelector('button.attach-button').getAttribute('aria-label'), '添加图片或文件');
  assert.equal(field(view.root).disabled, true);
});

test('mousecrew home composer keeps the draft when a file cannot be read', async t => {
  let sent = 0;
  replaceGlobal(t, 'FileReader', class Reader { readAsDataURL() { this.onerror(); } });
  const client = { deviceId: 'fixture', api: async () => ({ count: 10 }) };
  const view = await draw(t, HomeGroup, { group: group({ kind: 'mousecrew', send: () => { sent++; } }), client, active: true });
  await addFiles(view.root, [file(['content'], 'blocked.txt', 'text/plain')]);
  await click(button(view.root, 'Send message')); await settled();
  assert.equal(sent, 0);
  assert.match(view.text(), /无法读取附件「blocked.txt」/);
  assert.equal(drafts(view.root), 1);
});

test('shared Composer preserves its default placeholder and supports the home connected/disconnected copy', async t => {
  const view = await draw(t, load('Composer.jsx'), { value: '', recipient: 'Example', onChange() {}, onSend() {} });
  assert.equal(field(view.root).placeholder, '给 Example 说句话…');
  await view.update({ placeholder: '发到Example，@ 谁就叫谁' }); assert.equal(field(view.root).placeholder, '发到Example，@ 谁就叫谁');
  await view.update({ placeholder: '连上家以后才能发', disabled: true }); assert.equal(field(view.root).placeholder, '连上家以后才能发'); assert.equal(field(view.root).disabled, true);
});

test('scroll follows on open, not while reading above, and follows again when scrolled to bottom', async t => {
  const view = await draw(t, HomeGroup, { group: group(), client: {}, active: true });
  const log = view.root.querySelector('[role="log"]');
  const el = geometry(log, { scrollHeight: 1200, clientHeight: 400, scrollTop: 0 });
  await view.update({ group: group({ messages: [message()] }) }); assert.equal(el.scrollTop, 1200);
  await scrollBy(log, el, -120, 10);
  await view.update({ group: group({ messages: [message(), message({ id: 'next' })] }) }); assert.equal(el.scrollTop, 10);
  await scrollBy(log, el, 120, 800);
  const stable = group({ messages: [] });
  await view.update({ group: stable }); assert.equal(el.scrollTop, 800);
  el.scrollHeight = 1400;
  await view.update({ group: group({ messages: [message({ id: 'after-return' })] }) }); assert.equal(el.scrollTop, 1400);
  el.scrollTop = 800; el.clientHeight = 300;
  await view.update({ group: { ...stable, connected: false } }); assert.equal(el.scrollTop, 1400);
  await scrollBy(log, el, -120, 10);
  await view.update({ group: { ...stable, connected: true } }); assert.equal(el.scrollTop, 10);
});

test('attachments never fetch at render, recognize image bytes only after click, and revoke on unmount', async t => {
  let reads = 0; const revoked = [];
  t.mock.method(URL, 'createObjectURL', () => 'blob:fixture'); t.mock.method(URL, 'revokeObjectURL', url => revoked.push(url));
  const view = await draw(t, HomeAttachment, { attachment: { name: 'picture.png', url: '/uploads/picture.png' }, client: { async readHomeAttachment() { reads++; return new Blob([new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10, 0, 0, 0, 0])]); } } });
  assert.equal(reads, 0);
  await click(view.root.querySelector('button.home-attachment-load')); await settled();
  assert.equal(reads, 1); assert.equal(view.root.querySelector('img').getAttribute('src'), 'blob:fixture');
  await click(button(view.root, '查看图片 picture.png'));
  const viewer = view.root.querySelector('dialog');
  assert.equal(viewer.matches(':modal'), true); assert.equal(viewer.querySelector('img')?.getAttribute('src'), 'blob:fixture');
  await view.unmount(); assert.deepEqual(revoked, ['blob:fixture']);
});

test('non-images and late attachments do not become images or leak object URLs', async t => {
  let release, urls = 0, reads = 0;
  const client = { readHomeAttachment: () => { reads++; return new Promise(resolve => { release = resolve; }); } };
  t.mock.method(URL, 'createObjectURL', () => { urls++; }); t.mock.method(URL, 'revokeObjectURL', () => {});
  const view = await draw(t, HomeAttachment, { attachment: { name: 'note.html', url: '/uploads/note.html' }, client });
  await click(view.root.querySelector('button.home-attachment-load'));
  await settled(() => release(new Blob(['<html>not an image</html>'])));
  assert.match(view.text(), /暂不支持打开/); assert.equal(urls, 0);
  await view.unmount();
  const late = await draw(t, HomeAttachment, { attachment: { name: 'late.png', url: '/uploads/late.png' }, client });
  await click(late.root.querySelector('button.home-attachment-load')); assert.equal(reads, 2); await late.unmount();
  await settled(() => release(new Blob([new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10])]))); assert.equal(urls, 0);
});

function placement(opened, extra = () => undefined) {
  const at = new Date().toISOString();
  return async request => {
    const { id, route, url } = request;
    if (id !== 'local') return;
    const answer = await extra(request);
    if (answer) return answer;
    if (route === '/api/workspaces') return Response.json({ workspaces: [{ id: 'desk', displayName: 'Desk', workDir: '/repo', windows: ['x'] }] });
    if (route === '/api/agents/x/seat') return Response.json({ displayName: 'Companion', runner: 'exec', workDir: '/repo/changed' });
    if (route === '/api/agent/x/history') return Response.json({ messages: [{ role: 'assistant', content: '`docs/a.md`', ts: at, metadata: '{}' }] });
    if (route === '/api/group/history') return Response.json({ messages: [{ role: 'assistant', content: '`/repo/b.md` `docs/c.md`', ts: at, metadata: { sender: 'x' } }] });
    if (route === '/api/group-names') return Response.json({});
    if (route.startsWith('/api/files/')) { opened.push({ id, route, location: url.searchParams.get('location'), path: url.searchParams.get('path') }); return Response.json({ error: 'fixture has no files' }, { status: 404 }); }
  };
}
const outsideWorkspace = /读不了工位外面的文件/;

test('actual App gives private and App-group messages their contracted file placement', async t => {
  const opened = [], a = await appHarness(t, { reply: placement(opened) }); t.after(() => localStorage.clear());
  await a.chooseWindow('local');
  const app = a.app('local'), pane = () => app.querySelector('.conversation-pane');
  const privateLink = pane().querySelector('code.message-path-link');
  assert.equal(privateLink.textContent, 'docs/a.md');
  await click(privateLink); await a.settle();
  assert.deepEqual(opened, [{ id: 'local', route: '/api/files/file', location: 'workspace:desk', path: 'changed/docs/a.md' }]);
  await click(button(app, 'group')); await a.settle();
  assert.ok(pane().querySelector('code.message-path-link')); assert.equal(pane().textContent.includes('/repo/b.md'), false, 'the group tab only swaps the sidebar list');
  await click(all(app, 'button.session').find(node => node.textContent.includes('工单群'))); await a.settle();
  const groupLink = pane().querySelector('.message-path-link');
  assert.equal(groupLink.textContent, '`/repo/b.md`'); assert.equal(pane().querySelector('code.message-path-link') === null, true);
  assert.equal(all(pane(), '.message-path-link').length, 1, 'a group has no window directory to resolve docs/c.md against');
  await click(groupLink); await a.settle();
  assert.equal(opened.length, 1); assert.match(app.textContent, outsideWorkspace);
});

test('actual App sidebar hides disabled and 404 groups, exposes unread, switches independent view and never changes crew transport', async t => {
  let mode = 'disabled';
  const opened = [], a = await appHarness(t, { reply: placement(opened, ({ route }) => {
    if (route !== '/api/home-group') return;
    if (mode === 'missing') return Response.json({ error: 'HTTP 404' }, { status: 404 });
    return Response.json({ ...group({ enabled: mode === 'enabled' }), messages: [] });
  }) });
  t.after(() => localStorage.clear());
  await a.chooseWindow('local');
  const app = a.app('local'), reads = () => a.requests.filter(request => request.id === 'local' && request.route === '/api/home-group').length;
  await click(button(app, 'group')); await a.settle(); assert.ok(reads() > 0, 'disabled was read');
  const row = () => all(app, 'button.session').find(node => node.textContent.includes('Example Crew'));
  const appGroup = () => all(app, 'button.session').find(node => node.textContent.includes('工单群'));
  for (const next of ['disabled', 'missing', 'enabled']) {
    if (next !== mode) { const before = reads(); mode = next; await a.state('local', 'connecting'); await a.state('local', 'ready'); assert.ok(reads() > before, `${mode} was read again`); }
    if (mode !== 'enabled') { assert.equal(row() === undefined, true); continue; }
    assert.ok(row());
    a.streams.get('local:/api/home-group/events').send({ type: 'message', message: message({ content: '`/repo/b.md` `docs/c.md`' }) }); await a.settle();
    assert.match(row().querySelector('.home-unread')?.textContent ?? '', /1/);
    await click(row()); await a.settle();
    assert.equal(app.querySelector('.home-unread') === null, true);
    const home = app.querySelector('section.home-group');
    assert.ok(home); assert.equal(all(app.querySelector('.conversation-pane'), '.message-path-link').length, 1, 'only the home absolute path: no App group conversation, no window directory for docs/c.md');
    await click(home.querySelector('.message-path-link')); await a.settle();
    assert.deepEqual(opened, []); assert.match(app.textContent, outsideWorkspace);
    a.streams.get('local:/api/home-group/events').fail('home stream dropped'); await a.settle();
    assert.equal(appGroup().querySelector('.status-dot').classList.contains('idle'), true); assert.match(row().textContent, /没连上/);
  }
});

// 她 11-27 定电脑上家里的群也能往上翻：桌面和手机一样，翻到顶读一页更早的，顶上那一行照私聊的画。
test('桌面、手机家里群翻到顶都读一次更早的，滚停不读第二页', async t => {
  const paging = { older: 'h1', reading: false, failed: false, unsupported: false };
  t.after(() => localStorage.clear());
  for (const mobile of [false, true]) {
    let reads = 0;
    const home = await draw(t, HomeGroup, { group: group({ messages: [message()], paging, loadOlder: () => { reads++; }, noteKeep() {} }), client: { deviceId: 'fixture' }, active: true, mobile });
    const log = home.root.querySelector('[role="log"]');
    await scrollStillMoving(log, geometry(log, { scrollHeight: 1200, clientHeight: 400, scrollTop: 10 }), -120, 0);
    assert.equal(reads, 1, `${mobile ? '手机' : '桌面'}翻到顶当下就读一页`);
    await dispatch(log, new Event('scrollend'));
    assert.equal(reads, 1, '滚停不再读第二页');
    await home.update({ group: group({ messages: [message()], paging: { ...paging, older: null }, loadOlder() {}, noteKeep() {} }) });
    assert.match(home.text(), /没有更早的了/, `${mobile ? '手机' : '桌面'}顶上那一行照私聊的画`);
    await home.unmount();
  }
});
