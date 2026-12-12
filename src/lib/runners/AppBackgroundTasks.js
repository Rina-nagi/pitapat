const BackgroundTaskManager = require('../../../kit/core/background/task-manager');
const BackgroundLedger = require('../../../kit/core/background/ledger');
const BackgroundTools = require('../../../kit/core/background/BackgroundTools');
const backgroundPaths = require('../../../kit/core/background/backgroundPaths');
const cleanupBackgroundLedger = require('../../../kit/core/background/cleanup');
const pgrepFlBlockReason = require('../../../kit/core/pgrep-fl/pgrepFlBlockReason');
const backgroundSignal = require('./background-signal');
const midSessionChange = require('../midSessionChange');

class AppBackgroundTasks {
  constructor(cfg, { onSignal, environment }) {
    this.paths = backgroundPaths(cfg.workDir, cfg.id);
    this.cfg = cfg;
    this.onSignal = onSignal;
    this.environment = environment;
    this.manager = null;
    this.proc = null;
    this.problem = null;
    this.closing = false;
    this.settled = Promise.resolve();
    this.ready = this.settled;
  }

  attach(proc) {
    this.stop();
    this.proc = proc;
    const release = () => { if (this.proc === proc) this.stop(); };
    proc.once('close', release);
    proc.once('error', release);
    this.ready = this.settled.then(() => {
      if (this.proc !== proc) return;
      if (this.problem) throw this.problem;
      this.assertLedgerReadable();
      const manager = new BackgroundTaskManager({
        ...this.paths, cwd: this.cfg.workDir, env: this.environment(),
        onTask: (type, task) => {
          if (this.proc !== proc || this.manager !== manager) return;
          const signal = backgroundSignal(type === 'observed' ? { type, taskId: task.id } : { type, task });
          if (signal) this.onSignal(proc, signal);
        },
      });
      this.manager = manager;
    }).catch(error => { this.problem = error; this.report(error); });
  }

  recover(onWarning) {
    if (this.manager || this.proc) return this.stop();
    if (this.closing) return 0;
    this.problem = null;
    try {
      const groups = [];
      const count = cleanupBackgroundLedger(this.paths.ledgerPath, message => {
        this.problem = new Error(message);
        onWarning?.(message);
      }, closing => groups.push(closing));
      this.closing = true;
      this.settled = Promise.all(groups).finally(() => { this.closing = false; });
      return count;
    } catch (error) {
      this.problem = error;
      onWarning?.(`后台任务账本读不了，不能起新任务：${error.message}`);
      return 0;
    }
  }

  stop() {
    const manager = this.manager;
    this.proc = null;
    this.manager = null;
    if (!manager) return 0;
    const count = manager.activeCount();
    this.closing = true;
    this.settled = manager.shutdown().then(() => manager.waitForStops()).catch(error => {
      this.problem = error;
      this.report(error);
    }).finally(() => { this.closing = false; });
    return count;
  }

  report(error) {
    if (this.proc) this.onSignal(this.proc, {
      type: 'log', message: `后台任务不可用：${error.message}`,
    });
  }

  async wait() {
    await this.settled;
    if (this.problem) throw this.problem;
  }

  assertLedgerReadable() {
    try { new BackgroundLedger(this.paths.ledgerPath).read(); }
    catch (error) { throw new Error(`后台任务账本读不了，不能起新任务：${error.message}`); }
  }

  assertLive(runtime, proc) {
    if (this.problem) throw new Error(`后台任务不可用：${this.problem.message}`);
    if (!proc || runtime.proc !== proc || this.proc !== proc || this.manager?.closed || !this.manager) {
      throw new Error('这扇窗口的进程正在停或已结束，后台任务不可用。');
    }
  }

  async execute(runtime, name, params) {
    const proc = runtime.proc;
    await this.ready;
    this.assertLive(runtime, proc);
    if (name === 'background_run') {
      const changing = runtime.sessionChangeActive;
      if (typeof changing !== 'boolean') throw new Error('看不了这扇窗口是否正在换会话，未起后台任务。');
      if (midSessionChange(runtime)) throw new Error('正在换新会话，这一轮不能起后台任务；要跑的写进交接，换完新会话再起。background_run 已拦下，别换工具重试。');
      const reason = pgrepFlBlockReason(params.command);
      if (reason) throw new Error(reason);
      this.assertLedgerReadable();
    }
    return BackgroundTools.execute(this.manager, name, params);
  }
}

module.exports = AppBackgroundTasks;
