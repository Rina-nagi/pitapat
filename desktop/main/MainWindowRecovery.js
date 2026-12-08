const fs = require('node:fs');
const path = require('node:path');

const AUTO_WINDOW_MS = 10 * 60_000;
const WAIT_MS = 30_000;
const MAX_LOG_BYTES = 1024 * 1024;
const GONE_REASONS = new Set(['clean-exit', 'abnormal-exit', 'killed', 'crashed', 'oom', 'launch-failed', 'integrity-failure', 'memory-eviction']);

class MainWindowRecovery {
  constructor({ window, beforeReload, isStopping, dialog, logDirectory, loadPage }) {
    this.window = window;
    this.beforeReload = beforeReload;
    this.isStopping = isStopping;
    this.dialog = dialog;
    this.logDirectory = logDirectory;
    this.loadPage = loadPage;
    this.initialLoading = true;
    this.lastAutoAt = null;
    this.loading = null;
    this.readyTimer = null;
    this.waitTimer = null;
    this.hung = false;
    this.probe = null;
    this.intentionalCrash = false;
    this.prompt = null;
    this.disposed = false;
    window.webContents.on('render-process-gone', (_event, details) => this._gone(details));
    window.webContents.on('did-fail-load', (_event, code, _description, _url, mainFrame) => this._failed(code, mainFrame));
    window.webContents.on('did-finish-load', () => this._loaded());
    window.on('unresponsive', () => this._unresponsive());
    window.on('responsive', () => this._responsive());
    window.on('closed', () => this.dispose());
    window.webContents.on('destroyed', () => this.dispose());
  }

  _inactive() {
    return this.disposed || this.isStopping() || this.window.isDestroyed() || this.window.webContents.isDestroyed();
  }

  _autoReloads() {
    return this.lastAutoAt !== null && Date.now() - this.lastAutoAt < AUTO_WINDOW_MS ? 1 : 0;
  }

  _record(event, action, details = {}) {
    if (this._inactive()) return;
    const row = { at: new Date().toISOString(), event, action, autoReloads: this._autoReloads(), electron: process.versions.electron };
    if (GONE_REASONS.has(details.reason)) row.reason = details.reason;
    if (Number.isInteger(details.exitCode)) row.exitCode = details.exitCode;
    if (Number.isInteger(details.errorCode)) row.errorCode = details.errorCode;
    const line = JSON.stringify(row);
    console.warn(line);
    try {
      const file = path.join(this.logDirectory(), 'main-window-log.jsonl');
      if (fs.existsSync(file) && fs.statSync(file).size > MAX_LOG_BYTES) fs.renameSync(file, `${file}.1`);
      fs.appendFileSync(file, `${line}\n`, { mode: 0o600 });
    } catch { /* 日志写不进去不能阻止救回界面；同一行仍留在启动日志里。 */ }
  }

  _clearLoading() {
    clearTimeout(this.readyTimer);
    this.readyTimer = null;
    this.loading = null;
  }

  _clearWait() {
    clearTimeout(this.waitTimer);
    this.waitTimer = null;
  }

  _gone(details) {
    if (this._inactive() || details.reason === 'clean-exit') return;
    if (this.intentionalCrash) {
      const attempt = this.intentionalCrash;
      this.intentionalCrash = false;
      if (this.loading === attempt) this._navigate(attempt);
      return;
    }
    this.initialLoading = false;
    this.hung = false;
    this._clearWait();
    if (this.loading || this.prompt || this._autoReloads()) {
      this._clearLoading();
      this._record('gone', this._hasRetryPrompt() ? 'none' : 'ask', details);
      void this._ask('gone');
      return;
    }
    this._reload(true, details);
  }

  _failed(errorCode, mainFrame) {
    if (this._inactive() || !mainFrame || errorCode === -3) return;
    this.initialLoading = false;
    this._clearLoading();
    this._record('load-failed', this._hasRetryPrompt() ? 'none' : 'ask', { errorCode });
    void this._ask('load');
  }

  _loaded() {
    if (this._inactive()) return;
    this.initialLoading = false;
    if (!this.loading || (this.prompt && !this.prompt.controller.signal.aborted)) return;
    const automatic = this.loading.automatic;
    this._clearLoading();
    this.intentionalCrash = false;
    this.hung = false;
    this._clearWait();
    this._record('reloaded', 'none');
    if (automatic) void this._ask('recovered');
  }

  _unresponsive() {
    if (this._inactive() || this.initialLoading || this.window.webContents.isCrashed()) return;
    this.hung = true;
    this._record('unresponsive', this.prompt ? 'none' : 'wait');
    if (!this.prompt) this._wait();
    this._probe();
  }

  _probe() {
    // A late unresponsive can belong to a renderer that already died and was replaced;
    // the live one never hung, so it never sends responsive. An answer proves it is alive.
    const probe = {};
    this.probe = probe;
    Promise.resolve()
      .then(() => this.window.webContents.executeJavaScript('0'))
      .then(() => { if (this.probe === probe) this._responsive(); }, () => {});
  }

  _wait() {
    if (this.waitTimer || !this.hung || this._inactive()) return;
    this.waitTimer = setTimeout(() => {
      this.waitTimer = null;
      if (this._inactive() || !this.hung) return;
      this._record('unresponsive', this.prompt ? 'none' : 'ask');
      void this._ask('hung');
    }, WAIT_MS);
  }

  _responsive() {
    if (this._inactive() || !this.hung) return;
    this.hung = false;
    this._clearWait();
    this._record('responsive', 'none');
    if (this.prompt?.kind === 'hung') this.prompt.controller.abort();
  }

  reload() {
    if (this.initialLoading) return;
    this._reload(false, {});
  }

  _reload(automatic, details) {
    if (this._inactive() || this.loading) return;
    if (this.prompt) {
      this.prompt.replacement = null;
      this.prompt.controller.abort();
    }
    const attempt = { automatic };
    this.loading = attempt;
    if (automatic) this.lastAutoAt = Date.now();
    this._record(automatic ? 'gone' : 'user-reload', automatic ? 'auto-reload' : 'none', details);
    this.readyTimer = setTimeout(() => {
      if (this._inactive() || this.loading !== attempt) return;
      this._clearLoading();
      this._record('ready-timeout', this.prompt ? 'none' : 'ask');
      void this._ask('load');
    }, WAIT_MS);
    try { this.beforeReload(); }
    catch { /* 藏浏览器层后的状态广播可能发向已崩的 renderer，不能挡住回载。 */ }
    const killHung = this.hung && !this.window.webContents.isCrashed();
    this.hung = false;
    this._clearWait();
    if (killHung) {
      this.intentionalCrash = attempt;
      // loadFile/loadURL 不像 reload 会等强杀完成；提前导航会被旧 renderer 的销毁拒绝。
      try { this.window.webContents.forcefullyCrashRenderer(); }
      catch {
        this.intentionalCrash = false;
        this._failed(undefined, true);
      }
    } else this._navigate(attempt);
  }

  _navigate(attempt) {
    try {
      Promise.resolve(this.loadPage()).catch(error => this._navigationFailed(attempt, error));
    } catch (error) {
      this._navigationFailed(attempt, error);
    }
  }

  _navigationFailed(attempt, error) {
    if (this._inactive() || this.loading !== attempt) return;
    this.intentionalCrash = false;
    if (error?.errno === -3 || error?.code === 'ERR_ABORTED') {
      this._clearLoading();
      return;
    }
    this._failed(error?.errno, true);
  }

  _hasRetryPrompt() {
    return this.prompt?.kind === 'gone' || this.prompt?.kind === 'load';
  }

  async _ask(kind) {
    if (this._inactive()) return;
    if (this.prompt) {
      if ((kind === 'gone' || kind === 'load') && !this._hasRetryPrompt()) {
        this.prompt.replacement = kind;
        this.prompt.controller.abort();
      }
      return;
    }
    const prompt = { kind, controller: new AbortController(), replacement: null };
    this.prompt = prompt;
    const recovered = kind === 'recovered';
    const hung = kind === 'hung';
    const options = recovered ? {
      type: 'info', message: '界面刚才崩了一次，已经重新加载好了。',
      detail: '后台没有跟着重启。界面里开着的终端已经关掉了，要用就重新开一个。',
      buttons: ['知道了'], defaultId: 0, cancelId: 0,
    } : hung ? {
      type: 'warning', message: '界面没反应了',
      detail: '可能在忙，也可能卡住了。重新加载会关掉界面里开着的终端，后台不会重启。',
      buttons: ['再等等', '重新加载界面'], defaultId: 0, cancelId: 0,
    } : {
      type: 'warning', message: kind === 'load' ? '界面没加载出来' : '界面又出问题了',
      detail: '后台没有跟着重启。可以重新加载界面试试；界面里开着的终端已经关掉了。一直这样的话，退出 Pitapat 再打开。',
      buttons: ['重新加载界面', '先不管'], defaultId: 0, cancelId: 1,
    };
    let response;
    try {
      if (!this.window.isVisible()) this.window.show();
      ({ response } = await this.dialog.showMessageBox(this.window, { ...options, signal: prompt.controller.signal }));
    } catch {
      response = options.cancelId;
    } finally {
      if (this.prompt === prompt) this.prompt = null;
    }
    if (this._inactive()) return;
    if (prompt.replacement) {
      void this._ask(prompt.replacement);
      return;
    }
    if (prompt.controller.signal.aborted || recovered) return;
    if (response === (hung ? 1 : 0)) {
      // 卡住提示可能出现在一次回载中；人的选择接替旧等待，而不是叠一次回载。
      this._clearLoading();
      this.reload();
    } else if (hung) this._wait();
  }

  dispose() {
    this.disposed = true;
    this._clearLoading();
    this._clearWait();
    this.prompt?.controller.abort();
  }
}

module.exports = MainWindowRecovery;
