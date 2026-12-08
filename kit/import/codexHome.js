const os = require('node:os');
const path = require('node:path');

module.exports = function codexHome({ env = process.env, homeDir = os.homedir() } = {}) {
  return typeof env.CODEX_HOME === 'string' && env.CODEX_HOME
    ? env.CODEX_HOME
    : path.join(homeDir, '.codex');
};
