'use strict';

// The last stretch of one window's own chat, for a brain that keeps no session file to
// read back (acp): the opening handoff of the new session is the summary plus this, so
// whatever the old window said last survives a wash that the handoff itself missed.
// Read-only: it pages the messages table and never writes, deletes or copies anything.

const { createHistoryPager } = require('./message-history');
const { localMinute } = require('./handoff-file');

const DEFAULT_KEEP_RECENT_TOKENS = 20_000;
// Same ruler as readSessionTail: ceil(characters / 4), so a Kiro stretch is measured
// the way the claude and pi ones are.
const CHARS_PER_TOKEN = 4;
const PAGE_LIMIT = 200;
const HEADER = '— 下面是上一窗最后几句原话，只当参考，不是新来的话 —';

// The stretch after a prewritten handoff is newer than the handoff above it, and the new
// window has no other way to tell what time that handoff is from.
function headerAfter(afterMs) {
  return `— 上面的交接是照 ${localMinute(afterMs)} 那一刻的会话预先写好的；下面是那之后说的原话，比交接新，`
    + '两边对不上以这里为准。这里没有工具调用和结果，接着干之前先核一遍现场 —';
}

function unavailable(code) {
  const error = new Error(`chat tail unavailable: ${code}`);
  error.code = code;
  return error;
}

function metadataOf(row) {
  if (!row.metadata) return {};
  try { return JSON.parse(row.metadata); } catch { return null; }
}

// Who said it, or null for a row that is not one side speaking to the other: system rows
// of every kind (separators, deliveries, command output), her slash commands, and the
// App's own handoff request with its reply (caller 'wash').
function speakerOf(row, metadata) {
  if (!metadata) return null;
  if (row.role === 'user') return metadata.type === 'command' ? null : '她';
  if (row.role === 'assistant') return metadata.caller === 'wash' ? null : '这只窗口';
  return null;
}

function lengthOf(value) {
  if (value === undefined || value === null) return 0;
  return typeof value === 'string' ? value.length : JSON.stringify(value).length;
}

// What a reply did besides talking: its tool calls with their input and result, and its
// thinking. readSessionTail counts the same in a claude or pi session file, so "too much
// happened since the prewrite" means the same for every brain; none of it is carried.
function workLength(metadata) {
  const items = Array.isArray(metadata.turn?.items) ? metadata.turn.items : [];
  let length = 0;
  for (const item of items) {
    if (item?.type === 'tool') length += lengthOf(item.name) + lengthOf(item.input) + lengthOf(item.output);
    else if (item?.type === 'thought') length += lengthOf(item.text);
  }
  return length;
}

function* newestFirst(store, channel, sessionId) {
  const pager = createHistoryPager({ db: store.db });
  let before = null;
  for (;;) {
    const page = pager.page({ channel, sessionId, limit: PAGE_LIMIT, before });
    if (!page || !page.messages.length) return;
    yield* [...page.messages].reverse();
    if (!page.older) return;
    before = page.older;
  }
}

function compose(header, kept, estimatedTokens, overflow = false) {
  if (!kept.length) return { text: '', entries: kept, estimatedTokens, overflow };
  const lines = [...kept].reverse().map(entry => `${entry.speaker}：${entry.text}`).join('\n');
  return { text: `${header}\n\n${lines}`, entries: kept, estimatedTokens, overflow };
}

/**
 * The newest stretch of `agent`'s direct messages in one session, up to `limitTokens`.
 * `kept` collects newest-first; the returned text is oldest-first under the header.
 * With `afterMs` only messages from that time on are read, under a header saying they are
 * newer than the handoff, and `overflow` says more happened from then on than the budget
 * holds — talk plus each reply's tool calls and thinking; filling it exactly is not overflow.
 * Throws with `code` 'no_store' / 'no_session' when there is nothing to read from.
 */
function readChatTail({ store, agent, localSessionId, limitTokens = DEFAULT_KEEP_RECENT_TOKENS, afterMs }) {
  if (!store || !store.db) throw unavailable('no_store');
  if (typeof localSessionId !== 'string' || !localSessionId) throw unavailable('no_session');
  const since = afterMs !== undefined;
  const header = since ? headerAfter(afterMs) : HEADER;
  const kept = [];
  let estimatedTokens = 0;
  let sinceTokens = 0;
  for (const row of newestFirst(store, `dm-${agent}`, localSessionId)) {
    if (since && Date.parse(row.ts) < afterMs) break;
    const metadata = metadataOf(row);
    const speaker = speakerOf(row, metadata);
    if (!speaker) continue;
    const text = typeof row.content === 'string' ? row.content : '';
    if (since) {
      sinceTokens += Math.ceil((text.length + workLength(metadata)) / CHARS_PER_TOKEN);
      if (sinceTokens > limitTokens) return compose(header, kept, estimatedTokens, true);
    }
    if (!text) continue;
    const size = Math.ceil(text.length / CHARS_PER_TOKEN);
    if (size > limitTokens - estimatedTokens) {
      // This message does not fit in what is left of the budget — a password can sit at
      // the very end of a long one, so keep its tail instead of dropping it whole, and
      // stop there: nothing older than it gets in either way.
      const chars = (limitTokens - estimatedTokens) * CHARS_PER_TOKEN;
      if (chars > 0) kept.push({ speaker, text: text.slice(text.length - chars) });
      return compose(header, kept, limitTokens);
    }
    kept.push({ speaker, text });
    estimatedTokens += size;
    if (estimatedTokens >= limitTokens && !since) break;
  }
  return compose(header, kept, estimatedTokens);
}

readChatTail.DEFAULT_KEEP_RECENT_TOKENS = DEFAULT_KEEP_RECENT_TOKENS;
readChatTail.HEADER = HEADER;
readChatTail.headerAfter = headerAfter;
module.exports = readChatTail;