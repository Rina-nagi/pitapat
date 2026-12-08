'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { test, assert } = require('./routes-helpers.cjs');
const { syncFixture } = require('./mouse-bodies-fixture.cjs');

test('家本机取下换前刚改了L：直接读回后也不能盖新本机', async t => {
  const f = await syncFixture(t, 'local', 1);
  await f.baseline('AGENTS.md', '共同原件');
  await f.set('AGENTS.md', '家存已改');
  const original = f.mouseFiles.read.bind(f.mouseFiles);
  const intercept = t.mock.method(f.mouseFiles, 'read', async (mouse, paths) => {
    intercept.mock.restore();
    const reply = await original(mouse, paths);
    f.local('AGENTS.md', '直接取回来前刚改的');
    return reply;
  });
  assert.equal((await f.wake(0)).agents, '直接取回来前刚改的');
  assert.equal(Buffer.from((await f.get('AGENTS.md')).content, 'base64').toString(), '家存已改');
});

test('家本机CLAUDE软链不当缺席，H=B也不能删家', async t => {
  const f = await syncFixture(t, 'local', 1);
  await f.baseline('CLAUDE.md', '家存CLAUDE原件');
  const before = (await f.get('CLAUDE.md')).entry.sha256;
  f.local('AGENTS.md', '软链真正指向的');
  const link = path.join(f.targetDir, 'CLAUDE.md');
  fs.unlinkSync(link); fs.symlinkSync(path.join(f.targetDir, 'AGENTS.md'), link, 'file');
  await f.wake(0);
  assert.equal((await f.get('CLAUDE.md')).entry.sha256, before);
  assert.equal(fs.lstatSync(link).isSymbolicLink(), true);
  assert.equal(f.read('CLAUDE.md'), '软链真正指向的');
});

test('家本机@AGENTS普通指针文件照内容直接取', async t => {
  const f = await syncFixture(t, 'local', 1);
  await f.baseline('CLAUDE.md', '旧普通文件');
  await f.set('CLAUDE.md', '@AGENTS.md\n');
  await f.wake(0);
  assert.equal(f.read('CLAUDE.md'), '@AGENTS.md\n');
  assert.equal(fs.lstatSync(path.join(f.targetDir, 'CLAUDE.md')).isSymbolicLink(), false);
});

test('家本机内置和内部文件不对，技能文件及整目录软链也不当缺席', async t => {
  const f = await syncFixture(t, 'local', 1), skill = '.agents/skills/普通/SKILL.md';
  f.local('AGENTS.md', '可送的');
  f.local('.agents/skills/mousecrew-built-in/SKILL.md', '不能对的内置');
  f.local('.mousecrew/private.md', '不能对的内部');
  await f.baseline(skill, '普通技能原件');
  const listed = (await f.client.list()).files.map(value => value.path);
  assert.ok(listed.includes(skill));
  assert.equal(listed.some(file => file.startsWith('.mousecrew/') || file.startsWith('.agents/skills/mousecrew-')), false);
  assert.equal(f.read('.mousecrew/private.md'), '不能对的内部');
  assert.equal(f.read('.agents/skills/mousecrew-built-in/SKILL.md'), '不能对的内置');
  const before = (await f.get(skill)).entry.sha256, outside = path.join(f.root, '家本机软链外面.md');
  fs.writeFileSync(outside, '外面不能送的内容');
  const file = path.join(f.targetDir, ...skill.split('/'));
  fs.unlinkSync(file); fs.symlinkSync(outside, file, 'file');
  await f.wake(0); await f.stop(0);
  assert.equal((await f.get(skill)).entry.sha256, before);
  const directory = path.join(f.targetDir, '.agents', 'skills'), moved = path.join(f.root, '家本机移开的技能');
  fs.renameSync(directory, moved); fs.symlinkSync(moved, directory, process.platform === 'win32' ? 'junction' : 'dir');
  assert.equal(fs.lstatSync(directory).isSymbolicLink(), true);
  await f.wake(0);
  assert.equal((await f.get(skill)).entry.sha256, before);
  assert.equal(fs.readFileSync(outside, 'utf8'), '外面不能送的内容');
});
