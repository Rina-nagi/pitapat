const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const getWindowsPrivateFiles = require('../../kit/core/private-file/getWindowsPrivateFiles');

function writeAppConfig({ userData, configFile, tokenFile, telegramFile, port }) {
  const token = crypto.randomBytes(32).toString('hex');
  if (process.platform === 'win32') {
    const privateFiles = getWindowsPrivateFiles();
    privateFiles.ensureDirectory(userData);
    const temporary = path.join(userData, `.auth-${crypto.randomUUID()}.tmp`);
    const descriptor = fs.openSync(temporary, 'wx', 0o600);
    try {
      try { fs.writeFileSync(descriptor, JSON.stringify({ token }) + '\n'); }
      finally { fs.closeSync(descriptor); }
      fs.renameSync(temporary, tokenFile);
      privateFiles.assert(tokenFile);
    } finally {
      try { fs.unlinkSync(temporary); }
      catch (error) { if (error.code !== 'ENOENT') throw error; }
    }
  } else {
    fs.writeFileSync(tokenFile, JSON.stringify({ token }) + '\n', { mode: 0o600 });
    fs.chmodSync(tokenFile, 0o600);
  }
  fs.writeFileSync(configFile, JSON.stringify({
    host: '127.0.0.1',
    port,
    dbPath: path.join(userData, 'mousecrew.db'),
    archivePath: path.join(userData, 'group-archive.jsonl'),
    tokenFile,
    telegramFile,
  }, null, 2) + '\n');
  return token;
}

module.exports = writeAppConfig;
