const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFile } = require('node:child_process');

class ExecutableLocator {
  constructor(command, {
    env = process.env,
    homeDir = os.homedir(),
    cwd = process.cwd(),
    platform = process.platform,
    execFileImpl = execFile,
    accessImpl = fs.accessSync,
    timeoutMs = 3_000,
    fallbacks = [],
  } = {}) {
    if (typeof command !== 'string' || !/^[A-Za-z0-9._+-]+$/.test(command)) {
      throw new TypeError('executable name is invalid');
    }
    this.command = command;
    this.env = env;
    this.homeDir = homeDir;
    this.cwd = cwd;
    this.platform = platform;
    this.execFile = execFileImpl;
    this.access = accessImpl;
    this.timeoutMs = timeoutMs;
    this.fallbacks = fallbacks;
    this.children = new Set();
    this.closed = false;
  }

  _usable(candidate) {
    if (!candidate || !path.isAbsolute(candidate)) return false;
    try {
      this.access(candidate, fs.constants.X_OK);
      return true;
    } catch {
      return false;
    }
  }

  _fromPath() {
    if (typeof this.env.PATH !== 'string') return null;
    const name = this.platform === 'win32' ? `${this.command}.exe` : this.command;
    for (const item of this.env.PATH.split(path.delimiter)) {
      const candidate = path.join(path.resolve(this.cwd, item || '.'), name);
      if (this._usable(candidate)) return candidate;
    }
    return null;
  }

  _fromLoginShell(signal) {
    // Windows has no login shell to ask; SHELL is set by Git Bash there, not by us.
    if (this.platform === 'win32') return Promise.resolve(null);
    if (this.closed || signal?.aborted) return Promise.resolve(null);
    const shell = this.env.SHELL;
    if (!this._usable(shell)) return Promise.resolve(null);
    return new Promise((resolve) => {
      let settled = false;
      let child;
      const finish = value => {
        if (settled) return;
        settled = true;
        signal?.removeEventListener('abort', abort);
        resolve(value);
      };
      const abort = () => {
        if (child && this.children.has(child)) {
          try { child.kill('SIGKILL'); } catch {}
        }
        finish(null);
      };
      child = this.execFile(
        shell,
        ['-ilc', `command -v ${this.command}`],
        { encoding: 'utf8', timeout: this.timeoutMs },
        (error, stdout) => {
          if (error || this.closed || signal?.aborted) return finish(null);
          const lines = String(stdout || '').split(/\r?\n/).map(line => line.trim()).filter(Boolean);
          return finish([...lines].reverse().find(line => this._usable(line)) || null);
        },
      );
      if (child?.once) {
        this.children.add(child);
        child.once('close', () => this.children.delete(child));
      }
      if (this.closed || signal?.aborted) abort();
      else signal?.addEventListener('abort', abort, { once: true });
    });
  }

  async locate(signal) {
    if (this.closed || signal?.aborted) return null;
    const direct = this._fromPath();
    if (direct) return direct;
    const shellResult = await this._fromLoginShell(signal);
    if (this.closed || signal?.aborted) return null;
    if (shellResult) return shellResult;
    const candidates = this.fallbacks.map(candidate => {
      if (typeof candidate === 'string') return candidate.replace(/^~(?=\/)/, this.homeDir);
      const directory = Object.entries(this.env).find(([key]) => key.toLowerCase() === candidate.env.toLowerCase())?.[1];
      return directory ? path.join(directory, ...candidate.path) : null;
    });
    return candidates.find(candidate => this._usable(candidate)) || null;
  }

  destroy() {
    if (this.closed) return;
    this.closed = true;
    for (const child of this.children) {
      try { child.kill('SIGKILL'); } catch {}
    }
  }
}

module.exports = ExecutableLocator;
