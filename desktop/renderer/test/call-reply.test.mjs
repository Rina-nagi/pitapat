import test from 'node:test';
import assert from 'node:assert/strict';
import { mount, load, all, text, failOnConsoleErrors, require } from './dom-harness.mjs';

const React = require('react');
const CallTurn = load('call/CallTurn.jsx');
const { callSummary } = load('call/callSummary.js', '*');

failOnConsoleErrors();

const CODE = 'const a = 1;\n  if (a) {\n    go();\n  }';
const REPLY = `看这里：\n\`\`\`js\n${CODE}\n\`\`\`\n改好了，**很快**。`;
const BEFORE_CODE = REPLY.indexOf('```'), AFTER_CODE = REPLY.indexOf('改');

async function bubble(t, turnText, spokenTo, extra = {}) {
  const view = await mount(React.createElement(CallTurn, { turn: { id: 'm1', side: 'mouse', text: turnText, spokenTo, ...extra }, name: '小鼠', can: { systemSettings: true, voiceSettings: true }, send() {} }));
  t.after(view.unmount);
  return view.container.querySelector('.call-bubble');
}

const unsaidText = node => all(node, '.call-unsaid').map(text).join('');
const caption = (turnText, spokenTo, extra = {}) => callSummary({
  state: { phase: 'speak', startedAt: 1, muted: false, turns: [{ id: 'm1', side: 'mouse', text: turnText, spokenTo, ...extra }] },
  phase: 'speak', name: '小鼠', retract: { shown: false },
}).caption;

test('a fenced code block in the mouse bubble shows as a card with the code verbatim and no fence marks', async t => {
  const node = await bubble(t, REPLY, null);
  const card = node.querySelector('[data-call-card=code]');
  assert.equal(text(card.querySelector('pre code')), CODE);
  assert.equal(text(card.querySelector('.call-card-label')), 'js');
  assert.ok(!text(node).includes('```'));
  assert.equal(text(node.querySelector('strong')), '很快');
  assert.ok(!text(node).includes('**'));
});

test('the card sits with the unsaid words when speech stops before the block and with the said words once speech passes it', async t => {
  const before = await bubble(t, REPLY, BEFORE_CODE);
  assert.ok(before.querySelector('[data-call-card=code]').classList.contains('call-unsaid'));
  assert.ok(unsaidText(before).includes(CODE));
  assert.ok(!unsaidText(before).includes('看这里'));
  assert.ok(before.querySelector('.call-cut'));

  const after = await bubble(t, REPLY, AFTER_CODE);
  assert.ok(!after.querySelector('[data-call-card=code]').classList.contains('call-unsaid'));
  assert.equal(unsaidText(after), '改好了，很快。');
  assert.equal(all(after, '.call-cut').length, 1);
});

test('a code block or table still arriving already shows as a card, never as raw fence or pipe text', async t => {
  for (const partial of ['看这里：\n```js\nconst a', '看这里：\n```', '看这里：\n``', '看这里：\n```js\nconst a\n``']) {
    const node = await bubble(t, partial, 0);
    assert.ok(!text(node).includes('`'), partial);
    assert.equal(text(node.querySelector('.call-reply-text')), '看这里：', partial);
  }
  const growing = await bubble(t, '看这里：\n```js\nconst a', 0);
  assert.equal(text(growing.querySelector('[data-call-card=code] pre')), 'const a');

  const table = await bubble(t, '结果：\n| 名 | 值 |\n|--', 0);
  assert.deepEqual(all(table, '[data-call-card=table] th').map(text), ['名', '值']);
  assert.ok(!text(table).includes('|'));
});

test('a markdown table shows as a table and a url alone on a line shows as a card, a url inside a sentence stays words', async t => {
  const node = await bubble(t, '结果：\n| 名 | 值 |\n|---|--:|\n| a | 1 |\n| b \\| c | 2 |\n\nhttps://example.com/a?b=1\n看看 https://x.y 吧', null);
  assert.deepEqual(all(node, 'th').map(text), ['名', '值']);
  assert.deepEqual(all(node, 'tbody tr').map(row => all(row, 'td').map(text)), [['a', '1'], ['b | c', '2']]);
  assert.equal(text(node.querySelector('[data-call-card=url]')), 'https://example.com/a?b=1');
  assert.equal(text(all(node, '.call-reply-text').at(-1)), '看看 https://x.y 吧');
});

test('a table without leading pipes counts once its delimiter row comes, and a line with a pipe waits for the next line', async t => {
  const head = '你好。名 | 值';
  const waiting = await bubble(t, `${head}\n`, 0);
  assert.equal(text(waiting), '你好。名 ');
  assert.equal(waiting.querySelector('[data-call-card]'), null);

  const table = `${head}\n--- | ---\n甲 | 乙`;
  const node = await bubble(t, table, head.indexOf('名'));
  assert.deepEqual(all(node, 'th').map(text), ['你好。名', '值']);
  assert.deepEqual(all(node, 'tbody td').map(text), ['甲', '乙']);
  assert.ok(node.querySelector('[data-call-card=table]').classList.contains('call-unsaid'));
  const said = await bubble(t, table, table.length);
  assert.ok(!said.querySelector('[data-call-card=table]').classList.contains('call-unsaid'));

  const words = await bubble(t, '| 名 | 值 |\n下一句', null);
  assert.equal(words.querySelector('[data-call-card]'), null);
  assert.ok(text(words).includes('| 名 | 值 |'));

  const settled = await bubble(t, '用 a | b 连起来', 9);
  assert.equal(text(settled), '用 a | b 连起来');
});

test('a reply that will not grow any more shows its whole text instead of holding a tail that waits for more', async t => {
  const reply = '好的。\n两种写法都行：a | b 随你挑。';
  for (const [spokenTo, extra] of [[3, { interrupted: true }], [3, { stopped: true }], [3, { error: { kind: 'speak', message: 'x' } }], [null, {}]]) {
    const node = await bubble(t, reply, spokenTo, extra);
    assert.equal(text(node.querySelector('.call-reply')), reply, JSON.stringify(extra));
    if (spokenTo != null) assert.equal(unsaidText(node), reply.slice(spokenTo));
    assert.equal(caption(reply, spokenTo, extra).text, reply);
  }
  const heading = await bubble(t, '选项 A | B\n---', 0, { interrupted: true });
  assert.equal(heading.querySelector('[data-call-card]'), null);
  assert.ok(text(heading).includes('选项 A | B'));
  const ticks = await bubble(t, '看这里：\n``', null);
  assert.ok(text(ticks).includes('``'));
});

test('markup in the mouse reply is shown as words and never runs', async t => {
  const hostile = '<script>globalThis.callReplyRan = 1</script> <img src=x onerror="globalThis.callReplyRan = 2">\n```\n<img src=y onerror="globalThis.callReplyRan = 3">\n```';
  const node = await bubble(t, hostile, 3);
  assert.equal(node.querySelector('script, img'), null);
  assert.ok(text(node).includes('<script>globalThis.callReplyRan = 1</script>'));
  assert.ok(text(node.querySelector('[data-call-card=code]')).includes('<img src=y'));
  assert.equal(globalThis.callReplyRan, undefined);
});

test('the notch and capsule caption says the screen line instead of the block and keeps said and unsaid in step', () => {
  const before = caption(REPLY, BEFORE_CODE), after = caption(REPLY, AFTER_CODE);
  for (const line of [before, after]) {
    assert.ok(!line.text.includes('`'));
    assert.ok(!line.text.includes('const a'));
    assert.ok(line.text.includes('发在屏幕上了'));
  }
  assert.equal(before.text.slice(before.spokenTo).startsWith('发在屏幕上了'), true);
  assert.equal(after.text.slice(after.spokenTo), '改好了，很快。');

  const table = caption('结果：\n| 名 | 值 |\n|---|---|\n| a | 1 |\n```\nx\n```\n完', 999);
  assert.equal(table.text, '结果：\n发在屏幕上了\n完');
  assert.equal(table.spokenTo, table.text.length);
});
