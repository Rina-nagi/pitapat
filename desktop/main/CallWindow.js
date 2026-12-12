const { BrowserWindow } = require('electron');
const path = require('node:path');
const callSummary = require('./callSummary');

const PRELOAD_PATH = path.join(__dirname, '..', 'preload', 'call.js');
const CONTENT_SIZE = Object.freeze({ width: 340, height: 680 });
const HANGUP_WAIT_MS = 2000;
const AVATAR_LIMIT = 256 * 1024;
const PNG_HEAD = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

const PRESSES = Object.freeze({
  open: call => call.show(),
  hangup: call => { void call.hangUp(); },
  mute: call => call.intent('mute'),
  retract: call => { call.show(); call.intent('retract'); },
});

function unavailable(device) {
  if (device?.kind !== 'local') return '只能给这台电脑上的窗口打电话。';
  if (device.state !== 'ready') return '这台电脑上的后台还没连上，连上了再打。';
  return null;
}

class CallWindow {
  constructor({ mini, page = 'call.html', hangUpWaitMs = HANGUP_WAIT_MS }) {
    this.mini = mini;
    this.page = page;
    this.hangUpWaitMs = hangUpWaitMs;
    this.window = null;
    this.mainWindow = null;
    this.call = null;
    this.latest = null;
    this.reported = null;
    this.ending = null;
    this.detachMain = null;
    mini.onPress(action => this.press(action));
  }

  holds(window) {
    return Boolean(window) && window === this.window;
  }

  owns(event) {
    const contents = this.window && !this.window.isDestroyed() ? this.window.webContents : null;
    return Boolean(contents) && event?.sender === contents && event.senderFrame === contents.mainFrame;
  }

  info() {
    return this.call;
  }

  summary() {
    return this.latest;
  }

  devices() {
    return this.call?.device ? [this.call.device] : [];
  }

  devicesChanged(list) {
    if (!this.window || this.window.webContents.isDestroyed()) return;
    const device = list.find(value => value.id === this.call.deviceId) || null;
    if (device && unavailable(device)) {
      void this.hangUp();
      return;
    }
    this.call = Object.freeze({ ...this.call, device });
    this.window.webContents.send('call:devices-event', this.devices());
  }

  open(mainWindow, call) {
    const refusal = unavailable(call.device);
    if (refusal) throw Object.assign(new Error(refusal), { code: 'call_unavailable' });
    if (this.window) {
      this.show();
      return { agentId: this.call.agentId, name: this.call.name, existing: true };
    }
    this.mainWindow = mainWindow;
    this.call = Object.freeze({ ...call });
    this.latest = Object.freeze({ deviceId: call.deviceId, agentId: call.agentId, name: call.name, hidden: false, phase: 'connect', startedAt: null });
    this.window = this.create(mainWindow);
    this.watchMain(mainWindow);
    this.mini.start(mainWindow);
    this.tellMain();
    return { agentId: call.agentId, name: call.name, existing: false };
  }

  create(mainWindow) {
    const window = new BrowserWindow({
      ...CONTENT_SIZE, useContentSize: true, resizable: false, maximizable: false, fullscreenable: false,
      frame: false, transparent: false, show: false, parent: mainWindow, title: `和${this.call.name}通话`,
      webPreferences: {
        preload: PRELOAD_PATH, contextIsolation: true, nodeIntegration: false, sandbox: true,
        backgroundThrottling: false, additionalArguments: [`--mousecrew-style-nonce=${mainWindow.renderer.styleNonce}`],
      },
    });
    const id = window.webContents.id;
    mainWindow.renderer.contents.add(id);
    window.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
    window.webContents.on('will-navigate', event => event.preventDefault());
    window.on('close', event => { event.preventDefault(); void this.hangUp(); });
    window.webContents.on('render-process-gone', (_event, details) => {
      console.warn(`[call-window] renderer gone: reason=${details?.reason || 'unknown'}`);
      if (!window.isDestroyed()) window.destroy();
    });
    window.on('closed', () => {
      mainWindow.renderer.contents.delete(id);
      if (this.window === window) this.clear();
    });
    window.once('ready-to-show', () => { if (this.window === window && !this.latest.hidden) window.show(); });
    Promise.resolve(mainWindow.renderer.load(window, this.page)).catch(() => {});
    return window;
  }

  watchMain(mainWindow) {
    const hangUp = () => { void this.hangUp(); };
    const navigated = details => { if (details?.isMainFrame && !details.isSameDocument) hangUp(); };
    // 父窗口销毁时系统会把子窗口一起销毁，等不到通话页回挂断，所以先摘下来再挂断。
    const mainClosing = () => {
      if (this.window && !this.window.isDestroyed()) this.window.setParentWindow(null);
      hangUp();
    };
    const contents = mainWindow.webContents;
    mainWindow.on('close', mainClosing);
    contents.on('did-start-navigation', navigated);
    contents.on('render-process-gone', hangUp);
    this.detachMain = () => {
      if (mainWindow.isDestroyed()) return;
      mainWindow.removeListener('close', mainClosing);
      contents.removeListener('did-start-navigation', navigated);
      contents.removeListener('render-process-gone', hangUp);
    };
  }

  show() {
    if (!this.window) return false;
    this.window.show();
    this.window.focus();
    this.update({ hidden: false });
    return true;
  }

  minimize() {
    if (!this.window) return false;
    this.window.hide();
    this.update({ hidden: true });
    return true;
  }

  report(input) {
    if (!this.window) return false;
    const summary = callSummary(input);
    if (!summary) return false;
    this.reported = summary;
    const { phase, startedAt } = summary;
    if (phase !== this.latest.phase || startedAt !== this.latest.startedAt) this.update({ phase, startedAt });
    else this.tellMini();
    return true;
  }

  reportAvatar(bytes) {
    if (!this.window || !(bytes instanceof Uint8Array) || bytes.length > AVATAR_LIMIT || !PNG_HEAD.equals(bytes.subarray(0, PNG_HEAD.length))) return false;
    this.mini.avatar(Buffer.from(bytes));
    return true;
  }

  press(action) {
    if (this.window && Object.hasOwn(PRESSES, action)) PRESSES[action](this);
  }

  intent(type) {
    if (!this.window.webContents.isDestroyed()) this.window.webContents.send('call:intent', { type });
  }

  update(change) {
    this.latest = Object.freeze({ ...this.latest, ...change });
    this.tellMain();
    this.tellMini();
  }

  tellMini() {
    this.mini.update({ hidden: this.latest.hidden, summary: this.reported });
  }

  tellMain() {
    const main = this.mainWindow;
    if (main && !main.isDestroyed() && !main.webContents.isDestroyed()) main.webContents.send('call:state', this.latest);
  }

  hangUp() {
    if (!this.window) return Promise.resolve();
    if (this.ending) return this.ending.promise;
    let resolve;
    const promise = new Promise(done => { resolve = done; });
    const timer = setTimeout(() => {
      console.warn('[call-window] hang-up was not acknowledged in time; closing the call window');
      this.end();
    }, this.hangUpWaitMs);
    this.ending = { promise, resolve, timer };
    if (this.window.webContents.isDestroyed()) this.end();
    else this.window.webContents.send('call:hangup');
    return promise;
  }

  end() {
    if (this.window && !this.window.isDestroyed()) this.window.destroy();
    else this.clear();
  }

  clear() {
    const ending = this.ending;
    this.detachMain?.();
    this.window = null;
    this.call = null;
    this.latest = null;
    this.reported = null;
    this.ending = null;
    this.detachMain = null;
    this.mini.stop();
    this.tellMain();
    this.mainWindow = null;
    if (ending) {
      clearTimeout(ending.timer);
      ending.resolve();
    }
  }
}

module.exports = CallWindow;
