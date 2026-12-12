const { app, BrowserWindow, dialog, screen } = require('electron');
const path = require('node:path');
const { randomBytes } = require('node:crypto');
const previewFrameGuard = require('./previewFrameGuard');
const MainWindowRecovery = require('./MainWindowRecovery');
const contextMenu = require('./contextMenu');
const MainWindowBounds = require('./MainWindowBounds');

const RENDERER_DIRECTORY = path.join(__dirname, '..', 'renderer', 'dist');
const PRELOAD_PATH = path.join(__dirname, '..', 'preload', 'index.js');

function createMainWindow({ port, onLoaded, onClosed, beforeReload, isStopping, browserPopout, boundsFile }) {
  const devUrl = !app.isPackaged && process.env.MOUSECREW_RENDERER_URL ? new URL(process.env.MOUSECREW_RENDERER_URL) : null;
  if (devUrl && (!['http:', 'https:'].includes(devUrl.protocol) || devUrl.username || devUrl.password)) {
    throw new Error('MOUSECREW_RENDERER_URL must be an HTTP(S) URL without credentials');
  }
  const devOrigin = devUrl?.origin;
  const devSocket = devOrigin?.replace(/^http/, 'ws');
  const styleNonce = devOrigin ? 'mousecrew-dev-style' : randomBytes(16).toString('base64');
  const bounds = new MainWindowBounds({ file: boundsFile, screen });
  const placement = bounds.open();
  const window = new BrowserWindow({
    x: placement.x,
    y: placement.y,
    width: placement.width,
    height: placement.height,
    minWidth: placement.minWidth,
    minHeight: placement.minHeight,
    useContentSize: true,
    show: false,
    ...(process.platform === 'darwin' ? { titleBarStyle: 'hiddenInset', trafficLightPosition: { x: 14, y: 15 } } : { autoHideMenuBar: true }),
    webPreferences: { preload: PRELOAD_PATH, contextIsolation: true, nodeIntegration: false, sandbox: true, additionalArguments: [`--mousecrew-style-nonce=${styleNonce}`] },
  });
  window.webContents.setWindowOpenHandler(details => {
    if (details.url !== 'about:blank' || details.frameName !== 'mousecrew-browser-popout') return { action: 'deny' };
    return browserPopout.openOptions();
  });
  bounds.track(window, placement);
  contextMenu(window.webContents);
  window.on('close', () => browserPopout.closeNow());
  window.webContents.session.webRequest.onHeadersReceived((details, callback) => {
    // 子框架里的预览地址：后台回它自己的一份严格 CSP，原样放行——盖成渲染页那串，脚本跑不起来、沙箱也没了
    if (details.resourceType === 'subFrame' && previewFrameGuard(details.url)) {
      callback({ responseHeaders: { ...details.responseHeaders } });
      return;
    }
    const responseHeaders = { ...details.responseHeaders,
      'Content-Security-Policy': [
        `default-src 'self'; script-src 'self'${devOrigin ? ` ${devOrigin}` : ''}; style-src 'self'${devOrigin ? ` ${devOrigin}` : ''} 'nonce-${styleNonce}'; img-src 'self' blob: data:; connect-src http://127.0.0.1:* ws://127.0.0.1:*${devOrigin ? ` ${devOrigin} ${devSocket}` : ''}; frame-src http://127.0.0.1:*`,      ],
    };
    let preflight = false;
    if (devOrigin && window.renderer.contents.has(details.webContentsId)) {
      const target = new URL(details.url);
      if (target.protocol === 'http:' && target.hostname === '127.0.0.1'
          && target.pathname.startsWith('/api/')) {
        responseHeaders['Access-Control-Allow-Origin'] = [devOrigin];
        responseHeaders['Access-Control-Allow-Headers'] = ['Authorization, Content-Type'];
        responseHeaders['Access-Control-Allow-Methods'] = ['GET, POST, PUT, PATCH, DELETE'];
        preflight = details.method === 'OPTIONS';
      }
    }
    callback({ responseHeaders, ...(preflight ? { statusLine: 'HTTP/1.1 204 No Content' } : {}) });
  });
  // 子框架只能停在预览地址上：想去别处的拦下（不弹东西不报到界面），主进程控制台记一行。
  // 地址本身不落日志——预览地址里的 id 就是钥匙。
  window.webContents.on('will-frame-navigate', (details) => {
    if (details.isMainFrame || previewFrameGuard(details.url)) return;
    details.preventDefault();
    let where;
    try {
      const parsed = new URL(details.url);
      where = parsed.origin === 'null' ? parsed.protocol : parsed.origin;
    } catch {
      where = 'unparseable';
    }
    console.warn(`[preview-frame] blocked a subframe navigation to ${where}`);
  });
  window.renderer = Object.freeze({
    styleNonce, contents: new Set([window.webContents.id]),
    load: (target, page) => devUrl ? target.loadURL(new URL(page, devUrl).href) : target.loadFile(path.join(RENDERER_DIRECTORY, page)),
  });
  const loadPage = () => devUrl ? window.loadURL(devUrl.href) : window.loadFile(path.join(RENDERER_DIRECTORY, 'index.html'));
  window.recovery = new MainWindowRecovery({
    window, beforeReload, isStopping, dialog, loadPage,
    logDirectory: () => app.getPath('userData'),
  });
  const stopRecovery = () => window.recovery.dispose();
  app.on('before-quit', stopRecovery);
  window.on('closed', () => app.removeListener('before-quit', stopRecovery));
  window.webContents.once('did-finish-load', () => onLoaded(window));
  window.on('closed', onClosed);
  // 加载失败由恢复器的 did-fail-load 处理，避免同一失败再变成未处理的 Promise 拒绝。
  window.webContents.session.clearCache().catch(error => {
    const code = typeof error?.code === 'string' && /^[A-Za-z0-9_.-]{1,64}$/.test(error.code) ? error.code : 'UNKNOWN';
    console.warn(`[main-window] cache clear failed: code=${code} count=1`);
  });
  Promise.resolve(loadPage()).catch(() => {});
  return window;
}

module.exports = createMainWindow;
