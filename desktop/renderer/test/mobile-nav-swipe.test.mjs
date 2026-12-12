import { testElectron } from './test-electron.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { copyFileSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import { layerStack, closeView } from '../mobile/navLayers.js';
import { takeNotificationWindow } from '../mobile/notificationWindow.js';
import { createWebDeviceSource, phoneStorageKey } from '../mobile/webDeviceSource.js';
import { viteFileUrl } from './vite-file-url.mjs';

// —— 纯逻辑：层表 ——
test('navLayers: 每一层折得出、上一层对、关掉只动自己', () => {
  const at = view => layerStack(view);
  assert.deepEqual(at({}), []);
  assert.deepEqual(at({ selected: 'one' }), ['window']);
  const line = { kind: 'thread', name: '线' }, map = { kind: 'map', project: 'p', name: '项目', item: null };
  assert.deepEqual(at({ dashboardView: 'work', boardPath: [line], boardAsk: { id: 'a' } }), ['dash', 'dash-sub', 'board-thread', 'board-reply']);
  assert.deepEqual(at({ dashboardView: 'work', boardPath: [map, line] }), ['dash', 'dash-sub', 'board-map', 'board-thread']);
  assert.deepEqual(at({ dashboardView: 'work', boardPath: [line, map], boardOrder: 'APP-1' }), ['dash', 'dash-sub', 'board-thread', 'board-map', 'board-order']);
  assert.deepEqual(at({ dashboardView: 'device', boardPath: [line] }), ['dash', 'dash-sub']);
  assert.deepEqual(at({ dashboardView: 'work', boardAsk: { id: 'a' } }), ['dash', 'dash-sub', 'board-reply']);
  assert.deepEqual(at({ dashboardView: 'work', boardOrder: 'APP-1' }), ['dash', 'dash-sub', 'board-order']);
  assert.deepEqual(closeView({ dashboardView: 'work', boardOrder: 'APP-1', boardPath: [line] }, 'board-order'), { dashboardView: 'work', boardOrder: null, boardPath: [line] });
  assert.deepEqual(closeView({ dashboardView: 'work', boardPath: [line], boardAsk: { id: 'a' } }, 'board-reply'), { dashboardView: 'work', boardPath: [line], boardAsk: null });
  assert.deepEqual(closeView({ dashboardView: 'work', boardPath: [line] }, 'board-thread'), { dashboardView: 'work', boardPath: [] });
  assert.deepEqual(closeView({ dashboardView: 'work', boardPath: [map, line] }, 'board-thread'), { dashboardView: 'work', boardPath: [map] });
  assert.deepEqual(closeView({ dashboardView: 'work', boardPath: [line, map] }, 'board-map'), { dashboardView: 'work', boardPath: [line] });
  assert.deepEqual(at({ dashboardView: 'device' }), ['dash', 'dash-sub']);
  assert.deepEqual(at({ selected: 'one', dashboardView: 'device' }), ['dash', 'dash-sub', 'window']);
  assert.deepEqual(at({ groupView: 'crew', filesVisible: true }), ['group', 'files']);
  assert.deepEqual(at({ selected: 'one', settingsOpen: true }), ['window', 'settings']);
  assert.deepEqual(at({ selected: 'one', filesVisible: true, settingsOpen: true }), ['window', 'files', 'settings']);
  assert.deepEqual(at({ workspaceSettings: { workspace: 'w' } }), ['workspace-settings']);
  assert.deepEqual(at({ selected: 'one', settingsOpen: true, workspaceSettings: { workspace: 'w' } }), ['window', 'settings', 'workspace-settings']);
  assert.deepEqual(closeView({ selected: 'one', settingsOpen: true, workspaceSettings: { workspace: 'w' } }, 'workspace-settings'), { selected: 'one', settingsOpen: true, workspaceSettings: null });
  assert.deepEqual(closeView({ selected: 'one', dashboardView: 'device' }, 'window'), { selected: null, dashboardView: 'device' });
  assert.deepEqual(closeView({ dashboardView: 'device' }, 'dash-sub'), { dashboardView: 'home' });
  assert.deepEqual(closeView({ dashboardView: 'home' }, 'dash'), { dashboardView: null });
  assert.deepEqual(closeView({ groupView: 'crew' }, 'group'), { groupView: null });
  assert.deepEqual(at({ searchOpen: true }), ['search']);
  assert.deepEqual(at({ searchOpen: true, groupView: 'crew' }), ['search', 'group']);
  assert.deepEqual(at({ searchOpen: true, selected: 'one', findOpen: true, settingsOpen: true }), ['search', 'window', 'find', 'settings']);
  assert.deepEqual(at({ findOpen: true }), []);
  assert.deepEqual(closeView({ selected: 'one', findOpen: true }, 'find'), { selected: 'one', findOpen: false });
  assert.deepEqual(closeView({ searchOpen: true }, 'search'), { searchOpen: false });
  // 层表：从满栈逐层关栈顶，落的每一层正好是它的上一层（生产路径：转场画底页 + MobileApp.applyBack 与 closeView 一致）
  const walk = start => {
    let view = start;
    const walked = [];
    while (layerStack(view).length) { const top = layerStack(view).at(-1); walked.push(top); view = closeView(view, top); }
    return walked;
  };
  assert.deepEqual(walk({ selected: 'one', dashboardView: 'device' }), ['window', 'dash-sub', 'dash']);
  assert.deepEqual(walk({ searchOpen: true, selected: 'one', findOpen: true }), ['find', 'window', 'search']);
});

// —— 共处：抹地址不许把历史状态抹掉（变异：改回 replaceState(null,…) ⇒ 这两条红）——
function fakeBrowser(hash) {
  const location = { origin: 'https://home.example', pathname: '/m/', search: '', hash };
  const calls = [];
  return { location, calls, document: new EventTarget(), navigator: {}, matchMedia: () => ({ matches: false }), localStorage: { getItem: () => null, setItem() {}, removeItem() {} },
    history: { state: { mnav: 2 }, replaceState(state, _t, _url) { calls.push(state); } } };
}

test('notificationWindow 抹地址留住当前历史状态', () => {
  const b = fakeBrowser('#window=two');
  assert.equal(takeNotificationWindow(b), 'two');
  assert.equal(b.calls.length, 1);
  assert.deepEqual(b.calls[0], { mnav: 2 });
});

test('webDeviceSource 配对抹地址留住当前历史状态', async t => {
  const b = fakeBrowser('#pair=123456');
  b.localStorage.setItem(phoneStorageKey, 'fixture');
  globalThis.location = b.location;
  t.after(() => { delete globalThis.location; });
  const source = createWebDeviceSource(b, () => {});
  t.after(source.dispose);
  await source.start().catch(() => {});
  assert.equal(b.calls.length, 1);
  assert.deepEqual(b.calls[0], { mnav: 2 });
});

// —— 真浏览器：三条路一份逻辑、转场、边缘右滑、共处、刷新 ——
const require = createRequire(import.meta.url);
const { build } = require('esbuild');
const renderer = fileURLToPath(new URL('..', import.meta.url));

const ENTRY = `import React, { useState } from 'react';
import { createRoot } from 'react-dom/client';
import MobileApp from './mobile/MobileApp.jsx';
import './src/theme.css';
import './src/typography.css';
import './src/conversation.css';
import './src/message-selection.css';
import './src/image-viewer.css';
import './src/files.css';
import './src/document.css';
import './src/side-panel.css';
import './src/approval.css';
import './src/meeting-approval.css';
import './src/home-group.css';
import './src/inspector.css';
import './mobile/page-transition.css';
import './mobile/mobile.css';
import './mobile/mobile-conversation.css';
import './mobile/mobile-window.css';
import './mobile/mobile-groups.css';
import './mobile/mobile-dashboard.css';
import './mobile/mobile-board.css';
import './mobile/mobile-controls.css';
import './mobile/mobile-files.css';

const base = count => Array.from({ length: count }, (_, index) => ({ id: 'm' + index, role: index % 4 === 3 ? 'user' : 'assistant', text: '第 ' + (index + 1) + ' 条消息，内容不长。', date: '2026-01-01T00:00:' + String(index).padStart(2, '0') + '.000Z' }));
const SESSION = { phase: 'connected', revision: 1, message: '' };
import { mobileSourceFixture } from './test/mobile-source-fixture.mjs';
const offerListeners = new Set(); let offers = [];
window.__publishOffer = offer => { offers = [offer]; offerListeners.forEach(listener => listener()); };
const sourceFixture = mobileSourceFixture();
const fakeSource = { ...sourceFixture, devices: () => [...sourceFixture.devices()], offers: () => offers, subscribe: listener => { offerListeners.add(listener); return () => offerListeners.delete(listener); }, session: () => SESSION, pair() {}, start() {} };
window.__sendOk = true;
createRoot(document.getElementById('root')).render(<MobileApp source={fakeSource} />);`;

const CREW_FIXTURE = `import { useState } from 'react';
window.__imageReads = [];
const loadAttachment = async (_, attachment) => {
  window.__imageReads.push({ path: attachment.path, covered: !!document.querySelector('.mobile-file-page') });
  return (await fetch('./photo.png')).blob();
};
const base = count => Array.from({ length: count }, (_, index) => ({ id: 'm' + index, role: index % 4 === 3 ? 'user' : 'assistant', text: '第 ' + (index + 1) + ' 条消息，内容不长。', date: '2026-01-01T00:00:' + String(index).padStart(2, '0') + '.000Z' }));
export default function useCrew() {
  const [rooms, setRooms] = useState(() => ({
    one: { messages: base(40).concat({ id: 'file1', role: 'assistant', text: '', attachments: [{ id: 'a1', name: '笔记.md', path: '/tmp/notes.md' }, { id: 'a2', name: '页面.html', path: '/tmp/page.html' }], date: '2026-01-01T00:00:41.000Z' }), disconnected: false, approvalsReady: true, approvals: {} },
    two: { messages: base(12), disconnected: false, approvalsReady: true, approvals: {} },
  }));
  const [group, setGroup] = useState(() => base(30));
  window.__push = (id, list) => setRooms(current => ({ ...current, [id]: { ...current[id], messages: current[id].messages.concat(list) } }));
  return {
    agents: { one: { displayName: 'One', state: 'idle', transport: 'local', runner: 'pi' }, two: { displayName: 'Two', state: 'idle', transport: 'local', runner: 'pi' } },
    rooms,
    workspaces: [{ id: 'desk', displayName: '桌子', windows: ['one', 'two'], workDir: '/tmp' }],
    avatars: {}, profile: { name: '你' }, transport: 'ready', projectsReady: true, agentsReady: true,
    get approvalStream() { return window.__stream || 'one'; },
    get sideWindows() { return window.__sides; },
    group, meetingUpdates: { connection: 0, ids: {} }, meetingRequests: [], meetingRequestsReady: true, orders: [], quotas: {}, sessions: {}, notice: '', setNotice() {},
    send: () => Promise.resolve(window.__sendOk !== false), sendCommand: async () => ({ ok: false }), listCommands: async () => [],
    loadAttachment, answerApproval() {}, answerMeeting() {}, loadSessions() {}, saveSettings: async () => {}, abort() {},
  };
}`;

const CLIENT_FIXTURE = `import { makeBoardApi, threads } from './test/mobile-board-fixtures.mjs';
import { threadReads } from './test/thread-reads-fake.mjs';
const boardRead = makeBoardApi();
const longList = () => Array.from({ length: 32 }, (_, index) => ({ kind: 'main', space: 'public', project: 'shell', status: 'discussing', name: '样例讨论 ' + index, needs_human: '待确认' }));
const inListOrder = rows => rows.map((row, index) => ({ ...row, updated_at: String(9000 - index) }));
const boardApi = async (route, options) => {
  if (route === '/api/projects?archived=all') { if (window.__slowProjects) await new Promise(resolve => setTimeout(resolve, 650)); return boardRead('/api/projects', options); }
  if ((window.__slowThread && route.startsWith('/api/threads/') && !route.includes('?')) || (window.__slowMaps && route.startsWith('/api/maps/'))) await new Promise(resolve => setTimeout(resolve, 1500));
  if (window.__sides && route.startsWith('/api/threads?')) return threadReads({ threads: inListOrder([...longList(), ...threads]) }, route);
  return boardRead(route, options);
};
const pending = () => new Promise(() => {});
const files = Object.assign(pending, { preview: async () => ({ url: '/preview/fixture' }) });
export const createDeviceClient = () => ({ deviceId: 'home', key: (...parts) => parts.join(':'), revision: () => 1, device: () => ({ capabilities: ['attachment-files', 'file-preview'], state: 'ready', kind: 'local' }), subscribe: () => () => {}, dispose() {}, api: async (route, options) => {
  if (route === '/api/meetings') return { meetings: [] };
  if (route === '/api/workspaces/desk/docs') return { docs: Object.fromEntries(['system', 'user', 'base', 'claude', 'agents'].map(key => [key, { key, state: 'missing', bytes: 0, symlink: false }])), baseSource: 'app' };
  if (options?.method === 'POST' && route.endsWith('/reply') && window.__holdReply) {
    (window.__inflightReplyPosts ??= []).push({ route, body: options.body });
    await window.__holdReply;
  }
  return boardApi(route, options);
}, health: () => new Promise(resolve => setTimeout(() => resolve({ capabilities: [], agents: {}, canRestart: false }), window.__slowHealth ? 1500 : 0)), fileService: files, projectService: pending, bridge: { restartBackend: pending } });`;
const HOME_FIXTURE = `export default () => ({ enabled: false });`;

const DRIVER = String.raw`const { app, BrowserWindow } = require('electron'); const fs = require('node:fs');
const dir = process.argv[2], scene = process.argv[3];
if (process.platform === 'win32') for (const name of ['disable-backgrounding-occluded-windows', 'disable-renderer-backgrounding', 'disable-background-timer-throttling']) app.commandLine.appendSwitch(name);
const touchInput = require(process.argv[4]);   // 真触摸只有这一份助手（366 的 touch-input.cjs，4033：两份合一）
for (const name of ['home', 'user-data']) fs.mkdirSync(dir + '/' + name, { recursive: true });
app.setPath('home', dir + '/home'); app.setPath('userData', dir + '/user-data');
const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
let win, server;
const cancelClick = 'event=>{if(event.target.id==="prevented"){event.preventDefault();window.preventedClicks++;window.preventedTrusted.push(event.isTrusted)}}';
const registerCancel = 'addEventListener("click",' + cancelClick + ');window.cancelReady=true;';
const cancellation = scene.includes('-dcl-') ? 'addEventListener("DOMContentLoaded",()=>{' + registerCancel + '});'
  : scene.includes('-load-') ? 'addEventListener("load",()=>{' + registerCancel + '});'
  : scene.includes('-timer-') ? 'setTimeout(()=>{' + registerCancel + '},20);'
  : scene.includes('-return-') ? 'addEventListener("DOMContentLoaded",()=>{window.onclick=event=>{if(event.target.id==="prevented"){window.preventedClicks++;window.preventedTrusted.push(event.isTrusted);return false}};window.cancelReady=true});'
  : scene.includes('-during-') ? 'document.addEventListener("click",event=>{if(event.target.id==="prevented")addEventListener("click",' + cancelClick + ',{once:true})});window.cancelReady=true;'
  : registerCancel;
const html = '<!doctype html><meta charset="utf-8"><a id="one" href="#one">one</a><a id="two" href="#two">two</a><a id="three" href="#three">three</a><a id="clear" href="#">clear</a><a id="prevented" href="#ignored">prevented</a><script>window.hashes=[];window.preventedClicks=0;window.preventedTrusted=[];addEventListener("hashchange",()=>hashes.push(location.hash));' + cancellation + '</script>';
const replaceHtml = '<!doctype html><button id="one">one</button><button id="two">two</button><button id="three">three</button><main id="scene"></main><script>window.hashes=[];addEventListener("click",event=>{if(["one","two","three"].includes(event.target.id))location.replace("#"+event.target.id)});addEventListener("hashchange",()=>{hashes.push(location.hash);document.getElementById("scene").textContent=location.hash});</script>';
const stage = name => fs.appendFileSync(dir + '/stages.txt', Date.now() + ' ' + name + '\n');
const js = source => win.webContents.executeJavaScript(source, true);
const wait = async (source, rounds = 400) => { stage('wait ' + source); for (let index = 0; index < rounds; index++) { if (await js(source)) return; await delay(25); } throw Error('Timed out: ' + source); };
const R = { checks: [] }, check = (name, pass, info) => { stage('check ' + name); R.checks.push({ name, pass: !!pass, info }); if (!pass) throw Error(name + ' — ' + JSON.stringify(info)); };
const frameRate = () => js('new Promise(resolve => { let frames = 0, done = false; const tick = () => { if (done) return; frames++; requestAnimationFrame(tick); }; requestAnimationFrame(tick); setTimeout(() => { done = true; resolve({ frames, visibility: document.visibilityState, hasFocus: document.hasFocus(), width: innerWidth, height: innerHeight }); }, 1000); })');
const dbg = () => win.webContents.debugger;
const previewSession = async () => {
  const { targetInfos } = await dbg().sendCommand('Target.getTargets');
  const target = targetInfos.find(info => info.type === 'iframe' && info.url.includes('/preview/fixture'));
  R.frameTarget = target || targetInfos.filter(info => info.type === 'iframe');
  if (!target) throw Error('找不到预览帧的调试目标：' + JSON.stringify(R.frameTarget));
  const { sessionId } = await dbg().sendCommand('Target.attachToTarget', { targetId: target.targetId, flatten: true });
  return sessionId;
};
let touchRaw;   // whenReady 后装（要 webContents）
const touch = async (points, cancel = false, stepMs = 16) => {   // 单指序列：起手/逐点移动/松手（或 cancel）
  stage('touch ' + JSON.stringify(points));
  await touchRaw.start([{ x: points[0][0], y: points[0][1] }]);
  for (let index = 1; index < points.length; index++) { await touchRaw.move([{ x: points[index][0], y: points[index][1] }]); await delay(stepMs); }
  if (cancel) await touchRaw.cancel(); else await touchRaw.end();
  await delay(80);
};
const header = () => js('document.querySelector(".mobile-header")?.textContent || ""');
const atList = async () => (await js('!!document.querySelector(".mobile-windows")')) && !(await js('!!document.querySelector(".mobile-messages")'));
const enterWindow = async id => { await js('document.querySelector("[data-window=\\"' + id + '\\"]").click()'); await wait('!!document.querySelector(".mobile-messages")'); await settle(); };
const openWindowSettings = async () => { await js('document.querySelector(".mobile-header button[aria-label=窗口菜单]").click()'); await wait('!!document.querySelector(".mobile-header [role=menu]")'); await js('[...document.querySelectorAll(".mobile-header [role=menuitem]")].find(b => b.textContent.trim() === "窗口设置").click()'); };
const framed = (selector, pseudo) => js('(() => { const el = document.querySelector(' + JSON.stringify(selector) + '); const read = () => { const c = getComputedStyle(el, ' + JSON.stringify(pseudo || null) + '); return [c.boxShadow, c.borderColor, c.outlineStyle].join(" "); }; const focused = document.activeElement === el, visible = el.matches(":focus-visible"), on = read(); el.blur(); const off = read(); el.focus(); return { focused, visible, drawn: on !== off }; })()');
const backButton = () => js('[...document.querySelectorAll(".mobile-header button")].find(b=>/返回/.test(b.getAttribute("aria-label")||"")).click()');
const sampleFrames = () => js('window.__frames=[];window.__badgeSeen=false;(function f(){const pages=document.querySelectorAll(".mnav-stage > .mnav-page");const el=pages[pages.length-1];window.__badgeSeen=window.__badgeSeen||!!document.querySelector(".jump-latest-button");if(el){window.__frames.push(getComputedStyle(el).transform);}window.__raf=requestAnimationFrame(f);})()');
const stopFrames = () => js('cancelAnimationFrame(window.__raf);window.__frames');
const histLen = () => js('window.history.length');
const QUIET = 'new Promise(resolve => { const channel = new MessageChannel(), until = Date.now() + 10000; let clean = 0;'
  + ' const moving = () => !!document.querySelector(".mnav-under") || [...document.querySelectorAll(".mnav-page")].some(el => el.getAnimations().some(a => a.playState === "running"));'
  + ' const next = () => { let sent = false; const go = () => { if (!sent) { sent = true; channel.port2.postMessage(0); } }; requestAnimationFrame(go); setTimeout(go, 50); };'
  + ' channel.port1.onmessage = () => { const late = Date.now() > until; clean = moving() ? 0 : clean + 1; if (late || clean === 3) { channel.port1.close(); resolve(!late); } else next(); };'
  + ' channel.port2.postMessage(0); })';
const settle = async () => { await delay(320); stage('settle'); if (!await js(QUIET)) throw Error('Timed out: settle（转场 10 秒没放完）'); };

app.whenReady().then(async () => { try {
  if (app.getPath('home') !== dir + '/home' || app.getPath('userData') !== dir + '/user-data') throw Error('隔离没生效');
  win = new BrowserWindow({ show: false, width: 390, height: 844, webPreferences: { contextIsolation: true, nodeIntegration: false, sandbox: true, backgroundThrottling: false } });
  if (process.platform === 'win32') win.showInactive();
  win.webContents.on('console-message', event => { if (event.level === 3) R.errors = (R.errors || []).concat(String(event.message).slice(0, 200)); });
  if (scene.startsWith('file-')) {
    const repo = require('node:path').resolve(require('node:path').dirname(process.argv[4]), '../../..');
    const express = require(repo + '/node_modules/express');
    const { createPreviewRouter } = require(repo + '/src/routes/preview.js');
    const fixture = express();
    fixture.use(createPreviewRouter({ files: { readWholeHtml: () => ({ bytes: Buffer.from((scene.includes('prolog') ? '<?xml version="1.0"?><!--><!---><!--lead--!><!legacy>' : '') + (scene.includes('replace') ? replaceHtml : html)) }) }, previews: { get: id => id === 'fixture' ? { location: 'workspace:fixture', path: 'page.html' } : null }, requireToken: (_req, _res, next) => next() }));
    fixture.use(express.static(dir));
    server = require('node:http').createServer(fixture);
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    const base = 'http://127.0.0.1:' + server.address().port;
    await win.loadURL(base + '/dummy.html'); await win.loadURL(base + '/index.html');
  } else if (scene === 'cold') await win.loadFile(dir + '/index.html', { hash: 'window=two' });
  else { await win.loadFile(dir + '/dummy.html'); await win.loadFile(dir + '/index.html'); }   // dummy = 可识别的外部前页：最外层返回「离开页面」要能观测到（rev1 测试缺口）
  await wait('!!document.querySelector(".mobile-windows")');
  win.webContents.setFrameRate(60);   // 转场帧采样靠 rAF，强制出帧
  stage('windows-layer');
  R.frames = await frameRate();
  stage('frames ' + JSON.stringify(R.frames));
  dbg().attach('1.3');
  touchRaw = touchInput(win.webContents);

  if (scene === 'attachment-cover') {
    const push = (id, sized = true) => js('window.__push("one", ' + JSON.stringify([{ id, role: 'assistant', text: '', date: '2026-01-01T00:10:00Z', attachments: [{ name: id + '.png', type: 'image/png', path: id, ...(sized ? { width: 1254, height: 1254 } : {}) }] }]) + ')');
    const card = id => 'document.querySelector(\'[data-chat-message-id="' + id + '"] .attachment-image\')';
    await enterWindow('one');
    await push('already-seen');
    await wait(card('already-seen') + '?.querySelector("img")?.naturalWidth > 0');
    await js('document.querySelector("button.attachment-file-button").click()');
    await wait('!!document.querySelector(".mobile-file-page")');
    await push('legacy-hidden', false);
    await wait('window.__imageReads.some(read => read.path === "legacy-hidden" && read.covered)');
    await push('sized-hidden');
    await wait('(() => { const card = ' + card('sized-hidden') + '; if (!card) return false; const box = card.getBoundingClientRect(), panel = document.querySelector(".mobile-messages").getBoundingClientRect(); return getComputedStyle(card).visibility === "hidden" && box.top < panel.bottom && box.bottom > panel.top; })()');
    const frames = () => js('new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve(true))))');
    const messages = 'document.querySelector(".mobile-messages")';
    const unread = () => js('!window.__imageReads.some(read => read.path === "sized-hidden")');
    await frames();
    check('文件页盖着、图片虽与滚动区相交但不读取', await unread(), await js('window.__imageReads'));
    await js('(()=>{const n=' + messages + ';n.dispatchEvent(new WheelEvent("wheel",{bubbles:true,cancelable:true,deltaY:-120}));n.scrollTop=n.scrollHeight/3;n.dispatchEvent(new Event("scroll"));n.dispatchEvent(new Event("scrollend"));})()');
    await wait('!!document.querySelector(".jump-latest-button")');
    await js('window.history.back()');
    await wait('!document.querySelector(".mobile-file-page")');
    await frames();
    check('回到对话、尺寸图还在滚动区外时不读取', await js(card('sized-hidden') + '.getBoundingClientRect().top >= ' + messages + '.getBoundingClientRect().bottom') && await unread(), await js('window.__imageReads'));
    await js('(()=>{const n=' + messages + ';n.dispatchEvent(new WheelEvent("wheel",{bubbles:true,cancelable:true,deltaY:120}));n.scrollTop=n.scrollHeight;n.dispatchEvent(new Event("scroll"));n.dispatchEvent(new Event("scrollend"));})()');
    await wait(card('sized-hidden') + '?.querySelector("img")?.naturalWidth > 0');
    await frames();
    const reads = await js('window.__imageReads');
    check('文件退场后只读新图一次、已读图不重读', JSON.stringify(reads) === JSON.stringify([{ path: 'already-seen', covered: false }, { path: 'legacy-hidden', covered: true }, { path: 'sized-hidden', covered: false }]), reads);
  } else if (scene.startsWith('file-')) {
    await enterWindow('one');
    if (scene.includes('clone')) await js('history.pushState(history.state, "")');
    await js('[...document.querySelectorAll("button.attachment-file-button")].find(b=>b.textContent.includes("页面.html")).click()');
    await wait('!!document.querySelector("iframe.side-panel-html-frame")');
    const frame = () => win.webContents.mainFrame.framesInSubtree.find(frame => frame.url.includes('/preview/fixture'));
    for (let index = 0; index < 400 && !frame(); index++) await delay(25);
    if (!frame()) throw Error('HTML frame did not load');
    const inFrame = source => frame().executeJavaScript(source);
    for (let index = 0; index < 400 && !(await inFrame('document.readyState === "complete"')); index++) await delay(25);
    if (!scene.includes('replace')) {
      for (let index = 0; index < 400 && !(await inFrame('window.cancelReady === true')); index++) await delay(25);
      check('页面取消处理器已注册', await inFrame('window.cancelReady === true'));
    }
    check('doctype保留标准模式', (await inFrame('document.compatMode')) === 'CSS1Compat');
    if (scene.includes('replace')) check('C-002夹具没有锚点', await inFrame('document.querySelectorAll("a[href]").length === 0'));
    if (scene.includes('clone')) await js('history.pushState(history.state, "")');
    const before = await histLen();
    for (const id of ['one', 'two', 'three']) {
      if (scene.includes('push')) await inFrame('history.pushState({step:' + JSON.stringify(id) + '}, "", ' + JSON.stringify('#' + id) + ')');
      else await inFrame('document.getElementById(' + JSON.stringify(id) + ').click()');
      await delay(60);
    }
    if (scene.includes('replace')) check('C-002脚本replace已切到第三幕', await inFrame('document.getElementById("scene").textContent === "#three"'));
    const during = scene.includes('-during-');
    if (scene.includes('prevented')) {
      if (scene === 'file-prevented-button') await inFrame('document.getElementById("prevented").click()');
      else {
        await settle();
        const link = await inFrame('(()=>{const r=document.getElementById("prevented").getBoundingClientRect();return {x:r.left+r.width/2,y:r.top+r.height/2}})()');
        const frameBox = await js('(()=>{const el=document.querySelector("iframe.side-panel-html-frame"),r=el.getBoundingClientRect();return {x:r.left+el.clientLeft,y:r.top+el.clientTop}})()');
        const point = { x: frameBox.x + link.x, y: frameBox.y + link.y, button: 'left', clickCount: 1 };
        R.click = { point, frameBox, link, hit: await js('(()=>{const el=document.elementFromPoint(' + point.x + ',' + point.y + ');return el ? { tag: el.tagName, cls: String(el.className) } : null})()') };
        const sessionId = await previewSession();
        await dbg().sendCommand('Input.dispatchMouseEvent', { x: link.x, y: link.y, button: 'left', clickCount: 1, type: 'mousePressed' }, sessionId);
        await dbg().sendCommand('Input.dispatchMouseEvent', { x: link.x, y: link.y, button: 'left', clickCount: 1, type: 'mouseReleased' }, sessionId);
      }
      await delay(60);
      const cancelled = await inFrame('({ clicks: preventedClicks, hash: location.hash, hashes: [...hashes], trusted: [...preventedTrusted] })');
      if (scene !== 'file-prevented-button') check('取消边界用真实浏览器点击触发', cancelled.trusted.length === 1 && cancelled.trusted[0] === true, { ...cancelled, click: R.click, frames: R.frames });
      if (during) check('C-003同次点击新挂取消器不兜', cancelled.clicks === 1 && cancelled.hash === '#ignored' && cancelled.hashes.length === 4, cancelled);
      else check('页面点击前已注册的window取消器不接管', cancelled.clicks === 1 && cancelled.hash === '#three' && cancelled.hashes.length === 3, cancelled);
    }
    if (scene.includes('clear')) { await inFrame('document.getElementById("clear").click()'); await delay(60); }
    const after = await histLen(), hash = await inFrame('location.hash');
    check('HTML链接或pushState正常切幕', hash === (scene.includes('clear') ? '' : during ? '#ignored' : '#three'), { before, after, hash, events: await inFrame('JSON.stringify(hashes)') });
    if (!scene.includes('push')) check('HTML的hashchange照常触发', (await inFrame('hashes.length')) === (scene.includes('clear') || during ? 4 : 3));
    const leave = () => js('[...document.querySelectorAll(".mobile-file-header button")].find(b=>b.textContent.includes("返回")).click()');
    if (scene.includes('swipe')) await touch([[8, 400], [120, 400], [260, 400]]);
    else if (scene.endsWith('history')) await js('history.back()');
    else await leave();
    if (scene.includes('double')) {
      await wait('document.querySelector(".mobile-shell")?.classList.contains("files-leaving")');
      await leave();
    }
    await wait('!document.querySelector(".mobile-file-page")'); await settle();
    check('一次返回直接离开HTML文件', !(await js('!!document.querySelector(".mobile-file-page")')));
    check('链接或pushState没有增加联合历史', after === before, { before, after });
    if (!scene.includes('double')) {
      check('文件退出停在原窗口', (await header()).includes('One'));
      await js('history.back()'); await wait('!!document.querySelector(".mobile-windows") && !document.querySelector(".mobile-messages")'); await settle();
    }
    check('再返回一次回列表、不重现文件', await atList() && !(await js('!!document.querySelector(".mobile-file-page")')));
    await js('history.back()'); await delay(500);
    check('列表的下一次返回正常离开App', String(await js('location.href')).endsWith('/dummy.html'), await js('location.href'));
  } else if (scene === 'workspace-swipe') {
    const shown = selector => js('!!document.querySelector(' + JSON.stringify(selector + '[open]') + ')');
    const press = (scope, label) => js('[...document.querySelectorAll(' + JSON.stringify(scope + ' button') + ')].find(b => (b.getAttribute("aria-label") || b.textContent.trim()) === ' + JSON.stringify(label) + ').click()');
    const settings = 'dialog.workspace-settings-dialog', archive = 'dialog[aria-labelledby="workspace-archive-title"]', discard = 'dialog[aria-labelledby="workspace-doc-discard-title"]', editor = 'dialog.workspace-doc-editor';
    const swipe = () => touch([[8, 400], [200, 400], [330, 400]]);
    await press('.mobile-windows', '桌子 的工作区设置'); await wait('!!document.querySelector("dialog.workspace-settings-dialog[open]")');
    await js('document.querySelector("#workspace-settings-tab-data").click()'); await press(settings, '归档工作区'); await wait('!!document.querySelector(' + JSON.stringify(archive + '[open]') + ')');
    await swipe(); await delay(200);
    check('归档确认开着时右滑不起作用', (await shown(archive)) && (await shown(settings)));
    await press(archive, '取消'); await wait('!document.querySelector(' + JSON.stringify(archive) + ')');
    await js('document.querySelector("#workspace-settings-tab-prompt").click()');
    await press('.workspace-doc-row[aria-label="SP 第一段"]', '现在去写'); await wait('!!document.querySelector(' + JSON.stringify(editor + '[open]') + ')');
    await swipe(); await delay(200);
    check('说明书编辑器开着时右滑不起作用', (await shown(editor)) && (await shown(settings)));
    await js('(() => { const area = document.querySelector("dialog.workspace-doc-editor textarea"); Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value").set.call(area, "草稿"); area.dispatchEvent(new Event("input", { bubbles: true })); })()');
    await press(editor, '保存草稿'); await wait('!document.querySelector(' + JSON.stringify(editor) + ')');
    await swipe(); await wait('!!document.querySelector(' + JSON.stringify(discard + '[open]') + ')');
    check('有没保存的说明书时右滑先问', await shown(settings));
    await press(discard, '放弃并继续'); await wait('!document.querySelector("dialog.workspace-settings-dialog")');
    check('放弃后回到小机列表', await atList());
    await enterWindow('one');
    await openWindowSettings(); await wait('!!document.querySelector("dialog.window-settings[open]")');
    await press('dialog.window-settings', '桌子 的工作区设置'); await wait('!!document.querySelector("dialog.workspace-settings-dialog[open]")');
    await swipe(); await wait('!document.querySelector("dialog.workspace-settings-dialog")');
    check('从窗口设置进来的工作区设置右滑只关自己', await shown('dialog.window-settings'));
    await swipe(); await delay(200);
    check('回到窗口设置后右滑仍不起作用', (await shown('dialog.window-settings')) && (await header()).includes('One'));
    await press('dialog.window-settings', '桌子 的工作区设置'); await wait('!!document.querySelector("dialog.workspace-settings-dialog[open]")');
    const depth = await js('history.state && JSON.stringify(history.state)');
    await touchRaw.start([{ x: 8, y: 400 }]); await touchRaw.move([{ x: 55, y: 400 }]); await delay(16);
    await js('window.__publishOffer({ id: "late", deviceName: "书房", url: "http://192.0.2.8:4317", code: "1234" })'); await wait('!!document.querySelector(\'dialog[aria-labelledby="phone-offer-title"][open]\')');
    await touchRaw.move([{ x: 222, y: 400 }]); await delay(16); await touchRaw.move([{ x: 330, y: 400 }]); await touchRaw.end(); await settle();
    check('划到一半弹出配对提示，松手不关底下的工作区设置', (await shown(settings)) && (await shown('dialog.window-settings')) && await shown('dialog[aria-labelledby="phone-offer-title"]'));
    check('划到一半弹出配对提示，返回历史不动', (await js('history.state && JSON.stringify(history.state)')) === depth, depth);
  } else if (scene === 'workspace-back') {
    await js('[...document.querySelectorAll(".mobile-windows button")].find(b => b.getAttribute("aria-label") === "桌子 的工作区设置").click()');
    await wait('!!document.querySelector("dialog.workspace-settings-dialog[open]")'); await settle();
    const point = await js('(() => { const button = document.querySelector(".workspace-settings-back button"), box = button.getBoundingClientRect(), x = box.left + box.width / 2, y = box.top + box.height / 2, hit = document.elementFromPoint(x, y); return { x, y, hit: hit && (hit.closest("button")?.getAttribute("aria-label") || hit.tagName + "." + hit.className) }; })()');
    check('返回键中心点下去落在返回键上', point.hit === '返回', point);
    await touch([[point.x, point.y]]);
    await wait('!document.querySelector("dialog.workspace-settings-dialog")');
    check('点返回键回到小机列表', await atList());
  } else if (scene === 'window-menu-tap') {
    await enterWindow('one');
    const center = selector => js('(() => { const box = ' + selector + '.getBoundingClientRect(); return { x: box.left + box.width / 2, y: box.top + box.height / 2 }; })()');
    const trigger = await center('document.querySelector(".mobile-header button[aria-label=窗口菜单]")');
    await touch([[trigger.x, trigger.y]]);
    await wait('!!document.querySelector(".mobile-header [role=menu]:popover-open")');
    const height = await js('String(document.querySelector(".mobile-header [role=menu]").computedStyleMap().get("height"))');
    check('窗口菜单高度按内容排，不用弹层默认的 fit-content（WebKit 里它撑满整屏，按下一重排菜单项就挪走）', height === 'auto', height);
    const item = await center('[...document.querySelectorAll(".mobile-header [role=menuitem]")].find(b => b.textContent.trim() === "窗口设置")');
    await touch([[item.x, item.y]]);
    await wait('!!document.querySelector("dialog.window-settings[open]")');
    check('照「窗口设置」的位置真点一下就进窗口设置', !(await js('!!document.querySelector(".mobile-header [role=menu]:popover-open")')));
  } else if (scene === 'sheet-drag') {
    const sheet = 'dialog.window-settings', pages = sheet + ' .settings-tab-pages';
    const open = async () => { await openWindowSettings(); await wait('!!document.querySelector("' + sheet + '[open]")'); await delay(400); };
    const at = async () => { const box = await js('(() => { const r = document.querySelector("' + pages + '").getBoundingClientRect(); return { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + 40) }; })()'); return box; };
    const down = (from, by, steps, stepMs) => touch(Array.from({ length: steps + 1 }, (_, index) => [from.x, from.y + Math.round(by * index / steps)]), false, stepMs);
    const rest = () => js('(() => { const el = document.querySelector("' + sheet + '"); return !!el && el.open && !el.style.transform && !el.getAnimations().some(a => a.playState === "running"); })()');
    await enterWindow('one'); await open();
    const closed = async () => { for (let round = 0; round < 80; round++) { if (await js('!document.querySelector("' + sheet + '")')) return true; await delay(25); } return false; };
    await down(await at(), 480, 8, 16);
    const gone = await closed(); await settle();
    check('往下拖够了关上', gone && (await header()).includes('One'));
    await open();
    await down(await at(), 60, 6, 80); await delay(400);
    check('往下拖一点弹回原位', await rest());
    const from = await at();
    await touchRaw.start([from]);
    for (const dy of [15, 25, 38]) { await touchRaw.move([{ x: from.x, y: from.y + dy }]); await delay(100); }
    await touchRaw.end();
    const bouncing = await js('document.querySelector("' + sheet + '").getAnimations().some(a => a.playState === "running")');
    const title = await js('(() => { const r = document.querySelector("' + sheet + ' .ui-dialog-heading h2").getBoundingClientRect(); return { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) }; })()');
    await touchRaw.start([title]); await touchRaw.end(); await delay(500);
    check('短拖弹回途中轻点标题也回原位', bouncing && await rest(), { bouncing, transform: await js('document.querySelector("' + sheet + '")?.style.transform') });
    await js('(() => { const el = document.querySelector("' + pages + '"); const tall = document.createElement("div"); tall.style.cssText = "flex: none; height: 2000px"; el.appendChild(tall); el.scrollTop = 300; })()');
    await down(await at(), 480, 8, 16); await delay(400);
    check('内容没在顶上时往下拖不关', await rest());
  } else if (scene === 'project-board-back') {
    await js('window.__sides = [{ id: "side1", displayName: "实现鼠 · 压缩与换窗", workspace: "desk", side: { parentThread: "压缩与换窗", collected: false } }]; true');
    await js('[...document.querySelectorAll(".mobile-nav button")].find(b => b.textContent === "project").click()');
    const row = '[data-thread="压缩与换窗"]', toggle = row + ' .project-thread-toggle', entry = row + ' .project-sidebar-board', page = '.mobile-page:has(.mobile-projects)';
    await wait('!!document.querySelector(' + JSON.stringify(toggle) + ')');
    await js('document.querySelector(' + JSON.stringify(toggle) + ').click()');
    await wait('!!document.querySelector(' + JSON.stringify(entry) + ')');
    await js('document.querySelector(' + JSON.stringify(entry) + ').scrollIntoView({ block: "center" })');
    const before = await js('document.querySelector(' + JSON.stringify(page) + ').scrollTop');
    await js('window.__slowProjects = true; document.querySelector(' + JSON.stringify(entry) + ').click()');
    await wait('(document.querySelector(".mobile-thread-head")?.textContent || "").includes("压缩与换窗")'); await settle();
    const look = () => js('({ scroll: document.querySelector(' + JSON.stringify(page) + ')?.scrollTop, expanded: document.querySelector(' + JSON.stringify(toggle) + ')?.getAttribute("aria-expanded"), entry: !!document.querySelector(' + JSON.stringify(entry) + '), header: document.querySelector(".mobile-header")?.textContent })');
    await backButton(); await settle();
    const early = await look(); await delay(700); const after = await look();
    check('看板退回 project 时那条线还展开着、入口还在、停在原来的位置', before > 0 && [early, after].every(at => at.expanded === 'true' && at.entry && at.scroll === before && !at.header.includes('压缩与换窗')), { before, early, after });
  } else if (scene === 'list-back') {
    await js('(() => { const style = document.createElement("style"); style.textContent = ".mobile-windows, .mobile-groups { padding-bottom: 3000px; }"; document.head.appendChild(style); })()');
    const kept = async (list, enter, row) => {
      const page = '.mobile-page:has(' + list + ')';
      await js('document.querySelector(' + JSON.stringify(page) + ').scrollTop = 420');
      await delay(100);
      const before = await js('document.querySelector(' + JSON.stringify(page) + ').scrollTop');
      await enter(); await backButton();
      await wait('!!document.querySelector(' + JSON.stringify(row) + ')');
      const early = await js('document.querySelector(' + JSON.stringify(page) + ').scrollTop'); await settle();
      const after = await js('document.querySelector(' + JSON.stringify(page) + ').scrollTop');
      return { before, early, after, ok: before === 420 && early === before && after === before };
    };
    const windows = await kept('.mobile-windows', () => enterWindow('one'), '[data-window="one"]');
    check('小机列表滚下去进窗口再退回，停在原处', windows.ok, windows);
    await js('[...document.querySelectorAll(".mobile-nav button")].find(b => b.textContent === "group").click()');
    await wait('!!document.querySelector(".mobile-group-row")'); await settle();
    const groups = await kept('.mobile-groups', async () => { await js('[...document.querySelectorAll(".mobile-group-row")].find(b => b.textContent.includes("工单群")).click()'); await wait('!!document.querySelector(".mobile-messages")'); await settle(); }, '.mobile-group-row');
    check('群列表滚下去进群再退回，停在原处', groups.ok, groups);
  } else if (scene === 'board-back') {
    await js('window.__sides = [{ id: "one", displayName: "One", workspace: "desk", side: { parentThread: "压缩与换窗", collected: false } }]; (() => { const style = document.createElement("style"); style.textContent = ".mobile-board-thread .mobile-board-boundary, .mobile-board-map .map-node, .mobile-agent-card { margin-bottom: 1200px; }"; document.head.appendChild(style); })()');
    const thread = '.mobile-board-thread', map = '.mobile-board-map', device = '.mobile-device-kept';
    const threadReady = '!!document.querySelector(".mobile-board-thread .mobile-board-boundary")';
    const mapReady = '(() => { const rows = [...document.querySelectorAll(".mobile-board-map .line-row")].map(b => b.textContent); return rows.some(t => t.includes("压缩与换窗")) && rows.some(t => t.includes("表情包")); })()';
    const deviceReady = '!!document.querySelector(".mobile-agent-card[data-agent=one]")';
    const scrolled = page => js('document.querySelector(' + JSON.stringify(page) + ')?.scrollTop ?? null');
    const scrollTo = async (page, top) => { await js('document.querySelector(' + JSON.stringify(page) + ').scrollTop = ' + top); await delay(100); return scrolled(page); };
    const tap = (selector, words) => js('[...document.querySelectorAll(' + JSON.stringify(selector) + ')].find(b => b.textContent.includes(' + JSON.stringify(words) + ')).click()');
    const toWindow = async () => {
      await js('(() => { const select = document.querySelector(".mobile-board-thread .thread-actions-select"); Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, "value").set.call(select, "desk"); select.dispatchEvent(new Event("change", { bubbles: true })); })()');
      await wait('[...document.querySelectorAll(".mobile-board-thread .thread-actions button")].some(b => b.textContent === "去那个窗口" && !b.disabled)');
      await tap('.mobile-board-thread .thread-actions button', '去那个窗口');
      await wait('!!document.querySelector(".mobile-messages")'); await settle();
    };
    const back = async (page, ready, meddle = '') => {
      await backButton(); await settle();
      const arrived = await js(ready), early = await scrolled(page);
      if (meddle) await js(meddle);
      await wait(ready); await settle(); await delay(300);
      return { arrived, early, after: await scrolled(page) };
    };

    await js('document.querySelector(".mobile-header button[aria-label=Dashboard]").click()');
    await wait('[...document.querySelectorAll(".mobile-dashboard-links button")].some(b => b.textContent === "设备·状态")'); await settle();
    await tap('.mobile-dashboard-links button', '设备·状态');
    await wait(deviceReady); await settle();
    const deviceBefore = await scrollTo(device, 700);
    await js('window.__slowHealth = true; document.querySelector(".mobile-agent-card[data-agent=one] button[aria-label=会话记录]").click()');
    await wait('!!document.querySelector(".mobile-history")'); await settle();
    const deviceTrip = await back(device, deviceReady);
    check('设备页滚下去进窗口再退回，数据晚到也回到原处', deviceBefore === 700 && !deviceTrip.arrived && deviceTrip.early < deviceBefore && deviceTrip.after === deviceBefore, { deviceBefore, ...deviceTrip });
    await backButton(); await settle(); await backButton(); await settle();

    await js('[...document.querySelectorAll(".mobile-nav button")].find(b => b.textContent === "project").click()');
    const row = '[data-thread="压缩与换窗"]', toggle = row + ' .project-thread-toggle', entry = row + ' .project-sidebar-board';
    await wait('!!document.querySelector(' + JSON.stringify(toggle) + ')');
    await js('document.querySelector(' + JSON.stringify(toggle) + ').click()');
    await wait('!!document.querySelector(' + JSON.stringify(entry) + ')');
    await js('document.querySelector(' + JSON.stringify(entry) + ').click()');
    await wait(threadReady); await settle();
    const threadBefore = await scrollTo(thread, 700);
    await toWindow();
    await js('window.__slowThread = true');
    const threadTrip = await back(thread, threadReady);
    check('线详情滚下去进窗口再退回，数据晚到也回到原处', threadBefore === 700 && !threadTrip.arrived && threadTrip.early < threadBefore && threadTrip.after === threadBefore, { threadBefore, ...threadTrip });
    await toWindow();
    const moved = await back(thread, threadReady, '(() => { const el = document.querySelector(".mobile-board-thread"); el.dispatchEvent(new WheelEvent("wheel", { bubbles: true, deltaY: -40 })); el.scrollTop = 0; })()');
    check('线详情数据回来之前先动了手，数据回来不拽回去', !moved.arrived && moved.after === 0, moved);

    await js('window.__slowThread = false; document.querySelector(".mobile-board-thread .mobile-thread-map-link").click()');
    await wait('!!document.querySelector(".mobile-board-map .map-node-located")'); await settle();
    await tap('.mobile-board-map .map-item-head', '换窗不丢手上的事');
    await tap('.mobile-board-map .map-item-head', '聊天里的小东西');
    await wait(mapReady); await settle();
    const mapBefore = await scrollTo(map, 900);
    await tap('.mobile-board-map .line-row', '压缩与换窗');
    await wait(threadReady); await settle();
    await toWindow();
    await js('window.__slowMaps = true');
    await back(thread, threadReady);
    const mapTrip = await back(map, mapReady);
    const opened = await js('[...document.querySelectorAll(".mobile-board-map .map-item-head")].find(b => b.textContent.includes("聊天里的小东西"))?.getAttribute("aria-expanded")');
    check('地图展开别的项、滚下去，进线进窗口再退回来，那项还展开、停在原处', mapBefore === 900 && !mapTrip.arrived && mapTrip.early < mapBefore && mapTrip.after === mapBefore && opened === 'true', { mapBefore, opened, ...mapTrip });
  } else if (scene === 'pointer-focus') {
    const gear = '.mobile-header button[aria-label=窗口菜单]';
    const look = selector => js('(() => { const el = document.querySelector(' + JSON.stringify(selector) + '); const c = getComputedStyle(el); return { shadow: c.boxShadow, border: c.borderColor, outline: c.outlineStyle }; })()');
    const state = () => js('(() => { const el = document.querySelector(' + JSON.stringify(gear) + '); return { mode: document.documentElement.dataset.mobileInput, focused: document.activeElement === el, visible: el.matches(":focus-visible"), tip: !!document.querySelector(".ui-tooltip:popover-open") }; })()');
    const menuFirst = '.mobile-header [role=menuitem]', close = 'dialog.window-settings button[aria-label=关闭窗口设置]';
    const openSettings = async () => {
      await js('document.querySelector(' + JSON.stringify(gear) + ').click()'); await wait('document.activeElement === document.querySelector(' + JSON.stringify(menuFirst) + ')');
      const menu = await framed(menuFirst);
      await js('[...document.querySelectorAll(' + JSON.stringify(menuFirst) + ')].find(b => b.textContent.trim() === "窗口设置").click()');
      await wait('document.activeElement === document.querySelector(' + JSON.stringify(close) + ')'); await settle();
      return { menu, close: await framed(close, '::before') };
    };
    await enterWindow('one');
    const rest = await look(gear);
    // WebKit 把脚本挪过去的焦点（开弹层自动聚焦、关弹层还焦点）算成可见焦点；Chromium 只在刚按过键时这样判。按一个不切键盘模式的键，造出同一个状态。
    for (const type of ['keyDown', 'keyUp']) await dbg().sendCommand('Input.dispatchKeyEvent', { type, key: 'a', code: 'KeyA', windowsVirtualKeyCode: 65 });
    const pointerOpened = await openSettings();
    check('手指模式打开菜单、窗口设置自动聚焦：菜单第一项和 ⊗ 不画焦点框', [pointerOpened.menu, pointerOpened.close].every(at => at.focused && at.visible && !at.drawn), pointerOpened);
    await js('document.querySelector(' + JSON.stringify(close) + ').click()');
    await wait('!document.querySelector("dialog.window-settings")'); await settle();
    const back = await state(), backLook = await look(gear);
    check('手指模式关掉窗口设置、焦点还给齿轮：不画焦点框、不弹名字', back.mode === 'pointer' && back.focused && back.visible && !back.tip && JSON.stringify(backLook) === JSON.stringify(rest), { back, rest, backLook });
    for (const type of ['keyDown', 'keyUp']) await dbg().sendCommand('Input.dispatchKeyEvent', { type, key: 'Tab', code: 'Tab', windowsVirtualKeyCode: 9 });
    await js('document.activeElement.blur(); document.querySelector(' + JSON.stringify(gear) + ').focus()'); await delay(100);
    const keyed = await state(), keyedLook = await look(gear);
    check('键盘模式焦点到齿轮：照旧画焦点框、照旧弹名字', keyed.mode === 'keyboard' && keyed.visible && keyed.tip && keyedLook.shadow !== rest.shadow && keyedLook.border !== rest.border, { keyed, rest, keyedLook });
    const keyedOpened = await openSettings();
    check('键盘模式打开菜单、窗口设置：菜单第一项和 ⊗ 照旧画焦点框', [keyedOpened.menu, keyedOpened.close].every(at => at.focused && at.visible && at.drawn), keyedOpened);
  } else if (scene === 'pointer-focus-viewer-path') {
    const image = '[data-chat-message-id="seen-photo"] .attachment-image', canvas = 'dialog.image-viewer-dialog .image-viewer-canvas', path = '[data-chat-message-id="path-note"] .message-path-link';
    await enterWindow('one');
    await js('window.__push("one", ' + JSON.stringify([{ id: 'seen-photo', role: 'assistant', text: '', date: '2026-01-01T00:10:00Z', attachments: [{ name: 'seen-photo.png', type: 'image/png', path: 'seen-photo', width: 1254, height: 1254 }] }]) + ')');
    await wait('document.querySelector(' + JSON.stringify(image) + ')?.querySelector("img")?.naturalWidth > 0');
    await js('window.__push("one", ' + JSON.stringify([{ id: 'path-note', role: 'assistant', text: '改在 \u0060/tmp/notes.md\u0060。', date: '2026-01-01T00:10:01Z' }]) + ')');
    await wait('!!document.querySelector(' + JSON.stringify(path) + ')');
    const viewer = async () => {
      await js('document.querySelector(' + JSON.stringify(image) + ').click()');
      await wait('document.activeElement === document.querySelector(' + JSON.stringify(canvas) + ')');
      const seen = await framed(canvas);
      await js('document.querySelector("dialog.image-viewer-dialog button[aria-label=关闭大图]").click()');
      await wait('!document.querySelector("dialog.image-viewer-dialog")');
      return seen;
    };
    const pathTip = async () => {
      await js('document.activeElement?.blur(); document.querySelector(' + JSON.stringify(path) + ').focus()'); await delay(100);
      const seen = await js('({ mode: document.documentElement.dataset.mobileInput, focused: document.activeElement === document.querySelector(' + JSON.stringify(path) + '), visible: document.activeElement.matches(":focus-visible"), tip: !!document.querySelector(".ui-tooltip:popover-open") })');
      await js('document.activeElement.blur()'); await delay(50);
      return seen;
    };
    // 同 pointer-focus：按一个不切键盘模式的键，让 Chromium 也把脚本挪的焦点算成可见焦点。
    for (const type of ['keyDown', 'keyUp']) await dbg().sendCommand('Input.dispatchKeyEvent', { type, key: 'a', code: 'KeyA', windowsVirtualKeyCode: 65 });
    const pointerViewer = await viewer();
    check('手指模式打开看图层、画布自动聚焦：不画焦点框', pointerViewer.focused && pointerViewer.visible && !pointerViewer.drawn, pointerViewer);
    const pointerPath = await pathTip();
    check('手指模式脚本把焦点挪到消息里的路径：不弹提示', pointerPath.mode === 'pointer' && pointerPath.focused && pointerPath.visible && !pointerPath.tip, pointerPath);
    for (const type of ['keyDown', 'keyUp']) await dbg().sendCommand('Input.dispatchKeyEvent', { type, key: 'Tab', code: 'Tab', windowsVirtualKeyCode: 9 });
    const keyedViewer = await viewer();
    check('键盘模式打开看图层：画布照旧画焦点框', keyedViewer.focused && keyedViewer.visible && keyedViewer.drawn, keyedViewer);
    const keyedPath = await pathTip();
    check('键盘模式焦点到消息里的路径：照旧弹提示', keyedPath.mode === 'keyboard' && keyedPath.focused && keyedPath.visible && keyedPath.tip, keyedPath);
  } else if (scene === 'board-focus') {
    const tab = async () => { for (const type of ['keyDown', 'keyUp']) await dbg().sendCommand('Input.dispatchKeyEvent', { type, key: 'Tab', code: 'Tab', windowsVirtualKeyCode: 9 }); };
    const tabTo = async selector => { for (let round = 0; round < 80; round++) { await tab(); if (await js('document.activeElement === document.querySelector(' + JSON.stringify(selector) + ')')) return true; } return false; };
    const look = selector => js('(() => { const el = document.querySelector(' + JSON.stringify(selector) + '); const c = getComputedStyle(el); return { shadow: c.boxShadow, border: c.borderColor, outline: c.outlineStyle }; })()');
    await js('[...document.querySelectorAll(".mobile-header button")].find(b => b.getAttribute("aria-label") === "Dashboard").click()'); await settle();
    await js('[...document.querySelectorAll(".mobile-dashboard-links button")].find(b => b.textContent.includes("看板")).click()');
    await wait('!!document.querySelector(".mobile-pending-card .ask-actions button")'); await settle();
    const reply = '.mobile-pending-card .ask-actions button:not([data-variant=primary])';
    const replyRest = await look(reply), replyReached = await tabTo(reply), replyFocus = await look(reply);
    check('Tab 到「回复」看得出焦点', replyReached && replyFocus.shadow !== replyRest.shadow && replyFocus.outline === 'none', { replyRest, replyFocus });
    await js('[...document.querySelectorAll("[aria-label=看板栏目] button")].find(b => b.textContent.includes("工单")).click()');
    await wait('!!document.querySelector(".board-filter")'); await settle();
    const searchRest = await look('.board-search'), searchReached = await tabTo('.board-search input'), searchFocus = await look('.board-search'), searchInput = await look('.board-search input');
    check('Tab 到工单搜索只改外边颜色、不加圈', searchReached && searchFocus.border !== searchRest.border && searchInput.shadow === 'none' && searchInput.outline === 'none', { searchRest, searchFocus, searchInput });
    const filterRest = await look('.board-filter'), filterReached = await tabTo('.board-filter'), filterFocus = await look('.board-filter');
    check('Tab 到筛选只改边颜色、不出内下划线', filterReached && filterFocus.border !== filterRest.border && filterFocus.shadow === 'none' && filterFocus.outline === 'none', { filterRest, filterFocus });
  } else if (scene === 'reply-inflight') {
    await js('[...document.querySelectorAll(".mobile-header button")].find(b=>b.getAttribute("aria-label")==="Dashboard").click()');
    await wait('!!document.querySelector(".mobile-dashboard")'); await settle();
    await js('[...document.querySelectorAll(".mobile-dashboard-links button")].find(b=>b.textContent.includes("看板")).click()');
    await wait('!!document.querySelector(".mobile-pending-card")'); await settle();
    const enterReply = async () => {
      await js('[...document.querySelectorAll(".mobile-pending-card button")].find(b=>b.textContent==="回复").click()');
      await wait('document.querySelector("#mobile-reply-to")?.value === "frontend"'); await settle();
    };
    await enterReply();
    await js('window.__holdReply = new Promise(resolve => { window.__finishReply = resolve; }); true');
    await js('(()=>{const t=document.querySelector("#mobile-reply-text"); Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype,"value").set.call(t,"原草稿只发一次"); t.dispatchEvent(new Event("input",{bubbles:true}));})()');
    const clickSend = 'document.querySelector(".mobile-ask-reply button[type=submit]").click()';
    await wait('document.querySelector(".mobile-ask-reply button[type=submit]")?.disabled === false');
    await js(clickSend);
    await wait('window.__inflightReplyPosts?.length === 1');
    await backButton(); await settle();
    check('发送中返回确实卸掉回复页', await js('!document.querySelector(".mobile-ask-reply")'));
    await enterReply();
    check('重新进入仍是原草稿', await js('document.querySelector("#mobile-reply-text").value === "原草稿只发一次"'));
    await js(clickSend);
    const posts = await js('window.__inflightReplyPosts');
    check('重进同条在途回复只能 POST 一次', posts.length === 1 && posts[0].route === '/api/asks/ASK-1/reply', posts);
    check('重进发送钮仍禁用', await js('document.querySelector(".mobile-ask-reply button[type=submit]").disabled'));
    await js('window.__finishReply()');
    await wait('!document.querySelector(".mobile-ask-reply")'); await settle();
    check('收到成功才回看板', await js('window.__boardPosts === 1 && !!document.querySelector(".mobile-pending-card")'));
  } else if (scene === 'cold') {
    // 第 6 条：冷进来带 #window=two ⇒ 停在那个窗口；按手机「返回”回列表
    await wait('!!document.querySelector(".mobile-messages")', 400); await settle();
    check('冷进 #window 停在 two', (await header()).includes('Two'), await header());
    await js('window.history.back()'); await wait('!!document.querySelector(".mobile-windows")'); await settle();
    check('冷进后手机返回回列表', await atList());
    const rsCalls = await js('JSON.stringify(window.__rsCalls)');   // 抹地址那下 = 把 #window 抹掉的那次 replaceState；它得留住基底标记（变异：replaceState(null) ⇒ 红）
    check('抹地址那下留住了历史状态', JSON.parse(rsCalls).some(c => !String(c.u).includes('#window') && c.s && c.s.mnav === 0), rsCalls);
  } else if (scene === 'hot') {
    // 热进来（hashchange）同样；且抹地址留住历史状态（replaceState 第一个参数带 mnav）
    await enterWindow('one');
    await js('window.location.hash="#window=two"');
    await wait('!!document.querySelector(".mobile-messages")'); await settle();
    check('热通知进 two', (await js('document.querySelector(".mobile-header").textContent')).includes('Two'));
    await js('window.history.back()'); await wait('!!document.querySelector(".mobile-windows")'); await settle();
    check('热通知后返回回列表', await atList());
  } else if (scene === 'reload') {
    // 合同第 7 条（rev1 测试缺口：只进了一层、离开不可观测）：进两层再整个刷新 ⇒ 回列表；之后按手机「返回」⇒ 离开页面去外部前页
    await enterWindow('one');
    await js('document.querySelector("button.attachment-file-button").click()');
    await wait('!!document.querySelector(".mobile-file-page")'); await delay(400);
    check('刷新前进好两层', await js('!!document.querySelector(".mobile-file-page")'));
    await js('location.reload()');
    await wait('!!document.querySelector(".mobile-windows")'); await delay(500);   // 旧条目回收（逐条回走接力）是异步的
    check('刷新回列表', await atList());
    await js('window.history.back()'); await delay(500);
    check('刷新后列表按返回离开页面', String(await js('location.href')).endsWith('/dummy.html'), await js('location.href'));
  } else {
    // —— 主场景 ——
    const len0 = await histLen();

    // 第 1、2 条：窗口层三条路到同一个上一层
    for (const way of ['button', 'history', 'swipe']) {
      await enterWindow('one');
      check('进窗口层', (await header()).includes('One'));
      const backs0 = await js('window.__backCalls');
      if (way === 'button') await backButton();
      else if (way === 'history') await js('window.history.back()');
      else await touch([[8, 400], [80, 400], [200, 400]]);
      await wait('!!document.querySelector(".mobile-windows")'); await settle();
      check('窗口层经' + way + '回列表', await atList());
      if (way === 'button') check('屏幕返回按钮走历史那份逻辑', (await js('window.__backCalls')) > backs0 && (await js('window.__goCalls')) === 0, { backs0, back: await js('window.__backCalls'), go: await js('window.__goCalls') });
    }
    // 工单群层三条路
    for (const way of ['button', 'history', 'swipe']) {
      await js('[...document.querySelectorAll(".mobile-nav button")].find(b=>b.textContent==="group").click()');
      await wait('!!document.querySelector(".mobile-group-row")');
      await js('[...document.querySelectorAll(".mobile-group-row")].find(b=>b.textContent.includes("工单群")).click()');
      await wait('!!document.querySelector(".mobile-messages")'); await settle();
      const groupHeader = await header();
      check('进工单群层', groupHeader.includes('工单群'), groupHeader);
      if (way === 'button') await backButton();
      else if (way === 'history') await js('window.history.back()');
      else await touch([[8, 400], [80, 400], [200, 400]]);
      await wait('!!document.querySelector(".mobile-group-row")'); await settle();
      check('工单群经' + way + '回群列表', !(await js('!!document.querySelector(".mobile-messages")')));
      await js('[...document.querySelectorAll(".mobile-nav button")].find(b=>b.textContent==="space").click()'); await delay(100);
    }
    // 三层：列表 → Dashboard → 设备页 → 窗口记录；退三次回列表；第四次不拦
    await js('[...document.querySelectorAll(".mobile-header button")].find(b=>b.getAttribute("aria-label")==="Dashboard").click()');
    await wait('!!document.querySelector(".mobile-dashboard")'); await settle();
    check('进 Dashboard', (await header()).includes('Dashboard'));
    await js('[...document.querySelectorAll(".mobile-dashboard-links button")].find(b=>b.textContent.includes("设备")).click()');
    await wait('document.querySelector(".mobile-header").textContent.includes("设备")'); await settle();
    check('进设备页', (await header()).includes('设备'), await header());
    await js('[...document.querySelectorAll("button")].find(b=>b.getAttribute("aria-label")==="会话记录").click()');
    await wait('!!document.querySelector(".mobile-history")'); await settle();
    check('设备页进窗口记录', (await header()).includes('One'), await header());
    for (const want of ['设备', 'Dashboard', 'list']) {
      await js('window.history.back()'); await settle(); await delay(120);
      if (want === 'list') check('第三次返回回列表', await atList(), await header());
      else check('退到' + want, (await header()).includes(want), await header());
    }
    // 最外层返回的「离开页面」用可识别的外部前页在场景末尾验（dummy.html）；这里不再按一次真的返回（会离开页面、后面的步骤没法跑）
    check('三层退完回列表', await atList(), await header());

    // 手机看板：详情上的回复保留完整三层，三种退法都走现有历史与转场。
    for (const way of ['button', 'history', 'swipe']) {
      await js('[...document.querySelectorAll(".mobile-header button")].find(b=>b.getAttribute("aria-label")==="Dashboard").click()');
      await wait('!!document.querySelector(".mobile-dashboard")'); await settle();
      await js('[...document.querySelectorAll(".mobile-dashboard-links button")].find(b=>b.textContent.includes("看板")).click()');
      await wait('!!document.querySelector(".mobile-pending-card")'); await settle();
      await js('[...document.querySelectorAll(".mobile-pending-card button")].find(b=>b.textContent.includes("看这条线")).click()');
      await wait('!!document.querySelector(".mobile-board-thread .mobile-pending-card")'); await settle();
      await js('[...document.querySelectorAll(".mobile-board-thread .mobile-pending-card button")].find(b=>b.textContent==="回复").click()');
      await wait('!!document.querySelector("#mobile-reply-text")'); await settle();
      check('看板回复整屏无弹层', await js('!document.querySelector("dialog[open]") && history.state.mnav===4'));
      await js('(()=>{const t=document.querySelector("#mobile-reply-text");Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype,"value").set.call(t,"留住看板草稿");t.dispatchEvent(new Event("input",{bubbles:true}));})()');
      const leave = async () => { if (way === 'button') await backButton(); else if (way === 'history') await js('history.back()'); else await touch([[8, 400], [120, 400], [260, 400]]); await settle(); };
      await leave(); check('回复经' + way + '先退线详情', await js('!!document.querySelector(".mobile-board-thread") && !document.querySelector(".mobile-ask-reply")'));
      await js('[...document.querySelectorAll(".mobile-board-thread .mobile-pending-card button")].find(b=>b.textContent==="回复").click()');
      await wait('!!document.querySelector("#mobile-reply-text")'); await settle();
      check('回复经' + way + '再进草稿保留', await js('document.querySelector("#mobile-reply-text").value==="留住看板草稿"'));
      await leave(); await leave(); check('线详情经' + way + '回看板栏目', await js('!!document.querySelector("[aria-label=看板栏目]")'));
      await leave(); check('看板栏目经' + way + '回Dashboard', await js('!!document.querySelector(".mobile-dashboard")'));
      await leave(); check('Dashboard经' + way + '回列表', await atList());
    }

    // 看板的功能地图和线详情互相点进去：返回一层回到点进来的那一页，三种退法各走一条。
    const boardClick = async (selector, label) => { await js('[...document.querySelectorAll(' + JSON.stringify(selector) + ')].find(b=>b.textContent.includes(' + JSON.stringify(label) + ')).click()'); await settle(); };
    await js('[...document.querySelectorAll(".mobile-header button")].find(b=>b.getAttribute("aria-label")==="Dashboard").click()'); await settle();
    await boardClick('.mobile-dashboard-links button', '看板');
    await boardClick('[aria-label=看板栏目] button', '项目'); await wait('!!document.querySelector(".project-card-open")');
    await boardClick('.project-card-open', '壳子'); await wait('!!document.querySelector(".map-layout .map-item-head")');
    check('项目卡进功能地图', (await header()).includes('壳子 · 功能地图'), await header());
    await backButton(); await settle(); check('地图经button回项目栏', await js('!!document.querySelector(".project-card-open") && !document.querySelector(".map-layout")'));
    await boardClick('.project-card-open', '壳子'); await wait('!!document.querySelector(".map-layout .map-item-head")');
    await boardClick('.map-item-head', '聊天里的小东西'); await boardClick('.line-row', '表情包'); await wait('!!document.querySelector(".mobile-thread-head")');
    await js('history.back()'); await settle(); check('线详情经history回地图', await js('!!document.querySelector(".map-layout") && !document.querySelector(".mobile-thread-head")') && (await header()).includes('功能地图'), await header());
    await backButton(); await settle(); await boardClick('[aria-label=看板栏目] button', '线 ·'); await boardClick('.mobile-thread-card', '压缩与换窗');
    await wait('!!document.querySelector(".mobile-thread-map-link")'); const mapLink = await js('document.querySelector(".mobile-thread-map-link").textContent'); check('线详情头上一行指向地图项', mapLink === '功能地图：壳子 › 换窗不丢手上的事', mapLink);
    await boardClick('.mobile-thread-map-link', '功能地图'); await wait('!!document.querySelector(".map-node-located")');
    check('地图展开到那一项并高亮', await js('(()=>{const n=document.querySelector(".map-node-located");return n.textContent.includes("换窗不丢手上的事")&&n.parentElement.closest(".map-node").querySelector(".map-item-head").getAttribute("aria-expanded")==="true"})()'));
    await touch([[8, 400], [120, 400], [260, 400]]); await settle();
    check('地图经swipe回线详情', await js('!!document.querySelector(".mobile-thread-head") && !document.querySelector(".map-layout")') && (await header()).includes('压缩与换窗'), await header());
    for (let n = 0; n < 3; n++) { await backButton(); await settle(); }
    check('看板几层退完回列表', await atList(), await header());

    // 底栏页签互切不进历史
    const lenA = await histLen();
    await js('[...document.querySelectorAll(".mobile-nav button")].find(b=>b.textContent==="group").click()'); await delay(150);
    await js('[...document.querySelectorAll(".mobile-nav button")].find(b=>b.textContent==="space").click()'); await delay(150);
    check('切底栏页签不进历史', (await histLen()) === lenA, { lenA, after: await histLen() });

    // 第 6 条：进了两层以后通知那头抹地址 ⇒ 再 back 两次仍按层退、不多推
    await js('[...document.querySelectorAll(".mobile-header button")].find(b=>b.getAttribute("aria-label")==="Dashboard").click()');
    await wait('!!document.querySelector(".mobile-dashboard")'); await settle();
    await js('[...document.querySelectorAll(".mobile-dashboard-links button")].find(b=>b.textContent.includes("设备")).click()');
    await wait('document.querySelector(".mobile-header").textContent.includes("设备")'); await settle();
    await js('window.location.hash="#window=one"');
    await wait('!!document.querySelector(".mobile-messages")'); await settle();
    check('两层时通知进窗口', (await header()).includes('One'));
    await js('window.history.back()'); await wait('!!document.querySelector(".mobile-windows")'); await settle();
    check('抹地址后返回回列表', await atList());
    const lenB = await histLen(); await delay(200);
    check('抹地址对齐后不多推历史', (await histLen()) <= lenB, { lenB, after: await histLen() });   // 第二次返回=离开页面，由场景末尾的 dummy 断言接

    // B1 回归：连按两次返回依次退两层（rev1：第一次落页被当成重新进入又推了一条、第二次返回抓着旧栈顶空退）
    await js('[...document.querySelectorAll(".mobile-header button")].find(b=>b.getAttribute("aria-label")==="Dashboard").click()');
    await wait('!!document.querySelector(".mobile-dashboard")'); await settle();
    await js('[...document.querySelectorAll(".mobile-dashboard-links button")].find(b=>b.textContent.includes("设备")).click()');
    await wait('document.querySelector(".mobile-header").textContent.includes("设备")'); await settle();
    await js('[...document.querySelectorAll("button")].find(b=>b.getAttribute("aria-label")==="会话记录").click()');
    await wait('!!document.querySelector(".mobile-history")'); await settle();
    check('B1：进好三层', (await js('window.history.state?.mnav')) === 3, await js('JSON.stringify(window.history.state)'));
    await js('window.__pushCalls.length=0');   // 从这儿起不许再 push：退层只许 pop，多推一条就是 rev1 那个「mnav 被重新推成 2」
    await js('window.history.back()'); await delay(70); await js('window.history.back()');
    await wait('(document.querySelector(".mobile-header")?.textContent||"").includes("Dashboard") && !document.querySelector(".mnav-under")', 600);
    await settle();
    check('B1：连按两次退到 Dashboard', (await header()).includes('Dashboard'), await header());
    check('B1：历史深度对齐到 1（没落页被当重进多推）', (await js('window.history.state?.mnav')) === 1, await js('JSON.stringify(window.history.state)'));
    check('B1：退层全程零 push（连途中的瞬态也不许）', (await js('window.__pushCalls.length')) === 0, await js('JSON.stringify(window.__pushCalls)'));
    await js('window.history.back()'); await wait('!!document.querySelector(".mobile-windows") && !document.querySelector(".mnav-under")', 600); await settle();

    // B1 回归：三层时失效通知外部减层 ⇒ 重进窗口后一次返回不被吞（rev1：go(-n) 只发一次 popstate，残留的忽略计数吃掉下一按）
    await js('[...document.querySelectorAll(".mobile-header button")].find(b=>b.getAttribute("aria-label")==="Dashboard").click()');
    await wait('!!document.querySelector(".mobile-dashboard")'); await settle();
    await js('[...document.querySelectorAll(".mobile-dashboard-links button")].find(b=>b.textContent.includes("设备")).click()');
    await wait('document.querySelector(".mobile-header").textContent.includes("设备")'); await settle();
    await js('[...document.querySelectorAll("button")].find(b=>b.getAttribute("aria-label")==="会话记录").click()');
    await wait('!!document.querySelector(".mobile-history")'); await settle();
    await js('window.location.hash="#window=missing"');
    await wait('!!document.querySelector(".mobile-windows") && !document.querySelector(".mnav-under")', 600); await settle(); await delay(200);
    check('B1：失效通知回列表', await atList(), await header());
    check('B1：失效通知减层后历史深度回到 0', (await js('window.history.state?.mnav')) === 0, await js('JSON.stringify(window.history.state)'));
    await enterWindow('one');
    check('B1：重进窗口后历史深度对齐到 1', (await js('window.history.state?.mnav')) === 1, await js('JSON.stringify(window.history.state)'));
    await js('window.history.back()'); await wait('!!document.querySelector(".mobile-windows") && !document.querySelector(".mnav-under")', 600); await settle();
    check('B1：外部减层重进后一次返回就回列表', await atList(), await header());
    check('B1：那次返回后历史深度回到 0', (await js('window.history.state?.mnav')) === 0, await js('JSON.stringify(window.history.state)'));

    // B1 回归：文件页退场途中的第二次返回排队照退（rev1：退场没有锁，第二下重叠关）
    await enterWindow('one');
    await js('document.querySelector("button.attachment-file-button").click()');
    await wait('!!document.querySelector(".mobile-file-page")'); await delay(400);
    await js('window.__pushCalls.length=0');
    await js('window.history.back()'); await delay(80); await js('window.history.back()');
    await wait('!!document.querySelector(".mobile-windows") && !document.querySelector(".mnav-under") && !document.querySelector(".mobile-file-page")', 600);
    await settle();
    check('B1：文件页退场途中再按一次，依次退回列表', await atList(), await header());
    check('B1：盖层退场+排队退层全程零 push', (await js('window.__pushCalls.length')) === 0, await js('JSON.stringify(window.__pushCalls)'));

    await js('[...document.querySelectorAll(".mobile-header button")].find(b=>b.getAttribute("aria-label")==="Dashboard").click()');
    await wait('!!document.querySelector(".mobile-dashboard")'); await settle();
    await js('[...document.querySelectorAll(".mobile-dashboard-links button")].find(b=>b.textContent.includes("设备")).click()');
    await wait('document.querySelector(".mobile-header").textContent.includes("设备")'); await settle();
    await js('document.querySelector(".mobile-shell").style.setProperty("--mnav-ms", "1500ms")');
    await backButton(); await wait('window.history.state?.mnav === 1');
    await backButton(); await wait('window.history.state?.mnav === 0');
    check('多按那下赶在退层途中', await js('!!document.querySelector(".mnav-under")'));
    await backButton();
    await wait('!document.querySelector(".mobile-shell") || (!!document.querySelector(".mobile-windows") && !document.querySelector(".mnav-under"))', 600); await delay(300);
    check('多按的返回不离开页面', String(await js('location.href')).endsWith('/index.html'), await js('location.href'));
    await settle();
    check('多按的返回停在列表、历史深度 0', (await atList()) && (await js('window.history.state?.mnav')) === 0, await js('JSON.stringify(window.history.state)'));
    await js('document.querySelector(".mobile-shell").style.removeProperty("--mnav-ms")');

    // B2 回归：正在选字不认领手势；单指中途加第二指整个撤销（真触摸序列）
    await enterWindow('one');
    await js('window.getSelection().selectAllChildren(document.querySelector(".mobile-messages"))');
    await touch([[8, 400], [120, 400], [260, 400]]);
    check('选字中右滑不退', (await header()).includes('One'));
    check('选字中右滑没有残留位移', await js('document.querySelector(".mnav-current").style.transform === ""'));
    await js('window.getSelection().removeAllRanges()');
    await touchRaw.start([{ x: 8, y: 400 }]);
    await touchRaw.move([{ x: 80, y: 400 }]);
    await delay(40);
    await touchRaw.start([{ x: 80, y: 400 }, { x: 120, y: 450 }]);   // 中途加第二指
    await touchRaw.move([{ x: 220, y: 400 }, { x: 250, y: 450 }]);
    await delay(40);
    await touchRaw.end();
    await delay(400);
    check('中途加第二指撤销手势不退', (await header()).includes('One'));
    check('撤销后没有残留位移', await js('document.querySelector(".mnav-current").style.transform === ""'));
    await touchRaw.start([{ x: 8, y: 400 }]);   // 加指后不再动就松手：也要在加指那刻撤销（start 级，move 级兜底盖不到这条）
    await touchRaw.move([{ x: 80, y: 400 }]);
    await delay(40);
    await touchRaw.start([{ x: 80, y: 400 }, { x: 120, y: 450 }]);
    await delay(40);
    await touchRaw.end();
    await delay(400);
    check('加指后不动就松手也撤销不退', (await header()).includes('One'));
    check('加指即撤销没有残留位移', await js('document.querySelector(".mnav-current").style.transform === ""'));

    check('剪贴板已桩（写文本不进系统）', await js('navigator.clipboard === window.__clipStub'));
    for (const clearBeforeMove of [false, true]) {
      await touchRaw.start([{ x: 8, y: 400 }]);
      await touchRaw.move([{ x: 60, y: 400 }]);
      await js('window.getSelection().selectAllChildren(document.querySelector("[data-copy-body]"))');
      await delay(60);
      check('同次触摸出现真实DOM选区', await js('!window.getSelection().isCollapsed'));
      if (clearBeforeMove) { await js('window.getSelection().removeAllRanges()'); await delay(60); }
      await touchRaw.move([{ x: 240, y: 400 }]);
      await touchRaw.end(); await delay(400);
      check('出现选区以后不退页（清除='+clearBeforeMove+'）', (await header()).includes('One'), await header());
      check('选字手势没有残留位移', await js('document.querySelector(".mnav-current").style.transform === ""'));
      await js('window.getSelection().removeAllRanges()');
    }
    check('不再有App长按复制菜单', await js('!document.querySelector(".ui-context-menu")'));
    await touch([[8, 400], [120, 400], [260, 400]]);
    await wait('!!document.querySelector(".mobile-windows")'); await settle();
    check('下一次无选区触摸照常右滑退层', await atList());

    // 第 3 条：转场帧采样（进：中间帧在 0 与满宽之间，末帧归 0）
    await sampleFrames();
    await js('document.querySelector("[data-window=\\"one\\"]").click()');
    await wait('!!document.querySelector(".mobile-messages")'); await delay(400);
    const enterFrames = await stopFrames();
    const xs = enterFrames.map(t => t === 'none' ? 0 : parseFloat(t.split(',')[4] || '0'));
    check('滑入有中间帧', xs.length >= 3 && xs.some(x => x > 1 && x < 390), xs.slice(0, 12));
    // ⑧a①：滑入全程小圆钮不在、结束贴底
    check('滑入过程钮不在、末帧贴底', !(await js('window.__badgeSeen')) && await js('(()=>{const n=document.querySelector(".mobile-messages");return n.scrollHeight-n.scrollTop-n.clientHeight<1})()'));

    // 草稿不丢
    await js('(()=>{const t=document.querySelector(".mobile-composer textarea");const s=Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype,"value").set;s.call(t,"留着的草稿");t.dispatchEvent(new Event("input",{bubbles:true}));})()'); await delay(80);
    await sampleFrames();
    await backButton(); await wait('!!document.querySelector(".mobile-windows")'); await delay(300);
    const exitFrames = await stopFrames();
    const exitXs = exitFrames.map(t => t === 'none' ? 0 : parseFloat(t.split(',')[4] || '0'));
    check('滑出有中间帧（真值、方向、归位）', exitXs.length >= 3 && exitXs.some(x => x > 1 && x < 389) && exitXs[exitXs.length - 1] === 0, exitXs.slice(-8));   // rev1 缺口：只断 length>=3，全 none 也算过
    await enterWindow('one');
    check('进出一次草稿还在', (await js('document.querySelector(".mobile-composer textarea").value')) === '留着的草稿');

    // ⑧a②：翻上去钮上有 3 ⇒ 开窗口设置 ⇒ 返回：位置、钮、数都不变；文件页同样
    await js('(()=>{const n=document.querySelector(".mobile-messages");n.dispatchEvent(new WheelEvent("wheel",{bubbles:true,cancelable:true,deltaY:-120}));n.scrollTop=n.scrollHeight-n.clientHeight-300;n.dispatchEvent(new Event("scroll"));n.dispatchEvent(new Event("scrollend"));})()'); await delay(200);
    await js('window.__push("one",[{id:"r1",role:"assistant",text:"新1",date:"2026-01-01T00:10:01.000Z"},{id:"r2",role:"assistant",text:"新2",date:"2026-01-01T00:10:02.000Z"},{id:"r3",role:"assistant",text:"新3",date:"2026-01-01T00:10:03.000Z"}])');
    await wait('document.querySelector(".jump-latest-badge")?.textContent==="3"');
    const st0 = await js('document.querySelector(".mobile-messages").scrollTop');
    await openWindowSettings();
    await wait('!!document.querySelector("dialog[open]")');
    check('窗口设置开着', true);
    await js('window.history.back()'); await settle();
    check('手机返回先关设置、下面那页还在', !(await js('!!document.querySelector("dialog[open]")')) && (await js('!!document.querySelector(".mobile-messages")')));
    check('设置往返后位置和钮数不变', (await js('document.querySelector(".mobile-messages").scrollTop')) === st0 && (await js('document.querySelector(".jump-latest-badge")?.textContent')) === '3');
    await js('document.querySelector("button.attachment-file-button").click()');
    await wait('!!document.querySelector(".mobile-file-page")'); await delay(400);
    check('开文件页算一层', (await js('document.querySelector(".mobile-file-page")?.textContent||""')).includes('返回'));
    await js('window.history.back()'); await wait('!document.querySelector(".mobile-file-page")'); await settle();
    check('文件页返回：位置、钮、数都不变', (await js('document.querySelector(".mobile-messages").scrollTop')) === st0 && (await js('document.querySelector(".jump-latest-badge")?.textContent')) === '3', { st: await js('document.querySelector(".mobile-messages")?.scrollTop'), badge: await js('document.querySelector(".jump-latest-badge")?.textContent') });

    // B4 回归：转场页有自己的不透明底（穿透重叠的反证）；文件页退场露出下面那页；文件页上右滑不跟手不接棒
    check('转场页是不透明底', await js('(()=>{const c=getComputedStyle(document.querySelector(".mnav-current")).backgroundColor;const p=c.match(/\\(([^)]+)\\)/)[1].split(",").map(Number);return p.length===3||p[3]===1})()'), await js('getComputedStyle(document.querySelector(".mnav-current")).backgroundColor'));
    await js('document.querySelector("button.attachment-file-button").click()');
    await wait('!!document.querySelector(".mobile-file-page")'); await delay(400);
    await js('window.history.back()');
    await wait('document.querySelector(".mobile-shell")?.classList.contains("files-leaving")');
    check('文件页退场途中下面那页露出来', (await js('getComputedStyle(document.querySelector(".mnav-stage")).visibility')) === 'visible', await js('getComputedStyle(document.querySelector(".mnav-stage")).visibility'));
    await wait('!document.querySelector(".mobile-file-page")'); await settle();
    check('文件页退场后回到窗口（附件钮在）', await js('!!document.querySelector("button.attachment-file-button")'), { header: await header(), state: await js('JSON.stringify(history.state)') });
    await js('document.querySelector("button.attachment-file-button").click()');
    await wait('!!document.querySelector(".mobile-file-page")'); await delay(400);
    check('B4：第二次开文件页', await js('!!document.querySelector(".mobile-file-page")'));
    await touch([[8, 400], [60, 400], [90, 400]], false, 150);   // 没过线（距 90 < 130、速度 ~0.3 < 0.5，离两条判定线都远）
    await delay(300);
    check('文件页右滑不跟手（文件页和底下当前页都没被挪）', await js('document.querySelector(".mobile-file-page")?.style.transform === "" && document.querySelector(".mnav-current")?.style.transform === ""'));
    await touch([[8, 400], [200, 400], [330, 400]]);   // 过线 ⇒ 退文件页
    await wait('!document.querySelector(".mobile-file-page")'); await settle();
    check('文件页过线右滑退掉文件页', (await js('!!document.querySelector(".mobile-messages")')) && !(await js('!!document.querySelector(".mobile-file-page")')));

    // ⑧a③：右滑跟手一半弹回、过线退一层——退之前那页位置不变、钮不闪
    await js('document.querySelector(".jump-latest-button").click()'); await delay(250);
    await js('(()=>{const n=document.querySelector(".mobile-messages");n.dispatchEvent(new WheelEvent("wheel",{bubbles:true,cancelable:true,deltaY:-120}));n.scrollTop=n.scrollHeight-n.clientHeight-300;n.dispatchEvent(new Event("scroll"));n.dispatchEvent(new Event("scrollend"));})()'); await delay(150);
    const stHalf = await js('document.querySelector(".mobile-messages").scrollTop');
    await touch([[8, 400], [30, 400], [55, 400], [80, 400], [100, 400]], false, 120);
    await delay(400);
    check('没过线弹回、还在窗口', (await header()).includes('One'));
    check('弹回时那页位置没动', (await js('document.querySelector(".mobile-messages").scrollTop')) === stHalf);
    await touch([[8, 400], [120, 400], [260, 400]]);
    await wait('!!document.querySelector(".mobile-windows")'); await settle();
    check('过线退一层', await atList());

    // 第 4 条：边缘以外起手 / 竖划 / touchcancel / 模态开着 / 最外层
    await enterWindow('one');
    await touch([[60, 400], [200, 400], [330, 400]]);
    check('离边缘 60px 起手不退', (await header()).includes('One'));
    await touch([[8, 300], [60, 420], [150, 560], [340, 570]]);   // 竖为主起手势后横向反超：没方向判断（竖向意图不死）就会误退
    check('边缘起手竖划不退', (await header()).includes('One'));
    await touch([[8, 400], [150, 400]], true);
    check('touchcancel 不退', (await header()).includes('One'));
    await openWindowSettings();
    await wait('!!document.querySelector("dialog[open]")');
    await touch([[8, 400], [200, 400], [330, 400]]);
    check('模态开着右滑不起作用', (await js('!!document.querySelector("dialog[open]")')) && (await header()).includes('One'));
    await js('window.history.back()'); await delay(250);
    await backButton(); await wait('!!document.querySelector(".mobile-windows")'); await settle();
    await touch([[8, 400], [200, 400], [330, 400]]); await delay(300);
    check('最外层右滑什么都不发生', await atList());

    // 转场中连进两层 ⛔
    await js('document.querySelector("[data-window=\\"one\\"]").click()'); await delay(60);
    await js('document.querySelectorAll("[data-window]")[1]?.click()'); await delay(500);
    check('转场中再点只进一层', (await header()).includes('One') && !(await header()).includes('Two'), await header());
    await backButton(); await wait('!!document.querySelector(".mobile-windows")'); await settle();

    // 减少动态效果 ⇒ 没有中间帧
    await dbg().sendCommand('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value: 'reduce' }] });
    await sampleFrames();
    await js('document.querySelector("[data-window=\\"one\\"]").click()');
    await wait('!!document.querySelector(".mobile-messages")'); await delay(350);
    const reducedFrames = (await stopFrames()).filter(t => t && t !== 'none');
    check('减少动态效果没有中间帧', reducedFrames.length === 0, reducedFrames.slice(0, 5));

    // B3 回归：减少动态效果下右滑——不跟手、不弹回，但过线照退（一下换掉，手势功能保留）
    await sampleFrames();
    await touch([[8, 400], [200, 400], [330, 400]]);   // 过线 ⇒ 回列表
    await wait('!!document.querySelector(".mobile-windows")'); await delay(250);
    const reducedSwipeFrames = (await stopFrames()).filter(t => t && t !== 'none');
    check('减少动态效果右滑过线照退、无中间帧', (await atList()) && reducedSwipeFrames.length === 0, reducedSwipeFrames.slice(0, 5));
    await enterWindow('one');
    await touchRaw.start([{ x: 8, y: 400 }]);
    await touchRaw.move([{ x: 60, y: 400 }]);
    await delay(60);
    check('减少动态效果不跟手', (await js('document.querySelector(".mnav-current").style.transform')) === '', await js('document.querySelector(".mnav-current").style.transform'));
    await touchRaw.cancel();
    await delay(300);
    check('减少动态效果 touchCancel 无弹回动画', await js('(()=>{const el=document.querySelector(".mnav-current");return el.style.transform==="" && el.getAnimations().length===0})()'));
    await dbg().sendCommand('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value: '' }] });
    await backButton(); await wait('!!document.querySelector(".mobile-windows")'); await settle();

    // 最外层按手机「返回」⇒ 离开页面（外部前页 dummy.html 可识别；rev1 测试缺口：原来无外部前页、断言拦不住「困在页面里」）
    await js('window.history.back()'); await delay(500);
    check('最外层返回离开页面', String(await js('location.href')).endsWith('/dummy.html'), await js('location.href'));
  }

  R.paths = { home: app.getPath('home'), userData: app.getPath('userData') };
  fs.writeFileSync(dir + '/result.json', JSON.stringify({ pass: true, checks: R.checks, errors: R.errors || [], frames: R.frames }));
} catch (error) { fs.writeFileSync(dir + '/result.json', JSON.stringify({ pass: false, error: error.stack, checks: R.checks, frames: R.frames })); } finally { server?.close(); app.quit(); } });`;

async function scene(t, name, fn) {   // KEEP_DIR=1 留着现场目录查问题
  const dir = mkdtempSync(path.join(tmpdir(), 'mnav-' + name + '-'));
  try { await fn(dir); } finally { if (!process.env.KEEP_DIR) rmSync(dir, { recursive: true, force: true }); }
}

async function buildBundle(dir) {
  await build({
    stdin: { contents: ENTRY, loader: 'jsx', resolveDir: renderer },
    bundle: true, format: 'esm', outdir: dir, entryNames: 'app', logLevel: 'silent',
    loader: { '.md': 'text', '.ttf': 'file', '.otf': 'file', '.webp': 'file' },
    plugins: [viteFileUrl, { name: 'fixtures', setup(builder) {
      builder.onResolve({ filter: /\/useCrew\.js$/ }, () => ({ path: 'crew', namespace: 'fixture' }));
      builder.onResolve({ filter: /\/deviceClient\.js$/ }, () => ({ path: 'client', namespace: 'fixture' }));
      builder.onResolve({ filter: /\/useHomeGroup\.js$/ }, () => ({ path: 'home', namespace: 'fixture' }));
      builder.onLoad({ filter: /.*/, namespace: 'fixture' }, ({ path: which }) => ({ contents: which === 'crew' ? CREW_FIXTURE : which === 'client' ? CLIENT_FIXTURE : HOME_FIXTURE, loader: 'js', resolveDir: renderer }));
      builder.onResolve({ filter: /^\/assets\// }, args => ({ path: path.join(renderer, 'public', args.path) }));
    } }],
  });
  writeFileSync(path.join(dir, 'dummy.html'), '<!doctype html><title>外面</title><p>外部前页</p>');   // 可识别的外部前页：最外层返回「离开页面」的观测点
  writeFileSync(path.join(dir, 'index.html'), '<!doctype html><meta name="viewport" content="width=device-width,initial-scale=1"><link rel="stylesheet" href="./app.css"><script>window.__rsCalls=[];const __rs=history.replaceState.bind(history);history.replaceState=(s,t,u)=>{__rsCalls.push({s:s,u:String(u)});return __rs(s,t,u)};window.__pushCalls=[];const __ps=history.pushState.bind(history);history.pushState=(s,t,u)=>{__pushCalls.push(JSON.stringify(s));return __ps(s,t,u)};window.__backCalls=0;window.__goCalls=0;const __hb=history.back.bind(history);history.back=()=>{__backCalls++;__hb()};const __hg=history.go.bind(history);history.go=n=>{__goCalls++;__hg(n)};window.__clipCalls=[];window.__clipStub={writeText:t=>{window.__clipCalls.push(t);return Promise.resolve()},readText:()=>Promise.resolve("")};Object.defineProperty(navigator,"clipboard",{value:window.__clipStub,configurable:true});</script><div id="root"></div><script type="module" src="./app.js"></script>');
  writeFileSync(path.join(dir, 'driver.cjs'), DRIVER);
}

function lastStages(dir) {
  try { return readFileSync(path.join(dir, 'stages.txt'), 'utf8').trim().split('\n').slice(-12).map(line => line.replace(/^\d+ /, '')).join(' | '); } catch { return '一行没写'; }
}

function runElectron(dir, sceneName) {
  const result = spawnSync(testElectron(), [path.join(dir, 'driver.cjs'), dir, sceneName, path.join(renderer, 'test', 'touch-input.cjs')], { encoding: 'utf8', timeout: 150000 });
  let r;
  try { r = JSON.parse(readFileSync(path.join(dir, 'result.json'), 'utf8')); }
  catch { throw Error('scene ' + sceneName + ' 没写出 result.json：' + (result.stderr || '').slice(-1500) + ' 最后几步：' + lastStages(dir)); }
  if (r.frames) console.log('FRAMES ' + sceneName + ' ' + JSON.stringify(r.frames));
  if (!r.pass) throw Error('scene ' + sceneName + ' 断言失败：' + r.error + (r.frames ? ' 帧数：' + JSON.stringify(r.frames) : ''));
  if (r.errors?.length) throw Error('scene ' + sceneName + ' 控制台报错：' + r.errors.join(' | '));
  return r;
}

test('手机层与返回：三条路一份逻辑、三层退层、转场、边缘右滑（真 MobileApp + 真触摸）', { timeout: 240000 }, async t => {
  await scene(t, 'main', async dir => {
    await buildBundle(dir);
    runElectron(dir, 'main');
  });
});

test('手机工作区设置边缘右滑走这一层的返回，上面的确认框、编辑器和底下的窗口设置照挡（真 MobileApp + 真触摸）', { timeout: 120000 }, async t => {
  await scene(t, 'workspace-swipe', async dir => { await buildBundle(dir); runElectron(dir, 'workspace-swipe'); });
});

test('手机工作区设置左上返回键照它的位置真点一下就回到上一层，不被标题栏盖住（真 MobileApp + 真触摸）', { timeout: 120000 }, async t => {
  await scene(t, 'workspace-back', async dir => { await buildBundle(dir); runElectron(dir, 'workspace-back'); });
});

test('手机窗口菜单真点开、照「窗口设置」的位置真点一下就进，菜单高度按内容排（真 MobileApp + 真触摸）', { timeout: 120000 }, async t => {
  await scene(t, 'window-menu-tap', async dir => { await buildBundle(dir); runElectron(dir, 'window-menu-tap'); });
});

test('手机窗口设置往下拖：拖够了关、拖一点弹回、弹回途中轻点不卡、内容没在顶上不关（真 MobileApp + 真触摸）', { timeout: 120000 }, async t => {
  await scene(t, 'sheet-drag', async dir => { await buildBundle(dir); runElectron(dir, 'sheet-drag'); });
});

test('手机首页 project 长列表里展开一条线进看板再退回，慢读时也还展开着、停在原位（真 MobileApp）', { timeout: 120000 }, async t => {
  await scene(t, 'project-board-back', async dir => { await buildBundle(dir); runElectron(dir, 'project-board-back'); });
});

test('手机小机列表、群列表滚下去点进去再退回，停在原来的位置（真 MobileApp）', { timeout: 120000 }, async t => {
  await scene(t, 'list-back', async dir => { await buildBundle(dir); runElectron(dir, 'list-back'); });
});

test('手机看板线详情、地图、设备页滚下去进窗口再退回，数据晚到也停在原处，先动了手不拽回（真 MobileApp）', { timeout: 120000 }, async t => {
  await scene(t, 'board-back', async dir => { await buildBundle(dir); runElectron(dir, 'board-back'); });
});

test('手机手指模式下开关弹层、脚本挪焦点到按钮时不画焦点框不弹名字，键盘模式照旧（真 MobileApp）', { timeout: 120000 }, async t => {
  await scene(t, 'pointer-focus', async dir => { await buildBundle(dir); runElectron(dir, 'pointer-focus'); });
});

test('手机手指模式下看图层画布、消息里的路径被脚本挪到焦点时不画框不弹提示，键盘模式照旧（真 MobileApp）', { timeout: 120000 }, async t => {
  await scene(t, 'pointer-focus-viewer-path', async dir => {
    await buildBundle(dir);
    copyFileSync(path.join(renderer, 'public/assets/dashboard-mascot.png'), path.join(dir, 'photo.png'));
    runElectron(dir, 'pointer-focus-viewer-path');
  });
});

test('手机看板键盘 Tab：回复钮、工单搜索、筛选看得出焦点且不多一圈（真 MobileApp）', { timeout: 120000 }, async t => {
  await scene(t, 'board-focus', async dir => { await buildBundle(dir); runElectron(dir, 'board-focus'); });
});

test('手机发送中退回再进同一条，真实入口只 POST 一次', { timeout: 45000 }, async t => {
  await scene(t, 'reply-inflight', async dir => {
    await buildBundle(dir);
    runElectron(dir, 'reply-inflight');
  });
});

test('真实手机文件页盖着时尺寸图不取，返回对话只取一次，旧图仍立即取', { timeout: 240000 }, async t => {
  await scene(t, 'attachment-cover', async dir => {
    await buildBundle(dir);
    copyFileSync(path.join(renderer, 'public/assets/dashboard-mascot.png'), path.join(dir, 'photo.png'));
    runElectron(dir, 'attachment-cover');
  });
});

test('通知冷进/热进与历史共处', { timeout: 240000 }, async t => {
  await scene(t, 'cold', async dir => { await buildBundle(dir); runElectron(dir, 'cold'); });
  await scene(t, 'hot', async dir => { await buildBundle(dir); runElectron(dir, 'hot'); });
});

test('刷新后回列表、最外层不拦返回', { timeout: 240000 }, async t => {
  await scene(t, 'reload', async dir => { await buildBundle(dir); runElectron(dir, 'reload'); });
});

test('HTML文件返回：链接、pushState、preventDefault、同层克隆与连按都一次离开文件', { timeout: 240000 }, async t => {
  await scene(t, 'html-files', async dir => {
    await buildBundle(dir);
    for (const name of ['file-links-button', 'file-links-swipe', 'file-links-history', 'file-push-button', 'file-clone-button', 'file-clone-history', 'file-double-links-button', 'file-prevented-button', 'file-clear-button', 'file-replace-button', 'file-replace-swipe', 'file-replace-history', 'file-prolog-button', 'file-prevented-dcl-button', 'file-prevented-load-button', 'file-prevented-timer-button', 'file-prevented-return-button', 'file-prevented-during-button']) {
      const report = runElectron(dir, name);
      t.diagnostic(name + ': ' + report.checks.length + ' checks passed');
    }
  });
});
