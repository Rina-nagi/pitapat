'use strict';

const path = require('node:path');
const threads = require('node:worker_threads');
const traceReads = require('./sqlite-read-budget.cjs');

function budgetRig(t) {
  const workers = new Map(), plans = new Map();
  let current = null;
  const savePlan = (owner, record) => {
    const key = owner + '\n' + record.sql;
    if (!plans.has(key)) plans.set(key, { owner, sql: record.sql, params: record.params,
      plan: record.plan || record.explain() });
  };
  const restore = traceReads({ active: () => current !== null,
    accepts: db => db === current?.peer || db === current?.home,
    record(record) {
      if (record.db === current.peer) current.rows += record.count;
      savePlan(record.db === current.peer ? 'member-main' : 'home-main', record);
    } });
  t.after(restore);
  const Worker = threads.Worker;
  t.mock.method(threads, 'Worker', class extends Worker {
    constructor(file, options) {
      if (!file.endsWith('message-search-worker.js')) return super(file, options);
      const shared = new SharedArrayBuffer(8), dbPath = options.workerData.dbPath;
      super(path.join(__dirname, 'fixtures/message-search-worker.cjs'), { ...options,
        workerData: { ...options.workerData, readBudget: shared } });
      workers.set(dbPath, new Int32Array(shared));
      this.on('message', message => {
        if (message.type === 'read-budget-plan') savePlan(dbPath, message);
      });
    }
  });

  async function measure(h, action) {
    const local = workers.get(path.join(h.peer.root, 'store.db')), home = workers.get(path.join(h.home.root, 'store.db'));
    if (!local || !home) throw new Error('budget workers not registered');
    for (const counts of [local, home]) { Atomics.store(counts, 1, 0); Atomics.store(counts, 0, 1); }
    const start = h.home.requests.length;
    current = { peer: h.peer.ctx.store.db, home: h.home.ctx.store.db, rows: 0 };
    try {
      const result = await action();
      const requests = h.home.requests.slice(start).filter(row =>
        /^\/api\/(messages\/search|agent\/[^/]+\/history(?:\/matches)?|archive-move\/matches)$/.test(new URL(row.url, h.home.base).pathname)).length;
      const workerRows = Atomics.load(local, 1);
      return { result, requests, mainRows: current.rows, workerRows, rows: current.rows + workerRows };
    } finally {
      for (const counts of [local, home]) Atomics.store(counts, 0, 0);
      current = null;
    }
  }

  return { measure, plans: () => [...plans.values()] };
}

module.exports = budgetRig;
