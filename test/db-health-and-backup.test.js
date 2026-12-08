'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { DatabaseSync } = require('node:sqlite');
const { Worker } = require('node:worker_threads');
const { once } = require('node:events');
const { open } = require('../src/db');
const perms = require('./permission-fixture');
const {
  dailyBackupName, listDailyBackups, latestDailyBackup, runDailyBackup,
} = require('../src/lib/db-backup');

function directory(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'db-files-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

const sha = (file) => crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');

const FILLER = 400;

// A database built by this build's own open(): real tables, enough pages that
// page 2 is not the only one. `free` deletes the filler rows again, which leaves
// freelist pages for the "wrong freelist count" damage.
function makeDatabase(dir, { free = false } = {}) {
  const dbPath = path.join(dir, 'mousecrew.db');
  const store = open(dbPath);
  store.db.exec('CREATE TABLE filler (b BLOB)');
  const insert = store.db.prepare('INSERT INTO filler VALUES (?)');
  for (let i = 0; i < FILLER; i += 1) insert.run(Buffer.alloc(4000, i % 251));
  if (free) store.db.exec('DELETE FROM filler');
  store.db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
  store.close();
  return dbPath;
}

function damage(dbPath, kind) {
  const pageSize = 4096;
  if (kind === 'garbage') {
    const fd = fs.openSync(dbPath, 'r+');
    fs.writeSync(fd, Buffer.from('this is not a database, it only used to be one '), 0);
    fs.closeSync(fd);
    return;
  }
  if (kind === 'truncated') {
    fs.truncateSync(dbPath, Math.floor(fs.statSync(dbPath).size / 3));
    return;
  }
  if (kind === 'middle-pages') {
    const fd = fs.openSync(dbPath, 'r+');
    fs.writeSync(fd, Buffer.alloc(pageSize * 4, 0x41), 0, pageSize * 4, pageSize * 2);
    fs.closeSync(fd);
    return;
  }
  if (kind === 'freelist') {
    const fd = fs.openSync(dbPath, 'r+');
    const bytes = Buffer.alloc(4);
    bytes.writeUInt32BE(9999, 0);
    fs.writeSync(fd, bytes, 0, 4, 36);
    fs.closeSync(fd);
    return;
  }
  if (kind === 'pages') {
    // The header claims far more pages than the file has: nothing is wrong with
    // the bytes the read-only check reads, only with what the write steps do next.
    const fd = fs.openSync(dbPath, 'r+');
    const bytes = Buffer.alloc(4);
    bytes.writeUInt32BE(9999, 0);
    fs.writeSync(fd, bytes, 0, 4, 28);
    fs.closeSync(fd);
    return;
  }
  throw new Error(`unknown damage ${kind}`);
}

// ── 体检 ────────────────────────────────────────────────────────
test('a good and a brand-new database open as before', (t) => {
  const dir = directory(t);
  const good = makeDatabase(dir);
  const store = open(good);
  assert.equal(store.db.prepare('SELECT COUNT(*) AS n FROM filler').get().n, FILLER);

  const fresh = path.join(dir, 'fresh.db');
  const created = open(fresh);
  assert.equal(created.db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='work_orders'").get().name,
    'work_orders');

  const empty = path.join(dir, 'zero-bytes.db');
  fs.writeFileSync(empty, '');
  const zero = open(empty);
  assert.equal(zero.db.prepare('PRAGMA quick_check').get().quick_check, 'ok',
    'a zero-byte database is still treated as a new one');
  for (const handle of [store, created, zero]) handle.close();
});

const DAMAGE = [
  ['garbage', /file is not a database/],
  ['truncated', /malformed/],
  ['middle-pages', /malformed/],
  ['freelist', /Freelist: size is \d+ but should be 9999/],
];

for (const [kind, words] of DAMAGE) {
  test(`a damaged database refuses to start with SQLite's words and the backup location: ${kind}`, (t) => {
    const dir = directory(t);
    const dbPath = makeDatabase(dir, { free: kind === 'freelist' });
    damage(dbPath, kind);
    const before = sha(dbPath);

    assert.throws(() => open(dbPath), (error) => {
      assert.match(error.message, /^库坏了（/);
      assert.match(error.message, words);
      assert.match(error.message, /还没有备份$/);
      return true;
    });
    assert.equal(sha(dbPath), before, 'the file is byte for byte the same after the refusal');
    assert.deepEqual(listDailyBackups(dir, 'mousecrew.db'), []);
  });
}

// The read-only check passed and the damage only shows on the read-write steps:
// in real life that is a file changed between the check and the handle being
// opened, which a test has no hook for. The check is the one thing replaced;
// the database itself is a real one with a real header. What is pinned: the
// sentence is the same corrupt one and the handle is closed before it throws.
test('a database that only breaks on the read-write steps still ends on the corrupt sentence, handle closed', (t) => {
  const dir = directory(t);
  const dbPath = makeDatabase(dir);
  damage(dbPath, 'pages');

  const health = require('../src/lib/db-health');
  const checked = health.inspectDatabase;
  const cachedDb = require.cache[require.resolve('../src/db')];
  health.inspectDatabase = () => ({ ok: true });
  delete require.cache[require.resolve('../src/db')];
  try {
    const unchecked = require('../src/db').open;
    assert.throws(() => unchecked(dbPath), (error) => {
      assert.match(error.message, /^库坏了（database disk image is malformed）/);
      assert.match(error.message, /还没有备份$/);
      return true;
    });
  } finally {
    health.inspectDatabase = checked;
    require.cache[require.resolve('../src/db')] = cachedDb;
  }
  assert.deepEqual(fs.readdirSync(dir).filter((name) => name.startsWith('mousecrew.db-')), [],
    'the read-write handle was closed before the refusal: no -wal or -shm is left open');
});

test('the refusal names the newest daily backup by full path and local time', (t) => {
  const dir = directory(t);
  const dbPath = makeDatabase(dir);
  const older = dailyBackupName(dbPath, new Date('2026-11-09T01:02:03.000Z'));
  const newer = dailyBackupName(dbPath, new Date('2026-11-11T08:09:10.000Z'));
  fs.writeFileSync(older, 'older copy, contents never inspected here');
  fs.writeFileSync(newer, 'newer copy');
  damage(dbPath, 'middle-pages');

  assert.throws(() => open(dbPath), (error) => {
    assert.equal(error.message.includes(newer), true, error.message);
    assert.equal(error.message.includes(older), false, 'only the newest one is named');
    assert.match(error.message, /（\d{4}-\d{2}-\d{2} \d{2}:\d{2}）$/);
    return true;
  });
  assert.equal(latestDailyBackup(dir, 'mousecrew.db').latest.name, path.basename(newer));
});

test('a damaged database whose directory cannot be listed never claims there is no backup', (t) => {
  const dir = directory(t);
  const dbPath = makeDatabase(dir);
  const older = dailyBackupName(dbPath, new Date('2026-11-09T01:02:03.000Z'));
  const newer = dailyBackupName(dbPath, new Date('2026-11-11T08:09:10.000Z'));
  fs.writeFileSync(older, 'older copy');
  fs.writeFileSync(newer, 'newer copy');
  damage(dbPath, 'middle-pages');
  let caught;
  perms.restrict(dir, 0o300);
  try {
    open(dbPath);
  } catch (error) {
    caught = error;
  } finally {
    perms.allow(dir, 0o700);
  }
  const message = caught?.message || '';
  assert.equal(message.includes('还没有备份'), false,
    'two copies are there: the refusal never claims there is none');
  assert.equal(/mousecrew\.db\.daily-|\//.test(message), false, 'the sentence carries no path');
  if (process.platform === 'win32') {
    // This machine cannot even open the file under a 0300 directory, so it never
    // reaches the inspection and the backup sentence; it must still not guess.
    assert.equal(/^库坏了/.test(message), false, `this machine fails before the inspection: ${message}`);
  } else {
    assert.match(message, /^库坏了/, 'the corrupt sentence still comes first');
    assert.match(message, /最近一份备份查不出来（列数据目录报 (EACCES|EPERM)）/);
  }
});

test('a damaged database with an un-merged -wal loses neither the database nor the -wal', (t) => {
  const dir = directory(t);
  const source = makeDatabase(dir);
  const live = new DatabaseSync(source);
  live.exec('CREATE TABLE extra (b BLOB)');
  const insert = live.prepare('INSERT INTO extra VALUES (?)');
  for (let i = 0; i < 40; i += 1) insert.run(Buffer.alloc(2000, 7));
  const dbPath = path.join(dir, 'pending.db');
  fs.copyFileSync(source, dbPath);
  fs.copyFileSync(`${source}-wal`, `${dbPath}-wal`);
  const walSize = fs.statSync(`${dbPath}-wal`).size;
  live.close();
  assert.ok(walSize > 0, 'the fixture starts with an un-merged -wal');
  damage(dbPath, 'middle-pages');
  const dbBefore = sha(dbPath);
  const walBefore = sha(`${dbPath}-wal`);

  assert.throws(() => open(dbPath), /库坏了/);
  assert.equal(sha(dbPath), dbBefore);
  assert.equal(sha(`${dbPath}-wal`), walBefore, 'the -wal is not folded in or removed');
});

test('open waits for an exclusive locking-mode holder to release before checking the database', async (t) => {
  const dir = directory(t);
  const dbPath = path.join(dir, 'mousecrew.db');
  open(dbPath).close();
  const start = new SharedArrayBuffer(Int32Array.BYTES_PER_ELEMENT);
  const holder = new Worker(`
    const { workerData, parentPort } = require('node:worker_threads');
    const { DatabaseSync } = require('node:sqlite');
    const db = new DatabaseSync(workerData.dbPath);
    db.exec('PRAGMA locking_mode = EXCLUSIVE');
    db.exec('CREATE TABLE exclusive_holder (value)');
    parentPort.postMessage('locked');
    Atomics.wait(new Int32Array(workerData.start), 0, 0);
    setTimeout(() => db.close(), 500);
  `, { eval: true, workerData: { dbPath, start } });
  try {
    assert.deepEqual(await once(holder, 'message'), ['locked']);
    const exited = once(holder, 'exit');
    Atomics.store(new Int32Array(start), 0, 1);
    Atomics.notify(new Int32Array(start), 0);
    const store = open(dbPath);
    try {
      assert.equal(store.db.prepare('PRAGMA quick_check').get().quick_check, 'ok');
      assert.deepEqual(await exited, [0]);
    } finally {
      store.close();
    }
  } finally {
    await holder.terminate();
  }
});

test('a held lock is not a damaged database and is thrown as it came', (t) => {
  const dir = directory(t);
  const dbPath = path.join(dir, 'mousecrew.db');
  const store = open(dbPath);
  store.db.exec('PRAGMA journal_mode = DELETE');
  store.close();
  const holder = new DatabaseSync(dbPath);
  t.after(() => { try { holder.close(); } catch { /* already closed */ } });
  holder.exec('BEGIN EXCLUSIVE');

  assert.throws(() => open(dbPath), (error) => {
    assert.match(error.message, /database is locked/i);
    assert.equal(error.message.includes('库坏了'), false, 'a lock is not a damaged file');
    return true;
  });
  holder.exec('ROLLBACK');
  holder.close();
});

// A lock that only bites after the read-write connection is open (the database
// already is WAL, so switching journal mode needs no lock; building the schema
// does). The last connection to close takes -wal and -shm with it, so a
// connection open() made and never closed keeps both on disk after the holder
// lets go — on Windows it also keeps the database file from being deleted.
test('a held write lock after the read-write connection is open: thrown as it came, that connection closed', (t) => {
  const dir = directory(t);
  const dbPath = path.join(dir, 'mousecrew.db');
  const holder = new DatabaseSync(dbPath);
  t.after(() => { try { holder.close(); } catch { /* already closed */ } });
  holder.exec('PRAGMA journal_mode = WAL');
  holder.exec('CREATE TABLE held (x)');
  holder.exec('BEGIN IMMEDIATE');

  // The threads rebuild reports its own refusal on stderr; that line is not what is pinned here.
  const write = process.stderr.write.bind(process.stderr);
  process.stderr.write = () => true;
  try {
    assert.throws(() => open(dbPath), /database is locked/i);
  } finally { process.stderr.write = write; }
  holder.exec('ROLLBACK');
  holder.close();
  assert.deepEqual(fs.readdirSync(dir).filter((name) => name.startsWith('mousecrew.db-')), [],
    'the connection open() made was closed before it threw: nothing keeps -wal / -shm open');
});

// ── 每日备份 ────────────────────────────────────────────────────
function sayLines() {
  const lines = [];
  return { lines, say: (level, text) => lines.push({ level, text }) };
}

function countRows(file, table) {
  const handle = new DatabaseSync(file, { readOnly: true });
  try {
    return handle.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get().n;
  } finally {
    handle.close();
  }
}

test('one pass leaves one openable copy named after its time, and says so once', (t) => {
  const dir = directory(t);
  const dbPath = makeDatabase(dir);
  const store = open(dbPath);
  store.db.prepare('INSERT INTO work_orders (id, project_id, title, status, priority, created_at) VALUES (?,?,?,?,?,?)')
    .run('FIX-1', null, 'fixture', 'draft', 0, new Date().toISOString());
  const now = new Date('2026-11-12T04:12:33.123Z');
  const { lines, say } = sayLines();

  const result = runDailyBackup({ db: store.db, dbPath, now, say });
  assert.equal(result.created, dailyBackupName(dbPath, now));
  assert.deepEqual(fs.readdirSync(dir).filter(name => name.includes('.partial')), []);
  const copies = listDailyBackups(dir, 'mousecrew.db');
  assert.equal(copies.length, 1);
  assert.equal(copies[0].at.toISOString(), now.toISOString());
  assert.equal(lines.length, 1);
  assert.equal(lines[0].level, 'info');
  assert.match(lines[0].text, /^每日备份 mousecrew\.db\.daily-/);
  assert.match(lines[0].text, /\d+ 字节，用了 \d+ 毫秒$/);

  const copy = copies[0].path;
  const handle = new DatabaseSync(copy, { readOnly: true });
  assert.equal(handle.prepare('PRAGMA quick_check').get().quick_check, 'ok');
  handle.close();
  for (const table of ['work_orders', 'messages', 'threads']) {
    assert.equal(countRows(copy, table), countRows(dbPath, table), `${table} rows match the original`);
  }
  store.close();
});

test('four days of boots keep the three newest copies, and a second boot that day does nothing', (t) => {
  const dir = directory(t);
  const dbPath = makeDatabase(dir);
  const days = ['2026-11-09T01:00:00.000Z', '2026-11-10T01:00:00.000Z', '2026-11-11T01:00:00.000Z', '2026-11-12T01:00:00.000Z'];
  for (const stamp of days) {
    const store = open(dbPath);
    const { lines, say } = sayLines();
    runDailyBackup({ db: store.db, dbPath, now: new Date(stamp), say });
    store.close();
    if (stamp === days[days.length - 1]) {
      const quiet = sayLines();
      const store2 = open(dbPath);
      const second = runDailyBackup({ db: store2.db, dbPath, now: new Date(stamp), say: quiet.say });
      store2.close();
      assert.equal(second.skipped, 'today');
      assert.deepEqual(quiet.lines, [], 'the second boot that day neither copies nor logs');
    }
  }
  const copies = listDailyBackups(dir, 'mousecrew.db');
  assert.deepEqual(copies.map(entry => entry.at.toISOString()), days.slice(1));
});

test('a directory that cannot be listed stops the pass before it writes anything', (t) => {
  const dir = directory(t);
  const dbPath = makeDatabase(dir);
  const older = dailyBackupName(dbPath, new Date('2026-11-11T01:00:00.000Z'));
  fs.copyFileSync(dbPath, older);
  const olderSha = sha(older);
  const store = open(dbPath);
  const { lines, say } = sayLines();
  const results = [];
  perms.restrict(dir, 0o300);
  try {
    for (const hour of ['01', '02', '03']) {
      results.push(runDailyBackup({ db: store.db, dbPath, now: new Date(`2026-11-12T${hour}:00:00.000Z`), say }));
    }
  } finally {
    perms.allow(dir, 0o700);
  }
  store.close();
  assert.deepEqual(results.map(entry => entry.failed), ['list', 'list', 'list'],
    'three boots that day all stop at the same step');
  assert.equal(lines.length, 3);
  assert.ok(lines.every(line => line.level === 'warn' && /每日备份没成（list）：(EACCES|EPERM)$/.test(line.text)));
  assert.deepEqual(listDailyBackups(dir, 'mousecrew.db').map(entry => entry.name), [path.basename(older)],
    'no new copy on any boot, the older one is still the only one');
  assert.equal(sha(older), olderSha, 'the older copy keeps its bytes');
  assert.deepEqual(fs.readdirSync(dir).filter(name => name.includes('.partial')), [], 'nothing half-written was left');
});

test('a half-written copy from a killed boot is swept, older copies stay three', (t) => {
  const dir = directory(t);
  const dbPath = makeDatabase(dir);
  const stale = dailyBackupName(dbPath, new Date('2026-11-01T00:00:00.000Z'));
  fs.writeFileSync(`${stale}.partial`, 'half a copy');
  fs.writeFileSync(`${stale}.partial-journal`, 'journal');
  const store = open(dbPath);

  runDailyBackup({ db: store.db, dbPath, now: new Date('2026-11-12T00:00:00.000Z'), say: () => {} });
  assert.equal(fs.existsSync(`${stale}.partial`), false);
  assert.equal(fs.existsSync(`${stale}.partial-journal`), false);
  assert.equal(fs.existsSync(stale), false, 'a never-finished copy does not become a real one');
  store.close();
});

test('partial files that do not carry this writer name survive the sweep', (t) => {
  const dir = directory(t);
  const dbPath = makeDatabase(dir);
  const stale = dailyBackupName(dbPath, new Date('2026-11-01T00:00:00.000Z'));
  const foreign = [
    `${dbPath}.daily-not-a-time.partial`,
    `${dbPath}.daily-not-a-time.partial-journal`,
  ];
  for (const file of foreign) fs.writeFileSync(file, 'not mine');
  const target = path.join(dir, 'linked-copy');
  fs.writeFileSync(target, 'elsewhere');
  const linked = `${stale}.partial`;
  fs.symlinkSync(target, linked);
  const store = open(dbPath);

  runDailyBackup({ db: store.db, dbPath, now: new Date('2026-11-12T00:00:00.000Z'), say: () => {} });
  store.close();
  for (const file of foreign) assert.equal(fs.existsSync(file), true, `${path.basename(file)} survives`);
  assert.equal(fs.lstatSync(linked).isSymbolicLink(), true, 'a link is not a half-written file this pass left');
  assert.equal(fs.readFileSync(target, 'utf8'), 'elsewhere', 'the link target is untouched');
});

test('a backup name held by a dangling symlink is not renamed over', (t) => {
  const dir = directory(t);
  const dbPath = makeDatabase(dir);
  const now = new Date('2026-11-12T00:00:00.000Z');
  const name = dailyBackupName(dbPath, now);
  fs.symlinkSync(path.join(dir, 'gone.db'), name);
  const store = open(dbPath);
  const { lines, say } = sayLines();

  const result = runDailyBackup({ db: store.db, dbPath, now, say });
  store.close();
  assert.equal(result.skipped, 'name-taken');
  assert.equal(fs.lstatSync(name).isSymbolicLink(), true, 'the link keeps the name');
  assert.deepEqual(lines, [], 'no copy is made and nothing is said');
});

test('other files beside the database are never deleted or counted', (t) => {
  const dir = directory(t);
  const dbPath = makeDatabase(dir);
  const other = [
    `${dbPath}.before-two-kinds-2026-10-01T00-00-00-000Z`,
    `${dbPath}.daily-not-a-time`,
  ];
  for (const file of other) fs.writeFileSync(file, 'not mine');
  const directoryNamed = `${dbPath}.daily-2020-01-01T00-00-00-000Z`;
  fs.mkdirSync(directoryNamed);
  for (const stamp of ['2026-11-09', '2026-11-10', '2026-11-11', '2026-11-12']) {
    const store = open(dbPath);
    runDailyBackup({ db: store.db, dbPath, now: new Date(`${stamp}T00:00:00.000Z`), say: () => {} });
    store.close();
  }
  for (const file of other) assert.equal(fs.existsSync(file), true, `${path.basename(file)} survives`);
  assert.equal(fs.statSync(directoryNamed).isDirectory(), true, 'a directory that looks like a copy is left alone');
  assert.equal(listDailyBackups(dir, 'mousecrew.db').length, 3);
});

test('a failed pass never throws, leaves the older copies, and warns with the step', (t) => {
  const dir = directory(t);
  const dbPath = makeDatabase(dir);
  const keep = dailyBackupName(dbPath, new Date('2026-11-11T00:00:00.000Z'));
  fs.writeFileSync(keep, 'older copy');

  // The connection is already closed: VACUUM cannot run.
  const closed = open(dbPath);
  const { lines, say } = sayLines();
  const now = new Date('2026-11-12T00:00:00.000Z');
  const plan = closed.db.prepare('SELECT 1');
  closed.close();
  const result = runDailyBackup({ db: closed.db, dbPath, now, say: say });
  assert.equal(result.failed, 'vacuum');
  assert.equal(lines.length, 1);
  assert.equal(lines[0].level, 'warn');
  assert.match(lines[0].text, /^每日备份没成（vacuum）：/);
  assert.equal(lines[0].text.includes(dir), false, 'no absolute path in the log');
  assert.equal(fs.existsSync(keep), true, 'the older copy is untouched');
  assert.deepEqual(listDailyBackups(dir, 'mousecrew.db').map(entry => entry.name), [path.basename(keep)]);
  assert.ok(plan);
});

test('a copy that does not open as a database is discarded, not renamed', (t) => {
  const dir = directory(t);
  const dbPath = makeDatabase(dir);
  const keep = dailyBackupName(dbPath, new Date('2026-11-11T00:00:00.000Z'));
  fs.writeFileSync(keep, 'older copy');
  const fake = { prepare: () => ({ run: (target) => fs.writeFileSync(target, 'not a database') }) };
  const { lines, say } = sayLines();

  const result = runDailyBackup({ db: fake, dbPath, now: new Date('2026-11-12T00:00:00.000Z'), say });
  assert.equal(result.failed, 'verify');
  assert.equal(lines[0].level, 'warn');
  assert.match(lines[0].text, /^每日备份没成（verify）：/);
  assert.deepEqual(listDailyBackups(dir, 'mousecrew.db').map(entry => path.basename(entry.path)), [path.basename(keep)]);
  assert.deepEqual(fs.readdirSync(dir).filter(name => name.endsWith('.partial')), []);
});

test('a copy that cannot be renamed is discarded and says which step', (t) => {
  const dir = directory(t);
  const dbPath = makeDatabase(dir);
  const store = open(dbPath);
  const realRename = fs.renameSync;
  fs.renameSync = (from, to) => {
    if (String(to).includes('.daily-') && !String(to).endsWith('.partial')) {
      throw Object.assign(new Error('in use'), { code: 'EBUSY' });
    }
    return realRename(from, to);
  };
  const { lines, say } = sayLines();
  try {
    const result = runDailyBackup({ db: store.db, dbPath, now: new Date('2026-11-12T00:00:00.000Z'), say });
    assert.equal(result.failed, 'rename');
  } finally {
    fs.renameSync = realRename;
  }
  assert.equal(lines[0].level, 'warn');
  assert.match(lines[0].text, /^每日备份没成（rename）：EBUSY$/);
  assert.deepEqual(listDailyBackups(dir, 'mousecrew.db'), []);
  assert.deepEqual(fs.readdirSync(dir).filter(name => name.endsWith('.partial')), []);
  store.close();
});

test('an old copy that cannot be deleted stays, warns, and the new copy is kept', (t) => {
  const dir = directory(t);
  const dbPath = makeDatabase(dir);
  const oldest = dailyBackupName(dbPath, new Date('2026-11-09T00:00:00.000Z'));
  const middle = dailyBackupName(dbPath, new Date('2026-11-10T00:00:00.000Z'));
  const newer = dailyBackupName(dbPath, new Date('2026-11-11T00:00:00.000Z'));
  for (const file of [oldest, middle, newer]) fs.writeFileSync(file, 'older copy');
  const store = open(dbPath);
  const realUnlink = fs.unlinkSync;
  fs.unlinkSync = (target) => {
    if (String(target).includes('.daily-')) throw Object.assign(new Error('in use'), { code: 'EBUSY' });
    return realUnlink(target);
  };
  const { lines, say } = sayLines();
  try {
    const now = new Date('2026-11-12T00:00:00.000Z');
    runDailyBackup({ db: store.db, dbPath, now, say });
    const copies = listDailyBackups(dir, 'mousecrew.db');
    assert.equal(copies.length, 4, 'the new copy is made, nothing older was lost');
    assert.equal(copies[copies.length - 1].at.toISOString(), now.toISOString());
    assert.equal(lines.length, 1);
    assert.equal(lines[0].level, 'warn');
    assert.match(lines[0].text, /^每日备份删旧的没删掉：EBUSY/);
  } finally {
    fs.unlinkSync = realUnlink;
    store.close();
  }
});
test('a logbook that is already closed cannot turn a backup failure into a throw', (t) => {
  const dir = directory(t);
  const dbPath = makeDatabase(dir);
  const store = open(dbPath);
  const closed = store.db;
  store.close();
  const say = () => { throw Object.assign(new Error('EBADF: bad file descriptor, write'), { code: 'EBADF' }); };
  const result = runDailyBackup({ db: closed, dbPath, now: new Date('2026-11-12T00:00:00.000Z'), say });
  assert.equal(result.failed, 'vacuum');
  assert.deepEqual(listDailyBackups(dir, 'mousecrew.db'), []);
});
