const assert = require('node:assert');
const getWindowsPrivateFiles = require('../kit/core/private-file/getWindowsPrivateFiles');

function assertPrivateFile(file, posixAssertion) {
  if (process.platform === 'win32') assert.doesNotThrow(() => getWindowsPrivateFiles().assert(file));
  else posixAssertion();
}

module.exports = assertPrivateFile;
