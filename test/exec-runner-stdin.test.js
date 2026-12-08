const test = require('node:test');
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const { EventEmitter } = require('node:events');
const { PassThrough } = require('node:stream');
const ExecRunner = require('../src/lib/runners/exec');

// Far past the pipe buffer, so a command that exits without reading always hits EPIPE
// instead of winning or losing a race on a small write.
const OVER_PIPE_BUFFER = 'x'.repeat(1024 * 1024);

function runner(command, args = []) {
  return new ExecRunner({ exec: { command, args }, workDir: process.cwd(), turnHardMs: 10000 });
}

function runTurn(command, args, spawnFn = spawn) {
  return new Promise((resolve) => {
    const seen = { done: 0, failure: 0, writeError: 0, code: null };
    runner(command, args).runTurn({
      spawn: spawnFn,
      message: OVER_PIPE_BUFFER,
      onSignal: (signal) => {
        if (signal.type === 'done') { seen.done += 1; resolve(seen); }
      },
      onFailure: () => { seen.failure += 1; resolve(seen); },
      onWriteError: (error) => { seen.writeError += 1; seen.code = error.code; resolve(seen); },
    });
  });
}

// A command that exits without reading stdin: node itself, told to exit at once. It is the
// one executable both hosts have at a known path (/usr/bin/true does not exist on Windows).
const EXIT_ZERO = [process.execPath, ['-e', 'process.exit(0)']];
const EXIT_ONE = [process.execPath, ['-e', 'process.exit(1)']];

test('a command that exits 0 without reading its input finishes the turn', async () => {
  assert.deepEqual(await runTurn(...EXIT_ZERO), { done: 1, failure: 0, writeError: 0, code: null });
});

test('a command that exits non-zero without reading its input fails by its exit code, not by EPIPE', async () => {
  assert.deepEqual(await runTurn(...EXIT_ONE), { done: 0, failure: 1, writeError: 0, code: null });
});

test('a closed input reported as EOF (Windows) still lets the exit code decide the turn', async () => {
  const fakeSpawn = () => {
    const proc = new EventEmitter();
    proc.stdin = new PassThrough();
    proc.stdout = new PassThrough();
    proc.stderr = new PassThrough();
    proc.kill = () => {};
    setImmediate(() => {
      proc.stdin.destroy(Object.assign(new Error('end of file'), { code: 'EOF' }));
      setImmediate(() => proc.emit('close', 0));
    });
    return proc;
  };
  assert.deepEqual(await runTurn('/not/run', [], fakeSpawn), { done: 1, failure: 0, writeError: 0, code: null });
});

test('any other stdin error fails the turn as a write error', async () => {
  const fakeSpawn = () => {
    const proc = new EventEmitter();
    proc.stdin = new PassThrough();
    proc.stdout = new PassThrough();
    proc.stderr = new PassThrough();
    proc.kill = () => {};
    setImmediate(() => proc.stdin.destroy(Object.assign(new Error('disk gone'), { code: 'EIO' })));
    return proc;
  };
  assert.deepEqual(await runTurn('/not/run', [], fakeSpawn), { done: 0, failure: 0, writeError: 1, code: 'EIO' });
});
