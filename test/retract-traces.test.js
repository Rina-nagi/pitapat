'use strict';

const test = require('node:test');
const { piSignal } = require('./fixtures/pi-fixture');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');
const { open } = require('../src/db');
const ConversationRepository = require('../src/lib/ConversationRepository');
const { dailyBackupName, runDailyBackup } = require('../src/lib/db-backup');
const { LogBook, FILE_NAME } = require('../src/lib/logbook');
const { UserReports } = require('../src/lib/user-reports');
const threads = require('node:worker_threads');
const Worker = threads.Worker;
let heldBackupGate;
threads.Worker = class extends Worker {
  constructor(file, options) {
    if (!heldBackupGate) return super(file, options);
    const preload = require.resolve('./fixtures/retract-hold-worker.cjs');
    super(`require(${JSON.stringify(preload)}); require(${JSON.stringify(file)});`,
      { ...options, workerData: { ...options.workerData, gate: heldBackupGate }, eval: true });
  }
};
const RetractTraces = require('../src/lib/retract-traces');
threads.Worker = Worker;
const { temporaryRoot } = require('./server-cli-fixture.cjs');

const at = '2026-11-17T01:02:03.000Z';
const end = '2026-11-17T01:03:03.000Z';

function setup(t) {
  const { root: dir } = temporaryRoot(t);
  const dbPath = path.join(dir, 'store.db');
  const store = open(dbPath);
  const repository = new ConversationRepository(store);
  const logbook = new LogBook(dir);
  const manager = { get: () => null };
  const userReports = new UserReports({ dataDir: dir, manager, mainAgent: {} });
  const warnings = [];
  const traces = new RetractTraces({ manager, store, dbPath, logbook, userReports,
    say: (level, text) => warnings.push({ level, text }) });
  t.after(async () => { await traces.idle(); logbook.close(); store.close(); });
  return { dir, dbPath, store, repository, logbook, userReports, traces, warnings };
}

function backup(store, dbPath, date) {
  const file = dailyBackupName(dbPath, new Date(date));
  store.db.prepare('VACUUM INTO ?').run(file);
  return file;
}

test('撤回擦三份备份、主库和日志，并保留其他窗口与摘要', async t => {
  const c = setup(t);
  const secret = 'PASS-RETRACT-ONLY-850';
  const insert = c.store.db.prepare('INSERT INTO messages (id, channel, role, content, ts) VALUES (?, ?, ?, ?, ?)');
  insert.run(1, 'dm-a', 'user', secret, at);
  insert.run(2, 'dm-b', 'user', 'OTHER', at);
  c.store.db.prepare('INSERT INTO conversation_message_origins (message_id, workspace_id, partition, window_json) VALUES (?, ?, ?, ?)').run(1, 'w', '', '{}');
  c.store.db.prepare('INSERT INTO conversation_archive_imports VALUES (?, ?, ?, ?)').run('', 'w', 1, 1);
  const backups = [14, 15, 16].map(day => backup(c.store, c.dbPath, `2026-11-${day}T01:00:00Z`));
  c.logbook.append({ agent: 'a', kind: 'stderr', text: secret, at });
  c.logbook.append({ agent: 'b', kind: 'stderr', text: 'OTHER', at });
  c.logbook.append({ agent: 'a', kind: 'retract', text: 'summary', at });
  c.repository.deleteMessages('a', [1]);
  c.traces.clean('a', { runner: 'claude' }, { messageIds: [1, 2], startedAt: at, endedAt: end });
  await c.traces.idle();
  for (const file of backups) {
    const db = new DatabaseSync(file, { readOnly: true });
    assert.deepEqual(db.prepare('SELECT id FROM messages').all().map(row => row.id), [2]);
    assert.equal(db.prepare('SELECT count(*) AS n FROM conversation_message_origins').get().n, 0);
    assert.equal(db.prepare('SELECT count(*) AS n FROM conversation_archive_imports').get().n, 0);
    assert.equal(Object.values(db.prepare('PRAGMA quick_check').get())[0], 'ok');
    db.close();
    assert.equal(fs.readFileSync(file).includes(Buffer.from(secret)), false);
  }
  assert.equal(fs.readFileSync(c.dbPath).includes(Buffer.from(secret)), false);
  assert.equal(fs.readFileSync(`${c.dbPath}-wal`).includes(Buffer.from(secret)), false);
  assert.equal(fs.statSync(`${c.dbPath}-wal`).size, 0);
  assert.equal(fs.readFileSync(path.join(c.dir, FILE_NAME), 'utf8').includes(secret), false);
  assert.deepEqual(c.logbook.query().entries.map(entry => entry.text), ['（这一轮已撤回）', 'OTHER', 'summary']);
  c.logbook.append({ text: 'after' });
  assert.deepEqual(c.logbook.query().entries.map(entry => entry.seq), [1, 2, 3, 4]);
  assert.deepEqual(c.warnings, []);
});

test('四类带字日志只换正文，文件和内存的其它字段不变', async t => {
  const c = setup(t);
  const original = ['refusal', 'failure', 'unrecognized', 'stderr'].map((kind, index) =>
    c.logbook.append({ agent: 'a', kind, level: 'warn', text: `PASSWORD-LOG-${index}-850`, at }));
  const other = c.logbook.append({ agent: 'b', kind: 'stderr', text: 'other-window-password', at });
  c.traces.clean('a', { runner: 'claude' }, { messageIds: [], startedAt: at, endedAt: end });
  const expected = [...original.map(entry => ({ ...entry, text: '（这一轮已撤回）' })), other];
  const fileEntries = fs.readFileSync(path.join(c.dir, FILE_NAME), 'utf8').trim().split('\n').map(JSON.parse);
  assert.deepEqual(fileEntries, expected);
  assert.deepEqual(c.logbook._tail, expected);
  assert.equal(JSON.stringify(c.logbook._tail).includes('PASSWORD-LOG-'), false);
});

test('同编号但备份里的时间不符时不删', async t => {
  const c = setup(t);
  c.store.db.prepare('INSERT INTO messages (id, channel, role, content, ts) VALUES (?, ?, ?, ?, ?)')
    .run(1, 'dm-a', 'user', 'old', '2026-01-01T00:00:00.000Z');
  const file = backup(c.store, c.dbPath, '2026-11-16T01:00:00Z');
  c.traces.clean('a', { runner: 'claude' }, { messageIds: [1], startedAt: at, endedAt: end });
  await c.traces.idle();
  const db = new DatabaseSync(file, { readOnly: true });
  assert.equal(db.prepare('SELECT content FROM messages WHERE id = 1').get().content, 'old');
  db.close();
});

test('半截和损坏的每日备份被清理，非每日备份不动', async t => {
  const c = setup(t);
  const file = dailyBackupName(c.dbPath, new Date('2026-11-15T01:00:00Z'));
  const partial = dailyBackupName(c.dbPath, new Date('2026-11-16T01:00:00Z')) + '.partial';
  const old = `${c.dbPath}.before-two-kinds`;
  for (const target of [file, partial, `${partial}-journal`, old]) fs.writeFileSync(target, 'trace');
  c.traces.clean('a', { runner: 'claude' }, { messageIds: [1], startedAt: at, endedAt: end });
  await c.traces.idle();
  for (const target of [file, partial, `${partial}-journal`]) assert.equal(fs.existsSync(target), false);
  assert.equal(fs.readFileSync(old, 'utf8'), 'trace');
  assert.equal(c.warnings.length, 1);
  assert.match(c.warnings[0].text, /backup/);
  assert.equal(c.warnings[0].text.includes('trace'), false);
});

test('被读者挡住 checkpoint 时记录失败，其他清理仍完成', async t => {
  const c = setup(t);
  c.store.db.exec('CREATE TABLE pin (value TEXT)');
  c.store.db.prepare('INSERT INTO pin VALUES (?)').run('before');
  const reader = new DatabaseSync(c.dbPath);
  reader.exec('BEGIN');
  reader.prepare('SELECT * FROM pin').all();
  c.store.db.prepare('INSERT INTO pin VALUES (?)').run('after');
  c.logbook.append({ agent: 'a', kind: 'stderr', text: 'pin-secret', at });
  try {
    c.traces.clean('a', { runner: 'claude' }, { messageIds: [1], startedAt: at, endedAt: end });
    assert.equal(c.warnings.length, 1);
    assert.match(c.warnings[0].text, /wal.*BUSY/);
    assert.equal(c.logbook.query().entries[0].text, '（这一轮已撤回）');
  } finally { reader.exec('ROLLBACK'); reader.close(); }
});

test('通知和报告按窗口及时段从文件和内存删除', async t => {
  const c = setup(t);
  c.userReports.state.reports = [
    { id: 'r1', state: 'handled', windowId: 'a', createdAt: at },
    { id: 'r2', state: 'handled', windowId: 'a', createdAt: '2026-01-01T00:00:00Z' },
  ];
  c.userReports.state.notifications = [
    { id: 'n1', kind: 'approval', windowId: 'a', createdAt: at, body: 'report-secret' },
    { id: 'n2', kind: 'approval', windowId: 'b', createdAt: at, body: 'other' },
  ];
  c.userReports._write();
  c.traces.clean('a', { runner: 'claude' }, { messageIds: [], startedAt: at, endedAt: end });
  const saved = JSON.parse(fs.readFileSync(c.userReports.file, 'utf8'));
  assert.deepEqual(saved, c.userReports.state);
  assert.deepEqual(saved.reports.map(item => item.id), ['r2']);
  assert.deepEqual(saved.notifications.map(item => item.id), ['n2']);
  assert.equal(fs.readFileSync(c.userReports.file, 'utf8').includes('report-secret'), false);
});

test('旧审批被本轮改写则留记录擦正文，旧正文和多项提示不改', t => {
  const c = setup(t);
  const old = '2026-01-01T00:00:00.000Z';
  c.userReports.state.notifications = [
    { id: 'changed', kind: 'approval', windowId: 'a', createdAt: old, updatedAt: at, revision: 2, body: '在等你批准：secret-approval' },
    { id: 'unchanged', kind: 'approval', windowId: 'a', createdAt: old, updatedAt: old, revision: 1, body: '在等你批准：old' },
    { id: 'multi', kind: 'approval', windowId: 'a', createdAt: old, updatedAt: at, revision: 2, body: '在等你批准 2 件' },
    { id: 'new', kind: 'approval', windowId: 'a', createdAt: at, updatedAt: at, revision: 1, body: '在等你批准：new' },
  ];
  c.userReports._write();
  c.userReports.removeRetracted('a', at, end);
  const rows = JSON.parse(fs.readFileSync(c.userReports.file, 'utf8')).notifications;
  assert.deepEqual(rows.map(item => item.id), ['changed', 'unchanged', 'multi']);
  assert.equal(rows[0].body, '在等你批准：一项操作');
  assert.equal(rows[0].revision, 3);
  assert.equal(rows[1].body, '在等你批准：old');
  assert.equal(rows[2].body, '在等你批准 2 件');
  assert.equal(fs.readFileSync(c.userReports.file, 'utf8').includes('secret-approval'), false);
});

test('预写清理标记只删除对应窗口私有目录，Pi 和 Claude 共走原 owner', async t => {
  const c = setup(t);
  for (const [runner, Handoff] of [['pi', require('../src/lib/pi-handoff-prewrite')],
    ['claude', require('../src/lib/claude-handoff-prewrite')]]) {
    const cfg = { id: runner, runner, workDir: c.dir, pi: { sessionDir: path.join(c.dir, 'sessions') } };
    const subject = new Handoff(cfg);
    const otherCfg = { ...cfg, id: `${runner}-other` };
    const other = new Handoff(otherCfg);
    for (const owner of [subject, other]) {
      fs.mkdirSync(owner.privateRoot(owner.cfg), { recursive: true });
      fs.writeFileSync(path.join(owner.privateRoot(owner.cfg), 'fork.jsonl'), 'fork-secret');
    }
    assert.equal(subject.discard('old caller'), false);
    assert.equal(fs.readFileSync(path.join(subject.privateRoot(cfg), 'fork.jsonl'), 'utf8'), 'fork-secret');
    c.traces.manager = { discardHandoffPrewrite: (id, reason, options) => {
      assert.equal(id, runner);
      return subject.discard(reason, options);
    } };
    c.traces.clean(runner, cfg, { messageIds: [], startedAt: at, endedAt: end, prewriteCleanupIncomplete: true });
    assert.equal(fs.existsSync(subject.privateRoot(cfg)), false);
    assert.equal(fs.readFileSync(path.join(other.privateRoot(otherCfg), 'fork.jsonl'), 'utf8'), 'fork-secret');
    other.destroy();
  }
});

test('失败留档只删该窗口起点以后同一对文件', async t => {
  const c = setup(t);
  const { retainPiHandoffFailureRecord } = require('../src/lib/pi-handoff-failure-record');
  const sessions = path.join(c.dir, 'sessions');
  fs.mkdirSync(sessions);
  const source = path.join(sessions, 'source.jsonl');
  fs.writeFileSync(source, 'fork-secret');
  const keep = (windowId, startedAt, name) => retainPiHandoffFailureRecord(fs, sessions, windowId,
    { root: path.join(c.dir, name), startedAt, runner: { currentSessionFile: source } });
  const before = keep('a', '2026-01-01T00:00:00.000Z', 'before');
  const after = keep('a', at, 'after');
  const other = keep('b', at, 'other');
  c.traces.clean('a', { runner: 'pi', pi: { sessionDir: sessions } }, { messageIds: [], startedAt: at, endedAt: end });
  assert.equal(fs.existsSync(after), false);
  assert.equal(fs.existsSync(after.replace(/\.jsonl$/, '.json')), false);
  assert.equal(fs.readFileSync(before, 'utf8'), 'fork-secret');
  assert.equal(fs.readFileSync(other, 'utf8'), 'fork-secret');
});

for (const operation of ['retract', 'regenerate']) test(`真实 HTTP ${operation} 先登记备份擦除，再广播和重发`, async t => {
  heldBackupGate = new SharedArrayBuffer(8);
  const state = new Int32Array(heldBackupGate);
  let traces;
  t.after(async () => {
    Atomics.store(state, 1, 1);
    Atomics.notify(state, 1);
    await traces?.idle();
    heldBackupGate = null;
  });
  const clean = RetractTraces.prototype.clean;
  t.mock.method(RetractTraces.prototype, 'clean', function (...args) { traces = this; return clean.apply(this, args); });
  const { boot, normalizeAgent, EventEmitter, PassThrough, flushEventLoop, openNumberedAgentEvents } = require('./routes-helpers.cjs');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'traces-http-'));
  const raw = [{ id: 'local', transport: 'local', runner: 'pi', workDir: root,
    pi: { provider: 'fixture', model: 'fixture', sessionDir: path.join(root, 'sessions'), extensions: [], args: [] } }];
  const { call, ctx, dir, base } = await boot(t, raw.map(normalizeAgent), {}, raw);
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  ctx.conversationArchive.ready = true;
  const makeProcess = () => {
    const proc = new EventEmitter();
    proc.stdout = new PassThrough(); proc.stderr = new PassThrough(); proc.stdin = new PassThrough(); proc.kill = () => true;
    return proc;
  };
  const proc = makeProcess();
  let first = true, file, cleanAtResend = false;
  ctx.manager.deps.spawn = () => { if (first) { first = false; return proc; } return makeProcess(); };
  const runtime = ctx.manager.runtime('local');
  const secret = `only-round-${operation}-850`;
  assert.equal((await call('POST', '/api/agent/local/chat', { message: secret })).status, 200);
  const session = path.join(root, 'session.jsonl');
  fs.writeFileSync(session, `${JSON.stringify({ type: 'session', id: 'trace-session' })}\n`);
  proc.stdout.write(`${JSON.stringify({ type: 'response', command: 'get_state', success: true,
    data: { sessionId: 'trace-session', sessionFile: session, isStreaming: false } })}\n`);
  await flushEventLoop();
  const target = ctx.store.msg.all.all('dm-local').find(row => row.content === secret);
  ctx.logbook.append({ agent: 'local', kind: 'stderr', text: secret });
  runtime._handleSignal({ type: 'approval', requestId: 'approval-850', tool: 'bash', title: secret,
    input: '{}', source: 'builtin', protocol: { method: 'select', options: ['Allow once', 'Deny'] } });
  const reports = path.join(dir, 'user-reports.json');
  assert.equal(fs.readFileSync(reports, 'utf8').includes(secret), true);
  file = runDailyBackup({ db: ctx.store.db, dbPath: path.join(dir, 'test.db'), now: new Date('2026-11-16T01:00:00Z') }).created;
  assert.ok(file);
  const damaged = dailyBackupName(path.join(dir, 'test.db'), new Date('2026-11-15T01:00:00Z'));
  fs.writeFileSync(damaged, `DAMAGED-${secret}`);
  ctx.conversationArchive.ready = false;
  const refused = await call('POST', `/api/agent/local/rounds/${operation}`, { messageId: target.id });
  assert.equal(refused.status, 409);
  const untouched = new DatabaseSync(file, { readOnly: true });
  assert.equal(untouched.prepare('SELECT count(*) AS n FROM messages WHERE content = ?').get(secret).n, 1);
  untouched.close();
  assert.equal(fs.readFileSync(reports, 'utf8').includes(secret), true);
  ctx.conversationArchive.ready = true;
  const events = await openNumberedAgentEvents(base, 'local');
  t.after(() => events.cancel());
  assert.equal((await events.next()).data.type, 'hello');
  const reader = operation === 'retract' ? new DatabaseSync(path.join(dir, 'test.db')) : null;
  if (reader) { reader.exec('BEGIN'); reader.prepare('SELECT count(*) FROM messages').get(); }
  const http = require('node:http');
  const write = http.ServerResponse.prototype.write;
  const registered = () => JSON.parse(fs.readFileSync(path.join(dir, 'retract-backup-pending.json'), 'utf8'))
    .some(item => item.windowId === 'local' && item.messageIds.includes(target.id));
  let cleanAtBroadcast = false;
  http.ServerResponse.prototype.write = function(chunk, ...args) {
    if (String(chunk).includes('"type":"rounds:removed"')) cleanAtBroadcast = registered();
    return write.call(this, chunk, ...args);
  };
  const insert = ctx.store.msg.insert;
  ctx.store.msg.insert = { run(...args) {
    if (args[1] === 'user' && args[2] === secret) cleanAtResend = registered();
    return insert.run(...args);
  } };
  let result;
  try {
    const request = call('POST', `/api/agent/local/rounds/${operation}`, { messageId: target.id });
    for (let n = 0; n < 100 && !runtime.retractionActive(); n++) await new Promise(resolve => setTimeout(resolve, 5));
    assert.equal(runtime.retractionActive(), true);
    proc.emit('close', 0);
    result = await request;
  } finally {
    http.ServerResponse.prototype.write = write;
    ctx.store.msg.insert = insert;
    if (reader) { reader.exec('ROLLBACK'); reader.close(); }
  }
  assert.equal(result.status, 200, JSON.stringify(result.body));
  Atomics.store(state, 1, 1);
  Atomics.notify(state, 1);
  await traces.idle();
  assert.deepEqual(fs.readdirSync(dir).filter(name => name.startsWith(path.basename(file))), [path.basename(file)]);
  assert.equal(fs.existsSync(damaged), false);
  const backupWarnings = ctx.logbook.query({ limit: 2000 }).entries.filter(entry => entry.text.includes('撤回清理 backup 失败'));
  assert.equal(backupWarnings.length, 1);
  assert.equal(backupWarnings[0].text.includes(secret), false);
  if (reader) {
    const warnings = ctx.logbook.query({ limit: 2000 }).entries.filter(entry => entry.text.includes('撤回清理 wal 失败'));
    assert.equal(warnings.length, 1);
    assert.match(warnings[0].text, /code=BUSY count=1/);
    assert.equal(warnings[0].text.includes(secret), false);
  }
  let event;
  for (let n = 0; n < 20; n++) { event = await events.next(); if (event.data.type === 'rounds:removed') break; }
  assert.equal(event.data.type, 'rounds:removed');
  assert.equal(cleanAtBroadcast, true);
  const copy = new DatabaseSync(file, { readOnly: true });
  assert.equal(copy.prepare('SELECT count(*) AS n FROM messages WHERE content = ?').get(secret).n, 0);
  assert.equal(Object.values(copy.prepare('PRAGMA quick_check').get())[0], 'ok');
  copy.close();
  assert.equal(fs.readFileSync(path.join(dir, FILE_NAME), 'utf8').includes(secret), false);
  assert.equal(fs.readFileSync(reports, 'utf8').includes(secret), false);
  const notices = await call('GET', '/api/user-notifications');
  assert.equal(notices.status, 200);
  assert.equal(JSON.stringify(notices.body).includes(secret), false);
  assert.equal(fs.readFileSync(reports, 'utf8').includes(secret), false);
  assert.equal(ctx.store.msg.all.all('dm-local').some(row => row.content === secret), operation === 'regenerate');
  if (operation === 'regenerate') assert.equal(cleanAtResend, true);
});

test('日志接近 8 MiB 触发裁尾后擦除，索引和后续追加仍可读', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'traces-log-trim-'));
  const file = path.join(dir, FILE_NAME);
  const filler = 'x'.repeat(460);
  const secret = `trim-secret-850-${'x'.repeat(400)}`;
  const entries = Array.from({ length: 17000 }, (_, i) => JSON.stringify({ seq: i + 1, ts: at, level: 'info',
    agent: i === 9999 || i === 16999 ? 'a' : 'b', kind: 'stderr',
    text: i === 9999 || i === 16999 ? secret : filler }) + '\n');
  fs.writeFileSync(file, entries.join(''));
  const book = new LogBook(dir);
  t.after(() => { book.close(); fs.rmSync(dir, { recursive: true, force: true }); });
  book.append({ agent: 'b', text: 'after-trim', at });
  assert.equal(book.query({ limit: 1 }).entries[0].text, 'after-trim');
  book.removeRetracted('a', at, end);
  assert.equal(fs.readFileSync(file, 'utf8').includes(secret), false);
  assert.ok(book._tail[0].seq > 10001);
  const older = book.query({ before: 10002, limit: 3 }).entries;
  assert.deepEqual(older.map(entry => entry.seq), [9999, 10000, 10001]);
  assert.deepEqual(older.map(entry => entry.text), [filler, '（这一轮已撤回）', filler]);
  assert.equal(book.query({ before: 17001, limit: 1 }).entries[0].text, '（这一轮已撤回）');
  assert.equal(book._size, fs.statSync(file).size);
  const oldest = book._index[0].seq;
  for (let i = 0; i < 10000 && book._index[0].seq === oldest; i++) {
    book.append({ agent: 'b', text: filler, at });
  }
  assert.ok(book._index[0].seq > oldest);
  const raw = fs.readFileSync(file);
  assert.equal(raw.includes(Buffer.from(secret)), false);
  assert.equal(book._size, raw.length);
  let offset = 0;
  const lines = raw.toString('utf8').split('\n');
  assert.equal(lines.pop(), '');
  assert.equal(lines.length, book._index.length);
  for (const [i, line] of lines.entries()) {
    const entry = JSON.parse(line);
    const bytes = Buffer.byteLength(line) + 1;
    assert.equal(book._index[i].seq, entry.seq);
    assert.equal(book._index[i].offset, offset);
    assert.equal(book._index[i].bytes, bytes);
    offset += bytes;
  }
  assert.equal(offset, raw.length);
  assert.ok(raw.length < 8 * 1024 * 1024);
  book.append({ agent: 'b', text: 'after-redaction', at });
  assert.equal(book.query({ limit: 1 }).entries[0].text, 'after-redaction');
});

test('同一 clientMessageId 可连续重新生成两次再撤回', async t => {
  const { boot, normalizeAgent, EventEmitter, PassThrough, flushEventLoop } = require('./routes-helpers.cjs');
  const { randomUUID } = require('node:crypto');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'regenerate-id-'));
  const raw = [{ id: 'local', transport: 'local', runner: 'pi', workDir: root,
    pi: { provider: 'fixture', model: 'fixture', sessionDir: path.join(root, 'sessions'), extensions: [], args: [] } }];
  const { call, ctx } = await boot(t, raw.map(normalizeAgent), {}, raw);
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  ctx.conversationArchive.ready = true;
  ctx.manager.deps.spawn = () => {
    const proc = new EventEmitter();
    proc.stdout = new PassThrough(); proc.stderr = new PassThrough(); proc.stdin = new PassThrough(); proc.kill = () => true;
    return proc;
  };
  const runtime = ctx.manager.runtime('local');
  await call('POST', '/api/agent/local/chat', { message: 'earlier' });
  const session = path.join(root, 'session.jsonl');
  fs.writeFileSync(session, `${JSON.stringify({ type: 'session', id: 'id-session' })}\n`);
  const reportSession = async () => {
    for (let n = 0; n < 100 && !runtime.proc?.stdout.listenerCount('data'); n++) await new Promise(resolve => setTimeout(resolve, 5));
    assert.ok(runtime.proc?.stdout.listenerCount('data'));
    runtime.proc.stdout.write(`${JSON.stringify({ type: 'response', command: 'get_state', success: true,
      data: { sessionId: 'id-session', sessionFile: session, isStreaming: false } })}\n`);
    await flushEventLoop();
  };
  await reportSession();
  for (let n = 0; n < 100 && !runtime.currentJob; n++) await new Promise(resolve => setTimeout(resolve, 5));
  assert.ok(runtime.currentJob);
  fs.appendFileSync(session, `${JSON.stringify({ type: 'message', id: 'one', parentId: null })}\n`);
  runtime._handleSignal(piSignal.done('earlier answer'));
  await flushEventLoop();
  const clientMessageId = randomUUID();
  assert.equal((await call('POST', '/api/agent/local/chat', { message: 'again', clientMessageId })).status, 200);
  for (const operation of ['regenerate', 'regenerate', 'retract']) {
    const listing = await call('GET', '/api/agent/local/rounds?from=1');
    const round = listing.body.rounds.find(item => item.clientMessageId === clientMessageId);
    assert.ok(round, JSON.stringify(listing.body));
    assert.equal((await call('GET', `/api/agent/local/rounds?messageId=${round.messageId}`)).status, 200);
    const current = runtime.proc;
    const request = call('POST', `/api/agent/local/rounds/${operation}`, { messageId: round.messageId });
    for (let n = 0; n < 100 && !runtime.retractionActive(); n++) await new Promise(resolve => setTimeout(resolve, 5));
    assert.equal(runtime.retractionActive(), true);
    current.emit('close', 0);
    const response = await request;
    assert.equal(response.status, 200, JSON.stringify(response.body));
    if (operation === 'regenerate') {
      assert.equal(ctx.store.msg.all.all('dm-local').filter(row => row.content === 'again').length, 1);
      await reportSession();
      for (let n = 0; n < 100 && !runtime.currentJob; n++) await new Promise(resolve => setTimeout(resolve, 5));
      assert.ok(runtime.currentJob);
      runtime._handleSignal(piSignal.done('new answer'));
      await flushEventLoop();
    }
  }
  assert.equal(ctx.store.msg.all.all('dm-local').some(row => row.content === 'again'), false);
});

test('没有每日备份时真实 HTTP 撤回照常成功', async t => {
  let traces;
  const clean = RetractTraces.prototype.clean;
  t.mock.method(RetractTraces.prototype, 'clean', function (...args) { traces = this; return clean.apply(this, args); });
  const { boot, normalizeAgent, EventEmitter, PassThrough, flushEventLoop } = require('./routes-helpers.cjs');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'traces-no-backup-'));
  const raw = [{ id: 'local', transport: 'local', runner: 'pi', workDir: root,
    pi: { provider: 'fixture', model: 'fixture', sessionDir: path.join(root, 'sessions'), extensions: [], args: [] } }];
  const { call, ctx, dir } = await boot(t, raw.map(normalizeAgent), {}, raw);
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  ctx.conversationArchive.ready = true;
  const proc = new EventEmitter();
  proc.stdout = new PassThrough(); proc.stderr = new PassThrough(); proc.stdin = new PassThrough(); proc.kill = () => true;
  ctx.manager.deps.spawn = () => proc;
  const runtime = ctx.manager.runtime('local');
  const secret = 'NO-BACKUP-RETRACT-850';
  assert.equal((await call('POST', '/api/agent/local/chat', { message: secret })).status, 200);
  const session = path.join(root, 'session.jsonl');
  fs.writeFileSync(session, `${JSON.stringify({ type: 'session', id: 'no-backup-session' })}\n`);
  proc.stdout.write(`${JSON.stringify({ type: 'response', command: 'get_state', success: true,
    data: { sessionId: 'no-backup-session', sessionFile: session, isStreaming: false } })}\n`);
  await flushEventLoop();
  const target = ctx.store.msg.all.all('dm-local').find(row => row.content === secret);
  const backupFiles = () => fs.readdirSync(dir).filter(name => name.startsWith('test.db.daily-'));
  assert.deepEqual(backupFiles(), []);
  const request = call('POST', '/api/agent/local/rounds/retract', { messageId: target.id });
  for (let n = 0; n < 100 && !runtime.retractionActive(); n++) await new Promise(resolve => setTimeout(resolve, 5));
  assert.equal(runtime.retractionActive(), true);
  proc.emit('close', 0);
  const result = await request;
  assert.equal(result.status, 200, JSON.stringify(result.body));
  assert.deepEqual(backupFiles(), []);
  await traces.idle();
  assert.equal(ctx.logbook.query({ limit: 2000 }).entries.some(entry => entry.text.includes('撤回清理 backup 失败：code=NO_BACKUPS')), true);
  assert.equal(ctx.store.msg.all.all('dm-local').some(row => row.content === secret), false);
});

test('撤回存储失败返回 500，不擦备份、日志和报告', async t => {
  const { boot, normalizeAgent, EventEmitter, PassThrough, flushEventLoop } = require('./routes-helpers.cjs');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'traces-failed-'));
  const raw = [{ id: 'local', transport: 'local', runner: 'pi', workDir: root,
    pi: { provider: 'fixture', model: 'fixture', sessionDir: path.join(root, 'sessions'), extensions: [], args: [] } }];
  const { call, ctx, dir } = await boot(t, raw.map(normalizeAgent), {}, raw);
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  ctx.conversationArchive.ready = true;
  const proc = new EventEmitter();
  proc.stdout = new PassThrough(); proc.stderr = new PassThrough(); proc.stdin = new PassThrough(); proc.kill = () => true;
  ctx.manager.deps.spawn = () => proc;
  const runtime = ctx.manager.runtime('local');
  const secret = 'PASSWORD-RETRACT-FAILED-850';
  await call('POST', '/api/agent/local/chat', { message: secret });
  const session = path.join(root, 'session.jsonl');
  fs.writeFileSync(session, `${JSON.stringify({ type: 'session', id: 'failure-session' })}\n`);
  for (let n = 0; n < 100 && runtime.proc !== proc; n++) await new Promise(resolve => setTimeout(resolve, 5));
  assert.equal(runtime.proc, proc);
  proc.stdout.write(`${JSON.stringify({ type: 'response', command: 'get_state', success: true,
    data: { sessionId: 'failure-session', sessionFile: session, isStreaming: false } })}\n`);
  await flushEventLoop();
  const target = ctx.store.msg.all.all('dm-local').find(row => row.content === secret);
  ctx.logbook.append({ agent: 'local', kind: 'stderr', text: secret });
  runtime._handleSignal({ type: 'approval', requestId: 'failed-approval-850', tool: 'bash', title: secret,
    input: '{}', source: 'builtin', protocol: { method: 'select', options: ['Allow once', 'Deny'] } });
  const reportFile = path.join(dir, 'user-reports.json');
  const file = backup(ctx.store, path.join(dir, 'test.db'), '2026-11-16T01:00:00Z');
  const originalDelete = ctx.conversationArchive.repository.deleteMessages;
  ctx.conversationArchive.repository.deleteMessages = () => { throw Object.assign(new Error('fixture failure'), { code: 'EIO' }); };
  try {
    const request = call('POST', '/api/agent/local/rounds/retract', { messageId: target.id });
    for (let n = 0; n < 100 && !runtime.retractionActive(); n++) await new Promise(resolve => setTimeout(resolve, 5));
    assert.equal(runtime.retractionActive(), true);
    proc.emit('close', 0);
    const result = await request;
    assert.equal(result.status, 500, JSON.stringify(result.body));
    assert.equal(result.body.code, 'retract_storage_failed');
  } finally { ctx.conversationArchive.repository.deleteMessages = originalDelete; }
  const copy = new DatabaseSync(file, { readOnly: true });
  assert.equal(copy.prepare('SELECT count(*) AS n FROM messages WHERE content = ?').get(secret).n, 1);
  copy.close();
  assert.equal(fs.readFileSync(path.join(dir, FILE_NAME), 'utf8').includes(secret), true);
  assert.equal(fs.readFileSync(reportFile, 'utf8').includes(secret), true);
  assert.equal(ctx.store.msg.all.all('dm-local').some(row => row.content === secret), true);
});
