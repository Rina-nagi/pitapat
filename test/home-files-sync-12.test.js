'use strict';

const { test, assert } = require('./routes-helpers.cjs');
const { syncFixture } = require('./mouse-bodies-fixture.cjs');
const SKILL = '.agents/skills/家本机的/SKILL.md';

test('家本机H删skill而L=B：直接读家，旧件平坦留底再删', async t => {
  const f = await syncFixture(t, 'local', 1);
  await f.baseline(SKILL, '家本机技能原件');
  await f.set(SKILL, null);
  await f.wake(0);
  assert.equal(f.read(SKILL), null);
  assert.ok(f.backups().some(value => value.name.startsWith('mousecrew-doc--skill--') && value.content === '家本机技能原件'));
  assert.equal((await f.get(SKILL)).entry, null);
});

test('家本机L删而H=B：直接函数带旧sha删家', async t => {
  const f = await syncFixture(t, 'local', 1);
  await f.baseline('AGENTS.md', '待删共同原件');
  assert.ok((await f.get('AGENTS.md')).entry);
  f.local('AGENTS.md', null);
  await f.wake(0);
  const home = await f.get('AGENTS.md');
  assert.equal(home.entry, null);
  assert.equal(home.content, null);
});

test('家本机无B且只有本机有：直接送，spawn仍读本机', async t => {
  const f = await syncFixture(t, 'local', 1);
  f.local('AGENTS.md', '家本机首次原件');
  assert.equal((await f.get('AGENTS.md')).entry, null);
  assert.equal((await f.wake(0)).agents, '家本机首次原件');
  assert.equal(Buffer.from((await f.get('AGENTS.md')).content, 'base64').toString(), '家本机首次原件');
});

test('家本机无B两边都有且不同：出厂SYSTEM同样冲突', async t => {
  const f = await syncFixture(t, 'local', 1);
  f.local('SYSTEM.md', '家本机出厂那份');
  await f.set('SYSTEM.md', '家存那份');
  await f.wake(0);
  assert.equal(f.read('SYSTEM.md'), '家本机出厂那份');
  assert.equal(Buffer.from((await f.get('SYSTEM.md')).content, 'base64').toString(), '家存那份');
  assert.equal((await f.status()).conflicts[0].path, 'SYSTEM.md');
});
