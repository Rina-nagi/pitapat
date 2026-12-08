const fs = require('node:fs');
const path = require('node:path');
const { DEFAULT_DB_PATH, DEFAULT_TOKEN_FILE } = require('../src/lib/default-paths');
const expandTilde = require('../src/lib/expand-tilde');
const DeviceLink = require('../src/lib/device-link');
const DeviceKeyStore = require('../src/lib/device-keys');
const DevicePairing = require('../src/lib/device-pairing');

function localLink(dataDir) {
  let config;
  try {
    config = JSON.parse(fs.readFileSync(path.join(dataDir, 'config.json'), 'utf8'));
    if (!config || typeof config !== 'object' || Array.isArray(config)) throw new Error();
  } catch (error) {
    throw Object.assign(new Error(), { cliCode: error.code === 'ENOENT' ? 'missing_config' : 'config_unavailable' });
  }
  try {
    const dbPath = path.resolve(dataDir, expandTilde(config.dbPath ?? DEFAULT_DB_PATH));
    const tokenFile = expandTilde(config.tokenFile ?? DEFAULT_TOKEN_FILE);
    const deviceKeys = new DeviceKeyStore({ file: DeviceKeyStore.deviceKeysFile(tokenFile) });
    const pairing = new DevicePairing({ deviceKeys });
    return new DeviceLink({ directory: path.dirname(dbPath), deviceKeys, pairing });
  } catch {
    throw Object.assign(new Error(), { cliCode: 'config_unavailable' });
  }
}

module.exports = localLink;
