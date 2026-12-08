'use strict';

const path = require('node:path');
const claudeProjectDirectory = require('../../../kit/import/claudeProjectDirectory');

function recallRecord(cfg, entries, nextSessionId) {
  const directory = path.join(
    cfg.claudeHome, 'projects', claudeProjectDirectory(cfg.workDir),
  );
  const files = [];
  const seen = new Set();
  if (nextSessionId) {
    files.push({ name: `${nextSessionId}.jsonl`, activeAt: new Date().toISOString() });
    seen.add(nextSessionId);
  }
  for (const entry of entries) {
    if (!entry.sessionId || seen.has(entry.sessionId)) continue;
    seen.add(entry.sessionId);
    files.push({ name: `${entry.sessionId}.jsonl`, activeAt: entry.lastActiveAt });
  }
  return { directory, files };
}

module.exports = recallRecord;
