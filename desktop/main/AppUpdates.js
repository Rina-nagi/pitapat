const agentsAtWork = require('./agentsAtWork');

const FIRST_CHECK_MS = 60 * 1000;
const CHECK_EVERY_MS = 6 * 60 * 60 * 1000;
const BUSY_CHECK_MS = 30 * 1000;
const NOTHING_TO_INSTALL = '还没有可用的版本。';
const UNREACHABLE = '连不上公开仓，检查网络后再试。';

function failureText(error) {
  const text = `${error?.code ? `${error.code}：` : ''}${error?.message || ''}`.trim();
  if (/ERR_UPDATER_CHANNEL_FILE_NOT_FOUND|ERR_UPDATER_LATEST_VERSION_NOT_FOUND|Unable to find latest version|Cannot find .*latest|no published versions/i.test(text)) return NOTHING_TO_INSTALL;
  if (/ENOTFOUND|ECONNREFUSED|ECONNRESET|ETIMEDOUT|EAI_AGAIN|ERR_INTERNET_DISCONNECTED|getaddrinfo|net::ERR/i.test(text)) return UNREACHABLE;
  return text || '检查更新没有完成。';
}

class AppUpdates {
  constructor({ updater, statuses, dialog, tell, quitForUpdate }) {
    this.updater = updater || require('electron-updater').autoUpdater;
    this.statuses = statuses;
    this.dialog = dialog;
    this.tell = tell || (() => {});
    this.quitForUpdate = quitForUpdate;
    this.state = 'idle';
    this.version = null;
    this.error = null;
    this.dismissed = null;
    this.prompting = false;
    this.rechecking = false;
    this.installing = false;
    this.manual = false;
  }

  snapshot() {
    return { supported: true, state: this.state, version: this.version, error: this.error };
  }

  publish() {
    this.tell(this.snapshot());
  }

  start() {
    const { updater } = this;
    updater.autoDownload = true;
    updater.autoInstallOnAppQuit = false;
    updater.on('update-available', info => this.found(info?.version));
    updater.on('update-not-available', () => this.upToDate());
    updater.on('update-downloaded', info => this.downloaded(info?.version));
    updater.on('error', error => this.failed(error));
    setTimeout(() => this.tick(), FIRST_CHECK_MS).unref?.();
    setInterval(() => this.tick(), CHECK_EVERY_MS).unref?.();
  }

  tick() {
    void this.check(false);
  }

  check(manual) {
    if (this.installing || this.prompting) return Promise.resolve(this.snapshot());
    if (this.state === 'ready') return this.ready(manual);
    if (this.busy()) return Promise.resolve(this.snapshot());
    return this.ask(manual);
  }

  busy() {
    return this.installing || this.prompting || this.rechecking
      || this.state === 'checking' || this.state === 'downloading';
  }

  async ready(manual) {
    await this.recheck(manual);
    if (manual && this.dismissed === this.version) this.dismissed = null;
    if (this.state === 'ready' && this.dismissed !== this.version) void this.prompt();
    return this.snapshot();
  }

  async recheck(manual) {
    this.rechecking = true;
    this.manual = Boolean(manual);
    try {
      await this.updater.checkForUpdates();
    } catch (error) {
      console.warn(`检查更新失败：${failureText(error)}`);
      if (manual && !this.error) {
        this.error = failureText(error);
        this.publish();
      }
    } finally {
      this.rechecking = false;
      this.manual = false;
    }
  }

  async ask(manual) {
    this.manual = manual;
    this.state = 'checking';
    this.error = null;
    this.publish();
    try {
      await this.updater.checkForUpdates();
    } catch (error) {
      if (this.manual) this.failed(error);
      return this.snapshot();
    }
    if (this.state === 'checking') this.settle('latest');
    return this.snapshot();
  }

  found(version) {
    this.state = 'downloading';
    this.version = version || this.version;
    this.error = null;
    this.publish();
  }

  upToDate() {
    if (this.state === 'checking') this.settle('latest');
  }

  settle(state) {
    this.state = state;
    this.manual = false;
    this.publish();
  }

  downloaded(version) {
    this.state = 'ready';
    this.version = version || this.version;
    this.error = null;
    this.manual = false;
    this.publish();
    void this.prompt();
  }

  failed(error) {
    console.warn(`更新失败：${failureText(error)}`);
    this.state = this.manual ? 'error' : 'idle';
    this.error = this.manual ? failureText(error) : null;
    this.manual = false;
    this.publish();
  }

  async prompt() {
    if (this.state !== 'ready' || this.prompting || this.installing) return;
    const version = this.version;
    if (this.dismissed === version) return;
    let working = true;
    try {
      working = agentsAtWork(await this.statuses()).length > 0;
    } catch (error) {
      console.warn(`读不到有没有窗口在干活：${failureText(error)}`);
    }
    if (this.state !== 'ready' || this.version !== version || this.prompting || this.installing) return;
    if (this.dismissed === version) return;
    if (working) {
      setTimeout(() => void this.prompt(), BUSY_CHECK_MS).unref?.();
      return;
    }
    this.prompting = true;
    this.publish();
    let answer = null;
    try {
      answer = await this.dialog(this.version);
    } catch (error) {
      console.warn(`更新提示打不开：${failureText(error)}`);
    }
    this.prompting = false;
    if (answer?.response === 0) {
      this.install(version);
      return;
    }
    this.dismissed = version;
    this.publish();
  }

  install(answered) {
    if (this.installing || this.state !== 'ready') return;
    if (this.version !== answered) {
      console.warn(`对话框问的是 ${answered}，现在下好的是 ${this.version}：不拿新的顶她的选择`);
      void this.prompt();
      return;
    }
    this.installing = true;
    this.publish();
    this.quitForUpdate(() => this.updater.quitAndInstall());
  }
}

module.exports = AppUpdates;