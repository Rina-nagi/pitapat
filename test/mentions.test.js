const test = require('node:test');
const assert = require('node:assert');
const { mentionsIn } = require('../src/lib/mentions');

const names = ['饭团', '饭团 · 压缩和换窗', '梨'];

test('the longest name after each @ wins', () => {
  assert.deepEqual(mentionsIn('@饭团 · 压缩和换窗 看一下', names), ['饭团 · 压缩和换窗']);
  assert.deepEqual(mentionsIn('@饭团 看一下', names), ['饭团']);
  assert.deepEqual(mentionsIn('@饭团 · 压缩和换窗 和 @饭团 都看', names), ['饭团 · 压缩和换窗', '饭团']);
});

test('a partial long name still resolves to the short one', () => {
  assert.deepEqual(mentionsIn('@饭团 · 压缩', names), ['饭团']);
});

test('a name never asks for a boundary after it — Chinese has none', () => {
  assert.deepEqual(mentionsIn('@饭团们', names), ['饭团']);
});

test('adjacent mentions each resolve on their own', () => {
  assert.deepEqual(mentionsIn('@梨@饭团', names), ['梨', '饭团']);
});

test('a bare name without @ is not a mention', () => {
  assert.deepEqual(mentionsIn('饭团 · 压缩和换窗', names), []);
});

test('matching is case-insensitive by default, strict when asked', () => {
  assert.deepEqual(mentionsIn('@ARCH see this', ['arch']), ['arch']);
  assert.deepEqual(mentionsIn('@ARCH see this', ['arch'], { caseSensitive: true }), []);
  assert.deepEqual(mentionsIn('@arch see this', ['arch'], { caseSensitive: true }), ['arch']);
});
