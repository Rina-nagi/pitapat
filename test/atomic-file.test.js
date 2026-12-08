'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { atomicWrite } = require('../src/lib/atomic-file');

function tempDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mousecrew-atomic-file-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test('写成功：读回的内容就是写进去的，默认权限 0o600，目录里不留临时文件', (t) => {
  const dir = tempDir(t);
  const target = path.join(dir, 'state.json');
  fs.writeFileSync(target, 'old');
  atomicWrite(fs, target, '{"ok":true}\n');
  assert.equal(fs.readFileSync(target, 'utf8'), '{"ok":true}\n');
  if (process.platform !== 'win32') assert.equal(fs.statSync(target).mode & 0o777, 0o600);
  assert.deepEqual(fs.readdirSync(dir), ['state.json']);
});

test('传进来的权限照用', { skip: process.platform === 'win32' && '权限位只在 POSIX 上有' }, (t) => {
  const target = path.join(tempDir(t), 'note.txt');
  atomicWrite(fs, target, 'x', 0o644);
  assert.equal(fs.statSync(target).mode & 0o777, 0o644);
});

test('改名那一步抛错：原文件原样还在，临时文件删掉，错误照抛', (t) => {
  const dir = tempDir(t);
  const target = path.join(dir, 'state.json');
  fs.writeFileSync(target, 'old');
  const failing = { ...fs, renameSync: () => { throw Object.assign(new Error('EPERM rename'), { code: 'EPERM' }); } };
  assert.throws(() => atomicWrite(failing, target, 'new'), /EPERM rename/);
  assert.equal(fs.readFileSync(target, 'utf8'), 'old');
  assert.deepEqual(fs.readdirSync(dir), ['state.json']);
});
