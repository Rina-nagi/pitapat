const test = require('node:test');
const assert = require('node:assert/strict');
const { PassThrough, Readable } = require('node:stream');
const readCode = require('../bin/server-link-input');

test('stdin reads only first line, TTY prompt is stderr, remaining input is not a second code', async () => {
  const input = new PassThrough();
  input.isTTY = true;
  const stderr = [];
  const read = readCode(input, { write: text => stderr.push(text) });
  input.write('first-code\nsecond-code\n');
  assert.equal(await read, 'first-code');
  assert.match(stderr.join(''), /粘贴.*完整关联码/);
  assert.ok(!stderr.join('').includes('first-code'));
  assert.equal(input.isPaused(), true);
  input.destroy();
});

test('pipe has no prompt and EOF without a line is empty', async () => {
  assert.equal(await readCode(Readable.from([]), { write: () => assert.fail('pipe prompt') }), '');
});
