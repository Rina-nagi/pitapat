const WindowsPrivateFiles = require('./WindowsPrivateFiles');

let shared;

function getWindowsPrivateFiles() {
  if (!shared) shared = new WindowsPrivateFiles();
  return shared;
}

module.exports = getWindowsPrivateFiles;
