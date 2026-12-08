'use strict';

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { atomicWrite } = require('./atomic-file');
const WindowProcessIdentity = require('./window-process-identity');
const stopWindowsProcess = require('./stop-windows-process');

class WindowProcesses {
  constructor(directory, { say }) {
    this.directory = directory || null;
    this.say = say;
    this.identity = new WindowProcessIdentity();
    this.file = directory ? path.join(directory, `window-processes-${process.pid}-${Date.now()}-${crypto.randomUUID()}.json`) : null;
    this.current = new Map();
    this.previous = new Map();
    this.tasks = new Map();
    this.controller = new AbortController();
    this.closing = false;
    if (this.directory) this.load();
    this.recover([...this.previous.values()].flatMap(entries => [...entries]));
  }

  valid(entry) {
    return entry && typeof entry.windowId === 'string' && entry.windowId.length > 0
      && typeof entry.windowName === 'string' && (entry.sessionId === null || typeof entry.sessionId === 'string')
      && Number.isSafeInteger(entry.pid) && entry.pid > 1
      && Array.isArray(entry.spawnedAt) && entry.spawnedAt.length === 2
      && entry.spawnedAt.every(Number.isFinite) && entry.spawnedAt[0] <= entry.spawnedAt[1] && this.identity.valid(entry);
  }

  load() {
    let files;
    try { files = fs.readdirSync(this.directory); }
    catch (error) { this.say('warn', `窗口进程名单目录读不了：${this.directory}（${error.code}）`); return; }
    for (const name of files.filter(name => /^window-processes-.*\.json$/.test(name))) {
      const file = path.join(this.directory, name);
      if (file === this.file) continue;
      try {
        if (!fs.lstatSync(file).isFile()) throw new Error('不是普通文件');
        const value = JSON.parse(fs.readFileSync(file, 'utf8'));
        if (!value || !Array.isArray(value.entries) || !value.entries.every(entry => this.valid(entry))) throw new Error('格式坏');
        this.previous.set(file, new Set(value.entries));
      } catch {
        const retained = `${file}.broken-${Date.now()}-${crypto.randomUUID()}`;
        try { fs.renameSync(file, retained); this.say('warn', `窗口进程名单读不了或格式坏，没收任何进程；原件留在 ${retained}`); }
        catch (error) { this.say('warn', `窗口进程名单读不了，没收任何进程；原件还在 ${file}（改名失败 ${error.code}）`); }
      }
    }
    this.removeResolvedFiles();
  }

  entriesFor(id) {
    return [...this.previous.values()].flatMap(entries => [...entries]).filter(entry => entry.windowId === id);
  }

  removeResolvedFiles() {
    if (this.closing) return;
    for (const [file, entries] of this.previous) {
      if (entries.size) continue;
      try { fs.unlinkSync(file); this.previous.delete(file); }
      catch (error) { this.say('warn', `窗口进程已认清，旧名单删除失败：${file}（${error.code}）`); }
    }
  }

  applyRecovery({ entry, resolved, detail }) {
    if (this.closing || ![...this.previous.values()].some(pending => pending.has(entry))) return;
    if (detail) this.say(resolved ? 'info' : 'warn', `窗口 ${entry.windowName} (${entry.windowId}) pid=${entry.pid} 会话=${entry.sessionId?.slice(0, 8) || '无'}：${detail}`);
    if (!resolved) return;
    for (const pending of this.previous.values()) pending.delete(entry);
    this.removeResolvedFiles();
    if (!this.entriesFor(entry.windowId).length) this.tasks.get(entry.windowId)?.resolve();
  }

  recover(entries) {
    if (!entries.length || this.closing) return null;
    const tasks = new Map([...new Set(entries.map(entry => entry.windowId))].map(id => [id, Promise.withResolvers()]));
    for (const [id, task] of tasks) this.tasks.set(id, task);
    this.identity.collect(entries, this.controller.signal, result => this.applyRecovery(result)).then(results => {
      for (const result of results) this.applyRecovery(result);
    }).catch(error => {
      this.say('warn', `窗口进程接班失败，没收无法确认的进程（${error.code || error.name}）`);
    }).finally(() => {
      for (const [id, task] of tasks) {
        if (this.tasks.get(id) === task) this.tasks.delete(id);
        task.resolve();
      }
    });
    return tasks.get(entries[0].windowId).promise;
  }

  beforeStart(id) {
    if (this.closing) return Promise.resolve(false);
    const entries = this.entriesFor(id);
    if (!entries.length) return null;
    const work = this.tasks.get(id)?.promise || this.recover(entries);
    return work.then(() => !this.closing && !this.entriesFor(id).length);
  }

  save() {
    if (!this.file) return;
    atomicWrite(fs, this.file, JSON.stringify({ entries: [...this.current.values()].map(value => value.entry).filter(Boolean) }));
  }

  record(runtime, proc) {
    if (!proc.pid) return null;
    const entry = { windowId: runtime.name, windowName: runtime.cfg.displayName || runtime.name,
      sessionId: runtime.sessionId || runtime.localSessionId || null, pid: proc.pid,
      spawnedAt: proc._mousecrewSpawnedAt };
    let resolveClose;
    const closed = new Promise(resolve => { resolveClose = resolve; });
    const current = { entry: null, closed };
    this.current.set(proc, current);
    const remove = () => {
      if (!this.current.delete(proc)) return;
      resolveClose();
      try { this.save(); }
      catch (error) { this.say('warn', `窗口 ${entry.windowName} (${entry.windowId}) pid=${entry.pid} 已退，名单更新失败（${error.code}）`); }
    };
    proc.once('close', () => {
      const cleanup = stopWindowsProcess.cleanupFor(proc);
      if (cleanup) cleanup.then(remove);
      else remove();
    });
    try {
      if (this.file && this.identity.linux) {
        const linux = this.identity.capture(proc.pid);
        if (!linux) return null;
        entry.linux = linux;
      }
      if (!this.current.has(proc)) return null;
      current.entry = entry;
      this.save();
      return null;
    } catch (error) {
      if (!this.current.has(proc)) return null;
      proc.stdin?.on('error', () => {});
      try {
        if (process.platform !== 'win32') process.kill(-proc.pid, 'SIGKILL');
        else proc.kill('SIGKILL');
      } catch (failure) { if (failure.code !== 'ESRCH') this.say('error', `刚起的窗口进程收不掉 pid=${proc.pid}（${failure.code}）`); }
      const reason = current.entry ? '窗口进程名单写不进去' : '窗口进程身份读不了，名单没记成';
      return new Error(`${reason}（${error.code || error.message}），已停止刚起的进程 pid=${proc.pid}，这次启动失败`);
    }
  }

  waitForClose() {
    this.closing = true;
    this.controller.abort();
    if (!this.current.size) return Promise.resolve();
    const processes = [...this.current.keys()];
    let timer;
    return Promise.race([
      Promise.all([...this.current.values()].map(value => value.closed)),
      new Promise(resolve => { timer = setTimeout(resolve, 6000); }),
    ]).then(() => Promise.all(processes.map(proc => stopWindowsProcess.cleanupFor(proc))))
      .finally(() => clearTimeout(timer));
  }
}

module.exports = WindowProcesses;
