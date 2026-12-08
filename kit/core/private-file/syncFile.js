const fs = require('node:fs');

function syncFile(file) {
  const descriptor = fs.openSync(file, 'r+');
  try { fs.fsyncSync(descriptor); }
  finally { fs.closeSync(descriptor); }
}

module.exports = syncFile;
