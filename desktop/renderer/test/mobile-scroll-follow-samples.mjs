// 样张管线：手机聊天滚动跟随的逐帧截图，给她看。
// 真组件 + 真 CSS（esbuild 打包候选树的 renderer），390×844 视口（setContentSize 后读回断言）。
// 用法：node mobile-scroll-follow-samples.mjs ABS_REPO ABS_OUTPUT before|after
import { testElectron } from './test-electron.mjs';
import { createRequire } from 'node:module';
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';

const require = createRequire(import.meta.url), { build } = require('esbuild');
const renderer = fileURLToPath(new URL('..', import.meta.url));
const [repo, output, label] = process.argv.slice(2);
if (!path.isAbsolute(repo || '') || !path.isAbsolute(output || '') || !['before', 'after'].includes(label)) throw Error('Usage: mobile-scroll-follow-samples.mjs ABS_REPO ABS_OUTPUT before|after');

// before（f3e4d5b）没有 JumpToLatest/scrollFollow：用同一份消息和动作截「今天的样子」，不等钮。
const ENTRY = `import React, { useEffect, useReducer } from 'react';
import { createRoot } from 'react-dom/client';
import MobileConversation from './desktop/renderer/mobile/MobileConversation.jsx';
import { MobileCrewGroup, MobileHomeGroup } from './desktop/renderer/mobile/MobileGroups.jsx';
import './desktop/renderer/src/theme.css';
import './desktop/renderer/src/typography.css';
import './desktop/renderer/src/conversation.css';
import './desktop/renderer/src/image-viewer.css';
import './desktop/renderer/src/approval.css';
import './desktop/renderer/src/home-group.css';
import './desktop/renderer/mobile/mobile.css';
import './desktop/renderer/mobile/mobile-conversation.css';
import './desktop/renderer/mobile/mobile-groups.css';
__JUMP_CSS__

const subs = new Set();
const emit = () => subs.forEach(fn => fn());
const base = count => Array.from({ length: count }, (_, index) => ({ id: 'm' + index, role: index % 4 === 3 ? 'user' : 'assistant', text: '第 ' + (index + 1) + ' 条：' + '今晚的界面活排得满满的。'.repeat(index % 3 + 1), date: '2026-01-01T09:00:' + String(index).padStart(2, '0') + '.000Z' }));
const home = count => Array.from({ length: count }, (_, index) => ({ id: 'h' + index, content: '家里第 ' + (index + 1) + ' 条，晚饭吃了吗。', displayName: index % 5 === 4 ? '你' : '家里鼠', sender: '家里鼠', system: false, attachments: [], time: '2026-01-01T19:00:' + String(index).padStart(2, '0') + '.000Z' }));
const state = { messages: base(40), draft: '', attempts: 0, group: base(30), home: home(30) };
window.__conv = { push: list => { state.messages = state.messages.concat(list); emit(); }, setDraft: value => { state.draft = value; emit(); } };
window.__crew = { push: list => { state.group = state.group.concat(list); emit(); } };
window.__home = { push: list => { state.home = state.home.concat(list); emit(); } };
const client = { deviceId: 'home', revision: () => 1, key: (...parts) => parts.join(':') };
const crewFor = () => ({ agents: { one: { displayName: '团团', state: 'idle' } }, rooms: { one: { messages: state.messages, disconnected: false, approvalsReady: true } }, avatars: {}, profile: { name: '你' }, transport: 'ready', approvalStream: 'one',
  loadAttachment: async () => { await new Promise(resolve => setTimeout(resolve, 1200)); return await (await fetch('./photo.png')).blob(); }, answerApproval() {} });
// 单聊发送照 crew.send 的真样子：先插乐观行（带 clientMessageId），成功后换成真行（新 id、同 clientMessageId、清草稿）
const convSend = () => {
  const text = state.draft, cid = 'att' + (++state.attempts);
  state.messages = state.messages.concat({ id: cid, role: 'user', name: 'You', text, optimistic: true, clientMessageId: cid, date: '2026-01-01T09:10:0' + Math.min(state.attempts, 9) + '.000Z', attachments: [] });
  emit();
  return new Promise(resolve => setTimeout(() => {
    state.messages = state.messages.map(message => message.clientMessageId === cid ? { ...message, id: 'srv-' + cid, optimistic: false } : message);
    state.draft = ''; emit(); resolve(true);
  }, 150));
};
const groupFixture = () => ({ enabled: true, connected: true, name: '家里群', members: ['家里鼠'], messages: state.home, outbox: [], draft: '', unread: 0, setDraft() {}, retry() {}, send: () => false });
function Host() {
  const [, force] = useReducer(value => value + 1, 0);
  useEffect(() => { const fn = () => force(); subs.add(fn); return () => subs.delete(fn); }, []);
  const scene = new URLSearchParams(location.search).get('scene') || 'conv';
  return <main className="mobile-shell">{scene === 'crew'
    ? <MobileCrewGroup crew={{ ...crewFor(), group: state.group, meetingRequests: [], meetingRequestsReady: true, agentsReady: true }} client={client} connected draft="" onChange={() => {}} onSend={() => {}} pending={false} attachments={[]} onAddFiles={() => {}} onRemoveAttachment={() => {}} />
    : scene === 'home'
      ? <MobileHomeGroup group={groupFixture()} client={client} />
      : <MobileConversation crew={crewFor()} client={client} selected="one" connected draft={state.draft} onChange={value => window.__conv.setDraft(value)} pending={false} attachments={[]} onAddFiles={() => {}} onRemoveAttachment={() => {}}
        onSend={convSend} />}</main>;
}
createRoot(document.getElementById('app')).render(<Host />);`;

const DRIVER = String.raw`const { app, BrowserWindow } = require('electron'); const fs = require('node:fs');
const dir = process.argv[2], output = process.argv[3], label = process.argv[4];
for (const name of ['home', 'user-data']) fs.mkdirSync(dir + '/' + name, { recursive: true });
app.setPath('home', dir + '/home'); app.setPath('userData', dir + '/user-data');
const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
let win;
const js = source => win.webContents.executeJavaScript(source, true);
const wait = async (source, rounds = 400) => { for (let index = 0; index < rounds; index++) { if (await js(source)) return; await delay(25); } throw Error('Timed out: ' + source); };
const shot = async name => fs.writeFileSync(output + '/' + label + '-' + name + '.png', (await win.webContents.capturePage()).toPNG());
const scrollUp = px => js('(()=>{const n=document.querySelector(".mobile-messages,.home-messages");n.scrollTop=n.scrollHeight-n.clientHeight-'+px+';})()').then(() => delay(150));
const clickAt = async point => { win.webContents.sendInputEvent({ type: 'mouseDown', x: Math.round(point.x), y: Math.round(point.y), button: 'left', clickCount: 1 }); win.webContents.sendInputEvent({ type: 'mouseUp', x: Math.round(point.x), y: Math.round(point.y), button: 'left', clickCount: 1 }); await delay(80); };
const toBottom = () => js('(()=>{const n=document.querySelector(".mobile-messages,.home-messages");n.scrollTop=n.scrollHeight;})()').then(() => delay(200));
const dist = () => js('(()=>{const n=document.querySelector(".mobile-messages,.home-messages");return n.scrollHeight-n.scrollTop-n.clientHeight})()');

app.whenReady().then(async () => { try {
  if (app.getPath('home') !== dir + '/home' || app.getPath('userData') !== dir + '/user-data') throw Error('Electron home/userData 隔离没生效');
  win = new BrowserWindow({ show: false, width: 390, height: 844, webPreferences: { contextIsolation: true, nodeIntegration: false, sandbox: true, backgroundThrottling: false } });
  const R = { viewport: null, shots: [] };
  const run = async (scene, sel, api, more) => {
    await win.loadFile(dir + '/index.html', { search: 'scene=' + scene });
    win.setContentSize(390, 844);
    for (let index = 0; index < 80; index++) { if (await js('window.innerWidth') === 390) break; await delay(50); }
    R.viewport = await js('({w:window.innerWidth,h:window.innerHeight,dpr:window.devicePixelRatio})');
    if (R.viewport.w !== 390) throw Error('viewport width ' + R.viewport.w + ' != 390');
    await wait('document.querySelectorAll("' + sel + '").length>=30');
    await wait('(()=>{const n=document.querySelector(".mobile-messages,.home-messages");return n.scrollHeight-n.scrollTop-n.clientHeight<1})()');
    // a：往上翻 → 来三条新的 →（改后）钮上 3 → 点一下回到底
    await scrollUp(320); await delay(200);
    await shot(scene + '-a1-翻上去');
    await js('window.' + api + '.push(' + more + ')'); await delay(300);
    await shot(scene + '-a2-来三条');
    const jump = await js('!!document.querySelector(".jump-latest-button")');
    if (jump) { const rect = await js('document.querySelector(".jump-latest-button").getBoundingClientRect().toJSON()'); await clickAt({ x: rect.x + rect.width / 2, y: rect.y + rect.height / 2 }); }
    await delay(900); await shot(scene + '-a3-回到底');
    R.shots.push(scene + '-a');
    if (scene !== 'conv') return;
    // b：翻着发一句 → 回到底
    await scrollUp(320); await delay(150);
    await js('window.__conv.setDraft("好，就这么定")'); await delay(80);
    await shot(scene + '-b1-翻着打字');
    await js('document.querySelector(".mobile-send").click()');
    await delay(700); await shot(scene + '-b2-发出去回到底');
    R.shots.push(scene + '-b');
    // g：停在底下，慢图加载前/后（先回到底并断言，改前改后同一前提）
    await toBottom(); await delay(150);
    if (await dist() >= 1) throw Error('g 段不在底部起步：' + (await dist()));
    await js('window.__conv.push([{id:"img",role:"assistant",text:"这张图加载有点慢：",date:"2026-01-01T09:11:00.000Z",attachments:[{name:"photo.png",type:"image/png",size:100,path:"/photo.png"}]}])');
    await delay(500); await shot(scene + '-g1-图还没出');
    await wait('[...document.querySelectorAll(".attachment-image img")].some(i=>i.complete&&i.naturalWidth>0)', 400); await delay(150);
    await shot(scene + '-g2-图出了仍贴底');
    R.shots.push(scene + '-g');
    // j：可见区 844 → 500（模拟键盘弹起）前/后（先回到底并断言，改前改后同一前提）
    await toBottom(); await delay(150);
    if (await dist() >= 1) throw Error('j 段不在底部起步：' + (await dist()));
    await shot(scene + '-j1-键盘前');
    win.setContentSize(390, 500); await delay(500);
    await shot(scene + '-j2-键盘后仍贴底');
    win.setContentSize(390, 844); await delay(300);
    R.shots.push(scene + '-j');
  };
  const moreConv = '[{id:"n1",role:"assistant",text:"新来的第一条。",date:"2026-01-01T09:05:01.000Z"},{id:"n2",role:"assistant",text:"新来的第二条，比一条长一点，多换一行看看。",date:"2026-01-01T09:05:02.000Z"},{id:"n3",role:"assistant",text:"新来的第三条。",date:"2026-01-01T09:05:03.000Z"}]';
  await run('conv', '.chat-message', '__conv', moreConv);
  await run('crew', '.chat-message', '__crew', moreConv.replaceAll('"n', '"g').replaceAll('role', 'role'));
  await run('home', '.home-message', '__home', '[{id:"x1",content:"新来的第一条。",displayName:"家里鼠",system:false,attachments:[],time:"2026-01-01T19:05:01.000Z"},{id:"x2",content:"新来的第二条。",displayName:"家里鼠",system:false,attachments:[],time:"2026-01-01T19:05:02.000Z"},{id:"x3",content:"新来的第三条。",displayName:"家里鼠",system:false,attachments:[],time:"2026-01-01T19:05:03.000Z"}]');
  fs.writeFileSync(dir + '/report.json', JSON.stringify({ pass: true, paths: { home: app.getPath('home'), userData: app.getPath('userData') }, ...R }));
} catch (error) { fs.writeFileSync(dir + '/report.json', JSON.stringify({ pass: false, error: error.stack })); } finally { app.quit(); } });`;

const dir = mkdtempSync(path.join(tmpdir(), 'mou362-samples-'));
try {
  mkdirSync(output, { recursive: true });
  copyFileSync(fileURLToPath(new URL('../public/assets/dashboard-mascot.png', import.meta.url)), path.join(dir, 'photo.png'));
  const jumpCss = label === 'after' ? "import './desktop/renderer/src/jump-to-latest.css';import './desktop/renderer/mobile/page-transition.css';" : '';
  await build({
    stdin: { contents: ENTRY.replace('__JUMP_CSS__', jumpCss), loader: 'jsx', resolveDir: repo },
    nodePaths: [path.join(repo, 'desktop', 'node_modules')],
    bundle: true, format: 'esm', outdir: dir, entryNames: 'app', logLevel: 'silent',
    loader: { '.ttf': 'file', '.otf': 'file' },
    plugins: [{ name: 'assets-root', setup(builder) { builder.onResolve({ filter: /^\/assets\// }, args => ({ path: path.join(repo, 'desktop/renderer/public', args.path) })); } }],
  });
  writeFileSync(path.join(dir, 'index.html'), '<!doctype html><meta name="viewport" content="width=device-width,initial-scale=1"><link rel="stylesheet" href="./app.css"><div id="app"></div><script type="module" src="./app.js"></script>');
  writeFileSync(path.join(dir, 'driver.cjs'), DRIVER);
  const result = spawnSync(testElectron(), [path.join(dir, 'driver.cjs'), dir, output, label], { encoding: 'utf8', timeout: 180000 });
  const report = JSON.parse(readFileSync(path.join(dir, 'report.json'), 'utf8'));
  if (!report.paths?.home?.startsWith(dir + '/') || !report.paths?.userData?.startsWith(dir + '/')) throw Error('样张 Electron 的 home/userData 不在临时目录里：' + JSON.stringify(report.paths));
  console.log(JSON.stringify(report));
  if (!report.pass || result.status !== 0) { console.error(result.stderr.slice(-800)); process.exit(1); }
  console.log('Scene retained: ' + dir);
} catch (error) {
  rmSync(dir, { recursive: true, force: true });
  throw error;
}
