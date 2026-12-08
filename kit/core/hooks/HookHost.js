'use strict';

const fs = require('node:fs');
const validateManifest = require('./validateManifest');
const selectHooks = require('./selectHooks');
const runHook = require('./runHook');
const interpretOutput = require('./interpretOutput');
const HookJournal = require('./HookJournal');

class HookHost {
  constructor({ snapshotPath, workDir, env, journalPath, assertJournalWritePath, startGroup, stopGroup }) {
    const text = fs.readFileSync(snapshotPath, 'utf8');
    let settings;
    try { settings = JSON.parse(text); } catch { throw new Error('workspace hooks: snapshot invalid JSON'); }
    this.manifest = validateManifest(settings);
    this.options = { workDir, env: { ...env }, startGroup, stopGroup };
    this.journal = new HookJournal(journalPath, assertJournalWritePath);
  }

  recordFailure(event, command, detail) {
    return this.journal.append({ event, command, detail, kind: 'failure' });
  }

  recordUnknown(event, toolName) {
    return this.journal.append({ event, toolName, kind: 'unknown_tool' });
  }

  recordStopLimit(command, limit) {
    return this.journal.append({ event: 'Stop', command, kind: 'stop_limit', detail: `收尾门连拦 ${limit} 次，放行了` });
  }

  async run(event, { signal, unknownTools = [], deadline } = {}) {
    if (signal?.aborted) return { decision: 'allow', reason: '', context: '' };
    for (const name of unknownTools) await this.recordUnknown(event.hook_event_name, name);
    const hooks = selectHooks(this.manifest, event);
    const results = await Promise.all(hooks.map(hook => runHook(hook, event, { ...this.options, signal, deadline })));
    if (signal?.aborted) return { decision: 'allow', reason: '', context: '' };
    const reasons = [], context = [];
    let blocked = false;
    for (let index = 0; index < hooks.length; index += 1) {
      const result = interpretOutput(results[index]);
      const hook = hooks[index];
      if (result.kind === 'broken') {
        await this.recordFailure(event.hook_event_name, hook.command, result.detail);
        if (hook.onFailure === 'block') {
          blocked = true;
          reasons.push(`钩子坏了：${hook.command}：${result.detail}`);
        }
      }
      if (result.kind === 'block') { blocked = true; reasons.push(result.reason); }
      if (result.context) context.push(result.context);
    }
    return { decision: blocked ? 'block' : 'allow', reason: reasons.join('\n'), context: context.join('\n') };
  }
}

module.exports = HookHost;
