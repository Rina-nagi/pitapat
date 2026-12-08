'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const Pi = require('../src/lib/runners/pi');
const Claude = require('../src/lib/runners/claude');
const Acp = require('../src/lib/runners/acp');
const Exec = require('../src/lib/runners/exec');

function pipe() {
  const proc = new EventEmitter();
  const writes = [];
  proc.stdin = new EventEmitter();
  proc.stdin.writable = true;
  proc.stdin.write = (...args) => { writes.push(args); return false; };
  proc.stdin.end = () => {};
  proc.stdout = new EventEmitter();
  proc.stderr = new EventEmitter();
  return { proc, writes };
}

const cfg = { id: 'window', workDir: process.cwd(), acp: { provider: 'kiro' }, exec: { command: 'fixture' }, turnHardMs: 1000 };
for (const runner of [Claude, Acp, Exec]) {
  const run = (proc, callback) => {
    const instance = new runner(cfg);
    if (runner === Exec) {
      instance.runTurn({ spawn: () => proc, message: 'prompt', onSignal() {}, onFailure() {}, onWriteError() {}, onPromptWritten: callback });
    } else {
      if (runner === Acp) instance.proc = proc;
      instance.write(proc, 'prompt', [], callback);
    }
  };
  test(`${runner.name}: optional stdin receipt follows completed write, without changing the payload`, () => {
    const normal = pipe();
    run(normal.proc);
    assert.equal(normal.writes.length, 1);
    assert.equal(normal.writes[0].length, 1);
    for (const error of [undefined, Object.assign(new Error('pipe closed'), { code: 'EPIPE' })]) {
      const { proc, writes } = pipe();
      const results = [];
      run(proc, value => results.push(value));
      assert.equal(writes.length, 1);
      const stable = payload => runner === Acp ? { ...JSON.parse(payload), id: 'request' } : payload;
      assert.deepEqual(stable(writes[0][0]), stable(normal.writes[0][0]));
      assert.deepEqual(results, [], 'no receipt just for entering the write method');
      writes[0][1](error);
      assert.deepEqual(results, [error]);
      assert.equal(results.filter(value => !value).length, error ? 0 : 1);
      proc.emit('close', 0);
    }
    normal.proc.emit('close', 0);
  });
}

test('Pi: only the matching accepted prompt acknowledges exactly once, a rejected prompt never does', () => {
  const runner = new Pi(cfg);
  const { proc, writes } = pipe();
  let count = 0;
  const ack = (id, success) => runner.translate({ type: 'response', command: 'prompt', id, success });
  runner.write(proc, 'first', [], () => count++);
  const first = JSON.parse(writes[0][0]).id;
  assert.equal(writes[0].length, 1);
  ack('other', true);
  assert.equal(count, 0);
  ack(first, true);
  ack(first, true);
  assert.equal(count, 1);
  runner.write(proc, 'second', [], () => count++);
  const second = JSON.parse(writes[1][0]).id;
  assert.equal(ack(second, false)[0].type, 'failure');
  ack(second, true);
  assert.equal(count, 1);
  runner.write(proc, 'queued internally', [], () => count++);
  runner.translate({ type: 'response', command: 'prompt', id: JSON.parse(writes[2][0]).id, success: true, data: { disposition: 'queued' } });
  assert.equal(count, 1, 'runner-internal queueing is not delivery');
  runner.write(proc, 'no receipt requested');
  ack(JSON.parse(writes[3][0]).id, true);
  assert.equal(count, 1);
});
