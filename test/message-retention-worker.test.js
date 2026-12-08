'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const workerThreads = require('node:worker_threads');
const { MessageRetentionStore, SCAN_SQL, BATCH_SIZE } = require('../src/lib/MessageRetentionStore');
const { fixture, run, waitFor, NOW, OLD, ORIGINAL } = require('./message-retention-fixture.cjs');
const NativeWorker = workerThreads.Worker;
const { open } = require('../src/db');

function controlledWorker(t, mode) {
  const control = new Int32Array(new SharedArrayBuffer(20));
  const replacement = t.mock.method(workerThreads, 'Worker', function (_, options) {
    return new NativeWorker(path.join(__dirname, 'fixtures/message-retention-worker.cjs'), {
      ...options, workerData: { ...options.workerData, mode, control: control.buffer },
    });
  });
  return { control, restore: () => replacement.mock.restore() };
}

test('worker holds write transaction while real backend serves health and waits to write instead of locked', async t => {
  for (const metadata of ['{}', JSON.stringify({ dmId: 'concurrent' })]) await t.test(metadata, async t => {
    const f = fixture(t);
    const controller = f.controller();
    const { boot } = require('./routes-helpers.cjs');
    const h = await boot(t, [], { dbPath: f.dbPath });
    f.add(1);
    const { control } = controlledWorker(t, 'locked-write');
    const pending = run(controller);
    await waitFor(() => Atomics.load(control, 0) === 1, 'worker 已拿写锁');
    const response = await h.call('GET', '/healthz');
    assert.equal(response.status, 200);
    assert.equal(response.body.ok, true);
    assert.equal(Atomics.load(control, 0), 1, 'request completes while worker is still held');
    Atomics.store(control, 2, 1);
    Atomics.notify(control, 2);
    assert.doesNotThrow(() => h.ctx.store.msg.insert.run('dm-test', 'user', '并发写入', new Date(NOW).toISOString(), metadata));
    assert.equal((await pending).type, 'complete');
    assert.deepEqual(f.db.prepare("SELECT metadata FROM messages WHERE content = '并发写入'").all().map(row => row.metadata), [metadata]);
  });
});

test('read-before-write transaction waits for the worker batch and commits without locked', async t => {
  const f = fixture(t);
  f.add(1);
  const { control } = controlledWorker(t, 'locked-write');
  const pending = run(f.controller());
  await waitFor(() => Atomics.load(control, 0) === 1, 'worker 已拿写锁');
  let observed;
  const write = f.store.transaction(() => {
    observed = f.row(1).metadata;
    f.store.msg.insert.run('dm-test', 'user', '事务并发写入', new Date(NOW).toISOString(), '{}');
  });
  Atomics.store(control, 2, 1);
  Atomics.notify(control, 2);
  assert.doesNotThrow(write);
  assert.notEqual(observed, ORIGINAL, 'transaction reads after worker commits');
  assert.equal((await pending).type, 'complete');
  assert.equal(f.db.prepare("SELECT count(*) AS n FROM messages WHERE content = '事务并发写入'").get().n, 1);
});

test('stop halfway then restart resumes persisted cursor and does not rewrite already committed rows', async t => {
  const f = fixture(t);
  for (let id = 1; id <= 6; id++) f.add(id);
  f.db.exec(`CREATE TABLE retention_writes(id INTEGER);
    CREATE TRIGGER count_retention_writes AFTER UPDATE OF metadata ON messages
    BEGIN INSERT INTO retention_writes VALUES(new.id); END`);
  const first = f.controller();
  const { control, restore } = controlledWorker(t, 'checkpoint');
  const pending = run(first);
  await waitFor(() => Atomics.load(control, 0) === 1, '第一批已提交，worker 暂停');
  assert.equal(new MessageRetentionStore(f.db).progress().lastId, 2, 'cursor is durable before worker exits');
  first.stop();
  await pending;
  restore();
  assert.equal((await run(f.controller())).changed, 4);
  assert.equal(new MessageRetentionStore(f.db).progress().lastId, 6);
  assert.deepEqual(f.db.prepare('SELECT id FROM retention_writes ORDER BY id').all().map(row => row.id), [1, 2, 3, 4, 5, 6]);
});

test('terminate in uncommitted batch rolls back both rows and progress, then next worker completes it', async t => {
  const f = fixture(t);
  f.add(1); f.add(2);
  const first = f.controller();
  const { control, restore } = controlledWorker(t, 'hold');
  const pending = run(first);
  await waitFor(() => Atomics.load(control, 0) === 1, 'worker 在未提交事务内');
  assert.equal(f.row(1).metadata, ORIGINAL);
  first.stop();
  await pending;
  restore();
  assert.equal(new MessageRetentionStore(f.db).progress().lastId, 0);
  assert.equal(f.row(1).metadata, ORIGINAL);
  assert.equal((await run(f.controller())).changed, 2);
});

test('store.close returns before termination but can be awaited until real worker releases its database', async t => {
  const f = fixture(t);
  f.add(1);
  const owner = open(f.dbPath);
  let closed;
  t.after(() => closed || owner.close());
  const { control } = controlledWorker(t, 'hold');
  const pending = run(owner.maintenance);
  await waitFor(() => Atomics.load(control, 0) === 1, 'store 的 worker 持有未提交事务');
  closed = owner.close();
  assert.equal(typeof closed.then, 'function');
  await closed;
  assert.equal((await pending).type, 'stopped');
  assert.equal(f.row(1).metadata, ORIGINAL);
  assert.doesNotThrow(() => f.db.exec('BEGIN IMMEDIATE; ROLLBACK'));
});

for (const mode of ['throw', 'crash']) {
  test(`${mode} in transaction rolls back, logs no payload, and later run succeeds`, async t => {
    const f = fixture(t);
    f.add(1);
    const { restore } = controlledWorker(t, mode);
    assert.equal((await run(f.controller())).type, 'failed');
    restore();
    assert.equal(f.row(1).metadata, ORIGINAL);
    assert.equal(new MessageRetentionStore(f.db).progress().lastId, 0);
    assert.equal(f.logs.length, 1);
    assert.doesNotMatch(f.logs[0].text, /private正文|\/path|中文 空格/);
    assert.equal((await run(f.controller())).changed, 1);
  });
}

test('invalid worker reply does not advance progress and is not logged as success', async t => {
  const f = fixture(t);
  f.add(1);
  const { restore } = controlledWorker(t, 'unknown');
  assert.equal((await run(f.controller())).type, 'failed');
  restore();
  assert.equal(f.db.prepare("SELECT name FROM sqlite_master WHERE name='message_retention_progress'").get(), undefined);
  assert.equal(f.row(1).metadata, ORIGINAL);
  assert.equal(f.logs.length, 1);
  assert.equal(f.logs[0].level, 'warn');
  assert.doesNotMatch(f.logs[0].text, /private正文|\/path/);
});

test('bad final reply keeps exactly the last committed batch, without advancing or rewinding', async t => {
  const f = fixture(t);
  for (let id = 1; id <= 4; id++) f.add(id);
  const { restore } = controlledWorker(t, 'committed-unknown');
  assert.equal((await run(f.controller())).type, 'failed');
  restore();
  assert.equal(new MessageRetentionStore(f.db).progress().lastId, 2);
  assert.notEqual(f.row(1).metadata, ORIGINAL);
  assert.equal(f.row(3).metadata, ORIGINAL);
  assert.equal((await run(f.controller())).changed, 2);
  assert.equal(new MessageRetentionStore(f.db).progress().lastId, 4);
});

test('busy timeout logs one fixed failure, preserves data and resumes next time', { timeout: 15000 }, async t => {
  const f = fixture(t);
  f.add(1);
  f.db.exec('BEGIN IMMEDIATE');
  const result = await run(f.controller());
  f.db.exec('ROLLBACK');
  assert.equal(result.type, 'failed');
  assert.equal(f.row(1).metadata, ORIGINAL);
  assert.equal(f.logs.length, 1);
  assert.match(f.logs[0].text, /等锁等满/);
  assert.equal((await run(f.controller())).changed, 1);
});

test('same production scan SQL seeks by primary key and visits only N rows at 1k, 10k and 100k history', t => {
  const f = fixture(t);
  new MessageRetentionStore(f.db);
  const plan = f.db.prepare(`EXPLAIN QUERY PLAN ${SCAN_SQL}`).all(0, BATCH_SIZE).map(row => row.detail).join('\n');
  assert.match(plan, /SEARCH m USING INTEGER PRIMARY KEY \(rowid>\?\)/);
  assert.match(plan, /message_retention_import_message \(message_id=\?\)/);
  console.log(plan);
  f.db.exec('ALTER TABLE messages RENAME TO retention_history');
  let visits = 0;
  f.db.function('visit_row', id => { visits += 1; return id > 0 ? 1 : 0; });
  f.db.exec('CREATE VIEW messages AS SELECT * FROM retention_history WHERE visit_row(id)');
  for (const size of [1000, 10000, 100000]) {
    f.db.exec('DELETE FROM retention_history');
    f.db.prepare(`WITH RECURSIVE n(id) AS (VALUES(1) UNION ALL SELECT id+1 FROM n WHERE id < ?)
      INSERT INTO retention_history(id, channel, role, content, ts, metadata)
      SELECT id, 'dm-test', 'assistant', '', CASE WHEN id % 100 = 0 THEN ? ELSE ? END, '{}' FROM n`)
      .run(size, OLD, new Date(NOW).toISOString());
    visits = 0;
    const rows = f.db.prepare(SCAN_SQL).all(size - 100, BATCH_SIZE);
    assert.equal(rows.length, BATCH_SIZE);
    assert.equal(visits, BATCH_SIZE, `physical row visits with history=${size}`);
    console.log(`历史 ${size} 行，N=${BATCH_SIZE}，实际检查 ${visits} 行`);
  }
});
