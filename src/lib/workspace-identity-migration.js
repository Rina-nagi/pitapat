'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { atomicWrite } = require('./atomic-file');
const { withWorkspaceMouseName } = require('./mouse-name');

const VERSION = 1;
const STATE_FILE = 'workspace-identity-migration-v1.json';

function timestamp(now) {
  return now().toISOString().replace(/[:.]/g, '-');
}

function digest(content) {
  return crypto.createHash('sha256').update(content).digest('hex');
}

function identityOf(value, name = null) {
  if (!value || typeof value !== 'object' || Array.isArray(value)
      || typeof value.id !== 'string' || !Array.isArray(value.aliases)) return null;
  const displayName = value.name || name;
  return { id: value.id, ...(displayName ? { name: displayName } : {}), aliases: [...value.aliases] };
}

function log(level, code, text, backupPath = null) {
  return { level, kind: 'workspace-identity-migration', code, text, ...(backupPath ? { backupPath } : {}) };
}

function migrateWorkspaceIdentity({ agentsFile, fileSystem = fs, now = () => new Date() } = {}) {
  const stateFile = path.join(path.dirname(agentsFile), STATE_FILE);
  let state = null;
  try {
    if (fileSystem.existsSync(stateFile)) state = JSON.parse(fileSystem.readFileSync(stateFile, 'utf8'));
  } catch {
    return [log('warn', 'state_unreadable', '工作区身份迁移未运行：迁移状态读坏了')];
  }
  if (state?.version === VERSION && state.status === 'complete') return [];
  if (state && (state.version !== VERSION || !['preparing', 'prepared'].includes(state.status)
      || typeof state.backupPath !== 'string' || !state.backupPath
      || typeof state.sourceHash !== 'string' || !/^[a-f0-9]{64}$/.test(state.sourceHash))) {
    return [log('warn', 'state_invalid', '工作区身份迁移未运行：迁移状态格式不对')];
  }

  let raw;
  let parsed;
  try {
    raw = fileSystem.readFileSync(agentsFile, 'utf8');
    parsed = JSON.parse(raw);
  } catch (error) {
    if (error.code === 'ENOENT') return [];
    return [log('warn', 'roster_unreadable', '工作区身份迁移未运行：名册读不到')];
  }
  if (!Array.isArray(parsed.workspaces) || !Array.isArray(parsed.agents)) return [];

  const identities = new Map();
  const workspaces = parsed.workspaces.map((workspace) => {
    const sources = parsed.agents.filter((agent) => agent?.workspace === workspace?.id
      && !agent.side && identityOf(agent.homeIdentity));
    const sourceName = sources.length === 1 ? sources[0].displayName || sources[0].id : null;
    const current = identityOf(workspace?.homeIdentity, sourceName);
    if (current) {
      identities.set(workspace.id, current);
      return current.name === workspace.homeIdentity.name
        ? workspace : withWorkspaceMouseName({ ...workspace, homeIdentity: current }, current.name);
    }
    if (sources.length > 1) {
      identities.set(workspace.id, { ambiguous: true });
      return workspace;
    }
    const migrated = sources.length === 1 ? identityOf(sources[0].homeIdentity, sourceName) : null;
    if (migrated) identities.set(workspace.id, migrated);
    return migrated
      ? withWorkspaceMouseName({ ...workspace, homeIdentity: migrated }, migrated.name) : workspace;
  });

  if ([...identities.values()].some((identity) => identity.ambiguous)) {
    return [log('warn', 'ambiguous_workspace', '工作区身份迁移未运行：一个工作区里有多个身份来源')];
  }
  const owners = new Map();
  for (const [workspaceId, identity] of identities) {
    for (const name of [identity.id, identity.name, ...identity.aliases].filter(Boolean)) {
      if (owners.has(name) && owners.get(name) !== workspaceId) {
        return [log('warn', 'duplicate_identity', '工作区身份迁移未运行：同一个身份或别名出现在两个工作区')];
      }
      owners.set(name, workspaceId);
    }
  }

  const changed = workspaces.some((workspace, index) => workspace !== parsed.workspaces[index]);
  if (!changed && !state) return [];

  let migrationState = state;
  if (!migrationState) {
    const base = path.basename(agentsFile, path.extname(agentsFile));
    const backupPath = path.join(path.dirname(agentsFile), `${base}.${timestamp(now)}.迁移前.json`);
    migrationState = { version: VERSION, status: 'preparing', backupPath, sourceHash: digest(raw) };
    try {
      atomicWrite(fileSystem, stateFile, `${JSON.stringify(migrationState, null, 2)}\n`);
    } catch {
      return [log('warn', 'state_write_failed', '工作区身份迁移未运行：迁移状态没写成')];
    }
  }

  const { backupPath, sourceHash } = migrationState;
  let backupRaw;
  try {
    let backupValid = false;
    try {
      backupRaw = fileSystem.readFileSync(backupPath);
      backupValid = digest(backupRaw) === sourceHash;
    } catch { backupValid = false; }
    if (!backupValid) {
      if (digest(raw) !== sourceHash) {
        return [log('warn', 'backup_invalid', '工作区身份迁移未运行：迁移前备份不完整且原名册已经变化', backupPath)];
      }
      const mode = fileSystem.statSync(agentsFile).mode & 0o777;
      atomicWrite(fileSystem, backupPath, raw, mode);
      backupRaw = fileSystem.readFileSync(backupPath);
      if (digest(backupRaw) !== sourceHash) throw new Error('backup verification failed');
    }
  } catch {
    return [log('warn', 'backup_failed', '工作区身份迁移未运行：迁移前备份没写成', backupPath)];
  }

  if (changed && digest(raw) !== sourceHash) {
    let source;
    try { source = JSON.parse(backupRaw); } catch { source = null; }
    const sourceRest = source && { ...source, workspaces: undefined };
    const currentRest = { ...parsed, workspaces: undefined };
    const resumable = Array.isArray(source?.workspaces)
      && source.workspaces.length === workspaces.length
      && JSON.stringify(sourceRest) === JSON.stringify(currentRest)
      && parsed.workspaces.every((workspace, index) => {
        const value = JSON.stringify(workspace);
        const complete = workspaces[index];
        const withoutMouseName = { ...complete, mouseName: undefined };
        const legacyComplete = complete?.homeIdentity?.name
          ? { ...complete, homeIdentity: { ...complete.homeIdentity, name: undefined } } : complete;
        const legacyWithoutMouseName = legacyComplete === complete
          ? withoutMouseName : { ...legacyComplete, mouseName: undefined };
        return value === JSON.stringify(source.workspaces[index])
          || value === JSON.stringify(complete)
          || value === JSON.stringify(withoutMouseName)
          || value === JSON.stringify(legacyComplete)
          || value === JSON.stringify(legacyWithoutMouseName);
      });
    if (!resumable) {
      return [log('warn', 'roster_changed', '工作区身份迁移未运行：名册在备份后发生变化', backupPath)];
    }
  }

  if (migrationState.status !== 'prepared') {
    migrationState = { ...migrationState, status: 'prepared' };
    try {
      atomicWrite(fileSystem, stateFile, `${JSON.stringify(migrationState, null, 2)}\n`);
    } catch {
      return [log('warn', 'state_write_failed', '工作区身份迁移未运行：迁移状态没写成', backupPath)];
    }
  }

  if (!changed) {
    try {
      atomicWrite(fileSystem, stateFile, `${JSON.stringify({ ...migrationState, status: 'complete' }, null, 2)}\n`);
    } catch {
      return [log('warn', 'state_write_failed', '工作区身份已经迁完，但迁移状态没写成', backupPath)];
    }
    return [log('info', 'migrated', `工作区身份迁移完成；迁移前备份：${backupPath}`, backupPath)];
  }

  try {
    const mode = fileSystem.statSync(agentsFile).mode & 0o777;
    atomicWrite(fileSystem, agentsFile, `${JSON.stringify({ ...parsed, workspaces }, null, 2)}\n`, mode);
    atomicWrite(fileSystem, stateFile, `${JSON.stringify({ ...migrationState, status: 'complete' }, null, 2)}\n`);
  } catch {
    return [log('warn', 'migration_write_failed', '工作区身份迁移没写完，下次启动会接着做', backupPath)];
  }
  return [log('info', 'migrated', `工作区身份迁移完成；迁移前备份：${backupPath}`, backupPath)];
}

module.exports = { migrateWorkspaceIdentity, STATE_FILE, VERSION };
