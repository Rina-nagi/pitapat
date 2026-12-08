const { BrowserWindow } = require('electron');
const previewFrameGuard = require('./previewFrameGuard');

class BrowserPopout {
  constructor({ browserController, onState, onReturn }) {
    this.browserController = browserController;
    this.onState = onState;
    this.onReturn = onReturn;
    this.mainWindow = null;
    this.window = null;
    this.returning = null;
  }

  attachMainWindow(window) {
    this.mainWindow = window;
  }

  getState() {
    return { open: Boolean(this.window && !this.window.isDestroyed()) };
  }

  openOptions() {
    if (this.getState().open) {
      this.focus();
      return { action: 'deny' };
    }
    return {
      action: 'allow',
      overrideBrowserWindowOptions: {
        width: 760, height: 640, title: '浏览区',
        ...(process.platform === 'darwin' ? {} : { autoHideMenuBar: true }),
        webPreferences: { preload: undefined, contextIsolation: true, nodeIntegration: false, sandbox: true },
      },
      createWindow: options => this.create(options).webContents,
    };
  }

  create(options) {
    const window = new BrowserWindow({
      ...options,
      webPreferences: {
        ...options.webPreferences,
        preload: undefined, contextIsolation: true, nodeIntegration: false, sandbox: true,
      },
    });
    this.window = window;
    window.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
    window.webContents.on('will-navigate', event => event.preventDefault());
    window.webContents.on('will-redirect', event => event.preventDefault());
    window.webContents.on('will-frame-navigate', details => {
      if (details.isMainFrame || !previewFrameGuard(details.url)) details.preventDefault();
    });
    window.on('close', event => { event.preventDefault(); void this.recall(); });
    window.on('closed', () => {
      if (this.browserController.window === window) this.restoreBrowser();
      if (this.window === window) this.window = null;
      this.returning?.resolve({ ok: true });
      this.returning = null;
      this.onState(this.getState());
    });
    this.browserController.hide();
    this.browserController.attachWindow(window);
    this.onState(this.getState());
    return window;
  }

  focus() {
    if (!this.getState().open) return { ok: false, error: { code: 'popout_unavailable', message: '浏览区已经收回了。' } };
    if (this.window.isMinimized()) this.window.restore();
    this.window.show();
    this.window.focus();
    return { ok: true };
  }

  restoreBrowser() {
    this.browserController.hide();
    if (this.mainWindow && !this.mainWindow.isDestroyed()) this.browserController.attachWindow(this.mainWindow);
    else this.browserController.detachWindow();
  }

  recall() {
    if (!this.getState().open) return Promise.resolve({ ok: true });
    if (this.returning) return this.returning.promise;
    this.restoreBrowser();
    if (!this.mainWindow || this.mainWindow.isDestroyed()) {
      this.closeNow();
      return Promise.resolve({ ok: true });
    }
    let resolve;
    const promise = new Promise(done => { resolve = done; });
    this.returning = { id: this.window.id, promise, resolve };
    try { this.onReturn({ id: this.window.id }); }
    catch {
      this.closeNow();
      return Promise.resolve({ ok: false, error: { code: 'popout_return_failed', message: '浏览区已收回，主窗口暂时无法响应，请重新打开浏览区。' } });
    }
    return promise;
  }

  finishReturn(id) {
    if (!Number.isInteger(id) || id !== this.window?.id || id !== this.returning?.id) {
      return { ok: false, error: { code: 'popout_changed', message: '浏览区窗口已经变了，请重新操作。' } };
    }
    this.closeNow();
    return { ok: true };
  }

  closeNow() {
    if (!this.getState().open) return;
    this.restoreBrowser();
    this.window.destroy();
  }
}

module.exports = BrowserPopout;
