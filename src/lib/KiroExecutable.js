const ExecutableLocator = require('./ExecutableLocator');
const { ACP_PROVIDERS } = require('../../kit/acp-providers.mjs');

class KiroExecutable extends ExecutableLocator {
  constructor(options = {}) {
    const description = ACP_PROVIDERS.kiro;
    const platform = options.platform || process.platform;
    super(description.command, {
      ...options,
      fallbacks: options.fallbacks || description.installPaths[platform === 'win32' ? 'win32' : 'posix'],
    });
  }
}

module.exports = KiroExecutable;