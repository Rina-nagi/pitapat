'use strict';

const fs = require('node:fs');
const runCommand = require('./run-command');
const WindowProcessWait = require('./window-process-wait');
const readWindowsProcesses = require('../../kit/core/background/readWindowsProcesses');
const runWindowsStepsAsync = require('../../kit/core/background/runWindowsStepsAsync');
const stopWindowsProcessIdentities = require('../../kit/core/background/stopWindowsProcessIdentities');

const pause = ms => new Promise(resolve => setTimeout(resolve, ms));
const BOOT_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const START_TICKS = /^(0|[1-9]\d*)$/;

class WindowProcessIdentity {
  constructor() {
    this.windows = process.platform === 'win32';
    this.linux = process.platform === 'linux';
  }

  valid(entry) {
    if (!this.linux) return true;
    return entry.linux && typeof entry.linux.bootId === 'string' && BOOT_ID.test(entry.linux.bootId)
      && typeof entry.linux.startTicks === 'string' && START_TICKS.test(entry.linux.startTicks)
      && Number.isSafeInteger(entry.linux.pgid) && entry.linux.pgid > 0;
  }

  parseBootId(text) {
    const value = text.trim();
    if (!BOOT_ID.test(value)) throw new Error('Linux 开机号读不懂');
    return value;
  }

  async bootId() {
    return this.parseBootId(await fs.promises.readFile('/proc/sys/kernel/random/boot_id', 'utf8'));
  }

  async linuxRow(pid) {
    let text;
    try { text = await fs.promises.readFile(`/proc/${pid}/stat`, 'utf8'); }
    catch (error) { if (error.code === 'ENOENT') return null; throw error; }
    return this.parseLinuxRow(pid, text);
  }

  parseLinuxRow(pid, text) {
    const prefix = text.match(/^(\d+)\s+\(/);
    const end = text.lastIndexOf(')');
    const fields = text.slice(end + 1).trim().split(/\s+/);
    const pgid = Number(fields[2]);
    const ppid = Number(fields[1]);
    if (!prefix || end < 0 || Number(prefix[1]) !== pid || fields.length < 20
        || !/^[A-Za-z]$/.test(fields[0]) || !START_TICKS.test(fields[19])
        || !Number.isSafeInteger(pgid) || pgid < 1 || !Number.isSafeInteger(ppid) || ppid < 0) {
      throw new Error('Linux 进程身份读不懂');
    }
    return { pid, ppid, pgid, startTicks: fields[19], exited: fields[0] === 'Z' || fields[0] === 'X' };
  }

  capture(pid) {
    const bootId = this.parseBootId(fs.readFileSync('/proc/sys/kernel/random/boot_id', 'utf8'));
    let text;
    try { text = fs.readFileSync(`/proc/${pid}/stat`, 'utf8'); }
    catch (error) { if (error.code === 'ENOENT') return null; throw error; }
    const row = this.parseLinuxRow(pid, text);
    return row && !row.exited ? { bootId, startTicks: row.startTicks, pgid: row.pgid } : null;
  }

  async posixRows(signal) {
    const wait = new WindowProcessWait(3000, signal);
    let stdout;
    try {
      ({ stdout } = await runCommand('/bin/ps', ['-axo', 'pid=,pgid=,ppid=,stat=,lstart='], {
        timeout: 60000, signal: wait.signal, maxBuffer: 8 * 1024 * 1024,
        env: { ...process.env, LC_ALL: 'C', TZ: 'UTC0' },
      }));
      wait.signal.throwIfAborted();
      if (!stdout.trim()) throw new Error('输出为空');
    } catch (error) {
      throw new Error(`进程表读不了（${error.code || error.message}）`);
    } finally {
      wait.close();
    }
    const rows = stdout.split('\n').filter(line => line.trim()).map(line => {
      const match = line.match(/^\s*(\d+)\s+(\d+)\s+(\d+)\s+(\S+)\s+([A-Za-z]{3} [A-Za-z]{3}\s+\d+ \d{2}:\d{2}:\d{2} \d{4})\s*$/);
      const birthMs = match && Date.parse(`${match[5]} UTC`);
      if (!match || !Number.isFinite(birthMs)) throw new Error('进程表输出读不懂');
      return { pid: Number(match[1]), pgid: Number(match[2]), ppid: Number(match[3]),
        birthMs, exited: match[4].startsWith('Z') };
    }).filter(row => !row.exited);
    return rows;
  }

  matchesBoot(entry, bootId) {
    return !this.linux || entry.linux.bootId === bootId;
  }

  async read(entries, signal) {
    if (this.windows) return { rows: await runWindowsStepsAsync(readWindowsProcesses([])) };
    if (!this.linux) return { rows: await this.posixRows(signal) };
    const bootId = await this.bootId();
    const active = entries.filter(entry => this.matchesBoot(entry, bootId));
    if (!active.length) return { rows: [], bootId };
    let rows;
    try { rows = await this.posixRows(signal); }
    catch (error) { return { bootId, rows: active.map(entry => ({ pid: entry.pid, unreadable: error.message })) }; }
    const byPid = new Map(rows.map(row => [row.pid, row]));
    await Promise.all([...new Set(active.map(entry => entry.pid))].map(async pid => {
      try {
        const row = await this.linuxRow(pid);
        if (row && !row.exited) byPid.set(pid, row);
        else byPid.delete(pid);
      } catch (error) { byPid.set(pid, { pid, unreadable: error.code || error.message }); }
    }));
    return { rows: [...byPid.values()], bootId };
  }

  matches(entry, row) {
    if (this.linux) return row && row.startTicks === entry.linux.startTicks;
    const margin = this.windows ? 0 : 1000;
    return row && row.birthMs >= entry.spawnedAt[0] - margin && row.birthMs <= entry.spawnedAt[1] + margin;
  }

  windowsTree(entry, rows, root) {
    const selected = new Map();
    if (this.matches(entry, root)) selected.set(root.pid, root);
    else {
      for (const row of rows) {
        if (row.ppid === entry.pid && row.birthMs >= entry.spawnedAt[0]
            && (!root || row.birthMs < root.birthMs)) selected.set(row.pid, row);
      }
    }
    let changed = true;
    while (changed) {
      changed = false;
      for (const row of rows) {
        const parent = selected.get(row.ppid);
        if (!parent || row.birthMs < parent.birthMs || selected.has(row.pid)) continue;
        selected.set(row.pid, row);
        changed = true;
      }
    }
    return [...selected.values()];
  }

  plan(entry, rows, bootId) {
    if (!this.matchesBoot(entry, bootId)) return { entry, done: true, detail: null };
    const root = rows.find(row => row.pid === entry.pid);
    if (root?.unreadable) return { entry, done: false, unknown: true, detail: `认不出，没收：${root.unreadable}` };
    if (this.windows) {
      const targets = this.windowsTree(entry, rows, root);
      return { entry, root, targets, done: !targets.length,
        detail: root && !this.matches(entry, root) ? '号已被占，没碰' : null };
    }
    if (!root) {
      const remaining = rows.filter(row => row.pgid === entry.pid).length;
      return { entry, done: true, detail: remaining ? `组长已退，组里还剩 ${remaining} 个，没追` : null };
    }
    if (!this.matches(entry, root)) return { entry, done: true, detail: '号已被占，没碰' };
    return { entry, root, target: root.pgid === root.pid ? -root.pid : root.pid, done: false };
  }

  signal(plan, signal) {
    try {
      process.kill(plan.target, signal);
    } catch (error) {
      if (error.code !== 'ESRCH') throw new Error(`结束进程失败（${error.code || '未知错误'}）`);
    }
  }

  refresh(plan, rows) {
    if (this.windows) {
      const byPid = new Map(rows.map(row => [row.pid, row]));
      const changed = plan.targets.some(saved => byPid.has(saved.pid) && byPid.get(saved.pid).birthTicks !== saved.birthTicks);
      plan.done = !plan.targets.some(saved => byPid.get(saved.pid)?.birthTicks === saved.birthTicks);
      if (changed) plan.detail = '进程身份已变化，没收变号的进程';
      else if (plan.done) plan.detail = plan.root && !this.matches(plan.entry, plan.root)
        ? '号已被占，没碰；已认子孙收掉' : '收掉';
      return;
    }
    const root = rows.find(row => row.pid === plan.entry.pid);
    if (root?.unreadable) {
      plan.unknown = true;
      plan.detail = `认不出，没收：${root.unreadable}`;
      return;
    }
    if (root && (this.linux ? root.startTicks === plan.root.startTicks : root.birthMs === plan.root.birthMs)) return;
    plan.done = true;
    const remaining = rows.filter(row => row.pgid === plan.entry.pid).length;
    plan.detail = root ? '号已被占，没碰' : remaining ? `收掉组长，组里还剩 ${remaining} 个，没追` : '收掉';
  }

  async beginTermination(plans) {
    const pending = plans.filter(plan => !plan.done && !plan.unknown);
    if (this.windows) {
      const failures = await stopWindowsProcessIdentities(pending.flatMap(plan => plan.targets));
      if (failures.trim()) {
        for (const plan of pending) plan.detail = `进程身份变化或结束失败，没收：${failures.trim()}`;
      }
    } else for (const plan of pending) this.signal(plan, 'SIGTERM');
  }

  async collect(entries, signal, onResolved) {
    const limit = this.windows ? 10000 : 3000;
    const wait = new WindowProcessWait(limit, signal);
    const outcomes = new Map(entries.map(entry => [entry, { entry, resolved: false, detail: '认不出，没收：收尾已到限时' }]));
    const report = plan => {
      const result = { entry: plan.entry, resolved: true, detail: plan.detail || (plan.root || plan.targets?.length ? '收掉' : null) };
      outcomes.set(plan.entry, result);
      onResolved(result);
    };
    try {
      return await Promise.race([
        this.collectUntil(entries, wait.signal, report),
        wait.stopped.then(() => [...outcomes.values()]),
      ]);
    } finally {
      wait.close();
    }
  }

  async pollTermination(plans, entries, signal, report) {
    const hardAt = Date.now() + 2000;
    let killed = false;
    while (plans.some(plan => !plan.done && !plan.unknown)) {
      signal.throwIfAborted();
      await pause(50);
      signal.throwIfAborted();
      const current = await this.read(entries, signal);
      signal.throwIfAborted();
      const pending = plans.filter(plan => !plan.done && !plan.unknown);
      for (const plan of pending) this.refresh(plan, current.rows);
      if (!this.windows && !killed && Date.now() >= hardAt) {
        killed = true;
        for (const plan of plans.filter(plan => !plan.done && !plan.unknown)) this.signal(plan, 'SIGKILL');
      }
      for (const plan of pending.filter(plan => plan.done)) report(plan);
    }
  }

  async collectUntil(entries, signal, report) {
    let plans;
    try {
      signal.throwIfAborted();
      const { rows, bootId } = await this.read(entries, signal);
      signal.throwIfAborted();
      plans = entries.map(entry => this.plan(entry, rows, bootId));
      await this.beginTermination(plans);
      signal.throwIfAborted();
      for (const plan of plans.filter(plan => plan.done)) report(plan);
      await this.pollTermination(plans, entries, signal, report);
      return plans.map(plan => ({ entry: plan.entry, resolved: plan.done, detail: plan.detail || (plan.root || plan.targets?.length ? '收掉' : null) }));
    } catch (error) {
      return entries.map(entry => {
        const plan = plans?.find(plan => plan.entry === entry);
        return plan?.done ? { entry, resolved: true, detail: plan.detail }
          : { entry, resolved: false, detail: `认不出，没收：${error.message}` };
      });
    }
  }
}

module.exports = WindowProcessIdentity;
