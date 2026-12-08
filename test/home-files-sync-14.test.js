'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { test, assert } = require('./routes-helpers.cjs');
const { SKILL_LIMIT } = require('../src/lib/mouse-files');
const { syncFixture, fileChange } = require('./mouse-bodies-fixture.cjs');
const RESOLVE = '/api/workspaces/sync-space/docs-sync/resolve';

test('家本机超大小的skill不送且只一行，其他份直接取', async t => {
  const f = await syncFixture(t, 'local', 1), file = '.agents/skills/家本机超大/SKILL.md';
  f.local(file, Buffer.alloc(SKILL_LIMIT + 1, 'x'));
  await f.set('AGENTS.md', '另份直接取');
  assert.equal((await f.wake(0)).agents, '另份直接取');
  const listed = (await f.client.list()).files.map(value => value.path);
  assert.ok(listed.includes('AGENTS.md'));
  assert.equal(listed.includes(file), false);
  const notices = () => f.flows.filter(value => value.showInConversation && value.text.includes(file) && value.text.includes('大小上限'));
  assert.equal(notices().length, 1);
  await f.stop(0); await f.wake(0);
  assert.equal(notices().length, 1);
  assert.equal(fs.statSync(path.join(f.targetDir, ...file.split('/'))).size, SKILL_LIMIT + 1);
});

test('家本机CAS真不等：直接函数再取一次后保留两边改动为冲突', async t => {
  const f = await syncFixture(t, 'local', 1);
  await f.baseline('AGENTS.md', '共同原件');
  const base = (await f.get('AGENTS.md')).entry.sha256;
  f.local('AGENTS.md', '家本机自己的新件');
  const write = f.mouseFiles.write.bind(f.mouseFiles), sent = [];
  const race = t.mock.method(f.mouseFiles, 'write', async (mouse, changes, device) => {
    race.mock.restore(); sent.push(...changes);
    const other = await write(mouse, [fileChange('AGENTS.md', '别台刚送到家的', base)], f.device);
    assert.equal(other.results[0].written, true);
    return write(mouse, changes, device);
  });
  f.lists.length = 0;
  assert.equal((await f.wake(0)).agents, '家本机自己的新件');
  assert.equal(sent[0].expectedSha256, base);
  assert.equal(f.lists.length, 2);
  assert.equal((await f.status()).conflicts[0].path, 'AGENTS.md');
  const home = await f.get('AGENTS.md');
  assert.equal(Buffer.from(home.content, 'base64').toString(), '别台刚送到家的');
  assert.equal(home.entry.device, f.device);
});

test('家本机留本机直接写H，整个resolve仅App入口一笔HTTP', async t => {
  const f = await syncFixture(t, 'local', 1);
  await f.conflicted('AGENTS.md');
  const before = f.httpCalls;
  const reply = await f.target.call('POST', RESOLVE, { path: 'AGENTS.md', keep: 'local' });
  assert.equal(reply.status, 200);
  assert.equal(f.httpCalls, before + 1);
  const home = await f.get('AGENTS.md');
  assert.equal(Buffer.from(home.content, 'base64').toString(), '本机这份');
  assert.equal(home.entry.device, null);
  assert.deepEqual((await f.status()).conflicts, []);
});

test('家本机留家里直接读H，本机留底换件且冲突消掉', async t => {
  const f = await syncFixture(t, 'local', 1);
  await f.conflicted('AGENTS.md');
  const before = f.httpCalls;
  const reply = await f.target.call('POST', RESOLVE, { path: 'AGENTS.md', keep: 'home' });
  assert.equal(reply.status, 200);
  assert.equal(f.httpCalls, before + 1);
  assert.equal(f.read('AGENTS.md'), '家里这份');
  assert.ok(f.backups().some(value => value.content === '本机这份'));
  assert.deepEqual((await f.status()).conflicts, []);
});
