import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { testElectron, testElectronEnv } from './test-electron.mjs';
import { emptyHeld, mergeLatest, prependPage, trim, PAGE_CAP_ROWS } from '../src/pagedHistory.js';

const require = createRequire(import.meta.url);
const { build } = require('esbuild');
const renderer = fileURLToPath(new URL('..', import.meta.url));

const ENTRY = `
import React, { useState } from 'react';
import { createRoot } from 'react-dom/client';
import MobileConversation from './mobile/MobileConversation.jsx';
import { MobileHomeGroup } from './mobile/MobileGroups.jsx';
import { rememberKey, readRemembered, writeRemembered } from './src/scrollFollow.js';
import './src/theme.css';
import './src/typography.css';
import './src/conversation.css';
import './src/home-group.css';
import './mobile/mobile.css';
import './mobile/mobile-conversation.css';
import './mobile/mobile-groups.css';

const para = (label, n = 18) => Array.from({ length: n }, (_, i) => label + ' 段落 ' + (i + 1) + ' 占位文本用来拉开消息高度。').join('\\n\\n');
const splitBase = () => [
  { id: 'anchor', rowId: 1, role: 'assistant', text: para('前置消息', 12), date: '2026-01-01T00:00:00Z', phase: 'done' },
  {
    id: 'reply', rowId: 2, role: 'assistant', text: '', date: '2026-01-01T00:00:01Z', phase: 'done',
    turn: {
      id: 't-split', startedAt: '2026-01-01T00:00:01Z', durationMs: 4000,
      items: [
        { type: 'text', id: 'seg0', text: para('第一段内容', 20), startedAt: '2026-01-01T00:00:01Z' },
        { type: 'text', id: 'seg1', text: para('第二段内容', 20), startedAt: '2026-01-01T00:00:03Z' },
      ],
    },
  },
  { id: 'interjection', rowId: 3, role: 'user', text: '中间插话', date: '2026-01-01T00:00:02Z', phase: 'done' },
];

const client = { deviceId: 'restore-dev', key: (...parts) => parts.join(':'), revision: () => 1 };

function Harness() {
  const [scene, setScene] = useState('dm');
  const [mounted, setMounted] = useState(true);
  const [gen, setGen] = useState(0);
  const [messages, setMessages] = useState(splitBase);
  const [homeMessages, setHomeMessages] = useState([{ id: 'h1', homeMessageId: 'hm1', sender: 'm', displayName: '妈', content: '家里消息', time: '2026-01-01T00:00:00Z', system: false, attachments: [] }]);
  const [paging, setPaging] = useState({ older: null, reading: false, failed: false, unsupported: false });
  const [reads, setReads] = useState(0);
  const [kept, setKept] = useState([]);
  const readOlder = () => {
    setReads(count => count + 1);
    const handler = window.__onReadOlder;
    if (handler) handler();
  };
  const crew = {
    agents: { one: { displayName: 'One', state: 'idle' } },
    rooms: { one: { messages, paging, approvals: {}, disconnected: false, approvalsReady: true } },
    avatars: {},
    profile: { name: '你' },
    transport: 'ready',
    readOlder,
    noteKeep: (_id, ids) => setKept(ids),
    loadAttachment: async () => new Blob(),
    answerApproval() {},
  };
  const home = {
    kind: 'external', enabled: true, connected: true, name: '家里', members: ['妈'],
    messages: homeMessages, outbox: [], unread: 0, draft: '', disconnectedAt: null,
    paging, loadOlder: readOlder, noteKeep: ids => setKept(ids), setDraft() {}, send: () => true, retry: () => true,
  };
  window.__test = {
    rememberKey, readRemembered, writeRemembered,
    splitBase,
    get reads() { return reads; },
    get kept() { return kept; },
    setScene: next => { setScene(next); setReads(0); setGen(g => g + 1); },
    setMessages,
    setHomeMessages,
    setPaging,
    resetReads: () => setReads(0),
    unmount: () => setMounted(false),
    remount: () => { setGen(g => g + 1); setMounted(true); },
  };
  return <main className="mobile-shell">{mounted && (scene === 'home'
    ? <MobileHomeGroup key={gen} group={home} sideWindows={[]} client={client} />
    : <MobileConversation key={gen} crew={crew} client={client} selected="one" connected draft="" onChange={() => {}} pending={false} onSend={async () => true} attachments={[]} onAddFiles={() => {}} onRemoveAttachment={() => {}} />)}</main>;
}

createRoot(document.getElementById('root')).render(<Harness />);
`;

const DRIVER = String.raw`
const { app, BrowserWindow } = require('electron');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const dir = process.argv[2];
for (const name of ['home', 'user-data']) fs.mkdirSync(path.join(dir, name), { recursive: true });
app.setPath('home', path.join(dir, 'home'));
app.setPath('userData', path.join(dir, 'user-data'));
const delay = ms => new Promise(resolve => setTimeout(resolve, ms));

app.whenReady().then(async () => {
  try {
    const win = new BrowserWindow({ show: false, useContentSize: true, width: 390, height: 844, webPreferences: { sandbox: true, backgroundThrottling: false } });
    const errors = [];
    win.webContents.on('console-message', event => { if (event.level === 'error') errors.push(event.message); });
    const js = (fn, ...args) => win.webContents.executeJavaScript('(' + fn + ')(...' + JSON.stringify(args) + ')');
    const settle = async () => { await delay(80); await js(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))); };
    await win.loadFile(path.join(dir, 'index.html'));
    await settle();

    const dmKey = await js(() => window.__test.rememberKey('restore-dev', 'one'));

    // 1. Leave viewing second timeline segment -> returns to second segment (R3-B2) and zero badge (B4)
    await js(() => {
      const log = document.querySelector('[role=log]');
      const seg1 = log.querySelector('[data-chat-message-id="reply:timeline:1"]');
      log.dispatchEvent(new WheelEvent('wheel', { bubbles: true, cancelable: true, deltaY: -120 }));
      log.scrollTop += seg1.getBoundingClientRect().top - log.getBoundingClientRect().top + 40;
      log.dispatchEvent(new Event('scroll'));
      log.dispatchEvent(new Event('scrollend'));
    });
    await settle();
    await js(() => window.__test.unmount());
    await settle();
    const savedSeg1 = await js(key => JSON.parse(localStorage.getItem(key)), dmKey);
    assert.equal(savedSeg1.id, 2);
    assert.equal(savedSeg1.seg, 1);
    await js(() => window.__test.remount());
    await settle();
    const backSeg1 = await js(() => {
      const log = document.querySelector('[role=log]');
      const seg1 = log.querySelector('[data-chat-message-id="reply:timeline:1"]');
      return { offset: seg1.getBoundingClientRect().top - log.getBoundingClientRect().top, badge: document.querySelector('.jump-latest-badge')?.textContent || '' };
    });
    assert.ok(Math.abs(backSeg1.offset - (-40)) <= 2, JSON.stringify(backSeg1));
    assert.equal(backSeg1.badge, '');

    // 2. Returning with a new split reply + interjection counts deduplicated source messages; own interjection excluded
    await js(() => window.__test.unmount());
    await settle();
    await js(key => {
      window.__test.writeRemembered(key, { id: 1, off: 20, bottom: false, last: 1, seg: 0 });
      window.__test.setMessages([
        { id: 'seen', rowId: 1, role: 'assistant', text: '旧消息\n'.repeat(20), date: '2026-01-01T00:00:00Z', phase: 'done' },
        {
          id: 'newreply', rowId: 2, role: 'assistant', text: '', date: '2026-01-01T00:00:01Z', phase: 'done',
          turn: {
            id: 't-new', startedAt: '2026-01-01T00:00:01Z', durationMs: 3000,
            items: [
              { type: 'text', id: 'ns0', text: '新回复前段\n'.repeat(15), startedAt: '2026-01-01T00:00:01Z' },
              { type: 'text', id: 'ns1', text: '新回复后段\n'.repeat(15), startedAt: '2026-01-01T00:00:03Z' },
            ],
          },
        },
        { id: 'newint', rowId: 3, role: 'user', text: '他端插话', date: '2026-01-01T00:00:02Z', phase: 'done' },
      ]);
      window.__test.remount();
    }, dmKey);
    await settle();
    assert.equal(await js(() => document.querySelector('.jump-latest-badge')?.textContent || ''), '2');

    // 3. Hunting missing anchor up to 3 pages max (with 5 pages available) -> resets to bottom
    await js(() => window.__test.unmount());
    await settle();
    await js(key => {
      window.__test.writeRemembered(key, { id: 99999, off: 20, bottom: false, last: 99999, seg: 0 });
      let page = 0;
      window.__onReadOlder = () => {
        page += 1;
        window.__test.setMessages(cur => [{ id: 'older-' + page, rowId: 500 - page, role: 'assistant', text: '更早页 ' + page, date: '2026-01-01T00:00:00Z', phase: 'done' }, ...cur]);
        window.__test.setPaging({ older: page < 5 ? 'T' + page : null, reading: false, failed: false, unsupported: false });
      };
      window.__test.resetReads();
      window.__test.setMessages([{ id: 'm800', rowId: 800, role: 'assistant', text: '最新一条\n'.repeat(30), date: '2026-01-01T00:01:00Z', phase: 'done' }]);
      window.__test.setPaging({ older: 'T0', reading: false, failed: false, unsupported: false });
      window.__test.remount();
    }, dmKey);
    await delay(250);
    await settle();
    const hunted = await js(() => {
      const log = document.querySelector('[role=log]');
      return { reads: window.__test.reads, gap: log.scrollHeight - log.scrollTop - log.clientHeight, jumping: !!document.querySelector('.jump-latest-button') };
    });
    assert.equal(hunted.reads, 3);
    assert.ok(hunted.gap <= 1 && !hunted.jumping, JSON.stringify(hunted));

    // 4. Hunting finds split anchor on older page -> lands on saved segment 1
    await js(() => window.__test.unmount());
    await settle();
    await js(key => {
      window.__test.writeRemembered(key, { id: 2, off: 40, bottom: false, last: 3, seg: 1 });
      const full = window.__test.splitBase();
      window.__onReadOlder = () => {
        window.__test.setMessages(full);
        window.__test.setPaging({ older: null, reading: false, failed: false, unsupported: false });
      };
      window.__test.resetReads();
      window.__test.setMessages(full.filter(item => item.rowId !== 2));
      window.__test.setPaging({ older: 'T-split', reading: false, failed: false, unsupported: false });
      window.__test.remount();
    }, dmKey);
    await delay(200);
    await settle();
    const huntSeg = await js(() => {
      const log = document.querySelector('[role=log]');
      const seg1 = log.querySelector('[data-chat-message-id="reply:timeline:1"]');
      return { reads: window.__test.reads, offset: seg1.getBoundingClientRect().top - log.getBoundingClientRect().top };
    });
    assert.equal(huntSeg.reads, 1);
    assert.ok(Math.abs(huntSeg.offset - 40) <= 2, JSON.stringify(huntSeg));

    // 5. Home group missing anchor -> goes straight to bottom without reading older (B5)
    await js(() => window.__test.unmount());
    await settle();
    const homeKey = await js(() => window.__test.rememberKey('restore-dev', 'home'));
    await js(key => {
      window.__onReadOlder = null;
      window.__test.writeRemembered(key, { id: 'gone-home', off: 20, bottom: false, last: 'gone-home', seg: 0 });
      window.__test.setScene('home');
      window.__test.setPaging({ older: 'older-home', reading: false, failed: false, unsupported: false });
      window.__test.remount();
    }, homeKey);
    await settle();
    assert.equal(await js(() => window.__test.reads), 0);
    assert.equal(await js(() => !!document.querySelector('.jump-latest-button')), false);

    // 6. QuotaExceededError on write -> in-memory map still wins over stale localStorage
    const quotaWinner = await js(() => {
      localStorage.setItem('k-quota', JSON.stringify({ id: 100, off: 10, bottom: false, last: 200 }));
      const original = Storage.prototype.setItem;
      Storage.prototype.setItem = () => { throw new Error('QuotaExceededError'); };
      try {
        window.__test.writeRemembered('k-quota', { id: 250, off: 30, bottom: false, last: 300 });
        return window.__test.readRemembered('k-quota').id;
      } finally {
        Storage.prototype.setItem = original;
      }
    });
    assert.equal(quotaWinner, 250);

    // 7. Visible rows reported to reportKeep protect oldest segment in pagedHistory.trim
    await js(() => {
      window.__test.unmount();
      window.__test.setScene('dm');
      window.__test.setPaging({ older: null, reading: false, failed: false, unsupported: false });
      window.__test.setMessages(Array.from({ length: 12 }, (_, i) => ({ id: 'k' + (i + 1), rowId: i + 1, role: 'assistant', text: '保护行 ' + (i + 1) + '\n'.repeat(8), date: '2026-01-01T00:00:' + String(i).padStart(2, '0') + 'Z', phase: 'done' })));
      window.__test.remount();
    });
    await settle();
    await js(() => {
      const log = document.querySelector('[role=log]');
      log.dispatchEvent(new WheelEvent('wheel', { bubbles: true, cancelable: true, deltaY: -120 }));
      log.scrollTop = 0;
      log.dispatchEvent(new Event('scroll'));
      log.dispatchEvent(new Event('scrollend'));
    });
    await settle();
    const keptIds = await js(() => window.__test.kept);
    assert.ok(keptIds.includes(1), JSON.stringify(keptIds));
    assert.deepEqual(errors, []);
    fs.writeFileSync(path.join(dir, 'kept.json'), JSON.stringify(keptIds));
    app.exit(0);
  } catch (error) {
    console.error(error.stack || error);
    app.exit(1);
  }
});
`;

test('scroll restore behavior: split segments, deduped badge, 3-page hunt cap, home missing bottom, quota fallback, and keepIds trim protection', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'scroll-restore-behavior-'));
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
    const result = spawnSync(testElectron(), [path.join(dir, 'driver.cjs'), dir], {
      env: testElectronEnv({ home: path.join(dir, 'home'), claudeConfig: path.join(dir, 'claude'), tmp: path.join(dir, 'tmp') }),
      encoding: 'utf8',
      timeout: 45000,
    });
    assert.equal(result.status, 0, result.error?.message || result.stdout + result.stderr);
    const keptIds = JSON.parse(require('node:fs').readFileSync(path.join(dir, 'kept.json'), 'utf8'));
    const idOf = row => row.id;
    const page = b => ({ messages: Array.from({ length: 200 }, (_, i) => ({ id: b - 199 + i })), older: b - 200 > 0 ? 'b' + (b - 200) : null });
    const buildHeld = () => {
      let held = mergeLatest(emptyHeld(), page(1200).messages, 'b1000', idOf);
      for (const b of [1000, 800, 600, 400, 200]) held = prependPage(held, page(b), idOf);
      return held;
    };
    const kept = trim(buildHeld(), idOf, new Set(keptIds));
    assert.ok(kept.rows.length > PAGE_CAP_ROWS && kept.rows.some(r => r.id === 1));
    const unprotected = trim(buildHeld(), idOf, new Set());
    assert.ok(unprotected.rows.length <= PAGE_CAP_ROWS && !unprotected.rows.some(r => r.id === 1));
  } finally {
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});
