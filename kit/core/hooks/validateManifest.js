'use strict';

const EVENTS = new Set(['SessionStart', 'UserPromptSubmit', 'PreToolUse', 'PostToolUse', 'Stop']);
const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);

function fail(at, why) {
  throw new Error(`${at}: ${why}`);
}

function validateHook(hook, at) {
  if (!object(hook) || typeof hook.type !== 'string' || !hook.type) fail(at, 'expected a hook with type');
  if (hook.type !== 'command') return;
  if (typeof hook.command !== 'string' || !hook.command.trim()) fail(`${at}.command`, 'expected a non-empty string');
  if (hook.timeout !== undefined && (!Number.isFinite(hook.timeout) || hook.timeout <= 0)) {
    fail(`${at}.timeout`, 'expected positive seconds');
  }
}

function validateGroup(group, at) {
  if (!object(group) || !Array.isArray(group.hooks)) fail(at, 'expected {matcher, hooks: []}');
  if (group.matcher !== undefined && typeof group.matcher !== 'string') fail(`${at}.matcher`, 'expected a string');
  if (group.matcher && group.matcher !== '*') {
    try { new RegExp(`^(?:${group.matcher})$`); } catch { fail(`${at}.matcher`, 'invalid regular expression'); }
  }
  group.hooks.forEach((hook, index) => validateHook(hook, `${at}.hooks[${index}]`));
}

function validateManifest(settings) {
  if (!object(settings) || Object.keys(settings).length !== 1 || !Object.hasOwn(settings, 'hooks')) {
    fail('settings', 'only the hooks key is allowed');
  }
  if (!object(settings.hooks)) fail('hooks', 'expected an object');
  const supported = [];
  const unsupported = [];
  for (const [event, groups] of Object.entries(settings.hooks)) {
    if (!Array.isArray(groups)) fail(`hooks.${event}`, 'expected an array');
    groups.forEach((group, index) => {
      validateGroup(group, `hooks.${event}[${index}]`);
      for (const hook of group.hooks) {
        const list = EVENTS.has(event) && hook.type === 'command' ? supported : unsupported;
        list.push({ event, matcher: group.matcher, hook });
      }
    });
  }
  return { settings, supported, unsupported };
}

module.exports = validateManifest;
