const writeCommandDiagnostic = require('./writeCommandDiagnostic');

class WindowsCommandTrace {
  constructor(name) {
    this.name = name;
    this.started = Date.now();
    this.enabled = Boolean(process.env.CHECK_RESULT_DIR);
    this.points = [];
  }

  point(step, details = {}) {
    if (!this.enabled) return;
    const point = { elapsedMs: Date.now() - this.started, step, ...details };
    this.points.push(point);
    process.stderr.write(`[${this.name} +${point.elapsedMs}ms] ${step}\n`);
    writeCommandDiagnostic(this.name, { name: this.name, observerPid: process.pid, points: this.points });
  }

  measure(step, details, action) {
    this.point(`${step}:start`, details);
    try {
      const result = action();
      this.point(`${step}:returned`, details);
      return result;
    } catch (error) {
      this.point(`${step}:threw`, { ...details, errorName: error.name, errorCode: error.code });
      throw error;
    }
  }

  *measureSteps(step, details, action) {
    this.point(`${step}:start`, details);
    try {
      const result = yield* action();
      this.point(`${step}:returned`, details);
      return result;
    } catch (error) {
      this.point(`${step}:threw`, { ...details, errorName: error.name, errorCode: error.code });
      throw error;
    }
  }

  child(child) {
    if (!this.enabled) return child;
    this.point('child:created', { pid: child.pid });
    child.once('spawn', () => this.point('child:spawn', { pid: child.pid }));
    child.once('exit', (code, signal) => this.point('child:exit', { pid: child.pid, code, signal }));
    child.once('close', (code, signal) => this.point('child:close', { pid: child.pid, code, signal }));
    return child;
  }

  identity(identity, pid, id) {
    if (!this.enabled || !identity) return;
    identity.ready.then(value => this.point('identity:ready', {
      id, pid, groupId: value?.groupId ?? null, winpid: value?.winpid ?? null,
    }));
  }

  manager(manager) {
    if (!this.enabled) return;
    const spawn = manager.spawnProcess;
    manager.spawnProcess = (...args) => this.child(spawn.call(manager, ...args));
    const onTask = manager.onTask;
    manager.onTask = (type, result) => {
      const task = manager.tasks.get(result.id);
      this.point(`task:${type}`, { id: result.id, pid: task?.pid, status: result.status, endedAt: result.endedAt });
      if (type === 'started') this.identity(task.windowsIdentity, task.pid, task.id);
      return onTask.call(manager, type, result);
    };
    const stop = manager._stop;
    manager._stop = (task, ...args) => {
      this.point('stop:enter', { id: task.id, pid: task.pid, status: task.status });
      const result = stop.call(manager, task, ...args);
      this.point('stop:returned', { id: task.id, pid: task.pid, asynchronous: Boolean(result?.then) });
      if (result?.then) result.then(
        () => this.point('stop:settled', { id: task.id, pid: task.pid, status: task.status,
          endedAt: task.endedAt, error: task.error }),
        error => this.point('stop:rejected', { id: task.id, pid: task.pid, errorName: error.name, errorCode: error.code }),
      );
      return result;
    };
  }

  shell(command) {
    if (!this.enabled) return;
    const spawn = command._spawn || require('node:child_process').spawn;
    command._spawn = (...args) => this.child(spawn.call(command, ...args));
    command.on('done', result => this.point('shell:done', {
      pid: command._proc?.pid, exitCode: result.exitCode, cancelled: result.cancelled, error: result.error,
    }));
    const kill = command._kill;
    let observed;
    command._kill = signal => {
      this.point('stop:enter', { pid: command._proc?.pid, signal });
      const result = kill.call(command, signal);
      this.point('stop:returned', { pid: command._proc?.pid, signal });
      if (command._windowsStop && command._windowsStop !== observed) {
        observed = command._windowsStop;
        observed.then(() => this.point('stop:settled', {
          pid: command._proc?.pid, error: command._stopError?.message,
        }));
      }
      return result;
    };
  }
}

module.exports = WindowsCommandTrace;
