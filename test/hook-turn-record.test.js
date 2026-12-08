const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { temporaryRoot } = require('./server-cli-fixture.cjs');
const TurnRecord = require('../kit/core/hooks/TurnRecord');

test('这一轮记录是符号链接时追加、认轮次都报错，链到的那份不动；新一轮删掉链接换成普通文件', t => {
  const { root } = temporaryRoot(t);
  const outside = path.join(root, 'outside.txt'), file = path.join(root, 'window.json.turn.jsonl');
  fs.writeFileSync(outside, 'not a record\n');
  try { fs.symlinkSync(outside, file, 'file'); } catch (error) {
    if (error.code === 'EPERM') return t.skip('no symlink privilege');
    throw error;
  }
  const record = new TurnRecord(file, () => {});
  assert.throws(() => record.append('assistant', 'session', [{ type: 'text', text: 'x' }]), /turn record must be a plain file/);
  assert.throws(() => record.stop('session', 'turn', 'x'), /turn record must be a plain file/);
  assert.equal(fs.readFileSync(outside, 'utf8'), 'not a record\n');
  const turn = record.start('session', 'hello');
  assert.equal(fs.lstatSync(file).isSymbolicLink(), false);
  assert.equal(fs.readFileSync(outside, 'utf8'), 'not a record\n');
  assert.equal(record.stop('session', turn, 'done'), file);
});

test('旧记录删不掉时新一轮报错，那份一个字不动（有别的硬链接时链到的也不动）；作废靠调用方的轮次', t => {
  const { root } = temporaryRoot(t);
  const file = path.join(root, 'window.json.turn.jsonl'), other = path.join(root, 'other.txt');
  const record = new TurnRecord(file, () => {});
  const turn = record.start('session', 'old');
  fs.linkSync(file, other);
  const before = fs.readFileSync(file, 'utf8');
  const unlink = fs.unlinkSync;
  t.mock.method(fs, 'unlinkSync', (target, ...rest) => {
    if (target === file) throw Object.assign(new Error('fixture delete denied'), { code: 'EPERM' });
    return unlink(target, ...rest);
  });
  assert.throws(() => record.start('session', 'new'), /fixture delete denied/);
  assert.equal(fs.readFileSync(file, 'utf8'), before);
  assert.equal(fs.readFileSync(other, 'utf8'), before);
  assert.equal(record.belongsTo(turn), true);
});
