const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const windowsProcessStop = require('../kit/core/background/windowsProcessStop');

const marker = '12345678-1234-1234-1234-123456789abc';
const command = { pid: 100, startedAt: '2026-01-01T00:00:01.000Z', groupId: 200, marker };
const group = (...rows) => rows.map(([pid, winpid, owned = 1]) => `${pid} 1 200 ${winpid} ${owned}`).join('\n');
const row = (pid, kind = 'msys') => ({ pid, ppid: 1, birthMs: 1, birthTicks: String(pid), kind });

function run(t, responses) {
  t.mock.method(fs, 'accessSync', () => {});
  const old = process.env.SystemRoot;
  process.env.SystemRoot = 'C:/Windows';
  t.after(() => { if (old === undefined) delete process.env.SystemRoot; else process.env.SystemRoot = old; });
  const steps = windowsProcessStop(command);
  const calls = [];
  let next = steps.next();
  for (const response of responses) {
    assert.equal(next.done, false);
    calls.push(next.value);
    next = steps.next({ status: 0, stdout: response, stderr: '' });
  }
  assert.equal(next.done, true);
  return { result: next.value, calls };
}

test('a group changing to another owned process is resampled and stopped', t => {
  const first = group([200, 300]);
  const second = group([200, 301]);
  const { result, calls } = run(t, [first, JSON.stringify([row(300)]), second,
    second, JSON.stringify([row(301, 'native')]), second, '', '', '', JSON.stringify([])]);
  assert.deepEqual(result, { stopped: true });
  assert.ok(calls.some(call => call.args[0] === '/F' && call.args.includes('301')));
});

test('a group containing an unowned process is not stopped', t => {
  const { result, calls } = run(t, [group([200, 300], [201, 301, 0]), JSON.stringify([row(300), row(301)])]);
  assert.equal(result.stopped, false);
  assert.match(result.reason, /证明不了属于这条命令/);
  assert.equal(calls.length, 2);
});

test('a group that keeps changing stops retrying without killing', t => {
  const a = group([200, 300]);
  const b = group([200, 301]);
  const { result, calls } = run(t, [a, JSON.stringify([row(300)]), b,
    b, JSON.stringify([row(301)]), a, a, JSON.stringify([row(300)]), b]);
  assert.equal(result.stopped, false);
  assert.match(result.reason, /在读表期间变化/);
  assert.equal(calls.length, 9);
});
