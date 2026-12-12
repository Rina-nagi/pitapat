const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { once } = require('node:events');
const BackgroundLedger = require('./ledger');
const stopProcessGroup = require('./process-group');
const findGitBash = require('./findGitBash');
const WindowsCommand = require('./WindowsCommand');
const WindowsProcessIdentity = require('./WindowsProcessIdentity');
const unknownTask = require('./unknownTask');
const readTaskOutput = require('./readTaskOutput');

const MAX_CONCURRENT = 4;
const MAX_LOG_BYTES = 10 * 1024 * 1024;
const MAX_RECENT = 8;

class BackgroundTaskManager {
  constructor({ ledgerPath, logDirectory, cwd, onTask, env, spawnProcess = spawn }) {
    if (typeof cwd !== 'string' || !path.isAbsolute(cwd)) throw new TypeError('background cwd must be absolute');
    if (typeof logDirectory !== 'string' || !path.isAbsolute(logDirectory)) {
      throw new TypeError('background log directory must be absolute');
    }
    this.ledger = new BackgroundLedger(ledgerPath);
    this.logDirectory = logDirectory;
    this.cwd = cwd;
    this.onTask = onTask || (() => {});
    this.spawnProcess = spawnProcess;
    this.env = env;
    this.stopping = new Set();
    this.tasks = new Map();
    this.closed = false;
  }

  async run({ command, cwd, label, timeoutSeconds, waitSeconds = 10 }) {
    this._open();
    if (typeof command !== 'string' || !command.trim()) throw new TypeError('command must be a non-empty string');
    if (cwd !== undefined && (typeof cwd !== 'string' || !path.isAbsolute(cwd))) {
      throw new TypeError('cwd must be an absolute path');
    }
    if (label !== undefined && (typeof label !== 'string' || !label.trim() || label.length > 120)) {
      throw new TypeError('label must be 1-120 characters');
    }
    if (!Number.isFinite(waitSeconds) || waitSeconds < 0 || waitSeconds > 30) {
      throw new RangeError('waitSeconds must be between 0 and 30');
    }
    if (timeoutSeconds !== undefined
        && (!Number.isFinite(timeoutSeconds) || timeoutSeconds <= 0 || timeoutSeconds > 86400)) {
      throw new RangeError('timeoutSeconds must be between 1 and 86400');
    }
    if (this._active().length >= MAX_CONCURRENT) throw new Error(`background task limit (${MAX_CONCURRENT}) reached`);
    const runDirectory = cwd || this.cwd;
    this._checkDirectory(runDirectory);

    const windows = process.platform === 'win32';
    const shellCommand = windows ? new WindowsCommand(command).text : command;
    const shell = windows ? findGitBash() : '/bin/sh';
    fs.mkdirSync(this.logDirectory, { recursive: true, mode: 0o700 });
    const id = crypto.randomUUID();
    const logPath = path.join(this.logDirectory, `${id}.log`);
    const logFd = fs.openSync(logPath, 'wx', 0o600);
    let child;
    let windowsIdentity;
    try {
      if (windows) {
        const directory = WindowsProcessIdentity.ledgerDirectory(this.ledger.file);
        fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
        windowsIdentity = new WindowsProcessIdentity(directory, id);
      }
      child = this.spawnProcess(shell, ['-lc', shellCommand], {
        cwd: runDirectory,
        ...(windows ? { env: { ...(this.env || process.env), ...windowsIdentity.environment } }
          : this.env ? { env: this.env } : {}),
        detached: !windows,
        ...(windows ? { windowsHide: true } : {}),
        stdio: ['pipe', 'pipe', 'pipe'],
      });
      // Only failed spawns yield here; successful starts must reserve their task slot synchronously.
      if (windows && (!Number.isInteger(child.pid) || child.pid < 2)) await once(child, 'spawn');
    } catch (error) {
      fs.closeSync(logFd);
      if (windowsIdentity) windowsIdentity.dispose();
      throw error;
    }
    if (!Number.isInteger(child.pid) || child.pid < 2) {
      fs.closeSync(logFd);
      if (windowsIdentity) windowsIdentity.dispose();
      throw new Error('background process did not start');
    }
    if (windowsIdentity) windowsIdentity.attach(child);
    const task = {
      id,
      command,
      label: label && label.trim(),
      cwd: runDirectory,
      pid: child.pid,
      child,
      windowsIdentity,
      logFd,
      logPath,
      logBytes: 0,
      cursor: 0,
      status: 'running',
      exitCode: null,
      signal: null,
      startedAt: windowsIdentity ? windowsIdentity.startedAt : new Date().toISOString(),
      endedAt: null,
      observed: false,
      waiters: new Set(),
      timeout: null,
    };
    this.tasks.set(id, task);
    try {
      this._persist();
    } catch (error) {
      this.tasks.delete(id);
      fs.closeSync(logFd);
      Promise.resolve(this._stop(task, 0)).then(() => windowsIdentity?.dispose());
      throw error;
    }
    if (windowsIdentity) windowsIdentity.ready.then(identity => {
      if (identity && this.tasks.has(id) && !task.endedAt && !this.closed) this._persist();
    });
    const append = chunk => this._append(task, chunk);
    child.stdout.on('data', append);
    child.stderr.on('data', append);
    const finish = (code, signal, error) => {
      if (windowsIdentity) windowsIdentity.close();
      if (task.stopPromise) task.stopPromise.then(() => this._finish(task, code, signal, error));
      else this._finish(task, code, signal, error);
    };
    child.on('error', error => finish(null, null, error));
    child.on('close', (code, signal) => finish(code, signal));
    if (timeoutSeconds !== undefined) {
      task.timeout = setTimeout(() => {
        if (task.status !== 'running') return;
        task.status = 'timed_out';
        this._stop(task);
      }, timeoutSeconds * 1000);
      if (task.timeout.unref) task.timeout.unref();
    }
    this.onTask('started', { ...this._summary(task), command: task.command });

    if (waitSeconds > 0) await this._wait(task, waitSeconds * 1000, true);
    if (task.status !== 'running') {
      if (windows && task.stopPromise) {
        await task.stopPromise;
        if (!task.error && !task.endedAt) await new Promise(resolve => {
          task.waiters.add({ resolve, completionOnly: true, exitOnly: true, timer: null });
        });
      }
      this._observe(task);
      return this._result(task, 0, true);
    }
    return this._summary(task);
  }

  async output(id, waitSeconds = 0) {
    const task = this._task(id);
    if (!Number.isFinite(waitSeconds) || waitSeconds < 0 || waitSeconds > 30) {
      throw new RangeError('waitSeconds must be between 0 and 30');
    }
    if (waitSeconds > 0 && task.status === 'running' && task.logBytes === task.cursor) {
      await this._wait(task, waitSeconds * 1000, false);
    }
    if (task.status !== 'running') this._observe(task);
    const result = this._result(task, task.cursor, true);
    task.cursor = result.nextOffset;
    return result;
  }

  input(id, text, close = false) {
    const task = this._task(id);
    if (task.status !== 'running') throw new Error(`background task ${id} is not running`);
    if (typeof text !== 'string') throw new TypeError('text must be a string');
    if (!task.child.stdin.writable) throw new Error(`background task ${id} stdin is closed`);
    if (text) task.child.stdin.write(text);
    if (close) task.child.stdin.end();
    return { id, writtenBytes: Buffer.byteLength(text), stdinClosed: close };
  }

  list() {
    const tasks = [...this.tasks.values()]
      .sort((left, right) => Date.parse(right.startedAt) - Date.parse(left.startedAt));
    const active = tasks.filter(task => !task.endedAt);
    const recent = tasks.filter(task => task.endedAt).slice(0, MAX_RECENT);
    for (const task of recent) this._observe(task);
    return [...active, ...recent].map(task => this._summary(task));
  }

  stop(id) {
    const task = this._task(id);
    if (task.status === 'running') {
      task.status = 'stopping';
      this._stop(task);
    }
    return this._summary(task);
  }

  async shutdown() {
    if (this.closed) return;
    this.closed = true;
    const active = this._active();
    for (const task of active) {
      task.observed = true;
      if (task.status === 'running') task.status = 'stopping';
      this._stop(task);
    }
    if (process.platform === 'win32') await Promise.all(active.map(task => task.stopPromise));
    await Promise.all(active.map(task => this._wait(task, 4000, true, true)));
    this.ledger.write([]);
  }

  activeCount() {
    return this._active().length;
  }

  async waitForStops() {
    await Promise.all([...this.stopping]);
    const unclosed = this._active();
    if (!unclosed.length) return;
    const error = new Error('后台任务收尾失败：输出管道未关闭，已释放本机管道；脱组子进程不在清理范围。');
    for (const task of unclosed) {
      task.child.stdin.destroy();
      task.child.stdout.destroy();
      task.child.stderr.destroy();
    }
    for (const task of unclosed) {
      task.status = 'failed';
      this._finish(task, task.child.exitCode, task.child.signalCode, error);
    }
    throw error;
  }

  _observe(task) {
    if (task.observed) return;
    task.observed = true;
    this.onTask('observed', { id: task.id });
  }

  _stop(task, graceMs) {
    if (process.platform !== 'win32') {
      const closing = stopProcessGroup(task.pid, graceMs);
      this.stopping.add(closing);
      closing.finally(() => this.stopping.delete(closing));
      return closing;
    }
    if (!task.stopPromise) task.stopPromise = (async () => {
      const result = await stopProcessGroup(task.windowsIdentity.stopRequest);
      if (result.reason) task.error = result.reason;
    })().catch(error => { task.error = error.message; });
    return task.stopPromise;
  }

  _append(task, chunk) {
    if (task.status !== 'running' && task.status !== 'stopping' && task.status !== 'timed_out') return;
    const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    const remaining = MAX_LOG_BYTES - task.logBytes;
    if (remaining > 0) {
      const output = bytes.subarray(0, remaining);
      fs.writeSync(task.logFd, output);
      task.logBytes += output.length;
      this._wake(task);
    }
    if (bytes.length > remaining && task.status === 'running') {
      task.status = 'output_limit';
      this._stop(task);
    }
  }

  _finish(task, code, signal, error) {
    if (task.endedAt) return;
    if (task.timeout) clearTimeout(task.timeout);
    try { fs.closeSync(task.logFd); } catch { /* already closed */ }
    task.exitCode = Number.isInteger(code) ? code : null;
    task.signal = signal || null;
    if (error) task.error = error.message;
    if (task.status === 'running') task.status = error ? 'failed' : 'exited';
    else if (task.status === 'stopping') task.status = process.platform === 'win32' && task.error ? 'failed' : 'stopped';
    task.endedAt = new Date().toISOString();
    this._persist();
    if (task.windowsIdentity) task.windowsIdentity.dispose();
    this.onTask('finished', this._summary(task));
    this._wake(task);
  }

  _result(task, offset, advance) {
    const end = task.logBytes;
    const { output, truncated } = readTaskOutput(task.logPath, offset, end);
    return {
      ...this._summary(task),
      output,
      startOffset: offset,
      nextOffset: advance ? end : offset,
      truncated,
      logPath: task.logPath,
    };
  }

  _summary(task) {
    return {
      id: task.id,
      ...(task.label ? { label: task.label } : {}),
      status: task.status,
      exitCode: task.exitCode,
      signal: task.signal,
      startedAt: task.startedAt,
      endedAt: task.endedAt,
      outputBytes: task.logBytes,
      logPath: task.logPath,
      ...(task.error ? { error: task.error } : {}),
    };
  }

  _wait(task, delay, completionOnly, exitOnly = false) {
    if (exitOnly ? task.endedAt : task.status !== 'running') return Promise.resolve();
    return new Promise(resolve => {
      const waiter = { resolve, completionOnly, exitOnly, initialBytes: task.logBytes, timer: null };
      waiter.timer = setTimeout(() => {
        task.waiters.delete(waiter);
        resolve();
      }, delay);
      if (waiter.timer.unref) waiter.timer.unref();
      task.waiters.add(waiter);
    });
  }

  _wake(task) {
    for (const waiter of [...task.waiters]) {
      if (waiter.exitOnly && !task.endedAt) continue;
      if (waiter.completionOnly && task.status === 'running') continue;
      if (!waiter.completionOnly && task.status === 'running' && task.logBytes === waiter.initialBytes) continue;
      clearTimeout(waiter.timer);
      task.waiters.delete(waiter);
      waiter.resolve();
    }
  }

  _active() {
    return [...this.tasks.values()].filter(task => !task.endedAt);
  }

  _persist() {
    this.ledger.write(this._active().map(task => ({
      id: task.id,
      pid: task.pid,
      startedAt: task.startedAt,
      ...(task.windowsIdentity ? task.windowsIdentity.record : {}),
    })));
  }

  _task(id) {
    if (typeof id !== 'string') throw new TypeError('task id must be a string');
    const task = this.tasks.get(id);
    if (!task) throw unknownTask(this.logDirectory, id);
    return task;
  }

  _checkDirectory(directory) {
    let stat;
    try { stat = fs.statSync(directory); } catch (error) {
      throw new Error(`background cwd is unavailable: ${error.message}`);
    }
    if (!stat.isDirectory()) throw new Error('background cwd is not a directory');
  }

  _open() {
    if (this.closed) throw new Error('background task manager is shut down');
  }
}

module.exports = BackgroundTaskManager;
