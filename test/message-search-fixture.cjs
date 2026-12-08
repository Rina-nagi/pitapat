'use strict';

const assert = require('node:assert/strict');
const path = require('node:path');
const threads = require('node:worker_threads');
const { setImmediate: next } = require('node:timers/promises');

const route = (q, extra = {}) => '/api/messages/search?' + new URLSearchParams({ q, ...extra });

async function ready(ctx) {
  const deadline = Date.now() + 5000;
  while ((await ctx.store.search.search({ q: '未命中词', channel: null })).indexing) {
    assert.ok(Date.now() < deadline);
    await next();
  }
}

function control(t, workerData) {
  const { failSearchInstall, recallGate, failFallbackStarts = 0, fallbackWorkers = [], ...workerOptions } = workerData;
  let fallbackFailures = failFallbackStarts;
  const controlled = [];
  if (failSearchInstall) {
    const { DatabaseSync } = require('node:sqlite');
    const exec = DatabaseSync.prototype.exec;
    t.mock.method(DatabaseSync.prototype, 'exec', function (sql) {
      if (sql.includes('CREATE VIRTUAL TABLE IF NOT EXISTS message_search_fts')) {
        const marker = failSearchInstall === 'fts5' ? 'CREATE VIRTUAL TABLE' : 'CREATE TRIGGER';
        exec.call(this, sql.slice(0, sql.indexOf(marker)));
        throw new Error(failSearchInstall === 'fts5' ? 'no such module: fts5' : 'fixture schema failure');
      }
      return exec.call(this, sql);
    });
  }
  const Worker = threads.Worker;
  t.mock.method(threads, 'Worker', class extends Worker {
    constructor(file, options) {
      if (fallbackFailures > 0 && file.endsWith('recall-unindexed-worker.js')) {
        fallbackFailures -= 1;
        throw Object.assign(new Error('fixture worker start failure'), { code: 'ERR_WORKER_INIT_FAILED' });
      }
      const fallback = file.endsWith('recall-unindexed-worker.js')
        ? fallbackWorkers.shift() || (recallGate ? { recallGate } : null) : null;
      if (fallback) {
        super(path.join(__dirname, 'fixtures/recall-unindexed-worker.cjs'), {
          ...options, workerData: { ...options.workerData, ...fallback },
        });
        controlled.push(this);
        return;
      }
      if (!file.endsWith('message-search-worker.js')) return super(file, options);
      super(path.join(__dirname, 'fixtures/message-search-worker.cjs'), {
        ...options, workerData: { ...options.workerData, ...workerOptions },
      });
    }
  });
  return controlled;
}

module.exports = { route, ready, control };
