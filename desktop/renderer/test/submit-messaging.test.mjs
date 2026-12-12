import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { testElectron, testElectronEnv } from './test-electron.mjs';
import { viteFileUrl } from './vite-file-url.mjs';

const { build } = createRequire(import.meta.url)('esbuild');
const renderer = fileURLToPath(new URL('..', import.meta.url));

function mobileFailures() {
  const { click, fill, key, wait, check, respond, count, textButton, draft, step, attach } = window.actions;
  const mobile = '.mobile-composer textarea', board = '.board-composer textarea';
  const button = '.mobile-send';
  const notice = '.mobile-notice';
  return (async () => {
    await click('[data-window="one"]');
    await step('mobile private failure preserves draft and global notice', async () => {
      await fill(mobile, 'Private draft'); await attach('.mobile-image-picker');
      const remove = () => document.querySelector('.mobile-conversation .remove-attachment');
      await wait(remove); await click(button, 2);
      await respond('/one/chat', false, 1);
      await wait(() => draft(mobile) === 'Private draft' && !document.querySelector(mobile).disabled && document.querySelector(notice)?.textContent.includes('Fixture write refused'));
      check(remove()?.getAttribute('aria-label') === '移除 fixture.png', 'failed send dropped attachment');
      await click(button, 2); await respond('/one/chat', true, 2);
      await wait(() => draft(mobile) === '' && !remove());
      await click('[aria-label="关闭提示"]');
    });
    await step('mobile command failure preserves draft and composer error', async () => {
      await click('[aria-label="窗口菜单"]'); await click(() => textButton('终端看板', '[role="menu"]'));
      await fill(board, '/inspect'); await key(board, 'Enter', 2);
      await respond('/command', false, 1);
      await wait(() => draft(board) === '/inspect' && !document.querySelector(board).disabled && document.querySelector('.board-composer [role="alert"]')?.textContent.includes('Fixture write refused'));
      await key(board, 'Enter', 2); await respond('/command', true, 2);
      await wait(() => draft(board) === '' && !document.querySelector('.board-composer [role="alert"]'));
    });
    await step('mobile session switch failure unlocks history without changing current session', async () => {
      await click('[aria-label="查看小机状态"]'); await click('[aria-label="会话记录"]');
      const past = () => textButton('Past session', '.mobile-session-list');
      await click(past, 2); await respond('/session/switch', false, 1);
      await wait(() => !past()?.disabled && document.querySelector('.mobile-session-list [aria-current="true"]')?.textContent.includes('Current session') && document.querySelector(notice)?.textContent.includes('等它说完再切换会话'));
      check(window.fixture.requests.find(row => row.path.endsWith('/session/switch')).body.localSessionId === 'past', 'wrong session ID');
      await click(past, 2);
      await wait(() => count('/session/switch') === 2 && past()?.disabled);
      await click('[aria-label="窗口菜单"]'); await click(() => textButton('终端看板', '[role="menu"]'));
      await wait(() => !!document.querySelector(board));
      await respond('/session/switch', true, 2);
      await wait(() => !!document.querySelector(mobile) && !document.querySelector(board) && !!document.querySelector(notice)?.textContent.includes('已切换会话'));
      await click('[aria-label="关闭提示"]');
    });
    await click('[aria-label="返回小机状态"]');
    await click('[aria-label="返回Dashboard"]');
    await click('[aria-label="返回列表"]');
    await click(() => textButton('group', '.mobile-nav'));
    await click(() => textButton('工单群', '.mobile-page'));
    await step('mobile group failure preserves draft and global notice', async () => {
      await fill(mobile, 'Group draft'); await click(button, 2);
      await respond('/group/chat', false, 1);
      await wait(() => draft(mobile) === 'Group draft' && !document.querySelector(mobile).disabled && document.querySelector(notice)?.textContent.includes('Fixture write refused'));
      await click(button, 2); await respond('/group/chat', true, 2);
      await wait(() => draft(mobile) === '');
      await click('[aria-label="关闭提示"]');
    });
    await step('phone offer stays open on failure and disappears only when source acknowledges', async () => {
      window.fixture.offer();
      const accept = () => [...document.querySelectorAll('dialog button')].find(button => button.textContent.trim().endsWith('连上'));
      await click(accept, 2);
      await wait(() => count('connect') === 1 && accept()?.disabled);
      const dialog = document.querySelector('dialog');
      dialog.dispatchEvent(new Event('cancel', { cancelable: true }));
      check(count('dismiss') === 0 && dialog.open, 'closing while busy leaked a dismissal');
      await respond('connect', false, 1);
      await wait(() => dialog.open && !accept()?.disabled && dialog.querySelector('[role="alert"]')?.textContent.includes('暂时联系不上家'));
      await click(accept, 2); await respond('connect', true, 2);
      await wait(() => !document.querySelector('dialog'));
    });
    await step('phone interrupt unlocks after the existing failure and retry', async () => {
      await click('[aria-label="返回群列表"]');
      await click(() => textButton('space', '.mobile-nav'));
      window.fixture.state('busy');
      await click('[data-window="one"]');
      const stop = '[aria-label="打断"]';
      await click(stop, 2); await respond('/abort', false, 1);
      await wait(() => !document.querySelector(stop)?.disabled && document.querySelector(notice)?.textContent.includes('Fixture write refused'));
      await click(stop, 2); await respond('/abort', true, 2);
      await wait(() => document.querySelector(notice)?.textContent.includes('Interruption requested.'));
    });
  })();
}

async function desktopWrites() {
  const { click, fill, key, wait, respond, textButton, draft, step, attach } = window.actions;
  const field = '.composer textarea', send = '[aria-label="Send message"]';
  await click('[data-window="one"] .window-select');
  await step('desktop chat empties the box on press and puts a rejected draft back; commands clear only accepted input', async () => {
    await fill(field, 'Desktop draft'); await attach('.composer input[type="file"]');
    await wait(() => document.querySelector('[aria-label="移除 fixture.png"]')); await click(send, 2);
    await wait(() => draft(field) === '' && !document.querySelector('[aria-label="移除 fixture.png"]') && !document.querySelector(field).disabled);
    await respond('/one/chat', false, 1);
    await wait(() => draft(field) === 'Desktop draft' && document.querySelector('.live-notice')?.textContent.includes('Fixture write refused') && !document.querySelector(field).disabled);
    await wait(() => !!document.querySelector('[aria-label="移除 fixture.png"]'));
    await click(send, 2); await respond('/one/chat', true, 2);
    await wait(() => draft(field) === '' && !document.querySelector('[aria-label="移除 fixture.png"]'));
    await fill(field, '/inspect'); await key(field, 'Enter', 2); await respond('/command', false, 1);
    await wait(() => draft(field) === '/inspect' && document.querySelector('.composer [role="alert"]')?.textContent.includes('Fixture write refused'));
    await key(field, 'Enter', 2); await respond('/command', true, 2);
    await wait(() => draft(field) === '' && !document.querySelector('.composer [role="alert"]'));
  });
  await step('desktop session uses the real crew write, stays open on failure and closes on success', async () => {
    await click('[aria-label="会话菜单"]');
    await click(() => textButton('会话记录', '.popup'));
    const past = () => [...document.querySelectorAll('.session-history-row')].find(row => row.querySelector('.session-history-title')?.textContent === 'Past session');
    const switchButton = () => [...(past()?.querySelectorAll('button') ?? [])].find(button => button.textContent === '切换');
    await click(switchButton, 2);
    await respond('/session/switch', false, 1);
    await wait(() => !switchButton()?.disabled && document.querySelector('.live-notice')?.textContent.includes('等它说完再切换会话'));
    await click(switchButton, 2); await respond('/session/switch', true, 2);
    await wait(() => !document.querySelector('.session-history-dialog'));
  });
}

function mountActions() {
  const query = selector => typeof selector === 'function' ? selector() : document.querySelector(selector);
  const wait = async condition => {
    const deadline = Date.now() + 9000;
    while (Date.now() < deadline) { const result = condition(); if (result) return result; await new Promise(resolve => setTimeout(resolve, 20)); }
    throw new Error(`Timed out: ${condition}\n${document.body.innerText.slice(-2000)}\n${JSON.stringify(window.fixture)}`);
  };
  const check = (condition, message) => { if (!condition) throw new Error(message); };
  const count = suffix => window.fixture.requests.filter(({ path }) => path.endsWith(suffix)).length;
  window.actions = {
    wait, check, count, draft: selector => query(selector)?.value,
    textButton: (label, parent) => [...document.querySelectorAll(`${parent} button`)].find(button => button.textContent.trim().startsWith(label)),
    async click(selector, times = 1) {
      const node = await wait(() => { const node = query(selector); return node && !node.disabled && node; }).catch(error => { throw new Error(`${selector}: ${error.message}`); });
      for (let i = 0; i < times; i++) node.click();
    },
    async fill(selector, text) {
      const field = await wait(() => { const node = query(selector); return node && !node.disabled && node; });
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set.call(field, text);
      field.dispatchEvent(new Event('input', { bubbles: true }));
    },
    async attach(selector) {
      const node = await wait(() => query(selector));
      const transfer = new DataTransfer();
      transfer.items.add(new File(['fixture'], 'fixture.png', { type: 'image/png' }));
      node.files = transfer.files;
      node.dispatchEvent(new Event('change', { bubbles: true }));
    },
    async key(selector, key, times = 1) {
      const field = await wait(() => query(selector));
      for (let i = 0; i < times; i++) field.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true }));
    },
    async respond(path, ok, expected) {
      await wait(() => count(path) >= expected);
      check(count(path) === expected, `Expected ${expected} ${path} requests, got ${count(path)}`);
      window.fixture.respond(ok);
    },
    async step(name, action) {
      try { await action(); check(window.fixture.errors.length === 0, window.fixture.errors.join('\n')); console.log(`PASS ${name}`); }
      catch (error) { throw new Error(`${name}: ${error.message}`); }
    },
  };
}

const DRIVER = `const { app, BrowserWindow } = require('electron'); const path = require('node:path');
const [dir, mode, source] = process.argv.slice(2);
for (const name of ['home', 'appData', 'userData']) app.setPath(name, path.join(dir, name));
app.commandLine.appendSwitch('force-prefers-reduced-motion');
app.whenReady().then(async () => {
  try {
    const win = new BrowserWindow({ show: false, width: mode === 'mobile' ? 390 : 1200, height: 844, webPreferences: { backgroundThrottling: false } });
    win.webContents.on('console-message', event => { if (event.message.startsWith('PASS ')) console.log(event.message); });
    await win.loadFile(path.join(dir, 'index.html'), { search: mode === 'desktop' ? 'desktop' : '' });
    await win.webContents.executeJavaScript(source);
    app.exit(0);
  } catch (error) { console.error(error); app.exit(1); }
});`;

async function run(mode, scenario) {
  const dir = mkdtempSync(path.join(tmpdir(), 'submit-messaging-'));
  try {
    await build({ entryPoints: [path.join(renderer, 'test/submit-messaging-entry.jsx')], bundle: true, format: 'esm', outfile: path.join(dir, 'app.js'), loader: { '.md': 'text', '.css': 'empty' }, plugins: [viteFileUrl, { name: 'device-source', setup(builder) {
      builder.onResolve({ filter: /^\.\/deviceSource\.js$/ }, () => ({ path: 'device-source', namespace: 'fixture' }));
      builder.onLoad({ filter: /.*/, namespace: 'fixture' }, () => ({ contents: 'export const deviceSource = new Proxy({}, { get: (_, key) => window.fixtureSource?.[key] });' }));
    } }] });
    for (const name of ['home', 'appData', 'userData']) mkdirSync(path.join(dir, name));
    writeFileSync(path.join(dir, 'index.html'), '<!doctype html><meta name="viewport" content="width=device-width,initial-scale=1"><div id="root"></div><script type="module" src="./app.js"></script>');
    writeFileSync(path.join(dir, 'driver.cjs'), DRIVER);
    const run = spawnSync(testElectron(), [path.join(dir, 'driver.cjs'), dir, mode, `(${mountActions})(); (${scenario})();`], { env: testElectronEnv({ home: path.join(dir, 'home') }), encoding: 'utf8', timeout: 45000 });
    console.log(run.stdout);
    assert.ifError(run.error);
    assert.equal(run.status, 0, run.stderr);
  } finally { rmSync(dir, { recursive: true, force: true }); }
}

test('phone writes preserve existing error destinations and recovery state', { timeout: 90000 }, () => run('mobile', mobileFailures));
test('desktop chat, commands and session history preserve acknowledgement boundaries', { timeout: 90000 }, () => run('desktop', desktopWrites));
