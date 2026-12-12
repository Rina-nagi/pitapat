// 样张管线：手机转场 + 左缘右滑返回 + 手机「返回」回上一层，逐帧截图，给她看。
// 真 MobileApp + 真 CSS（esbuild 打包 ABS_REPO 的 desktop/renderer，fixture 只换 useCrew/deviceClient/useHomeGroup 三边界），390×844 视口。
// 用法：node mobile-nav-swipe-samples.mjs ABS_REPO ABS_OUTPUT before|after
//   before = 接的那个 main（e8f061c，没有转场/右滑/手机返回接线），after = 本单候选树；两遍同一套动作。
import { testElectron } from './test-electron.mjs';
import { createRequire } from 'node:module';
import { mkdirSync, writeFileSync, cpSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import { viteFileUrl } from './vite-file-url.mjs';

const require2 = createRequire(import.meta.url), { build } = require2('esbuild');
const [repo, output, label] = process.argv.slice(2);
if (!path.isAbsolute(repo || '') || !path.isAbsolute(output || '') || !['before', 'after'].includes(label)) throw Error('Usage: mobile-nav-swipe-samples.mjs ABS_REPO ABS_OUTPUT before|after');
const renderer = path.join(repo, 'desktop', 'renderer');
mkdirSync(output, { recursive: true });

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
__TRANSITION_CSS__
import './mobile/mobile.css';
import './mobile/mobile-conversation.css';
import './mobile/mobile-window.css';
import './mobile/mobile-groups.css';
import './mobile/mobile-dashboard.css';
import './mobile/mobile-controls.css';
import './mobile/mobile-files.css';

const base = count => Array.from({ length: count }, (_, index) => ({ id: 'm' + index, role: index % 4 === 3 ? 'user' : 'assistant', text: '第 ' + (index + 1) + ' 条消息，内容不长。', date: '2026-01-01T00:00:' + String(index).padStart(2, '0') + '.000Z' }));
const SESSION = { phase: 'connected', revision: 1, message: '' };
import { mobileSourceFixture } from './test/mobile-source-fixture.mjs';
const fakeSource = { ...mobileSourceFixture(), subscribe: () => () => {}, session: () => SESSION, pair() {}, start() {} };
window.__sendOk = true;
createRoot(document.getElementById('root')).render(<MobileApp source={fakeSource} />);`;

const CREW_FIXTURE = `import { useState } from 'react';
const base = count => Array.from({ length: count }, (_, index) => ({ id: 'm' + index, role: index % 4 === 3 ? 'user' : 'assistant', text: '第 ' + (index + 1) + ' 条消息，内容不长。', date: '2026-01-01T00:00:' + String(index).padStart(2, '0') + '.000Z' }));
export default function useCrew() {
  const [rooms, setRooms] = useState(() => ({
    one: { messages: base(40).concat({ id: 'file1', role: 'assistant', text: '', attachments: [{ id: 'a1', name: '笔记.md', path: '/tmp/notes.md' }], date: '2026-01-01T00:00:41.000Z' }), disconnected: false, approvalsReady: true, approvals: {} },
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
    group, meetingRequests: [], meetingRequestsReady: true, meetingUpdates: { connection: 0, ids: {} }, orders: [], quotas: {}, sessions: {}, notice: '', setNotice() {},
    send: () => Promise.resolve(window.__sendOk !== false), sendCommand: async () => ({ ok: false }), listCommands: async () => [],
    loadAttachment: async () => new Blob(), answerApproval() {}, answerMeeting() {}, loadSessions() {}, saveSettings: async () => {}, abort() {}, noteKeep() {}, noteKeepGroup() {},
  };
}`;

const CLIENT_FIXTURE = `const pending = () => new Promise(() => {});
export const createDeviceClient = () => ({ deviceId: 'home', key: (...parts) => parts.join(':'), revision: () => 1, device: () => ({ capabilities: ['attachment-files'], state: 'ready', kind: 'local' }), subscribe: () => () => {}, dispose() {}, api: pending, readGroupNames: async () => ({ app: null, home: null }), health: () => Promise.resolve({ capabilities: [], agents: {}, canRestart: false }), fileService: pending, projectService: pending, bridge: { restartBackend: pending } });`;

const HOME_FIXTURE = `export default () => ({ enabled: false });`;

const DRIVER = String.raw`const { app, BrowserWindow } = require('electron'); const fs = require('node:fs');
const dir = process.argv[2], output = process.argv[3], label = process.argv[4];
const touchInput = require(process.argv[5]);   // 真触摸助手只有这一份（366 的 touch-input.cjs）
for (const name of ['home', 'user-data']) fs.mkdirSync(dir + '/' + name, { recursive: true });
app.setPath('home', dir + '/home'); app.setPath('userData', dir + '/user-data');
const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
let win; const errors = [];
const js = source => win.webContents.executeJavaScript(source, true);
const wait = async (source, rounds = 400) => { for (let index = 0; index < rounds; index++) { if (await js(source)) return; await delay(25); } throw Error('Timed out: ' + source); };
const shot = async name => { fs.writeFileSync(output + '/' + label + '-' + name + '.png', (await win.webContents.capturePage()).toPNG()); console.log('shot', label + '-' + name); };
const dbg = () => win.webContents.debugger;
let touchRaw;   // whenReady 里装（要 webContents）
const touch = async (points, cancel = false, stepMs = 40, midShot = null) => {
  await touchRaw.start([{ x: points[0][0], y: points[0][1] }]);
  for (let index = 1; index < points.length; index++) {
    await touchRaw.move([{ x: points[index][0], y: points[index][1] }]);
    if (midShot && index === (typeof midShot === 'object' ? midShot.at : 1)) await shot(typeof midShot === 'object' ? midShot.name : midShot);
    await delay(stepMs);
  }
  if (cancel) await touchRaw.cancel(); else await touchRaw.end();
};
const settle = () => delay(420);
const backButton = () => js('[...document.querySelectorAll(".mobile-header button")].find(b=>/返回/.test(b.getAttribute("aria-label")||"")).click()');
const enterWindow = async id => { await js('document.querySelector("[data-window=\\"' + id + '\\"]").click()'); await wait('!!document.querySelector(".mobile-messages")'); };

app.whenReady().then(async () => { try {
  if (app.getPath('home') !== dir + '/home' || app.getPath('userData') !== dir + '/user-data') throw Error('隔离没生效');
  console.log('paths', JSON.stringify({ home: app.getPath('home'), userData: app.getPath('userData') }));
  win = new BrowserWindow({ show: false, width: 390, height: 844, webPreferences: { contextIsolation: true, nodeIntegration: false, sandbox: true, backgroundThrottling: false } });
  win.webContents.on('console-message', event => { if (event.level === 'error') { errors.push(event.message); console.log('CONSOLE_ERROR', event.message); } });
  await win.loadFile(dir + '/index.html');
  const storage = await js('window.__initialStorage'); console.log('storage', JSON.stringify(storage));
  if (storage.local !== 0 || storage.session !== 0) throw Error('sample storage is not empty');
  win.setContentSize(390, 844);
  await wait('!!document.querySelector(".mobile-windows")');
  win.webContents.setFrameRate(60);
  touchRaw = touchInput(win.webContents);
  dbg().attach('1.3');

  // 1. 列表 → 进单聊（滑入）→ 返回按钮（滑出）
  await shot('1a-列表-起手');
  await js('document.querySelector("[data-window=\\"one\\"]").click()');
  await delay(90); await shot('1b-进单聊-中间');
  await wait('!!document.querySelector(".mobile-messages")'); await settle(); await shot('1c-进单聊-落完');
  await backButton();
  await delay(90); await shot('1d-返回按钮-中间');
  await wait('!!document.querySelector(".mobile-windows")'); await settle(); await shot('1e-返回按钮-落完');

  // 2. 左缘右滑：过线退一层；没过线弹回
  await enterWindow('one'); await settle();
  await touch([[8, 400], [120, 400], [210, 400]], false, 40, '2a-右滑过线-跟手');
  await delay(150); await shot('2b-右滑过线-滑出中');
  if (label === 'after') { await wait('!!document.querySelector(".mobile-windows")'); await settle(); await shot('2c-右滑过线-落完列表'); }
  else { await delay(450); await shot('2c-改前右滑没反应-还在窗口'); }
  if (label === 'after') { await enterWindow('one'); await settle(); }   // before：上一步右滑没生效，还在窗口里
  await touch([[8, 400], [40, 400], [70, 400], [100, 400]], false, 120, { name: '2d-右滑没过线-跟手', at: 2 });
  await delay(150); await shot('2e-右滑没过线-弹回中');
  await delay(400); await shot('2f-右滑没过线-还在窗口');

  // 3. Dashboard → 设备页 → 记录 → 一路手机「返回」退回列表
  await backButton(); await wait('!!document.querySelector(".mobile-windows")'); await settle();
  await js('[...document.querySelectorAll(".mobile-header button")].find(b=>b.getAttribute("aria-label")==="Dashboard").click()');
  await wait('!!document.querySelector(".mobile-dashboard")'); await delay(120); await shot('3a-进Dashboard-中间'); await settle(); await shot('3b-Dashboard');
  await js('[...document.querySelectorAll(".mobile-dashboard-links button")].find(b=>b.textContent.includes("设备")).click()');
  await wait('document.querySelector(".mobile-header").textContent.includes("设备")'); await settle(); await shot('3c-设备页');
  await js('[...document.querySelectorAll("button")].find(b=>b.getAttribute("aria-label")==="会话记录").click()');
  await wait('!!document.querySelector(".mobile-history")'); await settle(); await shot('3d-设备页进记录');
  await js('window.history.back()'); await delay(200); await shot('3e-手机返回一-中间');
  if (label === 'after') { await wait('document.querySelector(".mobile-header").textContent.includes("设备")'); await settle(); await shot('3f-退回设备页'); }
  else { await delay(450); await shot('3f-改前手机返回没反应'); }
  await js('window.history.back()');
  if (label === 'after') { await wait('!!document.querySelector(".mobile-dashboard")'); await settle(); await shot('3g-退回Dashboard'); }
  else { await delay(450); await shot('3g-改前还是没反应'); }
  await js('window.history.back()');
  if (label === 'after') { await wait('!!document.querySelector(".mobile-windows")'); await settle(); await shot('3h-退回列表'); }
  else { await delay(450); await shot('3h-改前原地不动'); }

  // 4. 工单群进出
  if (label === 'before') {   // 改前手机返回没接：用屏幕返回钮走回列表
    await backButton(); await wait('document.querySelector(".mobile-header").textContent.includes("设备")'); await delay(200);
    await backButton(); await wait('!!document.querySelector(".mobile-dashboard")'); await delay(200);
    await backButton(); await wait('!!document.querySelector(".mobile-windows")'); await delay(200);
  }
  await js('[...document.querySelectorAll(".mobile-nav button")].find(b=>b.textContent==="group").click()');
  await wait('!!document.querySelector(".mobile-group-row")');
  await js('[...document.querySelectorAll(".mobile-group-row")].find(b=>b.textContent.includes("工单群")).click()');
  await delay(120); await shot('4a-进工单群-中间');
  await wait('!!document.querySelector(".mobile-messages")'); await settle(); await shot('4b-工单群');
  await backButton(); await delay(120); await shot('4c-工单群返回-中间');
  await wait('!!document.querySelector(".mobile-group-row")'); await settle(); await shot('4d-回群列表');
  await js('[...document.querySelectorAll(".mobile-nav button")].find(b=>b.textContent==="space").click()'); await delay(200);

  // 5. 文件页进出（算一层）
  await enterWindow('one'); await settle();
  await js('document.querySelector("button.attachment-file-button").click()');
  await delay(120); await shot('5a-开文件页-中间');
  await wait('!!document.querySelector(".mobile-file-page")'); await settle(); await shot('5b-文件页');
  if (label === 'after') { await backButton(); await delay(150); await shot('5c-文件页返回-中间'); await wait('!document.querySelector(".mobile-file-page")'); }
  else { await js('[...document.querySelectorAll(".mobile-file-header button")].find(b=>b.textContent.includes("返回")).click()'); await wait('!document.querySelector(".mobile-file-page")'); await shot('5c-文件页返回-中间'); }
  await settle(); await shot('5d-回到窗口');

  // 6. 减少动态效果：只有起和止
  await backButton(); await wait('!!document.querySelector(".mobile-windows")'); await settle();
  await dbg().sendCommand('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value: 'reduce' }] });
  await shot('6a-减少动态-起手');
  await js('document.querySelector("[data-window=\\"one\\"]").click()');
  await wait('!!document.querySelector(".mobile-messages")'); await delay(420); await shot('6b-减少动态-落完（无中间帧）');
  await dbg().sendCommand('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value: '' }] });

  fs.writeFileSync(output + '/' + label + '-done.json', JSON.stringify({ ok: true, errors }));
} catch (error) { fs.writeFileSync(output + '/' + label + '-done.json', JSON.stringify({ ok: false, error: error.stack, errors })); } finally { app.quit(); } });
`;

async function main() {
  const { mkdtempSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const dir = mkdtempSync(path.join(tmpdir(), 'mnav-samples-'));
  const entry = ENTRY.replace('__TRANSITION_CSS__', label === 'after' ? "import './mobile/page-transition.css';" : '');
  await build({
    stdin: { contents: entry, loader: 'jsx', resolveDir: renderer },
    bundle: true, format: 'esm', outdir: dir, entryNames: 'app', logLevel: 'warning',
    loader: { '.ttf': 'file', '.otf': 'file', '.webp': 'file' },
    plugins: [viteFileUrl, { name: 'fixtures', setup(builder) {
      builder.onResolve({ filter: /\/useCrew\.js$/ }, () => ({ path: 'crew', namespace: 'fixture' }));
      builder.onResolve({ filter: /\/deviceClient\.js$/ }, () => ({ path: 'client', namespace: 'fixture' }));
      builder.onResolve({ filter: /\/useHomeGroup\.js$/ }, () => ({ path: 'home', namespace: 'fixture' }));
      builder.onLoad({ filter: /.*/, namespace: 'fixture' }, ({ path: which }) => ({ contents: which === 'crew' ? CREW_FIXTURE : which === 'client' ? CLIENT_FIXTURE : HOME_FIXTURE, loader: 'js', resolveDir: renderer }));
      builder.onResolve({ filter: /^\/assets\// }, args => ({ path: path.join(renderer, 'public', args.path) }));
    } }],
  });
  cpSync(path.join(renderer, 'public/assets'), path.join(dir, 'assets'), { recursive: true });
  writeFileSync(path.join(dir, 'index.html'), '<!doctype html><meta name="viewport" content="width=device-width,initial-scale=1"><link rel="stylesheet" href="./app.css"><div id="root"></div><script>window.__initialStorage={local:localStorage.length,session:sessionStorage.length};</script><script type="module" src="./app.js"></script>');
  writeFileSync(path.join(dir, 'driver.cjs'), DRIVER);
  const result = spawnSync(testElectron(), [path.join(dir, 'driver.cjs'), dir, output, label, path.join(renderer, 'test', 'touch-input.cjs')], { encoding: 'utf8', timeout: 150000 });
  process.stdout.write(result.stdout || ''); if (result.stderr) process.stderr.write(result.stderr.slice(-800));
  const done = JSON.parse(require2('fs').readFileSync(path.join(output, label + '-done.json'), 'utf8'));
  if (!done.ok) throw Error(done.error);
}
await main();
