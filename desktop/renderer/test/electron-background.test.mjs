import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, readFileSync, existsSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { setTimeout as delay } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';
import { TEST_ELECTRON_ENTRY, TEST_ELECTRON_ENTRY_NAME, testElectron, testElectronBinary, testElectronEnv, testElectronLauncher } from './test-electron.mjs';

const asnOf = text => text.match(/ASN:(0x[0-9a-f]+-0x[0-9a-f]+)/i)?.[1].toLowerCase();
const appInfo = (...args) => {
  const result = spawnSync('/usr/bin/lsappinfo', args, { encoding: 'utf8', timeout: 5000 });
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stderr);
  return result.stdout;
};

test('test Electron stays out of the Dock and cannot be activated, and preserves driver arguments', { skip: process.platform !== 'darwin', timeout: 20000 }, async t => {
  const dir = mkdtempSync(path.join(tmpdir(), 'electron-background-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  for (const name of ['home', 'user-data']) mkdirSync(path.join(dir, name));
  const driver = path.join(dir, 'driver.cjs');
  writeFileSync(driver, `const { app, BrowserWindow } = require('electron');
const assert = require('node:assert/strict');
const home = ${JSON.stringify(path.join(dir, 'home'))};
const userData = ${JSON.stringify(path.join(dir, 'user-data'))};
app.setPath('home', home); app.setPath('userData', userData);
assert.equal(app.getPath('home'), home); assert.equal(app.getPath('userData'), userData);
app.whenReady().then(async () => {
  const win = new BrowserWindow({ show: false, webPreferences: { sandbox: true, contextIsolation: true, nodeIntegration: false } });
  await win.loadURL('data:text/html,<title>hidden test</title>');
  console.log('PROBE ' + JSON.stringify({ home: app.getPath('home'), userData: app.getPath('userData'), argv: process.argv.slice(1), visible: win.isVisible() }));
  setTimeout(() => app.quit(), 2000);
});`);
  const args = [driver, '参数 含 空格', '--sentinel', '末尾值'];
  const child = spawn(testElectron(), args, { stdio: ['ignore', 'pipe', 'pipe'] });
  let stdout = '', stderr = '', exited = false;
  child.stdout.on('data', chunk => { stdout += chunk; });
  child.stderr.on('data', chunk => { stderr += chunk; });
  const closed = new Promise(resolve => {
    child.once('error', error => { exited = true; resolve({ error }); });
    child.once('close', (code, signal) => { exited = true; resolve({ code, signal }); });
  });
  const types = new Set();
  let samples = 0, foreground = 0;
  while (!exited) {
    const asn = asnOf(appInfo('find', 'pid=' + child.pid));
    if (asn) {
      const info = appInfo('info', '-only', 'applicationtype', 'ASN:' + asn + ':');
      const type = info.match(/"(Foreground|UIElement|BackgroundOnly)"/)?.[1];
      if (type) { types.add(type); samples++; }
      if (asnOf(appInfo('front')) === asn) foreground++;
    }
    await delay(50);
  }
  const result = await closed;
  assert.equal(result.code, 0, String(result.error || stderr));
  const line = stdout.split('\n').find(value => value.startsWith('PROBE '));
  assert.ok(line, stdout + stderr);
  const report = JSON.parse(line.slice(6));
  console.log(JSON.stringify({ ...report, samples, types: [...types], foreground }));
  assert.equal(report.home, path.join(dir, 'home'));
  assert.equal(report.userData, path.join(dir, 'user-data'));
  assert.deepEqual(report.argv, args);
  assert.equal(report.visible, false);
  assert.ok(samples > 0, 'No application type samples: observer did not see the child');
  // 守两样：不进 Dock（不注册成会出现在 Dock 的 App）、不能被激活（下面那条 foreground）。
  assert.ok(![...types].includes('Foreground'), 'Test Electron must not register as a Dock app');
  assert.equal(foreground, 0, 'Test Electron took the foreground');
});

test('a window a driver shows and focuses is still invisible to her, while the page stays visible and paints', { skip: process.platform !== 'darwin', timeout: 20000 }, async t => {
  const dir = mkdtempSync(path.join(tmpdir(), 'electron-background-visible-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  for (const name of ['home', 'user-data']) mkdirSync(path.join(dir, name));
  const home = path.join(dir, 'home');
  const userData = path.join(dir, 'user-data');
  const report = path.join(dir, 'report.json');
  const driver = path.join(dir, 'driver.cjs');
  // 产品代码替测试亮窗口就长这样：show: true 建出来，再 show()、再 focus()。
  writeFileSync(driver, `const { app, BrowserWindow } = require('electron');
const fs = require('node:fs');
app.setPath('home', ${JSON.stringify(home)});
app.setPath('userData', ${JSON.stringify(userData)});
app.whenReady().then(async () => {
  const win = new BrowserWindow({ show: true, width: 400, height: 300 });
  await win.loadURL('data:text/html,<body style="background:#fff"><h1>hello</h1></body>');
  win.show();
  win.focus();
  await new Promise(resolve => setTimeout(resolve, 600));
  const visibilityState = await win.webContents.executeJavaScript('document.visibilityState');
  const painted = await win.webContents.executeJavaScript('Promise.race([new Promise(r => requestAnimationFrame(() => r(true))), new Promise(r => setTimeout(() => r(false), 5000))])');
  fs.writeFileSync(${JSON.stringify(report)}, JSON.stringify({ opacity: win.getOpacity(), visible: win.isVisible(), visibilityState, painted, home: app.getPath('home'), userData: app.getPath('userData') }));
  app.quit();
}).catch(error => {
  fs.writeFileSync(${JSON.stringify(report)}, JSON.stringify({ error: String(error && error.stack) }));
  app.quit();
});`);
  const result = spawnSync(testElectron(), [driver], { encoding: 'utf8', timeout: 15000 });
  assert.equal(result.status, 0, result.stdout + result.stderr);
  const measured = JSON.parse(readFileSync(report, 'utf8'));
  assert.ifError(measured.error);
  assert.equal(measured.home, home);
  assert.equal(measured.userData, userData);
  assert.equal(measured.visible, true, 'driver 自己 show 的窗口，Electron 那边还是当它可见');
  assert.equal(measured.opacity, 0, '测试起的 Electron 亮出来的窗口，她屏幕上不该看得见');
  assert.equal(measured.visibilityState, 'visible', '页面还得是可见的，不然 Chromium 不画、注入的点击全丢');
  assert.equal(measured.painted, true, '窗口得真画出一帧');
});

test('a work tree path with spaces still boots the argv driver', { skip: process.platform !== 'darwin', timeout: 60000 }, async t => {
  const dir = mkdtempSync(path.join(tmpdir(), 'electron-spaced-tree-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  // 整个 app 搬到带空格的目录，跑的仍是同一份二进制；启动层本身在无空格的位置。
  const spaced = path.join(dir, '带 空格 的树');
  mkdirSync(spaced);
  const sourceApp = path.dirname(path.dirname(path.dirname(testElectronBinary())));
  execFileSync('/bin/cp', ['-cR', sourceApp, path.join(spaced, 'Electron.app')]);
  execFileSync('/usr/bin/codesign', ['--force', '--sign', '-', path.join(spaced, 'Electron.app')]);
  const launcher = testElectronLauncher(path.join(spaced, 'Electron.app', 'Contents', 'MacOS', 'Electron'));
  const driver = path.join(dir, 'argv.cjs');
  writeFileSync(driver, `console.log('ARGV ' + JSON.stringify(process.argv.slice(1)));\nconst { app } = require('electron');\napp.whenReady().then(() => { console.log('READY'); app.quit(); });`);
  const args = ['带 空格 的参数', '--sentinel'];
  const result = spawnSync(launcher, [driver, ...args], { encoding: 'utf8', timeout: 40000 });
  assert.equal(result.status, 0, String(result.stdout) + String(result.stderr));
  const argvLine = result.stdout.split('\n').find(line => line.startsWith('ARGV '));
  assert.ok(argvLine, String(result.stdout) + String(result.stderr));
  assert.deepEqual(JSON.parse(argvLine.slice(5)), [driver, ...args], 'argv 必须原样穿过启动层');
  assert.match(result.stdout, /^READY$/m, '预载路径不能因为空格被截断，窗口钩子得挂上');
});

// 一份只属于这个测试的缓存：把 test-electron.mjs 和它读的文件照仓里的相对位置拷进临时目录，假的 electron 包指向现成的那份。
async function isolatedCache(t, prefix) {
  const root = mkdtempSync(path.join(tmpdir(), prefix));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const dir = path.join(root, 'desktop');
  const helper = path.join(dir, 'renderer/test/test-electron.mjs');
  const packageDir = path.join(dir, 'node_modules/electron');
  mkdirSync(path.dirname(helper), { recursive: true });
  mkdirSync(packageDir, { recursive: true });
  mkdirSync(path.join(root, 'test'));
  writeFileSync(helper, readFileSync(new URL('./test-electron.mjs', import.meta.url)));
  writeFileSync(path.join(dir, 'renderer/test/quiet-test-electron-window-driver.cjs'), readFileSync(new URL('./quiet-test-electron-window-driver.cjs', import.meta.url)));
  writeFileSync(path.join(root, 'test/shell-quote.js'), readFileSync(new URL('../../../test/shell-quote.js', import.meta.url)));
  writeFileSync(path.join(packageDir, 'package.json'), JSON.stringify({ name: 'electron', version: '0.0.0-cache-test', main: 'index.cjs' }));
  writeFileSync(path.join(packageDir, 'index.cjs'), 'module.exports = ' + JSON.stringify(testElectronBinary()) + ';');
  const { testElectronBinary: prepare } = await import(pathToFileURL(helper).href);
  const binary = prepare();
  return { prepare, binary, app: path.dirname(path.dirname(path.dirname(binary))) };
}

// 系统按应用包拉起时就是这样：起的是包登记的主程序（CFBundleExecutable 那份），不带参数（或只带 -psn_），
// 环境只有外层给的这几样。
const entryOf = app => path.join(app, 'Contents/MacOS', TEST_ELECTRON_ENTRY_NAME);
const bundleExecutable = app => execFileSync('/usr/bin/plutil', ['-extract', 'CFBundleExecutable', 'raw', '-o', '-', path.join(app, 'Contents/Info.plist')], { encoding: 'utf8' }).trim();

function launchBare(entry, args) {
  const dir = mkdtempSync(path.join(tmpdir(), 'electron-bare-launch-'));
  const home = path.join(dir, 'home');
  const tmp = path.join(dir, 'tmp');
  for (const name of [home, tmp]) mkdirSync(name);
  // 经启动层起：入口要是没拦住，跑起来的默认页窗口也是透明的，不亮在她屏幕上。
  const result = spawnSync(testElectronLauncher(entry), args, {
    env: testElectronEnv({ home, claudeConfig: path.join(home, '.claude'), tmp }), encoding: 'utf8', timeout: 10000,
  });
  const written = readdirSync(home);
  rmSync(dir, { recursive: true, force: true });
  return { status: result.status, signal: result.signal, written, output: String(result.stdout) + String(result.stderr) };
}

test('test Electron started by its bundle with no arguments exits at once and writes nothing', { skip: process.platform !== 'darwin', timeout: 30000 }, () => {
  const app = path.dirname(path.dirname(path.dirname(testElectronBinary())));
  assert.equal(bundleExecutable(app), TEST_ELECTRON_ENTRY_NAME, '系统按包拉起的得是入口，不是 Electron 本体');
  assert.equal(readFileSync(entryOf(app), 'utf8'), TEST_ELECTRON_ENTRY);
  const bare = launchBare(entryOf(app), []);
  assert.equal(bare.status, 0, `入口没拦住不带参数的启动（signal ${bare.signal}）：${bare.output}`);
  assert.deepEqual(bare.written, [], '不带参数的启动往家里写了东西');
});

test('test Electron started by its bundle with only a -psn_ argument exits the same way', { skip: process.platform !== 'darwin', timeout: 30000 }, () => {
  const bare = launchBare(entryOf(path.dirname(path.dirname(path.dirname(testElectronBinary())))), ['-psn_0_4242']);
  assert.equal(bare.status, 0, `只带 -psn_ 没被当成不带参数（signal ${bare.signal}）：${bare.output}`);
  assert.deepEqual(bare.written, []);
});

test('a ready cache without the entry guard is rebuilt before use, and the rebuilt one exits with no arguments', { skip: process.platform !== 'darwin', timeout: 60000 }, async t => {
  const { prepare, binary, app } = await isolatedCache(t, 'electron-cache-guard-');
  const stale = path.join(app, 'stale-cache-marker');
  // 加这层入口以前准备好的缓存就长这样：ready 在，包的主程序就是 Electron 本体。
  rmSync(entryOf(app));
  execFileSync('/usr/bin/plutil', ['-replace', 'CFBundleExecutable', '-string', 'Electron', path.join(app, 'Contents/Info.plist')]);
  writeFileSync(stale, 'old cache');
  assert.ok(existsSync(path.join(path.dirname(app), 'ready')));
  assert.equal(prepare(), binary);
  assert.equal(existsSync(stale), false, '没有入口那层的旧缓存必须重建，不能接着用');
  assert.equal(bundleExecutable(app), TEST_ELECTRON_ENTRY_NAME);
  assert.equal(readFileSync(entryOf(app), 'utf8'), TEST_ELECTRON_ENTRY);
  assert.equal(path.basename(binary), 'Electron', '真程序的名字不能动：改了名 Electron 就当自己是打包好的 App');
  execFileSync('/usr/bin/codesign', ['--verify', '--strict', app]);
  const bare = launchBare(entryOf(app), []);
  assert.equal(bare.status, 0, bare.output);
  assert.deepEqual(bare.written, []);
});

test('a ready cache with LSUIElement false is rebuilt before use', { skip: process.platform !== 'darwin', timeout: 20000 }, async t => {
  const { prepare, binary, app } = await isolatedCache(t, 'electron-cache-repair-');
  const plist = path.join(app, 'Contents/Info.plist');
  const ready = path.join(path.dirname(app), 'ready');
  const stale = path.join(app, 'stale-cache-marker');
  const readPolicy = () => execFileSync('/usr/bin/plutil', ['-extract', 'LSUIElement', 'raw', '-expect', 'bool', '-o', '-', plist], { encoding: 'utf8' }).trim();
  execFileSync('/usr/bin/plutil', ['-replace', 'LSUIElement', '-bool', 'false', plist]);
  writeFileSync(stale, 'old cache');
  assert.equal(readPolicy(), 'false');
  assert.ok(existsSync(ready));
  assert.equal(prepare(), binary);
  assert.equal(readPolicy(), 'true', 'A ready marker must not authorize an LSUIElement=false cache');
  assert.equal(existsSync(stale), false, 'The invalid cached app must be replaced, not reused');
  execFileSync('/usr/bin/codesign', ['--verify', '--strict', app]);
  console.log('CACHE_REPAIRED ' + JSON.stringify({ before: false, after: true, staleRemoved: !existsSync(stale), signed: true }));
});
