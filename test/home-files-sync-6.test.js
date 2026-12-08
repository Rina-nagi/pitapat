'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { test, assert } = require('./routes-helpers.cjs');
const { syncFixture } = require('./mouse-bodies-fixture.cjs');

test('真正换文件前本机刚改过：保留新本机，不拿旧快照盖它', async t => {
  const f = await syncFixture(t, 'member', 1);
  await f.baseline('AGENTS.md', '原来那份');
  await f.set('AGENTS.md', '家里已改');
  const original = f.mouseFiles.read.bind(f.mouseFiles);
  const intercept = t.mock.method(f.mouseFiles, 'read', async (mouse, paths) => {
    intercept.mock.restore();
    const reply = await original(mouse, paths);
    f.local('AGENTS.md', '换之前刚改的新本机');
    return reply;
  });
  assert.equal((await f.wake(0)).agents, '换之前刚改的新本机');
  assert.equal(f.read('AGENTS.md'), '换之前刚改的新本机');
  assert.equal(Buffer.from((await f.get('AGENTS.md')).content, 'base64').toString(), '家里已改');
});

test('CLAUDE软链不是缺席：H=B时也不能误删家里的CLAUDE', async t => {
  const f = await syncFixture(t, 'member', 1);
  await f.baseline('CLAUDE.md', '家里原CLAUDE');
  const original = (await f.get('CLAUDE.md')).entry.sha256;
  f.local('AGENTS.md', '真正的AGENTS');
  const link = path.join(f.targetDir, 'CLAUDE.md');
  fs.unlinkSync(link);
  fs.symlinkSync(path.join(f.targetDir, 'AGENTS.md'), link, 'file');
  assert.equal(fs.lstatSync(link).isSymbolicLink(), true);
  await f.wake(0);
  const after = (await f.get('CLAUDE.md')).entry;
  assert.ok(after, '软链不能把家里的CLAUDE误删');
  assert.equal(after.sha256, original);
  assert.equal(fs.lstatSync(link).isSymbolicLink(), true);
  assert.equal(f.read('CLAUDE.md'), '真正的AGENTS');
});

test('普通@AGENTS.md指针文件照内容取，不把它判成软链', async t => {
  const f = await syncFixture(t, 'member', 1);
  await f.baseline('CLAUDE.md', '旧的普通文件');
  await f.set('CLAUDE.md', '@AGENTS.md\n');
  await f.wake(0);
  assert.equal(f.read('CLAUDE.md'), '@AGENTS.md\n');
  assert.equal(fs.lstatSync(path.join(f.targetDir, 'CLAUDE.md')).isSymbolicLink(), false);
});

test('mousecrew技能和.mousecrew不碰；技能单文件和整个目录软链也不当缺席', async t => {
  const f = await syncFixture(t, 'member', 1), owned = '.agents/skills/普通技能/SKILL.md';
  f.local('AGENTS.md', '可送的说明书');
  f.local('.agents/skills/mousecrew-secret/SKILL.md', '不对的内置技能');
  f.local('.mousecrew/private.md', '不对的内部文件');
  await f.baseline(owned, '普通技能原件');
  const list = (await f.client.list()).files.map(value => value.path);
  assert.ok(list.includes(owned), '同一权威读口先看得到该对的技能');
  assert.equal(list.some(file => file.startsWith('.mousecrew/') || file.startsWith('.agents/skills/mousecrew-')), false);
  assert.equal(f.read('.agents/skills/mousecrew-secret/SKILL.md'), '不对的内置技能');
  assert.equal(f.read('.mousecrew/private.md'), '不对的内部文件');
  const original = (await f.get(owned)).entry.sha256, outside = path.join(f.root, '外面文件.md');
  fs.writeFileSync(outside, '软链外面的内容不能送进家');
  const target = path.join(f.targetDir, ...owned.split('/'));
  fs.unlinkSync(target); fs.symlinkSync(outside, target, 'file');
  await f.wake(0); await f.stop(0);
  assert.equal((await f.get(owned)).entry.sha256, original);
  const skills = path.join(f.targetDir, '.agents', 'skills'), moved = path.join(f.root, '移开的技能目录');
  fs.renameSync(skills, moved);
  fs.symlinkSync(moved, skills, process.platform === 'win32' ? 'junction' : 'dir');
  assert.equal(fs.lstatSync(skills).isSymbolicLink(), true);
  await f.wake(0);
  assert.equal((await f.get(owned)).entry.sha256, original);
  assert.equal(fs.readFileSync(outside, 'utf8'), '软链外面的内容不能送进家');
});
