const crypto = require('node:crypto');
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const WindowsTerminalEnvironment = require('./WindowsTerminalEnvironment');
const WindowsTerminalShell = require('./WindowsTerminalShell');

const MAX_TERMINALS = 8;
const OUTPUT_HIGH_WATER = 64 * 1024;
const OUTPUT_FLUSH_MS = 16;
const CLOSE_SIGNAL_MS = 100;
const CLOSE_POLL_MS = 20;
const CLOSE_CHILD_LIMIT_MS = 500;
const CLOSE_SIGNALS = ['SIGHUP', 'SIGTERM', 'SIGKILL'];
const BASE_PATH = '/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin';

function terminalError(code, message) {
  const error = new Error(message);
  error.code = code;
  return error;
}

function dimension(value, name) {
  if (!Number.isInteger(value) || value < 1 || value > 1000) {
    throw terminalError('terminal_error', `${name} 必须是 1 到 1000 之间的整数`);
  }
  return value;
}

function processTable() {
  const processes = new Map();
  const rows = execFileSync('/bin/ps', ['-axo', 'pid=,tty=,state='], {
    encoding: 'utf8',
  });
  for (const line of rows.split('\n')) {
    const match = line.trim().match(/^(\d+)\s+(\S+)\s+(\S+)$/);
    if (!match) continue;
    processes.set(Number(match[1]), {
      terminal: match[2],
      state: match[3],
    });
  }
  return processes;
}

function terminalProcessQuery(rootPid) {
  let root;
  for (let attempt = 0; attempt < 20; attempt += 1) {
    root = processTable().get(rootPid);
    if (root && root.terminal !== '??') break;
  }
  if (!root || root.terminal === '??') {
    throw new Error('terminal process has no controlling terminal');
  }
  return () => {
    const pids = [];
    for (const [pid, process] of processTable()) {
      if (pid !== rootPid && process.terminal === root.terminal
          && !process.state.startsWith('Z')) {
        pids.push(pid);
      }
    }
    return pids;
  };
}

// 打进 asar 时 require.resolve 给的是包里那条路：Electron 的 fs 把这个条目报成打包时那份的权限
// （0644），而 forkpty 执行的是 app.asar.unpacked 里那个真文件。判「执行位够不够」要对着真文件，
// 照包里的路去 chmod 只会 ENOTDIR。
function unpackedModuleDirectory(directory) {
  const parts = directory.split(path.sep);
  const packed = parts.indexOf('app.asar');
  if (packed < 0) return directory;
  return [...parts.slice(0, packed), 'app.asar.unpacked', ...parts.slice(packed + 1)].join(path.sep);
}

function spawnNodePty(...args) {
  if (process.platform === 'darwin') {
    const packageFile = require.resolve('node-pty/package.json');
    const helper = path.join(
      unpackedModuleDirectory(path.dirname(packageFile)), 'prebuilds', `darwin-${process.arch}`, 'spawn-helper',
    );
    const mode = fs.statSync(helper).mode;
    // node-pty 1.1.0 ships this helper without execute bits, but forkpty needs to run it.
    if ((mode & 0o111) !== 0o111) fs.chmodSync(helper, mode | 0o111);
  }
  if (process.platform === 'win32' && require('node-pty/package.json').version !== '1.1.0') {
    throw new Error('unsupported node-pty version');
  }
  const pty = require('node-pty').spawn(...args);
  if (process.platform === 'win32') return pty;
  pty.terminalPids = terminalProcessQuery(pty.pid);
  pty.signalPids = (pids, signal) => {
    for (const pid of pids) {
      try {
        process.kill(pid, signal);
      } catch {}
    }
  };
  return pty;
}

class TerminalService {
  constructor({ spawnTerminal = null, mainWindow, sendEvent, homeDir, env = process.env,
    remoteTerminal, platform = process.platform, readWindowsEnvironment, windowsShellExists }) {
    if (typeof mainWindow !== 'function') throw new TypeError('mainWindow must be a function');
    if (typeof sendEvent !== 'function') throw new TypeError('sendEvent must be a function');
    if (typeof homeDir !== 'string' || !homeDir) throw new TypeError('homeDir is required');
    if (typeof remoteTerminal !== 'function') throw new TypeError('remoteTerminal must be a function');
    this.spawnTerminal = spawnTerminal || spawnNodePty;
    this.mainWindow = mainWindow;
    this.sendEvent = sendEvent;
    this.homeDir = homeDir;
    this.env = env;
    this.remoteTerminal = remoteTerminal;
    this.platform = platform;
    this.readWindowsEnvironment = readWindowsEnvironment;
    this.windowsShellExists = windowsShellExists;
    this.shell = typeof env.SHELL === 'string' && path.isAbsolute(env.SHELL)
      ? env.SHELL : '/bin/zsh';
    this.terminals = new Map();
    this.boundWindow = null;
    this.windowListeners = [];
    this.destroyed = false;
  }

  _assertMain(event) {
    const window = this.mainWindow();
    const contents = window?.webContents;
    if (!window || window.isDestroyed() || !contents || contents.isDestroyed()
        || event?.sender !== contents || event.senderFrame !== contents.mainFrame) {
      throw terminalError('forbidden', '只有主窗口可以使用本机终端');
    }
    return window;
  }

  _bindWindow(window) {
    if (this.boundWindow === window) return;
    this._unbindWindow();
    this.boundWindow = window;
    const contents = window.webContents;
    const onNavigation = (_event, _url, _inPlace, isMainFrame) => {
      if (isMainFrame) this._closeAll();
    };
    const closeAll = () => this._closeAll();
    for (const [target, event, listener] of [
      [contents, 'did-start-navigation', onNavigation],
      [contents, 'render-process-gone', closeAll],
      [contents, 'destroyed', closeAll],
      [window, 'closed', closeAll],
    ]) {
      target.on(event, listener);
      this.windowListeners.push([target, event, listener]);
    }
  }

  _unbindWindow() {
    for (const [target, event, listener] of this.windowListeners) {
      target.removeListener(event, listener);
    }
    this.windowListeners = [];
    this.boundWindow = null;
  }

  _childEnvironment() {
    const child = {
      HOME: this.homeDir,
      SHELL: this.shell,
      PATH: BASE_PATH,
      TERM: 'xterm-256color',
    };
    for (const name of ['USER', 'LOGNAME', 'TMPDIR', 'LANG', 'SSH_AUTH_SOCK']) {
      if (typeof this.env[name] === 'string' && this.env[name]) child[name] = this.env[name];
    }
    for (const [name, value] of Object.entries(this.env)) {
      if (name.startsWith('LC_') && typeof value === 'string' && value) child[name] = value;
    }
    return child;
  }

  _flush(record) {
    if (record.flushTimer) clearTimeout(record.flushTimer);
    record.flushTimer = null;
    if (record.pending.length) {
      const data = record.pending.join('');
      record.pending = [];
      record.pendingLength = 0;
      if (!record.silent) this.sendEvent({ id: record.id, type: 'data', data });
    }
    if (record.paused && !record.exited) {
      record.paused = false;
      record.pty.resume?.();
    }
  }

  _disposeRecord(record) {
    if (record.closeTimer) clearTimeout(record.closeTimer);
    record.closeTimer = null;
    for (const disposable of record.disposables) disposable?.dispose?.();
    record.disposables = [];
  }

  _finish(record, { exitCode = null, signal = null } = {}) {
    if (record.exited) return;
    record.exited = true;
    this._flush(record);
    this.terminals.delete(record.id);
    this._disposeRecord(record);
    record.resolveExit();
    if (!record.silent) {
      this.sendEvent({ id: record.id, type: 'exit', exitCode, signal });
    }
  }

  _terminalPids(record) {
    if (typeof record.pty.terminalPids !== 'function') return [];
    try {
      return record.pty.terminalPids();
    } catch {
      return null;
    }
  }

  _onExit(record, result) {
    this._finish(record, result);
  }

  _onData(record, data) {
    if (record.exited || typeof data !== 'string' || !data) return;
    record.pending.push(data);
    record.pendingLength += data.length;
    if (!record.flushTimer) {
      record.flushTimer = setTimeout(() => this._flush(record), OUTPUT_FLUSH_MS);
    }
    if (!record.paused && record.pendingLength >= OUTPUT_HIGH_WATER) {
      record.paused = true;
      record.pty.pause?.();
    }
  }

  _record(id) {
    const record = this.terminals.get(id);
    if (!record || record.exited) throw terminalError('unknown_terminal', '终端不存在或已经退出');
    return record;
  }

  _signalShell(record, index) {
    if (record.exited) return;
    try {
      record.pty.kill(CLOSE_SIGNALS[index]);
    } catch {}
    if (index + 1 < CLOSE_SIGNALS.length) {
      record.closeTimer = setTimeout(() => {
        record.closeTimer = null;
        this._signalShell(record, index + 1);
      }, CLOSE_SIGNAL_MS);
    } else {
      this._pollClose(record);
    }
  }

  _pollClose(record) {
    if (record.exited) return;
    record.closeTimer = setTimeout(() => {
      record.closeTimer = null;
      this._pollClose(record);
    }, CLOSE_POLL_MS);
  }

  _signalChildren(record, index) {
    if (record.exited) return;
    const pids = this._terminalPids(record);
    if (pids && !pids.length) {
      this._signalShell(record, 0);
      return;
    }
    if (pids) {
      try {
        record.pty.signalPids?.(pids, CLOSE_SIGNALS[index]);
      } catch {}
    }
    record.closeTimer = setTimeout(() => {
      record.closeTimer = null;
      if (index + 1 < CLOSE_SIGNALS.length) {
        this._signalChildren(record, index + 1);
      } else {
        this._pollChildren(record);
      }
    }, CLOSE_SIGNAL_MS);
  }

  _pollChildren(record) {
    if (record.exited) return;
    const pids = this._terminalPids(record);
    if (pids?.length) {
      try {
        record.pty.signalPids?.(pids, 'SIGKILL');
      } catch {}
    }
    if ((pids && !pids.length) || Date.now() >= record.childCloseDeadline) {
      this._signalShell(record, 0);
      return;
    }
    record.closeTimer = setTimeout(() => {
      record.closeTimer = null;
      this._pollChildren(record);
    }, CLOSE_POLL_MS);
  }

  _kill(record) {
    if (record.closing) return;
    record.closing = true;
    if (this.platform === 'win32') {
      record.closeTimer = setTimeout(() => {
        console.warn('终端关闭超时，可能漏收进程');
        this._finish(record);
      }, 30000);
      try { record.pty.kill(); } catch (error) { console.warn(`终端关闭失败，可能漏收进程：${error.message}`); }
      return;
    }
    record.childCloseDeadline = Date.now() + CLOSE_CHILD_LIMIT_MS;
    this._signalChildren(record, 0);
  }

  open(event, args = {}) {
    const window = this._assertMain(event);
    if (this.destroyed) throw terminalError('forbidden', '终端服务已经关闭');
    if (this.terminals.size >= MAX_TERMINALS) {
      throw terminalError('too_many', `最多同时打开 ${MAX_TERMINALS} 个终端`);
    }
    const deviceId = args.deviceId === undefined ? 'local' : args.deviceId;
    const local = deviceId === 'local';
    if ((local && args.scope !== 'device') || (!local && args.cwd !== undefined)) {
      throw terminalError('forbidden', '终端只能从设备页打开在家目录，请在终端中自行 cd');
    }
    const cwd = local ? this.homeDir : '';
    if (local) {
      try {
        if (!cwd || !fs.statSync(cwd).isDirectory()) throw new Error('not a directory');
      } catch {
        throw terminalError('home_unavailable', '这台电脑的家目录不存在或不是文件夹');
      }
    }
    const cols = dimension(args.cols, 'cols');
    const rows = dimension(args.rows, 'rows');
    let executable = this.shell;
    let commandArgs = ['-l'];
    const childEnvironment = this.platform === 'win32'
      ? WindowsTerminalEnvironment(this.env, this.readWindowsEnvironment) : this._childEnvironment();
    if (local && this.platform === 'win32') {
      executable = WindowsTerminalShell(childEnvironment, this.windowsShellExists);
      commandArgs = [];
      if (!executable) throw terminalError('spawn_failed', '无法找到 PowerShell');
    }
    if (!local) {
      const remote = this.remoteTerminal(event, deviceId);
      executable = remote.executable;
      commandArgs = remote.args;
      for (const key of Object.keys(childEnvironment)) {
        if (key.toUpperCase() === 'PATH') delete childEnvironment[key];
      }
      childEnvironment.PATH = remote.environmentPath;
    }
    let pty;
    try {
      pty = this.spawnTerminal(executable, commandArgs, {
        cwd: local ? cwd : this.homeDir,
        cols, rows, name: 'xterm-256color', env: childEnvironment,
        ...(this.platform === 'win32' ? { useConptyDll: true } : {}),
      });
    } catch {
      throw terminalError('spawn_failed', `无法启动终端程序 ${executable}`);
    }
    this._bindWindow(window);
    const id = crypto.randomUUID();
    let resolveExit;
    const exitPromise = new Promise(resolve => { resolveExit = resolve; });
    const record = {
      id,
      deviceId,
      pty,
      pending: [],
      pendingLength: 0,
      flushTimer: null,
      paused: false,
      exited: false,
      closing: false,
      closeTimer: null,
      childCloseDeadline: null,
      silent: false,
      disposables: [],
      exitPromise,
      resolveExit,
    };
    this.terminals.set(id, record);
    try {
      record.disposables.push(pty.onData(data => this._onData(record, data)));
      record.disposables.push(pty.onExit(result => this._onExit(record, result)));
    } catch {
      record.silent = true;
      this._kill(record);
      throw terminalError('spawn_failed', `无法启动终端程序 ${executable}`);
    }
    return { id, cwd, shell: local ? executable : null, deviceId };
  }

  write(event, id, data) {
    this._assertMain(event);
    if (typeof data !== 'string') throw terminalError('terminal_error', '写入终端的数据必须是字符串');
    this._record(id).pty.write(data);
  }

  resize(event, id, cols, rows) {
    this._assertMain(event);
    const record = this._record(id);
    record.pty.resize(dimension(cols, 'cols'), dimension(rows, 'rows'));
  }

  close(event, id) {
    this._assertMain(event);
    const record = this.terminals.get(id);
    if (!record || record.exited) return Promise.resolve();
    if (record.closing) return record.exitPromise;
    this._kill(record);
    return record.exitPromise;
  }

  closeDevice(deviceId) {
    const exits = [];
    for (const record of this.terminals.values()) {
      if (record.deviceId !== deviceId) continue;
      exits.push(record.exitPromise);
      this._kill(record);
    }
    return Promise.all(exits).then(() => undefined);
  }

  _closeAll() {
    const exits = [];
    for (const record of [...this.terminals.values()]) {
      record.silent = true;
      exits.push(record.exitPromise);
      this._kill(record);
    }
    return Promise.all(exits).then(() => undefined);
  }

  destroy() {
    if (this.destroyed) return this._closeAll();
    this.destroyed = true;
    this._unbindWindow();
    return this._closeAll();
  }
}

module.exports = TerminalService;
