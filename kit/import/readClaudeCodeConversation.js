const fs = require('node:fs');
const readline = require('node:readline');
const estimateMessageTokens = require('./estimateMessageTokens');
const toolSentence = require('./toolSentence');

const REMINDERS = /<system-reminder>[\s\S]*?<\/system-reminder>/g;
const WRAPPERS = /^\s*<(command-name|command-message|command-args|local-command-stdout|local-command-stderr|local-command-caveat|task-notification)>/;
const BASH_INPUT = /^\s*<bash-input>((?:(?!<bash-input>)[\s\S])*)<\/bash-input>\s*$/;
const BASH_OUTPUT = /^\s*<bash-stdout>((?:(?!<bash-stdout>)[\s\S])*)<\/bash-stdout>\s*(?:<bash-stderr>((?:(?!<bash-stderr>)[\s\S])*)<\/bash-stderr>\s*)?$/;
const IMAGE = '（这里有一张图）';

function count(skipped, label) {
  skipped[label] = (skipped[label] || 0) + 1;
}

function isoTime(value) {
  if (!value) return null;
  const parsed = new Date(value);
  return Number.isNaN(parsed.getTime()) ? null : parsed.toISOString();
}

function blocksOf(row) {
  if (row.type !== 'user' && row.type !== 'assistant') return [];
  const content = row.message && row.message.content;
  if (typeof content === 'string') return content ? [{ type: 'text', text: content }] : [];
  return Array.isArray(content) ? content.filter((block) => block && typeof block === 'object') : [];
}

async function readRows(file, fsImpl, skipped, onRow) {
  const input = fsImpl.createReadStream(file, { encoding: 'utf8' });
  const lines = readline.createInterface({ input, crlfDelay: Infinity });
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
      onRow(row);
    }
  } finally {
    lines.close();
    input.destroy();
  }
}

const USED_BLOCKS = new Set(['text', 'tool_use', 'tool_result', 'image']);

function keptContent(row) {
  const content = row.message && row.message.content;
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return content;
  return content.filter((block) => block && typeof block === 'object' && USED_BLOCKS.has(block.type));
}

function pooled(row) {
  const links = {
    type: row.type,
    uuid: row.uuid,
    parentUuid: row.parentUuid,
    logicalParentUuid: row.logicalParentUuid,
  };
  if (row.type !== 'user' && row.type !== 'assistant') return links;
  return {
    ...links,
    timestamp: row.timestamp,
    isSidechain: row.isSidechain,
    isMeta: row.isMeta,
    isCompactSummary: row.isCompactSummary,
    message: { content: keptContent(row) },
  };
}

async function indexRows(file, fsImpl, skipped) {
  const byUuid = new Map();
  const toolNames = new Map();
  let leaf = null;
  await readRows(file, fsImpl, skipped, (row) => {
    const known = row.type === 'user' || row.type === 'assistant';
    if (!known || typeof row.uuid !== 'string') {
      count(skipped, `type:${typeof row.type === 'string' ? row.type : 'unknown'}`);
      if (!known && typeof row.uuid === 'string' && !byUuid.has(row.uuid)) byUuid.set(row.uuid, pooled(row));
      return;
    }
    if (!byUuid.has(row.uuid)) byUuid.set(row.uuid, pooled(row));
    if (row.isSidechain !== true) leaf = byUuid.get(row.uuid);
    if (row.type !== 'assistant') return;
    for (const block of blocksOf(row)) {
      if (block.type === 'tool_use' && typeof block.id === 'string' && typeof block.name === 'string') {
        toolNames.set(block.id, block.name);
      }
    }
  });
  return { byUuid, toolNames, leaf };
}

function walkBack(leaf, byUuid, skipped) {
  const chain = [];
  const seen = new Set();
  let current = leaf;
  while (current && !seen.has(current)) {
    seen.add(current);
    chain.push(current);
    const nextId = current.parentUuid === null ? current.logicalParentUuid : current.parentUuid;
    const next = typeof nextId === 'string' ? byUuid.get(nextId) : null;
    if (typeof nextId === 'string' && !next) count(skipped, 'broken-chain');
    current = next || null;
  }
  return chain;
}

function pushPart(state, role, part) {
  const previous = state.messages[state.messages.length - 1];
  if (previous && previous.role === role) previous.parts.push(part);
  else state.messages.push({ role, parts: [part], timestamp: state.time });
}

function flushBash(state) {
  if (!state.bash) return;
  const { command, output, isError } = state.bash;
  state.bash = null;
  pushPart(state, 'user', { name: 'Bash', input: { command }, output, isError, who: 'user' });
}

function bashBlock(text, state) {
  const input = BASH_INPUT.exec(text);
  if (input) {
    flushBash(state);
    state.bash = { command: input[1], output: null, isError: false };
    return;
  }
  const finished = BASH_OUTPUT.exec(text);
  if (finished && state.bash) {
    const { command } = state.bash;
    state.bash = null;
    const stderr = finished[2];
    pushPart(state, 'user', {
      name: 'Bash',
      input: { command },
      output: stderr ? `${finished[1]}\n${stderr}` : finished[1],
      isError: Boolean(stderr && stderr.trim()),
      who: 'user',
    });
    return;
  }
  flushBash(state);
  pushPart(state, 'user', text);
}

function withoutReminders(content) {
  if (typeof content === 'string') return content.replace(REMINDERS, '');
  if (!Array.isArray(content)) return content;
  return content.map((block) => (block && block.type === 'text' && typeof block.text === 'string'
    ? { ...block, text: block.text.replace(REMINDERS, '') }
    : block));
}

function userBlock(block, state) {
  if (block.type === 'tool_result') {
    const call = state.calls.get(block.tool_use_id);
    if (call) {
      call.output = withoutReminders(block.content);
      call.isError = Boolean(block.is_error);
      return;
    }
    pushPart(state, 'assistant', {
      name: state.toolNames.get(block.tool_use_id),
      output: withoutReminders(block.content),
      isError: Boolean(block.is_error),
    });
    return;
  }
  if (block.type === 'image') {
    pushPart(state, 'user', IMAGE);
    return;
  }
  if (block.type !== 'text' || typeof block.text !== 'string') return;
  const text = block.text.replace(REMINDERS, '');
  if (!text.trim() || WRAPPERS.test(text)) return;
  bashBlock(text, state);
}

function assistantBlock(block, state) {
  if (block.type === 'text' && typeof block.text === 'string' && block.text.trim()) {
    flushBash(state);
    pushPart(state, 'assistant', block.text);
    return;
  }
  if (block.type === 'image') {
    flushBash(state);
    pushPart(state, 'assistant', IMAGE);
    return;
  }
  if (block.type !== 'tool_use' || typeof block.id !== 'string') return;
  const call = { name: block.name, input: block.input, output: null, isError: false };
  state.calls.set(block.id, call);
  flushBash(state);
  pushPart(state, 'assistant', call);
}

function walk(chain, toolNames, skipped, defaultTime, separateSummary, afterTime) {
  const state = {
    messages: [], calls: new Map(), toolNames, bash: null, time: null, summary: null,
  };
  for (const row of chain) {
    if (row.type !== 'user' && row.type !== 'assistant') continue;
    if (row.isSidechain === true) {
      count(skipped, 'sidechain');
      continue;
    }
    if (row.isMeta === true) {
      count(skipped, 'meta');
      continue;
    }
    if (row.isCompactSummary === true && (state.messages.length > 0 || state.bash)) {
      count(skipped, 'compact-summary');
      continue;
    }
    const time = isoTime(row.timestamp);
    if (afterTime !== undefined && time !== null && Date.parse(time) <= afterTime) continue;
    state.time = time || defaultTime;
    for (const block of blocksOf(row)) {
      if (row.type === 'user') userBlock(block, state);
      else assistantBlock(block, state);
    }
    if (row.isCompactSummary === true && separateSummary) {
      flushBash(state);
      state.summary = finish(state.messages).map(message => message.text).join('\n\n') || null;
      state.messages = [];
    }
  }
  flushBash(state);
  return { messages: state.messages, summary: state.summary };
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

module.exports = async function readClaudeCodeConversation(file, { fsImpl = fs, separateSummary = false, afterTime } = {}) {
  const skipped = {};
  const defaultTime = new Date().toISOString();
  const { byUuid, toolNames, leaf } = await indexRows(file, fsImpl, skipped);
  const chain = walkBack(leaf, byUuid, skipped).reverse();
  const collected = walk(chain, toolNames, skipped, defaultTime, separateSummary, afterTime);
  const messages = finish(collected.messages);
  return { messages, skipped, ...(separateSummary ? { summary: collected.summary } : {}) };
};
