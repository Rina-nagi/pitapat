'use strict';

const os = require('node:os');
const path = require('node:path');
const ClaudeHookFiles = require('./claude-hook-files');
const { runnerKey } = require('./runner-capabilities');

function enabledPlugins(record, from) {
  const enabled = record.settings?.enabledPlugins;
  if (!enabled || typeof enabled !== 'object' || Array.isArray(enabled)) return [];
  return Object.entries(enabled).filter(([, on]) => on === true).map(([name]) => ({ name, from }));
}

async function claudeHookGlobals(windows, sources) {
  const defaultHome = process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), '.claude');
  const claude = windows.filter(window => runnerKey(window.runner) === 'claude');
  const homes = claude.length ? claude.map(window => window.claudeHomeExplicit ? window.claudeHome : defaultHome) : [defaultHome];
  const readers = new Map();
  for (const home of homes) {
    const reader = new ClaudeHookFiles(home);
    const key = process.platform === 'win32' ? reader.root.toLowerCase() : reader.root;
    readers.set(key, reader);
  }
  const global = [];
  const plugins = sources.flatMap(source => enabledPlugins(source, source.path));
  for (const reader of readers.values()) {
    const record = await reader.read('settings.json');
    const counts = record.status === 'ready' ? Object.fromEntries(Object.entries(record.settings.hooks || {})
      .map(([event, groups]) => [event, groups.reduce((count, group) => count + group.hooks.length, 0)])) : {};
    global.push({ path: record.absolutePath, counts, status: record.status });
    plugins.push(...enabledPlugins(record, record.absolutePath));
  }
  return { global, plugins };
}

module.exports = claudeHookGlobals;
