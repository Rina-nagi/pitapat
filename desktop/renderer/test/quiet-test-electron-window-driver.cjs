// 测试起的 Electron 亮出来的窗口，她不该看得见，也不该抢键盘。
// testElectron() 起的每个进程都经 wrapper 用 NODE_OPTIONS=--require 带上这一份：
// Chromium 照常当窗口可见（画得出帧，注入的点击能落到），窗口本身透明、不吃鼠标、不可聚焦。
// 预载这一刻 electron 模块还没接上，等 'loaded' 再挂钩。
// 末尾 -driver.cjs：这是在 Electron 进程里跑的那份代码，electron-launch-guard 只对 test-electron.mjs 和它豁免。
// 预载一加载就把自己的进程号记进同目录的 pids：采样按它认这一轮的进程，不靠 ps 看环境。
try { require('node:fs').appendFileSync(require('node:path').join(__dirname, 'pids'), process.pid + '\n'); } catch {}

process.once('loaded', () => {
  if (process.type !== 'browser') return;
  const electron = require('electron');
  const { app } = electron;
  // prohibited：App 不出现在 Dock，也不接受激活——实测 lsappinfo front 换不过去。
  if (process.platform === 'darwin') app.whenReady().then(() => { try { app.setActivationPolicy('prohibited'); } catch (e) { console.error('QUIET policy ' + e); } });

  // 驱动里 `new BrowserWindow({ show: true })` 一建出来就已经显示、把 App 带到前台了，
  // 等 browser-window-created 再 setFocusable(false) 来不及 —— 所以替构造器兜住。
  const NativeBrowserWindow = electron.BrowserWindow;
  // show() 会顺手 activate 整个 App（她正打字的窗口就被抢走），focus() 同理；换成不激活的那两个。
  NativeBrowserWindow.prototype.show = function show() { this.showInactive(); };
  NativeBrowserWindow.prototype.focus = function focus() { this.showInactive(); };
  electron.BrowserWindow = class extends NativeBrowserWindow {
    constructor(options) {
      // 建出来先不显示（`show: true` 会先亮一帧再淡到 0），透明、不可聚焦，下一拍用 showInactive 给它「显示」。
      super({ ...options, show: false, focusable: false, opacity: 0 });
      setImmediate(() => {
        if (!this.isDestroyed() && !this.isVisible()) this.showInactive();
      });
    }
  };

  const quiet = window => {
    if (!window || window.isDestroyed()) return;
    if (window.getOpacity() !== 0) window.setOpacity(0);
    window.setIgnoreMouseEvents(true);
    if (window.isFocusable()) window.setFocusable(false);
  };

  app.on('browser-window-created', (_event, window) => {
    // show: true 造出来的窗口这一刻已经显示了：抢在它被系统登记成可见之前藏回去，
    // 透明了再 showInactive 给它「显示」（不显示的话 Chromium 不画帧）。
    const shownAtCreation = window.isVisible();
    if (shownAtCreation) window.hide();
    quiet(window);
    if (shownAtCreation) setImmediate(() => { if (!window.isDestroyed() && !window.isVisible()) window.showInactive(); });
    window.on('show', () => quiet(window));
  });
});