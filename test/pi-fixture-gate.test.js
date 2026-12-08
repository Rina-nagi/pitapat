'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { checkPiFixtures, testSources } = require('./fixtures/pi-fixture-gate');

const file = 'test/new-pi.test.js';
const factory = 'test/fixtures/pi-fixture.js';
const fakeProcessSource = [
  'const proc = new EventEmitter();',
  'proc.say = event => {',
  "  proc.stdout.write(JSON.stringify(event) + '\\n');",
  '};',
].join('\n');
const signalSource = type => [
  '  runtime._handleSignal(',
  '    {',
  `      type: '${type}',`,
  '    },',
  '  );',
].join('\n');

test('Pi process fixtures and runner signals use the shared factory', () => {
  const issues = checkPiFixtures(testSources(path.resolve(__dirname, '..')));
  assert.deepEqual(issues, [], issues.join('\n'));
});

test('the fixture gate reports the file and line of a new handwritten process or signal', () => {
  const sources = [{ file, source: fakeProcessSource }];
  for (const type of ['delta', 'done', 'failure', 'tool', 'thinking']) {
    sources.push({ file: `test/${type}.test.js`, source: signalSource(type) });
  }
  assert.deepEqual(checkPiFixtures(sources, 'cap 0'), [
    `${file}:2 用 ${factory}`,
    ...['delta', 'done', 'failure', 'tool', 'thinking'].map(type => `test/${type}.test.js:1 用 ${factory}`),
  ]);
});

test('the fixture gate checks the outer signal type regardless of property order', () => {
  const source = properties => ['runtime._handleSignal(', `{${properties}});`].join('\n');
  const reordered = source(`text: 'bye', /* field order */ 'type': 'done'`);
  const nested = source(`details: { type: 'done', text: 'bye' }, type: 'context'`);
  assert.deepEqual(checkPiFixtures([{ file, source: reordered }], 'cap 0'), [`${file}:1 用 ${factory}`]);
  assert.deepEqual(checkPiFixtures([{ file, source: nested }], 'cap 0'), []);
});

test('the fixture gate reports handwritten JSON output from a named say function', () => {
  const source = [
    'proc.say = function say(event) {',
    "  return proc.stdout.write(JSON.stringify(event) + '\\n');",
    '};',
  ].join('\n');
  assert.deepEqual(checkPiFixtures([{ file, source }], 'cap 0'), [`${file}:1 用 ${factory}`]);
});

test('the fixture gate permits old entries to shrink but not grow', () => {
  const debt = `cap 1\nprocess ${file} 1`;
  assert.deepEqual(checkPiFixtures([{ file, source: '' }], debt), []);
  assert.deepEqual(checkPiFixtures([{ file, source: `${fakeProcessSource}\n${fakeProcessSource}` }], debt), [
    `${file}:6 用 ${factory}`,
  ]);
  assert.throws(() => checkPiFixtures([], `cap 1\nprocess ${file} 2`), /旧账第 2 行读坏：超过旧账总上限/);
});

test('a malformed debt entry or missing debt cap is a ledger error, not a source violation', () => {
  const sources = [{ file, source: fakeProcessSource }];
  assert.throws(() => checkPiFixtures(sources, `cap 1\nprocess ${file} one`), /旧账第 2 行读坏/);
  assert.throws(() => checkPiFixtures(sources, `process ${file} 1`), /旧账第 1 行读坏：缺有效上限/);
});
