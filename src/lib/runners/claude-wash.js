'use strict';

const readClaudeCodeConversation = require('../../../kit/import/readClaudeCodeConversation');

function washProfile(cfg) {
  const million = typeof cfg.model === 'string' && /\[1m\]$/i.test(cfg.model.trim());
  return {
    rule: { modes: ['tokens'], fixedLimit: million ? null : 150000,
      hintTokens: million ? 800000 : 150000, hintOnlyWhenOff: !million },
    handoffHeader: false,
    WashStop: null,
    WashReminder: require('../claude-wash-reminder'),
    findSessionFile: () => null,
    readTailOptions: fsImpl => ({ fsImpl }),
    readConversation: (file, options) => readClaudeCodeConversation(file, options),
    forge(runtime, { messages = [], summary, keepFromIndex = 0, sessionTail, writeClaude }) {
      return writeClaude(messages, {
        cwd: cfg.workDir,
        claudeHome: cfg.claudeHome,
        ...(summary == null ? {} : {
          summary,
          keepFromIndex,
          tokensBefore: Number.isFinite(runtime.contextTokens) ? runtime.contextTokens : 0,
        }),
        ...(sessionTail === undefined ? {} : { sessionTail }),
      });
    },
  };
}

function sessionSpawnInput(ledger) {
  const nextSessionId = ledger.sessionId ? null : ledger.ensureNextClaudeSessionId();
  return { nextSessionId, argument: nextSessionId };
}

module.exports = { washProfile, sessionSpawnInput };
