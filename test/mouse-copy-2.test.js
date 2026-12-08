'use strict';

const { mock } = require('node:test');
mock.timers.enable({ apis: ['Date', 'setTimeout'], now: Date.now() });

const fs = require('node:fs');
const path = require('node:path');
const { test, assert } = require('./routes-helpers.cjs');
const { copyFixture, MOUSE } = require('./mouse-bodies-fixture.cjs');
const exportAll = require('./conversation-export-fixture.cjs');
test.after(() => mock.timers.reset());

for (const claimed of [true, false]) test(`overwrite：${claimed ? '已有M身份' : '出厂无身份先认领M'}，文件留底、旧原话备份、双窗新会话且旧交接退下`, async t => {
  const f = await copyFixture(t, { clash: true, configureSpaces(home) {
    if (claimed) home[0].homeIdentity = { id: MOUSE, name: 'Companion', aliases: [] };
  } });
  const ids = ['copy-local-1', 'copy-local-2'];
  for (const id of ids) assert.equal((await f.h.call('POST', `/api/agents/${id}/session/new`, {})).status, 200);
  const archive = f.h.ctx.conversationArchive, db = f.h.ctx.store.db;
  assert.equal(archive.backfill({ created: true }).ready, true);
  const oldRows = ids.map((id, index) => {
    const inserted = f.h.ctx.store.msg.insert.run(`dm-${id}`, 'user', `覆盖前的旧原话${index}`, '2026-01-01T00:00:00.000Z', '{}');
    const row = db.prepare('SELECT * FROM messages WHERE id = ?').get(Number(inserted.lastInsertRowid));
    archive.record(row, f.h.ctx.manager.get(id));
    return { ...row };
  });
  const oldExport = await exportAll(f.h.call, '/api/workspaces/copy-home/conversation-export');
  assert.equal(oldExport.status, 200, JSON.stringify(oldExport.body));
  assert.ok(oldExport.body.entries.some(row => row.content === '覆盖前的旧原话0'));
  const oldSessions = await Promise.all(ids.map(id => f.h.call('GET', `/api/agents/${id}/sessions`).then(reply => reply.body)));
  for (const session of oldSessions) {
    assert.equal(typeof session.currentLocalSessionId, 'string');
    assert.ok(session.sessions.some(row => row.localSessionId === session.currentLocalSessionId));
  }
  const washDirectories = require('../kit/core/wash-dirs/washDirectories');
  for (const id of ids) {
    const { handoff, compact, handoffPrewrite } = washDirectories(f.homeDir, id);
    for (const directory of [handoff, compact, handoffPrewrite]) {
      fs.mkdirSync(directory, { recursive: true }); fs.writeFileSync(path.join(directory, 'old.md'), '旧会话的交接不能带过去');
    }
  }
  const result = await f.done((await f.start('overwrite', 'copy-home')).id);
  assert.equal(result.state, 'done', JSON.stringify(result));
  const workspace = await f.assertFiles(result.workspaceId);
  assert.equal(workspace.id, 'copy-home');
  assert.equal(workspace.homeIdentity.id, MOUSE);
  assert.equal(fs.existsSync(path.join(f.homeDir, '.agents/skills/only-home/SKILL.md')), false);
  const history = fs.readdirSync(path.join(f.homeDir, '.mousecrew/doc-history')).map(name => ({ name,
    content: fs.readFileSync(path.join(f.homeDir, '.mousecrew/doc-history', name), 'utf8') }));
  for (const file of Object.keys(f.files)) assert.ok(history.some(row => row.content === `旧版 ${file}\n`), `${file}旧内容没留底`);
  assert.ok(history.some(row => row.name.includes('--skill--') && row.content === '本机独有旧 skill\n'));
  for (const [index, id] of ids.entries()) {
    const sessions = (await f.h.call('GET', `/api/agents/${id}/sessions`)).body;
    assert.notEqual(sessions.currentLocalSessionId, oldSessions[index].currentLocalSessionId);
    assert.ok(sessions.sessions.some(row => row.localSessionId === oldSessions[index].currentLocalSessionId));
    const { handoff, compact, handoffPrewrite } = washDirectories(f.homeDir, id);
    for (const directory of [handoff, compact, handoffPrewrite]) {
      assert.equal(fs.existsSync(path.join(directory, 'old.md')), false);
      const retired = fs.readdirSync(path.join(directory, 'retired'));
      assert.equal(fs.readFileSync(path.join(directory, 'retired', retired[0], 'old.md'), 'utf8'), '旧会话的交接不能带过去');
    }
  }
  const base = JSON.parse(fs.readFileSync(path.join(f.homeDir, '.mousecrew/home-files-sync.json'), 'utf8'));
  const heads = (await f.h.call('GET', `/api/mouse-files/${MOUSE}`)).body;
  assert.deepEqual(base.base, Object.fromEntries(heads.files.map(file => [file.path, file.sha256])));
  const backups = db.prepare('SELECT message_json FROM conversation_moved_messages ORDER BY backup_id').all();
  assert.deepEqual(backups.map(row => JSON.parse(row.message_json)), oldRows);
  const exported = await exportAll(f.h.call, '/api/workspaces/copy-home/conversation-export');
  assert.equal(exported.status, 409, JSON.stringify(exported.body));
  assert.equal(exported.body.code, 'archive_empty');
});

test('overwrite：一扇窗忙先拒，另一扇先取的锁释放且文件身份登记会话不变', async t => {
  const f = await copyFixture(t);
  const proc = require('./fixtures/pi-fixture.js').createFakeProcess({ input: 'raw' });
  t.mock.method(f.h.ctx.manager.deps, 'spawn', () => { f.h.spawned.add(proc); return proc; });
  const runtime = f.h.ctx.manager.runtime('copy-local-2');
  const held = runtime.beginSessionChange();
  assert.ok(held, '正对照：空闲可锁');
  runtime.endSessionChange(held);
  const turn = runtime.send('这轮还没说完', { source: 'dm', caller: 'dm' });
  await f.wait(async () => runtime.state, state => state === 'busy', '目标窗没有进入真实一轮');
  const before = await f.snapshot();
  const result = await f.done((await f.start('overwrite', 'copy-home')).id);
  assert.equal(result.state, 'failed');
  assert.equal(result.error.code, 'target_busy');
  assert.deepEqual(await f.snapshot(), before);
  const other = f.h.ctx.manager.runtime('copy-local-1'), released = other.beginSessionChange();
  assert.ok(released);
  other.endSessionChange(released);
  proc.stdout.write('这轮说完了'); proc.closeNow(0);
  assert.equal((await turn).text, '这轮说完了');
});
