'use strict';

const fs = require('node:fs');

function washProfile() {
  return {
    rule: { modes: ['tokens'], fixedLimit: null, hintTokens: null, hintOnlyWhenOff: false, compactionPercent: 80 },
    handoffHeader: false,
    WashStop: null,
    WashReminder: null,
    findSessionFile: () => null,
  };
}

function sessionSpawnInput(ledger, openingHandoffFile) {
  return { nextSessionId: null, argument: ledger.sessionMessages === 0 ? openingHandoffFile : null };
}

function openingPrompt(file, text) {
  if (!file) return { text };
  try {
    const entry = fs.lstatSync(file);
    if (!entry.isFile() && !entry.isDirectory()) throw new Error('Opening handoff is not a regular file.');
    const summary = fs.readFileSync(file, 'utf8');
    return { text: `${summary}\n\n— 以上是上一份交接 —\n\n${text}` };
  } catch (error) {
    return { text, error };
  }
}

module.exports = { washProfile, sessionSpawnInput, openingPrompt };
