const windowsProcessStop = require('./windowsProcessStop');
const runWindowsStepsAsync = require('./runWindowsStepsAsync');

async function stopWindowsProcessGroup(command) {
  if (command.pending) {
    const identity = command.pending.read();
    if (!identity && !command.pending.closed) {
      command.child.kill('SIGKILL');
      return command.pending.ready.then(() => stopWindowsProcessGroup({
        pid: command.pid, startedAt: command.startedAt, child: command.child,
        groupId: command.pending.read()?.groupId, marker: command.pending.marker,
      }));
    }
    return stopWindowsProcessGroup({
      pid: command.pid, startedAt: command.startedAt, child: command.child,
      groupId: identity?.groupId, marker: command.pending.marker,
    });
  }
  return runWindowsStepsAsync(windowsProcessStop(command));
}

module.exports = stopWindowsProcessGroup;
