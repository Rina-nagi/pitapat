'use strict';

const piTool = require('./piTool');
const EVENTS = { session_start: 'SessionStart', input: 'UserPromptSubmit', tool_call: 'PreToolUse',
  tool_result: 'PostToolUse', agent_before_settle: 'Stop' };

function piEvent(native, { sessionId, cwd, source, stopHookActive, lastAssistantMessage, transcriptPath, serviceNames } = {}) {
  const name = EVENTS[native.type];
  if (!name) throw new Error('workspace hook translation: unsupported pi event');
  const event = { session_id: sessionId, cwd, hook_event_name: name };
  const unknownTools = [];
  if (name === 'SessionStart') event.source = source ?? (native.reason === 'resume' ? 'resume' : 'startup');
  if (name === 'UserPromptSubmit') event.prompt = native.text;
  if (name === 'Stop') Object.assign(event, { stop_hook_active: stopHookActive, last_assistant_message: lastAssistantMessage,
    ...transcriptPath && { transcript_path: transcriptPath } });
  if (name !== 'PreToolUse' && name !== 'PostToolUse') return { events: [event], unknownTools };
  const tool = piTool(native.toolName, native.input, serviceNames);
  if (!tool.known) unknownTools.push(native.toolName);
  const response = name === 'PostToolUse'
    ? { tool_response: { content: native.content, details: native.details, isError: native.isError } } : {};
  const events = tool.inputs.map(input => ({ ...event, tool_name: tool.name, tool_input: input,
    tool_use_id: native.toolCallId, ...response }));
  return { events, unknownTools };
}

module.exports = piEvent;
