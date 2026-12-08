const path = require('node:path');
const WindowsCommandTrace = require('./WindowsCommandTrace');

function traceWindowsRecovery(name, tasks) {
  const trace = new WindowsCommandTrace(name);
  if (!trace.enabled) return trace;
  const childProcess = require('node:child_process');
  const spawnSync = childProcess.spawnSync;
  childProcess.spawnSync = (executable, args, options) => {
    let step;
    let targets;
    if (path.basename(executable).toLowerCase() === 'taskkill.exe') {
      step = 'native-stop';
      targets = args.filter((_, index) => args[index - 1] === '/PID').map(Number);
    } else if (args[1] === 'builtin kill -KILL -- -$1') {
      step = 'group-stop';
      targets = [Number(args[3])];
    }
    if (!step) return spawnSync(executable, args, options);
    const result = trace.measure(step, { targets }, () => spawnSync(executable, args, options));
    trace.point(`${step}:result`, { targets, status: result.status, signal: result.signal, errorCode: result.error?.code });
    return result;
  };

  const processFile = require.resolve('../kit/core/background/readWindowsProcesses');
  const readProcesses = require(processFile);
  require.cache[processFile].exports = function* (ids) {
    const rows = yield* trace.measureSteps('read-processes', { requested: ids }, () => readProcesses(ids));
    const wanted = new Set([...ids, ...tasks.map(task => task.pid)]);
    trace.point('read-processes:rows', { rows: rows.filter(row => wanted.has(row.pid)).map(row => ({
      pid: row.pid, ppid: row.ppid, birthMs: row.birthMs, birthTicks: row.birthTicks, kind: row.kind,
    })) });
    for (const task of tasks) {
      const root = rows.find(row => row.pid === task.pid);
      trace.point('identity:inputs', { id: task.id, pid: task.pid, expectedStartedAt: task.startedAt,
        found: Boolean(root), actualBirthMs: root?.birthMs, actualBirthTicks: root?.birthTicks });
    }
    return rows;
  };

  const groupFile = require.resolve('../kit/core/background/readWindowsProcessGroup');
  const readGroup = require(groupFile);
  require.cache[groupFile].exports = function* (shell, groupId, marker) {
    const rows = yield* trace.measureSteps('read-group', { groupId }, () => readGroup(shell, groupId, marker));
    trace.point('read-group:rows', { groupId, rows: rows.map(row => ({ pid: row.pid, winpid: row.winpid, owned: row.owned })) });
    return rows;
  };

  const stopFile = require.resolve('../kit/core/background/stopWindowsProcessGroupSync');
  const stop = require(stopFile);
  require.cache[stopFile].exports = command => {
    const identity = { pid: command.pid, groupId: command.groupId, startedAt: command.startedAt };
    const result = trace.measure('stop', identity, () => stop(command));
    trace.point('stop:result', { ...identity, stopped: result.stopped, reason: result.reason });
    return result;
  };
  trace.point('recovery:attached', { tasks });
  return trace;
}

module.exports = traceWindowsRecovery;
