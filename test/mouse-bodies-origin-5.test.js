'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const { DatabaseSync } = require('node:sqlite');
const { originHome, originProcess, MOUSE } = require('./mouse-bodies-fixture.cjs');

const request = { mouse: MOUSE, workspaceId: 'origin-local', device: 'device-a' };
const exportAll = require('./conversation-export-fixture.cjs');
const exported = server => exportAll(server.call, '/api/workspaces/origin-local/conversation-export');

test('origin: the real backend accepts the rejected member immediately and keeps only source originals after process restart', async t => {
  const h = await originHome(t);
  const localFile = h.localFile(), sourceFile = h.sourceFile();
  const localBefore = fs.readFileSync(localFile, 'utf8'), sourceBefore = fs.readFileSync(sourceFile, 'utf8');
  const first = await originProcess(t, h);
  assert.notEqual(first.child.pid, process.pid);
  const rejected = await first.call('POST', '/api/group/roster', { device: 'device-a', entries: [h.sourceEntry] }, { token: h.a.key });
  assert.deepEqual(rejected.body.accepted, []);
  const db = new DatabaseSync(h.ctx.config.dbPath, { readOnly: true });
  t.after(() => db.close());
  const sourceCount = db.prepare('SELECT COUNT(*) AS n FROM conversation_message_origins WHERE partition = ? AND workspace_id = ?');
  assert.equal(sourceCount.get(h.sourceScope.partition, h.sourceScope.workspaceId).n, 3, '正对照：来源范围原先有三条');
  const changed = await first.call('POST', '/api/mouse-bodies/origin', request);
  assert.equal(changed.status, 200, JSON.stringify(changed.body));
  const accepted = await first.call('GET', `/api/agents/${h.sourceEntry.id}/status`);
  assert.equal(accepted.status, 200, '没有重推，上一回被拒的窗已能读状态');
  const before = await exported(first);
  assert.equal(before.status, 200, JSON.stringify(before.body));
  assert.equal(before.body.entries.length, 3);
  assert.ok(before.body.entries.every(row => row.content.startsWith('来源独有的原话')));
  await first.stop();
  assert.ok(first.child.exitCode !== null || first.child.signalCode !== null);
  const second = await originProcess(t, h);
  const after = await exported(second);
  assert.equal(after.status, 200, JSON.stringify(after.body));
  assert.deepEqual(after.body.entries, before.body.entries);
  assert.equal(sourceCount.get(h.sourceScope.partition, h.sourceScope.workspaceId).n, 0, '源旧档不能在重启时复造已换走的那份');
  assert.equal(fs.readFileSync(localFile, 'utf8'), localBefore);
  assert.equal(fs.readFileSync(sourceFile, 'utf8'), sourceBefore);
  assert.deepEqual((await second.call('POST', '/api/mouse-bodies/origin', request)).body, changed.body);
});
