'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { test, assert, crypto } = require('./routes-helpers.cjs');
const { SKILL_LIMIT, BATCH_LIMIT } = require('../src/lib/mouse-files');
const { TEXT_RESPONSE_LIMIT } = require('../src/lib/HomeConnection');
const docs = require('../src/lib/workspace-docs');
const { syncFixture } = require('./mouse-bodies-fixture.cjs');

test('看冲突前本机文件真被删：返回409且不带服务器绝对路径', async t => {
  const f = await syncFixture(t, 'member', 1);
  await f.conflicted('AGENTS.md');
  f.local('AGENTS.md', null);
  const file = path.join(f.targetDir, 'AGENTS.md'), encoded = JSON.stringify(f.targetDir).slice(1, -1);
  assert.throws(() => fs.openSync(file, 'r'), error => error.code === 'ENOENT' && JSON.stringify(error.message).includes(encoded));
  const reply = await f.target.call('GET', '/api/workspaces/sync-space/docs-sync/conflict?path=AGENTS.md');
  assert.equal(reply.status, 409);
  assert.equal(reply.body.code, 'conflict_changed');
  assert.equal(JSON.stringify(reply.body).includes(encoded), false);
});

test('skill留底真失败时不换不删，别的照对，下一回留底恢复才能换', async t => {
  const f = await syncFixture(t, 'member', 1), skill = '.agents/skills/留底/SKILL.md';
  await f.baseline(skill, '必须保住的原件');
  await f.set(skill, '家里的新技能');
  await f.set('AGENTS.md', '另份照取');
  const backup = t.mock.method(docs, 'backup', () => {
    throw Object.assign(new Error('旧文件留底失败，原文件没有改。'), { statusCode: 409, code: 'history_unavailable' });
  });
  assert.equal((await f.wake(0)).agents, '另份照取');
  assert.equal(f.read(skill), '必须保住的原件');
  assert.ok(f.flows.some(value => value.showInConversation && value.text.includes(skill) && value.text.includes('留底失败')));
  backup.mock.restore();
  await f.stop(0); await f.wake(0);
  assert.equal(f.read(skill), '家里的新技能');
  assert.ok(f.backups().some(value => value.name.startsWith('mousecrew-doc--skill--') && value.content === '必须保住的原件'));
});

test('接近8MiB原文能分批穿过真实4Mi字符桥，不在base64回包处截断', async t => {
  const f = await syncFixture(t, 'member', 1), bytes = SKILL_LIMIT - 128;
  const files = Array.from({ length: Math.floor(BATCH_LIMIT / SKILL_LIMIT) }, (_, index) => `.agents/skills/大批-${index}/SKILL.md`);
  const hashes = new Map();
  for (const [index, file] of files.entries()) hashes.set(file, await f.set(file, Buffer.alloc(bytes, 97 + index)));
  const payloads = [], read = f.mouseFiles.read.bind(f.mouseFiles);
  t.mock.method(f.mouseFiles, 'read', async (mouse, paths) => {
    const value = await read(mouse, paths);
    payloads.push({ paths: [...paths], characters: JSON.stringify(value).length });
    return value;
  });
  await assert.rejects(f.target.ctx.homeBridge.requestData('POST', '/api/mouse-files/mouse-m/read', { paths: files }), { code: 'response_too_large' });
  assert.equal(payloads.length, 1);
  assert.ok(payloads[0].characters > TEXT_RESPONSE_LIMIT, '先用同一真实输入证明字符门会响');
  payloads.length = 0;
  await f.wake(0);
  assert.ok(payloads.length > 1);
  assert.ok(payloads.every(value => value.characters <= TEXT_RESPONSE_LIMIT));
  assert.deepEqual(payloads.flatMap(value => value.paths).sort(), [...files].sort());
  for (const file of files) {
    const content = fs.readFileSync(path.join(f.targetDir, ...file.split('/')));
    assert.equal(content.length, bytes);
    assert.equal(crypto.createHash('sha256').update(content).digest('hex'), hashes.get(file));
  }
  assert.equal((await f.status()).error, null);
});

test('家本机两边相同只记B，下次家改照取且不用HTTP绕回自己', async t => {
  const f = await syncFixture(t, 'local', 1);
  await f.baseline('AGENTS.md', '家本机相同那份');
  await f.set('AGENTS.md', '家本机后来改');
  assert.equal((await f.wake(0)).agents, '家本机后来改');
  assert.ok(f.backups().some(value => value.content === '家本机相同那份'));
});
