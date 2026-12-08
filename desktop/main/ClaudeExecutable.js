const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFile } = require('node:child_process');

class ClaudeExecutable {
  constructor({
    env = process.env,
    homeDir = os.homedir(),
    cwd = process.cwd(),
    platform = process.platform,
    execFileImpl = execFile,
    accessImpl = fs.accessSync,
    timeoutMs = 3_000,
  } = {}) {
    this.env = env;
    this.homeDir = homeDir;
    this.cwd = cwd;
    this.platform = platform;
    this.execFile = execFileImpl;
    this.access = accessImpl;
    this.timeoutMs = timeoutMs;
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
    for (const item of this.env.PATH.split(path.delimiter)) {
      const candidate = path.join(path.resolve(this.cwd, item || '.'), 'claude.exe');
      if (this._usable(candidate)) return candidate;
    }
    return null;
  }

  _fromLoginShell() {
    const shell = this.env.SHELL || '/bin/zsh';
    return new Promise((resolve) => {
      this.execFile(
        shell,
        ['-ilc', 'command -v claude'],
        { encoding: 'utf8', timeout: this.timeoutMs },
        (error, stdout) => {
          if (error) return resolve(null);
          const lines = String(stdout || '').split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
          return resolve([...lines].reverse().find((line) => this._usable(line)) || null);
        },
      );
    });
  }

  async locate() {
    if (this.platform === 'win32') {
      const direct = this._fromPath();
      if (direct) return direct;
      const fallback = path.join(this.homeDir, '.local', 'bin', 'claude.exe');
      return this._usable(fallback) ? fallback : null;
    }
    const shellResult = await this._fromLoginShell();
    if (shellResult) return shellResult;
    const fallbacks = [
      path.join(this.homeDir, '.local', 'bin', 'claude'),
      '/opt/homebrew/bin/claude',
      '/usr/local/bin/claude',
    ];
    return fallbacks.find((candidate) => this._usable(candidate)) || null;
  }
}

module.exports = ClaudeExecutable;
