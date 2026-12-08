const isWindows = process.platform === 'win32';

function skipOnWindows(reason) {
  return isWindows ? reason : false;
}

function assertOnPosix(assertion) {
  if (!isWindows) assertion();
}

module.exports = { skipOnWindows, assertOnPosix };
