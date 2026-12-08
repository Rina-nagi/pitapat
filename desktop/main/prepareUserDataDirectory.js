const fs = require('node:fs');
const getWindowsPrivateFiles = require('../../kit/core/private-file/getWindowsPrivateFiles');

function prepareUserDataDirectory(directory, privateFiles = process.platform === 'win32' ? getWindowsPrivateFiles() : null) {
  if (privateFiles) privateFiles.ensureDirectory(directory);
  else fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
}

module.exports = prepareUserDataDirectory;