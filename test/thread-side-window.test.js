'use strict';

const test = require('node:test');
const assert = require('node:assert');
const { threadSideWindow } = require('../src/lib/thread-side-window');

test('finds the side holding a branch or its parent, including a discussing thread', () => {
  const main = { id: 'main' };
  const side = { id: 'side', side: { branch: 'Mouse · topic', parentThread: 'topic', collected: true } };
  const discussing = { id: 'discussing', side: { branch: 'discuss', parentThread: 'discuss' } };
  const windows = [main, side, discussing];
  assert.equal(threadSideWindow(windows, 'Mouse · topic'), side);
  assert.equal(threadSideWindow(windows, 'topic'), side);
  assert.equal(threadSideWindow(windows, 'discuss'), discussing);
  assert.equal(threadSideWindow(windows, 'other'), null);
  assert.equal(threadSideWindow([main], 'topic'), null);
  assert.equal(threadSideWindow([], 'topic'), null);
});
