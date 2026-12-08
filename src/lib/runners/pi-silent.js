'use strict';

// Know-silent list (鼠壳 4.5): pi RPC events the runner receives, understands,
// and deliberately does not draw. Anything else that yields no signals falls
// to the raw gray line in translate(). Event names from the installed
// @earendil-works/pi-coding-agent AgentSessionEvent / AgentEvent unions.
// Kept next to the runner it belongs to, in its own file so the list's size
// does not bloat the runner file.

const FIRE_AND_FORGET_METHODS = new Set(['notify', 'setStatus', 'setWidget', 'setTitle', 'set_editor_text']);

// assistantMessageEvent types the runner already folds into text/thinking/tool
// signals (pi-ai AssistantMessageEvent union). Exact set — no prefix match.
const KNOWN_MESSAGE_UPDATE = new Set([
  'text_start', 'text_delta', 'text_end',
  'thinking_start', 'thinking_delta', 'thinking_end',
  'toolcall_start', 'toolcall_delta', 'toolcall_end',
]);

module.exports = [
  // turn envelopes — agent:start / done already carry the boundary
  { type: 'turn_start', why: 'turn envelope; agent:start already carries it' },
  { type: 'turn_end', why: 'turn envelope; done already carries it' },
  // same instant, same content as agent_settled
  { type: 'agent_end', why: 'agent_settled carries the same moment' },
  // delivery receipts for our own steering/follow-up queue
  { type: 'queue_update', why: 'interjection:delivered already reports the delivery' },
  // session-file append ack — one per message, pure noise
  { type: 'entry_appended', why: 'session-file write receipt, one per message' },
  // message envelope; user echos are our own input, others stream via update/end
  { type: 'message_start', why: 'message envelope; content arrives via update/end' },
  // user = our own echo; toolResult already drawn by tool_execution_end
  { type: 'message_end', why: 'own echo or tool result already drawn',
    when: (e) => !e.message || e.message.role !== 'assistant' },
  // known delta shapes fold into text/thinking/tool signals; unknown ones —
  // including look-alike prefixes (text_delta_zz_probe) — still draw
  { type: 'message_update', why: 'known delta shapes already stream into their signals',
    when: (e) => KNOWN_MESSAGE_UPDATE.has(e.assistantMessageEvent && e.assistantMessageEvent.type) },
  // user pressed stop mid-retry — the abort path already drew it
  { type: 'auto_retry_end', why: 'she cancelled the retry; the abort line is already drawn',
    when: (e) => e.finalError === 'Retry cancelled' },
  // fire-and-forget UI methods other than notify carry no content to show
  { type: 'extension_ui_request', why: 'fire-and-forget UI method with nothing to display',
    when: (e) => FIRE_AND_FORGET_METHODS.has(e.method) && e.method !== 'notify' },
  // successful acks of the RPC commands we sent; failures still draw
  { type: 'response', why: 'success receipt of our own RPC command',
    when: (e) => e.success !== false },
  // per-chunk output deltas of a user bash run — one row per chunk is
  // noise; ! commands go through agent-shell, and if a bash run ever comes
  // through pi it should be one shell block, not one row per chunk
  { type: 'bash_execution_update', why: 'per-chunk output delta of a user bash run' },
];
