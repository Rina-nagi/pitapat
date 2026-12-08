'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { ownPrivateThreadHint } = require('../src/lib/thread-hints');
const { HINTS } = require('../src/lib/thread-rules');

const own = (status, next = '下一步') => ({
  space: 'private', owner: 'mouse-a', status, next,
});

test('own private thread hints follow next first, then the private lifecycle', () => {
  assert.equal(ownPrivateThreadHint(own('idea'), 'mouse-a'), HINTS.own_private_idea);
  assert.equal(ownPrivateThreadHint(own('doing'), 'mouse-a'), HINTS.own_private_doing);
  assert.equal(ownPrivateThreadHint(own('idea', '  '), 'mouse-a'), HINTS.tick_private);
  assert.equal(ownPrivateThreadHint(own('doing', ''), 'mouse-a'), HINTS.tick_private);
  assert.equal(ownPrivateThreadHint(own('done', ''), 'mouse-a'), null);
  assert.equal(ownPrivateThreadHint(own('done'), 'mouse-a'), null);
});

test('public, other-owner, and human reads never receive a private-thread hint', () => {
  assert.equal(ownPrivateThreadHint({ ...own('idea'), space: 'public' }, 'mouse-a'), null);
  assert.equal(ownPrivateThreadHint(own('idea'), 'mouse-b'), null);
  assert.equal(ownPrivateThreadHint(own('idea'), null), null);
});
