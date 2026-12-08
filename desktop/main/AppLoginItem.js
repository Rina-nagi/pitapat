const fs = require('node:fs');
const path = require('node:path');
const startupPaths = require('../../kit/core/startup/startupPaths');
const atomicWrite = require('../../kit/core/private-file/atomicWrite');
const BackendStartupService = require('./BackendStartupService');

const SERVICE_NOTE = '这台装了后台版的开机服务，两个只能开一个：先在终端敲 mousecrew-server service uninstall';
const SOURCE_NOTE = '从源码运行，用不了开机自己打开';

class AppLoginItem {
  constructor({ app, platform = process.platform, home, env = process.env, service }) {
    this.app = app;
    this.platform = platform;
    this.home = home;
    this.service = service || new BackendStartupService({ platform, home, env });
    this.pending = null;
  }

  systemState() {
    if (!this.app.isPackaged || !['darwin', 'win32'].includes(this.platform)) return { enabled: false, approval: false, supported: false };
    const value = this.app.getLoginItemSettings();
    return {
      enabled: this.platform === 'win32' ? value.executableWillLaunchAtLogin === true : value.openAtLogin === true,
      approval: this.platform === 'darwin' && value.status === 'requires-approval',
      supported: true,
    };
  }

  sync() {
    const state = this.systemState();
    if (state.supported) {
      const file = startupPaths.loginItemFile(this.home);
      fs.mkdirSync(path.dirname(file), { recursive: true });
      atomicWrite(fs, file, `${JSON.stringify({ enabled: state.enabled })}\n`);
    }
    return state;
  }

  async read() {
    let state;
    try { state = this.systemState(); }
    catch { return { enabled: null, disabled: true, message: '没能读到系统登录项，请重新读取。' }; }
    if (!state.supported) return { ...state, disabled: true, message: this.app.isPackaged ? '这台电脑用不了开机自己打开' : SOURCE_NOTE };
    try {
      const installed = await this.service.installed();
      return { ...state, disabled: installed, message: installed ? SERVICE_NOTE : state.approval ? '请去「系统设置 → 通用 → 登录项」允许这台 App 开机自己打开。' : '' };
    } catch {
      return { ...state, disabled: true, message: '没能确认后台版的开机服务，请重新读取。' };
    }
  }

  set(enabled) {
    if (typeof enabled !== 'boolean') throw Object.assign(new Error('开机自己打开只能选开或关。'), { code: 'invalid_login_item' });
    if (this.pending) return this.pending;
    this.pending = this.write(enabled).finally(() => { this.pending = null; });
    return this.pending;
  }

  async write(enabled) {
    if (!this.app.isPackaged || !['darwin', 'win32'].includes(this.platform)) return this.read();
    if (enabled) {
      try { if (await this.service.installed()) return { ...(await this.read()), disabled: true, message: SERVICE_NOTE }; }
      catch { return { ...(await this.read()), disabled: true, message: '没能确认后台版的开机服务，请重新读取。' }; }
    }
    let error = '';
    try {
      this.app.setLoginItemSettings({ openAtLogin: enabled });
      const state = this.sync();
      if (state.enabled !== enabled && !state.approval) error = '没改成，请检查系统登录项后再试一次。';
    } catch { error = '没改成或没能记下系统状态，请重新读取后再试一次。'; }
    const state = await this.read();
    return { ...state, message: error || state.message };
  }
}

module.exports = AppLoginItem;
