'use strict';

const toClaudeCodeSession = require('../../kit/import/toClaudeCodeSession');
const toPiSession = require('../../kit/import/toPiSession');
const forgeWashedSession = require('./wash-forge');
const readChatTail = require('./chat-tail');

function createSwitchForge({ manager, fsImpl, deps }) {
  const forge = deps.forge || forgeWashedSession;
  const writers = { fsImpl, writeClaude: deps.toClaudeCodeSession || toClaudeCodeSession,
    writePi: deps.toPiSession || toPiSession };

  // A session file's own tail is in the old brain's format and cannot cross over; the plain
  // words from the messages table can, so the new brain reads them after the handoff. After a
  // prewritten handoff only the words since its copy was taken, which may be none.
  function withChatTail(id, runtime, summary, afterMs) {
    let tail;
    try {
      tail = readChatTail({ store: manager.deps && manager.deps.store, agent: id, localSessionId: runtime.localSessionId, afterMs });
    } catch (error) {
      manager._say('warn', `换模型：最后一段原话取不到（${error.code || 'read_failed'}）`, { agent: id });
      return summary;
    }
    if (tail.text) return `${summary}\n\n${tail.text}`;
    if (afterMs === undefined) manager._say('warn', '换模型：最后一段原话取不到（no_messages）', { agent: id });
    return summary;
  }

  return function forgeCarry(id, config, runtime, { summary, messages, keepFromIndex, relayOptions, afterMs }) {
    if (relayOptions) return forge(config, runtime, { ...writers, ...relayOptions });
    if (summary === null && !messages.length) return null;
    return forge(config, runtime, { ...writers, messages, keepFromIndex,
      summary: messages.length ? summary : withChatTail(id, runtime, summary, afterMs),
      ...(messages.length ? {} : { sessionTail: { entries: [], estimatedTokens: 0 } }) });
  };
}

module.exports = createSwitchForge;
