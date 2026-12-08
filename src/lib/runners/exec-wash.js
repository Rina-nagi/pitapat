'use strict';

function washProfile() {
  return {
    rule: { modes: [], fixedLimit: null, hintTokens: null, hintOnlyWhenOff: false },
    handoffHeader: false,
    WashStop: null,
    WashReminder: null,
    findSessionFile: () => null,
  };
}

function sessionSpawnInput() {
  return { nextSessionId: null, argument: null };
}

module.exports = { washProfile, sessionSpawnInput };
