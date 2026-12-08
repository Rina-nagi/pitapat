'use strict';

const { workerData } = require('node:worker_threads');
const index = require('../../src/lib/message-search-index');
const original = index.backfillBatch;
const gate = workerData.searchGate ? new Int32Array(workerData.searchGate) : null;
let batches = 0;
if (workerData.withoutFts) require('../sqlite-without-fts-fixture.cjs').activate(workerData.withoutFts);
if (gate) index.backfillBatch = db => {
  if (batches && Atomics.load(gate, 0) === 0) return true;
  const result = original(db);
  batches += 1;
  Atomics.store(gate, 1, batches);
  return result;
};
if (workerData.slowSearch) {
  const query = require('../../src/lib/message-search-query');
  const search = query.search;
  query.search = (...args) => {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 300);
    return search(...args);
  };
}
if (workerData.readBudget) require('./message-search-read-budget.cjs')(workerData.readBudget);
require('../../src/lib/message-search-worker');
