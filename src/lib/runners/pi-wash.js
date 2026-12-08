'use strict';

const { PiWashStop } = require('../pi-wash-stop');
const { packageDirectoryForCommand } = require('../PiPackage');
const findPiSessionFile = require('../pi-session-file');
const readPiConversation = require('../../../kit/import/readPiConversation');

function washProfile(cfg) {
  return {
    rule: { modes: cfg.pi?.provider === 'openai-codex' ? ['compactions'] : ['tokens', 'compactions'],
      fixedLimit: null, hintTokens: null, hintOnlyWhenOff: false },
    handoffHeader: true,
    WashStop: PiWashStop,
    WashReminder: null,
    findSessionFile(fsImpl, runtime) {
      return findPiSessionFile(fsImpl, cfg.pi?.sessionDir, runtime.sessionId || runtime.status?.().sessionId);
    },
    readTailOptions(fsImpl) {
      const piEnv = { ...process.env, ...(cfg.pi?.env || {}) };
      return { fsImpl, piPackageDirectory: packageDirectoryForCommand(
        cfg.pi?.command, piEnv.PATH, fsImpl, cfg.workDir,
      ) };
    },
    readConversation: (file, options) => readPiConversation(file, options),
    forge(runtime, { fsImpl, messages = [], summary, keepFromIndex = 0, sessionTail, writePi }) {
      return writePi(messages, {
        sessionDir: cfg.pi.sessionDir,
        cwd: fsImpl.realpathSync(cfg.workDir),
        provider: cfg.pi.provider,
        model: cfg.pi.model,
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

function sessionSpawnInput(_ledger, openingHandoffFile) {
  return { nextSessionId: null, argument: openingHandoffFile };
}

module.exports = { washProfile, sessionSpawnInput };
