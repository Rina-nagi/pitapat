const os = require('node:os');
const path = require('node:path');

module.exports = function claudeHome({ configured, env = process.env, homeDir = os.homedir() } = {}) {
  const value = configured || env.CLAUDE_CONFIG_DIR || '~/.claude';
  if (value === '~') return homeDir;
  if (value.startsWith('~/')) return path.join(homeDir, value.slice(2));
  return value;
};