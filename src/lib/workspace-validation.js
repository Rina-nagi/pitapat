'use strict';

const path = require('node:path');
const expandTilde = require('./expand-tilde');
const { validateWorkspaceHomeIdentities, isCompanionWorkspace } = require('./identity');
const { windowBrainNames } = require('./runner-capabilities');
const { workspaceMouseNameError } = require('./mouse-name');
const { validateWindowEnv } = require('./window-env');

// 工作区那两个开关（记忆库、召回）只在这一处判「算不算开」：没写、不是对象、某一项
// 不是 false，都算开。坏值不拦启动——一栏写坏了不该让后台起不来。
function memorySwitches(memory) {
  if (!memory || typeof memory !== 'object' || Array.isArray(memory)) return { library: true, recall: true };
  return { library: memory.library !== false, recall: memory.recall !== false };
}

const objectOf = (value) => (value && typeof value === 'object' && !Array.isArray(value) ? value : null);
const CONVERSATION_RELAY_CONTENTS = ['messages', 'messages_and_tools'];

// companion 的对话接力只在这一处算「开没开、带什么」：没写过、某一项写坏了，那一项按默认（开、仅对话消息），
// 坏值不拦启动；别的工作区没有这一栏。
function conversationRelay(workspace) {
  if (!isCompanionWorkspace(workspace)) return null;
  const relay = objectOf(workspace.conversationRelay);
  return {
    enabled: relay?.enabled !== false,
    content: CONVERSATION_RELAY_CONTENTS.includes(relay?.content) ? relay.content : 'messages',
  };
}

function conversationRelayPatchError(workspace, patch) {
  if (!workspace) return null;
  if (!isCompanionWorkspace(workspace)) return '只有陪伴工作区能设对话接力。';
  const relay = objectOf(patch);
  const keys = relay ? Object.keys(relay) : [];
  if (!keys.length || keys.some((key) => !['enabled', 'content'].includes(key))) {
    return '对话接力只收 enabled、content 两项。';
  }
  if (Object.hasOwn(relay, 'enabled') && typeof relay.enabled !== 'boolean') return '「enabled」要是 true 或 false。';
  if (Object.hasOwn(relay, 'content') && !CONVERSATION_RELAY_CONTENTS.includes(relay.content)) {
    return `「content」只能是 ${CONVERSATION_RELAY_CONTENTS.join('、')}。`;
  }
  return null;
}

const instant = (value) => (typeof value === 'string' && value.trim() && !Number.isNaN(Date.parse(value))
  ? value : null);

// 外部记忆库只在「点没点过接入」这一处判：没有那一栏、不是对象、since 解析不了，都当没点过
// （生死表：判不了一律往「不给路径、不读、不写名册」那头走）。
function memoryExternal(memory) {
  const external = objectOf(objectOf(memory)?.external);
  const since = instant(external?.since);
  return since ? { since, connectedAt: instant(external.connectedAt) } : null;
}

// 窗口配置里的 memory：两个开关，加上点过接入才有的 external（带展开后的工作区根）。
// 那个根只认工作区那一行：窗口自己的 workDir 可以是别处，提示词、五个口子、首话和 Pi 参数
// 读的必须是同一处。
function windowMemory(memory, workspaceWorkDir) {
  const switches = memorySwitches(memory);
  const external = memoryExternal(memory);
  if (!external || !workspaceWorkDir) return switches;
  return { ...switches, external: { ...external, workDir: path.resolve(expandTilde(workspaceWorkDir)) } };
}

function validateWorkspaces(workspaces) {
  const errors = [];
  const byId = new Map();
  const workDirs = new Map();
  const homes = validateWorkspaceHomeIdentities(workspaces);
  errors.push(...homes.errors);

  for (const [index, workspace] of workspaces.entries()) {
    const where = `workspace "${workspace && workspace.id ? workspace.id : `(index ${index})`}"`;
    if (!workspace || typeof workspace !== 'object' || Array.isArray(workspace)) {
      errors.push(`${where}: expected an object`);
      continue;
    }
    if (typeof workspace.id !== 'string' || !workspace.id.trim()) {
      errors.push(`${where}: id must be a non-empty string`);
    } else if (byId.has(workspace.id)) {
      errors.push(`${where}: duplicate id`);
    } else {
      byId.set(workspace.id, workspace);
    }
    if (typeof workspace.displayName !== 'string' || !workspace.displayName.trim()) {
      errors.push(`${where}: displayName must be a non-empty string`);
    }
    const mouseNameError = workspaceMouseNameError(workspace);
    if (mouseNameError) errors.push(`${where}: ${mouseNameError}`);
    if (typeof workspace.workDir !== 'string' || !workspace.workDir.trim()) {
      errors.push(`${where}: workDir must be a non-empty string`);
    } else {
      const resolved = path.resolve(expandTilde(workspace.workDir));
      if (workDirs.has(resolved)) {
        errors.push(`${where}: workDir resolves to the same path as workspace "${workDirs.get(resolved)}" (${resolved})`);
      } else {
        workDirs.set(resolved, workspace.id);
      }
    }
    if (workspace.sideLimit !== undefined
        && (!Number.isSafeInteger(workspace.sideLimit) || workspace.sideLimit < 0)) {
      errors.push(`${where}: sideLimit must be a non-negative integer`);
    }
    if (workspace.sideIdleMs !== undefined
        && (!Number.isSafeInteger(workspace.sideIdleMs) || workspace.sideIdleMs <= 0)) {
      errors.push(`${where}: sideIdleMs must be a positive integer`);
    }
    const envError = validateWindowEnv(workspace.env);
    if (envError) errors.push(`${where}: ${envError}`);
    if (workspace.mouse !== undefined) {
      if (!workspace.mouse || typeof workspace.mouse !== 'object' || Array.isArray(workspace.mouse)) {
        errors.push(`${where}: mouse must be an object when configured`);
      } else {
        if (typeof workspace.mouse.displayName !== 'string' || !workspace.mouse.displayName.trim()) {
          errors.push(`${where}: mouse.displayName must be a non-empty string`);
        }
        if (!windowBrainNames().includes(workspace.mouse.runner)) {
          errors.push(`${where}: mouse.runner must be one of ${windowBrainNames().join(' | ')}`);
        }
        if (workspace.homeIdentity != null) {
          errors.push(`${where}: homeIdentity is not supported in a locked workspace`);
        }
        for (const key of ['id', 'workspace', 'aliases', 'transport', 'workDir', 'homeIdentity']) {
          if (Object.hasOwn(workspace.mouse, key)) {
            errors.push(`${where}: mouse.${key} belongs to the window identity, not the locked mouse config`);
          }
        }
        if (workspace.mouse.pi && Object.hasOwn(workspace.mouse.pi, 'sessionDir')) {
          errors.push(`${where}: mouse.pi.sessionDir is created from each new window id`);
        }
      }
    }
  }

  return { errors, byId, homeNames: homes.names, workDirs };
}

module.exports = {
  validateWorkspaces, memorySwitches, memoryExternal, windowMemory,
  isCompanionWorkspace, conversationRelay, conversationRelayPatchError,
};
