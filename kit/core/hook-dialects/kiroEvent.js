'use strict';

const kiroTool = require('./kiroTool');
const EVENTS = { agentSpawn: 'SessionStart', userPromptSubmit: 'UserPromptSubmit', preToolUse: 'PreToolUse',
  postToolUse: 'PostToolUse', stop: 'Stop', SessionStart: 'SessionStart', UserPromptSubmit: 'UserPromptSubmit',
  PreToolUse: 'PreToolUse', PostToolUse: 'PostToolUse', Stop: 'Stop' };

function kiroEvent(native, { source, stopHookActive, transcriptPath } = {}) {
  const name = EVENTS[native.hook_event_name];
  if (!name) throw new Error('workspace hook translation: unsupported Kiro event');
  const event = { session_id: native.session_id, cwd: native.cwd, hook_event_name: name };
  const unknownTools = [];
  if (name === 'SessionStart') event.source = source ?? 'startup';
  if (name === 'UserPromptSubmit') event.prompt = native.prompt;
  if (name === 'PostToolUse') event.tool_response = native.tool_response;
  if (name === 'Stop') Object.assign(event, {
    stop_hook_active: stopHookActive, last_assistant_message: native.assistant_response ?? '',
    ...transcriptPath && { transcript_path: transcriptPath },
  });
  if (native.tool_name === undefined) return { events: [event], unknownTools };
  const translated = kiroTool(native.tool_name, native.tool_input);
  if (!translated.known) unknownTools.push(native.tool_name);
  return { events: translated.tools.map(tool => ({ ...event, tool_name: tool.name, tool_input: tool.input })), unknownTools };
}

kiroEvent.tools = kiroTool.tools;
kiroEvent.events = Object.freeze([...new Set(Object.values(EVENTS))]);
module.exports = kiroEvent;
