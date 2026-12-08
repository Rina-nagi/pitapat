'use strict';

function kiroFileHook(tool_name, input, hook_event_name = 'preToolUse') {
  return { hook_event_name, cwd: '/workspace', session_id: 'kiro', tool_name, tool_tags: [tool_name, '@builtin'],
    tool_input: { __tool_use_purpose: 'Run the requested file operation', ...input },
    ...hook_event_name === 'postToolUse' && { tool_response: { items: [{ Json: { result: 'file operation result' } }] } } };
}

module.exports = kiroFileHook;
