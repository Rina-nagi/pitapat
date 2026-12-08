import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { testElectron, testElectronEnv } from './test-electron.mjs';

const require = createRequire(import.meta.url), { build } = require('esbuild');
const source = fileURLToPath(new URL('../src/', import.meta.url));
const page = String.raw`
import React, { useState } from 'react';
import { createRoot } from 'react-dom/client';
import DesktopConversationScroll from './DesktopConversationScroll.jsx';
import ChatMessage from './Conversation.jsx';
import { emptyRoom, roomEvent } from './roomEvents.js';
import { mergeStoredMessage } from './storedMessage.js';
import { conversationMessageTimeline } from './messageTimeline.js';
const epoch = Date.now() - 30000;
const at = seconds => new Date(epoch + seconds * 1000).toISOString();
const paragraphs = label => Array.from({ length: 180 }, (_, index) => label + ' ' + (index + 1) + '：正在阅读的内容，消息刷新后仍应留在原位。').join('\n\n');
function initialRoom() {
  let room = { ...emptyRoom('sample'), state: 'busy', messages: Array.from({ length: 55 }, (_, index) => ({ id: 'older-' + index, rowId: index + 1, role: 'assistant', date: at(index - 100), phase: 'done', text: 'Earlier message ' + index })) };
  for (const event of [
    { type: 'chunk', text: paragraphs('第一段'), ts: at(0), turnId: 'turn' },
    { type: 'tool', phase: 'start', id: 'first-tool', name: 'Read', ts: at(2), turnId: 'turn' },
    { type: 'tool', phase: 'end', id: 'first-tool', output: 'Result', ts: at(3), turnId: 'turn' },
    { type: 'chunk', text: paragraphs('第二段'), ts: at(5), turnId: 'turn' },
  ]) room = roomEvent(room, event);
  return room;
}
function Fixture() {
  const [room, setRoom] = useState(initialRoom);
  const messages = conversationMessageTimeline(room.messages, null, room.active);
  const live = messages.findLast(row => (row.timelineSegment?.sourceId ?? row.id) === room.active);
  window.probe = {
    active: room.active,
    append: () => setRoom(current => roomEvent(current, { type: 'chunk', text: '\n\nOrdinary addition', ts: at(10), turnId: 'turn' })),
    send: () => setRoom(current => mergeStoredMessage(current, { id: 9001, role: 'user', content: 'An interjection', ts: at(7), metadata: { clientMessageId: 'own-message' } })),
    delivery: () => setRoom(current => roomEvent(current, { type: 'delivery', delivery: 'group', text: 'A delivered message', ts: at(7) })),
    progress: () => setRoom(current => roomEvent(current, { type: 'tool', phase: 'start', id: 'next-tool', name: 'Read', ts: at(10), turnId: 'turn' })),
    split: () => setRoom(current => roomEvent(current, { type: 'delivery', delivery: 'group', text: 'Existing separator', ts: at(4) })),
    recut: () => setRoom(current => roomEvent(current, { type: 'delivery', delivery: 'group', text: 'Earlier separator', ts: at(1) })),
  };
  return <main style={{ height: '100vh', display: 'flex', flexDirection: 'column' }}><section className="conversation-surface"><DesktopConversationScroll scope="resegment-test" messages={messages}>{rows => rows.map(row => <ChatMessage key={row.id} message={row} activity={row.id === live?.id ? room.activity : null} />)}</DesktopConversationScroll></section></main>;
}
createRoot(document.getElementById('root')).render(<Fixture />);
`;

const driver = String.raw`
const { app, BrowserWindow } = require('electron');
const assert = require('node:assert/strict');
const fs = require('node:fs'), path = require('node:path');
const root = __dirname;
for (const key of ['home', 'appData', 'userData', 'sessionData']) {
  const directory = path.join(root, key);
  fs.mkdirSync(directory, { recursive: true });
  app.setPath(key, directory);
  assert.equal(app.getPath(key), directory);
}
app.on('window-all-closed', () => {});
app.whenReady().then(async () => {
  try {
    for (const scene of ['append', 'send', 'delivery', 'recut']) {
      const win = new BrowserWindow({ show: false, useContentSize: true, width: 1100, height: 800, webPreferences: { backgroundThrottling: false, partition: 'reading-' + scene } });
      const errors = [];
      win.webContents.on('console-message', event => { if (event.level === 'error') errors.push(event.message); });
      const run = (fn, ...args) => win.webContents.executeJavaScript('(' + fn + ')(...' + JSON.stringify(args) + ')');
      const settle = () => run(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
      const wait = async fn => {
        for (let index = 0; index < 100; index++) { if (await run(fn)) return; await new Promise(resolve => setTimeout(resolve, 20)); }
        throw Error('not ready: ' + fn);
      };
      await win.loadFile(path.join(root, 'index.html'));
      await wait(() => !!window.probe && document.querySelectorAll('.turn-text p').length >= 360);
      await run(() => document.fonts.ready); await settle();
      if (scene === 'recut') { await run(() => probe.split()); await settle(); }
      await run(label => {
        const node = document.querySelector('[role=log]');
        const paragraph = [...node.querySelectorAll('.turn-text p')].find(row => row.textContent.startsWith(label + ' 80：'));
        window.anchorText = paragraph.textContent;
        node.dispatchEvent(new WheelEvent('wheel', { bubbles: true, cancelable: true, deltaY: -120 }));
        node.scrollTop += paragraph.getBoundingClientRect().top - node.getBoundingClientRect().top;
        node.dispatchEvent(new Event('scroll'));
        node.dispatchEvent(new Event('scrollend'));
        window.originalArticle = paragraph.closest('[data-chat-message-id]');
      }, scene === 'recut' ? '第二段' : '第一段');
      await settle();
      const state = () => run(() => {
        const node = document.querySelector('[role=log]');
        const paragraph = [...node.querySelectorAll('.turn-text p')].find(row => row.textContent === window.anchorText);
        const article = paragraph?.closest('[data-chat-message-id]');
        return { top: node.scrollTop, offset: paragraph?.getBoundingClientRect().top - node.getBoundingClientRect().top, article: article?.dataset.chatMessageId, originalConnected: window.originalArticle.isConnected, ids: [...node.querySelectorAll('[data-chat-message-id]')].map(row => row.dataset.chatMessageId) };
      });
      const before = await state();
      assert.ok(before.top > 0 && Number.isFinite(before.offset));
      const shot = async suffix => {
        if (process.env.SCROLL_SAMPLE_DIR && scene === 'send') fs.writeFileSync(path.join(process.env.SCROLL_SAMPLE_DIR, 'resegment-' + scene + '-' + suffix + '.png'), (await win.webContents.capturePage()).toPNG());
      };
      await shot('before');
      await run(action => probe[action](), scene);
      await settle();
      if (scene === 'send' || scene === 'delivery') {
        assert.ok(Math.abs((await state()).offset - before.offset) <= 1, scene + ': inserting a tail message preserves reading');
        await run(() => probe.progress()); await settle();
      }
      const after = await state();
      await shot('after');
      assert.ok(Math.abs(after.offset - before.offset) <= 1, scene + ': the same paragraph stays in place after projection changes: ' + JSON.stringify({ before, after }));
      if (scene === 'append') assert.equal(after.article, before.article);
      else {
        assert.notEqual(after.article, before.article);
        assert.equal(after.originalConnected, scene === 'recut', 'a surviving segment shell can now contain different content');
        assert.ok(after.ids.includes(probeId(after.article, scene === 'recut' ? 1 : 0)), 'the preceding segment remains rendered');
      }
      assert.deepEqual(errors, []);
      console.log('CHAT_RESEGMENT_PASS', scene, 'same paragraph retained; anchor delta=' + (after.offset - before.offset));
      win.destroy();
    }
    app.exit(0);
  } catch (error) { console.error(error.stack); app.exit(1); }
});
function probeId(id, segment) { return id.replace(/:timeline:\d+$/, ':timeline:' + segment); }
`;

test('chat reading follows the same content when interjections replace or renumber timeline segments', async () => {
  const directory = mkdtempSync(path.join(tmpdir(), 'chat-resegment-'));
  try {
    const assets = path.join(source, '../public/assets');
    const styles = [...readFileSync(path.join(source, 'main.jsx'), 'utf8').matchAll(/import '([^']+\.css)'/g)].map(([, file]) => `import ${JSON.stringify(path.join(source, file))};`);
    await build({ stdin: { contents: page + '\n' + styles.join('\n'), resolveDir: source, loader: 'jsx' }, bundle: true, outfile: path.join(directory, 'page.js'), loader: { '.ttf': 'dataurl', '.otf': 'dataurl', '.woff': 'dataurl', '.woff2': 'dataurl' }, plugins: [{ name: 'public-assets', setup(builder) { builder.onResolve({ filter: /^\/assets\// }, args => ({ path: path.join(source, '../public', args.path) })); } }], logLevel: 'error' });
    cpSync(assets, path.join(directory, 'assets'), { recursive: true });
    writeFileSync(path.join(directory, 'index.html'), '<!doctype html><meta charset="utf-8"><link rel="stylesheet" href="page.css"><div id="root"></div><script src="page.js"></script>');
    writeFileSync(path.join(directory, 'driver.cjs'), driver);
    const result = spawnSync(testElectron(), [path.join(directory, 'driver.cjs')], { env: testElectronEnv({ home: path.join(directory, 'home'), tmp: directory, extra: process.env.SCROLL_SAMPLE_DIR ? { SCROLL_SAMPLE_DIR: process.env.SCROLL_SAMPLE_DIR } : undefined }), encoding: 'utf8', timeout: 30000 });
    assert.equal(result.status, 0, result.error?.message || result.stdout + result.stderr);
    for (const scene of ['append', 'send', 'delivery', 'recut']) assert.match(result.stdout, new RegExp('CHAT_RESEGMENT_PASS ' + scene));
    console.log(result.stdout.trim());
  } finally { rmSync(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); }
});
