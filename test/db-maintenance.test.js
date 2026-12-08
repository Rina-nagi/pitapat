'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const workerThreads = require('node:worker_threads');
const path = require('node:path');
const { open } = require('../src/db');
const { DatabaseMaintenance, runDailyMaintenance, START_DELAY_MS, INTERVAL_MS } = require('../src/lib/db-maintenance');
const { listDailyBackups } = require('../src/lib/db-backup');
const { fixture, run, NOW } = require('./message-retention-fixture.cjs');

const COMPLETE = { type: 'complete', changed: 0, bytes: 0, elapsedMs: 1, maxBatchMs: 1, progressReset: false };

function fakeWorkers(t) {
  const workers = [];
  t.mock.method(workerThreads, 'Worker', function (_, options) {
    const worker = new EventEmitter();
    worker.options = options;
    worker.unref = () => { worker.unreferenced = true; };
    worker.terminate = () => { worker.emit('exit', 1); return Promise.resolve(1); };
    worker.complete = () => { worker.emit('message', COMPLETE); worker.emit('exit', 0); };
    workers.push(worker);
    return worker;
  });
  return workers;
}

test('delay then every 24h, no overlap, timers and worker unref, stop cancels scheduled work', async t => {
  const workers = fakeWorkers(t);
  const probe = new DatabaseMaintenance({ dbPath: 'not-opened', say() {} });
  probe.schedule();
  assert.equal(probe.timer.hasRef(), false);
  await probe.stop();
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const maintenance = new DatabaseMaintenance({ dbPath: 'not-opened', say() {} });
  maintenance.schedule();
  t.mock.timers.tick(START_DELAY_MS - 1);
  assert.equal(workers.length, 0);
  t.mock.timers.tick(1);
  assert.equal(workers.length, 1);
  assert.equal(workers[0].unreferenced, true);
  t.mock.timers.tick(INTERVAL_MS);
  assert.equal(workers.length, 1, 'still running, no second worker');
  const first = maintenance.running;
  workers[0].complete();
  await first;
  t.mock.timers.tick(INTERVAL_MS);
  assert.equal(workers.length, 2);
  const stopped = maintenance.stop();
  await stopped;
  t.mock.timers.tick(INTERVAL_MS * 2);
  assert.equal(workers.length, 2);
  assert.equal(maintenance.timer, null);
});

test('synchronous worker start failure logs once and next run is still possible', async t => {
  const f = fixture(t);
  const broken = t.mock.method(workerThreads, 'Worker', function () { throw new Error('private /path'); });
  const maintenance = f.controller();
  assert.equal((await run(maintenance)).type, 'failed');
  assert.equal(f.logs.length, 1);
  assert.match(f.logs[0].text, /起不来/);
  assert.doesNotMatch(f.logs[0].text, /private|\/path/);
  broken.mock.restore();
  f.add(1);
  assert.equal((await run(maintenance)).changed, 1);
});

test('store.close stops its own worker and returns a promise settled only after actual exit', async t => {
  const f = fixture(t);
  const workers = fakeWorkers(t);
  const owner = open(f.dbPath);
  let stopped;
  t.after(() => stopped || owner.close());
  const maintenance = owner.maintenance;
  const result = maintenance.run({ now: NOW, batchSize: 2 });
  maintenance.schedule();
  stopped = owner.close();
  assert.equal(typeof stopped.then, 'function');
  assert.equal(maintenance.stopped, true);
  assert.equal(maintenance.timer, null);
  await stopped;
  assert.deepEqual(await result, { type: 'stopped' });
  assert.equal(workers.length, 1);
});

test('maintenance entry keeps synchronous daily backup result and schedules only the owned controller', async t => {
  const f = fixture(t);
  const server = new EventEmitter();
  const result = runDailyMaintenance({ store: f.store, dbPath: f.dbPath,
    say: (level, text) => f.logs.push({ level, text }), server });
  assert.equal(typeof result.created, 'string');
  assert.equal(result.created, listDailyBackups(path.dirname(f.dbPath), path.basename(f.dbPath))[0].path);
  assert.equal(f.store.maintenance.timer.hasRef(), false);
  assert.equal(f.logs.filter(row => row.text.startsWith('每日备份')).length, 1);
  server.emit('close');
  await f.store.maintenance.stop();
  assert.equal(f.store.maintenance.timer, null);
});
