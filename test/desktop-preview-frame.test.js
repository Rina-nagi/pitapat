// 主窗口里预览框的边界（点路径看文件 · 块 C）：
// ①渲染页 CSP 放行子框架的预览地址（frame-src）——那一串的逐字断言在 desktop-architecture.test.js；
// ②onHeadersReceived 给子框架的预览响应让路（不盖后台自己的 CSP），其余响应照盖；
// ③will-frame-navigate 把想去预览地址以外的子框架拦下。
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const previewFrameGuard = require('../desktop/main/previewFrameGuard');

const REPOSITORY_ROOT = path.join(__dirname, '..');
const PREVIEW_ID = 'a1b2c3d4e5f60718293a4b5c6d7e8f9f';
const PREVIEW_URL = `http://127.0.0.1:59273/preview/${PREVIEW_ID}`;

// 和 desktop-architecture.test.js 同一招：vm 里跑真源码，假 BrowserWindow 接住挂上的钩子。
function loadMainWindow() {
  const source = fs.readFileSync(path.join(REPOSITORY_ROOT, 'desktop', 'main', 'createMainWindow.js'), 'utf8');
  let instance;
  class Window {
    constructor(options) {
      instance = this;
      this.options = options;
      this.webContents = {
        id: 7,
        session: { async clearCache() {}, webRequest: { onHeadersReceived: fn => { this.headers = fn; } } },
        once() {},
        setWindowOpenHandler() {},
        on: (event, fn) => { (this.handlers ||= {})[event] = fn; },
      };
    }
    on() {}
    getBounds() { return { x: 0, y: 0, width: 1280, height: 745 }; }
    getContentBounds() { return this.getBounds(); }
    loadURL(url) { this.url = url; }
    loadFile(file) { this.file = file; }
  }
  const context = {
    URL,
    process: { env: {} },
    __dirname: path.join(REPOSITORY_ROOT, 'desktop', 'main'),
    module: { exports: {} },
    console: { warn() {} },
    require: name => name === 'electron'
      ? { app: { isPackaged: true, on() {}, removeListener() {} }, BrowserWindow: Window, screen: { getAllDisplays: () => [], getPrimaryDisplay: () => ({ workArea: { x: 0, y: 0, width: 1280, height: 745 } }) } }
      : name.startsWith('.') ? require(path.join(REPOSITORY_ROOT, 'desktop', 'main', name)) : require(name),
  };
  vm.runInNewContext(source, context);
  context.module.exports({ port: 59273, onLoaded() {}, onClosed() {}, beforeReload() {}, isStopping: () => false });
  return instance;
}

function headersFor(window, details) {
  let result;
  window.headers({ method: 'GET', webContentsId: 7, responseHeaders: {}, ...details }, value => { result = value; });
  return result;
}

test('previewFrameGuard recognizes only loopback preview addresses', () => {
  assert.equal(previewFrameGuard(PREVIEW_URL), true);
  assert.equal(previewFrameGuard(`${PREVIEW_URL}#scene-2`), true);
  // 同主机同端口别的地址、外网、没端口、非 http、 malformed——全不认
  for (const url of [
    'http://127.0.0.1:59273/api/files/file?location=disk',
    'http://127.0.0.1:59273/m/',
    'http://127.0.0.1:59273/healthz',
    'http://127.0.0.1:59273/preview/',
    `http://127.0.0.1:59273/preview/${PREVIEW_ID.slice(1)}x`,
    `http://example.com:59273/preview/${PREVIEW_ID}`,
    `http://127.0.0.1/preview/${PREVIEW_ID}`,
    `https://127.0.0.1:59273/preview/${PREVIEW_ID}`,
    'file:///tmp/x.html',
    'data:text/html,<p>x</p>',
    'javascript:void(0)',
    'not a url',
  ]) {
    assert.equal(previewFrameGuard(url), false, url);
  }
});

test('the headers hook lets subframe preview responses keep their own CSP and rewrites everything else', () => {
  const window = loadMainWindow();
  const rewritten = url => headersFor(window, { url }).responseHeaders['Content-Security-Policy'][0];

  // 子框架 + 预览地址：原样放行（后台给的 CSP 原封不动，连键都只有它自己的）
  const backendHeaders = { 'content-security-policy': ['sandbox allow-scripts; default-src \'none\''], 'x-extra': ['1'] };
  const passthrough = headersFor(window, { url: PREVIEW_URL, resourceType: 'subFrame', responseHeaders: backendHeaders });
  assert.deepEqual(passthrough.responseHeaders, backendHeaders);

  // 主框架 + 预览地址：照盖（主框架不是预览框）
  assert.match(headersFor(window, { url: PREVIEW_URL, resourceType: 'mainFrame' })
    .responseHeaders['Content-Security-Policy'][0], /^default-src 'self'/);
  // 子框架 + 别的地址：照盖
  for (const url of [
    'http://127.0.0.1:59273/api/files/file?location=disk&path=etc/hosts',
    'http://127.0.0.1:59273/m/',
    'https://example.com/',
  ]) {
    assert.match(headersFor(window, { url, resourceType: 'subFrame' })
      .responseHeaders['Content-Security-Policy'][0], /^default-src 'self'/, url);
  }
  // resourceType 缺失：照盖（不当成预览放过）
  assert.match(rewritten(PREVIEW_URL), /^default-src 'self'/);
  // 渲染页自己的资源：照盖
  assert.match(headersFor(window, { url: 'file:///app/index.html', resourceType: 'mainFrame' })
    .responseHeaders['Content-Security-Policy'][0], /^default-src 'self'/);
});

test('will-frame-navigate lets subframes reach preview addresses and blocks everything else', () => {
  const window = loadMainWindow();
  const navigate = window.handlers['will-frame-navigate'];
  assert.ok(navigate, 'the guard hooks will-frame-navigate');
  const attempt = (url, isMainFrame = false) => {
    const details = { url, isMainFrame, prevented: false, preventDefault() { this.prevented = true; } };
    navigate(details);
    return details.prevented;
  };

  // 子框架去预览地址：放行（带 hash 也算）
  assert.equal(attempt(PREVIEW_URL), false);
  assert.equal(attempt(`${PREVIEW_URL}#group-terminal-paths`), false);
  // 子框架去别处：全拦
  for (const url of [
    'http://127.0.0.1:59273/api/agents/status',
    'http://127.0.0.1:59273/m/',
    'http://127.0.0.1:59273/healthz',
    'https://example.com/',
    `http://example.com:59273/preview/${PREVIEW_ID}`,
    'file:///etc/hosts',
    'data:text/html,<p>x</p>',
    'javascript:alert(1)',
  ]) {
    assert.equal(attempt(url), true, url);
  }
  // 主框架导航不经过这条（什么地址都不拦）
  assert.equal(attempt('https://example.com/', true), false);
  assert.equal(attempt('file:///private/etc/hosts', true), false);
});
