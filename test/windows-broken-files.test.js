'use strict';

// The cells that only Windows has: a file another program is holding with
// FileShare::Read (no Delete) refuses to be renamed or deleted. Nothing here
// runs on macOS — the Mac side proves the same branches by making the directory
// unwritable instead.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const childProcess = require('node:child_process');
const { once } = require('node:events');
const HomeQueue = require('../src/lib/HomeQueue');
const { open } = require('../src/db');
const { inspectDatabase } = require('../src/lib/db-health');
const { dailyBackupName, listDailyBackups, runDailyBackup } = require('../src/lib/db-backup');

const windowsOnly = { skip: process.platform !== 'win32' && 'Windows-only file sharing' };
const sha = (file) => crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');

function directory(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'windows-files-'));
  // Best effort: a failed test may leave a file another handle still holds, and an
  // EBUSY here would only add noise to a verdict that was already red.
  t.after(() => { try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* held */ } });
  return dir;
}

// Holds the file open for reading only (no FILE_SHARE_DELETE), the way an
// antivirus scanner or an editor does while it is looking at the bytes.
async function hold(t, file) {
  const target = file.replaceAll("'", "''");
  const script = `$f=[IO.File]::Open('${target}',[IO.FileMode]::Open,[IO.FileAccess]::Read,[IO.FileShare]::Read); try { [Console]::WriteLine('locked'); [Console]::Out.Flush(); [Console]::In.ReadLine() | Out-Null } finally { $f.Dispose() }`;
  const child = childProcess.spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(script, 'utf16le').toString('base64')], { stdio: ['pipe', 'pipe', 'pipe'] });
  const exited = once(child, 'exit');
  let timer;
  const [ready] = await Promise.race([
    once(child.stdout, 'data'),
    new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('lock fixture did not become ready')), 8000); }),
  ]);
  clearTimeout(timer);
  assert.match(String(ready), /locked/);
  let released = false;
  // Closing this before the directory is removed is what keeps the removal from
  // failing with EBUSY — so the test body calls it, not only the hook below.
  const release = async () => {
    if (released) return;
    released = true;
    child.stdin.end('\n');
    let killer;
    try {
      await Promise.race([exited, new Promise((_, reject) => { killer = setTimeout(() => reject(new Error('lock fixture did not exit')), 4000); })]);
    } finally {
      clearTimeout(killer);
      if (child.exitCode === null) child.kill();
    }
  };
  t.after(release);
  return release;
}

function makeDatabase(dbPath) {
  const store = open(dbPath);
  store.db.exec('CREATE TABLE filler (b BLOB)');
  const insert = store.db.prepare('INSERT INTO filler VALUES (?)');
  for (let i = 0; i < 200; i += 1) insert.run(Buffer.alloc(4000, i % 251));
  store.db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
  store.close();
}

test('a broken queue held open by another program refuses to start and is not moved', windowsOnly, async (t) => {
  const dir = directory(t);
  const file = path.join(dir, 'home-pending.json');
  fs.writeFileSync(file, '{"pending":[');
  const before = sha(file);
  const release = await hold(t, file);

  assert.throws(() => new HomeQueue(dir), (error) => {
    t.diagnostic(`archive refusal code: ${error.message}`);
    assert.match(error.message, /^home_queue_unreadable archive-failed (EBUSY|EPERM|EACCES)$/);
    return true;
  });
  assert.equal(sha(file), before, 'the held file is byte for byte the same');
  assert.deepEqual(fs.readdirSync(dir).filter((name) => name.includes('.unreadable-')), []);
  await release();
});

test('the oldest daily backup cannot be deleted while held: warn, keep it, keep serving', windowsOnly, async (t) => {
  const dir = directory(t);
  const dbPath = path.join(dir, 'mousecrew.db');
  makeDatabase(dbPath);
  const oldest = dailyBackupName(dbPath, new Date('2026-11-09T00:00:00.000Z'));
  const middle = dailyBackupName(dbPath, new Date('2026-11-10T00:00:00.000Z'));
  const newer = dailyBackupName(dbPath, new Date('2026-11-11T00:00:00.000Z'));
  for (const file of [oldest, middle, newer]) fs.writeFileSync(file, 'older copy');
  const release = await hold(t, oldest);

  const store = open(dbPath);
  const lines = [];
  const result = runDailyBackup({
    db: store.db, dbPath, now: new Date('2026-11-12T00:00:00.000Z'),
    say: (level, text) => lines.push({ level, text }),
  });
  t.diagnostic(`prune with a held copy: ${JSON.stringify(lines)}`);
  assert.equal(result.pruned, false);
  assert.equal(lines.length, 1);
  assert.equal(lines[0].level, 'warn');
  assert.match(lines[0].text, /^每日备份删旧的没删掉：/);
  assert.equal(fs.existsSync(oldest), true, 'the held copy is still there');
  assert.equal(listDailyBackups(dir, 'mousecrew.db').length, 4, 'the new copy was made, nothing else was lost');
  store.close();
  await release();
});

test('a few-tens-of-MB database: the boot check and one backup pass are timed', async (t) => {
  const dir = directory(t);
  const dbPath = path.join(dir, 'mousecrew.db');
  const store = open(dbPath);
  store.db.exec('CREATE TABLE filler (b BLOB)');
  const insert = store.db.prepare('INSERT INTO filler VALUES (?)');
  for (let i = 0; i < 2400; i += 1) insert.run(Buffer.alloc(16000, i % 251));
  store.db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
  store.close();
  const size = fs.statSync(dbPath).size;

  const checkStarted = Date.now();
  const check = inspectDatabase(dbPath);
  const checkMs = Date.now() - checkStarted;
  assert.equal(check.ok, true, 'the fixture database itself is fine');

  const opened = open(dbPath);
  const lines = [];
  const backupStarted = Date.now();
  const result = runDailyBackup({
    db: opened.db, dbPath, now: new Date('2026-11-12T00:00:00.000Z'),
    say: (level, text) => lines.push({ level, text }),
  });
  const backupMs = Date.now() - backupStarted;
  opened.close();

  t.diagnostic(`fixture ${(size / 1024 / 1024).toFixed(1)} MB; quick_check ${checkMs} ms; one backup pass ${backupMs} ms; ${JSON.stringify(result)}`);
  // No wall-clock assertion: the numbers are the evidence the contract asks for.
  assert.ok(result.created, JSON.stringify(lines));
  assert.equal(lines.filter(line => line.level === 'info').length, 1, JSON.stringify(lines));
});

test('a whole backup pass works on Windows when nothing is held', windowsOnly, async (t) => {
  const dir = directory(t);
  const dbPath = path.join(dir, 'mousecrew.db');
  makeDatabase(dbPath);
  const store = open(dbPath);
  const lines = [];
  for (const stamp of ['2026-11-09', '2026-11-10', '2026-11-11', '2026-11-12']) {
    runDailyBackup({ db: store.db, dbPath, now: new Date(`${stamp}T00:00:00.000Z`),
      say: (level, text) => lines.push({ level, text }) });
  }
  assert.deepEqual(lines.map(line => line.level), ['info', 'info', 'info', 'info'], JSON.stringify(lines));
  const copies = listDailyBackups(dir, 'mousecrew.db');
  assert.equal(copies.length, 3);
  t.diagnostic(`kept: ${copies.map(entry => entry.name).join(', ')}`);
  assert.deepEqual(fs.readdirSync(dir).filter((name) => name.endsWith('.partial')), []);
  store.close();
});