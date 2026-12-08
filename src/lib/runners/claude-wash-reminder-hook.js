'use strict';

const path = require('node:path');
const ClaudeWashReminder = require('../claude-wash-reminder');

const SCRIPT = path.resolve(__dirname, '../../../kit/claude/washReminder.js');
const shellQuote = value => `'${String(value).replaceAll("'", `'"'"'`)}'`;
const ownCommand = hook => hook?.type === 'command'
  && typeof hook.command === 'string' && hook.command.includes(shellQuote(SCRIPT));

class ClaudeWashReminderHook {
  static settings(settings, cfg, runtimeExecutable) {
    const hooks = settings.hooks && typeof settings.hooks === 'object'
      && !Array.isArray(settings.hooks) ? settings.hooks : {};
    const postToolUse = Array.isArray(hooks.PostToolUse) ? hooks.PostToolUse : [];
    const command = [
      'ELECTRON_RUN_AS_NODE=1', shellQuote(runtimeExecutable), shellQuote(SCRIPT),
      shellQuote(ClaudeWashReminder.file(cfg.workDir, cfg.id)),
    ].join(' ');
    return { ...settings, hooks: { ...hooks, PostToolUse: [
      ...postToolUse, { matcher: '*', hooks: [{ type: 'command', command }] },
    ] } };
  }

  static strip(args) {
    const output = [...args];
    const index = output.indexOf('--settings');
    if (index < 0) return output;
    const settings = JSON.parse(output[index + 1]);
    const hooks = settings.hooks;
    if (!hooks || !Array.isArray(hooks.PostToolUse)) return output;
    hooks.PostToolUse = hooks.PostToolUse.flatMap(entry => {
      const kept = Array.isArray(entry?.hooks) ? entry.hooks.filter(hook => !ownCommand(hook)) : [];
      return kept.length ? [{ ...entry, hooks: kept }] : [];
    });
    if (!hooks.PostToolUse.length) delete hooks.PostToolUse;
    if (!Object.keys(hooks).length) delete settings.hooks;
    output[index + 1] = JSON.stringify(settings);
    return output;
  }
}

module.exports = ClaudeWashReminderHook;
