const fs = require('node:fs');
const path = require('node:path');

const DAY = 24 * 60 * 60 * 1000;

class WorktreeSweepTriggers {
  constructor({ sweep, manager, sides, dataDir, logbook, now = Date.now,
    setTimer = setTimeout, clearTimer = clearTimeout }) {
    Object.assign(this, { sweep, manager, sides, dataDir, logbook, now, setTimer, clearTimer });
    this.stateFile = path.join(dataDir, 'worktree-sweep-last.json');
    this.pending = new Set();
    this.running = null;
    this.stopped = false;
    this.onCollect = event => { this.collected(event).catch(() => this.say('读副窗的线失败，这一次不扫')); };
    this.onDestroy = () => this.stop();
    manager.on('side:collect', this.onCollect);
    manager.on('manager:destroy', this.onDestroy);
    this.scheduleDaily();
    if (this.now() - this.lastScan() >= DAY) {
      this.startupTimer = this.setTimer(() => {
        this.startupTimer = null;
        if (this.now() - this.lastScan() >= DAY) this.daily();
      }, 120000);
      this.startupTimer.unref?.();
    }
  }

  say(text) { if (!this.stopped) this.logbook?.append({ level: 'warn', kind: 'worktree-sweep', text }); }

  lastScan() {
    try {
      const value = JSON.parse(fs.readFileSync(this.stateFile, 'utf8')).at;
      const at = Date.parse(value);
      if (!Number.isFinite(at)) throw new Error('invalid time');
      return at;
    } catch (error) {
      if (error.code !== 'ENOENT') this.say('上次清理时刻读不懂，按从没扫过补一次');
      return -Infinity;
    }
  }

  scheduleDaily() {
    const next = new Date(this.now());
    next.setHours(5, 0, 0, 0);
    if (next.getTime() <= this.now()) next.setDate(next.getDate() + 1);
    const check = () => {
      if (this.stopped) return;
      if (this.now() >= next.getTime()) {
        if (this.lastScan() < next.getTime()) this.daily();
        this.scheduleDaily();
        return;
      }
      this.dailyTimer = this.setTimer(check, Math.min(60000, next.getTime() - this.now()));
      this.dailyTimer.unref?.();
    };
    check();
  }

  daily() {
    if (this.stopped || this.running) return;
    this.start('daily').catch(() => this.say('每天清理失败，这次不再扫'));
  }

  async collected({ agent, phase }) {
    if (phase !== 'end' || this.stopped) return;
    const side = this.sides.list().find(row => row.id === agent);
    if (!side?.side?.collected) return;
    let orders;
    try { orders = await this.sides.threads.threadOrders(side.side.parentThread); }
    catch { this.say('读副窗的线失败，这一次不扫'); return; }
    if (this.stopped) return;
    const ids = orders.filter(order => ['closed', 'pending_restart'].includes(order.status)).map(order => order.id);
    if (!ids.length) return;
    if (this.running) {
      for (const id of ids) this.pending.add(id);
      return;
    }
    await this.start('collect', ids);
  }

  manual() {
    if (this.stopped) {
      const error = new Error('后台正在退出');
      error.statusCode = 503;
      throw error;
    }
    if (this.running) {
      const error = new Error('正在清理工作树，请等这一趟结束');
      error.code = 'sweep_running';
      error.statusCode = 409;
      throw error;
    }
    return this.start('manual');
  }

  start(source, orderIds) {
    this.running = Promise.resolve().then(async () => {
      if (this.stopped) return null;
      try {
        const result = await this.sweep.sweep({ source, orderIds });
        if (!this.stopped && source !== 'collect' && result && !result.stopped) {
          try {
            const temp = `${this.stateFile}.tmp`;
            fs.writeFileSync(temp, JSON.stringify({ at: new Date(this.now()).toISOString() }) + '\n', { mode: 0o600 });
            fs.renameSync(temp, this.stateFile);
          } catch { this.say('这次清理结束，但上次扫的时刻写不进去'); }
        }
        return result;
      } finally {
        this.running = null;
        if (!this.stopped && this.pending.size) {
          const ids = [...this.pending];
          this.pending.clear();
          this.start('collect', ids).catch(() => this.say('排队的工作树清理失败'));
        }
      }
    });
    return this.running;
  }

  stop() {
    if (this.stopped) return;
    if (this.running) this.say('后台正在退出，不等在途工作树清理；下次按目录和登记现状重判');
    this.stopped = true;
    this.clearTimer(this.dailyTimer);
    this.clearTimer(this.startupTimer);
    this.pending.clear();
    this.manager.off('side:collect', this.onCollect);
    this.manager.off('manager:destroy', this.onDestroy);
    this.sweep.stop();
  }
}

module.exports = WorktreeSweepTriggers;
