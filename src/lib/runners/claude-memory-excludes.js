'use strict';

// claude-memory-excludes.js — the memory exclusion list for a Claude window.
// Strict ancestors stay out so upstream project memory cannot leak into a seat;
// the workspace's own instruction files remain available to Claude Code.

const fs = require('node:fs');
const path = require('node:path');

function canonicalDirectory(directory) {
  try { return fs.realpathSync(directory); }
  catch (error) {
    if (error.code === 'ENOENT') return directory;
    throw error;
  }
}

// Enumerate files, not directory globs: a broad parent/** also excludes the
// workspace's own instructions and the user's ~/.claude preferences.
function ancestorMemoryExcludes(cfg) {
  const workspace = path.resolve(cfg.workDir);
  const roots = new Set([workspace, canonicalDirectory(workspace)]);
  const userHome = path.resolve(cfg.claudeHome);
  const userHomes = new Set([userHome, canonicalDirectory(userHome)]);
  const files = new Set();
  for (const root of roots) {
    let directory = path.dirname(root);
    if (directory === root) continue;
    while (true) {
      const canonical = canonicalDirectory(directory);
      for (const name of ['CLAUDE.md', 'CLAUDE.local.md', 'AGENTS.md', '.claude/AGENTS.md']) {
        const file = path.join(directory, name);
        const isUserMemory = name === 'CLAUDE.md'
          && (userHomes.has(directory) || userHomes.has(canonical));
        if (!isUserMemory && !roots.has(directory) && !roots.has(canonical)) files.add(file);
      }
      const parent = path.dirname(directory);
      if (parent === directory) break;
      directory = parent;
    }
  }
  // Keep absolute paths literal. CC 2.1.285 accepts "project [draft]" as-is;
  // escaping its brackets makes the exclusion stop matching.
  return [...files];
}

module.exports = { ancestorMemoryExcludes, canonicalDirectory };
