// 样张管线（⑧c-2）：手机 390×844，h 翻到顶读更早全套 + i 回来停在原处，逐帧截图，给她看。
// 真 MobileApp + 真 CSS（esbuild 打包 ABS_REPO 的 desktop/renderer，fixture 只换 useCrew/deviceClient/useHomeGroup 三边界）。
// 用法：node mobile-read-older-samples.mjs ABS_REPO ABS_OUTPUT before|after
//   before = 接的那个 main（0a35fce，没有读更早/记位置/顶上那行），after = 本单候选树；两遍同一套动作、同一份假数据。
import { testElectron } from './test-electron.mjs';
import { createRequire } from 'node:module';
import { mkdtempSync, rmSync, readFileSync, mkdirSync, writeFileSync, cpSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import { viteFileUrl } from './vite-file-url.mjs';

const require2 = createRequire(import.meta.url), { build } = require2('esbuild');
const [repo, output, label] = process.argv.slice(2);
if (!path.isAbsolute(repo || '') || !path.isAbsolute(output || '') || !['before', 'after'].includes(label)) throw Error('Usage: mobile-read-older-samples.mjs ABS_REPO ABS_OUTPUT before|after');
const renderer = path.join(repo, 'desktop', 'renderer');
mkdirSync(output, { recursive: true });

const ENTRY = `import React from 'react';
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
__OLDER_CSS__
import './mobile/page-transition.css';
import './mobile/mobile.css';
import './mobile/mobile-conversation.css';
import './mobile/mobile-window.css';
import './mobile/mobile-groups.css';
import './mobile/mobile-dashboard.css';
import './mobile/mobile-controls.css';
import './mobile/mobile-files.css';

const SESSION = { phase: 'connected', revision: 1, message: '' };
import { mobileSourceFixture } from './test/mobile-source-fixture.mjs';
const fakeSource = { ...mobileSourceFixture(), subscribe: () => () => {}, session: () => SESSION, pair() {}, start() {} };
createRoot(document.getElementById('root')).render(<MobileApp source={fakeSource} />);`;

// 和 mobile-read-older.test.mjs 同一份假数据：450 行单聊（最近 251..450，往前两页）、工单群 301..450（往前一页）、家里群 20 行。
const CREW_FIXTURE = `import { useState } from 'react';
const row = n => ({ id: 'm' + n, rowId: n, role: n % 5 === 4 ? 'user' : 'assistant', text: '第 ' + n + ' 条消息：' + (n % 3 === 0 ? '今天晚上吃什么呀，要不要出去走一走。' : '嗯这个我记下来了，晚点回你。'), date: '2026-01-01T00:00:' + String(n % 60).padStart(2, '0') + '.000Z' });
const rows = (a, b) => Array.from({ length: b - a + 1 }, (_, i) => row(a + i));
const PAGES = { T251: { messages: rows(51, 250), older: 'T51' }, T51: { messages: rows(1, 50), older: null } };
// 工单群消息：GroupConversation 按 date 排序，时刻必须随序号单调涨，不然插页被洗乱；windowId 给发送人名。
const grow = n => ({ id: 'g' + n, rowId: n, role: n % 6 === 5 ? 'user' : 'assistant', windowId: n % 2 ? 'one' : 'two', text: '工单群第 ' + n + ' 条：' + (n % 3 === 0 ? '这个单我接了，下午给结果。' : '收到，我看看。'), date: new Date(Date.parse('2026-01-01T00:00:00.000Z') + n * 60000).toISOString() });
const grows = (a, b) => Array.from({ length: b - a + 1 }, (_, i) => grow(a + i));
const freshRoom = () => ({ messages: rows(251, 450), paging: { older: 'T251', reading: false, failed: false, unsupported: false }, disconnected: false, approvalsReady: true, approvals: {} });
export default function useCrew() {
  const [rooms, setRooms] = useState(() => ({ one: freshRoom(), two: { ...freshRoom(), messages: rows(301, 400), paging: { older: null, reading: false, failed: false, unsupported: false } } }));
  const [group, setGroup] = useState(() => grows(301, 450));
  const [groupPaging, setGroupPaging] = useState({ older: 'T301', reading: false, failed: false, unsupported: false });
  window.__push = (id, list) => setRooms(current => ({ ...current, [id]: { ...current[id], messages: current[id].messages.concat(list) } }));
  window.__resetRoom = id => setRooms(current => ({ ...current, [id]: freshRoom() }));
  const readOlder = id => {
    setRooms(current => {
      const room = current[id], paging = room.paging;
      if (paging.reading || paging.older == null) return current;
      if (window.__olderFail) return { ...current, [id]: { ...room, paging: { ...paging, failed: true } } };
      const page = PAGES[paging.older];
      const next = { ...room, paging: { ...paging, reading: true } };
      const land = () => setRooms(cur2 => {
        const r2 = cur2[id];
        if (!r2.paging.reading) return cur2;
        return { ...cur2, [id]: { ...r2, messages: [...page.messages, ...r2.messages.filter(m => !page.messages.some(p => p.rowId === m.rowId))], paging: { older: page.older, reading: false, failed: false, unsupported: false } } };
      });
      if (window.__olderHold) (window.__olderLanding ||= []).push(land);
      else setTimeout(land, 30);
      return { ...current, [id]: next };
    });
  };
  const readOlderGroup = () => {
    if (window.__groupInFlight || groupPaging.older == null) return;
    window.__groupInFlight = true;
    setGroupPaging(p => (p.reading || p.older == null) ? p : { ...p, reading: true });
    const land = () => { setGroup(cur => [...grows(101, 300), ...cur]); setGroupPaging({ older: null, reading: false, failed: false, unsupported: false }); window.__groupInFlight = false; };
    if (window.__olderHold) (window.__olderLanding ||= []).push(land);
    else setTimeout(land, 30);
  };
  return {
    agents: { one: { displayName: '一窗', state: 'idle', transport: 'local', runner: 'pi' }, two: { displayName: '二窗', state: 'idle', transport: 'local', runner: 'pi' } },
    rooms,
    workspaces: [{ id: 'desk', displayName: '桌子', windows: ['one', 'two'], workDir: '/tmp' }],
    avatars: {}, profile: { name: '你' }, transport: 'ready', projectsReady: true, agentsReady: true,
    approvalStream: 'one',
    group, groupPaging, meetingRequests: [], meetingRequestsReady: true, meetingUpdates: { connection: 0, ids: {} }, orders: [], quotas: {}, sessions: {}, notice: '', setNotice() {},
    readOlder, readOlderGroup, noteKeep() {}, noteKeepGroup() {},
    send: async () => true, sendCommand: async () => ({ ok: false }), listCommands: async () => [],
    loadAttachment: async () => new Blob(), answerApproval() {}, answerMeeting() {}, loadSessions() {}, saveSettings: async () => {}, abort() {},
  };
}`;

const CLIENT_FIXTURE = `const pending = () => new Promise(() => {});
export const createDeviceClient = () => ({ deviceId: 'home', key: (...parts) => parts.join(':'), revision: () => 1, device: () => ({ capabilities: ['attachment-files'], state: 'ready', kind: 'local' }), subscribe: () => () => {}, dispose() {}, api: pending, readGroupNames: async () => ({ app: null, home: null }), health: () => Promise.resolve({ capabilities: [], agents: {}, canRestart: false }), fileService: pending, projectService: pending, bridge: { restartBackend: pending } });`;

const HOME_FIXTURE = `import { useState } from 'react';
const hrow = n => ({ id: 'h' + n, homeMessageId: 'hm' + n, sender: 'mom', displayName: '妈', content: n % 2 ? '晚上回来吃饭吗，买了你爱吃的菜。' : '好，那我早点下班回去。', time: '2026-01-01T00:00:' + String(n % 60).padStart(2, '0') + '.000Z', timeSource: 'home', system: false, attachments: [] });
export default function useHomeGroup() {
  const [messages] = useState(() => Array.from({ length: 20 }, (_, i) => hrow(31 + i)));
  const [paging] = useState({ older: 'hm31', reading: false, failed: false, unsupported: false });
  return { enabled: true, connected: true, name: '家里', members: ['妈'], messages, outbox: [], unread: 0, draft: '', disconnectedAt: null, paging, loadOlder() {}, setDraft() {}, send: () => true, retry: () => true };
}`;

const DRIVER = String.raw`const { app, BrowserWindow } = require('electron'); const fs = require('node:fs');
const dir = process.argv[2], output = process.argv[3], label = process.argv[4];
for (const name of ['home', 'user-data']) fs.mkdirSync(dir + '/' + name, { recursive: true });
app.setPath('home', dir + '/home'); app.setPath('userData', dir + '/user-data');
const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
let win; const errors = [];
const js = source => win.webContents.executeJavaScript(source, true);
const wait = async (source, rounds = 400) => { for (let index = 0; index < rounds; index++) { if (await js(source)) return; await delay(25); } };
const settle = async () => { await delay(320); await wait('!document.querySelector(".mnav-under")'); };
const shot = async name => { fs.writeFileSync(output + '/' + label + '-' + name + '.png', (await win.webContents.capturePage()).toPNG()); console.log('shot', label + '-' + name); };
const scrollTop = async px => { await js('(function(){const el=document.querySelector(".mobile-messages")||document.querySelector(".home-messages");el.scrollTop=' + px + ';el.dispatchEvent(new Event("scroll"));})()'); await delay(150); };
const scrollTo = async (sel, id, off) => { await js('(function(){const el=document.querySelector("' + sel + '");const target=document.querySelector("[data-chat-message-id=\\"' + id + '\\"]");el.scrollTop=target.getBoundingClientRect().top-el.getBoundingClientRect().top+el.scrollTop-' + off + ';el.dispatchEvent(new Event("scroll"));})()'); await delay(200); };
const enterWindow = async id => { await js('document.querySelector("[data-window=\\"' + id + '\\"]").click()'); await wait('!!document.querySelector(".mobile-messages")'); await settle(); await delay(200); };
const back = async () => { await js('[...document.querySelectorAll(".mobile-header button")].find(b=>/返回/.test(b.getAttribute("aria-label")||"")).click()'); await settle(); await delay(120); };
const groups = async () => { await js('[...document.querySelectorAll(".mobile-nav button")].find(b=>b.textContent==="group").click()'); await delay(200); };
const openGroup = async name => { await js('[...document.querySelectorAll(".mobile-group-row")].find(b=>b.textContent.includes("' + name + '")).click()'); await wait('!!document.querySelector(".mobile-messages"),!!document.querySelector(".home-messages")'); await settle(); await delay(200); };

app.whenReady().then(async () => { try {
  if (app.getPath('home') !== dir + '/home' || app.getPath('userData') !== dir + '/user-data') throw Error('隔离没生效');
  console.log('paths', JSON.stringify({ home: app.getPath('home'), userData: app.getPath('userData') }));
  win = new BrowserWindow({ show: false, width: 390, height: 844, useContentSize: true, enableLargerThanScreen: true, webPreferences: { contextIsolation: true, nodeIntegration: false, sandbox: true, backgroundThrottling: false } });   // 内容区 390×844（合同要的是内容区；enableLargerThanScreen：macOS 会把窗口高度压到工作区内）
  win.showInactive();
  win.setContentSize(390, 844);
  win.webContents.on('console-message', event => { if (event.level === 'error') { errors.push(event.message); console.log('CONSOLE_ERROR', event.message); } });
  await win.loadFile(dir + '/index.html');
  const storage = await js('window.__initialStorage'); console.log('storage', JSON.stringify(storage));
  if (storage.local !== 0 || storage.session !== 0) throw Error('sample storage is not empty');
  await wait('!!document.querySelector(".mobile-windows")'); await delay(300);

  // h：单聊翻到顶读更早
  await enterWindow('one');
  await shot('01-进来贴底');
  await js('window.__olderHold = true');
  await scrollTop(0); await delay(250);
  await shot('02-触顶正在读更早');
  await js('(window.__olderLanding||[]).forEach(fn => fn()); window.__olderLanding = []; window.__olderHold = false');
  await delay(600);
  await shot('03-插进来位置不动');
  await js('window.__olderHold = true');
  await scrollTop(0); await delay(250);
  await js('(window.__olderLanding||[]).forEach(fn => fn()); window.__olderLanding = []; window.__olderHold = false');
  await delay(600);
  await scrollTop(0); await delay(300);   // 拼上后回到绝对的顶，才看得见「没有更早的了」
  await shot('04-最早没有更早的了');
  // 失败态
  await js('window.__olderFail = true; window.__resetRoom("one")');
  await delay(300);
  await scrollTop(0); await delay(400);
  await shot('05-读失败点一下再试');
  await js('window.__olderFail = false');
  await js('[...document.querySelectorAll(".older-edge button")][0]?.click()');
  await delay(600);
  await shot('06-点了读出来');
  // i：翻着离开回来停在原处
  await scrollTo('.mobile-messages', 'm300', 150); await delay(150);
  await shot('07-翻到一半离开前');
  await back(); await delay(150);
  await enterWindow('one'); await delay(300);
  await shot('08-回来停在原处');
  // i：贴底离开来了 3 条
  await js('(function(){const el=document.querySelector(".mobile-messages");el.scrollTop=el.scrollHeight;el.dispatchEvent(new Event("scroll"));})()'); await delay(200);
  await back(); await delay(150);
  await js('window.__push("one", [451, 452, 453].map(n => ({ id: "m" + n, rowId: n, role: "assistant", text: "新的第 " + n + " 条。", date: "2026-01-01T00:10:0" + (n % 60) + ".000Z" })))');
  await delay(200);
  await enterWindow('one'); await delay(300);
  await shot('09-回来停在最后看到的加小圆钮3');
  await back();
  // h：工单群
  await groups(); await openGroup('工单群');
  await js('window.__olderHold = true');
  await scrollTop(0); await delay(250);
  await shot('10-工单群触顶正在读');
  await js('(window.__olderLanding||[]).forEach(fn => fn()); window.__olderLanding = []; window.__olderHold = false');
  await delay(600);
  await shot('11-工单群拼上更早的');
  await back();
  // i：家里群
  await groups(); await openGroup('家里');
  await scrollTo('.home-messages', 'h40', 150); await delay(150);
  await shot('12-家里群翻到一半离开前');
  await back(); await delay(150);
  await openGroup('家里'); await delay(300);
  await shot('13-家里群回来停在原处');
  fs.writeFileSync(dir + '/meta.json', JSON.stringify({ home: app.getPath('home'), userData: app.getPath('userData'), errors }));
  app.exit(0);
} catch (error) { fs.writeFileSync(dir + '/error.txt', String(error && error.stack || error)); fs.writeFileSync(dir + '/meta.json', JSON.stringify({ home: app.getPath('home'), userData: app.getPath('userData'), errors, error: String(error && error.stack || error) })); console.error(error); app.exit(1); } });`;
const dir = mkdtempSync(path.join(tmpdir(), 'mread-sample-'));   // 每遍从空的存储起（样张⛔带上一回的 localStorage），跑完删
await build({
  stdin: { contents: ENTRY.replace('__OLDER_CSS__', label === 'after' ? "import './src/older-edge.css';" : ''), loader: 'jsx', resolveDir: renderer },
  bundle: true, format: 'esm', outdir: dir, entryNames: 'app', logLevel: 'silent',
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
const result = spawnSync(testElectron(), [path.join(dir, 'driver.cjs'), dir, output, label], { encoding: 'utf8', timeout: 180000, stdio: ['ignore', 'inherit', 'pipe'] });
writeFileSync(path.join(output, `meta-${label}.json`), readFileSync(path.join(dir, 'meta.json'), 'utf8'));
rmSync(dir, { recursive: true, force: true });   // 数据目录现建现删
if (result.status !== 0) throw Error('样张失败：' + (result.stderr || '').slice(-1200));
console.log('样张完成：' + label + ' → ' + output);
