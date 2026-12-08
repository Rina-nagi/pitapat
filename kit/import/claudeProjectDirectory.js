const path = require('node:path');

module.exports = function claudeProjectDirectory(cwd) {
  return path.resolve(cwd).replace(/[^A-Za-z0-9]/g, '-');
};
