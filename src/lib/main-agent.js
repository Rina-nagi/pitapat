'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { selectMouseWindow } = require('./mouse-window-target');

const FILE = 'main-agent.json';

function createMainAgent({ dataDir, roster, workspaces, manager = null, fileSystem = fs }) {
  const file = path.join(dataDir, FILE);

  function configuredWorkspace() {
    let parsed;
    try {
      parsed = JSON.parse(fileSystem.readFileSync(file, 'utf8'));
    } catch (error) {
      if (error.code === 'ENOENT') return { workspace: null, problem: 'missing' };
      return { workspace: null, problem: 'invalid' };
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return { workspace: null, problem: 'invalid' };
    }
    if (parsed?.workspace == null) return { workspace: null, problem: 'missing' };
    if (typeof parsed.workspace !== 'string' || !parsed.workspace.trim()) {
      return { workspace: null, problem: 'invalid' };
    }
    return { workspace: parsed.workspace.trim(), problem: null };
  }

  function workspaceExists(id, windows) {
    return (workspaces() || []).some((item) => item.id === id)
      || windows.some((item) => item.workspace === id);
  }

  function resolve({ allowEmpty = false } = {}) {
    const setting = configuredWorkspace();
    if (setting.problem) return { workspace: setting.workspace, window: null, problem: setting.problem, agent: null };
    const windows = roster() || [];
    if (!workspaceExists(setting.workspace, windows)) {
      return { workspace: setting.workspace, window: null, problem: 'unknown_workspace', agent: null };
    }
    const candidates = windows.filter((item) => item.workspace === setting.workspace);
    if (candidates.length === 0) {
      return {
        workspace: setting.workspace,
        window: null,
        problem: allowEmpty ? null : 'no_window',
        agent: null,
      };
    }
    const mains = candidates.filter((item) => !item.side);
    const live = mains.length > 1 ? manager?.activeCompanionWindow?.(mains) : null;
    if (mains.length > 1 && !live) {
      return { workspace: setting.workspace, window: null, problem: 'ambiguous', agent: null };
    }
    const selected = live || mains[0] || selectMouseWindow(candidates, manager);
    return { workspace: setting.workspace, window: selected.id, problem: null, agent: selected };
  }

  function read() {
    const { workspace, window, problem } = resolve();
    return { workspace, window, problem };
  }

  function write(workspace) {
    if (workspace !== null && (typeof workspace !== 'string' || !workspace.trim())) {
      return { ok: false, status: 400, error: 'workspace must be a non-empty string or null' };
    }
    const value = typeof workspace === 'string' ? workspace.trim() : null;
    if (value !== null && !workspaceExists(value, roster() || [])) {
      return { ok: false, status: 400, error: 'unknown workspace', code: 'unknown_workspace' };
    }
    const temp = path.join(dataDir, `.${FILE}.${process.pid}.${crypto.randomUUID()}.tmp`);
    try {
      fileSystem.writeFileSync(temp, `${JSON.stringify({ workspace: value }, null, 2)}\n`);
      fileSystem.renameSync(temp, file);
    } catch (error) {
      try { fileSystem.unlinkSync(temp); } catch { /* absent */ }
      throw error;
    }
    return { ok: true, status: 200, ...read() };
  }

  return { FILE, read, resolve, write };
}

module.exports = { createMainAgent };
