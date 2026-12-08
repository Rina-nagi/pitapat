'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { EventEmitter } = require('node:events');
const threads = require('node:worker_threads');
const workers = [];
let failStart = false;
const Worker = threads.Worker;
threads.Worker = class extends EventEmitter {
  constructor(file, options) {
    super();
    if (failStart) throw Object.assign(new Error('private path'), { code: 'EAGAIN' });
    this.options = options;
    workers.push(this);
  }
  unref() {}
};
const RetractBackupQueue = require('../src/lib/retract-backup-queue');
const RetractTraces = require('../src/lib/retract-traces');
threads.Worker = Worker;
const { temporaryRoot } = require('./server-cli-fixture.cjs');
const { DatabaseSync } = require('node:sqlite');
const { dailyBackupName } = require('../src/lib/db-backup');

const manifest = id => ({ messageIds: [id], startedAt: '2026-01-01T00:00:00.000Z', endedAt: '2026-01-01T01:00:00.000Z' });

function fixture(t) {
  workers.length = 0;
  failStart = false;
  const { root } = temporaryRoot(t);
  const dbPath = path.join(root, 'store.db');
  const pending = path.join(root, 'retract-backup-pending.json');
  const warnings = [];
  const queue = new RetractBackupQueue(dbPath, (stage, error) => warnings.push({ stage, code: error.code }));
  return { root, dbPath, pending, queue, warnings };
}

function complete(worker) {
  worker.emit('message', []);
  worker.emit('exit', 0);
}

test('one worker at a time, a crash keeps its item and the next enqueue retries it first', async t => {
  const c = fixture(t);
  c.queue.enqueue('a', manifest(1));
  c.queue.enqueue('b', manifest(2));
  assert.equal(workers.length, 1);
  assert.equal(workers[0].options.workerData.item.windowId, 'a');
  workers[0].emit('error', Object.assign(new Error('private'), { code: 'EIO' }));
  workers[0].emit('exit', 1);
  await c.queue.idle();
  assert.equal(JSON.parse(fs.readFileSync(c.pending, 'utf8')).length, 2);
  assert.deepEqual(c.warnings, [{ stage: 'backup-worker-crash', code: 'EIO' }]);
  c.queue.enqueue('c', manifest(3));
  assert.equal(workers.length, 2);
  assert.equal(workers[1].options.workerData.item.windowId, 'a');
  complete(workers[1]);
  assert.equal(workers[2].options.workerData.item.windowId, 'b');
  complete(workers[2]);
  assert.equal(workers[3].options.workerData.item.windowId, 'c');
  complete(workers[3]);
  await c.queue.idle();
  assert.deepEqual(JSON.parse(fs.readFileSync(c.pending, 'utf8')), []);
});

test('an unrecognizable worker result retains the item', async t => {
  const c = fixture(t);
  c.queue.enqueue('a', manifest(1));
  workers[0].emit('message', { private: 'bad' });
  workers[0].emit('exit', 0);
  await c.queue.idle();
  assert.equal(JSON.parse(fs.readFileSync(c.pending, 'utf8')).length, 1);
  assert.deepEqual(c.warnings, [{ stage: 'backup-worker-crash', code: 'INVALID_RESULT' }]);
});

test('failed whole-file deletion is logged without private data and other traces are still cleaned', async t => {
  const c = fixture(t);
  const file = dailyBackupName(c.dbPath, new Date('2026-01-01T00:00:00.000Z'));
  fs.writeFileSync(file, 'damaged-secret');
  const notices = [];
  let logCleaned = false;
  const traces = new RetractTraces({ dbPath: c.dbPath, manager: {}, store: { db: { prepare: () => ({ get: () => ({ busy: 0 }) }) } },
    logbook: { removeRetracted: () => { logCleaned = true; } }, say: (level, text) => notices.push(text) });
  const unlink = fs.unlinkSync;
  failStart = true;
  fs.unlinkSync = function (target, ...args) {
    if (target === file) throw Object.assign(new Error('damaged-secret private path'), { code: 'EACCES' });
    return unlink.call(this, target, ...args);
  };
  try { traces.clean('a', { runner: 'claude' }, manifest(1)); }
  finally { fs.unlinkSync = unlink; }
  await traces.idle();
  assert.equal(fs.readFileSync(file, 'utf8'), 'damaged-secret');
  assert.equal(logCleaned, true);
  assert.equal(notices.length, 2);
  assert.match(notices[1], /backup.*EACCES.*count=1/);
  assert.doesNotMatch(notices.join(' '), /damaged-secret|private path/);
});

test('a pending-list write failure still queues the job behind the running worker', async t => {
  const c = fixture(t);
  const file = dailyBackupName(c.dbPath, new Date('2026-01-01T00:00:00.000Z'));
  const db = new DatabaseSync(file);
  db.exec("CREATE TABLE messages (id INTEGER PRIMARY KEY, channel TEXT, ts TEXT, content TEXT); INSERT INTO messages VALUES (1, 'dm-a', '2026-01-01T00:00:00.000Z', 'secret'), (2, 'dm-b', '2026-01-01T00:00:00.000Z', 'secret')");
  db.close();
  c.queue.enqueue('a', manifest(1));
  const write = fs.writeFileSync;
  fs.writeFileSync = function (target, ...args) {
    if (String(target).includes('.retract-backup-pending.json.')) throw Object.assign(new Error('private'), { code: 'ENOSPC' });
    return write.call(this, target, ...args);
  };
  try {
    c.queue.enqueue('b', manifest(2));
    assert.equal(workers.length, 1);
    assert.equal(JSON.parse(fs.readFileSync(c.pending, 'utf8')).length, 1);
    for (let index = 0; index < 2; index++) {
      const warnings = require('../src/lib/retract-backup-wipe')(c.dbPath, workers[index].options.workerData.item);
      workers[index].emit('message', warnings);
      workers[index].emit('exit', 0);
    }
  } finally { fs.writeFileSync = write; }
  await c.queue.idle();
  const read = new DatabaseSync(file, { readOnly: true });
  assert.equal(read.prepare('SELECT count(*) AS n FROM messages').get().n, 0);
  read.close();
  assert.deepEqual(c.warnings, [{ stage: 'backup-list-write', code: 'ENOSPC' }, { stage: 'backup-list-write', code: 'ENOSPC' }]);
});

test('list write and worker startup both fail: logs both and wipes synchronously', async t => {
  const c = fixture(t);
  const file = dailyBackupName(c.dbPath, new Date('2026-01-01T00:00:00.000Z'));
  const db = new DatabaseSync(file);
  db.exec("CREATE TABLE messages (id INTEGER PRIMARY KEY, channel TEXT, ts TEXT, content TEXT); INSERT INTO messages VALUES (1, 'dm-a', '2026-01-01T00:00:00.000Z', 'secret')");
  db.close();
  const write = fs.writeFileSync;
  failStart = true;
  fs.writeFileSync = function (target, ...args) {
    if (String(target).includes('.retract-backup-pending.json.')) throw Object.assign(new Error('private'), { code: 'ENOSPC' });
    return write.call(this, target, ...args);
  };
  try { c.queue.enqueue('a', manifest(1)); }
  finally { fs.writeFileSync = write; }
  const read = new DatabaseSync(file, { readOnly: true });
  assert.equal(read.prepare('SELECT count(*) AS n FROM messages').get().n, 0);
  read.close();
  assert.deepEqual(c.warnings, [{ stage: 'backup-list-write', code: 'ENOSPC' }, { stage: 'backup-worker-start', code: 'EAGAIN' }]);
});

test('an unreadable backup directory reports one failure and clears the job', async t => {
  const c = fixture(t);
  failStart = true;
  const readdir = fs.readdirSync;
  fs.readdirSync = function (target, ...args) {
    if (target === c.root) throw Object.assign(new Error('private directory'), { code: 'EACCES' });
    return readdir.call(this, target, ...args);
  };
  try { c.queue.enqueue('a', manifest(1)); }
  finally { fs.readdirSync = readdir; }
  assert.deepEqual(c.warnings, [{ stage: 'backup-worker-start', code: 'EAGAIN' }, { stage: 'backup', code: 'EACCES' }]);
  assert.deepEqual(JSON.parse(fs.readFileSync(c.pending, 'utf8')), []);
});

test('worker startup failure runs the same deletion on the main thread', async t => {
  const c = fixture(t);
  const file = dailyBackupName(c.dbPath, new Date('2026-01-01T00:00:00.000Z'));
  const db = new DatabaseSync(file);
  db.exec("CREATE TABLE messages (id INTEGER PRIMARY KEY, channel TEXT, ts TEXT, content TEXT); INSERT INTO messages VALUES (1, 'dm-a', '2026-01-01T00:00:00.000Z', 'secret')");
  db.close();
  failStart = true;
  c.queue.enqueue('a', manifest(1));
  await c.queue.idle();
  const read = new DatabaseSync(file, { readOnly: true });
  assert.equal(read.prepare('SELECT count(*) AS n FROM messages').get().n, 0);
  read.close();
  assert.deepEqual(c.warnings, [{ stage: 'backup-worker-start', code: 'EAGAIN' }]);
  assert.deepEqual(JSON.parse(fs.readFileSync(c.pending, 'utf8')), []);
});
