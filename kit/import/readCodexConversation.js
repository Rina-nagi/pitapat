const fs = require('node:fs');
const readline = require('node:readline');
const estimateMessageTokens = require('./estimateMessageTokens');
const isCodexInjectedText = require('./isCodexInjectedText');
const toolSentence = require('./toolSentence');

const DROPPED = new Set([
  'session_meta', 'event_msg', 'turn_context', 'compacted', 'world_state',
  'token_count', 'token_usage_record',
]);
const CALLS = new Map([
  ['function_call', 'arguments'],
  ['custom_tool_call', 'input'],
]);
const RESULTS = new Set(['function_call_output', 'custom_tool_call_output']);
const TEXTS = new Map([
  ['user', 'input_text'],
  ['assistant', 'output_text'],
]);

function count(skipped, label) {
  skipped[label] = (skipped[label] || 0) + 1;
}

function isoTime(value) {
  if (!value) return null;
  const parsed = new Date(value);
  return Number.isNaN(parsed.getTime()) ? null : parsed.toISOString();
}

async function readRows(file, fsImpl, skipped, onRow) {
  const input = fsImpl.createReadStream(file, { encoding: 'utf8' });
  const lines = readline.createInterface({ input, crlfDelay: Infinity });
  const rows = [];
  try {
    for await (const line of lines) {
      const text = line.trim();
      if (!text) continue;
      let row = null;
      try {
        row = JSON.parse(text);
      } catch {
        count(skipped, 'invalid-json');
        continue;
      }
      if (!row || typeof row !== 'object' || Array.isArray(row)) {
        count(skipped, 'invalid-json');
        continue;
      }
      if (onRow) onRow(row);
      else rows.push(row);
    }
  } finally {
    lines.close();
    input.destroy();
  }
  return rows;
}

function pushPart(state, role, part) {
  const previous = state.messages[state.messages.length - 1];
  if (previous && previous.role === role) previous.parts.push(part);
  else state.messages.push({ role, parts: [part], timestamp: state.time });
}

function blocksOf(content) {
  if (typeof content === 'string') return content ? [{ type: 'text', text: content }] : [];
  return Array.isArray(content) ? content.filter((block) => block && typeof block === 'object') : [];
}

function contentTexts(content, blockType) {
  return blocksOf(content)
    .filter((block) => block.type === blockType && typeof block.text === 'string' && block.text.trim())
    .map((block) => block.text);
}

function callInput(value) {
  if (typeof value !== 'string') return value;
  try {
    return JSON.parse(value);
  } catch {
    return value;
  }
}

function messageItem(payload, state) {
  const blockType = TEXTS.get(payload.role);
  if (!blockType) {
    count(state.skipped, typeof payload.role === 'string' ? payload.role : 'unknown');
    return;
  }
  const kept = [];
  for (const text of contentTexts(payload.content, blockType)) {
    if (payload.role === 'user' && isCodexInjectedText(text)) {
      count(state.skipped, 'injected');
      continue;
    }
    kept.push(text);
  }
  if (kept.length === 0) return;
  pushPart(state, payload.role, kept.join('\n'));
}

function callItem(payload, state, field) {
  const call = {
    name: payload.name, input: callInput(payload[field]), output: null, isError: false,
  };
  if (typeof payload.call_id === 'string') {
    state.calls.set(payload.call_id, call);
    if (typeof payload.name === 'string') state.names.set(payload.call_id, payload.name);
  }
  pushPart(state, 'assistant', call);
}

function resultItem(payload, state) {
  const call = state.calls.get(payload.call_id);
  if (call) {
    call.output = payload.output;
    state.calls.delete(payload.call_id);
    return;
  }
  pushPart(state, 'assistant', {
    name: state.names.get(payload.call_id), output: payload.output,
  });
}

function itemPayload(payload, state) {
  if (CALLS.has(payload.type)) {
    callItem(payload, state, CALLS.get(payload.type));
    return;
  }
  if (RESULTS.has(payload.type)) {
    resultItem(payload, state);
    return;
  }
  if (payload.type === 'message') {
    messageItem(payload, state);
    return;
  }
  count(state.skipped, typeof payload.type === 'string' ? payload.type : 'unknown');
}

function rowItem(row, state, defaultTime) {
  state.time = isoTime(row.timestamp) || defaultTime;
  if (row.type === 'response_item') {
    const payload = row.payload;
    if (!payload || typeof payload !== 'object') {
      count(state.skipped, 'invalid-payload');
      return;
    }
    itemPayload(payload, state);
    return;
  }
  count(state.skipped, DROPPED.has(row.type) ? row.type : `type:${typeof row.type === 'string' ? row.type : 'unknown'}`);
}

function finish(messages) {
  return messages.map((message) => {
    const text = message.parts
      .map((part) => (typeof part === 'string' ? part : toolSentence(part)))
      .join('\n\n');
    return {
      role: message.role,
      text,
      timestamp: message.timestamp,
      estimatedTokens: estimateMessageTokens(text),
    };
  }).filter((message) => message.text.length > 0);
}

module.exports = async function readCodexConversation(file, { fsImpl = fs } = {}) {
  const skipped = {};
  const defaultTime = new Date().toISOString();
  const state = {
    messages: [], calls: new Map(), names: new Map(), skipped, time: null,
  };
  await readRows(file, fsImpl, skipped, (row) => rowItem(row, state, defaultTime));
  return { messages: finish(state.messages), skipped };
};
