'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const ROOT = path.join(__dirname, '..');
const DRIVER = String.raw`
const { app, BrowserWindow, session } = require('electron');
const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const root = __dirname;
app.setPath('home', path.join(root, 'home'));
app.setPath('userData', path.join(root, 'user-data'));
const createMainWindow = require(path.join(ROOT, 'desktop/main/createMainWindow.js'));
const counts = { main: 0, browser: 0 };
let server, mainWindow, browserWindow;
async function run() {
  await app.whenReady();
  server = http.createServer((req, res) => {
    if (req.url === '/main' || req.url === '/browser') counts[req.url.slice(1)]++;
    res.writeHead(200, { 'Content-Type': 'text/html', 'Cache-Control': 'public, max-age=3600' });
    res.end('<html><body>' + (req.url === '/main' ? 'old-history-cache-850' : 'browser-cache-850') + '</body></html>');
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const base = 'http://127.0.0.1:' + server.address().port;
  const mainSession = session.defaultSession;
  const browserSession = session.fromPartition('persist:mousecrew-browser');
  await mainSession.cookies.set({ url: base, name: 'main-login', value: 'kept' });
  await browserSession.cookies.set({ url: base, name: 'browser-login', value: 'kept' });
  browserWindow = new BrowserWindow({ show: false, webPreferences: { partition: 'persist:mousecrew-browser' } });
  await browserWindow.loadURL(base + '/browser');
  await browserWindow.webContents.executeJavaScript("localStorage.setItem('login', 'kept')");
  await (await mainSession.fetch(base + '/main')).text();
  await (await mainSession.fetch(base + '/main')).text();
  await (await browserSession.fetch(base + '/browser')).text();
  if (counts.main !== 1 || counts.browser !== 1) throw new Error('fixture did not cache: ' + JSON.stringify(counts));
  const original = mainSession.clearCache.bind(mainSession);
  let clear, calls = 0;
  mainSession.clearCache = () => { calls++; clear = original(); return clear; };
  mainWindow = createMainWindow({ port: server.address().port, onLoaded() {}, onClosed() {}, beforeReload() {}, isStopping: () => false, boundsFile: path.join(app.getPath('userData'), 'main-window-bounds.json') });
  await clear;
  await (await mainSession.fetch(base + '/main')).text();
  await (await browserSession.fetch(base + '/browser')).text();
  const mainCookie = await mainSession.cookies.get({ url: base, name: 'main-login' });
  const browserCookie = await browserSession.cookies.get({ url: base, name: 'browser-login' });
  const browserStorage = await browserWindow.webContents.executeJavaScript("localStorage.getItem('login')");
  fs.writeFileSync(path.join(root, 'result.json'), JSON.stringify({ counts, calls,
    mainCookie: mainCookie[0]?.value, browserCookie: browserCookie[0]?.value, browserStorage }));
}
run().catch(error => { fs.writeFileSync(path.join(root, 'error.txt'), String(error.stack || error)); process.exitCode = 1; })
  .finally(() => { if (mainWindow && !mainWindow.isDestroyed()) mainWindow.destroy();
    if (browserWindow && !browserWindow.isDestroyed()) browserWindow.destroy(); server?.close(); app.quit(); });
`;

test('starting the main window clears only its HTTP cache, not browser login or browser cache', async t => {
  if (process.platform === 'linux') return t.skip('Linux desktop is out of scope: the desktop dependencies carry no Electron binary, so there is no Electron to start');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'main-window-cache-'));
  try {
    fs.mkdirSync(path.join(dir, 'home'));
    fs.mkdirSync(path.join(dir, 'user-data'));
    fs.writeFileSync(path.join(dir, 'driver.cjs'), `const ROOT = ${JSON.stringify(ROOT)};\n${DRIVER}`);
    const { testElectron, testElectronEnv } = await import('../desktop/renderer/test/test-electron.mjs');
    const result = spawnSync(testElectron(), [path.join(dir, 'driver.cjs')], {
      env: testElectronEnv({ home: path.join(dir, 'home'), tmp: dir }), encoding: 'utf8', timeout: 90_000,
    });
    const errorFile = path.join(dir, 'error.txt');
    const diagnostic = fs.existsSync(errorFile) ? fs.readFileSync(errorFile, 'utf8') : result.stderr;
    assert.equal(result.error, undefined, String(result.error));
    assert.equal(result.status, 0, diagnostic);
    const value = JSON.parse(fs.readFileSync(path.join(dir, 'result.json'), 'utf8'));
    assert.deepEqual(value.counts, { main: 2, browser: 1 });
    assert.equal(value.calls, 1);
    assert.equal(value.mainCookie, 'kept');
    assert.equal(value.browserCookie, 'kept');
    assert.equal(value.browserStorage, 'kept');
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});
