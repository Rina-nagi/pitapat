'use strict';

const { parentPort } = require('node:worker_threads');
const traceReads = require('../sqlite-read-budget.cjs');

module.exports = shared => {
  const counts = new Int32Array(shared), plans = new Set();
  traceReads({ active: () => Atomics.load(counts, 0) === 1, accepts: () => true,
    record({ sql, params, count, explain }) {
      Atomics.add(counts, 1, count);
      if (plans.has(sql)) return;
      plans.add(sql);
      parentPort.postMessage({ type: 'read-budget-plan', sql, params, plan: explain() });
    } });
};
