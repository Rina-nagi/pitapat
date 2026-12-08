'use strict';

const { validateExtraArgs } = require('../../kit/launch-options.mjs');
const { ACP_PROVIDERS } = require('../../kit/acp-providers.mjs');
const validateWakeItems = require('../../kit/core/wake/validate');
const { capabilitiesFor, isRunner, runnerKey, runnerNames } = require('./runner-capabilities');
const VALID_PERMISSIONS = new Set(['ask', 'never']);
const COMPACT_KIND = Object.freeze({ WORK: 'work', COMPANION: 'companion', MIXED: 'work-companion' });
const COMPACT_KINDS = Object.values(COMPACT_KIND);
const modeDescription = COMPACT_KINDS.map(value => JSON.stringify(value)).join(' or ');
const isHandoffMode = value => COMPACT_KINDS.includes(value);

function defaultCompactKind({ companionWorkspace = false, side = false } = {}) {
  if (side) return COMPACT_KIND.WORK;
  return companionWorkspace ? COMPACT_KIND.MIXED : COMPACT_KIND.WORK;
}

function validateWindowRow(a, where) {
  const errors = [];
  try { validateExtraArgs(a.extraArgs); } catch (error) { errors.push(`${where}: ${error.message}`); }
  const runner = runnerKey(a.runner);
  if (!isRunner(runner)) {
    errors.push(`${where}: runner "${runner}" must be one of ${runnerNames().join(' | ')}`);
  }
  if (runner === 'exec' && !(a.exec && a.exec.command)) {
    errors.push(`${where}: runner "exec" needs exec.command`);
  }
  if (a.permissions !== undefined && !VALID_PERMISSIONS.has(a.permissions)) {
    errors.push(`${where}: permissions must be "ask" or "never"`);
  }
  for (const key of ['localMcp', 'kimiCu', 'autoCompact', 'idleShutdown']) {
    if (a[key] !== undefined && typeof a[key] !== 'boolean') {
      errors.push(`${where}: ${key} must be a boolean`);
    }
  }
  if (a.compactKind !== undefined && !isHandoffMode(a.compactKind)) {
    errors.push(`${where}: compactKind must be ${modeDescription}`);
  }
  if (a.lifetick !== undefined && typeof a.lifetick !== 'boolean') {
    errors.push(`${where}: lifetick must be a boolean`);
  }
  if (a.wakeMessage !== undefined && a.wakeMessage !== null
      && (typeof a.wakeMessage !== 'string' || a.wakeMessage.length > 2000)) {
    errors.push(`${where}: wakeMessage must be null or a string of at most 2000 characters`);
  }
  if (a.wakeItems !== undefined) {
    if (!isRunner(runner) || !capabilitiesFor(runner).wakeItems) errors.push(`${where}: wakeItems are only supported by Claude and Pi windows`);
    else errors.push(...validateWakeItems(a.wakeItems).map(error => `${where}: ${error}`));
  }
  if (runner === 'claude' && a.claudeHome !== undefined
      && (typeof a.claudeHome !== 'string' || !a.claudeHome.trim())) {
    errors.push(`${where}: claudeHome must be a non-empty string when configured`);
  }
  if (runner === 'claude' && a.cliCommand !== undefined
      && (typeof a.cliCommand !== 'string' || !a.cliCommand.trim())) {
    errors.push(`${where}: cliCommand must be a non-empty string when configured`);
  }
  if (runner === 'pi') {
    if (!a.pi || typeof a.pi !== 'object' || Array.isArray(a.pi)) {
      errors.push(`${where}: runner "pi" needs pi config`);
    } else {
      for (const key of ['provider', 'model']) {
        if (typeof a.pi[key] !== 'string' || !a.pi[key].trim()) {
          errors.push(`${where}: pi.${key} must be a non-empty string`);
        }
      }
      if (a.pi.sessionDir !== undefined
          && (typeof a.pi.sessionDir !== 'string' || !a.pi.sessionDir.trim())) {
        errors.push(`${where}: pi.sessionDir must be a non-empty string when configured`);
      }
      for (const key of ['extensions', 'args']) {
        if (!Array.isArray(a.pi[key]) || a.pi[key].some((value) => typeof value !== 'string')) {
          errors.push(`${where}: pi.${key} must be an array of strings`);
        }
      }
      if (a.pi.command !== undefined
          && (!Array.isArray(a.pi.command) || a.pi.command.length === 0
            || a.pi.command.some((value) => typeof value !== 'string' || !value.trim()))) {
        errors.push(`${where}: pi.command must be a non-empty array of non-empty strings`);
      }
      if (a.pi.env !== undefined
          && (!a.pi.env || typeof a.pi.env !== 'object' || Array.isArray(a.pi.env)
            || Object.values(a.pi.env).some((value) => typeof value !== 'string'))) {
        errors.push(`${where}: pi.env must map strings to strings`);
      }
    }
  }
  if (runner === 'acp') {
    if (!a.acp || typeof a.acp !== 'object' || Array.isArray(a.acp)) {
      errors.push(`${where}: runner "acp" needs acp config`);
    } else {
      if (!Object.hasOwn(ACP_PROVIDERS, a.acp.provider)) errors.push(`${where}: acp.provider must be ${Object.keys(ACP_PROVIDERS).map(key => JSON.stringify(key)).join(' | ')}`);
      for (const key of ['model', 'command']) {
        if (a.acp[key] !== undefined && (typeof a.acp[key] !== 'string' || !a.acp[key].trim())) {
          errors.push(`${where}: acp.${key} must be a non-empty string when configured`);
        }
      }
      if (a.acp.env !== undefined
          && (!a.acp.env || typeof a.acp.env !== 'object' || Array.isArray(a.acp.env)
            || Object.values(a.acp.env).some(value => typeof value !== 'string'))) {
        errors.push(`${where}: acp.env must map strings to strings`);
      }
    }
  }
  return errors;
}

module.exports = { validateWindowRow, COMPACT_KIND, isHandoffMode, modeDescription, defaultCompactKind };