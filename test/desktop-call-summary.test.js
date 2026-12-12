const test = require('node:test');
const assert = require('node:assert/strict');
const callSummary = require('../desktop/main/callSummary');

const VALID = Object.freeze({
  phase: 'speaking', label: '在说', tone: null, startedAt: 1765300000000, muted: false, speaking: true,
  caption: { who: '小鼠', side: 'mouse', text: '今天下雨了', spokenTo: 3 },
  controls: { mute: true, retract: 'on', ended: false },
});

test('a call summary from the call window passes through with exactly its eight fields', () => {
  assert.deepEqual(callSummary(VALID), VALID);
  assert.deepEqual(callSummary({ ...VALID, caption: null, startedAt: null, tone: 'bad' }), { ...VALID, caption: null, startedAt: null, tone: 'bad' });
  assert.deepEqual(callSummary({ ...VALID, caption: { ...VALID.caption, spokenTo: null } }).caption.spokenTo, null);
});

test('a call summary with extra, missing or ill-typed fields is refused', () => {
  const { muted: _muted, ...missing } = VALID;
  for (const [name, input] of [
    ['extra field', { ...VALID, extra: 1 }],
    ['missing field', missing],
    ['not an object', 'speaking'],
    ['array', [VALID]],
    ['unknown tone', { ...VALID, tone: 'red' }],
    ['muted as string', { ...VALID, muted: 'false' }],
    ['startedAt NaN', { ...VALID, startedAt: Number.NaN }],
    ['long label', { ...VALID, label: 'x'.repeat(65) }],
    ['caption extra field', { ...VALID, caption: { ...VALID.caption, html: '<b>' } }],
    ['caption unknown side', { ...VALID, caption: { ...VALID.caption, side: 'cat' } }],
    ['caption too long', { ...VALID, caption: { ...VALID.caption, text: 'x'.repeat(401) } }],
    ['spokenTo past the text', { ...VALID, caption: { ...VALID.caption, spokenTo: 6 } }],
    ['spokenTo fraction', { ...VALID, caption: { ...VALID.caption, spokenTo: 1.5 } }],
    ['controls missing', { ...VALID, controls: { mute: true, retract: 'on' } }],
    ['retract unknown', { ...VALID, controls: { ...VALID.controls, retract: 'yes' } }],
  ]) assert.equal(callSummary(input), null, name);
});
