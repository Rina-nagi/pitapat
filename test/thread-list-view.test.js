const test = require('node:test');
const assert = require('node:assert/strict');
const { threadListView } = require('../src/lib/thread-list-view');

const row = (over) => ({
  name: 'a', status: 'building', owner: 'm', goal_head: 'g', next: 'n'.repeat(200), space: 'public',
  plan: [{ text: 'x'.repeat(5000) }], log: [{ what: 'y'.repeat(5000) }], goal: 'z'.repeat(5000), ...over,
});

test('the roster keeps what picks a thread and drops what thread_show carries', () => {
  const [one] = threadListView([row()]);
  assert.equal(one.name, 'a');
  assert.equal(one.status, 'building');
  assert.equal(one.goal_head, 'g');
  assert.equal(one.next.length, 60);
  for (const key of ['plan', 'log', 'goal']) assert.equal(key in one, false);
});

test('finished threads stay out unless asked for', () => {
  const rows = [row(), row({ name: 'b', status: 'done' }), row({ name: 'c', status: 'discussing' })];
  assert.deepEqual(threadListView(rows).map((r) => r.name), ['a', 'c']);
  assert.deepEqual(threadListView(rows, { done: true }).map((r) => r.name), ['a', 'b', 'c']);
});

test('80 long live threads fit in what Pi shows of a tool result', () => {
  const rows = Array.from({ length: 80 }, (_, i) => row({ name: `壳子 · 第 ${i} 条很长的线名字`, goal_head: '目标'.repeat(30), next: '下一步'.repeat(40), project: '77cf0ca6', parent: '壳子 · 一条很长的主线的名字', owner: 'planner' }));
  assert.ok(Buffer.byteLength(JSON.stringify(threadListView(rows))) < 50 * 1024);
});

test('a reply that is not a list passes through untouched', () => {
  const reply = { threads: [] };
  assert.equal(threadListView(reply), reply);
});
