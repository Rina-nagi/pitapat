'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { open } = require('../src/db');
const { MessageRetentionStore } = require('../src/lib/MessageRetentionStore');
const { temporaryRoot, startServer, writeConfig } = require('./server-cli-fixture.cjs');
const { waitFor, ORIGINAL } = require('./message-retention-fixture.cjs');

async function bootRetention(t, hold) {
  const { root, home } = temporaryRoot(t);
  const dataDir = path.join(root, 'state');
  const dbPath = path.join(dataDir, 'data', 'mousecrew.db');
  const store = open(dbPath);
  store.msg.insert.run('dm-test', 'assistant', '保留的原话', '2026-01-01T00:00:00.000Z', ORIGINAL);
  await store.close();
  writeConfig(dataDir, { host: '127.0.0.1', port: 0, tokenFile: path.join(dataDir, 'auth.json') });
  const preload = path.join(__dirname, 'fixtures/message-retention-start.cjs').replace(/\\/g, '/');
  const server = await startServer(t, home, dataDir, {
    NODE_OPTIONS: `--require="${preload}"`, RETENTION_FIXTURE_HOLD: hold ? '1' : '0',
  });
  return { dataDir, dbPath, server };
}

test('real CLI startup wires maintenance after backup and keeps old conversation content', { timeout: 60000 }, async t => {
  const { dataDir, dbPath, server } = await bootRetention(t, false);
  const logFile = path.join(dataDir, 'data', 'server-log.jsonl');
  await waitFor(() => fs.readFileSync(logFile, 'utf8').includes('旧对话瘦身 1 行'), '生产开机入口完成一次瘦身', 15000);
  const response = await fetch(`http://127.0.0.1:${server.runtime.port}/healthz`);
  assert.equal((await response.json()).ok, true);
  await server.stop();
  const readBack = open(dbPath);
  t.after(() => readBack.close());
  const row = readBack.db.prepare('SELECT content, metadata FROM messages WHERE channel = ?').get('dm-test');
  assert.equal(row.content, '保留的原话');
  assert.notEqual(row.metadata, ORIGINAL);
});

test('real backend exits within three seconds while worker holds uncommitted writes, then rollback is readable', { timeout: 60000 }, async t => {
  const { dbPath, server } = await bootRetention(t, true);
  await waitFor(() => server.output().stdout.includes('RETENTION-HELD'), '真实后台的 worker 持有未提交事务', 15000);
  const before = performance.now();
  await server.stop();
  const elapsed = performance.now() - before;
  assert.ok(elapsed < 3000, `后台收尾用了 ${elapsed}ms`);
  const readBack = open(dbPath);
  t.after(() => readBack.close());
  assert.equal(readBack.db.prepare('SELECT metadata FROM messages WHERE channel = ?').get('dm-test').metadata, ORIGINAL);
  assert.equal(new MessageRetentionStore(readBack.db).progress().lastId, 0);
});
