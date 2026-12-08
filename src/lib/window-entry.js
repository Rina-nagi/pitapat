'use strict';

// window-entry.js — what a window row in agents.json looks like the moment it is
// born. Extracted from routes/agents.js POST /api/workspaces/:id/windows
// so the side-window opener builds the same shape instead of a
// second, drifting recipe.

const path = require('path');
const { launchOptions } = require('../../kit/launch-options.mjs');
const { runnerKey, windowBrainNames } = require('./runner-capabilities');
const { windowRowFor } = require('./runners/window-config');
const { isCompanionWorkspace } = require('./workspace-validation');
const { defaultCompactKind } = require('./window-validation');

/**
 * The request-body rules a POSTed window must satisfy. `body` is the raw POST
 * body; accountRoot confines claudeHome. Returns an error string or null.
 */
function mouseConfigError(body, { claudeAccountsDir, lstat = (p) => require('fs').lstatSync(p) } = {}) {
  if (!body || !windowBrainNames().includes(body.runner)) return `runner must be one of ${windowBrainNames().map(name => `"${name}"`).join(' or ')}`;
  if (body.claudeHome !== undefined) {
    if (body.runner !== 'claude' || typeof body.claudeHome !== 'string' || !path.isAbsolute(body.claudeHome)) {
      return 'claudeHome must be an absolute Claude account directory';
    }
    const accountHome = path.resolve(body.claudeHome);
    if (path.dirname(accountHome) !== claudeAccountsDir) {
      return 'claudeHome must be a Claude account directory';
    }
    try {
      const stat = lstat(accountHome);
      if (!stat.isDirectory() || stat.isSymbolicLink()) return 'claudeHome must be a Claude account directory';
    } catch {
      return 'claudeHome must be a Claude account directory';
    }
  }
  if (body.permissions !== undefined && !['ask', 'never'].includes(body.permissions)) {
    return 'permissions must be "ask" or "never"';
  }
  for (const key of ['localMcp', 'kimiCu']) {
    if (body[key] !== undefined && typeof body[key] !== 'boolean') {
      return `${key} must be a boolean`;
    }
  }
  try { launchOptions(body); } catch (error) { return error.message; }
  if (body.contextLimit !== undefined
      && (!Number.isInteger(body.contextLimit) || body.contextLimit < 1)) {
    return 'contextLimit must be a positive integer when configured';
  }
  if (body.runner === 'claude' && body.cliCommand !== undefined
      && (typeof body.cliCommand !== 'string' || !body.cliCommand.trim())) {
    return 'cliCommand must be a non-empty string when configured';
  }
  if (body.runner === 'pi') {
    if (!body.pi || typeof body.pi !== 'object' || Array.isArray(body.pi)) {
      return 'runner "pi" needs pi config';
    }
    for (const key of ['provider', 'model']) {
      if (typeof body.pi[key] !== 'string' || !body.pi[key].trim()) {
        return `pi.${key} must be a non-empty string`;
      }
    }
    if (body.pi.command !== undefined
        && (!Array.isArray(body.pi.command) || body.pi.command.length === 0
          || body.pi.command.some((value) => typeof value !== 'string' || !value.trim()))) {
      return 'pi.command must be a non-empty array of non-empty strings';
    }
    if (body.pi.env !== undefined
        && (!body.pi.env || typeof body.pi.env !== 'object' || Array.isArray(body.pi.env)
          || Object.values(body.pi.env).some((value) => typeof value !== 'string'))) {
      return 'pi.env must map strings to strings';
    }
  }
  return null;
}

/**
 * Build the raw agents.json row for a new window.
 * `workspace` comes from the workspaces list; `body` the POST shape the old
 * route accepted. `id` is the caller's choice so side windows can derive things
 * from it. Locked-workspace mice get the minimal row.
 */
function buildWindowEntry({ workspace, body, id }) {
  const next = workspace.mouse
    ? { id, aliases: [], workspace: workspace.id }
    : {
      id,
      displayName: body.displayName.trim(),
      aliases: [],
      workspace: workspace.id,
      transport: 'local',
      runner: body.runner,
      permissions: body.permissions || 'ask',
      localMcp: body.localMcp !== false,
      kimiCu: body.kimiCu !== false,
      compactKind: body.compactKind === undefined
        ? defaultCompactKind({ companionWorkspace: isCompanionWorkspace(workspace) }) : body.compactKind,
      lifetick: false,
      wakeMessage: null,
    };
  if (!workspace.mouse) {
    for (const key of ['model', 'effort', 'contextLimit']) {
      if (body[key] !== undefined) next[key] = body[key];
    }
    Object.assign(next, launchOptions(body));
    Object.assign(next, windowRowFor(runnerKey(body.runner), {
      body, workDir: next.workDir || workspace.workDir, id,
    }));
  }
  return next;
}

module.exports = { buildWindowEntry, mouseConfigError };
