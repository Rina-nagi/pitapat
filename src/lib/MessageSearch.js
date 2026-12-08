'use strict';

const path = require('node:path');
const threads = require('node:worker_threads');
const { install, prepareSearchWrites } = require('./message-search-index');

const unavailable = () => Object.assign(new Error('search_unavailable'), { code: 'search_unavailable' });
const busy = () => Object.assign(new Error('recall_busy'), { code: 'recall_busy' });

class MessageSearch {
  constructor(dbPath, db) {
    this.dbPath = dbPath;
    this.db = db;
    this.worker = null;
    this.ready = null;
    this.pending = new Map();
    this.sequence = 0;
    this.stopped = false;
    this.unindexedWorker = null;
  }

  start() {
    if (this.stopped) return Promise.reject(unavailable());
    if (this.ready) return this.ready;
    this.ready = new Promise((resolve, reject) => {
      let worker;
      try {
        // SQLite 跨连接重编译旧消息语句前，写连接须先自行安装并连接 FTS。
        install(this.db);
        if (!prepareSearchWrites(this.db)) throw unavailable();
        worker = new threads.Worker(path.join(__dirname, 'message-search-worker.js'), { workerData: { dbPath: this.dbPath } });
      }
      catch { reject(unavailable()); return; }
      this.worker = worker;
      const failed = () => {
        reject(unavailable());
        if (this.worker !== worker) return;
        this.worker = null;
        this.ready = null;
        for (const request of this.pending.values()) request.reject(unavailable());
        this.pending.clear();
      };
      worker.on('message', message => {
        if (message.type === 'ready') { resolve(); return; }
        if (message.type === 'unavailable') { failed(); void worker.terminate(); return; }
        const request = this.pending.get(message.id);
        if (!request) return;
        this.pending.delete(message.id);
        if (message.error) request.reject(Object.assign(new Error(message.error), { code: message.error }));
        else request.resolve(message.result);
        if (!this.pending.size) worker.unref();
      });
      worker.on('error', failed);
      worker.once('exit', failed);
      worker.unref();
    });
    const result = this.ready;
    void result.catch(() => { if (!this.worker && this.ready === result) this.ready = null; });
    return result;
  }

  search(query) {
    return this.request('search', query);
  }

  candidates(query) {
    return this.request('candidates', query);
  }

  async recall(query) {
    try { return await this.request('recall', { ...query, indexed: true }); }
    catch (error) {
      if (error.code !== 'search_unavailable') throw error;
      return this.withoutIndex('recall', { ...query, indexed: false });
    }
  }

  async recallOpen(query) {
    try { return await this.request('recallOpen', query); }
    catch (error) {
      if (error.code !== 'search_unavailable') throw error;
      return this.withoutIndex('recallOpen', query);
    }
  }

  withoutIndex(kind, query) {
    if (this.stopped) return Promise.reject(unavailable());
    if (this.unindexedWorker) return Promise.reject(busy());
    let worker;
    try {
      worker = new threads.Worker(path.join(__dirname, 'recall-unindexed-worker.js'),
        { workerData: { dbPath: this.dbPath, kind, query } });
    }
    catch { return Promise.reject(unavailable()); }
    this.unindexedWorker = worker;
    const release = () => {
      if (this.unindexedWorker === worker) this.unindexedWorker = null;
    };
    return new Promise((resolve, reject) => {
      worker.once('message', message => {
        release();
        if (message.error) reject(Object.assign(new Error(message.error), { code: message.error }));
        else resolve(message.result);
      });
      worker.once('error', () => { release(); reject(unavailable()); });
      worker.once('exit', () => {
        release();
        reject(unavailable());
      });
    });
  }

  async request(kind, query) {
    await this.start();
    if (!this.worker) throw unavailable();
    const id = ++this.sequence;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.worker.ref();
      this.worker.postMessage({ id, kind, query });
    });
  }

  stop() {
    this.stopped = true;
    for (const request of this.pending.values()) request.reject(unavailable());
    this.pending.clear();
    const worker = this.worker;
    this.worker = null;
    this.ready = null;
    return worker ? worker.terminate() : Promise.resolve();
  }
}

module.exports = MessageSearch;
