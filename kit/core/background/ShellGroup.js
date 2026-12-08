const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { spawn } = require('node:child_process');
const findGitBash = require('./findGitBash');
const WindowsCommand = require('./WindowsCommand');
const WindowsProcessIdentity = require('./WindowsProcessIdentity');
const stopProcessGroup = require('./process-group');
const stopWindowsProcessGroup = require('./stopWindowsProcessGroup');

class ShellGroup {
  static start(command, { cwd, env, stdio, directory, spawn: spawnImpl = spawn }) {
    if (typeof directory !== 'string' || !directory.trim()) throw new TypeError('directory must be non-empty');
    const windows = process.platform === 'win32';
    const text = windows ? new WindowsCommand(command).text : command;
    const executable = windows ? findGitBash() : '/bin/sh';
    const group = new ShellGroup();
    try {
      if (windows) {
        group.directory = fs.mkdtempSync(path.join(directory, 'mousecrew-shell-'));
        group.identity = new WindowsProcessIdentity(group.directory, crypto.randomUUID());
      }
      group.child = spawnImpl(executable, ['-c', text], {
        cwd,
        env: windows ? { ...(env === undefined ? process.env : env), ...group.identity.environment } : env,
        detached: !windows,
        ...(windows ? { windowsHide: true } : {}),
        stdio,
      });
      group.identity?.attach(group.child);
      group.child.once('error', () => group._cleanup());
      group.child.once('close', () => group._cleanup());
      return group;
    } catch (error) {
      group._cleanup();
      throw error;
    }
  }

  constructor() {
    this.child = null;
    this.identity = null;
    this.directory = null;
    this.cleanupError = null;
    this._cleaned = false;
  }

  _cleanup() {
    if (this._cleaned) return;
    this._cleaned = true;
    try { this.identity?.dispose(); } catch (error) { this.cleanupError = error; }
    try { if (this.directory) fs.rmdirSync(this.directory); } catch (error) { this.cleanupError ||= error; }
  }

  async stop(graceMs = 500) {
    if (!this.identity) return stopProcessGroup(this.child.pid, graceMs);
    const result = await stopWindowsProcessGroup(this.identity.stopRequest);
    if (result.reason) throw new Error(result.reason);
  }
}

module.exports = ShellGroup;
