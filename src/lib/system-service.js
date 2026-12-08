// system-service.js — install / status / uninstall / restart the backend as a service
// this machine starts on its own. The verbs are the same everywhere and
// answer in the same words; what they do belongs to one file per platform
// (systemd on Linux, launchd on macOS, a scheduled task on Windows). Nothing
// here touches a manager.
//
// `service status` reads the port back from the data directory's own record
// (server-runtime.js) — never from a CLI guess.

const os = require('node:os');
const readAppLoginItem = require('../../kit/core/startup/readAppLoginItem');
const startupPaths = require('../../kit/core/startup/startupPaths');
const { UNIT_NAME } = require('./system-service-common');
const linux = require('./system-service-linux');
const mac = require('./system-service-mac');
const windows = require('./system-service-windows');

const IMPLEMENTATIONS = { linux, darwin: mac, win32: windows };

class SystemService {
  constructor({ platform, env, home, user, nodePath, binPath, run, uid, label, taskName, waitForServingMs, waitForBootoutMs } = {}) {
    this.platform = platform || process.platform;
    this.env = env || process.env;
    this.home = home || this.env.HOME || os.homedir();
    this.user = user || this.env.USER || os.userInfo().username;
    this.nodePath = nodePath || process.execPath;
    this.binPath = binPath;
    this.uid = uid !== undefined
      ? uid
      : (typeof process.getuid === 'function' ? process.getuid() : null);
    this.run = run;
    // Which launchd label the agent registers under (macOS). Undefined keeps
    // the real one; a live check hands in a com.mousecrew.server.test-* label.
    this.label = label;
    // Which name the scheduled task is registered under (Windows) — the same
    // seam for the same reason: a live check uses a test name.
    this.taskName = taskName;
    // How long install waits for the backend to start answering after the
    // manager has been told to start it (macOS, Windows: neither start call
    // blocks). Undefined keeps the platform's own bound.
    this.waitForServingMs = waitForServingMs;
    this.waitForBootoutMs = waitForBootoutMs;
  }

  _implementation() {
    return IMPLEMENTATIONS[this.platform] || null;
  }

  // Built per call: a caller that swaps nodePath between installs gets the
  // path it set, exactly as before.
  _context() {
    return {
      platform: this.platform,
      env: this.env,
      home: this.home,
      user: this.user,
      nodePath: this.nodePath,
      binPath: this.binPath,
      uid: this.uid,
      label: this.label,
      taskName: this.taskName,
      run: this.run,
      waitForServingMs: this.waitForServingMs,
      waitForBootoutMs: this.waitForBootoutMs,
    };
  }

  async install(args = {}) {
    const implementation = this._implementation();
    if (!implementation) return unsupported(this.platform);
    if (['darwin', 'win32'].includes(this.platform) && readAppLoginItem(this.home)) return {
      ok: false, code: 1, lines: [
        '这台的桌面 App 开着『开机自己打开』，两个只能开一个：先在 App 的全局设置里关掉。',
        `App 已经卸了的话删掉 ${startupPaths.loginItemFile(this.home)} 再装。`,
      ],
    };
    return implementation.install(this._context(), args);
  }

  async status() {
    const implementation = this._implementation();
    if (!implementation) return unsupported(this.platform);
    return implementation.status(this._context());
  }

  async uninstall() {
    const implementation = this._implementation();
    if (!implementation) return unsupported(this.platform);
    return implementation.uninstall(this._context());
  }

  async runningPid() {
    const implementation = this._implementation();
    return implementation ? implementation.runningPid(this._context()) : null;
  }

  async restart() {
    const implementation = this._implementation();
    if (!implementation) return unsupported(this.platform);
    return implementation.restart(this._context());
  }

  // The data directory the installed service really runs with, read back from
  // what install wrote (the unit, the plist, or the record beside the task).
  _installedDataDir() {
    const implementation = this._implementation();
    return implementation ? implementation.installedDataDir(this._context()) : null;
  }
}

function unsupported(platform) {
  return {
    ok: false,
    code: 1,
    lines: [`这台（${platform || '认不出是什么系统'}）不装成服务：这一版只认 Linux、macOS、Windows。`],
  };
}

module.exports = { SystemService, UNIT_NAME };