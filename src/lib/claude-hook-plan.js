'use strict';

const workspaceHookMatch = require('./workspace-hook-match');
const ClaudeHookTranscript = require('./claude-hook-transcript');

class ClaudeHookPlan {
  constructor(snapshot, brands, workDir) {
    this.snapshot = snapshot;
    this.brands = brands;
    this.native = brands.find(brand => brand.key === 'claude');
    this.transcript = new ClaudeHookTranscript(workDir);
    this.manifest = snapshot.manifest.status === 'ready' ? structuredClone(snapshot.manifest.settings)
      : snapshot.manifest.status === 'missing' ? { hooks: {} } : null;
    this.keys = new Set((snapshot.manifest.supported || []).map(entry => this.key(entry.event, entry.matcher, entry.hook.command)));
    this.movable = [];
    this.staying = [];
    this.already = [];
    this.changes = [];
  }

  key(event, matcher, command) { return JSON.stringify([event, matcher ?? null, command]); }

  onlyNativeTool(event, matcher) {
    if (!['PreToolUse', 'PostToolUse'].includes(event)) return false;
    return this.brands.filter(brand => brand.key !== 'claude').every(brand =>
      workspaceHookMatch({ event, matcher }, { ...brand, platforms: [] }, process.platform) === 'never');
  }

  async reason(event, matcher, hook) {
    if (hook.type !== 'command') return 'not_command';
    if (!this.native.events.includes(event)) return 'event';
    if (this.onlyNativeTool(event, matcher)) return 'claude_only_tool';
    const why = await this.transcript.reason(hook.command);
    if (why === 'reads_transcript' && event === 'Stop' && this.brands.every(brand => brand.stopTranscript)) return null;
    return why;
  }

  async group(source, event, group) {
    const kept = [], added = [];
    for (const hook of group.hooks) {
      const base = { source, event, matcher: group.matcher ?? '' };
      const why = await this.reason(event, group.matcher, hook);
      if (why) {
        kept.push(hook);
        this.staying.push({ ...base, type: hook.type,
          ...typeof hook.command === 'string' && { command: hook.command }, why });
        continue;
      }
      const key = this.key(event, group.matcher, hook.command);
      if (this.keys.has(key)) this.already.push({ ...base, command: hook.command });
      else {
        this.keys.add(key);
        added.push(hook);
        this.movable.push({ ...base, command: hook.command, timeout: hook.timeout ?? null });
      }
    }
    if (added.length && this.manifest !== null) {
      (this.manifest.hooks[event] ||= []).push({ ...group, hooks: added });
    }
    return kept;
  }

  async source(source) {
    if (source.status !== 'ready') return;
    const settings = structuredClone(source.settings);
    const hooks = {};
    let changed = false;
    for (const [event, groups] of Object.entries(settings.hooks || {})) {
      const remaining = [];
      for (const group of groups) {
        const kept = await this.group(source.path, event, group);
        if (kept.length !== group.hooks.length) changed = true;
        if (kept.length) remaining.push({ ...group, hooks: kept });
      }
      if (remaining.length) hooks[event] = remaining;
    }
    if (!changed) return;
    if (Object.keys(hooks).length) settings.hooks = hooks;
    else delete settings.hooks;
    this.changes.push({ record: source, settings });
  }

  async build() {
    for (const source of this.snapshot.sources) await this.source(source);
    this.manifestChars = this.manifest === null ? null : JSON.stringify(this.manifest.hooks).length;
    this.limits = this.brands.map(brand => ({ key: brand.key, limit: brand.manifestLimit }));
    return this;
  }

  sources() {
    return this.snapshot.sources.map(({ path, status, line }) => ({ path, status, ...line !== undefined && { line } }));
  }
}

module.exports = ClaudeHookPlan;
