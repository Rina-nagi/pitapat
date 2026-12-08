const fs = require('node:fs');

function syncDirectory(directory, platform) {
  if (platform === 'win32') return;
  const descriptor = fs.openSync(directory, 'r');
  try { fs.fsyncSync(descriptor); }
  finally { fs.closeSync(descriptor); }
}

module.exports = syncDirectory;
