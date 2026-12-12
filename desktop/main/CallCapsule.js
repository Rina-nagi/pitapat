const { BrowserWindow, screen } = require('electron');
const path = require('node:path');

const PRELOAD_PATH = path.join(__dirname, '..', 'preload', 'callCapsule.js');
const BUTTONS = new Set(['open', 'mute', 'retract', 'hangup']);
const START_SIZE = Object.freeze({ width: 300, height: 34 });
const MAX_SIZE = Object.freeze({ width: 480, height: 240 });
const MAX_STEP = 4000;
const TOP_GAP = 8;

const within = (value, low, high) => Number.isInteger(value) && value >= low && value <= high;

class CallCapsule {
  constructor({ mainWindow, page, onPress, onGone }) {
    this.kind = 'capsule';
    this.onPress = onPress;
    this.onGone = onGone;
    this.closing = false;
    this.summary = null;
    this.avatarUrl = null;
    this.window = this.create(mainWindow, page);
  }

  create(mainWindow, page) {
    const area = screen.getPrimaryDisplay().workArea;
    const window = new BrowserWindow({
      ...START_SIZE, x: area.x + Math.round((area.width - START_SIZE.width) / 2), y: area.y + TOP_GAP, useContentSize: true,
      show: false, frame: false, transparent: true, backgroundColor: '#00000000', hasShadow: false, title: '通话',
      resizable: false, minimizable: false, maximizable: false, fullscreenable: false,
      focusable: false, skipTaskbar: true, alwaysOnTop: true, acceptFirstMouse: true,
      ...(process.platform === 'darwin' ? { type: 'panel' } : {}),
      webPreferences: {
        preload: PRELOAD_PATH, contextIsolation: true, nodeIntegration: false, sandbox: true,
        backgroundThrottling: false, additionalArguments: [`--mousecrew-style-nonce=${mainWindow.renderer.styleNonce}`],
      },
    });
    window.setAlwaysOnTop(true, 'floating');
    if (process.platform === 'darwin') window.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true });
    const contents = window.webContents;
    contents.setWindowOpenHandler(() => ({ action: 'deny' }));
    contents.on('will-navigate', event => event.preventDefault());
    contents.on('render-process-gone', (_event, details) => {
      console.warn(`[call-capsule] renderer gone: reason=${details?.reason || 'unknown'}`);
      if (!window.isDestroyed()) window.destroy();
    });
    window.on('closed', () => { if (!this.closing) this.onGone(); });
    contents.ipc.handle('call-capsule:get', () => ({ summary: this.summary, avatar: this.avatarUrl }));
    contents.ipc.on('call-capsule:press', (_event, id) => { if (BUTTONS.has(id)) this.onPress(id); });
    contents.ipc.on('call-capsule:size', (_event, size) => this.resize(size));
    contents.ipc.on('call-capsule:move', (_event, step) => this.move(step));
    Promise.resolve(mainWindow.renderer.load(window, page)).catch(() => {});
    return window;
  }

  send(channel, value) {
    if (!this.window.isDestroyed()) this.window.webContents.send(channel, value);
  }

  state(summary) {
    this.summary = summary;
    this.send('call-capsule:state', summary);
  }

  avatar(png) {
    this.avatarUrl = `data:image/png;base64,${png.toString('base64')}`;
    this.send('call-capsule:avatar', this.avatarUrl);
  }

  resize(size) {
    if (this.window.isDestroyed() || !within(size?.width, 1, MAX_SIZE.width) || !within(size?.height, 1, MAX_SIZE.height)) return;
    const bounds = this.window.getBounds();
    this.window.setBounds({ x: Math.round(bounds.x + (bounds.width - size.width) / 2), y: bounds.y, width: size.width, height: size.height });
    // Windows 上无边框窗口有最低高度（150% 缩放下 38），比胶囊高出的透明那条照样接点击；裁成胶囊大小才不挡下面。形状不跟着窗口变，每次都要重裁。
    this.window.setShape([{ x: 0, y: 0, width: size.width, height: size.height }]);
  }

  move(step) {
    if (this.window.isDestroyed() || !within(step?.x, -MAX_STEP, MAX_STEP) || !within(step?.y, -MAX_STEP, MAX_STEP)) return;
    const [x, y] = this.window.getPosition();
    this.window.setPosition(x + step.x, y + step.y);
  }

  show() {
    if (!this.window.isDestroyed()) this.window.showInactive();
  }

  hide() {
    if (!this.window.isDestroyed()) this.window.hide();
  }

  close() {
    this.closing = true;
    if (!this.window.isDestroyed()) this.window.destroy();
  }
}

module.exports = CallCapsule;
