const os = require('node:os');
const path = require('node:path');
const ExecutableLocator = require('./ExecutableLocator');

const UNIX_FALLBACKS = [
  '~/.local/bin/claude',
  '/opt/homebrew/bin/claude',
  '/usr/local/bin/claude',
];

class ClaudeExecutable extends ExecutableLocator {
  constructor(options = {}) {
    const { platform = process.platform, homeDir = os.homedir() } = options;
    super('claude', {
      ...options,
      fallbacks: options.fallbacks || (platform === 'win32'
        ? [path.join(homeDir, '.local', 'bin', 'claude.exe')]
        : UNIX_FALLBACKS),
    });
  }
}

module.exports = ClaudeExecutable;
