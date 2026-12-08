'use strict';

// pi 的工具事件翻译：start / update 用同一个显示名，end 以 end 自己拿到的为准。
// MCP 代理调用 args 只带 tool，规范名只有 end 的 result.details.canonicalTool 才拿得到。
const { clipped, textBlocks } = require('./clip');
const toolDisplay = require('./tool-display');
const { piToolDisplayName, piToolDisplayInput } = toolDisplay;

class PiToolEvents {
  constructor(workDir) {
    this.workDir = workDir;
    this.names = new Map();
  }

  signal(event) {
    if (event.type === 'tool_execution_start') {
      const display = toolDisplay(event.toolName, event.args, this.workDir);
      const name = piToolDisplayName(event);
      this.names.set(event.toolCallId, name);
      return {
        type: 'tool', phase: 'start', id: event.toolCallId, name,
        input: clipped(piToolDisplayInput(event), 300), ...(display ? { display } : {}), activity: true,
      };
    }
    if (event.type === 'tool_execution_update') {
      return {
        type: 'tool', phase: 'update', id: event.toolCallId,
        name: this.names.get(event.toolCallId) ?? piToolDisplayName(event),
        output: clipped(textBlocks(event.partialResult), 2000), activity: true,
      };
    }
    this.names.delete(event.toolCallId);
    return {
      type: 'tool', phase: 'end', id: event.toolCallId, name: piToolDisplayName(event),
      output: clipped(textBlocks(event.result), 2000), isError: !!event.isError,
      activity: true,
    };
  }
}

module.exports = { PiToolEvents };
