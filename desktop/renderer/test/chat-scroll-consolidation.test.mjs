import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { testElectron, testElectronEnv } from './test-electron.mjs';

const require = createRequire(import.meta.url);
const { build } = require('esbuild');
const renderer = fileURLToPath(new URL('..', import.meta.url));

const ENTRY = `
import React, { useState } from 'react';
import { createRoot } from 'react-dom/client';
import { flushSync } from 'react-dom';
import DesktopConversationScroll from './src/DesktopConversationScroll.jsx';
import ChatMessage from './src/Conversation.jsx';
import Composer from './src/Composer.jsx';
import MeetingRoom from './src/MeetingRoom.jsx';
import { emptyRoom, roomEvent } from './src/roomEvents.js';
import { conversationMessageTimeline } from './src/messageTimeline.js';
import { fromHistory, reconcileHistory } from './src/historyRows.js';
import './src/theme.css';
import './src/style.css';
import './src/typography.css';
import './src/conversation.css';
import './src/ordinary-conversation.css';
import './src/composer.css';
import './src/main-window-message.css';
import './src/meeting-room.css';

const epoch = Date.now() - 120000;
const at = s => new Date(epoch + s * 1000).toISOString();
const para = (label, n = 60) => Array.from({ length: n }, (_, i) => label + ' ' + (i + 1) + '：桌面滚轮与拆段保位检查段落。').join('\\n\\n');

const noticeRows = (count = 700, offset = 0) => Array.from({ length: count }, (_, i) => ({
  id: 'notice-' + (offset + i),
  rowId: offset + i + 1,
  role: 'system',
  text: '后台通知 ' + (offset + i),
  date: at(offset + i - 1000),
  delivery: 'background',
  deliveryContent: '详细内容 ' + (offset + i),
}));

const allNoticeKinds = () => [
  { id: 'k-bg', rowId: 1, role: 'system', text: '', date: at(-20), backgroundTask: { action: 'started', sessionId: 's1', taskId: 't1', runId: 'r1', description: '后台任务' } },
  { id: 'k-mw', rowId: 2, role: 'system', text: '回话内容', date: at(-19), flow: { id: 'f-mw', kind: 'process', text: '回话内容', ts: at(-19), mainWindowMessage: { phase: 'done', answer: 'ok' }, mainWindowPresentation: { peerName: '副窗' } } },
  { id: 'k-flow', rowId: 3, role: 'system', text: '', date: at(-18), flow: { id: 'f1', kind: 'process', text: '独立过程事件', ts: at(-18) } },
  { id: 'k-wash', rowId: 4, role: 'system', text: '', date: at(-17), washResult: { phase: 'skipped', text: '洗脸跳过', at: Date.now() } },
  { id: 'k-hint', rowId: 5, role: 'system', text: '该洗脸了', date: at(-16), washHint: { sessionKey: 's1' } },
  { id: 'k-comp', rowId: 6, role: 'system', text: '', date: at(-15), compaction: { id: 'c1', phase: 'done', count: 1 } },
  { id: 'k-sep', rowId: 7, role: 'system', text: '#2 · 新会话', date: at(-14), separator: true },
  { id: 'k-recv', rowId: 8, role: 'system', text: '后台通知', delivery: 'background', deliveryContent: '内容', date: at(-13) },
  { id: 'k-deliv', rowId: 9, role: 'system', text: '群投递', delivery: 'group', date: at(-12) },
  { id: 'k-cmd', rowId: 10, role: 'user', text: '/status', command: 'status', date: at(-11) },
  { id: 'k-out', rowId: 11, role: 'system', text: '命令输出', commandOutput: { command: '/status' }, date: at(-10) },
];

const processAtBottomRoom = () => {
  let room = { ...emptyRoom('one'), state: 'idle', messages: Array.from({ length: 24 }, (_, i) => fromHistory({ id: i + 1, role: 'assistant', content: '底部过程块测试历史 ' + i, ts: at(i - 200), metadata: '{}' }, 'one')) };
  for (const event of [
    { type: 'tool', phase: 'start', id: 'tool-p1', name: 'Read', ts: at(1), turnId: 'turn-p' },
    { type: 'tool', phase: 'end', id: 'tool-p1', output: '结果一\\n'.repeat(12), ts: at(2), turnId: 'turn-p' },
    { type: 'tool', phase: 'start', id: 'tool-p2', name: 'Bash', ts: at(3), turnId: 'turn-p' },
    { type: 'tool', phase: 'end', id: 'tool-p2', output: '结果二\\n'.repeat(12), ts: at(4), turnId: 'turn-p' },
    { type: 'chunk', text: '过程块后面的短结论。', ts: at(5), turnId: 'turn-p' },
    { type: 'done', ts: at(6), turnId: 'turn-p' },
  ]) room = roomEvent(room, event);
  return room;
};

const streamRoom = () => {
  let room = { ...emptyRoom('one'), state: 'busy', messages: Array.from({ length: 40 }, (_, i) => fromHistory({ id: i + 1, role: 'assistant', content: '历史消息 ' + i, ts: at(i - 200), metadata: '{}' }, 'one')) };
  for (const event of [
    { type: 'chunk', text: para('第一段', 60), ts: at(0), turnId: 'turn-c' },
    { type: 'tool', phase: 'start', id: 'tool-c', name: 'Read', ts: at(2), turnId: 'turn-c' },
    { type: 'tool', phase: 'end', id: 'tool-c', output: 'ok', ts: at(3), turnId: 'turn-c' },
    { type: 'chunk', text: para('第二段', 60), ts: at(5), turnId: 'turn-c' },
  ]) room = roomEvent(room, event);
  return room;
};

let programWrites = 0;
const desc = Object.getOwnPropertyDescriptor(Element.prototype, 'scrollTop');
Object.defineProperty(Element.prototype, 'scrollTop', {
  ...desc,
  set(value) {
    if (this === document.querySelector('[role=log]')) programWrites += 1;
    desc.set.call(this, value);
  },
});

function Fixture() {
  const [scene, setScene] = useState('notices700');
  const [messages, setMessages] = useState(() => noticeRows(700));
  const [room, setRoom] = useState(streamRoom);
  const [paging, setPaging] = useState({ older: 'T-older', reading: false, failed: false, unsupported: false });
  const [draft, setDraft] = useState('');
  const [scopeKey, setScopeKey] = useState(0);
  const [containerHeight, setContainerHeight] = useState('100vh');
  const [olderCalls, setOlderCalls] = useState(0);
  const [meetingReady, setMeetingReady] = useState(false);

  const displayed = scene === 'stream' ? conversationMessageTimeline(room.messages, null, room.active) : messages;

  const readOlder = () => {
    setOlderCalls(c => c + 1);
    setPaging(p => ({ ...p, reading: true }));
    const finish = () => {
      window.__olderArrived = true;
      setMessages(cur => [...noticeRows(50, -50), ...cur]);
      setPaging({ older: null, reading: false, failed: false, unsupported: false });
    };
    if (window.__holdOlder) {
      window.__releaseOlder = finish;
      return;
    }
    const delayMs = window.__olderDelayMs || 0;
    if (delayMs > 0) setTimeout(finish, delayMs);
    else finish();
  };

  const sendMessage = async () => {
    const text = draft || '自己发的消息';
    setMessages(cur => [...cur, { id: 'sent-' + Date.now(), rowId: (cur.at(-1)?.rowId || 0) + 1, role: 'user', text, date: at(50), phase: 'done' }]);
    setDraft('');
    return true;
  };

  window.__con = {
    get programWrites() { return programWrites; },
    resetWrites: () => { programWrites = 0; },
    streamChunkNow: n => flushSync(() => window.__con.streamChunk(n)),
    nativeScroll: (node, top) => desc.set.call(node, top),
    get olderCalls() { return olderCalls; },
    loadNotices700: () => { window.__holdOlder = false; window.__olderArrived = false; setScene('notices700'); setMessages(noticeRows(700)); setPaging({ older: 'T-older', reading: false, failed: false, unsupported: false }); setOlderCalls(0); setScopeKey(k => k + 1); },
    loadSlowBackend: () => { window.__holdOlder = true; window.__olderArrived = false; setScene('slow'); setMessages(noticeRows(50, 100)); setPaging({ older: 'T-slow', reading: false, failed: false, unsupported: false }); setOlderCalls(0); setScopeKey(k => k + 1); },
    loadAllNoticeKinds: () => { setScene('kinds'); setMessages(allNoticeKinds()); setPaging({ older: null, reading: false, failed: false, unsupported: false }); setScopeKey(k => k + 1); },
    loadStream: () => { setScene('stream'); setRoom(streamRoom()); setPaging({ older: null, reading: false, failed: false, unsupported: false }); setScopeKey(k => k + 1); },
    loadProcessAtBottom: () => { setScene('stream'); setRoom(processAtBottomRoom()); setPaging({ older: null, reading: false, failed: false, unsupported: false }); setScopeKey(k => k + 1); },
    appendReply: n => setRoom(cur => ({ ...cur, messages: [...cur.messages, fromHistory({ id: 20000 + n, role: 'assistant', content: '跟随中到的新消息 ' + n + '。'.repeat(40), ts: at(100 + n), metadata: '{}' }, 'one')] })),
    appendReplyNow: n => flushSync(() => window.__con.appendReply(n)),
    appendProcessTailReply: () => setRoom(cur => ({ ...cur, messages: [...cur.messages, fromHistory({ id: 9999, role: 'assistant', content: '过程块展开后的新消息', ts: at(90), metadata: '{}' }, 'one')] })),
    loadLateMeeting: () => { setScene('meeting'); setMeetingReady(false); setScopeKey(k => k + 1); },
    resolveMeeting: () => setMeetingReady(true),
    streamChunk: n => setRoom(cur => roomEvent(cur, { type: 'chunk', text: '\\n\\n流式追加 ' + n + ' 内容。'.repeat(3), ts: at(10 + n), turnId: 'turn-c' })),
    recutPersist: () => setRoom(cur => {
      const split = roomEvent(cur, { type: 'delivery', delivery: 'group', text: '中途插话拆段', ts: at(4) });
      const rows = split.messages.map((m, i) => ({
        id: m.rowId ?? (500 + i),
        role: m.role,
        content: m.text || '',
        ts: m.date,
        metadata: JSON.stringify({ ...(m.turn ? { turn: m.turn } : {}), ...(m.delivery ? { type: 'delivery', delivery: m.delivery } : {}) }),
      }));
      return { ...split, messages: reconcileHistory(rows, split.messages, 'one') };
    }),
    replaceAllRows: () => setMessages(noticeRows(50, 9000)),
    setHeight: value => setContainerHeight(value),
    setDraft,
  };

  if (scene === 'meeting') {
    const meetingMessages = Array.from({ length: 120 }, (_, i) => ({
      id: i + 1, role: 'assistant', content: '会议发言 ' + (i + 1) + ' 用来验证晚挂滚动节点的停稳监听。', ts: at(i - 200), metadata: JSON.stringify({ sender: 'one' }),
    }));
    const meeting = {
      room: meetingReady ? { id: 'm1', topic: '晚挂会议室', status: 'open', members: ['one'] } : null,
      messages: meetingReady ? meetingMessages : [],
      connected: true,
      historyLoaded: meetingReady,
      listLoaded: meetingReady,
      paging: { older: null, reading: false, failed: false, unsupported: false },
      draft: '',
      setDraft() {},
      send: async () => true,
      readOlder() {},
      reportKeep() {},
      clearError() {},
    };
    return <div className="desktop" style={{ height: '100vh', display: 'flex', flexDirection: 'column' }}>
      <MeetingRoom key={scopeKey} meeting={meeting} roster={{ one: { displayName: '一号鼠' } }} avatars={{}} profile={{ name: '测试用户' }} client={{ deviceId: 'dev' }} />
    </div>;
  }

  return <div className="desktop" style={{ height: containerHeight, display: 'flex', flexDirection: 'column' }}>
    <section className="conversation-surface" style={{ flex: 1, minHeight: 0 }}>
      <DesktopConversationScroll key={scopeKey} scope={'con-' + scopeKey} group={false} messages={displayed} paging={paging} readOlder={readOlder}
        renderComposer={(renderAttachments, wrapSend) => <Composer value={draft} onChange={setDraft} onSend={wrapSend ? wrapSend(sendMessage) : sendMessage} recipient="测试窗口" renderAttachments={renderAttachments} />}>
        {rows => rows.map(row => <ChatMessage key={row.id} message={row} />)}
      </DesktopConversationScroll>
    </section>
  </div>;
}

createRoot(document.getElementById('root')).render(<Fixture />);
`;

const DRIVER = String.raw`
const { app, BrowserWindow } = require('electron');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const [dir, sampleDir] = process.argv.slice(2);
for (const name of ['home', 'user-data']) fs.mkdirSync(path.join(dir, name), { recursive: true });
app.setPath('home', path.join(dir, 'home'));
app.setPath('userData', path.join(dir, 'user-data'));
assert.equal(app.getPath('home'), path.join(dir, 'home'));
assert.equal(app.getPath('userData'), path.join(dir, 'user-data'));
const delay = ms => new Promise(resolve => setTimeout(resolve, ms));

app.whenReady().then(async () => {
  try {
    const win = new BrowserWindow({ show: false, useContentSize: true, width: 1280, height: 860, webPreferences: { sandbox: true, backgroundThrottling: false } });
    if (process.platform === 'win32') { win.setIgnoreMouseEvents(true); win.showInactive(); }
    const errors = [];
    win.webContents.on('console-message', event => { if (event.level === 'error') errors.push(event.message); });
    const js = (fn, ...args) => win.webContents.executeJavaScript('(' + fn + ')(...' + JSON.stringify(args) + ')');
    const settle = async (ms = 160) => { await delay(ms); await js(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))); };
    const snap = () => js(() => {
      const log = document.querySelector('[role=log]');
      const rect = log.getBoundingClientRect();
      const rows = [...log.querySelectorAll('[data-chat-message-id], [data-meeting-message-id]')];
      const vis = rows.find(r => r.getBoundingClientRect().bottom > rect.top + 1 && r.getBoundingClientRect().top < rect.bottom);
      const idOf = r => r?.dataset.chatMessageId ?? r?.dataset.meetingMessageId;
      return {
        top: log.scrollTop, height: log.scrollHeight, view: log.clientHeight,
        gap: log.scrollHeight - log.scrollTop - log.clientHeight,
        overflowAnchor: getComputedStyle(log).overflowAnchor,
        count: rows.length, first: idOf(rows[0]), last: idOf(rows.at(-1)),
        visId: idOf(vis), visOff: vis ? Math.round((vis.getBoundingClientRect().top - rect.top) * 10) / 10 : null,
        jump: !!document.querySelector('.jump-latest-button'),
        writes: window.__con.programWrites,
        olderCalls: window.__con.olderCalls,
      };
    });
    const wheel = async (deltaY, times = 1, gapMs = 20) => {
      const pt = await js(() => { const r = document.querySelector('[role=log]').getBoundingClientRect(); return { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) }; });
      for (let i = 0; i < times; i++) {
        win.webContents.sendInputEvent({ type: 'mouseWheel', x: pt.x, y: pt.y, deltaX: 0, deltaY, hasPreciseScrollingDeltas: true });
        if (gapMs) await delay(gapMs);
      }
    };

    await win.loadFile(path.join(dir, 'index.html'));
    await js(() => document.fonts?.ready);
    await settle(200);

    // B1: no human input + script mutates scrollTop -> must NOT flip to reading, NOT mount older, NOT write scrollTop
    const b1Before = await snap();
    assert.equal(b1Before.jump, false);
    assert.equal(b1Before.count, 50);
    assert.equal(b1Before.first, 'notice-650');
    await js(() => window.__con.resetWrites());
    await js(() => { const log = document.querySelector('[role=log]'); log.scrollTop -= 180; });
    await settle(220);
    const b1After = await snap();
    assert.equal(b1After.jump, false, 'B1: no-input scroll replay must not flip state: ' + JSON.stringify(b1After));
    assert.equal(b1After.count, 50, 'B1: no-input scroll replay must not mount older page: ' + JSON.stringify(b1After));
    assert.equal(b1After.first, 'notice-650');
    assert.equal(b1After.writes, 1, 'B1: only the script write itself occurred, zero app scrollTop writes: ' + JSON.stringify(b1After));

    // C-003 B1 (desktop): clicking process summary at bottom keeps summary in place every frame and flips to reading with jump button when bottom leaves view
    await js(() => window.__con.loadProcessAtBottom());
    await settle(220);
    await js(() => { const n = document.querySelector('[role=log]'); if (n.scrollHeight - n.scrollTop - n.clientHeight > 1) n.scrollTop = n.scrollHeight; });
    await settle(80);
    const procBefore = await snap();
    assert.equal(procBefore.jump, false);
    assert.ok(procBefore.gap <= 1, 'C-003 precondition at bottom: ' + JSON.stringify(procBefore));
    const procRun = await js(async () => {
      const log = document.querySelector('[role=log]');
      const summary = document.querySelector('.turn-process-summary');
      const startTop = summary.getBoundingClientRect().top;
      const frames = [];
      const p = new Touch({ identifier: 7, target: summary, clientX: 80, clientY: 80 });
      summary.dispatchEvent(new TouchEvent('touchstart', { bubbles: true, touches: [p], changedTouches: [p] }));
      summary.dispatchEvent(new TouchEvent('touchend', { bubbles: true, touches: [], changedTouches: [p] }));
      summary.click();
      const t0 = performance.now();
      while (performance.now() - t0 < 360) {
        await new Promise(r => requestAnimationFrame(r));
        frames.push({ top: summary.getBoundingClientRect().top, gap: log.scrollHeight - log.scrollTop - log.clientHeight });
      }
      return { startTop, frames, open: !!document.querySelector('.turn-process-group details')?.open };
    });
    const procAfter = await snap();
    assert.equal(procRun.open, true, 'C-003: desktop process group expanded');
    assert.ok(procRun.frames.every(f => Math.abs(f.top - procRun.startTop) <= 1), 'C-003: desktop summary stays in place every frame: ' + JSON.stringify({ startTop: procRun.startTop, drift: procRun.frames.map(f => Math.round(f.top - procRun.startTop)) }));
    assert.ok(procAfter.gap > 1, 'C-003: expanding process group pushes bottom below viewport: ' + JSON.stringify(procAfter));
    assert.equal(procAfter.jump, true, 'C-003: desktop process expand leaving bottom flips to reading and shows jump button: ' + JSON.stringify(procAfter));
    await js(() => window.__con.appendProcessTailReply());
    await settle(120);
    const procAfterReply = await js(() => ({
      top: document.querySelector('.turn-process-summary').getBoundingClientRect().top,
      badge: document.querySelector('.jump-latest-badge')?.textContent,
    }));
    assert.equal(procAfterReply.badge, '1', 'C-003: new reply increments badge after process expand');
    assert.ok(Math.abs(procAfterReply.top - procRun.startTop) <= 1, 'C-003: new reply does not yank expanded summary: ' + JSON.stringify({ startTop: procRun.startTop, procAfterReply }));

    // C-001 B4: zero-displacement touch hold and pointer hold during streaming growth catch up to bottom on release without flipping mode or using timers
    await js(() => window.__con.loadStream());
    await settle(220);
    await js(() => { const n = document.querySelector('[role=log]'); if (n.scrollHeight - n.scrollTop - n.clientHeight > 1) n.scrollTop = n.scrollHeight; });
    await settle(80);
    const b4Start = await snap();
    assert.equal(b4Start.jump, false);
    assert.ok(b4Start.gap <= 1, 'B4 precondition at bottom: ' + JSON.stringify(b4Start));
    await js(() => {
      const log = document.querySelector('[role=log]');
      window.__b4ScrollEnds = 0;
      log.addEventListener('scrollend', () => { window.__b4ScrollEnds += 1; });
      const p = new Touch({ identifier: 9, target: log, clientX: 120, clientY: 220 });
      log.dispatchEvent(new TouchEvent('touchstart', { bubbles: true, touches: [p], changedTouches: [p] }));
    });
    for (let i = 1; i <= 3; i++) {
      await js(n => window.__con.streamChunk(n), i);
      await settle(40);
    }
    const b4Held = await snap();
    assert.equal(b4Held.jump, false, 'B4: holding touch in follow mode must not flip mode: ' + JSON.stringify(b4Held));
    assert.ok(b4Held.gap > 20, 'B4: streaming grew content without yanking while touch held: ' + JSON.stringify(b4Held));
    const b4Frame = await js(() => new Promise(resolve => {
      const log = document.querySelector('[role=log]');
      const scrollEndsBefore = window.__b4ScrollEnds;
      const end = new Touch({ identifier: 9, target: log, clientX: 120, clientY: 220 });
      log.dispatchEvent(new TouchEvent('touchend', { bubbles: true, touches: [], changedTouches: [end] }));
      requestAnimationFrame(() => requestAnimationFrame(() => requestAnimationFrame(() => {
        resolve({ scrollEndsBefore, scrollEndsAfter: window.__b4ScrollEnds, gap: log.scrollHeight - log.scrollTop - log.clientHeight });
      })));
    }));
    assert.equal(b4Frame.scrollEndsBefore, 0, 'B4: zero scrollend during zero-displacement hold');
    assert.ok(b4Frame.gap <= 1, 'B4: idle touch release catches up on next frame without timer: ' + JSON.stringify(b4Frame));
    const b4Released = await snap();
    assert.equal(b4Released.jump, false, 'B4: idle touch release keeps follow mode: ' + JSON.stringify(b4Released));
    assert.ok(b4Released.gap <= 1, 'B4: idle touch release stays pinned to bottom: ' + JSON.stringify(b4Released));

    win.webContents.debugger.attach('1.3');
    try {
      const pt = await js(() => {
        const r = document.querySelector('[role=log]').getBoundingClientRect();
        return { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) };
      });
      for (const [step, deltaY] of [[10, -5], [12, 5]]) {
        const beforeSlop = await snap();
        assert.ok(beforeSlop.gap <= 1 && !beforeSlop.jump, 'C-004 precondition: ' + JSON.stringify(beforeSlop));
        await js(() => {
          const log = document.querySelector('[role=log]');
          window.__slopTrace = [];
          window.__slopHandlers = ['touchstart', 'touchend', 'scroll', 'scrollend'].map(name => {
            const fn = event => window.__slopTrace.push({ type: name, trusted: event.isTrusted, y: event.changedTouches?.[0]?.clientY });
            log.addEventListener(name, fn);
            return [name, fn];
          });
        });
        await win.webContents.debugger.sendCommand('Input.dispatchTouchEvent', {
          type: 'touchStart',
          touchPoints: [{ x: pt.x, y: pt.y, id: step }],
        });
        await js(n => window.__con.streamChunk(n), step);
        await settle(50);
        const heldSlop = await snap();
        assert.equal(heldSlop.jump, false, 'C-004 hold must not flip mode (' + deltaY + '): ' + JSON.stringify(heldSlop));
        assert.ok(heldSlop.gap > 20, 'C-004 hold defers stickToBottom (' + deltaY + '): ' + JSON.stringify(heldSlop));
        await win.webContents.debugger.sendCommand('Input.dispatchTouchEvent', {
          type: 'touchMove',
          touchPoints: [{ x: pt.x, y: pt.y + deltaY, id: step }],
        });
        await win.webContents.debugger.sendCommand('Input.dispatchTouchEvent', {
          type: 'touchEnd',
          touchPoints: [],
        });
        const slopTrace = await js(() => {
          const log = document.querySelector('[role=log]');
          for (const [name, fn] of window.__slopHandlers) log.removeEventListener(name, fn);
          return window.__slopTrace;
        });
        const tStart = slopTrace.find(e => e.type === 'touchstart' && e.trusted);
        const tEnd = slopTrace.find(e => e.type === 'touchend' && e.trusted);
        assert.ok(tStart && tEnd && Math.abs(tEnd.y - tStart.y) >= 4, 'C-004 trusted touch drift (' + deltaY + '): ' + JSON.stringify(slopTrace));
        assert.equal(slopTrace.filter(e => e.type === 'scroll' || e.type === 'scrollend').length, 0, 'C-004 zero scroll/scrollend during finger drift (' + deltaY + '): ' + JSON.stringify(slopTrace));
        await js(() => new Promise(r => requestAnimationFrame(() => requestAnimationFrame(() => requestAnimationFrame(r)))));
        const afterSlop = await snap();
        assert.equal(afterSlop.jump, false, 'C-004 release after finger drift keeps follow (' + deltaY + '): ' + JSON.stringify(afterSlop));
        assert.ok(afterSlop.gap <= 1, 'C-004 release after finger drift catches up to bottom (' + deltaY + '): ' + JSON.stringify(afterSlop));
        await js(n => window.__con.streamChunk(n), step + 1);
        await settle(80);
        const afterFollowUp = await snap();
        assert.equal(afterFollowUp.jump, false, 'C-004 follow-up stream stays in follow (' + deltaY + '): ' + JSON.stringify(afterFollowUp));
        assert.ok(afterFollowUp.gap <= 1, 'C-004 follow-up stream sticks to bottom (' + deltaY + '): ' + JSON.stringify(afterFollowUp));
      }
    } finally {
      if (win.webContents.debugger.isAttached()) win.webContents.debugger.detach();
    }

    await js(() => {
      const log = document.querySelector('[role=log]');
      log.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true }));
    });
    await js(() => window.__con.streamChunk(9));
    await settle(60);
    const b4PtrHeld = await snap();
    assert.ok(b4PtrHeld.gap > 10, 'B4 pointer hold defers stickToBottom: ' + JSON.stringify(b4PtrHeld));
    const b4PtrSyncGap = await js(() => {
      const log = document.querySelector('[role=log]');
      window.dispatchEvent(new PointerEvent('pointerup', { bubbles: true }));
      return log.scrollHeight - log.scrollTop - log.clientHeight;
    });
    assert.ok(b4PtrSyncGap <= 1, 'B4 idle pointer release catches up synchronously without timer: ' + b4PtrSyncGap);
    await settle(120);
    const b4PtrReleased = await snap();
    assert.equal(b4PtrReleased.jump, false);
    assert.ok(b4PtrReleased.gap <= 1, 'B4 idle pointer release stays pinned to bottom: ' + JSON.stringify(b4PtrReleased));

    await js(() => window.__con.loadNotices700());
    await settle(200);
    await js(() => new Promise(resolve => {
      const log = document.querySelector('[role=log]');
      const start = new Touch({ identifier: 11, target: log, clientX: 120, clientY: 200 });
      const end = new Touch({ identifier: 11, target: log, clientX: 120, clientY: 520 });
      log.dispatchEvent(new TouchEvent('touchstart', { bubbles: true, touches: [start], changedTouches: [start] }));
      log.dispatchEvent(new TouchEvent('touchend', { bubbles: true, touches: [], changedTouches: [end] }));
      requestAnimationFrame(() => {
        log.scrollTop = 0;
        log.dispatchEvent(new Event('scroll'));
        requestAnimationFrame(() => requestAnimationFrame(() => {
          log.dispatchEvent(new Event('scrollend'));
          resolve();
        }));
      });
    }));
    await settle(150);
    const fastFling = await snap();
    assert.equal(fastFling.jump, true, 'fast fling arriving after touchend transitions to reading: ' + JSON.stringify(fastFling));
    assert.equal(fastFling.first, 'notice-600', 'fast fling arriving after touchend still mounts older page on scrollend: ' + JSON.stringify(fastFling));

    for (const flingFollows of [true, false]) {
      await js(() => window.__con.loadStream());
      await settle(220);
      await js(() => { const n = document.querySelector('[role=log]'); if (n.scrollHeight - n.scrollTop - n.clientHeight > 1) window.__con.nativeScroll(n, n.scrollHeight); });
      await settle(80);
      const settleStart = await snap();
      assert.ok(settleStart.gap <= 1 && !settleStart.jump, 'release settling precondition at bottom: ' + JSON.stringify(settleStart));
      const settling = await js(follows => new Promise(resolve => {
        const log = document.querySelector('[role=log]');
        const read = () => ({ gap: log.scrollHeight - log.scrollTop - log.clientHeight, writes: window.__con.programWrites });
        const start = new Touch({ identifier: 12, target: log, clientX: 120, clientY: 220 });
        const end = new Touch({ identifier: 12, target: log, clientX: 120, clientY: 520 });
        log.dispatchEvent(new TouchEvent('touchstart', { bubbles: true, touches: [start], changedTouches: [start] }));
        window.__con.streamChunkNow(9);
        log.dispatchEvent(new TouchEvent('touchend', { bubbles: true, touches: [], changedTouches: [end] }));
        const released = read();
        window.__con.streamChunkNow(10);
        const beforeFirstFrame = read();
        requestAnimationFrame(() => {
          if (follows) {
            window.__con.nativeScroll(log, log.scrollTop - 120);
            log.dispatchEvent(new Event('scroll'));
          }
          requestAnimationFrame(() => requestAnimationFrame(() => {
            const rested = read();
            if (follows) log.dispatchEvent(new Event('scrollend'));
            resolve({ released, beforeFirstFrame, rested });
          }));
        });
      }), flingFollows);
      await settle(120);
      const settled = await snap();
      assert.equal(settling.beforeFirstFrame.writes, settling.released.writes, 'stream arriving while a release waits for its first frame must not write position: ' + JSON.stringify({ flingFollows, settling }));
      if (flingFollows) {
        assert.equal(settled.jump, true, 'fling that starts after the stream arrived switches to reading: ' + JSON.stringify({ settling, settled }));
        assert.ok(settled.gap > 120, 'fling is not pulled back to bottom: ' + JSON.stringify({ settling, settled }));
      } else {
        assert.ok(settling.rested.gap <= 1, 'release with no scroll catches up the deferred stick once the frame shows no motion: ' + JSON.stringify(settling));
        assert.equal(settled.jump, false, 'release with no scroll keeps following: ' + JSON.stringify(settled));
        await js(n => window.__con.streamChunk(n), 11);
        await settle(80);
        const next = await snap();
        assert.ok(next.gap <= 1 && !next.jump, 'next stream after a still release keeps pinned to bottom: ' + JSON.stringify(next));
      }
    }

    const followAtBottomWithOpenTools = async () => {
      await js(() => window.__con.loadProcessAtBottom());
      await settle(220);
      await js(() => { const n = document.querySelector('[role=log]'); if (n.scrollHeight - n.scrollTop - n.clientHeight > 1) window.__con.nativeScroll(n, n.scrollHeight); });
      await settle(80);
      await js(() => document.querySelector('.turn-process-summary').click());
      await settle(200);
      await js(() => { for (const s of document.querySelectorAll('details.trace-block > summary')) s.click(); });
      await settle(200);
      if (await js(() => !!document.querySelector('.jump-latest-button'))) {
        await js(() => document.querySelector('.jump-latest-button').click());
        await settle(700);
      }
      const ready = await snap();
      assert.ok(ready.gap <= 1 && !ready.jump, 'inner-wheel precondition following at bottom: ' + JSON.stringify(ready));
    };
    const pickOutput = atTop => js(atTop => {
      const log = document.querySelector('[role=log]').getBoundingClientRect();
      const outs = [...document.querySelectorAll('.trace-output')];
      const index = outs.findIndex(o => {
        const r = o.getBoundingClientRect();
        return o.scrollHeight > o.clientHeight + 20 && r.top >= log.top && r.bottom <= log.bottom;
      });
      if (index < 0) return null;
      const o = outs[index];
      o.scrollTop = atTop ? 0 : o.scrollHeight;
      const r = o.getBoundingClientRect();
      return { index, top: o.scrollTop, x: Math.round(r.left + r.width / 2), y: Math.round(atTop ? r.bottom - 12 : r.top + r.height / 2) };
    }, atTop);
    // Chromium scrolls the chat before it hit-tests the wheel, so a wheel that chains to the chat must aim where the output still is after the chat moves
    const wheelOverOutput = async (out, deltaY) => {
      await js(i => {
        const o = document.querySelectorAll('.trace-output')[i];
        window.__wheelOnOutput = null;
        document.querySelector('[role=log]').addEventListener('wheel', e => { window.__wheelOnOutput = o.contains(e.target); }, { capture: true, passive: true, once: true });
      }, out.index);
      win.webContents.sendInputEvent({ type: 'mouseWheel', x: out.x, y: out.y, deltaX: 0, deltaY, hasPreciseScrollingDeltas: true });
      await settle(400);
      assert.equal(await js(() => window.__wheelOnOutput), true, 'the wheel lands on the tool output under the pointer');
    };
    await followAtBottomWithOpenTools();
    const innerOut = await pickOutput(false);
    assert.ok(innerOut, 'an expanded tool output that can scroll is fully on screen');
    await settle(200);
    const beforeInnerWheel = await snap();
    await wheelOverOutput(innerOut, 40);
    const afterInnerWheel = await snap();
    const innerTop = await js(i => document.querySelectorAll('.trace-output')[i].scrollTop, innerOut.index);
    assert.ok(innerTop < innerOut.top, 'wheel scrolled the inner tool output: ' + JSON.stringify({ innerOut, innerTop }));
    assert.equal(afterInnerWheel.top, beforeInnerWheel.top, 'wheel over the inner output leaves the chat where it was');
    await js(() => window.__con.appendReply(1));
    await settle(300);
    const afterInnerReply = await snap();
    assert.ok(afterInnerReply.gap <= 1 && !afterInnerReply.jump, 'new message after a wheel the chat never scrolled for still sticks to bottom: ' + JSON.stringify(afterInnerReply));
    await followAtBottomWithOpenTools();
    const edgeOut = await pickOutput(true);
    assert.ok(edgeOut, 'an expanded tool output at its top is fully on screen');
    await settle(200);
    await wheelOverOutput(edgeOut, 40);
    await js(() => window.__con.appendReply(2));
    await settle(300);
    const afterEdgeWheel = await snap();
    assert.ok(afterEdgeWheel.gap > 20 && afterEdgeWheel.jump, 'wheel over an inner output already at its top scrolls the chat and switches to reading: ' + JSON.stringify(afterEdgeWheel));
    let raceId = 10;
    for (const input of ['tap', 'wheel']) {
      await followAtBottomWithOpenTools();
      const race = await js(async (input, a, b) => {
        const log = document.querySelector('[role=log]');
        const ends = [];
        const t0 = performance.now();
        const onEnd = () => ends.push(performance.now() - t0);
        log.addEventListener('scrollend', onEnd);
        window.__con.appendReplyNow(a);
        if (input === 'tap') {
          const p = new Touch({ identifier: 21, target: log, clientX: 300, clientY: 300 });
          log.dispatchEvent(new TouchEvent('touchstart', { bubbles: true, touches: [p], changedTouches: [p] }));
          log.dispatchEvent(new TouchEvent('touchend', { bubbles: true, touches: [], changedTouches: [p] }));
        } else {
          const out = document.querySelector('.trace-output');
          out.scrollTop = 0;
          out.querySelector('pre').dispatchEvent(new WheelEvent('wheel', { bubbles: true, cancelable: true, deltaY: -40 }));
        }
        window.__con.appendReplyNow(b);
        const deferred = log.scrollHeight - log.scrollTop - log.clientHeight;
        await new Promise(r => setTimeout(r, 300));
        await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));
        log.removeEventListener('scrollend', onEnd);
        return { deferred, ends, gap: log.scrollHeight - log.scrollTop - log.clientHeight, jump: !!document.querySelector('.jump-latest-button') };
      }, input, raceId++, raceId++);
      assert.ok(race.deferred > 20, input + ': stick is deferred while the input waits for its frames: ' + JSON.stringify(race));
      assert.ok(race.ends.length >= 1 && race.ends[0] < 40, input + ': the program stick before the input ends inside the wait: ' + JSON.stringify(race));
      assert.ok(race.gap <= 1 && !race.jump, input + ': program scrollend inside the wait does not drop the deferred stick: ' + JSON.stringify(race));
    }

    // B2-1: touch release at top edge BEFORE native scrollend must NOT swap pages; only after scrollend does one page mount preserving top row
    await js(() => window.__con.loadNotices700());
    await settle(200);
    await js(() => {
      const log = document.querySelector('[role=log]');
      window.__scrollEnds = 0;
      log.addEventListener('scrollend', () => { window.__scrollEnds += 1; });
      const point = new Touch({ identifier: 1, target: log, clientX: 100, clientY: 100 });
      log.dispatchEvent(new TouchEvent('touchstart', { bubbles: true, touches: [point], changedTouches: [point] }));
      log.scrollTop = 0;
    });
    await settle(200);
    const held = await snap();
    assert.equal(held.first, 'notice-650');
    assert.equal(held.count, 50);
    assert.equal(held.visId, 'notice-650');
    await js(() => {
      const log = document.querySelector('[role=log]');
      window.__scrollEnds = 0;
      const end = new Touch({ identifier: 1, target: log, clientX: 100, clientY: 180 });
      log.dispatchEvent(new TouchEvent('touchend', { bubbles: true, touches: [], changedTouches: [end] }));
    });
    const atRelease = await snap();
    assert.equal(await js(() => window.__scrollEnds), 0);
    assert.equal(atRelease.first, 'notice-650', 'B2: must not mount older before scrollend: ' + JSON.stringify(atRelease));
    assert.equal(atRelease.count, 50);
    assert.equal(atRelease.visId, 'notice-650');
    const rowOffset = id => js(target => {
      const log = document.querySelector('[role=log]');
      const el = log.querySelector('[data-chat-message-id="' + target + '"]');
      return el ? Math.round((el.getBoundingClientRect().top - log.getBoundingClientRect().top) * 10) / 10 : null;
    }, id);
    await js(() => document.querySelector('[role=log]').dispatchEvent(new Event('scrollend')));
    await settle(100);
    const afterEnd = await snap();
    const afterOffset650 = await rowOffset('notice-650');
    assert.equal(afterEnd.first, 'notice-600', 'B2: mounts exactly one page after scrollend: ' + JSON.stringify(afterEnd));
    assert.equal(afterEnd.count, 100);
    assert.ok(Math.abs(afterOffset650 - held.visOff) <= 1, 'B2: preserves notice-650 offset across prepend: ' + JSON.stringify({ held, afterOffset650, afterEnd }));

    // B2-2: late-mounted MeetingRoom scroll node attaches scrollend listener and prefetches after wheel settle
    await js(() => window.__con.loadLateMeeting());
    await settle(100);
    assert.equal(await js(() => !!document.querySelector('[role=log]')), false);
    await js(() => window.__con.resolveMeeting());
    await settle(200);
    const m0 = await snap();
    assert.equal(m0.count, 50);
    assert.equal(m0.jump, false);
    await wheel(450, 8, 12);
    await settle(300);
    const m1 = await snap();
    assert.equal(m1.jump, true);
    assert.equal(m1.count, 100, 'B2: late-mounted MeetingRoom scrollend listener triggers settled prefetch: ' + JSON.stringify(m1));

    // 1. All 11 notice kinds carry data-chat-message-id + overflow-anchor: none
    await js(() => window.__con.loadAllNoticeKinds());
    await settle();
    const kinds = await js(() => [...document.querySelectorAll('[role=log] [data-chat-message-id]')].map(el => el.dataset.chatMessageId));
    assert.deepEqual(kinds, ['k-bg', 'k-mw', 'k-flow', 'k-wash', 'k-hint', 'k-comp', 'k-sep', 'k-recv', 'k-deliv', 'k-cmd', 'k-out']);
    assert.equal((await snap()).overflowAnchor, 'none');

    // 2. Already at bottom: repeated load events do not write scrollTop
    await js(() => window.__con.loadNotices700());
    await settle();
    await js(() => window.__con.resetWrites());
    await js(() => {
      const log = document.querySelector('[role=log]');
      for (let i = 0; i < 30; i++) log.dispatchEvent(new Event('load', { bubbles: true }));
    });
    await settle(60);
    assert.equal((await snap()).writes, 0, 'at bottom media load must not write scrollTop');

    // 3. Desktop synthetic wheel: single settle mounts at most one page (K=3 prefetch), then multi-page fling + desktop own send
    const s0 = await snap();
    assert.equal(s0.count, 50);
    assert.equal(s0.first, 'notice-650');
    await wheel(180, 1, 0);
    await settle(250);
    const s1 = await snap();
    assert.equal(s1.jump, true);
    assert.equal(s1.count, 100, 'single settle mounts at most one page (50->100): ' + JSON.stringify(s1));
    assert.equal(s1.first, 'notice-600');
    assert.equal(s1.writes, 1, 'single page prepend does exactly one scrollTop write');
    if (sampleDir) fs.writeFileSync(path.join(sampleDir, 'desktop-wide-reading.png'), (await win.webContents.capturePage()).toPNG());

    await wheel(320, 12, 12);
    await settle(300);
    const s2 = await snap();
    assert.ok(Number(s2.first.slice(7)) < 600 && s2.count <= 180, 'fast wheel burst expands older cleanly: ' + JSON.stringify(s2));

    await js(() => window.__con.setDraft('发一条回底'));
    await settle(60);
    await js(() => document.querySelector('.composer button[type=submit]').click());
    await settle(200);
    const afterSend = await snap();
    assert.equal(afterSend.jump, false);
    assert.ok(afterSend.gap <= 1, 'desktop own send returns to latest: ' + JSON.stringify(afterSend));

    // 4. Slow backend readOlder arriving while user is actively holding touch stays unmounted until settled
    await js(() => window.__con.loadSlowBackend());
    await settle(200);
    await js(() => {
      const log = document.querySelector('[role=log]');
      const p = new Touch({ identifier: 2, target: log, clientX: 100, clientY: 200 });
      log.dispatchEvent(new TouchEvent('touchstart', { bubbles: true, touches: [p], changedTouches: [p] }));
      log.scrollTop = 20;
    });
    await settle(150);
    assert.equal((await snap()).olderCalls, 1, 'readOlder requested early while moving near top edge');
    await js(() => window.__releaseOlder());
    await settle(100);
    const midMove = await snap();
    assert.equal(midMove.first, 'notice-100', 'slow backend reply stays unmounted while user is still active: ' + JSON.stringify(midMove));
    assert.equal(midMove.count, 50);
    await js(() => {
      const log = document.querySelector('[role=log]');
      const end = new Touch({ identifier: 2, target: log, clientX: 100, clientY: 240 });
      log.dispatchEvent(new TouchEvent('touchend', { bubbles: true, touches: [], changedTouches: [end] }));
      log.dispatchEvent(new Event('scrollend'));
    });
    await settle(150);
    const afterSlow = await snap();
    assert.equal(afterSlow.olderCalls, 1);
    assert.equal(afterSlow.first, 'notice--50', 'slow backend older page mounts once settled: ' + JSON.stringify(afterSlow));

    // 5. All anchors evicted in chat -> zero program scrollTop writes and scrollTop is NOT reset to 0
    await js(() => window.__con.loadNotices700());
    await settle();
    await wheel(220, 3, 20);
    await settle(250);
    await js(() => window.__con.resetWrites());
    const beforeEvict = await snap();
    assert.ok(beforeEvict.top > 50);
    await js(() => window.__con.replaceAllRows());
    await settle(150);
    const afterEvict = await snap();
    assert.equal(afterEvict.writes, 0, 'evicting all anchors must not write scrollTop: ' + JSON.stringify(afterEvict));
    assert.ok(afterEvict.top > 0, 'evicting all anchors must not reset scrollTop to 0: ' + JSON.stringify(afterEvict));

    // 6. Stream + recut + container height shrink while reading (entered via real wheel) preserves top paragraph
    await js(() => window.__con.loadStream());
    await settle(200);
    await wheel(400, 7, 12);
    await settle(280);
    const beforeStream = await js(() => {
      const log = document.querySelector('[role=log]');
      const rect = log.getBoundingClientRect();
      const p = [...log.querySelectorAll('.turn-text p')].find(el => el.getBoundingClientRect().top > rect.top + 20 && el.getBoundingClientRect().bottom < rect.bottom);
      window.__pText = p.textContent;
      return { offset: Math.round((p.getBoundingClientRect().top - rect.top) * 10) / 10, jump: !!document.querySelector('.jump-latest-button') };
    });
    assert.equal(beforeStream.jump, true);
    await js(() => window.__con.resetWrites());
    for (let i = 1; i <= 4; i++) {
      await js(n => window.__con.streamChunk(n), i);
      await settle(60);
    }
    const streamCheck = await js(() => {
      const log = document.querySelector('[role=log]');
      const p = [...log.querySelectorAll('.turn-text p')].find(el => el.textContent === window.__pText);
      return { offset: Math.round((p.getBoundingClientRect().top - log.getBoundingClientRect().top) * 10) / 10, writes: window.__con.programWrites };
    });
    assert.equal(streamCheck.writes, 0, 'streaming below reading anchor must do zero scrollTop writes');
    assert.ok(Math.abs(streamCheck.offset - beforeStream.offset) <= 1, JSON.stringify({ beforeStream, streamCheck }));

    await js(() => window.__con.recutPersist());
    await settle(150);
    await js(() => window.__con.setHeight('520px'));
    await settle(150);
    const afterShrink = await js(() => {
      const log = document.querySelector('[role=log]');
      const p = [...log.querySelectorAll('.turn-text p')].find(el => el.textContent === window.__pText);
      return { offset: Math.round((p.getBoundingClientRect().top - log.getBoundingClientRect().top) * 10) / 10, article: p.closest('[data-chat-message-id]').dataset.chatMessageId };
    });
    assert.ok(afterShrink.article.includes(':timeline:'), JSON.stringify(afterShrink));
    assert.ok(Math.abs(afterShrink.offset - beforeStream.offset) <= 2, 'recut and viewport shrink keep reading paragraph in place: ' + JSON.stringify({ beforeStream, afterShrink }));

    if (sampleDir) {
      win.setContentSize(640, 860);
      await settle(200);
      fs.writeFileSync(path.join(sampleDir, 'desktop-narrow-reading.png'), (await win.webContents.capturePage()).toPNG());
    }

    const readingLine = () => js(() => {
      const log = document.querySelector('[role=log]');
      const rect = log.getBoundingClientRect();
      const p = [...log.querySelectorAll('.turn-text p')].find(el => el.getBoundingClientRect().top > rect.top + 20 && el.getBoundingClientRect().bottom < rect.bottom);
      window.__pText = p.textContent;
      return Math.round((p.getBoundingClientRect().top - rect.top) * 10) / 10;
    });
    const lineOffset = () => js(() => {
      const log = document.querySelector('[role=log]');
      const p = [...log.querySelectorAll('.turn-text p')].find(el => el.textContent === window.__pText);
      return Math.round((p.getBoundingClientRect().top - log.getBoundingClientRect().top) * 10) / 10;
    });
    for (const input of ['wheel', 'PageUp']) {
      for (const [landingFrame, commitFirst] of [[1, false], [1, true], [3, false], [3, true]]) {
        await js(() => window.__con.loadStream());
        await settle(200);
        await wheel(400, 3, 12);
        await settle(280);
        assert.equal((await snap()).jump, true);
        const late = await js((input, landingFrame, commitFirst) => new Promise(resolve => {
          const log = document.querySelector('[role=log]');
          const from = log.scrollTop;
          let scrolls = 0;
          const count = () => { scrolls += 1; };
          log.addEventListener('scroll', count);
          if (input === 'wheel') log.dispatchEvent(new WheelEvent('wheel', { bubbles: true, cancelable: true, deltaY: -400 }));
          else log.dispatchEvent(new KeyboardEvent('keydown', { bubbles: true, key: input }));
          log.dispatchEvent(new Event('scrollend'));
          let frames = 0;
          const land = () => {
            if (++frames < landingFrame) { requestAnimationFrame(land); return; }
            window.__con.resetWrites();
            window.__con.nativeScroll(log, from - 400);
            const landed = log.scrollTop;
            const scrollsBeforeCommit = scrolls;
            if (commitFirst) window.__con.streamChunkNow(1);
            requestAnimationFrame(() => requestAnimationFrame(() => { log.removeEventListener('scroll', count); resolve({ from, landed, scrollsBeforeCommit }); }));
          };
          requestAnimationFrame(land);
        }), input, landingFrame, commitFirst);
        if (!commitFirst) await js(() => window.__con.streamChunkNow(1));
        await settle(60);
        const after = await snap();
        const row = JSON.stringify({ input, landingFrame, commitFirst, ...late, top: after.top, writes: after.writes });
        assert.equal(late.from - late.landed, 400, row);
        if (commitFirst) assert.equal(late.scrollsBeforeCommit, 0, row);
        assert.equal(after.writes, 0, 'movement landing after the previous scrollend counts as the input that caused it: ' + row);
        assert.equal(after.top, late.landed, row);
      }
    }

    await js(() => new Promise(resolve => { let left = 10; const step = () => (--left > 0 ? requestAnimationFrame(step) : resolve()); requestAnimationFrame(step); }));
    const scriptLine = await readingLine();
    await js(() => { const log = document.querySelector('[role=log]'); window.__con.nativeScroll(log, log.scrollTop - 300); });
    await settle(60);
    await js(() => window.__con.resetWrites());
    await js(n => window.__con.streamChunk(n), 2);
    await settle(60);
    const afterScript = { writes: (await snap()).writes, offset: await lineOffset() };
    assert.equal(afterScript.writes, 1, 'a script scroll frames after any input does not move the reading line: the next stream puts it back: ' + JSON.stringify({ scriptLine, afterScript }));
    assert.ok(Math.abs(afterScript.offset - scriptLine) <= 1, JSON.stringify({ scriptLine, afterScript }));

    assert.deepEqual(errors, []);
    console.log('CONSOLIDATION_PASS B1 no-input+process-block guard, B4 idle touch/pointer hold catch-up, still wheel/tap keeps following, B2 edge waits for scrollend + late meeting listener, all 11 notice ids, zero idle bottom writes, K=3 prefetch, wheel slow/fling, desktop own send, slow backend deferred mount verified mid-move, no zero-reset on anchor loss, stream zero-write + recut + shrink, late wheel movement kept, later script scroll put back');
    app.exit(0);
  } catch (error) {
    console.error(error.stack || error);
    app.exit(1);
  }
});
`;

test('chat scroll consolidation behavior contract (items 1-10, B1/B2/B3 guards, and desktop synthetic wheel)', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'chat-scroll-con-'));
  try {
    for (const name of ['home', 'user-data', 'claude', 'tmp']) mkdirSync(path.join(dir, name));
    await build({
      stdin: { contents: ENTRY, resolveDir: renderer, loader: 'jsx' },
      bundle: true,
      outfile: path.join(dir, 'app.js'),
      loader: { '.ttf': 'dataurl', '.otf': 'dataurl', '.woff': 'dataurl', '.woff2': 'dataurl', '.png': 'dataurl', '.svg': 'dataurl' },
      plugins: [{ name: 'assets', setup(b) { b.onResolve({ filter: /^\/assets\// }, args => ({ path: path.join(renderer, 'public', args.path) })); } }],
      logLevel: 'error',
    });
    writeFileSync(path.join(dir, 'index.html'), '<!doctype html><meta charset="utf-8"><link rel="stylesheet" href="app.css"><div id="root"></div><script src="app.js"></script>');
    writeFileSync(path.join(dir, 'driver.cjs'), DRIVER);
    const args = [path.join(dir, 'driver.cjs'), dir];
    if (process.env.CONSOLIDATION_SAMPLE_DIR) args.push(process.env.CONSOLIDATION_SAMPLE_DIR);
    const result = spawnSync(testElectron(), args, {
      env: testElectronEnv({ home: path.join(dir, 'home'), claudeConfig: path.join(dir, 'claude'), tmp: path.join(dir, 'tmp') }),
      encoding: 'utf8',
      timeout: 60000,
    });
    assert.equal(result.status, 0, result.error?.message || result.stdout + result.stderr);
    assert.match(result.stdout, /CONSOLIDATION_PASS/);
    console.log(result.stdout.trim());
  } finally {
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});
