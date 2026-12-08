'use strict';

const path = require('node:path');
const workerThreads = require('node:worker_threads');
const { runDailyBackup } = require('./db-backup');
const { BATCH_SIZE } = require('./MessageRetentionStore');
const MessageSearch = require('./MessageSearch');

const START_DELAY_MS = 60_000;
const INTERVAL_MS = 24 * 60 * 60 * 1000;
const RESULT_KEYS = new Set(['type', 'changed', 'bytes', 'elapsedMs', 'maxBatchMs', 'progressReset']);

function completeResult(result) {
  return result?.type === 'complete' && Object.keys(result).every(key => RESULT_KEYS.has(key))
    && Number.isSafeInteger(result.changed) && result.changed >= 0
    && Number.isSafeInteger(result.bytes)
    && Number.isFinite(result.elapsedMs) && result.elapsedMs >= 0
    && Number.isFinite(result.maxBatchMs) && result.maxBatchMs >= 0
    && typeof result.progressReset === 'boolean';
}

class DatabaseMaintenance {
  constructor({ dbPath, say }) {
    this.dbPath = dbPath;
    this.say = say;
    this.timer = null;
    this.worker = null;
    this.running = null;
    this.stopped = false;
  }

  notice(level, text) {
    try { this.say(level, text); } catch { /* 收尾时日志本可能已经关闭。 */ }
  }

  schedule(delay = START_DELAY_MS) {
    if (this.stopped || this.timer) return;
    this.timer = setTimeout(() => {
      this.timer = null;
      void this.run();
      this.schedule(INTERVAL_MS);
    }, delay);
    this.timer.unref();
  }

  run({ now = Date.now(), batchSize = BATCH_SIZE } = {}) {
    if (this.stopped) return Promise.resolve({ type: 'stopped' });
    if (this.running) return this.running;
    let worker;
    try {
      worker = new workerThreads.Worker(path.join(__dirname, 'message-retention-worker.js'), {
        workerData: { dbPath: this.dbPath, now, batchSize },
      });
    } catch {
      this.notice('warn', '旧对话瘦身没启动：worker 起不来，下次再跑');
      return Promise.resolve({ type: 'failed' });
    }
    this.worker = worker;
    this.running = this.observe(worker).finally(() => {
      this.worker = null;
      this.running = null;
    });
    worker.unref();
    return this.running;
  }

  observe(worker) {
    return new Promise(resolve => {
      let result = null, messages = 0, failed = false;
      worker.on('message', value => { result = value; messages += 1; });
      worker.on('error', () => { failed = true; });
      worker.once('exit', code => {
        if (this.stopped) return resolve({ type: 'stopped' });
        if (failed || code !== 0) {
          this.notice('warn', '旧对话瘦身没跑完：worker 崩溃，下次从已提交的批次接着跑');
          return resolve({ type: 'failed' });
        }
        resolve(this.finish(messages === 1 ? result : null));
      });
    });
  }

  finish(result) {
    if (!completeResult(result)) {
      const reason = result?.type === 'failed' && result.reason === 'locked'
        ? '等锁等满' : '结果无效或处理失败';
      this.notice('warn', `旧对话瘦身没跑完：${reason}，下次再跑`);
      return { type: 'failed' };
    }
    if (result.progressReset) this.notice('warn', '旧对话瘦身进度读坏了：本次从头扫描');
    this.notice('info', `旧对话瘦身 ${result.changed} 行，少了 ${result.bytes} 字节，用了 ${Math.round(result.elapsedMs)} 毫秒`);
    return result;
  }

  stop() {
    this.stopped = true;
    clearTimeout(this.timer);
    this.timer = null;
    if (this.worker) void this.worker.terminate().catch(() => {
      this.notice('warn', '旧对话瘦身收尾没停成：worker 未确认退出');
    });
    return this.running || Promise.resolve({ type: 'stopped' });
  }
}

function attachMaintenance(store, dbPath) {
  const maintenance = new DatabaseMaintenance({ dbPath, say: () => {} });
  const close = store.close;
  store.maintenance = maintenance;
  store.search = new MessageSearch(dbPath, store.db);
  store.close = () => {
    const stopped = Promise.all([maintenance.stop(), store.search.stop()]);
    close();
    return stopped;
  };
  return store;
}

function runDailyMaintenance({ store, dbPath, say, server }) {
  const result = runDailyBackup({ db: store.db, dbPath, say });
  store.maintenance.say = say;
  server.once('close', () => { void store.maintenance.stop(); });
  store.maintenance.schedule();
  return result;
}

module.exports = { DatabaseMaintenance, attachMaintenance, runDailyMaintenance, START_DELAY_MS, INTERVAL_MS };
