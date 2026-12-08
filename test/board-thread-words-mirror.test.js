const test = require('node:test');
const assert = require('node:assert/strict');
const source = require('../src/lib/side-threads');

// The renderer cannot import src/, so thread-words.js keeps its own copy of these
// three checks. This lives at the root because only the root can see both sides.
const STATUSES = [
  'discussing', '讨论中', 'idea', '新想法',
  'building', '施工中', 'doing', '进行中',
  'done', '完成', '已完成',
  '待办', 'blocked', 'unknown', '', null, undefined,
];

for (const name of ['threadDiscussing', 'threadBuilding', 'threadFinished']) {
  test(`thread-words mirrors live source ${name}`, async () => {
    const words = await import('../desktop/renderer/src/board/thread-words.js');
    assert.equal(typeof source[name], 'function');
    for (const status of STATUSES) {
      assert.equal(words[name]({ status }), source[name]({ status }), `${name}: ${status}`);
    }
    assert.equal(words[name](null), source[name](null));
  });
}
