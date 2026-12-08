'use strict';

const { clipped } = require('./clip');
const toolDisplay = require('./tool-display');

class AcpUpdates {
  constructor(workDir, runtime, name) {
    this.workDir = workDir;
    this.runtime = runtime;
    this.name = name;
    this.thought = null;
    this.serial = 0;
    this.tools = new Map();
  }

  finish() {
    if (!this.thought) return [];
    const { id, startedAt } = this.thought;
    this.thought = null;
    return [{ type: 'thinking', phase: 'end', id, durationMs: Date.now() - startedAt, activity: true }];
  }

  translate(update) {
    if (update.sessionUpdate === 'agent_thought_chunk' && update.content?.type === 'text') {
      const signals = [];
      if (!this.thought) {
        this.thought = { id: `thought-${++this.serial}`, startedAt: Date.now() };
        signals.push({ type: 'thinking', phase: 'start', ...this.thought, activity: true });
      }
      signals.push({ type: 'thinking', phase: 'delta', id: this.thought.id,
        text: update.content.text, activity: true });
      return signals;
    }
    if (update.sessionUpdate === 'agent_message_chunk' && update.content?.type === 'text') {
      return [...this.finish(), { type: 'delta', text: update.content.text, activity: true }];
    }
    if (['tool_call', 'tool_call_update'].includes(update.sessionUpdate)) {
      const id = update.toolCallId;
      const held = this.tools.get(id);
      const name = this.runtime.toolName(update) || update.title || held?.name || this.name;
      const done = update.status === 'completed' || update.status === 'failed';
      const signals = this.finish();
      if (!held) {
        const display = toolDisplay(name, update.rawInput, this.workDir);
        signals.push({ type: 'tool', phase: 'start', id, name,
          input: clipped(update.rawInput ?? {}, 300), ...(display ? { display } : {}), activity: true });
        this.tools.set(id, { name });
      }
      if (done || held) {
        signals.push({ type: 'tool', phase: done ? 'end' : 'update', id, name,
          ...(update.rawInput !== undefined ? { input: clipped(update.rawInput, 300) } : {}),
          output: clipped(update.rawOutput ?? update.content ?? '', 2000),
          ...(done ? { isError: update.status === 'failed' } : {}), activity: true });
      }
      if (done) this.tools.delete(id);
      return signals;
    }
    return [];
  }
}

module.exports = AcpUpdates;
