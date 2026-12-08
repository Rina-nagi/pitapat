'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const searchEntries = require('../kit/core/memory/searchEntries');

const entry = (id, fields) => ({ id, status: 'current', content: '', title: null, focus: null,
  triggers: [], aliases: [], ...fields });

test('记忆搜索匹配指定字段，不区分大小写，维持原顺序，最多五条', () => {
  const entries = [entry(99, { status: 'review', title: 'Hello' }), entry(4, { title: 'Hello, title' }),
    entry(3, { content: 'HELLO, content' }), entry(7, { focus: 'hello, focus' }),
    entry(8, { triggers: ['hEllo trigger'] }), entry(5, { aliases: ['Hey, hEllo'] }),
    entry(2, { content: 'hello beyond limit' })];
  assert.deepEqual(searchEntries(entries, ' eLlO ').map(item => item.id), [4, 3, 7, 8, 5]);
  assert.deepEqual(searchEntries([entry(1, { quote: 'Hello', antiTriggers: ['Hello'] })], 'hello'), []);
});
