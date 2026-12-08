const fs = require('node:fs');
const readline = require('node:readline');
const estimateMessageTokens = require('./estimateMessageTokens');
const toolSentence = require('./toolSentence');

const DROPPED = new Set([
  'session', 'compaction', 'branch_summary', 'model_change', 'thinking_level_change',
  'label', 'custom', 'custom_message', 'session_info', 'usage',
]);
const IMAGE = '（这里有一张图）';

function count(skipped, label) {
  skipped[label] = (skipped[label] || 0) + 1;
}

function isoTime(value) {
  if (!value) return null;
  const parsed = new Date(value);
  return Number.isNaN(parsed.getTime()) ? null : parsed.toISOString();
}

function blocksOf(content) {
  if (typeof content === 'string') return content ? [{ type: 'text', text: content }] : [];
  return Array.isArray(content) ? content.filter((block) => block && typeof block === 'object') : [];
}

async function readRows(file, fsImpl, skipped) {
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
      rows.push(row);
    }
  } finally {
    lines.close();
    input.destroy();
  }
  return rows;
}

function indexRows(rows) {
  const byId = new Map();
  const toolNames = new Map();
  for (const row of rows) {
    if (typeof row.id === 'string' && !byId.has(row.id)) byId.set(row.id, row);
    if (row.type !== 'message' || row.message?.role !== 'assistant') continue;
    for (const block of blocksOf(row.message.content)) {
      if (block.type === 'toolCall' && typeof block.id === 'string' && typeof block.name === 'string') {
        toolNames.set(block.id, block.name);
      }
    }
  }
  return { byId, toolNames };
}

function walkBack(rows, byId, skipped) {
  const leaf = [...rows].reverse().find((row) => typeof row.id === 'string' && row.id);
  const chain = [];
  const seen = new Set();
  let current = leaf;
  while (current && !seen.has(current)) {
    seen.add(current);
    chain.push(current);
    if (typeof current.parentId !== 'string') break;
    const next = byId.get(current.parentId);
    if (!next) count(skipped, 'broken-chain');
    current = next || null;
  }
  return chain;
}

function pushPart(state, role, part) {
  const previous = state.messages[state.messages.length - 1];
  if (previous && previous.role === role) previous.parts.push(part);
  else state.messages.push({ role, parts: [part], timestamp: state.time });
}

function textParts(content, role, state) {
  for (const block of blocksOf(content)) {
    if (block.type === 'text' && typeof block.text === 'string' && block.text.trim()) {
      pushPart(state, role, block.text);
    } else if (block.type === 'image') {
      pushPart(state, role, IMAGE);
    }
  }
}

function assistantParts(content, state) {
  for (const block of blocksOf(content)) {
    if (block.type === 'text' && typeof block.text === 'string' && block.text.trim()) {
      pushPart(state, 'assistant', block.text);
    } else if (block.type === 'image') {
      pushPart(state, 'assistant', IMAGE);
    } else if (block.type === 'toolCall' && typeof block.id === 'string') {
      const call = {
        name: block.name, input: block.arguments, output: null, isError: false,
      };
      state.calls.set(block.id, call);
      pushPart(state, 'assistant', call);
    }
  }
}

function toolResultParts(message, content, state) {
  const call = state.calls.get(message.toolCallId);
  if (call) {
    call.output = content;
    call.isError = Boolean(message.isError);
    return;
  }
  pushPart(state, 'assistant', {
    name: state.toolNames.get(message.toolCallId),
    output: content,
    isError: Boolean(message.isError),
  });
}

function bashParts(message, state) {
  if (message.excludeFromContext === true) {
    count(state.skipped, 'excluded-bash');
    return;
  }
  pushPart(state, 'user', {
    name: 'bash',
    input: { command: message.command },
    output: message.output,
    isError: typeof message.exitCode === 'number' && message.exitCode !== 0,
    who: 'user',
  });
}

function messageRow(row, edits, state) {
  if (row.type === 'context_edit') return;
  if (row.type !== 'message') {
    count(state.skipped, DROPPED.has(row.type) ? row.type : `type:${typeof row.type === 'string' ? row.type : 'unknown'}`);
    return;
  }
  const message = row.message;
  if (!message || typeof message !== 'object') {
    count(state.skipped, 'invalid-message');
    return;
  }
  if (edits.has(row.id) && edits.get(row.id) === null) {
    count(state.skipped, 'context-edit');
    return;
  }
  const replacement = edits.get(row.id);
  const content = replacement ? replacement.content : message.content;
  if (message.role === 'user') textParts(content, 'user', state);
  else if (message.role === 'assistant') assistantParts(content, state);
  else if (message.role === 'toolResult') toolResultParts(message, content, state);
  else if (message.role === 'bashExecution') bashParts(message, state);
  else count(state.skipped, typeof message.role === 'string' ? message.role : 'unknown');
}

function latestSummaryWithoutOriginals(chain) {
  let latest = null;
  chain.forEach((row, index) => {
    if (row.type !== 'compaction' || typeof row.summary !== 'string' || !row.summary.trim()) return;
    const kept = chain.findIndex((entry) => entry.id === row.firstKeptEntryId);
    const at = kept === -1 ? index : kept;
    if (chain.slice(0, at).some((entry) => entry.type === 'message')) return;
    latest = { compaction: row, anchor: chain[at] };
  });
  return latest;
}

function collect(chain, toolNames, skipped, defaultTime, separateSummary, afterTime) {
  const edits = new Map();
  for (const row of chain) {
    if (row.type === 'context_edit' && typeof row.targetId === 'string') {
      edits.set(row.targetId, row.replacement || null);
    }
  }
  const state = {
    messages: [], calls: new Map(), toolNames, skipped, time: null,
  };
  const summary = latestSummaryWithoutOriginals(chain);
  for (const row of chain) {
    const time = isoTime(row.timestamp);
    if (afterTime !== undefined && time !== null && Date.parse(time) <= afterTime) continue;
    state.time = time || defaultTime;
    if (summary && row === summary.anchor && !separateSummary) pushPart(state, 'user', summary.compaction.summary);
    if (!summary || row !== summary.compaction) messageRow(row, edits, state);
  }
  return { messages: state.messages, summary: summary?.compaction.summary ?? null };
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

module.exports = async function readPiConversation(file, { fsImpl = fs, separateSummary = false, afterTime } = {}) {
  const skipped = {};
  const defaultTime = new Date().toISOString();
  const rows = await readRows(file, fsImpl, skipped);
  const { byId, toolNames } = indexRows(rows);
  const chain = walkBack(rows, byId, skipped).reverse();
  const collected = collect(chain, toolNames, skipped, defaultTime, separateSummary, afterTime);
  const messages = finish(collected.messages);
  return { messages, skipped, ...(separateSummary ? { summary: collected.summary } : {}) };
};
