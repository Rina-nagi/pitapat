'use strict';

// roster-store.js — the agents.json file is the roster's home. Every route that
// adds, replaces, or removes a window goes through commit() so the file, the
// normalized config the manager sees, and the group identity move in one step.
// Extracted verbatim from routes/agents.js; the side-window opener
// needs the same write path and a second copy would drift.

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { normalizeAgent } = require('../config');
const { buildIdentity } = require('./identity');

function createRosterStore({ manager, identity, workspace, config, roster, agentsFile }) {
  let currentRoster = roster.map((agent) => ({ ...agent }));
  const currentWorkspaces = (config.workspaces || []).map((workspace) => ({ ...workspace }));

  function writeRosterContent(content) {
    if (!agentsFile) throw new Error('agents file path is unavailable');
    const temp = path.join(
      path.dirname(agentsFile),
      `.${path.basename(agentsFile)}.${process.pid}.${crypto.randomUUID()}.tmp`,
    );
    try {
      fs.writeFileSync(temp, content, { mode: 0o600 });
      fs.renameSync(temp, agentsFile);
    } catch (error) {
      try { fs.unlinkSync(temp); } catch { /* absent */ }
      throw error;
    }
  }

  function writeRoster(nextRoster, workspaces = currentWorkspaces) {
    writeRosterContent(JSON.stringify({
      ...(workspaces.length ? { workspaces } : {}),
      agents: nextRoster,
    }, null, 2) + '\n');
  }

  function commitRoster(nextRoster, nextWorkspaces, updateManager) {
    const workspaceChanged = nextWorkspaces !== currentWorkspaces;
    const workspaceSnapshot = workspaceChanged
      ? nextWorkspaces.map((item) => ({ ...item }))
      : currentWorkspaces;
    const nextAgents = nextRoster.map((agent) => normalizeAgent(agent, workspaceSnapshot, {
      browserMcp: config.browserMcp,
      imageMcp: config.imageMcp,
      replyAttachmentMcp: config.replyAttachmentMcp,
      crewMcp: config.crewMcp,
      todoMcp: config.todoMcp,
    }));
    buildIdentity(nextAgents);
    const previousContent = fs.readFileSync(agentsFile);
    writeRoster(nextRoster, workspaceSnapshot);
    try {
      updateManager(nextAgents);
    } catch (error) {
      try { writeRosterContent(previousContent); } catch {}
      throw error;
    }
    // Mutate, don't reassign: callers hold the live array so reads after a
    // commit still see the committed roster.
    currentRoster.splice(0, currentRoster.length, ...nextRoster);
    if (workspaceChanged) {
      currentWorkspaces.splice(0, currentWorkspaces.length, ...workspaceSnapshot);
      config.workspaces = currentWorkspaces;
    }
    const agents = manager.list();
    identity.replace(agents);
    workspace.refresh(agents);
  }

  return {
    writeRosterContent,
    writeRoster,
    commitRoster,
    get roster() { return currentRoster; },
    get workspaces() { return currentWorkspaces; },
  };
}

module.exports = { createRosterStore };
