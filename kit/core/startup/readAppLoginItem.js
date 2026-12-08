const fs = require('node:fs');
const startupPaths = require('./startupPaths');

function readAppLoginItem(home) {
  try {
    return JSON.parse(fs.readFileSync(startupPaths.loginItemFile(home), 'utf8')).enabled === true;
  } catch {
    return false;
  }
}

module.exports = readAppLoginItem;
