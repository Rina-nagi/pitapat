const windowsProcessStop = require('./windowsProcessStop');
const runWindowsSteps = require('./runWindowsSteps');

function stopWindowsProcessGroupSync(command) {
  return runWindowsSteps(windowsProcessStop(command));
}

module.exports = stopWindowsProcessGroupSync;
