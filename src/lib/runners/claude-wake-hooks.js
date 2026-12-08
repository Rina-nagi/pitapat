'use strict';

const path = require('node:path');
const HOOK_TAG = '__MOUSECREW_CLAUDE_WAKE_HOOK_V1__';
// 工作区清单管画的四个时机；别的时机（Setup、Notification 等）照今天画。
const CONTRACT_TIMINGS = new Set(['PreToolUse', 'PostToolUse', 'UserPromptSubmit', 'Stop']);
const WAKE_ITEM = path.resolve(__dirname, '../../../kit/claude/wakeItem.js');

function shellQuote(value) {
  return `'${String(value).replaceAll("'", `'"'"'`)}'`;
}

function isOwnCommand(hook) {
  return hook?.type === 'command' && typeof hook.command === 'string'
    && hook.command.includes(WAKE_ITEM);
}

class ClaudeWakeHooks {
  constructor(runtimeExecutable = process.execPath) {
    this.runtimeExecutable = runtimeExecutable;
    this.pendingStarts = new Map();
  }

  settings(settings, cfg) {
    if (!cfg.wakeItems?.length) return settings;
    const hooks = settings.hooks && typeof settings.hooks === 'object'
      && !Array.isArray(settings.hooks) ? settings.hooks : {};
    const sessionStart = Array.isArray(hooks.SessionStart) ? hooks.SessionStart : [];
    const stateDirectory = path.join(cfg.workDir, '.mousecrew', 'wake', cfg.id);
    const total = cfg.wakeItems.length;
    const added = cfg.wakeItems.map((item, index) => {
      const launch = [
        'ELECTRON_RUN_AS_NODE=1', shellQuote(this.runtimeExecutable), shellQuote(WAKE_ITEM),
        shellQuote(JSON.stringify(item)), shellQuote(stateDirectory),
        shellQuote(index), shellQuote(total), shellQuote(HOOK_TAG),
      ].join(' ');
      const command = `${launch}; code=$?; if [ "$code" -ne 0 ]; then printf '%s\\n' ${shellQuote(HOOK_TAG)} >&2; exit "$code"; fi`;
      return { matcher: '', hooks: [{ type: 'command', command }] };
    });
    return { ...settings, hooks: { ...hooks, SessionStart: [...sessionStart, ...added] } };
  }

  claim(event) {
    if (event?.type !== 'system') return null;
    if (event.subtype === 'hook_started') {
      if (typeof event.hook_id === 'string') this.pendingStarts.set(event.hook_id, event);
      return { kind: 'started' };
    }
    if (!['hook_progress', 'hook_response'].includes(event.subtype)) return null;
    const started = this.pendingStarts.get(event.hook_id) || null;
    if (!ClaudeWakeHooks.isOwnEvent(event)) {
      this.pendingStarts.delete(event.hook_id);
      return { kind: 'other', started, event };
    }
    if (event.subtype === 'hook_progress') return { kind: 'own-progress' };
    this.pendingStarts.delete(event.hook_id);
    if (event.exit_code === 0 && event.outcome === 'success') return { kind: 'own-success' };
    return {
      kind: 'own-failure',
      event: {
        type: event.type,
        subtype: event.subtype,
        hook_name: event.hook_name,
        hook_event: event.hook_event,
        exit_code: event.exit_code,
        outcome: event.outcome,
        error: '开窗文件没递成',
      },
    };
  }

  static isOwnEvent(event) {
    return event?.type === 'system' && ['hook_progress', 'hook_response'].includes(event.subtype)
      && typeof event.stderr === 'string' && event.stderr.includes(HOOK_TAG);
  }

  static strip(args) {
    const output = [...args];
    const index = output.indexOf('--settings');
    if (index < 0) return output;
    const settings = JSON.parse(output[index + 1]);
    const hooks = settings.hooks && typeof settings.hooks === 'object'
      && !Array.isArray(settings.hooks) ? { ...settings.hooks } : null;
    if (!hooks || !Array.isArray(hooks.SessionStart)) return output;
    hooks.SessionStart = hooks.SessionStart.flatMap((entry) => {
      const kept = Array.isArray(entry?.hooks) ? entry.hooks.filter(hook => !isOwnCommand(hook)) : [];
      return kept.length ? [{ ...entry, hooks: kept }] : [];
    });
    if (!hooks.SessionStart.length) delete hooks.SessionStart;
    if (Object.keys(hooks).length) settings.hooks = hooks;
    else delete settings.hooks;
    output[index + 1] = JSON.stringify(settings);
    return output;
  }
}

module.exports = ClaudeWakeHooks;
module.exports.CONTRACT_TIMINGS = CONTRACT_TIMINGS;
