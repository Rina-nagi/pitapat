import test from 'node:test';
import assert from 'node:assert/strict';
import { load } from './board-test-harness.mjs';

const words = load('board/thread-words.js', '*');
const groups = [
  { text: '讨论中', key: 'discussing', values: ['discussing', '讨论中', 'idea', '新想法'] },
  { text: '施工中', key: 'building', values: ['building', '施工中', 'doing', '进行中'] },
  { text: '完成', key: 'done', values: ['done', '完成', '已完成'] },
];

test('thread-words displays all aliases, preserves unknown words and leaves empty explicit', () => {
  for (const { text, key, values } of groups) for (const status of values) {
    assert.equal(words.threadStatusText(status), text);
    assert.equal(words.threadStatusClass(status), `status-${key}`);
  }
  for (const status of ['blocked', '待办', 'unknown']) {
    assert.equal(words.threadStatusText(status), status);
    assert.equal(words.threadStatusClass(status), '');
  }
  for (const status of ['', null, undefined]) assert.equal(words.threadStatusText(status), '—');
});

test('waiting to finish requires a building main with a nonempty complete plan', () => {
  const main = { kind: 'main', status: 'building', progress: { done: 2, total: 2 } };
  assert.equal(words.threadAwaitingFinish(main), true);
  for (const status of ['building', '施工中', 'doing', '进行中']) assert.equal(words.threadAwaitingFinish({ ...main, status }), true);
  for (const thread of [
    { ...main, kind: 'branch' }, { ...main, kind: null },
    { ...main, progress: { done: 0, total: 0 } },
    { ...main, progress: { done: 1, total: 2 } },
    { ...main, status: 'discussing' }, { ...main, status: 'done' },
  ]) assert.equal(words.threadAwaitingFinish(thread), false, JSON.stringify(thread));
});
