'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const workers = require('node:worker_threads');
const { fixture, run, waitFor, NOW } = require('./message-retention-fixture.cjs');
const { open } = require('../src/db');
const { createPairIndex } = require('../src/lib/home-dm-matches');
const NativeWorker = workers.Worker;

test('全文与配对已启用后，主连接后续建表及异连接清理事务不使消息写语句失效', async t => {
  const f = fixture(t), h = open(f.dbPath);
  t.after(() => h.close());
  // Node 22 不靠等待中的 Promise 保活；这个夹具没有后台的 HTTP 监听器。
  const keepAlive = setInterval(() => {}, 50);
  t.after(() => clearInterval(keepAlive));
  createPairIndex(h.db);
  await Promise.all([f.store.search.start(), h.search.start()]);
  h.db.exec('CREATE TABLE later_consumer(id INTEGER PRIMARY KEY)');
  f.add(1);
  const control = new Int32Array(new SharedArrayBuffer(20));
  t.mock.method(workers, 'Worker', function (_, options) {
    return new NativeWorker(path.join(__dirname, 'fixtures/message-retention-worker.cjs'), {
      ...options, workerData: { ...options.workerData, mode: 'locked-write', control: control.buffer },
    });
  });
  const pending = run(f.controller());
  await waitFor(() => Atomics.load(control, 0) === 1, '清理worker已持写锁');
  Atomics.store(control, 2, 1);
  Atomics.notify(control, 2);
  const metadata = '{}';
  assert.doesNotThrow(() => h.msg.insert.run('dm-test', 'user', '后续建表仍可写', new Date(NOW).toISOString(), metadata));
  assert.equal((await pending).type, 'complete');
  assert.deepEqual(f.db.prepare("SELECT metadata FROM messages WHERE content = '后续建表仍可写'").all()
    .map(row => row.metadata), [metadata]);
});
