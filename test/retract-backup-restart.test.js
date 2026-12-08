'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');
const { fork } = require('node:child_process');
const { temporaryRoot, startServer } = require('./server-cli-fixture.cjs');
const { dailyBackupName } = require('../src/lib/db-backup');

// macOS 的 fs.watch（FSEvents）在负载下会整批丢目录事件、或把事件记在目录名上，
// 只靠它叫醒会一直等不到，所以这里按 50ms 看一眼。每圈先看期限再看条件：
// 事件循环被卡过期限的那一圈，条件碰巧成了也不算等到。
// 产品会把坏清单改名挪走：判条件或读「最后看到什么」时抛错，报错照样带上在等什么。
async function pollUntil(predicate, what, lastSeen) {
  const deadline = Date.now() + 30000;
  for (;;) {
    if (Date.now() >= deadline) {
      let seen;
      try { seen = lastSeen(); } catch (error) { seen = `unreadable: ${error.code || error.message}`; }
      throw new Error(`timed out waiting for ${what}; last seen: ${seen}`);
    }
    let done;
    try { done = predicate(); } catch (error) { throw new Error(`failed waiting for ${what}: ${error.message}`); }
    if (done) return;
    await new Promise(resolve => setTimeout(resolve, 50));
  }
}

// 清单是先写临时文件再改名盖上去的；Windows 上改名盖一个正被打开的文件会 EPERM。
// 所以先看大小，等它成了空列表 "[]"（2 字节，之后不会再写）才打开读。
const listEmptied = file => fs.statSync(file).size === 2 && JSON.parse(fs.readFileSync(file, 'utf8')).length === 0;

test('a real retract interrupted during backup wiping resumes after a backend restart', async t => {
  const { root, home } = temporaryRoot(t);
  const serverDir = path.join(root, 'server');
  const data = path.join(serverDir, 'data');
  fs.mkdirSync(data, { recursive: true });
  const hold = path.join(data, 'hold-retract-worker');
  const pending = path.join(data, 'retract-backup-pending.json');
  fs.writeFileSync(hold, 'hold');
  const child = fork(require.resolve('./fixtures/retract-restart-live.cjs'), [root], {
    env: { ...process.env, HOME: home, NODE_OPTIONS: `--require=${require.resolve('./fixtures/retract-hold-until-stop.cjs')}` },
    stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
  });
  t.after(() => { if (child.exitCode === null && child.signalCode === null) child.kill(); });
  const response = await new Promise((resolve, reject) => {
    child.once('message', resolve);
    child.once('exit', () => reject(new Error('backend exited before retract returned')));
  });
  assert.equal(response.status, 200);
  await pollUntil(() => fs.existsSync(path.join(data, 'retract-worker-entered')), 'the held backup worker to start',
    () => `data dir has [${fs.readdirSync(data).join(', ')}]`);
  assert.equal(JSON.parse(fs.readFileSync(pending, 'utf8')).length, 1);
  const before = new DatabaseSync(response.backup, { readOnly: true });
  assert.equal(before.prepare('SELECT count(*) AS n FROM messages WHERE content = ?').get('restart-secret').n, 1);
  before.close();
  const exited = new Promise(resolve => child.once('exit', resolve));
  child.kill();
  await exited;
  fs.unlinkSync(hold);
  const restarted = await startServer(t, home, serverDir);
  try {
    await pollUntil(() => listEmptied(pending), 'the pending list to empty',
      () => `pending list is ${fs.readFileSync(pending, 'utf8').slice(0, 200)}`);
  } catch (error) {
    const read = file => { try { return fs.readFileSync(file, 'utf8'); } catch (e) { return `unavailable: ${e.code}`; } };
    const log = read(path.join(data, 'server-log.jsonl')).split('\n').filter(line => /backup/i.test(line));
    throw new Error(`${error.message}; pending=${read(pending)}; files=${JSON.stringify(fs.readdirSync(data))}; targetBackupPresent=${fs.existsSync(response.backup)}; backupLog=${JSON.stringify(log)}`);
  }
  assert.match('撤回清理 backup-list-write 失败', /backup-list-write/);
  assert.doesNotMatch(fs.readFileSync(path.join(data, 'server-log.jsonl'), 'utf8'), /backup-list-write/);
  const after = new DatabaseSync(response.backup, { readOnly: true });
  assert.equal(after.prepare('SELECT count(*) AS n FROM messages WHERE content = ?').get('restart-secret').n, 0);
  after.close();
  await restarted.stop();
});

test('a backend stopped while wiping resumes the persisted job on next startup', async t => {
  const { root, home } = temporaryRoot(t);
  const serverDir = path.join(root, 'server');
  const data = path.join(serverDir, 'data');
  fs.mkdirSync(data, { recursive: true });
  const dbPath = path.join(data, 'mousecrew.db');
  const backup = dailyBackupName(dbPath, new Date('2026-01-01T00:00:00.000Z'));
  const db = new DatabaseSync(backup);
  db.exec("CREATE TABLE messages (id INTEGER PRIMARY KEY, channel TEXT, ts TEXT, content TEXT); INSERT INTO messages VALUES (1, 'dm-a', '2026-01-01T00:00:00.000Z', 'restart-secret')");
  db.close();
  const pending = path.join(data, 'retract-backup-pending.json');
  fs.writeFileSync(pending, JSON.stringify([{ windowId: 'a', messageIds: [1],
    startedAt: '2026-01-01T00:00:00.000Z', endedAt: '2026-01-01T01:00:00.000Z' }]));
  const hold = path.join(data, 'hold-retract-worker');
  fs.writeFileSync(hold, 'hold');
  const first = await startServer(t, home, serverDir,
    { NODE_OPTIONS: `--require=${require.resolve('./fixtures/retract-hold-until-stop.cjs')}` });
  await pollUntil(() => fs.existsSync(path.join(data, 'retract-worker-entered')), 'the held backup worker to start',
    () => `data dir has [${fs.readdirSync(data).join(', ')}]`);
  const shutdownStarted = performance.now();
  await first.stop();
  const shutdownMs = performance.now() - shutdownStarted;
  t.diagnostic(`held recovery shutdown: ${shutdownMs.toFixed(2)} ms`);
  assert.ok(shutdownMs <= 3000, `held recovery shutdown took ${shutdownMs.toFixed(2)} ms`);
  assert.equal(JSON.parse(fs.readFileSync(pending, 'utf8')).length, 1);
  const before = new DatabaseSync(backup, { readOnly: true });
  assert.equal(before.prepare('SELECT count(*) AS n FROM messages').get().n, 1);
  before.close();
  fs.unlinkSync(hold);
  const second = await startServer(t, home, serverDir);
  await pollUntil(() => listEmptied(pending), 'the pending list to empty',
    () => `pending list is ${fs.readFileSync(pending, 'utf8').slice(0, 200)}`);
  assert.doesNotMatch(fs.readFileSync(path.join(data, 'server-log.jsonl'), 'utf8'), /backup-list-write/);
  const after = new DatabaseSync(backup, { readOnly: true });
  assert.equal(after.prepare('SELECT count(*) AS n FROM messages').get().n, 0);
  after.close();
  await second.stop();
});
