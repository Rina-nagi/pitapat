'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const threads = require('node:worker_threads');
const gate = new SharedArrayBuffer(8);
const state = new Int32Array(gate);
const Worker = threads.Worker;
threads.Worker = class extends Worker {
  constructor(file, options) {
    const preload = require.resolve('./fixtures/retract-hold-worker.cjs');
    super(`require(${JSON.stringify(preload)}); require(${JSON.stringify(file)});`,
      { ...options, workerData: { ...options.workerData, gate }, eval: true });
  }
};
const RetractTraces = require('../src/lib/retract-traces');
threads.Worker = Worker;
const { boot, normalizeAgent, EventEmitter, PassThrough, flushEventLoop } = require('./routes-helpers.cjs');
const { temporaryRoot } = require('./server-cli-fixture.cjs');
const { dailyBackupName, runDailyBackup } = require('../src/lib/db-backup');
const { DatabaseSync } = require('node:sqlite');

for (const failList of [false, true]) test(`real retract returns while the worker is held, list write ${failList ? 'fails' : 'succeeds'}`, async t => {
  Atomics.store(state, 0, 0);
  Atomics.store(state, 1, 0);
  let traces;
  t.after(async () => { Atomics.store(state, 1, 1); Atomics.notify(state, 1); await traces?.idle(); });
  const { root } = temporaryRoot(t);
  const raw = [{ id: 'local', transport: 'local', runner: 'pi', workDir: root,
    pi: { provider: 'fixture', model: 'fixture', sessionDir: path.join(root, 'sessions'), extensions: [], args: [] } }];
  const clean = RetractTraces.prototype.clean;
  t.mock.method(RetractTraces.prototype, 'clean', function (...args) { traces = this; return clean.apply(this, args); });
  const { call, ctx, dir } = await boot(t, raw.map(normalizeAgent), {}, raw);
  ctx.conversationArchive.ready = true;
  const proc = new EventEmitter();
  proc.stdout = new PassThrough(); proc.stderr = new PassThrough(); proc.stdin = new PassThrough(); proc.kill = () => true;
  ctx.manager.deps.spawn = () => proc;
  assert.equal((await call('POST', '/api/agent/local/chat', { message: 'worker-held-secret' })).status, 200);
  const session = path.join(root, 'session.jsonl');
  fs.writeFileSync(session, `${JSON.stringify({ type: 'session', id: 'worker-held-session' })}\n`);
  proc.stdout.write(`${JSON.stringify({ type: 'response', command: 'get_state', success: true,
    data: { sessionId: 'worker-held-session', sessionFile: session, isStreaming: false } })}\n`);
  await flushEventLoop();
  const target = ctx.store.msg.all.all('dm-local').find(row => row.content === 'worker-held-secret');
  const dbPath = path.join(dir, 'test.db');
  const backup = dailyBackupName(dbPath, new Date('2026-01-01T00:00:00Z'));
  ctx.store.db.prepare('VACUUM INTO ?').run(backup);
  const write = fs.writeFileSync;
  t.after(() => { fs.writeFileSync = write; });
  if (failList) fs.writeFileSync = function (file, ...args) {
    if (String(file).includes('.retract-backup-pending.json.')) throw Object.assign(new Error('private'), { code: 'ENOSPC' });
    return write.call(this, file, ...args);
  };
  const request = call('POST', '/api/agent/local/rounds/retract', { messageId: target.id });
  const runtime = ctx.manager.runtime('local');
  for (let n = 0; n < 100 && !runtime.retractionActive(); n++) await new Promise(resolve => setTimeout(resolve, 5));
  assert.equal(runtime.retractionActive(), true);
  proc.emit('close', 0);
  const response = await request;
  assert.equal(response.status, 200);
  await Atomics.waitAsync(state, 0, 0, 20000).value;
  assert.equal(Atomics.load(state, 0), 1, 'backup worker did not reach the held operation');
  assert.equal(Atomics.load(state, 1), 0);
  assert.equal((await call('GET', '/api/agent/local/rounds?from=1')).status, 200);
  const before = new DatabaseSync(backup, { readOnly: true });
  assert.equal(before.prepare('SELECT count(*) AS n FROM messages WHERE content = ?').get('worker-held-secret').n, 1);
  before.close();
  const pending = path.join(dir, 'retract-backup-pending.json');
  if (failList) {
    assert.equal(fs.existsSync(pending), false);
    assert.equal(ctx.logbook.query({ limit: 2000 }).entries.some(entry => entry.text.includes('backup-list-write') && entry.text.includes('ENOSPC')), true);
  } else assert.equal(JSON.parse(fs.readFileSync(pending, 'utf8')).length, 1);
  fs.writeFileSync = write;
  Atomics.store(state, 1, 1);
  Atomics.notify(state, 1);
  await traces.idle();
  const after = new DatabaseSync(backup, { readOnly: true });
  assert.equal(after.prepare('SELECT count(*) AS n FROM messages WHERE content = ?').get('worker-held-secret').n, 0);
  after.close();
});

test('startup backup pruning meets a held recovery worker without waiting', async t => {
  Atomics.store(state, 0, 0);
  Atomics.store(state, 1, 0);
  let traces;
  t.after(async () => { Atomics.store(state, 1, 1); Atomics.notify(state, 1); await traces?.idle(); });
  const { root } = temporaryRoot(t);
  const dbPath = path.join(root, 'store.db');
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  db.exec("CREATE TABLE messages (id INTEGER PRIMARY KEY, channel TEXT, ts TEXT, content TEXT); INSERT INTO messages VALUES (1, 'dm-a', '2026-01-01T00:00:00.000Z', 'recovery-secret')");
  for (const day of [1, 2, 3]) {
    const backup = dailyBackupName(dbPath, new Date(`2026-01-0${day}T00:00:00.000Z`));
    db.prepare('VACUUM INTO ?').run(backup);
  }
  const oldest = dailyBackupName(dbPath, new Date('2026-01-01T00:00:00.000Z'));
  const pending = path.join(root, 'retract-backup-pending.json');
  fs.writeFileSync(pending, JSON.stringify([{ windowId: 'a', messageIds: [1],
    startedAt: '2026-01-01T00:00:00.000Z', endedAt: '2026-01-01T01:00:00.000Z' }]));
  traces = new RetractTraces({ dbPath, say: () => {} });
  await Atomics.waitAsync(state, 0, 0, 20000).value;
  assert.equal(Atomics.load(state, 0), 1, 'recovery worker did not open the backup');
  const notices = [];
  const result = runDailyBackup({ db, dbPath, now: new Date('2026-01-04T00:00:00.000Z'),
    say: (level, text) => notices.push({ level, text }) });
  if (process.platform === 'win32') {
    assert.equal(result.pruned, false, 'Windows must report that the open backup could not be pruned');
    assert.equal(fs.existsSync(oldest), true);
    assert.ok(notices.some(entry => entry.level === 'warn' && /每日备份删旧的没删掉/.test(entry.text)));
  } else {
    assert.ok(result.created);
    assert.equal(fs.existsSync(oldest), false);
  }
  assert.equal(Atomics.load(state, 1), 0);
  Atomics.store(state, 1, 1);
  Atomics.notify(state, 1);
  await traces.idle();
  assert.deepEqual(JSON.parse(fs.readFileSync(pending, 'utf8')), []);
  if (process.platform === 'win32') {
    const read = new DatabaseSync(oldest, { readOnly: true });
    assert.equal(read.prepare('SELECT count(*) AS n FROM messages').get().n, 0);
    read.close();
    const retry = runDailyBackup({ db, dbPath, now: new Date('2026-01-05T00:00:00.000Z') });
    assert.ok(retry.created);
    assert.equal(fs.existsSync(oldest), false);
  }
});
