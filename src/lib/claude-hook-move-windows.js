'use strict';

const fs = require('node:fs');
const expandTilde = require('./expand-tilde');
const ClaudeHookMoveError = require('./claude-hook-move-error');

const normalized = root => process.platform === 'win32' ? root.toLowerCase() : root;

class ClaudeHookMoveWindows {
  constructor(manager) { this.manager = manager; }

  sameDirectory(window, root) {
    try { return normalized(fs.realpathSync(expandTilde(window.workDir || window.workspaceDir))) === normalized(root); }
    catch (error) { if (error.code === 'ENOENT' || error.code === 'ENOTDIR') return false; throw error; }
  }

  prepare(root) {
    const windows = this.manager.list().filter(window => window.transport === 'local'
      && window.runner === 'claude' && this.sameDirectory(window, root));
    const busy = windows.filter(window => this.manager.configRestartBlocked(window.id));
    if (busy.length) throw new ClaudeHookMoveError('windows_busy', {
      windows: busy.map(window => ({ id: window.id, displayName: window.displayName || window.id })),
    });
    const status = this.manager.status(windows.map(window => window.id));
    return windows.filter(window => status[window.id].processAlive);
  }

  restart(windows) {
    for (const window of windows) this.manager.updateConfig(window.id, window, true);
  }
}

module.exports = ClaudeHookMoveWindows;
