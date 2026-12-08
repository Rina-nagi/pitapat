import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { cpSync, mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { testElectron } from './test-electron.mjs';

const require = createRequire(import.meta.url), { build } = require('esbuild');
const source = fileURLToPath(new URL('../src/', import.meta.url));

const page = String.raw`
import React, { useState } from 'react';
import { createRoot } from 'react-dom/client';
import { flushSync } from 'react-dom';
import TerminalBoard from './TerminalBoard.jsx';
import ApprovalCard from './ApprovalCard.jsx';
import BackgroundTaskDetail from './BackgroundTaskDetail.jsx';
import DeviceLogs from './DeviceLogs.jsx';
import LiveOutput from './LiveOutput.jsx';
import DesktopConversationScroll from './DesktopConversationScroll.jsx';
import ChatMessage from './Conversation.jsx';
import Composer from './Composer.jsx';
import { LOG_POLL_MS } from './deviceLogs.js';
import './theme.css';
import './style.css';
import './conversation.css';
import './composer.css';
import './typography.css';
import './device-page.css';

const date = '2026-10-13T18:00:00Z';
const entry = seq => ({ seq, ts: date, level: 'info', text: '合成日志 · ' + seq + (seq % 5 ? '' : '\n这行更长\n再一行') });
const message = seq => ({ id: String(seq), rowId: seq, role: 'assistant', name: '验收窗口', avatar: './assets/terminal-mouse.png', text: '消息 ' + seq + ' 段落 '.repeat(20), date });
const repeat = (n, fn) => Array.from({ length: n }, (_, index) => fn(index + 1));
let logLast = 200, calls = [], output = 75;
const logClient = { revision: () => 0, async api(route) {
  const q = new URL(route, location.href).searchParams, after = q.get('after');
  calls.push(after);
  const end = after === null ? logLast : Math.min(logLast, Number(after) + Number(q.get('limit')));
  const start = after === null ? Math.max(0, end - Number(q.get('limit'))) : Number(after);
  return { entries: repeat(end - start, n => entry(start + n)), oldest: 1, newest: logLast };
}};
const task = { taskId: 'one', sessionId: 'session', runId: 'run', kind: 'agent' };
const taskApi = async () => ({ ...task, steps: repeat(output, n => ({ type: 'text', text: '任务输出 ' + n, at: date })) });
const longLine = n => '实时第 ' + n + ' 行 ' + '长词用来折行 '.repeat(35);
const liveText = n => repeat(n, longLine).join('\n');
const position = {};
const timeouts = new Map(), ordinarySet = window.setTimeout, ordinaryClear = window.clearTimeout;
let nextTimer = -1;
window.setTimeout = (callback, ms, ...args) => {
  if (ms !== LOG_POLL_MS) return ordinarySet(callback, ms, ...args);
  timeouts.set(nextTimer, () => callback(...args));
  return nextTimer--;
};
window.clearTimeout = id => id < 0 ? timeouts.delete(id) : ordinaryClear(id);
window.feedLogs = (count = 0) => {
  logLast += count;
  for (const [id, run] of [...timeouts]) { timeouts.delete(id); run(); }
};
window.logRequests = calls;
function Fixture() {
  const [which, show] = useState('terminal');
  const [messages, setMessages] = useState(() => repeat(60, n => message(n + 100)));
  const [ledger, setLedger] = useState(null);
  const [approvals, setApprovals] = useState(0);
  const [chat, setChat] = useState(() => repeat(35, n => message(n + 40)));
  const [draftFiles, setDraftFiles] = useState([]);
  const [older, setOlder] = useState(40);
  const [tick, setTick] = useState(0);
  const readOlder = () => { setChat(current => [...repeat(10, n => message(n + 30)), ...current]); setOlder(null); };
  const [live, setLive] = useState(7);
  window.show = show;
  window.addBoard = () => setMessages(current => [...current, message(current.at(-1).rowId + 1)]);
  window.prependBoard = () => setMessages(current => [...repeat(15, n => message(n + 85)), ...current]);
  window.boardLedger = (size, mobile = false, grouped = false, scenario = '') => {
    setApprovals(0);
    setLedger({ key: [size, mobile, scenario].join(':'), mobile });
    setMessages(repeat(size, seq => grouped && seq >= size - 51 && seq <= size - 48 ? {
      ...message(seq), backgroundTask: { action: 'started', sessionId: 's', taskId: 'task-' + seq, description: '后台工作 ' + seq },
    } : scenario ? { ...message(seq), text: '消息 ' + seq } : message(seq)));
    show('terminal');
  };
  window.showApprovals = () => setApprovals(7);
  window.addChat = () => setChat(current => [...current, message(current.at(-1).rowId + 1)]);
  window.flushChat = () => flushSync(window.addChat);
  window.addOutput = () => { output += 8; setTick(current => current + 1); };
  window.addLive = () => setLive(current => current + 1);
  return <div className="desktop" style={{ display: 'grid', gridTemplateColumns: '220px 1fr', height: '100vh' }}>
    <aside className="sidebar"><strong>滚动跟随验收</strong><p>设备 · 本地测试</p></aside>
    <main style={{ display: 'flex', flexDirection: 'column', padding: 'var(--space-6)', minWidth: 0, minHeight: 0 }}>
      {which === 'chat' && <section className="conversation-surface">
        <DesktopConversationScroll scope="test:private" messages={chat} paging={{ older }} readOlder={readOlder} renderComposer={renderAttachments => <Composer value="" recipient="验收窗口" onChange={() => {}} attachmentsAllowed attachments={draftFiles} renderAttachments={renderAttachments} onAddFiles={incoming => { setDraftFiles(current => [...current, ...incoming.map(file => ({ id: file.name, file }))]); return ''; }} onRemoveAttachment={id => setDraftFiles(current => current.filter(attachment => attachment.id !== id))} />}>{rows => rows.map(row => <ChatMessage key={row.id} message={row} />)}</DesktopConversationScroll>
      </section>}
      {which === 'terminal' && <TerminalBoard key={ledger?.key ?? 'position'} mobile={ledger?.mobile} name="合成会话" messages={messages} value="" readingPosition={ledger ? undefined : position}>
        {repeat(approvals, n => <ApprovalCard key={n} name="验收" request={{ requestId: String(n), source: 'mcp', tool: 'sample', title: '确认测试 ' + n }} />)}
      </TerminalBoard>}
      {which === 'task' && <BackgroundTaskDetail api={taskApi} task={task} windowId="one" activeTask={{ lastActivity: tick }} />}
      {which === 'logs' && <DeviceLogs client={logClient} enabled revision={0} agents={{}} workspaces={[]} />}
      {which === 'live' && <div style={{ width: '40ch' }}><LiveOutput text={liveText(live)} /></div>}
    </main>
  </div>;
}
createRoot(document.getElementById('root')).render(<Fixture />);
`;

const driver = String.raw`
const { app, BrowserWindow } = require('electron');
const fs = require('node:fs'), path = require('node:path');
const assert = require('node:assert/strict');
const root = __dirname, isolated = path.join(root, 'home'), user = path.join(root, 'user');
app.setPath('home', isolated); app.setPath('userData', user);
assert.equal(app.getPath('home'), isolated); assert.equal(app.getPath('userData'), user);
app.whenReady().then(async () => {
  const window = new BrowserWindow({ show: false, useContentSize: true, width: 1100, height: 740, webPreferences: { backgroundThrottling: false } });
  if (process.platform === 'win32') { window.setIgnoreMouseEvents(true); window.showInactive(); }
  const errors = [];
  window.webContents.on('console-message', event => { if (event.level === 'error') errors.push(event.message); });
  try {
    await window.loadFile(path.join(root, 'index.html'));
    const run = (fn, ...args) => window.webContents.executeJavaScript('(' + fn + ')(...'+JSON.stringify(args)+')');
    const wait = async (fn, ...args) => {
      for (let i = 0; i < 100; i++) {
        if (await run(fn, ...args)) return;
        await new Promise(resolve => setTimeout(resolve, 20));
      }
      throw Error('not ready: ' + fn + ' ' + args);
    };
    const setScroll = (selector, where) => run((s, w) => {
      const node = document.querySelector(s), end = node.scrollHeight - node.clientHeight;
      const next = w === 'bottom' ? end : end * w;
      const deltaY = next < node.scrollTop ? -120 : 120;
      node.dispatchEvent(new WheelEvent('wheel', { bubbles: true, cancelable: true, deltaY }));
      node.scrollTop = next;
      node.dispatchEvent(new Event('scroll'));
      node.dispatchEvent(new Event('scrollend'));
    }, selector, where);
    const measure = (selector, row, text) => run((s, sel, value) => {
      const node = document.querySelector(s), top = node.getBoundingClientRect().top;
      const rows = [...node.querySelectorAll(sel)];
      const target = value ? rows.find(el => el.textContent === value) : rows.find(el => {
        const rect = el.getBoundingClientRect();
        return rect.bottom > top && rect.top < top + node.clientHeight;
      });
      return { id: target?.dataset.messageId, text: target?.textContent, offset: target?.getBoundingClientRect().top - top, bottom: node.scrollHeight - node.scrollTop - node.clientHeight < 1, count: rows.length };
    }, selector, row, text);
    const boardIds = () => run(() => [...document.querySelectorAll('.board-message')].map(el => Number(el.dataset.messageId)));
    const boardEdge = id => run(value => {
      const node = document.querySelector('.board-stream');
      const next = value === 'bottom' ? node.scrollHeight : 0;
      const deltaY = value === 'bottom' ? 120 : -120;
      const wasAtEdge = value === 'bottom' ? node.scrollHeight - node.scrollTop - node.clientHeight <= 1 : node.scrollTop <= 0;
      node.dispatchEvent(new WheelEvent('wheel', { bubbles: true, cancelable: true, deltaY }));
      if (!wasAtEdge) {
        node.scrollTop = next;
        node.dispatchEvent(new Event('scroll'));
        node.dispatchEvent(new Event('scrollend'));
      }
      const top = node.getBoundingClientRect().top, row = node.querySelector('.board-message');
      return { text: row.textContent, offset: row.getBoundingClientRect().top - top };
    }, id);
    const still = async (selector, row, before) => {
      const after = await measure(selector, row, before.text);
      assert.equal(after.text, before.text);
      assert.ok(Math.abs(after.offset - before.offset) <= 1, JSON.stringify({ selector, before, after }));
      return after;
    };
    const shot = async name => {
      if (process.env.SCROLL_SAMPLE_DIR) fs.writeFileSync(path.join(process.env.SCROLL_SAMPLE_DIR, name + '.png'), (await window.webContents.capturePage()).toPNG());
    };
    const settled = () => run(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));
    const cases = [
      ['chat', '.conversation-content', '[data-chat-message-id]', 'addChat', 0.35],
      ['terminal', '.board-stream', '.board-message', 'addBoard', 0.35],
      ['task', '.background-task-output', 'li', 'addOutput', 0.35],
      ['live', '.activity-live-output', '[data-live-row]', 'addLive', 0.43],
    ];
    for (const [scene, selector, row, append, at] of cases) {
      await wait(() => !!window.show);
      await run(name => show(name), scene);
      await wait((s, r) => { const node = document.querySelector(s); return node?.querySelector(r) && node.scrollHeight > node.clientHeight; }, selector, row);
      if (scene === 'chat') {
        await run(s => { const node = document.querySelector(s); node.dispatchEvent(new WheelEvent('wheel', { bubbles: true, cancelable: true, deltaY: -20 })); node.scrollTop -= 20; window.addChat(); }, selector);
        await wait(() => !!document.querySelector('.jump-latest-button')); await settled();
        const nearBottom = await measure(selector, row);
        assert.equal(nearBottom.bottom, false, 'first small movement away from the bottom survives an incoming message');
        await run(() => window.addChat()); await settled();
        await still(selector, row, nearBottom);
      }
      await setScroll(selector, at); await settled();
      const before = await measure(selector, row);
      assert.ok(before.text && !before.bottom, scene);
      const last = () => run((s, r) => [...document.querySelector(s).querySelectorAll(r)].at(-1)?.textContent, selector, row);
      const appendAndWait = async () => {
        const old = await last(); await run(name => window[name](), append);
        await wait((s, r, value) => [...document.querySelector(s).querySelectorAll(r)].at(-1)?.textContent !== value, selector, row, old);
        await settled();
      };
      if (scene === 'chat') {
        const sameCommit = (toBottom = false) => run((s, bottom) => {
          const node = document.querySelector(s);
          const end = node.scrollHeight - node.clientHeight;
          const start = node.scrollTop;
          node.dispatchEvent(new WheelEvent('wheel', { bubbles: true, cancelable: true, deltaY: bottom ? 120 : -20 }));
          node.scrollTop = bottom ? end : start - 20;
          const moved = node.scrollTop;
          flushChat();
          node.dispatchEvent(new Event('scrollend'));
          return { start, moved, end, after: node.scrollTop, newEnd: node.scrollHeight - node.clientHeight, pixelRatio: devicePixelRatio };
        }, selector, toBottom);
        const up = await sameCommit();
        const down = await sameCommit(true);
        assert.ok(up.moved < up.start && up.newEnd > up.end, JSON.stringify(up));
        assert.equal(up.after, up.moved, 'a new message must not undo an already applied move through history: ' + JSON.stringify(up));
        assert.ok((process.platform === 'win32' ? Math.abs(down.moved - down.end) <= 1 / down.pixelRatio : down.moved === down.end) && down.newEnd > down.end, JSON.stringify(down));
        await wait(() => !document.querySelector('.jump-latest-button'));
        assert.ok((await measure(selector, row)).bottom, 'arriving at the old bottom in the same commit resumes following: ' + JSON.stringify(down));
        await setScroll(selector, at); await settled();
      }
      const reading = await measure(selector, row);
      await appendAndWait(); await still(selector, row, reading);
      if (scene === 'terminal' || scene === 'chat') {
        await run(name => show(name === 'terminal' ? 'chat' : 'none'), scene);
        await wait(s => !document.querySelector(s), selector);
        if (scene === 'terminal') await run(() => prependBoard());
        await run(name => show(name), scene); await wait(s => !!document.querySelector(s), selector); await settled();
        const restored = await measure(selector, row);
        if (scene === 'chat') {
          assert.equal(restored.bottom, true, 'opening ordinary chat starts at the newest bottom');
          await setScroll(selector, at); await settled();
        } else {
          assert.equal(restored.text, reading.text, scene + ': opening again preserves the first visible message');
          await still(selector, row, reading);
          assert.equal(restored.count, 50, 'restoring uses a bounded window around the same row');
          const previousFirst = (await boardIds())[0];
          const atTop = await boardEdge('top');
          await wait(id => Number(document.querySelector('.board-message').dataset.messageId) < id, previousFirst);
          await settled(); await still(selector, row, atTop);
        }
      }
      if (scene === 'chat') {
        await wait(() => !!document.querySelector('.jump-latest-button'));
        await shot('对话区-回到最新');
        const oldest = await measure(selector, row, await run(() => document.querySelector('[data-chat-message-id]').textContent));
        const offsetFromTop = await run(s => document.querySelector(s).scrollTop, selector);
        await setScroll(selector, 0);
        await wait(() => document.querySelector('[data-chat-message-id]').dataset.chatMessageId === '31'); await settled();
        await still(selector, row, { ...oldest, offset: oldest.offset + offsetFromTop });
        await run(() => document.querySelector('.jump-latest-button').click());
        await wait(s => { const n = document.querySelector(s); return n.scrollHeight - n.scrollTop - n.clientHeight < 1; }, selector);
        const addDrafts = async (image = true) => {
          await run(async withImage => {
            const transfer = new DataTransfer();
            if (withImage) {
              const canvas = document.createElement('canvas'); canvas.width = 160; canvas.height = 100;
              const ctx = canvas.getContext('2d'); ctx.fillStyle = 'royalblue'; ctx.fillRect(0, 0, 160, 100); ctx.fillStyle = 'gold'; ctx.fillRect(30, 20, 70, 60);
              transfer.items.add(new File([await new Promise(resolve => canvas.toBlob(resolve))], '草稿图片.png', { type: 'image/png' }));
              transfer.items.add(new File(['只检查草稿，不发送'], '草稿文档.txt', { type: 'text/plain' }));
            } else for (let n = 1; n <= 3; n++) transfer.items.add(new File(['横滚样例'], '长文档' + n + '.txt', { type: 'text/plain' }));
            const picker = document.querySelector('.composer input[type=file]'); picker.files = transfer.files; picker.dispatchEvent(new Event('change', { bubbles: true }));
          }, image);
          await wait(count => document.querySelectorAll('.desktop-private-attachments .attachment-card').length === count, image ? 2 : 5);
          await settled();
        };
        await addDrafts();
        await wait(() => document.querySelector('.desktop-private-attachments img')?.naturalWidth > 0);
        assert.deepEqual(await run(() => {
          const list = document.querySelector('.attachment-list'), last = [...document.querySelectorAll('[data-chat-message-id]')].at(-1), input = document.querySelector('.composer');
          return { oneList: document.querySelectorAll('.attachment-list').length === 1, inShelf: list.parentElement.matches('.desktop-private-attachments'), lastReadable: last.getBoundingClientRect().bottom <= list.getBoundingClientRect().top, aboveInput: list.getBoundingClientRect().bottom <= input.getBoundingClientRect().top };
        }), { oneList: true, inShelf: true, lastReadable: true, aboveInput: true });
        assert.equal((await measure(selector, row)).bottom, true, 'adding drafts while following keeps the actual bottom');
        await shot('桌面附件-贴底末条可读');
        const shelfPoint = await run(() => { const r = document.querySelector('.desktop-private-attachments .attachment-list').getBoundingClientRect(); return { x: r.x + r.width / 2, y: r.y + r.height / 2 }; });
        window.webContents.sendInputEvent({ type: 'mouseWheel', x: Math.round(shelfPoint.x), y: Math.round(shelfPoint.y), deltaX: 0, deltaY: 120, hasPreciseScrollingDeltas: true });
        await wait(() => !!document.querySelector('.jump-latest-button'));
        await settled();
        const shelfReading = await run(s => document.querySelector(s).scrollTop, selector);
        await run(() => window.addChat()); await settled();
        assert.equal(await run(s => document.querySelector(s).scrollTop, selector), shelfReading, 'wheel over draft attachments from the bottom leaves following, so a new message does not pull back');
        await run(() => document.querySelector('.jump-latest-button').click());
        await wait(s => { const n = document.querySelector(s); return n.scrollHeight - n.scrollTop - n.clientHeight < 1; }, selector);
        await setScroll(selector, at); await settled();
        const draftReading = await measure(selector, row);
        for (const remaining of [1, 0]) {
          const point = await run(() => {
            const button = document.querySelector('.desktop-private-attachments .remove-attachment'), r = button.getBoundingClientRect(), x = r.x + r.width / 2, y = r.y + r.height / 2;
            return { x, y, hit: button.contains(document.elementFromPoint(x, y)) };
          });
          assert(point.hit, 'the relocated remove control remains hit-testable');
          for (const type of ['mouseDown', 'mouseUp']) window.webContents.sendInputEvent({ type, x: Math.round(point.x), y: Math.round(point.y), button: 'left', clickCount: 1 });
          await wait(count => document.querySelectorAll('.desktop-private-attachments .attachment-card').length === count, remaining);
          await settled(); await still(selector, row, draftReading);
        }
        await addDrafts(); await still(selector, row, draftReading);
        await shot('桌面附件-上翻透明承载');
        for (const area of ['button', 'beside', 'attachment-space']) {
          await setScroll(selector, at); await settled();
          const beforeWheel = await run(s => document.querySelector(s).scrollTop, selector);
          const point = await run(kind => {
            const button = document.querySelector('.jump-latest-button').getBoundingClientRect(), shelf = document.querySelector('.desktop-private-shelf').getBoundingClientRect(), list = document.querySelector('.desktop-private-attachments').getBoundingClientRect();
            return { x: kind === 'button' ? button.x + button.width / 2 : kind === 'beside' ? shelf.x + shelf.width / 4 : shelf.right - shelf.width / 10, y: kind === 'attachment-space' ? list.y + list.height / 2 : button.y + button.height / 2 };
          }, area);
          window.webContents.sendInputEvent({ type: 'mouseWheel', x: Math.round(point.x), y: Math.round(point.y), deltaX: 0, deltaY: 120, hasPreciseScrollingDeltas: true });
          await wait((s, before) => document.querySelector(s).scrollTop < before, selector, beforeWheel);
          assert.equal((await measure(selector, row)).bottom, false, area + ': wheel scrolls history without jumping to latest');
        }
        await addDrafts(false);
        await wait(() => { const n = document.querySelector('.desktop-private-attachments .attachment-list'); return n.scrollWidth > n.clientWidth; });
        const horizontalReading = await measure(selector, row);
        const point = await run(() => { const r = document.querySelector('.desktop-private-attachments .attachment-list').getBoundingClientRect(); return { x: r.x + r.width / 2, y: r.y + r.height / 2 }; });
        window.webContents.sendInputEvent({ type: 'mouseWheel', x: Math.round(point.x), y: Math.round(point.y), deltaX: -120, deltaY: 0, hasPreciseScrollingDeltas: true });
        await wait(() => document.querySelector('.desktop-private-attachments .attachment-list').scrollLeft > 0);
        await still(selector, row, horizontalReading);
        await run(() => document.querySelector('.composer-textarea').focus());
        for (let n = 0; n < 12 && !await run(() => document.activeElement.matches('.jump-latest-button')); n++) {
          for (const type of ['keyDown', 'keyUp']) window.webContents.sendInputEvent({ type, keyCode: 'Tab', modifiers: ['shift'] });
          await settled();
        }
        assert(await run(() => document.activeElement.matches('.jump-latest-button')), 'native Shift+Tab reaches the relocated jump control');
        await shot('桌面回底-键盘焦点');
        window.webContents.sendInputEvent({ type: 'keyDown', keyCode: 'Enter' });
        window.webContents.sendInputEvent({ type: 'char', keyCode: '\r' });
        window.webContents.sendInputEvent({ type: 'keyUp', keyCode: 'Enter' });
        await wait(s => { const n = document.querySelector(s); return n.scrollHeight - n.scrollTop - n.clientHeight < 1; }, selector);
        console.log('DESKTOP_SHELF_PASS image and file drafts; grow/remove preserve reading; native wheel on button, blank and attachment space; native horizontal scroll and keyboard jump');
      }
      await setScroll(selector, 'bottom'); await settled();
      if (scene === 'terminal') {
        assert.equal((await boardIds()).at(-1), 161, 'the bottom first reconnects to the latest held message');
        await setScroll(selector, 'bottom'); await settled();
      }
      await appendAndWait(); assert.equal((await measure(selector, row)).bottom, true, scene);
      console.log('SCROLL_PASS', scene);
    }
    const board = '.board-stream', boardRow = '.board-message';
    const boardFirst = id => wait(value => document.querySelector('.board-message')?.dataset.messageId === String(value), id);
    const boardTail = id => wait(value => [...document.querySelectorAll('.board-message')].at(-1)?.dataset.messageId === String(value), id);
    const viewport = () => run(() => {
      const node = document.querySelector('.board-stream'), rect = node.getBoundingClientRect();
      return { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2, max: node.scrollHeight - node.clientHeight };
    });
    for (const [size, mobile] of [[200, false], [1000, false], [200, true], [700, false]]) {
      await run((count, phone) => boardLedger(count, phone), size, mobile);
      await wait(id => Number([...document.querySelectorAll('.board-message')].at(-1)?.dataset.messageId) === id, size);
      await settled();
      assert.deepEqual(await boardIds(), Array.from({length: 50}, (_, i) => size - 49 + i));
      assert.equal((await measure(board, boardRow)).bottom, true);
    }
    await shot('终端板-700-贴底');
    for (const [first, last] of [[601, 700], [551, 700], [501, 650]]) {
      const anchor = await boardEdge('top');
      await wait(id => Number(document.querySelector('.board-message').dataset.messageId) === id, first);
      await settled(); await still(board, boardRow, anchor);
      const ids = await boardIds();
      assert.equal(ids.at(-1), last);
      assert.ok(ids.length <= 150);
      if (first === 601) await shot('终端板-700-上翻');
    }
    const beforeAppend = await measure(board, boardRow), beforeIds = await boardIds();
    await run(() => addBoard()); await settled();
    assert.deepEqual(await boardIds(), beforeIds, 'incoming row stays unmounted while the bottom is trimmed');
    await still(board, boardRow, beforeAppend);
    await setScroll(board, 'bottom');
    await wait(() => Number([...document.querySelectorAll('.board-message')].at(-1)?.dataset.messageId) === 700);
    await settled();
    assert.equal((await measure(board, boardRow)).bottom, false, 'a newly exposed tail is not yet the bottom');
    const beforeLatest = await measure(board, boardRow);
    await run(() => addBoard()); await settled();
    await still(board, boardRow, beforeLatest);
    await setScroll(board, 'bottom');
    await wait(() => Number([...document.querySelectorAll('.board-message')].at(-1)?.dataset.messageId) === 702);
    await settled();
    await setScroll(board, 'bottom'); await settled();
    await run(() => addBoard());
    await wait(() => Number([...document.querySelectorAll('.board-message')].at(-1)?.dataset.messageId) === 703);
    await settled(); assert.equal((await measure(board, boardRow)).bottom, true);
    console.log('SCROLL_PASS terminal-window desktop and mobile, 50 initial, 150 reading cap, regains newest before following');
    await run(() => boardLedger(201, false, true));
    await wait(() => !!document.querySelector('[data-message-id="201"] .board-line') && !document.querySelector('[data-message-id="703"]'));
    assert.equal((await boardIds())[0], 150);
    const launch = await run(() => [...document.querySelectorAll('.board-stream .background-task-action')].map(node => ({ heading: node.querySelector('.background-task-action-heading').textContent, rows: [...node.querySelectorAll('.background-task-row')].map(row => row.lastElementChild.textContent) })));
    assert.deepEqual(launch, [{ heading: '4 background agents launched', rows: [150, 151, 152, 153].map(seq => '后台工作 ' + seq) }]);
    const edgeGesture = async (mobile, older, zoom = 1) => {
      const { x, y } = await viewport();
      if (!mobile) {
        window.webContents.sendInputEvent({ type: 'mouseWheel', x: Math.round(x * zoom), y: Math.round(y * zoom), deltaX: 0, deltaY: older ? 600 : -600, hasPreciseScrollingDeltas: true });
        return;
      }
      window.webContents.debugger.attach('1.3');
      try {
        await window.webContents.debugger.sendCommand('Emulation.setTouchEmulationEnabled', { enabled: true });
        await run(() => {
          const node = document.querySelector('.board-stream');
          window.terminalTouches = [];
          for (const type of ['touchstart', 'touchend']) node.addEventListener(type, event => window.terminalTouches.push({ type, trusted: event.isTrusted, y: event.changedTouches[0].clientY }), { once: true });
        });
        const touch = require(process.argv[2])(window.webContents);
        await touch.start([{ x, y }]);
        for (const dy of [5, 24, 48]) {
          await touch.move([{ x, y: y + (older ? dy : -dy) }]);
          await settled();
        }
        await touch.end();
        const hits = await run(() => window.terminalTouches);
        assert.deepEqual(hits.map(hit => [hit.type, hit.trusted]), [['touchstart', true], ['touchend', true]], JSON.stringify({ x, y, hits }));
        assert.ok(Math.abs(hits[1].y - hits[0].y) > 12, JSON.stringify(hits));
      } finally { window.webContents.debugger.detach(); }
    };
    const tailRoom = () => run(() => parseFloat(getComputedStyle(document.querySelector('.board-stream')).paddingBlockEnd));
    const fits = async (mobile, zoom) => {
      window.webContents.setZoomFactor(zoom);
      await run(phone => boardLedger(700, phone, false, 'fits'), mobile);
      await boardFirst(651); await settled();
      assert.equal((await viewport()).max, 0, 'first 50 fit without physical scrolling');
      assert.equal((await boardIds()).length, 50);
      const anchor = await measure(board, boardRow), initialRoom = await tailRoom();
      assert.equal(anchor.id, '651');
      await shot(mobile ? '手机-短消息首屏' : '桌面-短消息首屏');
      await edgeGesture(mobile, true, zoom);
      await boardFirst(601); await settled();
      assert.equal((await boardIds()).length, 100);
      assert.ok((await viewport()).max > 0, 'the older page is now scrollable');
      const restored = await still(board, boardRow, anchor);
      assert.ok(Number((await measure(board, boardRow)).id) < 651, 'older rows are actually visible');
      assert.ok(await tailRoom() > initialRoom, 'reserve only the missing range while reading');
      await shot(mobile ? '手机-短消息上翻' : '桌面-短消息上翻');
      if (mobile) {
        await run(() => showApprovals()); await settled();
        await still(board, boardRow, anchor);
        assert.equal(await tailRoom(), initialRoom, 'extra range is no longer needed once the footer grows');
      } else {
        await edgeGesture(false, false, zoom); await settled();
        assert.equal(await tailRoom(), initialRoom, 'returning to the latest removes the extra range');
        await run(() => addBoard()); await boardTail(701); await settled();
        assert.equal((await measure(board, boardRow)).bottom, true, 'new output follows after returning');
      }
      console.log('TERMINAL_B1_PASS', mobile ? 'touch' : 'wheel', '651→601 with zero initial scroll range; anchor delta=' + (restored.offset - anchor.offset) + ' CSS px; tail cleared');
    };
    const keyboard = async () => {
      window.webContents.setZoomFactor(0.46);
      await run(() => boardLedger(700, false, false, 'keyboard'));
      await boardFirst(651); await settled();
      assert.equal((await viewport()).max, 0, 'keyboard starts with no scroll range');
      await wait(() => document.activeElement.matches('.terminal-board'));
      const press = keyCode => {
        window.webContents.sendInputEvent({ type: 'keyDown', keyCode });
        window.webContents.sendInputEvent({ type: 'keyUp', keyCode });
      };
      press('Tab');
      await wait(() => document.activeElement.matches('.board-stream'));
      const anchor = await measure(board, boardRow);
      press('PageUp');
      await boardFirst(601); await settled();
      await still(board, boardRow, anchor);
      const reading = await measure(board, boardRow);
      assert.ok(Number(reading.id) < 651, 'PageUp reveals older rows');
      press('PageUp');
      await wait(id => {
        const node = document.querySelector('.board-stream'), top = node.getBoundingClientRect().top;
        const first = [...node.querySelectorAll('.board-message')].find(row => row.getBoundingClientRect().bottom > top);
        return Number(first?.dataset.messageId) < id;
      }, Number(reading.id));
      console.log('TERMINAL_KEYBOARD_PASS Tab focuses the log; PageUp loads and then scrolls through older rows');
    };
    const footer = async mobile => {
      window.webContents.setZoomFactor(1);
      await run(phone => boardLedger(700, phone, false, 'footer'), mobile);
      await boardFirst(651); await settled();
      for (const first of [601, 551, 501, 451]) {
        await boardEdge('top'); await boardFirst(first); await settled();
      }
      assert.equal((await boardIds()).at(-1), 600);
      await run(() => showApprovals()); await settled();
      const approvalAnchor = await run(() => {
        const node = document.querySelector('.board-stream'), top = node.getBoundingClientRect().top;
        node.dispatchEvent(new WheelEvent('wheel', { bubbles: true, cancelable: true, deltaY: 120 }));
        node.scrollTop = node.scrollHeight - node.clientHeight - 100;
        node.dispatchEvent(new Event('scroll'));
        node.dispatchEvent(new Event('scrollend'));
        const card = [...node.querySelectorAll('.approval-card')].find(el => el.getBoundingClientRect().bottom > top);
        return { text: card.textContent, offset: card.getBoundingClientRect().top - top };
      });
      await boardTail(650); await settled();
      await still(board, '.approval-card', approvalAnchor);
      assert.equal((await measure(board, boardRow)).text, undefined, 'only approval cards are visible near the bottom');
      assert.equal(await run(() => document.querySelectorAll('.board-stream .approval-card').length), 7);
      await run(() => addBoard()); await settled();
      assert.equal((await boardIds()).at(-1), 650, 'still no live rows while short of the latest');
      await setScroll(board, 'bottom'); await boardTail(700); await settled();
      assert.equal((await boardIds()).length, 150);
      const contents = () => run(() => [...document.querySelector('.board-stream').children].filter(node => node.matches('.board-message, .approval-card')).map(n => n.dataset.approval ? 'card-' + n.dataset.approval : n.dataset.messageId));
      const before = await contents(), cards = Array.from({ length: 7 }, (_, i) => 'card-' + (i + 1));
      assert.deepEqual(before.slice(-8), ['700', ...cards], 'approval cards remain after the messages and in order');
      assert.equal((await measure(board, boardRow)).bottom, true);
      await shot(mobile ? '手机-七卡贴底' : '桌面-七卡贴底');
      await edgeGesture(mobile, false);
      await boardTail(701); await settled();
      await run(() => addBoard()); await boardTail(702); await settled();
      assert.deepEqual((await contents()).slice(-7), cards);
      assert.equal((await measure(board, boardRow)).bottom, true);
      console.log('TERMINAL_B2_PASS', mobile ? 'mobile' : 'desktop', 'footer without visible rows, 600→650→700→701 and follows 702');
    };
    for (const mobile of [false, true]) {
      window.setContentSize(mobile ? 620 : 1440, 900);
      await fits(mobile, 0.46);
      await footer(mobile);
    }
    window.setContentSize(1440, 900);
    await keyboard();
    window.webContents.setZoomFactor(1);
    window.setContentSize(1100, 740);
    await run(() => show('logs'));
    const logs = '.device-log-rows', logRow = '[data-log-seq]';
    const logEnd = async seq => wait(value => document.querySelector('.device-log-row:last-child')?.dataset.logSeq === String(value), seq);
    await logEnd(200);
    for (let i = 2; i <= 10; i++) { await run(() => feedLogs(200)); await logEnd(i * 200); }
    assert.equal((await measure(logs, logRow)).count, 2000);
    await setScroll(logs, 0.45); await settled(); const before = await measure(logs, logRow);
    assert.ok(before.text && !before.bottom);
    await shot('设备日志-上翻');
    await run(() => feedLogs(3)); await logEnd(2003); await settled();
    const after = await still(logs, logRow, before);
    assert.equal(after.count, 2000); assert.equal(await run(() => document.querySelector('[data-log-seq]').dataset.logSeq), '4');
    await shot('设备日志-新日志到账');
    console.log('SCROLL_PASS logs surviving first row keeps its offset');
    const readNearStart = () => run(s => {
      const node = document.querySelector(s), second = node.querySelector('[data-log-seq]:nth-child(2)');
      const next = second.offsetTop - node.querySelector('[data-log-seq]').offsetTop - 1;
      node.dispatchEvent(new WheelEvent('wheel', { bubbles: true, cancelable: true, deltaY: next < node.scrollTop ? -120 : 120 }));
      node.scrollTop = next;
      node.dispatchEvent(new Event('scroll'));
      node.dispatchEvent(new Event('scrollend'));
    }, logs);
    const visibleLogRows = () => run(s => {
      const n = document.querySelector(s), top = n.getBoundingClientRect().top;
      return [...n.querySelectorAll('[data-log-seq]')].filter(el => { const r = el.getBoundingClientRect(); return r.bottom > top && r.top < top + n.clientHeight; }).map(el => ({ seq: Number(el.dataset.logSeq), text: el.textContent, offset: el.getBoundingClientRect().top - top }));
    }, logs);
    await readNearStart(); await settled();
    const [leaving, surviving] = await visibleLogRows();
    const trim = leaving.seq - 3;
    await run(count => feedLogs(count), trim); await logEnd(2003 + trim); await settled();
    assert.equal(await run(seq => !!document.querySelector('[data-log-seq="' + seq + '"]'), leaving.seq), false);
    assert.equal((await visibleLogRows())[0].seq, surviving.seq);
    assert.equal(await run(() => Number(document.querySelector('[data-log-seq]').dataset.logSeq)), surviving.seq);
    assert.equal(await run(s => document.querySelector(s).scrollTop, logs), 0);
    console.log('SCROLL_PASS logs first remaining visible row anchors at the physical top');
    await readNearStart(); await settled();
    const evicted = await visibleLogRows();
    await run(() => feedLogs(100)); await logEnd(2103 + trim); await settled();
    assert.ok((await visibleLogRows()).every(row => row.seq > evicted.at(-1).seq));
    assert.equal(await run(s => document.querySelector(s).scrollTop, logs), 0);
    console.log('SCROLL_PASS logs all visible rows evicted stops at the new start');
    await setScroll(logs, 'bottom'); await settled();
    await run(() => feedLogs(2)); await logEnd(2105 + trim); await settled();
    assert.equal((await measure(logs, logRow)).bottom, true);
    assert.equal(await run(() => logRequests.at(-1)), String(2103 + trim));
    assert.deepEqual(errors, []);
    app.exit(0);
  } catch (error) { console.error(error, errors); app.exit(1); }
});
`;

test('desktop output surfaces preserve a visible row on append and resume at the bottom', async () => {
  const directory = mkdtempSync(path.join(tmpdir(), 'desktop-scroll-follow-'));
  try {
    for (const name of ['home', 'user']) mkdirSync(path.join(directory, name));
    const assets = path.join(source, '../public/assets');
    mkdirSync(path.join(directory, 'assets'));
    cpSync(path.join(assets, 'terminal-mouse.png'), path.join(directory, 'assets/terminal-mouse.png'));
    cpSync(path.join(source, '../test/touch-input.cjs'), path.join(directory, 'touch-input.cjs'));
    await build({ stdin: { contents: page, resolveDir: source, loader: 'jsx' }, bundle: true, outfile: path.join(directory, 'page.js'), loader: { '.ttf': 'dataurl', '.otf': 'dataurl', '.woff2': 'dataurl', '.woff': 'dataurl', '.png': 'dataurl', '.svg': 'dataurl' }, plugins: [{ name: 'public-assets', setup(builder) { builder.onResolve({ filter: /^\/assets\// }, args => ({ path: path.join(assets, path.basename(args.path)) })); } }], logLevel: 'error' });
    writeFileSync(path.join(directory, 'index.html'), '<!doctype html><html><meta charset="utf-8"><link rel="stylesheet" href="page.css"><div id="root"></div><script src="page.js"></script></html>');
    writeFileSync(path.join(directory, 'driver.cjs'), driver);
    const result = spawnSync(testElectron(), [path.join(directory, 'driver.cjs'), path.join(directory, 'touch-input.cjs')], { encoding: 'utf8', timeout: 45000 });
    assert.equal(result.status, 0, result.error?.message || result.stdout + result.stderr);
    assert.match(result.stdout, /SCROLL_PASS chat[\s\S]+SCROLL_PASS terminal[\s\S]+SCROLL_PASS task[\s\S]+SCROLL_PASS live[\s\S]+SCROLL_PASS logs/);
    assert.match(result.stdout, /TERMINAL_B1_PASS wheel[\s\S]+TERMINAL_B2_PASS desktop[\s\S]+TERMINAL_B1_PASS touch[\s\S]+TERMINAL_B2_PASS mobile[\s\S]+TERMINAL_KEYBOARD_PASS/);
    assert.match(result.stdout, /DESKTOP_SHELF_PASS image and file drafts/);
    console.log(result.stdout.trim());
  } finally { rmSync(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); }
});
