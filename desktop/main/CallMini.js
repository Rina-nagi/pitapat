class CallMini {
  constructor({ app, focusedWindow, openNotch, openCapsule }) {
    this.app = app;
    this.focusedWindow = focusedWindow;
    this.openNotch = openNotch;
    this.openCapsule = openCapsule;
    this.pressed = () => {};
    this.mainWindow = null;
    this.surface = null;
    this.view = null;
    this.told = null;
    this.png = null;
    this.shown = false;
    this.refreshSoon = () => setImmediate(() => this.refresh());
  }

  onPress(listener) {
    this.pressed = listener;
  }

  start(mainWindow) {
    this.mainWindow = mainWindow;
    this.surface = this.open(this.openNotch) || this.open(this.openCapsule);
    // 主窗口和通话弹窗之间切换时会先 blur 再 focus，下一拍再看 App 还有没有前台窗口。
    this.app.on('browser-window-focus', this.refreshSoon);
    this.app.on('browser-window-blur', this.refreshSoon);
  }

  open(opener) {
    const surface = opener(this.mainWindow, { onPress: action => this.pressed(action), onGone: () => this.gone(surface) });
    return surface;
  }

  gone(surface) {
    if (!surface || surface !== this.surface) return;
    this.surface = null;
    this.told = null;
    this.shown = false;
    if (surface.kind !== 'notch') return;
    this.surface = this.open(this.openCapsule);
    if (this.png) this.surface.avatar(this.png);
    this.tell();
    this.refresh();
  }

  update(view) {
    this.view = view;
    this.tell();
    this.refresh();
  }

  avatar(png) {
    this.png = png;
    this.surface?.avatar(png);
  }

  tell() {
    const summary = this.view?.summary;
    if (!this.surface || !summary || summary === this.told) return;
    this.told = summary;
    this.surface.state(summary);
  }

  refresh() {
    const visible = Boolean(this.surface && this.view?.summary) && (this.view.hidden || !this.focusedWindow());
    if (visible === this.shown) return;
    this.shown = visible;
    if (visible) this.surface.show();
    else this.surface.hide();
  }

  stop() {
    this.app.removeListener('browser-window-focus', this.refreshSoon);
    this.app.removeListener('browser-window-blur', this.refreshSoon);
    const surface = this.surface;
    this.surface = null;
    this.mainWindow = null;
    this.view = null;
    this.told = null;
    this.png = null;
    this.shown = false;
    surface?.close();
  }
}

module.exports = CallMini;
