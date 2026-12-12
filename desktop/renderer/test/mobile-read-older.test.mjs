import { testElectron } from './test-electron.mjs';
import test from 'node:test';
import { createRequire } from 'node:module';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import { viteFileUrl } from './vite-file-url.mjs';

// ⑧c-2 真排版验收：翻到顶读更早、插入不跳、回来停在上次读到的地方、under 层不读不写。
// 管线照 ⑧b mobile-nav-swipe：真 MobileApp + 真组件 + 假 useCrew/useHomeGroup（支持翻页的假口子）。
const require = createRequire(import.meta.url);
const { build } = require('esbuild');
const renderer = fileURLToPath(new URL('..', import.meta.url));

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

// 假消息：450 行的聊天，最近页 251..450（older T251），往前 51..250（older T51），再往前 1..50（older null）。
// 行就是界面消息（假 useCrew 整个换掉）：id 给 DOM，rowId 给记位置。
const CREW_FIXTURE = `import { useState } from 'react';
const row = n => ({ id: 'm' + n, rowId: n, role: n % 5 === 4 ? 'user' : 'assistant', text: '第 ' + n + ' 条消息内容占位占位。', date: '2026-01-01T00:00:' + String(n % 60).padStart(2, '0') + '.000Z' });
const rows = (a, b) => Array.from({ length: b - a + 1 }, (_, i) => row(a + i));
const grow = n => ({ id: 'g' + n, rowId: n, role: n % 6 === 5 ? 'user' : 'assistant', windowId: n % 2 ? 'one' : 'two', text: '工单群第 ' + n + ' 条消息内容占位。', date: new Date(Date.parse('2026-01-01T00:00:00.000Z') + n * 60000).toISOString() });
const grows = (a, b) => Array.from({ length: b - a + 1 }, (_, i) => grow(a + i));
const PAGES = { T251: { messages: rows(51, 250), older: 'T51' }, T51: { messages: rows(1, 50), older: null } };
const freshRoom = () => ({ messages: rows(251, 450), paging: { older: 'T251', reading: false, failed: false, unsupported: false }, disconnected: false, approvalsReady: true, approvals: {} });
export default function useCrew() {
  const [rooms, setRooms] = useState(() => ({ one: freshRoom(), two: { ...freshRoom(), messages: rows(301, 400), paging: { older: null, reading: false, failed: false, unsupported: false } } }));
  window.__readOlderCalls = window.__readOlderCalls || [];
  window.__push = (id, list) => setRooms(current => ({ ...current, [id]: { ...current[id], messages: current[id].messages.concat(list) } }));
  window.__resetRoom = id => setRooms(current => ({ ...current, [id]: freshRoom() }));
  const [group, setGroup] = useState(() => grows(301, 450));
  const [groupPaging, setGroupPaging] = useState({ older: 'T301', reading: false, failed: false, unsupported: false });
  const readOlderGroup = () => {
    if (window.__groupInFlight) return;   // 同步闸门（同真 useCrew 读 ref）
    window.__groupInFlight = true;
    setGroupPaging(p => (p.reading || p.older == null) ? p : { ...p, reading: true });
    const land = () => { setGroup(cur => [...grows(101, 300), ...cur]); setGroupPaging({ older: null, reading: false, failed: false, unsupported: false }); window.__groupInFlight = false; };
    if (window.__olderHold) { (window.__olderLanding ||= []).push(land); }
    else setTimeout(land, 30);
  };
  const readOlder = id => {
    if (window.__olderInFlight) return;   // 同步闸门（对应真 useCrew 的 held.reading——它读 ref，不等渲染）
    window.__olderInFlight = true;
    window.__readOlderCalls.push(id);
    setRooms(current => {
      const room = current[id], paging = room.paging;
      if (paging.reading || paging.older == null) { window.__olderInFlight = false; return current; }
      if (window.__olderFail) { window.__olderInFlight = false; return { ...current, [id]: { ...room, paging: { ...paging, failed: true } } }; }
      const page = PAGES[paging.older];
      const next = { ...room, paging: { ...paging, reading: true } };
      const land = () => setRooms(cur2 => {
        window.__olderInFlight = false;
        const r2 = cur2[id];
        if (!r2.paging.reading) return cur2;
        return { ...cur2, [id]: { ...r2, messages: [...page.messages, ...r2.messages.filter(m => !page.messages.some(p => p.rowId === m.rowId))], paging: { older: page.older, reading: false, failed: false, unsupported: false } } };
      });
      if (window.__olderHold) { (window.__olderLanding ||= []).push(land); }
      else setTimeout(land, 30);
      return { ...current, [id]: next };
    });
  };
  window.__roomMessages = rooms.one.messages;
  window.__groupMessages = group;
  return {
    agents: { one: { displayName: 'One', state: 'idle', transport: 'local', runner: 'pi' }, two: { displayName: 'Two', state: 'idle', transport: 'local', runner: 'pi' } },
    rooms,
    workspaces: [{ id: 'desk', displayName: '桌子', windows: ['one', 'two'], workDir: '/tmp' }],
    avatars: {}, profile: { name: '你' }, transport: 'ready', projectsReady: true, agentsReady: true,
    approvalStream: 'one',
    group, groupPaging, meetingUpdates: { connection: 0, ids: {} }, meetingRequests: [], meetingRequestsReady: true, orders: [], quotas: {}, sessions: {}, notice: '', setNotice() {},
    readOlder, readOlderGroup, noteKeep() {}, noteKeepGroup() {},
    send: async () => true, sendCommand: async () => ({ ok: false }), listCommands: async () => [],
    loadAttachment: async () => new Blob(), answerApproval() {}, answerMeeting() {}, loadSessions() {}, saveSettings: async () => {}, abort() {},
  };
}`;

const CLIENT_FIXTURE = `const pending = () => new Promise(() => {});
export const createDeviceClient = () => ({ deviceId: 'home', key: (...parts) => parts.join(':'), revision: () => 1, device: () => ({ capabilities: ['attachment-files'], state: 'ready', kind: 'local' }), subscribe: () => () => {}, dispose() {}, api: route => route === '/api/meetings' ? Promise.resolve({ meetings: [] }) : pending(), health: () => Promise.resolve({ capabilities: [], agents: {}, canRestart: false }), fileService: pending, projectService: pending, bridge: { restartBackend: pending } });`;

// 家里群：能翻页 + 能 501 的假 useHomeGroup
const HOME_FIXTURE = `import { useState } from 'react';
const hrow = n => ({ id: 'h' + n, homeMessageId: 'hm' + n, sender: 'mom', displayName: '妈', content: '家里第 ' + n + ' 条占位占位。', time: '2026-01-01T00:00:' + String(n % 60).padStart(2, '0') + '.000Z', timeSource: 'home', system: false, attachments: [] });
export default function useHomeGroup() {
  const [messages, setMessages] = useState(() => Array.from({ length: 20 }, (_, i) => hrow(31 + i)));   // hm31..hm50
  const [paging, setPaging] = useState({ older: 'hm31', reading: false, failed: false, unsupported: false });
  window.__homeOlderCalls = window.__homeOlderCalls || 0;
  window.__resetHome = () => { setMessages(Array.from({ length: 20 }, (_, i) => hrow(31 + i))); setPaging({ older: 'hm31', reading: false, failed: false, unsupported: false }); window.__homeUnsupportedDone = false; };
  const loadOlder = () => {
    if (window.__homeInFlight || window.__homeUnsupportedDone) return;   // 同步闸门 + unsupported 终态（真 homeGroupState 同样不再读）
    window.__homeInFlight = true;
    window.__homeOlderCalls++;
    if (window.__homeUnsupported) { window.__homeUnsupportedDone = true; setPaging(p => ({ ...p, unsupported: true })); setTimeout(() => { window.__homeInFlight = false; }, 50); return; }
    setMessages(cur => [...Array.from({ length: 60 }, (_, i) => hrow(i - 29)), ...cur]);   // hm-29..hm30：一页 60 行，补偿落点远在触发区外
    setPaging({ older: null, reading: false, failed: false, unsupported: false });
    setTimeout(() => { window.__homeInFlight = false; }, 50);   // 真实现等网络回来才放，覆盖同一帧的连发
  };
  window.__homeMessages = messages;
  return { enabled: true, connected: true, name: '家里', members: ['妈'], messages, outbox: [], unread: 0, draft: '', disconnectedAt: null, paging, loadOlder, setDraft() {}, send: () => true, retry: () => true };
}`;

const DRIVER = String.raw`const { app, BrowserWindow } = require('electron'); const fs = require('node:fs');
const dir = process.argv[2];
for (const name of ['home', 'user-data']) fs.mkdirSync(dir + '/' + name, { recursive: true });
app.setPath('home', dir + '/home'); app.setPath('userData', dir + '/user-data');
const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
let win;
const js = source => win.webContents.executeJavaScript(source, true);
const wait = async (source, rounds = 600) => { for (let index = 0; index < rounds; index++) { if (await js(source)) return; await delay(25); }
  const dbg = await js('(function(){const el=document.querySelector(".mobile-messages")||document.querySelector(".home-messages");return JSON.stringify({ calls: window.__readOlderCalls, homeCalls: window.__homeOlderCalls, el: el?.className, top: el?.scrollTop, h: el?.scrollHeight, header: document.querySelector(".mobile-header")?.textContent, edge: document.querySelector(".older-edge")?.textContent || null, rows: document.querySelectorAll("[data-chat-message-id]").length })})()').catch(() => 'dbg-fail');
  throw Error('Timed out: ' + source + ' | ' + dbg); };
const R = { checks: [] }, check = (name, pass, info) => { R.checks.push({ name, pass: !!pass, info }); if (!pass) throw Error(name + ' — ' + JSON.stringify(info)); };
const settle = async () => { await delay(320); await wait('!document.querySelector(".mnav-under")'); };
const log = () => js('document.querySelector(".mobile-messages") || document.querySelector(".home-messages")');
const scrollTop = async px => { await js('(function(){const el=document.querySelector(".mobile-messages")||document.querySelector(".home-messages");const atEdge=' + px + '<=0&&el.scrollTop<=0;el.dispatchEvent(new WheelEvent("wheel",{bubbles:true,cancelable:true,deltaY:' + px + '<=el.scrollTop?-120:120}));if(!atEdge){el.scrollTop=' + px + ';el.dispatchEvent(new Event("scroll"));el.dispatchEvent(new Event("scrollend"));}})()'); await delay(120); };
const enterWindow = async id => { await js('document.querySelector("[data-window=\\"' + id + '\\"]").click()'); await wait('!!document.querySelector(".mobile-messages")'); await settle(); await delay(150); };
const back = async () => { await js('[...document.querySelectorAll(".mobile-header button")].find(b=>/返回/.test(b.getAttribute("aria-label")||"")).click()'); await settle(); };
const reload = async () => { await win.webContents.reload(); await wait('!!document.querySelector(".mobile-windows")'); await delay(200); };   // 另一次打开：模块态（这一次打开里的内存表）清掉，localStorage 留着
const heldCount = () => js('document.querySelector(".home-messages") ? window.__homeMessages.length : document.querySelector("[aria-label=工单群消息]") ? window.__groupMessages.length : window.__roomMessages.length');
const reveal = async id => {
  for (let n = 0; n < 30; n++) {
    if (await js('!!document.querySelector(' + JSON.stringify('[data-chat-message-id="' + id + '"]') + ')')) return;
    await scrollTop(0);
  }
  throw Error('找不到消息 ' + id);
};
const latest = async () => { await js('document.querySelector(".jump-latest-button")?.click()'); await delay(400); };
const rectOf = id => js('(function(){const el=document.querySelector("[data-chat-message-id=\\"' + id + '\\"]");return el?el.getBoundingClientRect().top:null})()');
const edge = () => js('document.querySelector(".older-edge")?.textContent || null');
const badge = () => js('document.querySelector(".jump-latest-badge")?.textContent || null');

app.whenReady().then(async () => { try {
  if (app.getPath('home') !== dir + '/home' || app.getPath('userData') !== dir + '/user-data') throw Error('隔离没生效');
  win = new BrowserWindow({ show: false, width: 390, height: 844, webPreferences: { contextIsolation: true, nodeIntegration: false, sandbox: true, backgroundThrottling: false } });
  win.webContents.on('console-message', event => { if (event.level === 3) R.errors = (R.errors || []).concat(String(event.message).slice(0, 200)); });
  await win.loadFile(dir + '/index.html');
  await wait('!!document.querySelector(".mobile-windows")');

  // —— h：翻到顶读更早 ——
  await enterWindow('one');
  check('初始拿着 200 条', (await heldCount()) === 200, await heldCount());
  check('初开只挂 50 条', await js('document.querySelectorAll("[data-chat-message-id]").length') === 50);
  check('顶上那行还没画', (await edge()) === null, await edge());
  await js('window.__olderHold = true');
  await reveal('m251');
  await scrollTop(0);
  await wait('window.__readOlderCalls.length === 1');
  check('触顶发出一次读更早', true);
  check('正在读时顶上那行出来', (await edge()) === '正在读更早的…', await edge());
  await scrollTop(0); await scrollTop(0);   // 正在读时连触两次
  await delay(200);
  check('三连触顶只发一次', (await js('window.__readOlderCalls.length')) === 1, await js('window.__readOlderCalls.length'));
  // 插入不跳：记住触顶前贴着顶看的那条（m251）的位置
  const before = await rectOf('m251');
  await js('window.__olderLanding.forEach(fn => fn()); window.__olderLanding = []; window.__olderHold = false');
  await wait('window.__roomMessages.length === 400');
  const after = await rectOf('m251');
  check('插进 200 条后正在看的那条位置不动（≤1px）', before != null && after != null && Math.abs(after - before) <= 1, { before, after });
  check('插进来的不算新消息（小圆钮不涨价）', (await badge()) === null, await badge());
  // 再触顶读第二页 ⇒ 到头
  await reveal('m51');
  await scrollTop(0);
  await wait('window.__roomMessages.length === 450');
  check('第二页拼上，共 450 条', true);
  await reveal('m1');
  await wait('document.querySelector(".older-edge")');
  check('到头写「没有更早的了」', (await edge()) === '没有更早的了', await edge());
  await scrollTop(0); await delay(200);
  check('到头以后不再发请求', (await js('window.__readOlderCalls.length')) === 2, await js('window.__readOlderCalls.length'));
  const noOverlap = await js('(function(){const e=document.querySelector(".older-edge").getBoundingClientRect();const first=document.querySelectorAll(".mobile-messages [data-chat-message-id]")[0].getBoundingClientRect();return e.right<=390 && e.bottom<=first.top+0.5})()');
  check('390 宽不超出不叠第一条', noOverlap);

  // —— h 失败态：invalid_before ⇒ 点一下再试，屏上一条不丢 ——
  await js('window.__olderFail = true; window.__resetRoom("one")');
  await back();
  await enterWindow('one');
  await reveal('m251');
  await scrollTop(0);
  await wait('document.querySelector(".older-edge")');
  check('失败写「点一下再试」', ((await edge()) || '').includes('点一下再试'), await edge());
  check('失败时持有消息一条不丢', (await heldCount()) === 200, await heldCount());
  await js('window.__olderFail = false');
  await js('[...document.querySelectorAll(".older-edge button")][0].click()');
  await wait('window.__roomMessages.length === 400');
  check('点了重读那一页读出来', true);
  await reveal('m300');

  // —— i：离开再回来 ——
  // 格一：翻着离开 ⇒ 回来那一条回原位
  await js('(function(){const el=document.querySelector(".mobile-messages");const target=document.querySelector("[data-chat-message-id=\\"m300\\"]");const next=target.getBoundingClientRect().top-el.getBoundingClientRect().top+el.scrollTop-120;el.dispatchEvent(new WheelEvent("wheel",{bubbles:true,cancelable:true,deltaY:next<el.scrollTop?-120:120}));el.scrollTop=next;el.dispatchEvent(new Event("scroll"));el.dispatchEvent(new Event("scrollend"));})()');
  await delay(150);
  const want = await rectOf('m300');
  await back();   // 卸下 ⇒ 记
  const saved = await js('localStorage.getItem("mread:home:one")');
  check('离开时记下了（只有 id/off/bottom）', (() => { const v = JSON.parse(saved); return v && typeof v.off === 'number' && typeof v.id === 'number' && typeof v.bottom === 'boolean' && !JSON.stringify(v).includes('条消息内容'); })(), saved);
  await enterWindow('one');
  const got = await rectOf('m300');
  check('回来那一条回原位（±1px）', want != null && got != null && Math.abs(got - want) <= 1, { want, got });
  check('翻着离开没来新的 ⇒ 回来没有小圆钮（离开前就在锚点下面的不算，C-002 三）', (await badge()) === null, await badge());
  // 格一 b：翻着离开、中间来了 3 条 ⇒ 回来小圆钮 3
  await back();
  await js('window.__push("one", [451, 452, 453].map(n => ({ id: "m" + n, rowId: n, role: "assistant", text: "中段来的第 " + n + " 条。", date: "2026-01-01T00:09:0" + (n % 60) + ".000Z" })))');
  await enterWindow('one');
  check('翻着离开来了 3 条 ⇒ 小圆钮 3', (await badge()) === '3', await badge());
  await latest();
  await js('(function(){const el=document.querySelector(".mobile-messages");el.dispatchEvent(new WheelEvent("wheel",{bubbles:true,cancelable:true,deltaY:120}));el.scrollTop=el.scrollHeight;el.dispatchEvent(new Event("scroll"));el.dispatchEvent(new Event("scrollend"));})()'); await delay(150);
  // 格二：贴底离开、没来新的 ⇒ 回来贴底
  await js('(function(){const el=document.querySelector(".mobile-messages");el.dispatchEvent(new WheelEvent("wheel",{bubbles:true,cancelable:true,deltaY:120}));el.scrollTop=el.scrollHeight;el.dispatchEvent(new Event("scroll"));el.dispatchEvent(new Event("scrollend"));})()'); await delay(150);
  await back(); await enterWindow('one');
  const gap = await js('(function(){const el=document.querySelector(".mobile-messages");return el.scrollHeight-el.scrollTop-el.clientHeight})()');
  check('贴底离开没来新 ⇒ 回来到底（<1px）', gap < 1, gap);
  check('没新消息小圆钮不出来', (await badge()) === null, await badge());
  // 格三：贴底离开、来了 3 条 ⇒ 停在最后看到的那条、小圆钮显 3
  await js('(function(){const el=document.querySelector(".mobile-messages");el.dispatchEvent(new WheelEvent("wheel",{bubbles:true,cancelable:true,deltaY:120}));el.scrollTop=el.scrollHeight;el.dispatchEvent(new Event("scroll"));el.dispatchEvent(new Event("scrollend"));})()'); await delay(150);
  await back();
  await js('window.__push("one", [454, 455, 456].map(n => ({ id: "m" + n, rowId: n, role: "assistant", text: "新的第 " + n + " 条。", date: "2026-01-01T00:10:0" + (n % 60) + ".000Z" })))');
  await enterWindow('one');
  const lastSeen = await rectOf('m453');
  const visible = await js('(function(){const el=document.querySelector(".mobile-messages");const r=document.querySelector("[data-chat-message-id=\\"m453\\"]").getBoundingClientRect();const c=el.getBoundingClientRect();return r.bottom>c.top && r.top<c.bottom})()');
  check('停在最后看到的那条（可见）', lastSeen != null && visible, lastSeen);
  check('小圆钮显 3', (await badge()) === '3', await badge());
  // 记的那条不在拿着的串里 ⇒ 往前读 3 页找不到 ⇒ 去底下（假的这里读到 null 也只有 2 页 ⇒ 读到头去底下）
  await reload();   // 另一次打开再回来（C-003 三：这一次打开里记过的优先于 localStorage，注入模拟「上一回」得先重开）
  await js('localStorage.setItem("mread:home:one", JSON.stringify({ id: 7, off: 100, bottom: false }))');   // id 7 在第二页（1..50）
  await enterWindow('one');
  await wait('window.__roomMessages.length === 450', 800);
  const found = await rectOf('m7');
  check('记的那条往前读两页找回来放回原处', found != null && Math.abs(found - (await js('document.querySelector(".mobile-messages").getBoundingClientRect().top')) - 100) <= 1.5, found);
  await reload();   // 同上：另一次打开
  await js('localStorage.setItem("mread:home:one", JSON.stringify({ id: 9999, off: 100, bottom: false }))');   // 不存在的 ⇒ 读到头去底下
  await js('window.__readOlderCalls.length = 0');
  await enterWindow('one');
  await wait('window.__roomMessages.length === 450', 800); await delay(200);
  const gap2 = await js('(function(){const el=document.querySelector(".mobile-messages");return el.scrollHeight-el.scrollTop-el.clientHeight})()');
  check('读满还找不到 ⇒ 去底下', gap2 < 1, gap2);
  check('找锚点只发到头为止（2 页各一次）', (await js('window.__readOlderCalls.length')) === 2, await js('window.__readOlderCalls.length'));

  // —— under：A 翻着，通知跳 B ⇒ 垫底那层 A 不读不写 ——
  await reveal('m320');
  await js('(function(){const el=document.querySelector(".mobile-messages");const target=document.querySelector("[data-chat-message-id=\\"m320\\"]");const next=target.getBoundingClientRect().top-el.getBoundingClientRect().top+el.scrollTop-140;el.dispatchEvent(new WheelEvent("wheel",{bubbles:true,cancelable:true,deltaY:next<el.scrollTop?-120:120}));el.scrollTop=next;el.dispatchEvent(new Event("scroll"));el.dispatchEvent(new Event("scrollend"));})()');
  await delay(150);
  await back();                                   // 真离开一次 ⇒ 记下真位置
  const savedA = await js('localStorage.getItem("mread:home:one")');
  check('under 预备：A 的真位置记下了', (() => { const v = JSON.parse(savedA); return v && v.bottom === false; })(), savedA);
  await enterWindow('one');                       // 回来（放回原位）
  await js('window.__rememberWrites = []; window.__rememberSetItem = Storage.prototype.setItem; Storage.prototype.setItem = function(key,value) { if (key === "mread:home:one") window.__rememberWrites.push(value); return window.__rememberSetItem.call(this,key,value); }; true');
  await js('window.location.hash = "#window=two"');   // 通知跳 B：转场里 A 作为垫底那层临时多挂一份
  await wait('(document.querySelector(".mobile-header")?.textContent||"").includes("Two")'); await settle(); await delay(300);
  const savedA2 = await js('localStorage.getItem("mread:home:one")');
  const writes = await js('window.__rememberWrites');
  check('under 那层不读不写（A 的记录没被垫底那份改掉）', savedA2 === savedA, { savedA, savedA2 });
  check('切窗只有活动页离开的一次写入', writes.length === 1 && writes[0] === savedA, writes);
  await js('Storage.prototype.setItem = window.__rememberSetItem; true');
  await back();

  // —— localStorage 存取抛错 ⇒ 照样能用（只记在这次打开里，内存表接住）——
  await js('window.__getItem = Storage.prototype.getItem; window.__setItem = Storage.prototype.setItem; Storage.prototype.getItem = () => { throw new Error("denied") }; Storage.prototype.setItem = () => { throw new Error("denied") }; true');
  await enterWindow('one');
  await js('(function(){const el=document.querySelector(".mobile-messages");const target=document.querySelector("[data-chat-message-id=\\"m322\\"]");const next=target.getBoundingClientRect().top-el.getBoundingClientRect().top+el.scrollTop-135;el.dispatchEvent(new WheelEvent("wheel",{bubbles:true,cancelable:true,deltaY:next<el.scrollTop?-120:120}));el.scrollTop=next;el.dispatchEvent(new Event("scroll"));el.dispatchEvent(new Event("scrollend"));})()');
  await delay(150);
  const bwant = await rectOf('m322');
  await back(); await enterWindow('one');
  const bgot = await rectOf('m322');
  check('localStorage 抛错 ⇒ 照样记在这次打开里、回来放回原位（±1px）', bwant != null && bgot != null && Math.abs(bgot - bwant) <= 1, { bwant, bgot });
  await js('Storage.prototype.getItem = window.__getItem; Storage.prototype.setItem = window.__setItem; true');
  await back();

  // —— 工单群：真排版翻到顶读更早、插进来位置不跳、小圆钮不涨 ——
  await js('[...document.querySelectorAll(".mobile-nav button")].find(b=>b.textContent==="group").click()'); await delay(150);
  await js('[...document.querySelectorAll(".mobile-group-row")].find(b=>b.textContent.includes("工单群")).click()');
  await wait('!!document.querySelector(".mobile-messages")'); await settle(); await delay(150);
  check('进工单群拿着 150 条', (await heldCount()) === 150, await heldCount());
  await js('window.__olderHold = true');
  await reveal('g301');
  await scrollTop(0);
  check('工单群触顶正在读', (await edge()) === '正在读更早的…', await edge());
  const gb = await rectOf('g301');
  await js('(window.__olderLanding||[]).forEach(fn => fn()); window.__olderLanding = []; window.__olderHold = false');
  await wait('window.__groupMessages.length === 350');
  const ga = await rectOf('g301');
  check('工单群插进 200 条位置不动（≤1px）', gb != null && ga != null && Math.abs(ga - gb) <= 1, { gb, ga });
  check('工单群插进来的不算新消息（小圆钮不涨）', (await badge()) === null, await badge());
  await reveal('g101');
  check('工单群到头写「没有更早的了」', (await edge()) === '没有更早的了', await edge());
  await back();

  // —— 家里群：h 翻到顶读更早 + 501 + i 放回原位 ——
  await js('[...document.querySelectorAll(".mobile-nav button")].find(b=>b.textContent==="group").click()'); await delay(150);
  await js('[...document.querySelectorAll(".mobile-group-row")].find(b=>b.textContent.includes("家里")).click()');
  await wait('!!document.querySelector(".home-messages")'); await settle(); await delay(150);
  check('进家里群', (await heldCount()) === 20, await heldCount());
  await scrollTop(0);
  await wait('window.__homeMessages.length === 80');
  await reveal('h-29');
  check('家里群触顶读更早拼上', (await js('window.__homeOlderCalls')) === 1, await js('window.__homeOlderCalls'));
  check('家里群到头写「没有更早的了」', (await edge()) === '没有更早的了', await edge());
  // 501：重置回 20 条，口子坏掉 ⇒ 「这里读不到更早的」、不再读
  await js('window.__resetHome(); window.__homeUnsupported = true; window.__homeOlderCalls = 0');
  await wait('document.querySelectorAll("[data-chat-message-id]").length === 20');
  await scrollTop(0); await delay(200);
  check('家里群 501 ⇒ 「这里读不到更早的」', (await edge()) === '这里读不到更早的', await edge());
  check('家里群 501 持有消息一条不丢', (await heldCount()) === 20, await heldCount());
  await scrollTop(0); await delay(200);
  check('501 以后不再读', (await js('window.__homeOlderCalls')) === 1, await js('window.__homeOlderCalls'));
  await js('window.__homeUnsupported = false; window.__resetHome()');   // 复位给 i 那格
  await wait('document.querySelectorAll("[data-chat-message-id]").length === 20');
  // i：家里群翻着离开 ⇒ 回来放回原位
  await js('(function(){const el=document.querySelector(".home-messages");const target=document.querySelector("[data-chat-message-id=\\"h35\\"]");const next=target.getBoundingClientRect().top-el.getBoundingClientRect().top+el.scrollTop-130;el.dispatchEvent(new WheelEvent("wheel",{bubbles:true,cancelable:true,deltaY:next<el.scrollTop?-120:120}));el.scrollTop=next;el.dispatchEvent(new Event("scroll"));el.dispatchEvent(new Event("scrollend"));})()');
  await delay(150);
  const hwant = await rectOf('h35');
  await back();
  const hsaved = await js('localStorage.getItem("mread:home:home")');
  check('家里群离开记下 homeMessageId（字符串身份）', (() => { const v = JSON.parse(hsaved); return v && typeof v.id === 'string' && v.id.startsWith('hm') && typeof v.off === 'number'; })(), hsaved);
  await js('[...document.querySelectorAll(".mobile-group-row")].find(b=>b.textContent.includes("家里")).click()');
  await wait('!!document.querySelector(".home-messages")'); await settle(); await delay(150);
  const hgot = await rectOf('h35');
  check('家里群回来放回原位（±1px）', hwant != null && hgot != null && Math.abs(hgot - hwant) <= 1, { hwant, hgot });

  // localStorage 总检：所有 mread:* 没有正文
  const clean = await js('(function(){return Object.keys(localStorage).filter(k=>k.startsWith("mread:")).every(k=>{const v=localStorage.getItem(k);return !v.includes("占位") && !v.includes("家里第") && !v.includes("新的第")})})()');
  check('localStorage 里没有正文', clean);

  R.pass = true; fs.writeFileSync(dir + '/result.json', JSON.stringify(R)); app.exit(0);
} catch (error) { R.error = String(error && error.stack || error); fs.writeFileSync(dir + '/result.json', JSON.stringify(R)); app.exit(1); } });`;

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
  writeFileSync(path.join(dir, 'index.html'), '<!doctype html><meta name="viewport" content="width=device-width,initial-scale=1"><link rel="stylesheet" href="./app.css"><div id="root"></div><script type="module" src="./app.js"></script>');
  writeFileSync(path.join(dir, 'driver.cjs'), DRIVER);
}

test('手机读更早 + 记位置：触顶读页、插入不跳、失败重试、离开回来三格、under 不读写、家里群（真 MobileApp 真排版）', { timeout: 240000 }, async t => {
  const dir = mkdtempSync(path.join(tmpdir(), 'mread-'));
  try {
    await buildBundle(dir);
    const result = spawnSync(testElectron(), [path.join(dir, 'driver.cjs'), dir], { encoding: 'utf8', timeout: 180000 });
    let r;
    try { r = JSON.parse(readFileSync(path.join(dir, 'result.json'), 'utf8')); }
    catch { throw Error('没写出 result.json：' + (result.stderr || '').slice(-1500)); }
    if (!r.pass) throw Error('断言失败：' + r.error + '\n过了的：' + (r.checks || []).filter(c => c.pass).map(c => c.name).join('；'));
    if (r.errors?.length) throw Error('控制台报错：' + r.errors.join(' | '));
    t.diagnostic('过了 ' + r.checks.length + ' 条：' + r.checks.map(c => c.name).join('；'));
  } finally { if (!process.env.KEEP_DIR) rmSync(dir, { recursive: true, force: true }); }
});
