import { testElectron } from './test-electron.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { copyFileSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';

const require = createRequire(import.meta.url), { build } = require('esbuild');
const renderer = fileURLToPath(new URL('..', import.meta.url));

// 三处聊天（单聊 / 工单群 / 家里群）的真组件 + 真 CSS，在真 Electron 排版里验滚动跟随。
// 截图类断言不在这份；这里验滚动行为（验收第 2、3、4、5 条 + 减少动态 + 按钮不挡输入）。
const ENTRY = `import React, { useEffect, useReducer } from 'react';
import { createRoot } from 'react-dom/client';
import { flushSync } from 'react-dom';
import MobileConversation from './mobile/MobileConversation.jsx';
import { MobileCrewGroup, MobileHomeGroup } from './mobile/MobileGroups.jsx';
import HomeGroup from './src/HomeGroup.jsx';
import './src/theme.css';
import './src/typography.css';
import './src/conversation.css';
import './src/image-viewer.css';
import './src/files.css';
import './src/approval.css';
import './src/home-group.css';
import './mobile/mobile.css';
import './mobile/mobile-conversation.css';
import './mobile/mobile-groups.css';
import './mobile/page-transition.css';

const subs = new Set();
const emit = () => subs.forEach(fn => fn());
const base = count => Array.from({ length: count }, (_, index) => ({ id: 'm' + index, role: index % 4 === 3 ? 'user' : 'assistant', text: '第 ' + (index + 1) + ' 条消息，内容不长。', date: '2026-01-01T00:00:' + String(index).padStart(2, '0') + '.000Z' }));
const state = { messages: base(40), draft: '', sendFails: false, attempts: 0, group: base(30), crewDraft: '', crewFail: false, crewEchoEarly: false, home: base(30).map(message => ({ id: message.id, content: message.text, displayName: '家里鼠', sender: '家里鼠', system: false, attachments: [], time: message.date })), homeOut: [], homeDraft: '', homeFail: false, homeAttempts: 0 };
state.attachments = [];
const sceneName = location.hash.slice(1);
let releasePicture;
const pictureReady = new Promise(resolve => { releasePicture = resolve; });
const loadSizedPicture = async () => {
  window.__pictureReads++;
  await pictureReady;
  return (await fetch('./photo.png')).blob();
};
if (sceneName === 'sized') {
  window.__pictureReads = 0;
  window.__releasePicture = releasePicture;
  state.messages[8].attachments = [{ name: 'photo.png', type: 'image/png', size: 100, path: '/photo.png', width: 1254, height: 1254 }];
}
window.__conv = {
  push: list => { state.messages = state.messages.concat(list); emit(); },
  growInCommit: more => flushSync(() => window.__conv.growLast(more)),
  growLast: more => { state.messages = state.messages.map((message, index, all) => index === all.length - 1 ? { ...message, text: message.text + more } : message); emit(); },
  growTurn: (id, item) => { state.messages = state.messages.map(message => message.id === id ? { ...message, turn: { ...message.turn, items: message.turn.items.concat(item) } } : message); emit(); },
  setDraft: value => { state.draft = value; emit(); },
  fail: value => { state.sendFails = value; },
  attach: count => { state.attachments = Array.from({ length: count }, (_, i) => ({ id: i, name: '草稿-' + i + '.txt', type: 'text/plain', size: 12 })); emit(); },
};
window.__crew = { push: list => { state.group = state.group.concat(list); emit(); }, setDraft: value => { state.crewDraft = value; emit(); }, fail: value => { state.crewFail = value; }, echoEarly: value => { state.crewEchoEarly = value; } };
window.__home = {
  push: list => { state.home = state.home.concat(list); emit(); },
  setDraft: value => { state.homeDraft = value; emit(); },
  fail: value => { state.homeFail = value; },
  echo: () => { const row = state.homeOut[0]; if (!row) return; state.homeOut = []; state.home = state.home.concat({ id: 'srv-' + row.clientMessageId, clientMessageId: row.clientMessageId, content: row.content, displayName: '你', sender: '你', system: false, attachments: [], time: row.time }); emit(); },
};

const client = { deviceId: 'home', revision: () => 1, key: (...parts) => parts.join(':') };
const crewFor = () => ({ agents: { one: { displayName: 'One', state: 'idle' } }, rooms: { one: { messages: state.messages, disconnected: false, approvalsReady: true } }, avatars: { one: './photo.png' }, profile: { name: '你', avatar: './photo.png' }, transport: 'ready', approvalStream: 'one',
  loadAttachment: sceneName === 'sized' ? loadSizedPicture : async () => { await new Promise(resolve => setTimeout(resolve, 300)); return await (await fetch('./photo.png')).blob(); }, answerApproval() {} });
// 单聊发送照 crew.send 的真样子：先插乐观行（带 clientMessageId），成功后换成真行（新 id、同 clientMessageId、清草稿），被拒就翻 sendFailed、草稿留下
const convSend = () => {
  const text = state.draft, cid = 'att' + (++state.attempts);
  state.messages = state.messages.concat({ id: cid, role: 'user', name: 'You', text, optimistic: true, clientMessageId: cid, date: '2026-01-01T00:02:0' + Math.min(state.attempts, 9) + '.000Z', attachments: [] });
  emit();
  return new Promise(resolve => setTimeout(() => {
    if (state.sendFails) {
      state.messages = state.messages.map(message => message.clientMessageId === cid ? { ...message, optimistic: false, localOnly: true, sendFailed: 'boom' } : message);
      emit(); resolve(false);
    } else {
      state.messages = state.messages.map(message => message.clientMessageId === cid ? { ...message, id: 'srv-' + cid, optimistic: false } : message);
      state.draft = ''; emit(); resolve(true);
    }
  }, 120));
};
// 工单群发送没有乐观行：回声（服务端落库的行）可能在返回之前或之后到
const crewSend = () => new Promise(resolve => setTimeout(() => {
  if (state.crewFail) { resolve(false); return; }
  const echo = { id: 'ce' + (++state.attempts), role: 'user', text: state.crewDraft, date: '2026-01-01T00:04:0' + Math.min(state.attempts, 9) + '.000Z' };
  if (state.crewEchoEarly) { state.group = state.group.concat(echo); emit(); }
  const draft = state.crewDraft; state.crewDraft = ''; emit();
  resolve(true);
  if (!state.crewEchoEarly) setTimeout(() => { state.group = state.group.concat(echo); emit(); }, 80);
}, 60));
const groupFixture = () => ({ enabled: true, connected: true, name: '家里的群', members: ['家里鼠'], messages: state.home, outbox: state.homeOut, draft: state.homeDraft, unread: 0, retry() {},
  setDraft: value => { state.homeDraft = value; emit(); },
  send: () => {
    if (state.homeFail || !state.homeDraft.trim()) return false;
    const cid = 'hc' + (++state.homeAttempts);
    state.homeOut = state.homeOut.concat({ id: cid, clientMessageId: cid, content: state.homeDraft, displayName: '你', sender: '你', system: false, attachments: [], time: '2026-01-01T19:10:0' + Math.min(state.homeAttempts, 9) + '.000Z', delivery: 'sending' });
    state.homeDraft = ''; emit(); return true;
  } });

function Host() {
  const [, force] = useReducer(value => value + 1, 0);
  useEffect(() => { const fn = () => force(); subs.add(fn); return () => subs.delete(fn); }, []);
  const scene = location.hash.slice(1) || 'conv';
  return <main className="mobile-shell">{scene === 'crew'
    ? <MobileCrewGroup crew={{ ...crewFor(), group: state.group, meetingRequests: [], meetingRequestsReady: true, agentsReady: true }} client={client} connected draft={state.crewDraft} onChange={value => window.__crew.setDraft(value)} onSend={crewSend} pending={false} attachments={[]} onAddFiles={() => {}} onRemoveAttachment={() => {}} />
    : scene === 'home'
      ? <MobileHomeGroup group={groupFixture()} client={client} />
      : scene === 'home-desk'
        ? <HomeGroup group={groupFixture()} client={client} active={false} />
        : <MobileConversation crew={crewFor()} client={client} selected="one" connected draft={state.draft} onChange={value => window.__conv.setDraft(value)} pending={false} attachments={state.attachments} onAddFiles={() => {}} onRemoveAttachment={id => { state.attachments = state.attachments.filter(item => item.id !== id); emit(); }} onSend={convSend} />}</main>;
}
createRoot(document.getElementById('app')).render(<Host />);`;

const DRIVER = String.raw`const { app, BrowserWindow } = require('electron'); const fs = require('node:fs');
const dir = process.argv[2], scene = process.argv[3], samples = process.argv[4];
for (const name of ['home', 'user-data']) fs.mkdirSync(dir + '/' + name, { recursive: true });
app.setPath('home', dir + '/home'); app.setPath('userData', dir + '/user-data');
const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
let win;
const js = source => win.webContents.executeJavaScript(source, true);
const wait = async (source, rounds = 400) => { for (let index = 0; index < rounds; index++) { if (await js(source)) return; await delay(25); } throw Error('Timed out: ' + source); };
const dist = () => js('(()=>{const n=document.querySelector(".mobile-messages,.home-messages");return n.scrollHeight-n.scrollTop-n.clientHeight})()');
const scrollUp = px => js('(()=>{const n=document.querySelector(".mobile-messages,.home-messages");n.dispatchEvent(new WheelEvent("wheel",{bubbles:true,cancelable:true,deltaY:-120}));n.scrollTop=n.scrollHeight-n.clientHeight-'+px+';n.dispatchEvent(new Event("scroll"));n.dispatchEvent(new Event("scrollend"));})()').then(() => delay(120));
const buttonOut = () => js('!!document.querySelector(".jump-latest-button")');
const badge = () => js('document.querySelector(".jump-latest-badge")?.textContent||""');
const clickAt = async point => { win.webContents.sendInputEvent({ type: 'mouseDown', x: Math.round(point.x), y: Math.round(point.y), button: 'left', clickCount: 1 }); win.webContents.sendInputEvent({ type: 'mouseUp', x: Math.round(point.x), y: Math.round(point.y), button: 'left', clickCount: 1 }); await delay(60); };
const clickButton = async () => { const rect = await js('document.querySelector(".jump-latest-button").getBoundingClientRect().toJSON()'); await clickAt({ x: rect.x + rect.width / 2, y: rect.y + rect.height / 2 }); };
const toBottom = () => js('(()=>{const n=document.querySelector(".mobile-messages,.home-messages");n.dispatchEvent(new WheelEvent("wheel",{bubbles:true,cancelable:true,deltaY:120}));n.scrollTop=n.scrollHeight;n.dispatchEvent(new Event("scroll"));n.dispatchEvent(new Event("scrollend"));})()').then(() => delay(150));

app.whenReady().then(async () => { try {
  if (app.getPath('home') !== dir + '/home' || app.getPath('userData') !== dir + '/user-data') throw Error('Electron home/userData 隔离没生效');
  win = new BrowserWindow({ show: false, width: 390, height: 844, webPreferences: { contextIsolation: true, nodeIntegration: false, sandbox: true, backgroundThrottling: false } });
  await win.loadFile(dir + '/index.html', { hash: scene });
  win.setContentSize(390, 844);
  for (let index = 0; index < 80; index++) { if (await js('window.innerWidth') === 390) break; await delay(50); }
  if (await js('window.innerWidth') !== 390) throw Error('viewport not 390');
  const R = { checks: [] }, check = (name, pass, info) => { R.checks.push({ name, pass: !!pass, info }); if (!pass) throw Error(name + ' — ' + JSON.stringify(info)); };
  const capture = async name => {
    if (!samples) return;
    await js('document.fonts.ready');
    win.webContents.invalidate(); await delay(100);
    fs.writeFileSync(require('node:path').join(samples, name + '.png'), (await win.webContents.capturePage()).toPNG());
  };

  if (scene === 'conv') {
    await wait('document.querySelectorAll(".chat-message").length===40');
    await wait('(async()=>true)()');
    check('停在底下进场贴底', await dist() < 1, await dist());
    await js('(()=>{const n=document.querySelector(".mobile-messages");n.dispatchEvent(new WheelEvent("wheel",{bubbles:true,cancelable:true,deltaY:-20}));n.scrollTop-=20;window.__conv.growLast(" 附加字");})()');
    await wait('!!document.querySelector(".jump-latest-button")');
    const readingTop = await js('document.querySelector(".mobile-messages").scrollTop');
    for (let i = 0; i < 5; i++) await js('window.__conv.growLast(" 继续出字")');
    await wait('document.querySelector(".chat-message:last-of-type").textContent.includes("继续出字")');
    check('近底慢翻遇流式追加仍留在原来位置', (await dist()) > 1 && (await js('document.querySelector(".mobile-messages").scrollTop')) === readingTop);
    await toBottom(); await wait('!document.querySelector(".jump-latest-button")');
    // a：离开底部出钮、数新消息、流式变长不数、点了回到底清零
    await scrollUp(300); await wait('!!document.querySelector(".jump-latest-button")');
    check('离开底部钮出现且无数字', (await badge()) === '');
    const pinned = await js('document.querySelector(".mobile-messages").scrollTop');
    await js('window.__conv.push([{id:"n1",role:"assistant",text:"新的一",date:"2026-01-01T00:01:01.000Z"},{id:"n2",role:"assistant",text:"新的二",date:"2026-01-01T00:01:02.000Z"},{id:"n3",role:"assistant",text:"新的三",date:"2026-01-01T00:01:03.000Z"}])');
    await wait('document.querySelector(".jump-latest-badge")?.textContent==="3"');
    check('来 3 条钮上 3、scrollTop 没变', (await js('document.querySelector(".mobile-messages").scrollTop')) === pinned);
    for (let i = 0; i < 5; i++) await js('window.__conv.growLast(" 变长")');
    await delay(120);
    check('流式变长不复数', (await badge()) === '3');
    await clickButton();
    await wait('(()=>{const n=document.querySelector(".mobile-messages");return n.scrollHeight-n.scrollTop-n.clientHeight<1})()', 200);
    check('点钮回到底、钮消失', !(await buttonOut()));
    await js('window.__conv.push([{id:"n4",role:"assistant",text:"再来一",date:"2026-01-01T00:01:04.000Z"}])');
    await wait('(()=>{const n=document.querySelector(".mobile-messages");return n.scrollHeight-n.scrollTop-n.clientHeight<1})()');
    check('在底时新消息自动跟', true);
    await js('window.__conv.attach(1)');
    await wait('document.querySelectorAll(".mobile-private-attachments .attachment-card").length===1');
    await wait('(()=>{const n=document.querySelector(".mobile-messages");return n.scrollHeight-n.scrollTop-n.clientHeight<1})()');
    check('贴底时最后一条在附件上方，附件在输入框上方', await js('(()=>{const list=document.querySelector(".mobile-private-attachments .attachment-list");return document.querySelector(".chat-message:last-of-type").getBoundingClientRect().bottom<=list.getBoundingClientRect().top&&list.getBoundingClientRect().bottom<=document.querySelector(".mobile-input-frame").getBoundingClientRect().top})()'));
    await capture('mobile-single-attachment-at-bottom');
    await js('(()=>{const n=document.querySelector(".mobile-messages"),list=document.querySelector(".mobile-private-attachments .attachment-list");list.dispatchEvent(new TouchEvent("touchstart",{bubbles:true}));n.scrollTop=n.scrollHeight-n.clientHeight-300;n.dispatchEvent(new Event("scroll"));list.dispatchEvent(new TouchEvent("touchend",{bubbles:true}));n.dispatchEvent(new Event("scrollend"));})()'); await delay(120);
    check('贴底时按着附件往上滑，也算在翻旧消息', await buttonOut());
    await clickButton();
    await wait('!document.querySelector(".jump-latest-button")');
    await scrollUp(300); await wait('!!document.querySelector(".jump-latest-button")');
    const beforeAttachments = await js('document.querySelector(".mobile-messages").scrollTop');
    await js('window.__conv.attach(2)');
    await wait('document.querySelectorAll(".mobile-private-attachments .attachment-card").length===2');
    check('上翻时加附件不拉走阅读位置', (await js('document.querySelector(".mobile-messages").scrollTop')) === beforeAttachments);
    const attachmentBounds = await js('(()=>{const rect=selector=>{const {top,bottom}=document.querySelector(selector).getBoundingClientRect();return {top,bottom}};return {bounds:rect(".mobile-messages"),button:rect(".jump-latest-button"),list:rect(".mobile-private-attachments .attachment-list")}})()');
    const attachmentTolerance = process.platform === 'win32' ? await js('1 / window.devicePixelRatio') : 0;
    check('上翻时按钮和附件仍在消息视口里、互不遮挡', attachmentBounds.button.top + attachmentTolerance >= attachmentBounds.bounds.top && attachmentBounds.button.bottom <= attachmentBounds.list.top + attachmentTolerance && attachmentBounds.list.bottom <= attachmentBounds.bounds.bottom + attachmentTolerance, { ...attachmentBounds, tolerance: attachmentTolerance });
    await capture('mobile-attachments-and-jump');
    await clickButton();
    await wait('!document.querySelector(".jump-latest-button")');
    const remove = await js('(()=>{const r=document.querySelector(".mobile-private-attachments .remove-attachment").getBoundingClientRect();return {x:r.left+r.width/2,y:r.top+r.height/2}})()');
    await clickAt(remove);
    await wait('document.querySelectorAll(".mobile-private-attachments .attachment-card").length===1');
    await js('window.__conv.attach(0)');
    await wait('!document.querySelector(".mobile-private-attachments .attachment-list")');
    await scrollUp(300); await wait('!!document.querySelector(".jump-latest-button")');
    await js('window.__conv.push([{id:"n5",role:"assistant",text:"又一",date:"2026-01-01T00:01:05.000Z"},{id:"n6",role:"assistant",text:"又二",date:"2026-01-01T00:01:06.000Z"}])');
    await wait('document.querySelector(".jump-latest-badge")?.textContent==="2"');
    await toBottom(); await delay(200);
    check('自己滑回底下条数清零、钮消失', !(await buttonOut()));
    await scrollUp(300); await wait('!!document.querySelector(".jump-latest-button")');
    const crossed = await js('(()=>{const n=document.querySelector(".mobile-messages");const oldEnd=n.scrollHeight-n.clientHeight;n.dispatchEvent(new WheelEvent("wheel",{bubbles:true,cancelable:true,deltaY:120}));n.scrollTop=oldEnd;const landed=n.scrollTop;window.__conv.growInCommit(" 继续出字".repeat(120));n.dispatchEvent(new Event("scrollend"));return {oldEnd,landed,end:n.scrollHeight-n.clientHeight};})()');
    check('到旧底的同一拍确有内容增长', Math.abs(crossed.landed - crossed.oldEnd) <= 1 && crossed.end > crossed.oldEnd, crossed);
    await wait('!document.querySelector(".jump-latest-button")');
    check('手机自己到旧底与流式增长同拍时继续贴底', await dist() < 1 && !(await badge()), { crossed, dist: await dist() });
    // R2-B1：同一轮回复继续输出被 messageTimeline 拆成展示段（原id:timeline:N），不按新消息数
    await js('window.__conv.push([{id:"t1",role:"assistant",text:"",date:"2026-01-01T00:05:05.000Z",turn:{startedAt:"2026-01-01T00:05:05.000Z",items:[{type:"flow",ts:"2026-01-01T00:05:10.000Z",text:"前半截"}]}},{id:"u1",role:"user",name:"You",text:"插一句",clientMessageId:"phone-2",date:"2026-01-01T00:05:15.000Z"}])');
    await wait('(()=>{const n=document.querySelector(".mobile-messages");return n.scrollHeight-n.scrollTop-n.clientHeight<1})()');
    await scrollUp(300); await wait('!!document.querySelector(".jump-latest-button")');
    check('回复和插话都见过、badge 空', (await badge()) === '');
    const segTop = await js('document.querySelector(".mobile-messages").scrollTop');
    await js('window.__conv.growTurn("t1", {type:"flow",ts:"2026-01-01T00:05:20.000Z",text:"后半截"})');
    await delay(250);
    check('同一轮继续输出拆成段，计数不变、不拽', (await badge()) === '' && (await js('document.querySelector(".mobile-messages").scrollTop')) === segTop, { badge: await badge(), top: await js('document.querySelector(".mobile-messages").scrollTop'), segTop });
    await js('window.__conv.push([{id:"u2",role:"user",name:"You",text:"再插一句",clientMessageId:"phone-3",date:"2026-01-01T00:05:21.000Z"}])');
    await wait('document.querySelector(".jump-latest-badge")?.textContent==="1"');
    check('真新增一条插话只 +1（旧回复新分出的段不一起算）', true);
    await clickButton();
    await wait('(()=>{const n=document.querySelector(".mobile-messages");return n.scrollHeight-n.scrollTop-n.clientHeight<1})()', 200);
    // B1：她从别的设备发的（role:user、本机没见过的 clientMessageId）照数新消息，不拽画面
    await scrollUp(300); await wait('!!document.querySelector(".jump-latest-button")');
    const remoteTop = await js('document.querySelector(".mobile-messages").scrollTop');
    await js('window.__conv.push([{id:"r1",role:"user",name:"You",text:"我从手机上发的",clientMessageId:"phone-1",date:"2026-01-01T00:01:30.000Z"}])');
    await wait('document.querySelector(".jump-latest-badge")?.textContent==="1"');
    check('她从别的设备发的 +1、不拽', (await js('document.querySelector(".mobile-messages").scrollTop')) === remoteTop);
    // b：翻着时自己发一句，发送成功（onSend 回 true）回到底；自己那两条（乐观行/真行）都不算新消息
    await js('window.__conv.setDraft("在呢")'); await delay(60);
    await js('document.querySelector(".mobile-send").click()');
    await wait('(()=>{const n=document.querySelector(".mobile-messages");return n.scrollHeight-n.scrollTop-n.clientHeight<1})()', 200);
    await wait('[...document.querySelectorAll(".chat-message")].some(m=>m.textContent.includes("在呢"))');
    check('自己发一句回到底、看到自己那条', await dist() < 1);
    check('自己的乐观行/真行都没进计数', (await badge()) === '');
    // B2：发送被拒不动画面；之后用户自己删空失败草稿也不动（草稿清空≠发送成功）
    await scrollUp(300); await wait('!!document.querySelector(".jump-latest-button")');
    const before = await js('document.querySelector(".mobile-messages").scrollTop');
    await js('window.__conv.setDraft("再试");window.__conv.fail(true)'); await delay(60);
    await js('document.querySelector(".mobile-send").click()'); await delay(500);
    check('发送被拒画面不动、草稿还在', (await js('document.querySelector(".mobile-messages").scrollTop')) === before && (await js('document.querySelector(".mobile-composer textarea").value')) === '再试');
    check('失败那条（带 sendFailed）也没进计数', !(await badge()));
    await js('window.__conv.setDraft("")'); await delay(300);
    check('失败后删空草稿仍不拽回', (await js('document.querySelector(".mobile-messages").scrollTop')) === before);
    await js('window.__conv.fail(false)');
    // g：停在底下图片加载完仍贴底；翻着时看的那条不跳
    await toBottom(); await delay(150);
    await js('window.__conv.push([{id:"img1",role:"assistant",text:"看图",date:"2026-01-01T00:03:00.000Z",attachments:[{name:"photo.png",type:"image/png",size:100,path:"/photo.png"}]}])');
    await wait('[...document.querySelectorAll(".attachment-image img")].some(i=>i.complete&&i.naturalWidth>0)', 400);
    await delay(120);
    check('停在底下图片加载完仍贴底', await dist() < 1, await dist());
    await js('(()=>{const n=document.querySelector(".mobile-messages");const t=[...document.querySelectorAll(".chat-message")][9];n.dispatchEvent(new WheelEvent("wheel",{bubbles:true,cancelable:true,deltaY:-120}));n.scrollTop=t.getBoundingClientRect().top-n.getBoundingClientRect().top+n.scrollTop-40;n.dispatchEvent(new Event("scroll"));n.dispatchEvent(new Event("scrollend"));})()'); await delay(120);
    const watched = await js('document.querySelectorAll(".chat-message")[9].getBoundingClientRect().top');
    await js('window.__conv.push([{id:"img2",role:"assistant",text:"再看",date:"2026-01-01T00:03:30.000Z",attachments:[{name:"photo.png",type:"image/png",size:100,path:"/photo.png"}]}])');
    await wait('[...document.querySelectorAll(".attachment-image img")].filter(i=>i.complete&&i.naturalWidth>0).length>=2', 400);
    await delay(120);
    const after = await js('document.querySelectorAll(".chat-message")[9].getBoundingClientRect().top');
    check('翻着时图片在下方撑高、看的那条不跳', Math.abs(after - watched) <= 1, { watched, after });
    // j：可见区变矮守住底；翻着时不拽；输入框长高守住底
    await clickButton().catch(() => {}); await toBottom(); await delay(150);
    win.setContentSize(390, 500); await delay(400);
    check('可见区变矮仍贴底', await dist() < 1, await dist());
    win.setContentSize(390, 844); await delay(400);
    check('跟随时键盘收起造成 scrollTop 变小不打断贴底', await dist() < 1 && !(await buttonOut()), await dist());
    win.setContentSize(390, 500); await delay(400);
    await scrollUp(500); const heldTop = await js('document.querySelector(".mobile-messages").scrollTop');
    win.setContentSize(390, 844); await delay(400);
    check('翻着时可见区变回不拽不动', Math.abs((await js('document.querySelector(".mobile-messages").scrollTop')) - heldTop) <= 1 && (await buttonOut()), { heldTop, now: await js('document.querySelector(".mobile-messages").scrollTop'), dist: await dist() });
    await toBottom(); await wait('!document.querySelector(".jump-latest-button")');
    await js('window.__conv.setDraft("一\\n二\\n三\\n四\\n五\\n六")'); await delay(400);
    check('输入框长高仍贴底', await dist() < 1, await dist());
    await js('window.__conv.setDraft("")');
    // 减少动态：点钮一帧到底
    await win.webContents.debugger.attach('1.3'); await win.webContents.debugger.sendCommand('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value: 'reduce' }] });
    await wait('(()=>{const n=document.querySelector(".mobile-messages");return !document.querySelector(".mobile-composer textarea").value && n.scrollHeight-n.clientHeight-n.scrollTop<1})()');
    await js('new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve)))');
    await scrollUp(300); await wait('!!document.querySelector(".jump-latest-button")');
    await clickButton(); await delay(80);
    check('减少动态一帧之内到底', await dist() < 1, await dist());
    await win.webContents.debugger.sendCommand('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value: '' }] }); win.webContents.debugger.detach();
    await js('window.__conv.push([{id:"long1",role:"assistant",text:"这是一条足够长的回复。往上翻到这段时，右下方按钮只在阅读旧消息的时候才会出现。".repeat(20),date:"2026-01-01T00:09:00.000Z"}])');
    await toBottom(); await wait('!document.querySelector(".jump-latest-button")');
    const viewportHeight = await js('document.querySelector(".mobile-messages").clientHeight');
    await scrollUp(150); await wait('!!document.querySelector(".jump-latest-button")');
    const floating = await js('(()=>{const scroller=document.querySelector(".mobile-messages"), area=scroller.getBoundingClientRect();const btn=document.querySelector(".jump-latest-button").getBoundingClientRect(), composer=document.querySelector(".mobile-composer").getBoundingClientRect();const reply=document.querySelector(\'[data-chat-message-id="long1"] .message-body\').getBoundingClientRect();return {height:scroller.clientHeight,inside:btn.top>=area.top&&btn.bottom<=area.bottom&&btn.left>=area.left&&btn.right<=area.right,aboveInput:btn.bottom<=composer.top,longReplyInView:reply.top<area.top&&reply.bottom>area.bottom}})()');
    check('上翻长回复时钮在视口内、不挡输入、不挤聊天高度', floating.inside && floating.aboveInput && floating.longReplyInView && floating.height === viewportHeight, floating);
    await capture('mobile-jump-over-long-reply');
    await clickButton(); await wait('!document.querySelector(".jump-latest-button")');
    check('长回复点钮后贴底、按钮消失', await dist() < 1);
  } else if (scene === 'sized') {
    const card = 'document.querySelector(".attachment-image")';
    const measure = () => js('(()=>{const scroller=document.querySelector(".mobile-messages");const card=' + card + '.getBoundingClientRect();return {scrollTop:scroller.scrollTop,top:card.top,height:card.height,width:card.width,watched:document.querySelector(\'[data-chat-message-id="m9"]\').getBoundingClientRect().top}})()');
    await wait('!!' + card);
    await js('new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(()=>resolve(true))))');
    check('停在底下时屏幕上方的图片未读', await js('window.__pictureReads === 0'));
    await js('(()=>{const scroller=document.querySelector(".mobile-messages");scroller.dispatchEvent(new WheelEvent("wheel",{bubbles:true,cancelable:true,deltaY:-120}));scroller.scrollTop+=' + card + '.getBoundingClientRect().top-scroller.getBoundingClientRect().top;scroller.dispatchEvent(new Event("scroll"));scroller.dispatchEvent(new Event("scrollend"));})()');
    await wait('window.__pictureReads === 1');
    const before = await measure();
    check('图片取到前有占位，紧接着的消息在视野内', before.height > 0 && await js('document.querySelector(\'[data-chat-message-id="m9"]\').getBoundingClientRect().top < document.querySelector(".mobile-messages").getBoundingClientRect().bottom'), before);
    await js('window.__releasePicture()');
    await wait('!!document.querySelector(".attachment-image img")?.naturalWidth');
    const after = await measure();
    check('上翻后取到图，卡片大小和正在读的消息位置不变', Object.keys(before).every(key => Math.abs(after[key] - before[key]) <= 1), { before, after });
  } else if (scene === 'home-desk') {
    // 桌面家里群：没有小圆钮（合同渲染断言）
    await wait('document.querySelectorAll(".home-message").length>=30');
    await js('(()=>{const n=document.querySelector(".home-messages");n.scrollTop=0;})()'); await delay(200);
    check('桌面家里群没有小圆钮', !(await js('!!document.querySelector(".jump-latest-button")')));
  } else {
    const sel = scene === 'crew' ? '.chat-message' : '.home-message';
    await wait('document.querySelectorAll("' + sel + '").length>=30');
    check(scene + ' 进场贴底', await dist() < 1, await dist());
    await scrollUp(300); await wait('!!document.querySelector(".jump-latest-button")');
    const api = scene === 'crew' ? '__crew' : '__home';
    const more = scene === 'crew'
      ? '[{id:"x1",role:"assistant",text:"新一",date:"2026-01-01T00:01:01.000Z"},{id:"x2",role:"assistant",text:"新二",date:"2026-01-01T00:01:02.000Z"},{id:"x3",role:"assistant",text:"新三",date:"2026-01-01T00:01:03.000Z"}]'
      : '[{id:"x1",content:"新一",displayName:"家里鼠",system:false,attachments:[],time:"2026-01-01T00:01:01.000Z"},{id:"x2",content:"新二",displayName:"家里鼠",system:false,attachments:[],time:"2026-01-01T00:01:02.000Z"},{id:"x3",content:"新三",displayName:"家里鼠",system:false,attachments:[],time:"2026-01-01T00:01:03.000Z"}]';
    await js('window.' + api + '.push(' + more + ')');
    await wait('document.querySelector(".jump-latest-badge")?.textContent==="3"');
    check(scene + ' 来 3 条钮上 3', true);
    await clickButton();
    await wait('(()=>{const n=document.querySelector(".mobile-messages,.home-messages");return n.scrollHeight-n.scrollTop-n.clientHeight<1})()', 200);
    check(scene + ' 点钮回到底', !(await buttonOut()));
    // B1：她从别的设备发的照数、不拽（家里群的带一个本机没见过的 clientMessageId）
    await scrollUp(300); await wait('!!document.querySelector(".jump-latest-button")');
    const top1 = await js('document.querySelector(".mobile-messages,.home-messages").scrollTop');
    await js(scene === 'crew'
      ? 'window.__crew.push([{id:"rh1",role:"user",text:"她从手机发的",date:"2026-01-01T00:01:30.000Z"}])'
      : 'window.__home.push([{id:"rh1",content:"她从手机发的",displayName:"你",sender:"你",system:false,attachments:[],clientMessageId:"phone-9",time:"2026-01-01T19:06:30.000Z"}])');
    await wait('document.querySelector(".jump-latest-badge")?.textContent==="1"');
    check(scene + ' 她从别的设备发的 +1、不拽', (await js('document.querySelector(".mobile-messages,.home-messages").scrollTop')) === top1);
    // b：翻着发一句，成功（返回值真）回到底、清零
    await js('window.' + api + '.setDraft("收到")'); await delay(60);
    await js('document.querySelector(".mobile-send").click()');
    await wait('(()=>{const n=document.querySelector(".mobile-messages,.home-messages");return n.scrollHeight-n.scrollTop-n.clientHeight<1})()', 200);
    check(scene + ' 发成回到底、清零', (await badge()) === '');
    // b：被拒不动画面、草稿还在
    await scrollUp(300); await wait('!!document.querySelector(".jump-latest-button")');
    const top2 = await js('document.querySelector(".mobile-messages,.home-messages").scrollTop');
    await js('window.' + api + '.setDraft("再试一次");window.' + api + '.fail(true)'); await delay(60);
    await js('document.querySelector(".mobile-send").click()'); await delay(500);
    check(scene + ' 被拒不动、草稿还在', (await js('document.querySelector(".mobile-messages,.home-messages").scrollTop')) === top2 && (await js('document.querySelector(".mobile-composer textarea").value')) === '再试一次');
    await js('window.' + api + '.setDraft("");window.' + api + '.fail(false)'); await delay(200);
    check(scene + ' 失败后删空草稿仍不拽回', (await js('document.querySelector(".mobile-messages,.home-messages").scrollTop')) === top2);
    if (scene === 'crew') {
      // 回声在返回之前到：先 +1，返回成功后被清零、在底下
      await scrollUp(300); await wait('!!document.querySelector(".jump-latest-button")');
      await js('window.__crew.setDraft("早回声");window.__crew.echoEarly(true)'); await delay(60);
      await js('document.querySelector(".mobile-send").click()');
      await wait('(()=>{const n=document.querySelector(".mobile-messages");return n.scrollHeight-n.scrollTop-n.clientHeight<1})()', 200);
      await delay(200);
      check('工单群回声在返回前到：返回后清零、在底下', (await badge()) === '' && (await dist()) < 1);
      await js('window.__crew.echoEarly(false)');
    } else {
      // 回声按 outbox 里出现过的 clientMessageId 排掉：翻着时回声到也不算新消息
      await js('window.__home.echo()');  // 先把上面「发成」那条的回声落进来（在底下，不计）
      await delay(120);
      await scrollUp(300); await wait('!!document.querySelector(".jump-latest-button")');
      await js('window.__home.setDraft("再看回声")'); await delay(60);
      await js('document.querySelector(".mobile-send").click()');
      await wait('(()=>{const n=document.querySelector(".home-messages");return n.scrollHeight-n.scrollTop-n.clientHeight<1})()', 200);
      await scrollUp(300); await wait('!!document.querySelector(".jump-latest-button")');
      await js('window.__home.echo()'); await delay(200);
      check('家里群回声不复数、不拽', (await badge()) === '');
    }
  }
  fs.writeFileSync(dir + '/result.json', JSON.stringify({ pass: true, paths: { home: app.getPath('home'), userData: app.getPath('userData') }, checks: R.checks }));
} catch (error) { fs.writeFileSync(dir + '/result.json', JSON.stringify({ pass: false, error: error.stack })); } finally { app.quit(); } });`;

async function scene(sceneName) {
  const dir = mkdtempSync(path.join(tmpdir(), 'scroll-follow-'));
  try {
    copyFileSync(fileURLToPath(new URL('../public/assets/dashboard-mascot.png', import.meta.url)), path.join(dir, 'photo.png'));
    await build({
      stdin: { contents: ENTRY, loader: 'jsx', resolveDir: renderer },
      bundle: true, format: 'esm', outdir: dir, entryNames: 'app', logLevel: 'silent',
      loader: { '.ttf': 'file', '.otf': 'file' },
      plugins: [{ name: 'assets-root', setup(builder) { builder.onResolve({ filter: /^\/assets\// }, args => ({ path: path.join(renderer, 'public', args.path) })); } }],
    });
    writeFileSync(path.join(dir, 'index.html'), '<!doctype html><meta name="viewport" content="width=device-width,initial-scale=1"><link rel="stylesheet" href="./app.css"><div id="app"></div><script type="module" src="./app.js"></script>');
    writeFileSync(path.join(dir, 'driver.cjs'), DRIVER);
    const result = spawnSync(testElectron(), [path.join(dir, 'driver.cjs'), dir, sceneName, process.env.MOU_986_SCROLL_SAMPLES || ''], { encoding: 'utf8', timeout: 120000 });
    const report = JSON.parse(readFileSync(path.join(dir, 'result.json'), 'utf8'));
    return { report, result, dir };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test('mobile conversation scroll follow: jump button with count, own send, image growth, viewport shrink', { timeout: 180000 }, async () => {
  const { report, result, dir } = await scene('conv');
  assert.equal(report.pass, true, JSON.stringify(report.error || report.checks));
  assert.equal(result.status, 0, result.stderr.slice(-1500));
  assert.ok(report.paths.home.startsWith(dir) && report.paths.userData.startsWith(dir), JSON.stringify(report.paths));
});

test('mobile history image entering view reserves its layout and leaves the reading position unchanged', { timeout: 180000 }, async () => {
  const { report, result, dir } = await scene('sized');
  assert.equal(report.pass, true, JSON.stringify(report.error || report.checks));
  assert.equal(result.status, 0, result.stderr.slice(-1500));
  assert.ok(report.paths.home.startsWith(dir) && report.paths.userData.startsWith(dir), JSON.stringify(report.paths));
});

test('mobile crew group scroll follow: three new then jump to bottom', { timeout: 180000 }, async () => {
  const { report, result, dir } = await scene('crew');
  assert.equal(report.pass, true, JSON.stringify(report.error || report.checks));
  assert.equal(result.status, 0, result.stderr.slice(-1500));
  assert.ok(report.paths.home.startsWith(dir) && report.paths.userData.startsWith(dir), JSON.stringify(report.paths));
});

test('mobile home group scroll follow: three new then jump to bottom', { timeout: 180000 }, async () => {
  const { report, result, dir } = await scene('home');
  assert.equal(report.pass, true, JSON.stringify(report.error || report.checks));
  assert.equal(result.status, 0, result.stderr.slice(-1500));
  assert.ok(report.paths.home.startsWith(dir) && report.paths.userData.startsWith(dir), JSON.stringify(report.paths));
});

test('desktop home group renders no jump button', { timeout: 180000 }, async () => {
  const { report, result } = await scene('home-desk');
  assert.equal(report.pass, true, JSON.stringify(report.error || report.checks));
  assert.equal(result.status, 0, result.stderr.slice(-1500));
});
