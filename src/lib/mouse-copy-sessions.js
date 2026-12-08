'use strict';

const fs = require('node:fs');
const path = require('node:path');
const washDirectories = require('../../kit/core/wash-dirs/washDirectories');
const MouseCopyPlan = require('./mouse-copy-plan');

class MouseCopySessions {
  constructor(manager) { this.manager = manager; }

  lock(workspaceId) {
    const held = [];
    try {
      for (const window of this.manager.list().filter(window => window.workspace === workspaceId && window.transport === 'local' && !window.bridged)) {
        const runtime = this.manager.runtime(window.id), token = runtime.beginSessionChange();
        if (!token) throw MouseCopyPlan.failure('target_busy');
        held.push({ window, runtime, token });
      }
      return held;
    } catch (error) { this.release(held); throw error; }
  }

  release(held) {
    for (const { runtime, token } of held) runtime.endSessionChange(token);
  }

  snapshot(held) {
    return held.map(({ window, runtime }) => ({ id: window.id, localSessionId: runtime.localSessionId }));
  }

  retire(root, directory, timestamp) {
    let entries;
    try {
      let target = root;
      for (const part of path.relative(root, directory).split(path.sep)) {
        target = path.join(target, part);
        if (fs.lstatSync(target).isSymbolicLink()) throw new Error('redirected');
      }
      entries = fs.readdirSync(directory, { withFileTypes: true }).filter(entry => !entry.isDirectory());
    } catch (error) { if (error.code === 'ENOENT') return; throw error; }
    if (!entries.length) return;
    const retired = path.join(directory, 'retired', timestamp);
    for (const target of [path.join(directory, 'retired'), retired]) {
      try { fs.mkdirSync(target); } catch (error) { if (error.code !== 'EEXIST') throw error; }
      if (fs.lstatSync(target).isSymbolicLink() || !fs.statSync(target).isDirectory()) throw new Error('redirected');
    }
    for (const entry of entries) fs.renameSync(path.join(directory, entry.name), path.join(retired, entry.name));
  }

  reset(held, snapshots, timestamp) {
    for (const { window, runtime, token } of held) {
      const previous = snapshots.find(row => row.id === window.id);
      if (!previous || runtime.localSessionId !== previous.localSessionId) continue;
      const { handoff, compact, handoffPrewrite } = washDirectories(window.workDir, window.id);
      for (const directory of [handoff, compact, handoffPrewrite]) this.retire(path.resolve(window.workDir), directory, timestamp);
      runtime.newSession(token);
    }
  }
}

module.exports = MouseCopySessions;
