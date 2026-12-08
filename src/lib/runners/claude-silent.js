'use strict';

const ClaudeWakeHooks = require('./claude-wake-hooks');

// Know-silent list (鼠壳 4.5): claude stream-json events the runner receives,
// understands, and deliberately does not draw. Anything else that yields no
// signals falls to the raw gray line in translate() — one place, not scattered
// `if`s. Kept next to the runner it belongs to, in its own file so the list's
// size does not bloat the runner file.

const ASSISTANT_BLOCK_KNOWN = new Set(['text', 'thinking', 'tool_use']);
const USER_BLOCK_KNOWN = new Set(['text', 'tool_result']);

const CONTRACT_TIMINGS = ClaudeWakeHooks.CONTRACT_TIMINGS;

// content_block_* envelopes are silent only when their INNER block/delta is a
// shape the runner actually renders. An unknown inner type falling inside a
// known envelope still draws the raw row — that is the contract's
// "unknown block inside a known message".
const STREAM_ENVELOPE_KNOWN = new Set([
  'message_start', 'message_delta', 'message_stop', 'content_block_stop',
]);
const STREAM_START_KNOWN = new Set(['text', 'thinking', 'tool_use']);
const STREAM_DELTA_KNOWN = new Set(['text_delta', 'thinking_delta', 'signature_delta', 'input_json_delta']);
function knownStreamEvent(event) {
  const stream = event.event || {};
  if (STREAM_ENVELOPE_KNOWN.has(stream.type)) return true;
  if (stream.type === 'content_block_start') {
    return STREAM_START_KNOWN.has(stream.content_block && stream.content_block.type);
  }
  if (stream.type === 'content_block_delta') {
    return STREAM_DELTA_KNOWN.has(stream.delta && stream.delta.type);
  }
  return false;
}

const CLAUDE_SILENT = [

  // Starts have no command identity. The runner holds them until matching
  // progress or response identifies the command; user hooks are then drawn as before.
  { type: 'system', subtype: 'hook_started', why: 'buffered until its hook response' },
  { type: 'system', subtype: 'hook_progress', why: 'Mousecrew wake hook progress',
    when: (e) => ClaudeWakeHooks.isOwnEvent(e) },
  { type: 'system', subtype: 'hook_response', why: 'successful Mousecrew wake hook',
    when: (e) => e.exit_code === 0 && e.outcome === 'success' && ClaudeWakeHooks.isOwnEvent(e) },
  { type: 'system', subtype: 'hook_progress', why: 'workspace hook progress is not drawn',
    when: (e) => !ClaudeWakeHooks.isOwnEvent(e) && CONTRACT_TIMINGS.has(e.hook_event) },
  { type: 'system', subtype: 'hook_response', why: 'unbroken contract-timing workspace hook responses are not drawn',
    when: (e) => !ClaudeWakeHooks.isOwnEvent(e) && CONTRACT_TIMINGS.has(e.hook_event) },
  // stream deltas are folded into the text/tool/thinking signals already
  { type: 'stream_event', why: 'deltas already streamed into text/thinking/tool signals',
    when: (e) => knownStreamEvent(e) },
  // progress ticker for thinking blocks — the block itself is drawn
  { type: 'system', subtype: 'thinking_tokens',
    why: 'token estimates for thinking blocks; the block itself is already drawn' },
  // once per request including every retry — 30 tool calls means 30
  // gray lines mid-turn; 'waiting on the model' is the activity indicator's job.
  // A status value we have never seen still draws (the match is by value).
  { type: 'system', subtype: 'status',
    why: 'one per request incl. retries; waiting-on-model is the activity indicator\'s job',
    when: (e) => e.status === 'requesting' },
  // acks of OUR control requests — the request itself already produced a signal
  { type: 'control_response', why: 'delivery receipt for our own control request',
    when: (e) => e.response && e.response.subtype === 'success' },
  // the fake assistant message that carries an API error is ticket ②'s branch
  { type: 'assistant', why: 'is_api_error_message belongs to the login-expiry ticket',
    when: (e) => e.is_api_error_message === true },
  // assistant message whose blocks are all recognized (thinking-only etc.)
  { type: 'assistant', why: 'all content blocks already handled',
    when: (e) => ((e.message && e.message.content) || [])
      .every((b) => ASSISTANT_BLOCK_KNOWN.has(b.type)) },
  // user echoes: our own input replay and tool results (drawn via the user branch)
  { type: 'user', why: 'our own input echo or tool results, already handled',
    when: (e) => e.isReplay === true || ((e.message && e.message.content) || [])
      .every((b) => USER_BLOCK_KNOWN.has(b.type)) },
];

module.exports = CLAUDE_SILENT;
module.exports.ASSISTANT_BLOCK_KNOWN = ASSISTANT_BLOCK_KNOWN;
module.exports.USER_BLOCK_KNOWN = USER_BLOCK_KNOWN;
