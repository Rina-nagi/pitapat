const fs = require('node:fs');
const path = require('node:path');
const releaseVersion = require('./releaseVersion');

const manifest = path.join(__dirname, '..', '..', 'package.json');

function appInstallVersion(app) {
  let version;
  try {
    version = app.isPackaged ? app.getVersion() : JSON.parse(fs.readFileSync(manifest, 'utf8')).version;
  } catch {
    return null;
  }
  return releaseVersion(version) ? version : null;
}

module.exports = appInstallVersion;
