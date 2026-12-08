'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');
const { spawnSync } = require('node:child_process');
const { temporaryRoot } = require('./server-cli-fixture.cjs');
const { dailyBackupName } = require('../src/lib/db-backup');
const RetractBackupQueue = require('../src/lib/retract-backup-queue');
const wipeBackups = require('../src/lib/retract-backup-wipe');

const start = '2026-01-01T00:00:00.000Z';
const end = '2026-01-01T01:00:00.000Z';
const manifest = id => ({ messageIds: [id], startedAt: start, endedAt: end });

function fixture(t) {
  const { root } = temporaryRoot(t);
  const dbPath = path.join(root, 'store.db');
  const file = dailyBackupName(dbPath, new Date(start));
  const db = new DatabaseSync(file);
  db.exec('CREATE TABLE messages (id INTEGER PRIMARY KEY, channel TEXT, ts TEXT, content TEXT)');
  const insert = db.prepare('INSERT INTO messages VALUES (?, ?, ?, ?)');
  insert.run(1, 'dm-a', start, 'first-secret');
  insert.run(2, 'dm-b', start, 'second-secret');
  db.close();
  const warnings = [];
  const queue = new RetractBackupQueue(dbPath, (stage, error) => warnings.push({ stage, code: error.code }));
  t.after(async () => { await queue.idle(); });
  return { root, dbPath, file, queue, warnings, pending: path.join(root, 'retract-backup-pending.json') };
}

function contents(file) {
  const db = new DatabaseSync(file, { readOnly: true });
  try { return db.prepare('SELECT content FROM messages ORDER BY id').all().map(row => row.content); }
  finally { db.close(); }
}

test('serial jobs are persisted without text and both are removed from the backup', async t => {
  const c = fixture(t);
  c.queue.enqueue('a', manifest(1));
  c.queue.enqueue('b', manifest(2));
  const pending = JSON.parse(fs.readFileSync(c.pending, 'utf8'));
  assert.deepEqual(pending, [{ windowId: 'a', ...manifest(1) }, { windowId: 'b', ...manifest(2) }]);
  assert.doesNotMatch(JSON.stringify(pending), /secret/);
  await c.queue.idle();
  assert.deepEqual(contents(c.file), []);
  assert.deepEqual(JSON.parse(fs.readFileSync(c.pending, 'utf8')), []);
  assert.deepEqual(c.warnings, []);
});

test('pending list remains private after adding and removing an item', { skip: process.platform === 'win32' }, async t => {
  const c = fixture(t);
  c.queue.enqueue('a', manifest(1));
  assert.equal(fs.statSync(c.pending).mode & 0o777, 0o600);
  await c.queue.idle();
  assert.deepEqual(JSON.parse(fs.readFileSync(c.pending, 'utf8')), []);
  assert.equal(fs.statSync(c.pending).mode & 0o777, 0o600);
});

test('backup wipe executes no quick_check', t => {
  const c = fixture(t);
  const statements = [];
  for (const method of ['exec', 'prepare']) {
    const original = DatabaseSync.prototype[method];
    t.mock.method(DatabaseSync.prototype, method, function (sql, ...args) {
      statements.push(sql);
      return original.call(this, sql, ...args);
    });
  }
  assert.deepEqual(wipeBackups(c.dbPath, { windowId: 'a', ...manifest(1) }), []);
  assert.ok(statements.some(sql => /secure_delete/i.test(sql)));
  assert.ok(statements.some(sql => /^DELETE FROM messages/i.test(sql)));
  assert.doesNotMatch(statements.join('\n'), /quick_check/i);
  assert.deepEqual(contents(c.file), ['second-secret']);
});

test('waiting for idle keeps a standalone process alive until all queued jobs finish', t => {
  const c = fixture(t);
  const script = `
    const threads = require('node:worker_threads');
    const Worker = threads.Worker;
    const gate = new SharedArrayBuffer(8);
    const state = new Int32Array(gate);
    let first = true;
    threads.Worker = class extends Worker {
      constructor(file, options) {
        if (!first) return super(file, options);
        first = false;
        const preload = ${JSON.stringify(require.resolve('./fixtures/retract-hold-worker.cjs'))};
        super(\`require(\${JSON.stringify(preload)}); require(\${JSON.stringify(file)});\`,
          { ...options, workerData: { ...options.workerData, gate }, eval: true });
      }
    };
    const Queue = require(process.argv[1]);
    threads.Worker = Worker;
    const queue = new Queue(process.argv[2], () => {});
    const manifest = id => ({ messageIds: [id], startedAt: ${JSON.stringify(start)}, endedAt: ${JSON.stringify(end)} });
    queue.enqueue('a', manifest(1));
    queue.enqueue('b', manifest(2));
    queue.idle().then(() => process.stdout.write('idle resolved'));
    setImmediate(() => { Atomics.store(state, 1, 1); Atomics.notify(state, 1); });
  `;
  const child = spawnSync(process.execPath, ['-e', script, require.resolve('../src/lib/retract-backup-queue'), c.dbPath],
    { encoding: 'utf8', timeout: 30000 });
  assert.equal(child.status, 0, child.stderr);
  assert.equal(child.stdout, 'idle resolved');
  assert.deepEqual(contents(c.file), []);
  assert.deepEqual(JSON.parse(fs.readFileSync(c.pending, 'utf8')), []);
});

test('startup resumes a persisted job even after it was already applied once', async t => {
  const c = fixture(t);
  c.queue.enqueue('a', manifest(1));
  const pending = fs.readFileSync(c.pending);
  await c.queue.idle();
  assert.deepEqual(contents(c.file), ['second-secret']);
  fs.writeFileSync(c.pending, pending);
  const resumed = new RetractBackupQueue(c.dbPath, (stage, error) => c.warnings.push({ stage, code: error.code }));
  await resumed.idle();
  assert.deepEqual(contents(c.file), ['second-secret']);
  assert.deepEqual(JSON.parse(fs.readFileSync(c.pending, 'utf8')), []);
  assert.deepEqual(c.warnings, []);
});

for (const invalid of ['{private', '{"items":[]}']) test('invalid pending list is retained and all daily backups are removed', async t => {
  const c = fixture(t);
  fs.writeFileSync(c.pending, invalid);
  const resumed = new RetractBackupQueue(c.dbPath, (stage, error) => c.warnings.push({ stage, code: error.code }));
  await resumed.idle();
  assert.equal(fs.existsSync(c.file), false);
  const archive = fs.readdirSync(c.root).find(name => name.startsWith('retract-backup-pending.json.corrupt-'));
  assert.ok(archive);
  assert.equal(fs.readFileSync(path.join(c.root, archive), 'utf8'), invalid);
  assert.deepEqual(c.warnings.map(item => item.stage), ['backup-list-corrupt']);
});

test('startup clears an old job when its daily backup was already pruned', async t => {
  const c = fixture(t);
  fs.unlinkSync(c.file);
  fs.writeFileSync(c.pending, JSON.stringify([{ windowId: 'a', ...manifest(1) }]));
  const resumed = new RetractBackupQueue(c.dbPath, (stage, error) => c.warnings.push({ stage, code: error.code }));
  await resumed.idle();
  assert.deepEqual(JSON.parse(fs.readFileSync(c.pending, 'utf8')), []);
  assert.deepEqual(c.warnings, [{ stage: 'backup', code: 'NO_BACKUPS' }]);
});

test('a damaged daily backup is deleted and its failure reported without paths or text', async t => {
  const c = fixture(t);
  fs.writeFileSync(c.file, 'damaged-private');
  c.queue.enqueue('a', manifest(1));
  await c.queue.idle();
  assert.equal(fs.existsSync(c.file), false);
  assert.equal(c.warnings.length, 1);
  assert.equal(c.warnings[0].stage, 'backup');
  assert.doesNotMatch(JSON.stringify(c.warnings), /damaged|private|store\.db/);
  assert.deepEqual(JSON.parse(fs.readFileSync(c.pending, 'utf8')), []);
});
