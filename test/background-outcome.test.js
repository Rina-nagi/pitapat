const test = require('node:test');
const assert = require('node:assert');
const backgroundOutcome = require('../src/lib/background-outcome');

const CLAUDE_ENDINGS = [
  ['completed', 'Background command "npm test" completed (exit code 0)', { outcome: 'ok', exitCode: 0 }],
  ['completed', 'Background command "ls *.gone" completed (exit code 1: No matches found)', { outcome: 'ok', exitCode: 1 }],
  ['failed', 'Background command "npm test" failed with exit code 1', { outcome: 'exit_error', exitCode: 1 }],
  ['failed', 'Monitor "watch logs" script failed (exit 1)', { outcome: 'exit_error', exitCode: 1 }],
  ['killed', 'Background command "sleep 600" was stopped', { outcome: 'stopped', exitCode: null }],
  ['killed', 'Agent "review" was stopped by Claude', { outcome: 'stopped', exitCode: null }],
  ['killed', 'Background command "sleep 600" was stopped after reaching its background time limit', { outcome: 'timed_out', exitCode: null }],
  ['stopped', "Background shell command didn't finish before the previous session ended", { outcome: 'stopped', exitCode: null }],
  ['failed', "Background agent \"review\" didn't finish before the previous session ended", { outcome: 'stopped', exitCode: null }],
  ['failed', '', { outcome: 'exit_error', exitCode: null }],
  ['completed', 'something the runner never said before', { outcome: 'ok', exitCode: null }],
];

for (const [status, summary, expected] of CLAUDE_ENDINGS) {
  test(`claude ${status} "${summary.slice(0, 50)}" ends as ${expected.outcome}`, () => {
    assert.deepEqual(backgroundOutcome({ kind: 'agent', status, summary }), { ...expected, failedTests: null });
  });
}

const PI_ENDINGS = [
  ['completed', 0, 'ok', 0],
  ['failed', 1, 'exit_error', 1],
  ['timed_out', null, 'timed_out', null],
  ['output_limit', null, 'output_limit', null],
  ['stopped', null, 'stopped', null],
];

for (const [status, exitCode, outcome, expectedCode] of PI_ENDINGS) {
  test(`pi ${status} with exit code ${exitCode} ends as ${outcome}`, () => {
    assert.deepEqual(backgroundOutcome({ kind: 'pi', status, exitCode }),
      { outcome, exitCode: expectedCode, failedTests: null });
  });
}

test('a node test runner summary turns a non-zero exit into tests_failed', () => {
  const tail = 'not ok 1 - a\not ok 2 - b\nℹ fail 3\nℹ pass 10\n';
  assert.deepEqual(backgroundOutcome({ kind: 'pi', status: 'failed', exitCode: 1 }, tail),
    { outcome: 'tests_failed', exitCode: 1, failedTests: 3 });
});

test('tap, pytest, jest and vitest summaries are read too', () => {
  const cases = [
    ['TAP version 13\n# fail 2\n', 2],
    ['========================= 1 failed, 24 passed in 0.42s =========================', 1],
    ['Tests:       2 failed, 3 passed, 5 total', 2],
    ['Tests  4 failed | 9 passed (13)', 4],
  ];
  for (const [tail, failedTests] of cases) {
    assert.equal(backgroundOutcome({ kind: 'agent', status: 'failed', summary: 'failed with exit code 1' }, tail).failedTests, failedTests);
  }
});

test('a zero failure count is an error exit, not a test failure', () => {
  assert.deepEqual(backgroundOutcome({ kind: 'pi', status: 'failed', exitCode: 1 }, 'ℹ fail 0\nℹ pass 10\n'),
    { outcome: 'exit_error', exitCode: 1, failedTests: null });
});

test('a non-zero exit with an unreadable tail stays an error exit', () => {
  assert.deepEqual(backgroundOutcome({ kind: 'pi', status: 'failed', exitCode: 2 }, 'boom\n'),
    { outcome: 'exit_error', exitCode: 2, failedTests: null });
  assert.deepEqual(backgroundOutcome({ kind: 'pi', status: 'failed', exitCode: 2 }, null),
    { outcome: 'exit_error', exitCode: 2, failedTests: null });
});

test('a clean exit never reads the tail', () => {
  assert.deepEqual(backgroundOutcome({ kind: 'pi', status: 'completed', exitCode: 0 }, 'ℹ fail 3\n'),
    { outcome: 'ok', exitCode: 0, failedTests: null });
});

test('claude keeps a completed exit code 1 as ok and reads no tests', () => {
  const signal = { kind: 'agent', status: 'completed', summary: 'completed (exit code 1: No matches found)' };
  assert.deepEqual(backgroundOutcome(signal, 'Tests:       1 failed'), { outcome: 'ok', exitCode: 1, failedTests: null });
});
test('plain errors that merely say "failed" are not test summaries', () => {
  const cases = [
    'Backup: 4 failed to upload\nBackup: 2 failed to upload\n',
    '3 failed to connect, retrying\n',
    'ℹ failed to start\nℹ failover done\n',
    'Tests: not a number failed\n',
    '== 5 failed\n',
  ];
  for (const tail of cases) {
    assert.deepEqual(backgroundOutcome({ kind: 'pi', status: 'failed', exitCode: 1 }, tail),
      { outcome: 'exit_error', exitCode: 1, failedTests: null }, tail);
  }
});

test('a command name carrying its own exit code does not decide the real one', () => {
  const summary = 'Background command "step (exit code 0)" failed with exit code 1';
  assert.deepEqual(backgroundOutcome({ kind: 'agent', status: 'failed', summary }, 'ℹ fail 2\n'),
    { outcome: 'tests_failed', exitCode: 1, failedTests: 2 });
});

test('a task name carrying a stop phrase does not overrule the real ending', () => {
  const stoppedName = 'Background command "sleep 600 was stopped after reaching its background time limit" failed with exit code 1';
  assert.deepEqual(backgroundOutcome({ kind: 'agent', status: 'failed', summary: stoppedName }),
    { outcome: 'exit_error', exitCode: 1, failedTests: null });
  const sessionName = 'Background command "didn\'t finish before the previous session ended" completed (exit code 0)';
  assert.deepEqual(backgroundOutcome({ kind: 'agent', status: 'completed', summary: sessionName }),
    { outcome: 'ok', exitCode: 0, failedTests: null });
});

test('pi failing without an exit code is an error exit and never reads the tail', () => {
  assert.deepEqual(backgroundOutcome({ kind: 'pi', status: 'failed', exitCode: null }, 'ℹ fail 2\n'),
    { outcome: 'exit_error', exitCode: null, failedTests: null });
  assert.deepEqual(backgroundOutcome({ kind: 'pi', status: 'failed' }, 'ℹ fail 2\n'),
    { outcome: 'exit_error', exitCode: null, failedTests: null });
});

test('the last matching summary wins when the log repeats one', () => {
  const tail = 'ℹ fail 7\nℹ pass 1\n... rerun ...\nℹ fail 2\nℹ pass 5\n';
  assert.equal(backgroundOutcome({ kind: 'pi', status: 'failed', exitCode: 1 }, tail).failedTests, 2);
});

const CRLF_TEST_SUMMARIES = [
  'not ok 1 - a\r\nnot ok 2 - b\r\nℹ fail 3\r\nℹ pass 10\r\n',
  'TAP version 13\r\n# fail 2\r\n',
  '========================= 1 failed, 24 passed in 0.42s =========================\r\n',
  'Tests:       2 failed, 3 passed, 5 total\r\n',
  'Tests  4 failed | 9 passed (13)\r\n',
];

test('windows line endings read the five test summaries the same as unix ones', () => {
  const expected = [3, 2, 1, 2, 4];
  CRLF_TEST_SUMMARIES.forEach((tail, index) => {
    assert.equal(backgroundOutcome({ kind: 'pi', status: 'failed', exitCode: 1 }, tail).failedTests,
      expected[index], tail);
  });
});

const CRLF_CLAUDE_ENDINGS = [
  ['failed', 'Background command "npm test" failed with exit code 1\r\n', 'exit_error', 1],
  ['failed', 'Monitor "watch logs" script failed (exit 1)\r\n', 'exit_error', 1],
  ['completed', 'Background command "npm test" completed (exit code 0)\r\n', 'ok', 0],
  ['completed', 'Background command "ls *.gone" completed (exit code 1: No matches found)\r\n', 'ok', 1],
  ['killed', 'Background command "sleep 600" was stopped\r\n', 'stopped', null],
  ['killed', 'Background command "sleep 600" was stopped after reaching its background time limit\r\n', 'timed_out', null],
  ['stopped', "Background shell command didn't finish before the previous session ended\r\n", 'stopped', null],
];

test('windows line endings read the claude endings the same as unix ones', () => {
  for (const [status, summary, outcome, exitCode] of CRLF_CLAUDE_ENDINGS) {
    assert.deepEqual(backgroundOutcome({ kind: 'agent', status, summary }),
      { outcome, exitCode, failedTests: null }, summary);
  }
});

test('a plain error on a windows line ending stays an error exit', () => {
  assert.deepEqual(backgroundOutcome({ kind: 'pi', status: 'failed', exitCode: 1 }, 'Backup: 4 failed to upload\r\n'),
    { outcome: 'exit_error', exitCode: 1, failedTests: null });
});

test('a windows pi task that stopped without an exit code is an error exit', () => {
  assert.deepEqual(backgroundOutcome({ kind: 'pi', status: 'failed', exitCode: null }, 'ℹ fail 2\r\n'),
    { outcome: 'exit_error', exitCode: null, failedTests: null });
});

test('summary-shaped lines that are really configuration errors are not test summaries', () => {
  const cases = [
    'Tests: 4 failed to load configuration\n',
    'Tests: 4 failed to load configuration\r\n',
    '=== 4 failed to upload ===\n',
    '=== 4 failed to upload ===\r\n',
    'Tests  4 failed to boot | retrying\n',
    'ℹ fail 4 failed to start\n',
    '# fail 4 failed to start\n',
  ];
  for (const tail of cases) {
    assert.deepEqual(backgroundOutcome({ kind: 'pi', status: 'failed', exitCode: 1 }, tail),
      { outcome: 'exit_error', exitCode: 1, failedTests: null }, tail);
  }
});

test('a pytest summary with nothing passing still counts its failed tests', () => {
  assert.equal(backgroundOutcome({ kind: 'pi', status: 'failed', exitCode: 1 },
    '==================== 1 failed in 0.31s ====================\n').failedTests, 1);
});
