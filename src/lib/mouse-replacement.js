'use strict';

const { launchOptions } = require('../../kit/launch-options.mjs');
const { validateAgents, normalizeAgent } = require('../config');
const { capabilitiesFor } = require('./runner-capabilities');
const { windowConfigKeys, windowRowFor } = require('./runners/window-config');

function refused(status, reason, error, details) {
  return { ok: false, status, reason, body: { error,
    ...(['seat_not_local', 'invalid_mouse_config', 'workspace_wake_memory_unsupported'].includes(reason) ? { code: reason } : {}),
    ...(details ? { details } : {}) } };
}

function withoutMouseConfig(agent) {
  const next = { ...agent };
  for (const key of [
    'runner', 'exec', 'pi', 'model', 'effort', 'contextLimit', 'cliCommand',
  ]) delete next[key];
  if (Array.isArray(next.wakeItems) && next.wakeItems.length === 0) delete next.wakeItems;
  return next;
}

function createMouseReplacement({ rosterStore, manager, config, mouseConfigError }) {
  function prepare(id, body) {
    const cfg = manager.get(id);
    if (!cfg) return refused(404, 'unknown_agent', 'unknown agent');
    if (cfg.transport !== 'local') return refused(409, 'seat_not_local', 'only local seats can change mice');
    const error = mouseConfigError(body);
    if (error) return refused(400, 'invalid_mouse_config', error);
    const currentRoster = rosterStore.roster;
    const currentWorkspaces = rosterStore.workspaces;
    const index = currentRoster.findIndex(agent => agent.id === id);
    if (index < 0) return refused(500, 'roster_out_of_sync', 'agent roster is out of sync');
    const workspaceIndex = currentWorkspaces.findIndex(item => item.id === cfg.workspace && item.mouse);
    const lockedWorkspace = workspaceIndex >= 0 ? currentWorkspaces[workspaceIndex] : null;
    if (lockedWorkspace && !capabilitiesFor(body.runner).wakeItems && lockedWorkspace.mouse.wakeItems?.length) {
      return refused(409, 'workspace_wake_memory_unsupported', '这个工作区配了开窗记忆，所选窗口类型读不了。请换成 Claude 或 Pi，或先清掉开窗记忆。');
    }
    const source = lockedWorkspace ? lockedWorkspace.mouse : currentRoster[index];
    const next = { ...withoutMouseConfig(source), runner: body.runner };
    if (!lockedWorkspace) {
      if (body.permissions !== undefined) next.permissions = body.permissions;
      if (body.localMcp !== undefined) next.localMcp = body.localMcp;
      if (body.kimiCu !== undefined) next.kimiCu = body.kimiCu;
    }
    for (const key of ['model', 'effort', 'contextLimit']) {
      if (body[key] !== undefined) next[key] = body[key];
    }
    const launch = launchOptions(body);
    if (lockedWorkspace) {
      delete launch.permissions;
      delete launch.workDir;
    }
    Object.assign(next, launch);
    const brainKeys = windowConfigKeys(body.runner);
    // A blank old claudeHome is left in place so validateAgents keeps reporting it;
    // anything else the target brain does not own is cleared before its own keys land.
    if (!brainKeys.includes('claudeHome')
        || (body.claudeHome === undefined && typeof next.claudeHome === 'string' && next.claudeHome.trim())) {
      delete next.claudeHome;
    }
    Object.assign(next, windowRowFor(body.runner, {
      body,
      workDir: next.workDir || currentWorkspaces.find(w => w.id === cfg.workspace)?.workDir || cfg.workDir,
      id: lockedWorkspace ? null : cfg.id,
    }));
    const nextRoster = currentRoster.map((agent, at) => at === index && !lockedWorkspace ? next : agent);
    const nextWorkspaces = lockedWorkspace ? currentWorkspaces.map((item, at) => (
      at === workspaceIndex ? { ...item, mouse: next } : item
    )) : currentWorkspaces;
    return { ok: true, id, nextRoster, nextWorkspaces };
  }

  function validate(prepared) {
    const { id, nextRoster, nextWorkspaces } = prepared;
    const { errors } = validateAgents(nextRoster, nextWorkspaces);
    if (errors.length) return refused(400, 'invalid_roster', 'agent roster is invalid', errors);
    try {
      const target = normalizeAgent(nextRoster.find(agent => agent.id === id), nextWorkspaces, {
        browserMcp: config.browserMcp, imageMcp: config.imageMcp,
        replyAttachmentMcp: config.replyAttachmentMcp, crewMcp: config.crewMcp, todoMcp: config.todoMcp,
      });
      return { ok: true, id, config: target, nextRoster, nextWorkspaces };
    } catch (error) {
      return refused(500, 'roster_update_failed', `agent roster update failed: ${error.message}`);
    }
  }

  function commit(prepared, replaceManager) {
    rosterStore.commitRoster(prepared.nextRoster, prepared.nextWorkspaces, nextAgents => {
      replaceManager(nextAgents.find(agent => agent.id === prepared.id));
    });
  }

  return { prepare, validate, commit };
}

module.exports = { createMouseReplacement };
