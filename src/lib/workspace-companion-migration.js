'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { atomicWrite } = require('./atomic-file');

const VERSION = 1;
const STATE_FILE = 'workspace-companion-migration-v1.json';
const LEGACY_COMPANION_ID = 'companion';

function timestamp(now) {
  return now().toISOString().replace(/[:.]/g, '-');
}

function digest(content) {
  return crypto.createHash('sha256').update(content).digest('hex');
}

function log(level, code, text, backupPath = null) {
  return { level, kind: 'workspace-companion-migration', code, text, ...(backupPath ? { backupPath } : {}) };
}

function isObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function withCompanionSwitch(workspace) {
  if (!isObject(workspace) || workspace.id !== LEGACY_COMPANION_ID || Object.hasOwn(workspace, 'companion')) {
    return workspace;
  }
  return { ...workspace, companion: true };
}

function withLegacyCompactKind(agent) {
  if (!isObject(agent) || Object.hasOwn(agent, 'compactKind')) return agent;
  return { ...agent, compactKind: agent.workspace === LEGACY_COMPANION_ID ? 'companion' : 'work' };
}

function invalidState() {
  return log('warn', 'state_invalid', '陪伴开关迁移未运行：迁移状态格式不对');
}

function stateIsPreparing(state) {
  return state.status === 'preparing' && typeof state.backupPath === 'string' && Boolean(state.backupPath)
    && typeof state.sourceHash === 'string' && /^[a-f0-9]{64}$/.test(state.sourceHash);
}

function readState(fileSystem, stateFile) {
  if (!fileSystem.existsSync(stateFile)) return { state: null };
  let state;
  try {
    state = JSON.parse(fileSystem.readFileSync(stateFile, 'utf8'));
  } catch {
    return { error: log('warn', 'state_unreadable', '陪伴开关迁移未运行：迁移状态读坏了') };
  }
  if (!isObject(state) || state.version !== VERSION) return { error: invalidState() };
  if (state.status === 'complete') return { done: true };
  if (!stateIsPreparing(state)) return { error: invalidState() };
  return { state };
}

function readRoster(fileSystem, agentsFile) {
  try {
    const raw = fileSystem.readFileSync(agentsFile, 'utf8');
    return { raw, parsed: JSON.parse(raw) };
  } catch (error) {
    if (error.code === 'ENOENT') return { skip: true };
    return { error: log('warn', 'roster_unreadable', '陪伴开关迁移未运行：名册读不到') };
  }
}

function backupMatches(fileSystem, backupPath, raw) {
  try {
    return digest(fileSystem.readFileSync(backupPath)) === digest(raw);
  } catch {
    return false;
  }
}

function backupIsRecorded(fileSystem, state) {
  try {
    return digest(fileSystem.readFileSync(state.backupPath)) === state.sourceHash;
  } catch {
    return false;
  }
}

function backupStem(agentsFile, now) {
  const base = path.basename(agentsFile, path.extname(agentsFile));
  return path.join(path.dirname(agentsFile), `${base}.${timestamp(now)}.陪伴开关迁移前`);
}

function freeBackupPath(fileSystem, agentsFile, now) {
  const stem = backupStem(agentsFile, now);
  let candidate = `${stem}.json`;
  for (let n = 2; fileSystem.existsSync(candidate); n += 1) candidate = `${stem}-${n}.json`;
  return candidate;
}

function createState(fileSystem, stateFile, agentsFile, raw, now) {
  const state = {
    version: VERSION, status: 'preparing', backupPath: freeBackupPath(fileSystem, agentsFile, now),
    sourceHash: digest(raw),
  };
  atomicWrite(fileSystem, stateFile, `${JSON.stringify(state, null, 2)}\n`);
  return state;
}

function ensureBackup(fileSystem, stateFile, agentsFile, state, raw, now, changed, firstRun) {
  const sourceHash = digest(raw);
  if (backupMatches(fileSystem, state.backupPath, raw)) {
    if (state.sourceHash === sourceHash) return { state };
    const next = { ...state, status: 'preparing', sourceHash };
    try {
      atomicWrite(fileSystem, stateFile, `${JSON.stringify(next, null, 2)}\n`);
    } catch {
      return { error: log('warn', 'state_write_failed', '陪伴开关迁移未运行：迁移状态没写成', state.backupPath) };
    }
    return { state: next };
  }
  if (!changed && !firstRun) return { state };
  const backupPath = freeBackupPath(fileSystem, agentsFile, now);
  try {
    atomicWrite(fileSystem, backupPath, raw, fileSystem.statSync(agentsFile).mode & 0o777);
    if (!backupMatches(fileSystem, backupPath, raw)) throw new Error('backup verification failed');
  } catch {
    return { error: log('warn', 'backup_failed', '陪伴开关迁移未运行：迁移前备份没写成', backupPath) };
  }
  const next = { ...state, status: 'preparing', backupPath, sourceHash };
  try {
    atomicWrite(fileSystem, stateFile, `${JSON.stringify(next, null, 2)}\n`);
  } catch {
    return { error: log('warn', 'state_write_failed', '陪伴开关迁移未运行：迁移状态没写成', backupPath) };
  }
  return { state: next };
}

function writeRoster(fileSystem, agentsFile, parsed, workspaces, agents) {
  atomicWrite(fileSystem, agentsFile, `${JSON.stringify({ ...parsed, workspaces, agents }, null, 2)}\n`,
    fileSystem.statSync(agentsFile).mode & 0o777);
}

function migrateWorkspaceCompanion({ agentsFile, fileSystem = fs, now = () => new Date() } = {}) {
  const stateFile = path.join(path.dirname(agentsFile), STATE_FILE);
  const loaded = readState(fileSystem, stateFile);
  if (loaded.error) return [loaded.error];
  if (loaded.done) return [];
  const roster = readRoster(fileSystem, agentsFile);
  if (roster.error) return [roster.error];
  if (roster.skip) return [];
  const { raw, parsed } = roster;
  if (!Array.isArray(parsed.workspaces) || !Array.isArray(parsed.agents)) return [];

  const workspaces = parsed.workspaces.map(withCompanionSwitch);
  const agents = parsed.agents.map(withLegacyCompactKind);
  const changed = workspaces.some((workspace, index) => workspace !== parsed.workspaces[index])
    || agents.some((agent, index) => agent !== parsed.agents[index]);

  let migrationState = loaded.state;
  if (!migrationState) {
    try {
      migrationState = createState(fileSystem, stateFile, agentsFile, raw, now);
    } catch {
      return [log('warn', 'state_write_failed', '陪伴开关迁移未运行：迁移状态没写成')];
    }
  }
  const backup = ensureBackup(fileSystem, stateFile, agentsFile, migrationState, raw, now, changed, !loaded.state);
  if (backup.error) return [backup.error];
  migrationState = backup.state;
  if (changed) {
    try {
      writeRoster(fileSystem, agentsFile, parsed, workspaces, agents);
    } catch {
      return [log('warn', 'migration_write_failed', '陪伴开关迁移没写完，下次启动会接着做',
        migrationState.backupPath)];
    }
  }
  try {
    atomicWrite(fileSystem, stateFile, `${JSON.stringify({ ...migrationState, status: 'complete' }, null, 2)}\n`);
  } catch {
    return [log('warn', 'state_write_failed', '陪伴开关迁移做完了，但迁移状态没写成', migrationState.backupPath)];
  }
  const kept = backupIsRecorded(fileSystem, migrationState);
  return [log(kept ? 'info' : 'warn', 'migrated', kept
    ? `陪伴开关迁移完成；迁移前备份：${migrationState.backupPath}`
    : '陪伴开关迁移完成；没有迁移前备份（找不到了）', kept ? migrationState.backupPath : null)];
}

module.exports = { migrateWorkspaceCompanion, STATE_FILE, VERSION };