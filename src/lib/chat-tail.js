'use strict';

// The last stretch of one window's own chat, for a brain that keeps no session file to
// read back (acp): the opening handoff of the new session is the summary plus this, so
// whatever the old window said last survives a wash that the handoff itself missed.
// Read-only: it pages the messages table and never writes, deletes or copies anything.

const { createHistoryPager } = require('./message-history');

const DEFAULT_KEEP_RECENT_TOKENS = 20_000;
// Same ruler as readSessionTail: ceil(characters / 4), so a Kiro stretch is measured
// the way the claude and pi ones are.
const CHARS_PER_TOKEN = 4;
const PAGE_LIMIT = 200;
const HEADER = '— 下面是上一窗最后几句原话，只当参考，不是新来的话 —';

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
function speakerOf(row) {
  const metadata = metadataOf(row);
  if (!metadata) return null;
  if (row.role === 'user') return metadata.type === 'command' ? null : '她';
  if (row.role === 'assistant') return metadata.caller === 'wash' ? null : '这只窗口';
  return null;
}

function compose(kept, estimatedTokens, overflow = false) {
  if (!kept.length) return { text: '', entries: kept, estimatedTokens, overflow };
  const lines = [...kept].reverse().map(entry => `${entry.speaker}：${entry.text}`).join('\n');
  return { text: `${HEADER}\n\n${lines}`, entries: kept, estimatedTokens, overflow };
}

/**
 * The newest stretch of `agent`'s direct messages in one session, up to `limitTokens`.
 * `kept` collects newest-first; the returned text is oldest-first under the header.
 * With `afterMs` only messages from that time on are read, and `overflow` says more was said
 * from then on than the budget holds; filling it exactly is not overflow.
 * Throws with `code` 'no_store' / 'no_session' when there is nothing to read from.
 */
function readChatTail({ store, agent, localSessionId, limitTokens = DEFAULT_KEEP_RECENT_TOKENS, afterMs }) {
  if (!store || !store.db) throw unavailable('no_store');
  if (typeof localSessionId !== 'string' || !localSessionId) throw unavailable('no_session');
  const pager = createHistoryPager({ db: store.db });
  const channel = `dm-${agent}`;
  const kept = [];
  let estimatedTokens = 0;
  let before = null;
  for (;;) {
    const page = pager.page({ channel, sessionId: localSessionId, limit: PAGE_LIMIT, before });
    if (!page || !page.messages.length) break;
    for (const row of [...page.messages].reverse()) {
      if (afterMs !== undefined && Date.parse(row.ts) < afterMs) return compose(kept, estimatedTokens);
      const speaker = speakerOf(row);
      const text = typeof row.content === 'string' ? row.content : '';
      if (!speaker || !text) continue;
      const size = Math.ceil(text.length / CHARS_PER_TOKEN);
      if (size > limitTokens - estimatedTokens) {
        // This message does not fit in what is left of the budget — a password can sit at
        // the very end of a long one, so keep its tail instead of dropping it whole, and
        // stop there: nothing older than it gets in either way.
        const room = limitTokens - estimatedTokens;
        const chars = room * CHARS_PER_TOKEN;
        if (chars > 0) kept.push({ speaker, text: text.slice(text.length - chars) });
        return compose(kept, limitTokens, afterMs !== undefined);
      }
      kept.push({ speaker, text });
      estimatedTokens += size;
      if (estimatedTokens >= limitTokens && afterMs === undefined) return compose(kept, estimatedTokens);
    }
    if (!page.older) break;
    before = page.older;
  }
  return compose(kept, estimatedTokens);
}

readChatTail.DEFAULT_KEEP_RECENT_TOKENS = DEFAULT_KEEP_RECENT_TOKENS;
readChatTail.HEADER = HEADER;
module.exports = readChatTail;