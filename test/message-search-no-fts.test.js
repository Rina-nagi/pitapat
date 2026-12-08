'use strict';

const { activate, library } = require('./sqlite-without-fts-fixture.cjs');
const { test, assert, boot, CREW } = require('./routes-helpers.cjs');
const path = require('node:path');
const fs = require('node:fs');
const ConversationRepository = require('../src/lib/ConversationRepository');
const wipeBackups = require('../src/lib/retract-backup-wipe');
const { dailyBackupName } = require('../src/lib/db-backup');
const { temporaryRoot } = require('./server-cli-fixture.cjs');
const { open } = require('../src/db');
const index = require('../src/lib/message-search-index');
const { route, ready, control } = require('./message-search-fixture.cjs');

test('已有FTS5的库换到真实未注册模块的连接：能开库落消息，503时撤回擦净，模块回来从源重建', async t => {
  const { root } = temporaryRoot(t), dbPath = path.join(root, 'missing-module.db');
  let seed = open(dbPath);
  t.after(() => { activate(null); return seed?.close(); });
  const secret = '缺模块撤回唯一秘密 qzx';
  const at = '2026-12-01T00:00:00Z';
  const id = Number(seed.msg.insert.run('dm-backend', 'user', secret, at, '{}').lastInsertRowid);
  seed.msg.insert.run('dm-backend', 'assistant', '保留的旧消息', at, '{}');
  index.install(seed.db);
  while (index.backfillBatch(seed.db)) continue;
  assert.ok(seed.db.prepare('SELECT block FROM message_search_fts_data').all().some(row => Buffer.from(row.block).includes(Buffer.from('qzx'))));
  await seed.close(); seed = null;
  activate(library);
  control(t, { withoutFts: library });
  const current = await boot(t, CREW, { dbPath });
  const { ctx, call } = current;
  assert.throws(() => ctx.store.db.exec('CREATE VIRTUAL TABLE temp.fts_missing_check USING fts5(content)'), /no such module: fts5/);
  const saved = Number(ctx.store.msg.insert.run('dm-backend', 'user', '缺模块也保存的新消息', at, '{}').lastInsertRowid);
  assert.equal((await call('GET', '/api/agent/backend/history')).body.messages.find(row => row.id === saved).content, '缺模块也保存的新消息');
  assert.equal((await call('GET', '/healthz')).status, 200);
  const unavailable = await call('GET', route('消息'));
  assert.equal(unavailable.status, 503); assert.equal(unavailable.body.error, 'search_unavailable');
  ctx.store.db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
  const backup = dailyBackupName(dbPath, new Date('2026-12-02T00:00:00Z'));
  ctx.store.db.prepare('VACUUM INTO ?').run(backup);
  for (const file of [dbPath, backup]) assert.ok(fs.readFileSync(file).includes(Buffer.from(secret)), '主备撤回前都有原文字节');
  new ConversationRepository(ctx.store).deleteMessages('backend', [id]);
  ctx.store.db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
  assert.deepEqual(wipeBackups(dbPath, { windowId: 'backend', messageIds: [id], startedAt: at, endedAt: '2026-12-01T00:00:01Z' }), []);
  for (const file of [dbPath, backup]) {
    for (const term of [secret, '缺模块撤回唯一秘密', 'qzx']) assert.equal(fs.readFileSync(file).includes(Buffer.from(term)), false, `${path.basename(file)} 缺模块也抹净原文和FTS词`);
  }
  await current.close();
  t.mock.restoreAll(); activate(null);
  const recovered = await boot(t, CREW, { dbPath });
  await ready(recovered.ctx);
  const expected = recovered.ctx.store.db.prepare("SELECT id, channel, role, content, ts FROM messages WHERE role IN ('user', 'assistant') AND content != '' ORDER BY id").all();
  assert.ok(expected.some(row => row.id === saved)); assert.ok(!expected.some(row => row.id === id));
  assert.deepEqual(recovered.ctx.store.db.prepare('SELECT id, channel, role, content, ts FROM message_search ORDER BY id').all(), expected);
  recovered.ctx.store.db.exec("INSERT INTO message_search_fts(message_search_fts, rank) VALUES('integrity-check', 1)");
  const found = await recovered.call('GET', route('消息'));
  assert.equal(found.status, 200); assert.equal(found.body.total, expected.length);
});

test('降级前做的日备换到未注册模块的连接撤回：备份留着、别的历史都在、那句和它的FTS词都擦掉', async t => {
  const { root } = temporaryRoot(t), dbPath = path.join(root, 'old-backup.db');
  let seed = open(dbPath);
  t.after(() => { activate(null); return seed?.close(); });
  const secret = '降级前日备撤回唯一秘密 vqj';
  const at = '2026-12-01T00:00:00Z';
  const id = Number(seed.msg.insert.run('dm-backend', 'user', secret, at, '{}').lastInsertRowid);
  const kept = Number(seed.msg.insert.run('dm-backend', 'assistant', '降级前日备里保留的话', at, '{}').lastInsertRowid);
  index.install(seed.db);
  while (index.backfillBatch(seed.db)) continue;
  const backup = dailyBackupName(dbPath, new Date('2026-12-02T00:00:00Z'));
  seed.db.prepare('VACUUM INTO ?').run(backup);
  assert.ok(fs.readFileSync(backup).includes(Buffer.from('vqj')), '撤回前日备里有FTS词');
  await seed.close(); seed = null;
  activate(library);
  assert.deepEqual(wipeBackups(dbPath, { windowId: 'backend', messageIds: [id], startedAt: at, endedAt: '2026-12-01T00:00:01Z' }), []);
  activate(null);
  assert.ok(fs.existsSync(backup), '日备没有被整份删掉');
  const { DatabaseSync } = require('node:sqlite');
  const check = new DatabaseSync(backup, { readOnly: true });
  try {
    assert.deepEqual(check.prepare('SELECT id FROM messages ORDER BY id').all().map(row => row.id), [kept]);
  } finally { check.close(); }
  for (const term of [secret, '降级前日备撤回唯一秘密', 'vqj']) assert.equal(fs.readFileSync(backup).includes(Buffer.from(term)), false, `日备里不该再有 ${term}`);
});
