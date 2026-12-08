'use strict';

const { test, assert } = require('./routes-helpers.cjs');
const { syncFixture } = require('./mouse-bodies-fixture.cjs');

const SKILL = '.agents/skills/做饭/SKILL.md';

test('家删skill且L=B：本机原件进原有历史，再删掉本机那份', async t => {
  const f = await syncFixture(t, 'member', 1);
  await f.baseline(SKILL, '技能原件');
  await f.set(SKILL, null);
  await f.wake(0);
  assert.equal(f.read(SKILL), null);
  assert.ok(f.backups().some(value => value.name.startsWith('mousecrew-doc--skill--') && value.content === '技能原件'));
  assert.equal((await f.get(SKILL)).entry, null);
});

test('本机删文件且H=B：带原sha删家，权威读口确认缺席', async t => {
  const f = await syncFixture(t, 'member', 1);
  await f.baseline('AGENTS.md', '待删那份');
  assert.ok((await f.get('AGENTS.md')).entry);
  f.local('AGENTS.md', null);
  await f.wake(0);
  const home = await f.get('AGENTS.md');
  assert.equal(home.entry, null);
  assert.equal(home.content, null);
});

test('没有B且只有本机有：期望家缺席送回，真实spawn仍用本机', async t => {
  const f = await syncFixture(t, 'member', 1);
  f.local('AGENTS.md', '首次本机说明书');
  assert.equal((await f.get('AGENTS.md')).entry, null);
  assert.equal((await f.wake(0)).agents, '首次本机说明书');
  assert.equal(Buffer.from((await f.get('AGENTS.md')).content, 'base64').toString(), '首次本机说明书');
});

test('无B的出厂SYSTEM撞家里那份：同样冲突，绝不开播种例外', async t => {
  const f = await syncFixture(t, 'member', 1);
  f.local('SYSTEM.md', '出厂那份');
  await f.set('SYSTEM.md', '家里那份');
  await f.wake(0);
  assert.equal(f.read('SYSTEM.md'), '出厂那份');
  assert.equal(Buffer.from((await f.get('SYSTEM.md')).content, 'base64').toString(), '家里那份');
  assert.equal((await f.status()).conflicts[0].path, 'SYSTEM.md');
});
