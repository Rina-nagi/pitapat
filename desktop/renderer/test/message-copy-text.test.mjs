import test from 'node:test';
import assert from 'node:assert/strict';
import messageCopyText from '../src/messageCopyText.js';
import messageTimeline from '../src/messageTimeline.js';

for (const [name, message, expected] of [
  ['user original', { role: 'user', text: '  原话\n换行 **保留**  ' }, '  原话\n换行 **保留**  '],
  ['assistant markdown', { role: 'assistant', text: '[链接](https://example.test) `path`' }, '[链接](https://example.test) `path`'],
  ['three text parts exclude tools and thoughts', { turn: { items: [{ type: 'text', text: '**一**' }, { type: 'tool', input: '秘密工具参数', output: '工具输出' }, { type: 'text', text: '[二](https://example.test)' }, { type: 'thought', text: '不是正文' }, { type: 'tool', output: '另一个工具' }, { type: 'text', text: '三\n行' }] } }, '**一**\n\n[二](https://example.test)\n\n三\n行'],
  ['crew group', { role: 'assistant', text: '工单群原文', traces: [{ text: '不复制' }] }, '工单群原文'],
  ['folded home full text', { content: '家里群全文\n'.repeat(200) }, '家里群全文\n'.repeat(200)],
  ['home outgoing delivery is still a message', { content: '待送达原文', delivery: 'sending' }, '待送达原文'],
  ['home system excluded', { content: '系统行', system: true }, null],
  ['image only', { text: '', attachments: [{ name: 'image.png' }] }, null],
  ['home attachment only', { content: '  ', attachments: [{ name: 'file.txt' }] }, null],
  ['process only', { text: '不能退回旧汇总', turn: { items: [{ type: 'tool', text: '工具' }] } }, null],
]) test(name, () => assert.equal(messageCopyText(message), expected));

for (const flag of ['flow', 'washHint', 'compaction', 'separator', 'delivery', 'command', 'commandOutput', 'orderCard', 'meetingRequest']) test(`${flag} is not message body`, () => {
  assert.equal(messageCopyText({ [flag]: true, text: '不可复制的独立行' }), null);
});

test('copy the selected display segment, not its entire original turn', () => {
  const segments = messageTimeline([
    { id: 'turn', role: 'assistant', date: '2026-01-01T00:00:00Z', turn: { items: [{ id: 't1', type: 'text', text: '前段', startedAt: '2026-01-01T00:00:01Z' }, { id: 't2', type: 'text', text: '后段', startedAt: '2026-01-01T00:00:03Z' }] } },
    { id: 'user', role: 'user', text: '插话', date: '2026-01-01T00:00:02Z' },
  ]);
  assert.deepEqual(segments.map(messageCopyText), ['前段', '插话', '后段']);
});
