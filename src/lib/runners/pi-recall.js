'use strict';

const path = require('node:path');

function recallRecord(cfg, entries, nextSessionId) {
  const directory = cfg.pi?.sessionDir
    || path.join(cfg.workDir, '.mousecrew', 'sessions', cfg.id);
  const active = {};
  for (const entry of entries) {
    if (entry.sessionId) active[`${entry.sessionId}.jsonl`] = entry.lastActiveAt;
  }
  return { directory, active };
}

module.exports = recallRecord;
