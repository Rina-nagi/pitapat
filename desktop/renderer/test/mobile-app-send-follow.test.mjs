import { testElectron } from './test-electron.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import { viteFileUrl } from './vite-file-url.mjs';

const require = createRequire(import.meta.url), { build } = require('esbuild');
const renderer = fileURLToPath(new URL('..', import.meta.url));

// 真 MobileApp 的发送接线守卫（R3-B1 / 3942-1）：onSend 就是 MobileApp.send/sendGroup，
// 返回值来自 crew.send——单聊/工单群各走一遍：假 crew.send 回 true ⇒ 翻着时回底；回 false ⇒ 不动。
// 拿掉 MobileApp 那两个 return，这份测试必须红（不许只测子组件的假 onSend）。
const ENTRY = `import React, { useState } from 'react';
import { createRoot } from 'react-dom/client';
import MobileApp from './mobile/MobileApp.jsx';
import './src/theme.css';
import './src/typography.css';
import './src/conversation.css';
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
import './mobile/mobile-controls.css';
import './mobile/mobile-files.css';

const base = count => Array.from({ length: count }, (_, index) => ({ id: 'm' + index, role: index % 4 === 3 ? 'user' : 'assistant', text: '第 ' + (index + 1) + ' 条消息，内容不长。', date: '2026-01-01T00:00:' + String(index).padStart(2, '0') + '.000Z' }));
window.__sendOk = true;
const SESSION = { phase: 'connected', revision: 1, message: '' };
import { mobileSourceFixture } from './test/mobile-source-fixture.mjs';
const fakeSource = { ...mobileSourceFixture(), subscribe: () => () => {}, session: () => SESSION, pair() {}, start() {} };
createRoot(document.getElementById('root')).render(<MobileApp source={fakeSource} />);`;

const CREW_FIXTURE = `import { useState } from 'react';
const base = count => Array.from({ length: count }, (_, index) => ({ id: 'm' + index, role: index % 4 === 3 ? 'user' : 'assistant', text: '第 ' + (index + 1) + ' 条消息，内容不长。', date: '2026-01-01T00:00:' + String(index).padStart(2, '0') + '.000Z' }));
export default function useCrew() {
  const [group, setGroup] = useState(() => base(30));
  return {
    agents: { one: { displayName: 'One', state: 'idle', transport: 'local', runner: 'pi' } },
    rooms: { one: { messages: base(40), disconnected: false, approvalsReady: true, approvals: {} } },
    workspaces: [{ id: 'desk', displayName: '桌子', windows: ['one'], workDir: '/tmp' }],
    avatars: {}, profile: { name: '你' }, transport: 'ready', projectsReady: true, agentsReady: true, approvalStream: 'one',
    group, meetingUpdates: { connection: 0, ids: {} }, meetingRequests: [], meetingRequestsReady: true, orders: [], quotas: {}, sessions: {}, notice: '', setNotice() {},
    send: (id, text, files, isGroup) => new Promise(resolve => setTimeout(() => {
      const ok = window.__sendOk !== false;
      if (ok && isGroup) setGroup(current => current.concat({ id: 'echo' + current.length, role: 'user', text, date: '2026-01-01T00:10:00.000Z' }));
      resolve(ok);
    }, 60)),
    sendCommand: async () => ({ ok: false }), listCommands: async () => [], loadAttachment: async () => new Blob(),
    answerApproval() {}, answerMeeting() {}, loadSessions() {}, saveSettings: async () => {}, abort() {},
  };
}`;

const CLIENT_FIXTURE = `export const createDeviceClient = () => ({ deviceId: 'home', key: (...parts) => parts.join(':'), revision: () => 1, device: () => ({ capabilities: [] }), subscribe: () => () => {}, api: async () => ({ meetings: [] }), dispose() {} });`;
const HOME_FIXTURE = `export default () => ({ enabled: false });`;

const DRIVER = String.raw`const { app, BrowserWindow } = require('electron'); const fs = require('node:fs');
const dir = process.argv[2];
for (const name of ['home', 'user-data']) fs.mkdirSync(dir + '/' + name, { recursive: true });
app.setPath('home', dir + '/home'); app.setPath('userData', dir + '/user-data');
const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
let win, lastScript = '';
const js = source => { lastScript = source; return win.webContents.executeJavaScript(source, true); };
const wait = async (source, rounds = 400) => { for (let index = 0; index < rounds; index++) { if (await js(source)) return; await delay(25); } throw Error('Timed out: ' + source); };
const dist = label => js('(()=>{const n=document.querySelector(' + JSON.stringify('.mobile-messages[aria-label="' + label + '"]') + ');return n.scrollHeight-n.scrollTop-n.clientHeight})()');
const scrollUp = (label, px) => js('(()=>{const n=document.querySelector(' + JSON.stringify('.mobile-messages[aria-label="' + label + '"]') + ');n.dispatchEvent(new WheelEvent("wheel",{bubbles:true,cancelable:true,deltaY:-120}));n.scrollTop=n.scrollHeight-n.clientHeight-'+px+';n.dispatchEvent(new Event("scroll"));n.dispatchEvent(new Event("scrollend"));})()').then(() => delay(150));
app.whenReady().then(async () => { try {
  if (app.getPath('home') !== dir + '/home' || app.getPath('userData') !== dir + '/user-data') throw Error('Electron home/userData 隔离没生效');
  win = new BrowserWindow({ show: false, width: 390, height: 844, webPreferences: { contextIsolation: true, nodeIntegration: false, sandbox: true, backgroundThrottling: false } });
  await win.loadFile(dir + '/index.html');
  win.setContentSize(390, 844);
  for (let index = 0; index < 80; index++) { if (await js('window.innerWidth') === 390) break; await delay(50); }
  if (await js('window.innerWidth') !== 390) throw Error('viewport not 390');
  const R = { checks: [] }, check = (name, pass, info) => { R.checks.push({ name, pass: !!pass, info }); if (!pass) throw Error(name + ' — ' + JSON.stringify(info)); };
  const typeDraft = text => js('(()=>{const t=document.querySelector(".mobile-composer textarea");const s=Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype,"value").set;s.call(t,' + JSON.stringify(text) + ');t.dispatchEvent(new Event("input",{bubbles:true}));})()');
  const clickSend = () => js('document.querySelector(".mobile-send").click()');

  // 单聊：真 MobileApp → 真 send → 假 crew.send
await wait('!!document.querySelector("[data-window=\\"one\\"]")');
await js('document.querySelector("[data-window=\\"one\\"]").click()');
  await wait('(()=>{const lists=document.querySelectorAll(".mobile-messages");return lists.length===1&&lists[0].getAttribute("aria-label")==="消息记录"&&lists[0].querySelectorAll(".chat-message").length===40})()');
  check('进场贴底', await dist('消息记录') < 1, await dist('消息记录'));
  await scrollUp('消息记录', 300); await wait('!!document.querySelector(".jump-latest-button")');
  await typeDraft('在呢'); await delay(60);
  await js('window.__sendOk=true'); await clickSend();
  await delay(600);
  check('单聊发成回到底、草稿清掉', (await dist('消息记录')) < 1 && (await js('document.querySelector(".mobile-composer textarea").value')) === '', await dist('消息记录'));
  await scrollUp('消息记录', 300); await wait('!!document.querySelector(".jump-latest-button")');
  const held = await js('document.querySelector(".mobile-messages").scrollTop');
  await typeDraft('再试'); await delay(60);
  await js('window.__sendOk=false'); await clickSend(); await delay(500);
  check('单聊被拒不动、草稿还在', (await js('document.querySelector(".mobile-messages").scrollTop')) === held && (await js('document.querySelector(".mobile-composer textarea").value')) === '再试');
  await typeDraft(''); await delay(60);

  // 工单群：真 sendGroup 同一层
await js('document.querySelector("[aria-label=\\"返回小机列表\\"]").click()'); await wait('document.querySelectorAll(".mobile-messages").length===0&&!!document.querySelector(".mobile-nav")');
await wait('!![...document.querySelectorAll(".mobile-nav button")].find(b=>b.textContent==="group")');
await js('[...document.querySelectorAll(".mobile-nav button")].find(b=>b.textContent==="group").click()');
await wait('!![...document.querySelectorAll(".mobile-group-row")].find(b=>b.textContent.includes("工单群"))');
await js('[...document.querySelectorAll(".mobile-group-row")].find(b=>b.textContent.includes("工单群")).click()');
  await wait('(()=>{const lists=document.querySelectorAll(".mobile-messages");return lists.length===1&&lists[0].getAttribute("aria-label")==="工单群消息"&&lists[0].querySelectorAll(".chat-message").length>=30})()');
  check('工单群进场贴底', await dist('工单群消息') < 1, await dist('工单群消息'));
  await scrollUp('工单群消息', 300); await wait('!!document.querySelector(".jump-latest-button")');
  await typeDraft('收到'); await delay(60);
  await js('window.__sendOk=true'); await clickSend();
  await delay(800);
  check('工单群发成回到底、回声清零', (await dist('工单群消息')) < 1 && (await js('document.querySelector(".jump-latest-badge")?.textContent||""')) === '', await dist('工单群消息'));
  await scrollUp('工单群消息', 300); await wait('!!document.querySelector(".jump-latest-button")');
  const held2 = await js('document.querySelector(".mobile-messages").scrollTop');
  await typeDraft('再试一次'); await delay(60);
  await js('window.__sendOk=false'); await clickSend(); await delay(500);
  check('工单群被拒不动、草稿还在', (await js('document.querySelector(".mobile-messages").scrollTop')) === held2 && (await js('document.querySelector(".mobile-composer textarea").value')) === '再试一次');

  fs.writeFileSync(dir + '/result.json', JSON.stringify({ pass: true, paths: { home: app.getPath('home'), userData: app.getPath('userData') }, checks: R.checks }));
} catch (error) {
  let lists;
  try { lists = await win.webContents.executeJavaScript('[...document.querySelectorAll(".mobile-messages")].map(n=>({label:n.getAttribute("aria-label"),count:n.querySelectorAll(".chat-message").length}))'); }
  catch (snapshotError) { lists = { error: snapshotError.message }; }
  fs.writeFileSync(dir + '/result.json', JSON.stringify({ pass: false, error: error.stack + '\nLast script: ' + lastScript.slice(0, 200) + '\nLists after error: ' + JSON.stringify(lists) }));
} finally { app.quit(); } });`;

test('real MobileApp send result drives scroll-to-bottom (single chat and crew group)', { timeout: 180000 }, async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'app-send-follow-'));
  try {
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
    writeFileSync(path.join(dir, 'index.html'), '<!doctype html><meta name="viewport" content="width=device-width,initial-scale=1"><link rel="stylesheet" href="./app.css"><div id="root"></div><script type="module" src="./app.js"></script>');
    writeFileSync(path.join(dir, 'driver.cjs'), DRIVER);
    const result = spawnSync(testElectron(), [path.join(dir, 'driver.cjs'), dir], { encoding: 'utf8', timeout: 120000 });
    const report = JSON.parse(readFileSync(path.join(dir, 'result.json'), 'utf8'));
    assert.equal(report.pass, true, JSON.stringify(report.error || report.checks));
    assert.equal(result.status, 0, result.stderr.slice(-1500));
    assert.ok(report.paths.home.startsWith(dir) && report.paths.userData.startsWith(dir), JSON.stringify(report.paths));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
