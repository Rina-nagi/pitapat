'use strict';

// Real backends, real files: the two paths a broken database or a broken home
// queue takes when the process actually boots (single `run` and the App's
// direct start of src/server.js).

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const {
  temporaryRoot, appConfig, makeDatabase, damageMiddlePages, dailyBackupName, sha, runToExit, failureFile,
  parseStartFailure, runAppToExit, startServer, waitFor, assertStopped, OUTLASTS_FIXTURE_WALLS, deadPort,
  HALF_JSON, logOf,
} = require('./startup-broken-files-fixture.cjs');

test('a database damaged in the middle refuses both start paths and points at the daily backup, under .config', OUTLASTS_FIXTURE_WALLS, async (t) => {
  const { root, home } = temporaryRoot(t);
  // The contract's live cell: a data dir under `.config`. That word used to be
  // enough to make `classify` answer `config_invalid`; both readings must still
  // land on `db_corrupt` with the backup path in the sentence.
  const base = path.join(root, '.config', 'mousecrew');
  const { dataDir, agentsFile, configFile } = appConfig(base);
  const dbPath = path.join(dataDir, 'mousecrew.db');
  makeDatabase(dbPath);
  const backupPath = dailyBackupName(dbPath, new Date('2026-11-11T09:30:00.000Z'));
  fs.copyFileSync(dbPath, backupPath);
  damageMiddlePages(dbPath);
  const before = sha(dbPath);

  const standalone = await runToExit(home, ['run', '--data-dir', base]);
  assert.equal(standalone.code, 1, standalone.stderr);
  const record = JSON.parse(fs.readFileSync(failureFile(base), 'utf8'));
  assert.match(record.message, /^库坏了（database disk image is malformed）/);
  // The record goes through start-failure.js's redaction, which blanks any 32+ hex
  // run — a Windows temp path carries the run id — so the file name is what must survive.
  assert.equal(record.message.includes(path.basename(backupPath)), true, record.message);
  assert.equal(parseStartFailure(JSON.stringify(record)).kind, 'db_corrupt');
  assert.equal(sha(dbPath), before, 'the refused start left the database untouched');

  const app = await runAppToExit(home, configFile, agentsFile);
  assert.equal(app.code, 1, app.stderr);
  assert.match(app.stderr, /startup refused: 库坏了/);
  assert.equal(app.stderr.includes(backupPath), true, 'the App stderr carries the backup path too');
  assert.equal(parseStartFailure.classify(app.stderr), 'db_corrupt');
  assert.equal(sha(dbPath), before);
});

// 这条起两次后台，每次就绪等待的预算 45 秒（墙 30 + 到墙后再看 15），整条得容得下两次。
test('a good database starts, leaves one daily backup for today, and a second start that day adds none', { timeout: 120000 }, async (t) => {
  const { root, home } = temporaryRoot(t);
  const base = path.join(root, 'good-database');
  const { dataDir } = appConfig(base);
  const dbPath = path.join(dataDir, 'mousecrew.db');
  makeDatabase(dbPath, { free: true });
  const backups = () => fs.readdirSync(dataDir).filter((name) => name.startsWith('mousecrew.db.daily-') && !name.endsWith('.partial'));

  const first = await startServer(t, home, base);
  const health = await fetch(`http://127.0.0.1:${first.runtime.port}/healthz`);
  assert.equal(health.status, 200);
  await waitFor(() => backups().length === 1, first.child, first.output);
  const log = () => fs.readFileSync(path.join(dataDir, 'server-log.jsonl'), 'utf8');
  await waitFor(() => /"kind":"server"/.test(log()) && backups().length === 1, first.child, first.output);
  const backupLines = () => log().split('\n').filter((line) => line.includes('每日备份'));
  assert.equal(backupLines().length, 1, log());
  assert.match(backupLines()[0], /"level":"info"/);
  assertStopped(await first.stop());

  const second = await startServer(t, home, base);
  const again = await fetch(`http://127.0.0.1:${second.runtime.port}/healthz`);
  assert.equal(again.status, 200);
  await new Promise((resolve) => setTimeout(resolve, 500));
  assert.equal(backups().length, 1, 'the second start the same day makes no second copy');
  assert.equal(backupLines().length, 1, 'and says nothing about it');
  assertStopped(await second.stop());
});

test('a broken home queue with the bridge configured still starts, archives the file, and says one line', OUTLASTS_FIXTURE_WALLS, async (t) => {
  const { root, home } = temporaryRoot(t);
  const base = path.join(root, 'broken-queue');
  const { dataDir, configFile } = appConfig(base);
  const dead = await deadPort();
  const bridgeToken = path.join(dataDir, 'home-token');
  fs.writeFileSync(bridgeToken, 'fixture-home-token');
  fs.writeFileSync(path.join(dataDir, 'home-bridge.json'), `${JSON.stringify({
    privateUrl: `http://127.0.0.1:${dead}`,
    publicUrl: `http://127.0.0.1:${dead}`,
    tokenFile: bridgeToken,
  }, null, 2)}\n`);
  const queueFile = path.join(dataDir, 'home-pending.json');
  fs.writeFileSync(queueFile, JSON.stringify({
    pending: [{ id: 'p1', kind: 'dm', dmId: 'd1', sender: 'human', content: '原文不该进日志',
      windowId: 'side', target: 'mouse-a', queuedAt: '2026-11-11T00:00:00.000Z' }],
    receipts: 'not-an-array',
  }));
  assert.equal(fs.existsSync(configFile), true);

  const server = await startServer(t, home, base);
  const health = await fetch(`http://127.0.0.1:${server.runtime.port}/healthz`);
  assert.equal(health.status, 200, 'a broken queue no longer stops the backend');
  const archived = fs.readdirSync(dataDir).filter((name) => name.startsWith('home-pending.json.unreadable-'));
  assert.equal(archived.length, 1);
  assert.equal(fs.existsSync(queueFile), false, 'the broken name moved; a new queue starts empty');
  const log = fs.readFileSync(path.join(dataDir, 'server-log.jsonl'), 'utf8');
  const said = log.split('\n').filter((line) => line.includes('home-pending.json.unreadable-'));
  assert.equal(said.length, 1, log);
  assert.match(said[0], /wrong-shape/);
  assert.match(said[0], /1 条待递/);
  assert.equal(log.includes('原文不该进日志'), false, 'the queued text itself never reaches the log');
  assertStopped(await server.stop());
});
test('a half-written pending DM file from the last run still starts, keeps the bytes under a .broken- name, and says one line', OUTLASTS_FIXTURE_WALLS, async (t) => {
  const { root, home } = temporaryRoot(t);
  const base = path.join(root, 'broken-dms');
  const { dataDir } = appConfig(base);
  const file = path.join(dataDir, 'pending-dms.json');
  fs.writeFileSync(file, HALF_JSON);

  const server = await startServer(t, home, base);
  const health = await fetch(`http://127.0.0.1:${server.runtime.port}/healthz`);
  assert.equal(health.status, 200);
  const kept = fs.readdirSync(dataDir).filter((name) => name.startsWith('pending-dms.json.broken-'));
  assert.equal(kept.length, 1);
  assert.equal(fs.readFileSync(path.join(dataDir, kept[0]), 'utf8'), HALF_JSON, 'the old bytes are kept, not rewritten');
  assert.equal(logOf(dataDir).split('\n').filter((line) => line.includes('待递私聊文件读坏')).length, 1);
  assertStopped(await server.stop());
});

