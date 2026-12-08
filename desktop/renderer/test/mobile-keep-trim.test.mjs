import { testElectron } from './test-electron.mjs';
import test from 'node:test';
import { createRequire } from 'node:module';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';

// C-004 二：「要保的」从真组件走到真状态层——三处聊天各一格，真 MobileConversation /
// MobileCrewGroup / MobileHomeGroup + 真 useCrew / useHomeGroup（不两截各测各的）。
// 屏上露着的那行报上去 ⇒ 封顶裁剪碰到就停；组件的 reportKeep 换成空函数 ⇒ 那格红（变异日志随交付）。
// 管线照 mobile-read-older：真 Electron 排版，只有后端是假的（api/SSE 桩）。
const require = createRequire(import.meta.url);
const { build } = require('esbuild');
const renderer = fileURLToPath(new URL('..', import.meta.url));

const ENTRY = `import React, { useState } from 'react';
import { createRoot } from 'react-dom/client';
import MobileConversation from './mobile/MobileConversation.jsx';
import { MobileCrewGroup, MobileHomeGroup } from './mobile/MobileGroups.jsx';
import useCrew from './src/useCrew.js';
import useHomeGroup from './src/useHomeGroup.js';
import './src/theme.css';
import './src/typography.css';
import './src/conversation.css';
import './src/message-selection.css';
import './src/image-viewer.css';
import './src/files.css';
import './src/document.css';
import './src/approval.css';
import './src/meeting-approval.css';
import './src/home-group.css';
import './mobile/page-transition.css';
import './mobile/mobile.css';
import './mobile/mobile-conversation.css';
import './mobile/mobile-groups.css';

// —— 假后端：真组件真状态层，只有网络是桩 ——
const iso = n => new Date(Date.parse('2026-01-01T00:00:00.000Z') + n * 60000).toISOString();
const dmRow = n => ({ id: n, content: 'c' + n, metadata: '{}', ts: iso(n), role: 'assistant' });
const gRow = n => ({ id: n, content: 'g' + n, metadata: JSON.stringify({ sender: 'one' }), ts: iso(n), role: 'assistant' });
const hRow = n => ({ id: 'h' + n, homeMessageId: String(n), before: String(n), sender: 'mom', displayName: '妈', content: 'hc' + n, time: iso(n), timeSource: 'home', system: false, attachments: [] });
const rows = (make, a, b) => Array.from({ length: b - a + 1 }, (_, i) => make(a + i));
let dmHead = 1001, gHead = 1001;   // 最近页头（刷新时往前挪一行造裁切）
window.__setDmLatest = n => { dmHead = n; };
window.__setGLatest = n => { gHead = n; };
const dmPage = before => { const n = parseInt(before.slice(1), 10); return { messages: rows(dmRow, n - 200, n - 1), older: n - 200 > 1 ? 'T' + (n - 200) : null }; };
const gPage = before => { const n = parseInt(before.slice(1), 10); return { messages: rows(gRow, n - 200, n - 1), older: n - 200 > 1 ? 'G' + (n - 200) : null }; };
const hPage = before => { const n = parseInt(before, 10); const from = Math.max(1, n - 200); return { messages: rows(hRow, from, n - 1), older: from > 1 ? String(from) : null }; };
const api = route => {
  (window.__apiCalls ||= []).push(route);
  if (route === '/api/agent/one/history?limit=200') return Promise.resolve({ messages: rows(dmRow, dmHead, dmHead + 199), older: 'T' + dmHead });
  if (route.startsWith('/api/agent/one/history?limit=200&before=')) return Promise.resolve(dmPage(decodeURIComponent(route.split('before=')[1])));
  if (route === '/api/group/history?limit=200') return Promise.resolve({ messages: rows(gRow, gHead, gHead + 199), older: 'G' + gHead });
  if (route.startsWith('/api/group/history?limit=200&before=')) return Promise.resolve(gPage(decodeURIComponent(route.split('before=')[1])));
  if (route === '/api/home-group') return Promise.resolve({ enabled: true, connected: true, name: '家里', members: ['妈'], messages: rows(hRow, 801, 1000), older: '801' });
  if (route.startsWith('/api/home-group/history')) return Promise.resolve(hPage(new URLSearchParams(route.split('?')[1]).get('before')));
  if (route === '/api/browser/owner') return Promise.resolve({ available: true, owner: null, releasePending: false });
  if (route === '/api/side-windows') return Promise.resolve({ sides: [], workspaces: [] });
  if (route === '/api/agents/status' || route === '/api/agents/status?scope=active') return Promise.resolve({ one: { id: 'one', transport: 'local', runner: 'pi', state: 'idle', approvals: [] } });
  if (route.endsWith('/seat')) return Promise.resolve({ displayName: 'One' });
  if (route === '/api/workspaces') return Promise.resolve({ workspaces: [] });
  if (route === '/api/meeting-requests' || route === '/api/meeting-requests/resolved') return Promise.resolve({ requests: [] });
  if (route.startsWith('/api/orders?')) return Promise.resolve([]);
  if (route.endsWith('/todo')) return Promise.resolve({ items: [] });
  if (route.endsWith('/background-tasks')) return Promise.resolve({ sessionId: null, updatedAt: null, tasks: [] });
  if (route.endsWith('/sessions')) return Promise.resolve({ sessions: [] });
  return Promise.reject(new Error('Unexpected API route: ' + route));
};
const client = {
  deviceId: 'home', key: (...parts) => parts.join(':'), revision: () => 1,
  api, connection: async () => ({ baseUrl: 'http://127.0.0.1:41000', token: 'fixture' }),
  device: () => ({ id: 'home', kind: 'local', state: 'ready', capabilities: ['agent-live-feed'] }),
  subscribe: () => () => {}, readWindowAvatar: async () => null,
  bridge: { getProfile: async () => ({ name: '你', avatar: null }) },
  readAttachment: async () => new Blob(), dispose() {},
};

function Harness() {
  const [view, setView] = useState('dm');
  window.__setView = setView;
  const crew = useCrew(client, 'one');
  const home = useHomeGroup(client, true, true);
  window.__heldRows = view === 'dm' ? crew.rooms.one?.messages : view === 'crew' ? crew.group : home.messages;
  const shared = { crew, client, connected: true, draft: '', onChange() {}, pending: false, onSend: async () => true, attachments: [], onAddFiles() {}, onRemoveAttachment() {}, fileContext: { deviceId: 'home' }, attachmentLocation: null, onOpenFile() {} };
  if (view === 'dm') return <MobileConversation {...shared} selected="one" />;
  if (view === 'crew') return <MobileCrewGroup {...shared} />;
  return <MobileHomeGroup group={home} sideWindows={[]} client={client} fileContext={{ deviceId: 'home' }} onOpenFile={() => {}} />;
}
document.addEventListener('scroll', () => { window.__scrolls = (window.__scrolls || 0) + 1; }, true);
createRoot(document.getElementById('root')).render(<Harness />);`;

// SSE 桩：useCrew 和 homeGroupState 共用；挂上就连上，事件由驱动注入
const SSE_FIXTURE = `const streams = new Map();
let feedSeq = 0;
window.__sseEvent = (route, event) => {
  if (route.startsWith('/api/agent/')) { feedSeq += 1; [...streams].find(([key]) => key.startsWith('/api/agents/events'))?.[1]?.onEvent({ ...event, windowId: 'one', seq: feedSeq }, String(feedSeq)); return; }
  streams.get(route)?.onEvent(event);
};
export const subscribeSSE = options => {
  const key = typeof options.route === 'function' ? options.route() : options.route, record = { ...options, route: key };
  streams.set(key, record);
  setTimeout(() => {
    record.onState?.('connected');
    if (key === '/api/agents/events') record.onEvent?.({ type: 'hello', server: 'fixture', seq: feedSeq, reset: true });
    else record.onEvent?.({ type: 'connected', server: 'fixture', seq: 1 });
  }, 0);
  return { close() { streams.delete(key); }, reconnect() {} };
};`;

const DRIVER = String.raw`const { app, BrowserWindow } = require('electron'); const fs = require('node:fs');
const dir = process.argv[2], only = process.argv[3] || '';
for (const name of ['home', 'user-data']) fs.mkdirSync(dir + '/' + name, { recursive: true });
app.setPath('home', dir + '/home'); app.setPath('userData', dir + '/user-data');
const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
let win;
const js = source => win.webContents.executeJavaScript(source, true);
const wait = async (source, rounds = 600) => { for (let index = 0; index < rounds; index++) { if (await js(source)) return; await delay(25); }
  const dbg = await js('(function(){const el=document.querySelector(".mobile-messages")||document.querySelector(".home-messages");return JSON.stringify({el:el?.className,rows:document.querySelectorAll("[data-chat-message-id]").length,top:el?.scrollTop,hist:(window.__apiCalls||[]).filter(c=>c.includes("history")).length})})()').catch(() => 'dbg-fail');
  throw Error('Timed out: ' + source + ' | ' + dbg); };
const R = { checks: [] }, check = (name, pass, info) => { R.checks.push({ name, pass: !!pass, info }); if (!pass) throw Error(name + ' — ' + JSON.stringify(info)); };
const heldCount = () => js('window.__heldRows?.length || 0');
const scrollEl = async px => { await js('(function(){const el=document.querySelector(".mobile-messages")||document.querySelector(".home-messages");const atEdge=' + px + '<=0&&el.scrollTop<=0;el.dispatchEvent(new WheelEvent("wheel",{bubbles:true,cancelable:true,deltaY:' + px + '<=el.scrollTop?-120:120}));if(!atEdge){el.scrollTop=' + px + ';el.dispatchEvent(new Event("scroll"));el.dispatchEvent(new Event("scrollend"));}})()'); await delay(150); };
const readTo = async total => {
  for (let guard = 0; guard < 60; guard++) {
    if (await heldCount() >= total) return;
    await scrollEl(0);
  }
  throw Error('读不到 ' + total + ' 行');
};
const scrollToText = async text => {
  for (let guard = 0; guard < 60 && !await hasText(text); guard++) await scrollEl(0);
  await js('(function(){const el=document.querySelector(".mobile-messages")||document.querySelector(".home-messages");const target=[...document.querySelectorAll("[data-chat-message-id]")].find(e=>e.textContent.includes("' + text + '"));if(!target)throw new Error("没找到 ' + text + '");const next=target.getBoundingClientRect().top-el.getBoundingClientRect().top+el.scrollTop-120;el.dispatchEvent(new WheelEvent("wheel",{bubbles:true,cancelable:true,deltaY:next<el.scrollTop?-120:120}));el.scrollTop=next;el.dispatchEvent(new Event("scroll"));el.dispatchEvent(new Event("scrollend"));})()');
  await delay(200);
};
const hasText = text => js('[...document.querySelectorAll("[data-chat-message-id]")].some(e => /' + text + '(?!\\d)/.test(e.textContent))');   // 后不接数字：c51 不撞 c510

app.whenReady().then(async () => { try {
  if (app.getPath('home') !== dir + '/home' || app.getPath('userData') !== dir + '/user-data') throw Error('隔离没生效');
  win = new BrowserWindow({ show: false, width: 390, height: 844, webPreferences: { contextIsolation: true, nodeIntegration: false, sandbox: true, backgroundThrottling: false } });
  win.webContents.on('console-message', event => { if (event.level === 3) R.errors = (R.errors || []).concat(String(event.message).slice(0, 200)); });
  await win.loadFile(dir + '/index.html');

  if (!only || only === 'dm') {
    // —— 单聊：真 MobileConversation → 真 useCrew ——
    await wait('window.__heldRows?.length === 200', 1200);
    await readTo(1200);
    check('单聊 读到 1 拿 1200', (await heldCount()) === 1200, await heldCount());
    await scrollToText('c51');   // 屏上露着 51（最老那段里）⇒ reportKeep 报上去
    const dmRefreshes = await js('(window.__apiCalls||[]).filter(c => c === "/api/agent/one/history?limit=200").length');
    await js('window.__setDmLatest(1002)');   // 最近页 1002..1201
    await js('window.__sseEvent("/api/agent/one/events", { type: "state", state: "idle" })');   // ⇒ delayedHistory ⇒ mergeLatest ⇒ 裁
    await wait('(window.__apiCalls||[]).filter(c => c === "/api/agent/one/history?limit=200").length > ' + dmRefreshes);   // 等刷新落地（不是等行数，变异的裁低也走这）
    await delay(500);
    check('单聊 要保的行所在段不被裁（1201 行、51 还在）', (await heldCount()) === 1201 && (await hasText('c51')), { count: await heldCount(), has51: await hasText('c51'), hits: await js('[...document.querySelectorAll("[data-chat-message-id]")].filter(e => /c51(?!\\d)/.test(e.textContent)).map(e => e.getAttribute("data-chat-message-id") + "|" + e.textContent.slice(0, 40)).slice(0, 3)') });
  }

  if (!only || only === 'crew') {
    // —— 工单群：真 MobileCrewGroup → 真 useCrew ——
    await js('window.__setView("crew")');
    await wait('window.__heldRows?.length === 200', 1200);
    await readTo(1200);
    check('工单群 读到 1 拿 1200', (await heldCount()) === 1200, await heldCount());
    await scrollToText('g51');
    const gRefreshes = await js('(window.__apiCalls||[]).filter(c => c === "/api/group/history?limit=200").length');
    await js('window.__setGLatest(1002)');
    await js('window.__sseEvent("/api/group/events", { type: "message" })');   // ⇒ loadGroup ⇒ mergeLatest ⇒ 裁
    await wait('(window.__apiCalls||[]).filter(c => c === "/api/group/history?limit=200").length > ' + gRefreshes);
    await delay(500);
    check('工单群 要保的行所在段不被裁（1201 行、51 还在）', (await heldCount()) === 1201 && (await hasText('g51')), { count: await heldCount(), has51: await hasText('g51') });
  }

  if (!only || only === 'home') {
    // —— 手机家里群：真 MobileHomeGroup → 真 useHomeGroup ——
    await js('window.__setView("home")');
    await wait('window.__heldRows?.length === 200', 1200);
    await readTo(1000);
    check('家里群 读到 1 拿 1000', (await heldCount()) === 1000, await heldCount());
    await scrollToText('hc51');
    await js('for (let n = 1001; n <= 1060; n++) window.__sseEvent("/api/home-group/events", { type: "message", message: { id: "h" + n, homeMessageId: String(n), before: String(n), sender: "mom", displayName: "妈", content: "hc" + n, time: new Date(Date.parse("2026-01-01T00:00:00.000Z") + n * 60000).toISOString(), timeSource: "home", system: false, attachments: [] } })');
    await delay(800);
    // C-001 二：要保的行所在段挡着整段裁 ⇒ 宁可超上限也不动（按行裁只在单段时才轮得到）
    check('家里群 要保的行所在段不被裁（1060 行、51 还在）', (await heldCount()) === 1060 && (await hasText('hc51')), { count: await heldCount(), has51: await hasText('hc51') });
  }

  R.pass = true; fs.writeFileSync(dir + '/result.json', JSON.stringify(R)); app.exit(0);
} catch (error) { R.error = String(error && error.stack || error); fs.writeFileSync(dir + '/result.json', JSON.stringify(R)); app.exit(1); } });`;

async function buildBundle(dir) {
  await build({
    stdin: { contents: ENTRY, loader: 'jsx', resolveDir: renderer },
    bundle: true, format: 'esm', outdir: dir, entryNames: 'app', logLevel: 'silent',
    loader: { '.ttf': 'file', '.otf': 'file' },
    plugins: [{ name: 'fixtures', setup(builder) {
      builder.onResolve({ filter: /\/sse\.js$/ }, () => ({ path: 'sse', namespace: 'fixture' }));
      builder.onLoad({ filter: /.*/, namespace: 'fixture' }, () => ({ contents: SSE_FIXTURE, loader: 'js', resolveDir: renderer }));
      builder.onResolve({ filter: /^\/assets\// }, args => ({ path: path.join(renderer, 'public', args.path) }));
    } }],
  });
  writeFileSync(path.join(dir, 'index.html'), '<!doctype html><meta name="viewport" content="width=device-width,initial-scale=1"><link rel="stylesheet" href="./app.css"><style>html,body{margin:0;height:100%}#root{display:flex;flex-direction:column;height:100vh}</style><div id="root"></div><script type="module" src="./app.js"></script>');
  writeFileSync(path.join(dir, 'driver.cjs'), DRIVER);
}

test('要保的链：真组件 → 真状态层，屏上露着的行所在段不被裁（单聊/工单群/手机家里群三格）', { timeout: 240000 }, async t => {
  const dir = mkdtempSync(path.join(tmpdir(), 'mkeep-'));
  try {
    await buildBundle(dir);
    const result = spawnSync(testElectron(), [path.join(dir, 'driver.cjs'), dir, process.env.CELL || ''], { encoding: 'utf8', timeout: 180000 });
    let r;
    try { r = JSON.parse(readFileSync(path.join(dir, 'result.json'), 'utf8')); }
    catch { throw Error('没写出 result.json：' + (result.stderr || '').slice(-1500)); }
    if (!r.pass) throw Error('断言失败：' + r.error + '\n控制台：' + (r.errors || []).join(' | ') + '\n过了的：' + (r.checks || []).filter(c => c.pass).map(c => c.name).join('；'));
    if (r.errors?.length) throw Error('控制台报错：' + r.errors.join(' | '));
    t.diagnostic('过了 ' + r.checks.length + ' 条：' + r.checks.map(c => c.name).join('；'));
  } finally { if (!process.env.KEEP_DIR) rmSync(dir, { recursive: true, force: true }); }
});
