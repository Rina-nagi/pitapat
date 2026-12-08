'use strict';

const { test, assert, boot, CREW } = require('./routes-helpers.cjs');
const path = require('node:path');
const fs = require('node:fs');
const ConversationRepository = require('../src/lib/ConversationRepository');
const wipeBackups = require('../src/lib/retract-backup-wipe');
const { dailyBackupName } = require('../src/lib/db-backup');
const { temporaryRoot } = require('./server-cli-fixture.cjs');
const { open } = require('../src/db');
const index = require('../src/lib/message-search-index');
const threads = require('node:worker_threads');
const { setImmediate: next } = require('node:timers/promises');
const { route, ready, control } = require('./message-search-fixture.cjs');

test('全文schema建表失败、worker起不来或半路退出都503，下一次请求可重新起；健康与写消息不受影响', async t => {
  control(t, { failSearchInstall: true });
  const { ctx, call } = await boot(t);
  const unavailable = await call('GET', route('词'));
  assert.equal(unavailable.status, 503); assert.equal(unavailable.body.error, 'search_unavailable');
  assert.equal((await call('GET', '/healthz')).status, 200);
  ctx.store.msg.insert.run('dm-backend', 'user', '失败时照常写', '2026-12-03', '{}');
  t.mock.restoreAll();
  await ready(ctx);
  assert.equal((await call('GET', route('照常写'))).body.total, 1);
  const worker = ctx.store.search.worker;
  control(t, { slowSearch: true });
  await worker.terminate();
  await next();
  const response = call('GET', route('照常写'));
  while (!ctx.store.search.pending.size) await next();
  assert.equal((await call('GET', '/healthz')).status, 200);
  await ctx.store.search.worker.terminate();
  assert.equal((await response).status, 503);
  t.mock.restoreAll();
  assert.equal((await call('GET', route('照常写'))).status, 200);
  await ctx.store.search.worker.terminate(); await next();
  t.mock.method(threads, 'Worker', function () { throw new Error('fixture worker launch failure'); });
  assert.equal((await call('GET', route('词'))).status, 503);
});

test('FTS5缺席或建表中途失败时回滚索引schema，真实消息照常写和读', async t => {
  for (const failSearchInstall of ['fts5', 'schema']) await t.test(failSearchInstall, async child => {
    control(child, { failSearchInstall });
    const { ctx, call } = await boot(child);
    const failed = await call('GET', route('词'));
    assert.equal(failed.status, 503); assert.equal(failed.body.error, 'search_unavailable');
    assert.equal(ctx.store.db.prepare("SELECT count(*) n FROM sqlite_master WHERE name LIKE 'message_search%'").get().n, 0);
    const id = Number(ctx.store.msg.insert.run('dm-backend', 'user', '索引失败仍能落库', '2026-12-03', '{}').lastInsertRowid);
    assert.equal((await call('GET', '/api/agent/backend/history')).body.messages.find(row => row.id === id).content, '索引失败仍能落库');
    assert.equal((await call('GET', '/healthz')).status, 200);
  });
});

test('降级中撤回旧消息并擦每日备份，主库和备份都不留原文字节', async t => {
  const { root } = temporaryRoot(t), dbPath = path.join(root, 'degraded-index.db');
  let seed = open(dbPath);
  t.after(() => seed?.close());
  const secret = '降级撤回唯一明文 QZXDEGRADECLEAN 秘密原话';
  const at = '2026-12-01T00:00:00Z';
  const id = Number(seed.msg.insert.run('dm-backend', 'user', secret, at, '{}').lastInsertRowid);
  index.install(seed.db);
  while (index.backfillBatch(seed.db)) continue;
  assert.equal(seed.db.prepare('SELECT content FROM message_search WHERE id = ?').get(id).content, secret);
  seed.db.exec('DROP TABLE message_search_fts');
  await seed.close(); seed = null;
  control(t, { failSearchInstall: 'fts5' });
  const { ctx, call } = await boot(t, CREW, { dbPath });
  assert.equal((await call('GET', route('明文'))).status, 503);
  assert.equal((await call('GET', '/api/agent/backend/history')).body.messages.find(row => row.id === id).content, secret);
  ctx.store.db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
  const backup = dailyBackupName(dbPath, new Date('2026-12-02T00:00:00Z'));
  ctx.store.db.prepare('VACUUM INTO ?').run(backup);
  for (const file of [dbPath, backup]) assert.ok(fs.readFileSync(file).includes(Buffer.from(secret)), '撤回前两个文件都确实含源原文');
  new ConversationRepository(ctx.store).deleteMessages('backend', [id]);
  ctx.store.db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
  assert.deepEqual(wipeBackups(dbPath, { windowId: 'backend', messageIds: [id], startedAt: at,
    endedAt: '2026-12-01T00:00:01Z' }), []);
  for (const file of [dbPath, backup]) {
    const bytes = fs.readFileSync(file);
    for (const term of [secret, '降级撤回唯一明文', 'QZXDEGRADECLEAN']) {
      assert.equal(bytes.includes(Buffer.from(term)), false, `${path.basename(file)} 降级时也抹净原文`);
    }
  }
});

test('已装触发器的索引写不进：后台首写和503后仍落库，恢复从源表完整重建', async t => {
  for (const fault of ['missing-fts', 'write-fails']) await t.test(fault, async child => {
    let seed;
    child.after(() => seed?.close());
    const { root } = temporaryRoot(child), dbPath = path.join(root, 'old-index.db');
    seed = open(dbPath);
    const stale = Number(seed.msg.insert.run('dm-backend', 'user', '旧消息一', '2026-12-01', '{}').lastInsertRowid);
    seed.msg.insert.run('dm-backend', 'assistant', '旧消息二', '2026-12-01', '{}');
    seed.msg.insert.run('group', 'system', '这条不进索引', '2026-12-01', '{}');
    index.install(seed.db);
    while (index.backfillBatch(seed.db)) continue;
    seed.db.exec(fault === 'missing-fts' ? 'DROP TABLE message_search_fts'
      : "CREATE TRIGGER fixture_index_fail BEFORE INSERT ON message_search BEGIN SELECT RAISE(ROLLBACK, 'fixture index write failure'); END");
    assert.throws(() => seed.msg.insert.run('dm-backend', 'user', '坏链上必须失败的对照', '2026-12-02', '{}'),
      /message_search_fts|fixture index write failure/);
    await seed.close(); seed = null;
    control(child, { failSearchInstall: 'fts5' });
    const { ctx, call } = await boot(child, CREW, { dbPath });
    const first = Number(ctx.store.msg.insert.run('dm-backend', 'user', '首次搜索前保存的消息', '2026-12-02', '{}').lastInsertRowid);
    const failed = await call('GET', route('消息'));
    assert.equal(failed.status, 503); assert.equal(failed.body.error, 'search_unavailable');
    const second = Number(ctx.store.msg.insert.run('dm-backend', 'assistant', '503后保存的消息', '2026-12-02', '{}').lastInsertRowid);
    ctx.store.db.prepare('DELETE FROM messages WHERE id = ?').run(stale);
    ctx.store.db.prepare("UPDATE messages SET content = '失效时改过的消息' WHERE channel = 'dm-backend' AND content = '旧消息二'").run();
    const history = (await call('GET', '/api/agent/backend/history')).body.messages;
    assert.equal(history.find(row => row.id === first).content, '首次搜索前保存的消息');
    assert.equal(history.find(row => row.id === second).content, '503后保存的消息');
    assert.equal((await call('GET', '/healthz')).status, 200);
    child.mock.restoreAll();
    await ready(ctx);
    const expected = ctx.store.db.prepare("SELECT id, channel, role, content, ts FROM messages WHERE role IN ('user', 'assistant') AND content != '' ORDER BY id").all();
    assert.deepEqual(ctx.store.db.prepare('SELECT id, channel, role, content, ts FROM message_search ORDER BY id').all(), expected);
    ctx.store.db.exec("INSERT INTO message_search_fts(message_search_fts, rank) VALUES('integrity-check', 1)");
    const recovered = await call('GET', route('消息'));
    assert.equal(recovered.status, 200); assert.equal(recovered.body.total, expected.length);
    assert.deepEqual(recovered.body.hits.map(row => row.id).sort((a, b) => a - b), expected.map(row => row.id));
  });
});
