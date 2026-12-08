'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { atomicWrite } = require('./atomic-file');
const windowAvatarPath = require('../../kit/windowAvatarPath');
const expandTilde = require('./expand-tilde');
const workspaceAvatarPath = require('./workspace-avatar-path');

const VERSION = 1;
const STATE_FILE = 'workspace-avatar-migration-v1.json';

function log(level, code, text) {
  return { level, kind: 'workspace-avatar-migration', code, text };
}

function migrateWorkspaceAvatars({
  agentsFile,
  fileSystem = fs,
  homeDir = os.homedir(),
  now = () => new Date(),
} = {}) {
  const stateFile = path.join(path.dirname(agentsFile), STATE_FILE);
  let state = { version: VERSION, completed: {} };
  try {
    if (fileSystem.existsSync(stateFile)) state = JSON.parse(fileSystem.readFileSync(stateFile, 'utf8'));
  } catch {
    return [log('warn', 'state_unreadable', '工作区头像迁移未运行：迁移状态读坏了')];
  }
  if (!state || state.version !== VERSION || !state.completed
      || typeof state.completed !== 'object' || Array.isArray(state.completed)) {
    return [log('warn', 'state_invalid', '工作区头像迁移未运行：迁移状态格式不对')];
  }

  let parsed;
  try {
    parsed = JSON.parse(fileSystem.readFileSync(agentsFile, 'utf8'));
  } catch (error) {
    if (error.code === 'ENOENT') return [];
    return [log('warn', 'roster_unreadable', '工作区头像迁移未运行：名册读不到')];
  }
  if (!Array.isArray(parsed.workspaces) || !Array.isArray(parsed.agents)) return [];

  const completed = { ...state.completed };
  const logs = [];
  let changed = false;
  let copied = 0;
  for (const workspace of parsed.workspaces) {
    if (!workspace || typeof workspace.id !== 'string' || typeof workspace.workDir !== 'string'
        || Object.hasOwn(completed, workspace.id)) continue;
    const target = workspaceAvatarPath(expandTilde(workspace.workDir, homeDir));
    let source = null;
    if (!fileSystem.existsSync(target)) {
      source = parsed.agents.find((agent) => agent?.workspace === workspace.id && !agent.side
        && fileSystem.existsSync(windowAvatarPath(
          expandTilde(agent.workDir || workspace.workDir, homeDir), agent.id,
        ))) || null;
      if (source) {
        const sourcePath = windowAvatarPath(
          expandTilde(source.workDir || workspace.workDir, homeDir), source.id,
        );
        const temp = `${target}.${process.pid}.${crypto.randomUUID()}.tmp`;
        try {
          fileSystem.mkdirSync(path.dirname(target), { recursive: true });
          fileSystem.copyFileSync(sourcePath, temp);
          fileSystem.renameSync(temp, target);
          copied += 1;
        } catch {
          try { fileSystem.unlinkSync(temp); } catch { /* absent */ }
          logs.push(log('warn', 'copy_failed', `工作区头像迁移没搬成：${workspace.id}`));
          continue;
        }
      }
    }
    completed[workspace.id] = {
      at: now().toISOString(),
      sourceWindow: source?.id || null,
    };
    changed = true;
  }
  if (!changed) return logs;
  try {
    atomicWrite(fileSystem, stateFile, `${JSON.stringify({ version: VERSION, completed }, null, 2)}\n`);
  } catch {
    return [...logs, log('warn', 'state_write_failed', '工作区头像迁移状态没写成，下次启动会重试')];
  }
  return [...logs, log('info', 'migrated', `工作区头像迁移完成：${copied} 个工作区搬了旧头像`)];
}

module.exports = { migrateWorkspaceAvatars, STATE_FILE, VERSION };
