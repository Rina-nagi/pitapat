const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const path = require('node:path');
const express = require('express');
const { createHostPrerequisites, parsePythonCheck } = require('../src/lib/host-prerequisites');
const { createServicesRouter } = require('../src/routes/services');

const BIN = path.resolve(__dirname, '..', 'bin');
const ENV = { PATH: '/usr/bin:/bin' };

function answered(stdout) {
  return { runCommand: async () => ({ stdout, stderr: '' }) };
}

function refused(stdout) {
  return async () => { throw Object.assign(new Error('command failed'), { code: 1, stdout, stderr: '' }); };
}

function probing(platform, overrides = {}) {
  const calls = [];
  const read = createHostPrerequisites({
    platform, environment: ENV,
    findGitBash: () => 'C:\\Git\\bin\\bash.exe',
    runCommand: async (command, args, options) => { calls.push({ command, args, options }); return { stdout: 'ok 3.9.6\n', stderr: '' }; },
    ...overrides,
  });
  return { read, calls };
}

test('every Python check line maps to its state and version', () => {
  assert.deepEqual(parsePythonCheck('ok 3.9.6\n'), { state: 'ok', version: '3.9.6' });
  assert.deepEqual(parsePythonCheck('old 3.8.10\n'), { state: 'old', version: '3.8.10' });
  assert.deepEqual(parsePythonCheck('broken\n'), { state: 'broken' });
  assert.deepEqual(parsePythonCheck('missing\n'), { state: 'missing' });
  assert.equal(parsePythonCheck('Traceback (most recent call last)\n'), null);
  assert.equal(parsePythonCheck(''), null);
});

test('the probe runs the launcher through sh with the repo bin/ in front of PATH', async () => {
  const { read, calls } = probing('linux');
  const value = await read();
  assert.deepEqual(value, { platform: 'linux', gitBash: null, python: { state: 'ok', version: '3.9.6' } });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].command, '/bin/sh');
  assert.deepEqual(calls[0].args, ['-c', 'mousecrew-tool --check-python']);
  assert.equal(calls[0].options.timeout, 15_000);
  assert.equal(calls[0].options.env.PATH, `${BIN}${path.delimiter}/usr/bin:/bin`);
});

test('Windows needs Git Bash to probe and never reports a found Git Bash it could not run', async () => {
  const withGit = probing('win32');
  assert.deepEqual(await withGit.read(), { platform: 'win32', gitBash: { found: true }, python: { state: 'ok', version: '3.9.6' } });
  assert.equal(withGit.calls[0].command, 'C:\\Git\\bin\\bash.exe');
  const without = probing('win32', {
    findGitBash: () => { throw new Error('no Git Bash'); },
    runCommand: async () => { throw new Error('must not probe without Git Bash'); },
  });
  assert.deepEqual(await without.read(), { platform: 'win32', gitBash: { found: false }, python: { state: 'unknown' } });
});

test('old, broken, missing and unreadable answers keep their state and carry no text', async () => {
  const cases = [
    ['old 3.8.10\n', { state: 'old', version: '3.8.10' }],
    ['broken\n', { state: 'broken' }],
    ['missing\n', { state: 'missing' }],
    ['bash: mousecrew-tool: command not found\n', { state: 'unknown' }],
  ];
  for (const [stdout, expected] of cases) {
    const fromFailure = probing('darwin', { runCommand: refused(stdout) });
    assert.deepEqual((await fromFailure.read()).python, expected);
  }
  const started = createHostPrerequisites({ platform: 'darwin', environment: ENV, runCommand: async () => { throw new Error('ENOENT'); } });
  assert.deepEqual((await started()).python, { state: 'unknown' });
});

test('one probe per process, shared by concurrent reads, and unknown is asked again', async () => {
  let release, runs = 0;
  const read = createHostPrerequisites({ platform: 'darwin', environment: ENV, runCommand: async () => { runs++; await new Promise(resolve => { release = resolve; }); return { stdout: 'ok 3.9.6\n', stderr: '' }; } });
  const first = read(), second = read();
  release(); const [left, right] = await Promise.all([first, second]);
  assert.equal(runs, 1);
  assert.deepEqual(left, right);
  assert.equal((await read()).python.state, 'ok');
  assert.equal(runs, 1);

  let unknown = 0;
  const flaky = createHostPrerequisites({ platform: 'darwin', environment: ENV, runCommand: async () => { unknown++; throw Object.assign(new Error('timeout'), { code: 'ETIMEDOUT' }); } });
  assert.equal((await flaky()).python.state, 'unknown');
  assert.equal((await flaky()).python.state, 'unknown');
  assert.equal(unknown, 2);
});

test('a probe that times out is unknown even when a verdict line already came out', async () => {
  for (const stdout of ['old 3.8.10\n', 'ok 3.9.6\n', 'broken\n', 'missing\n']) {
    const late = probing('linux', {
      runCommand: async () => { throw Object.assign(new Error('command timed out'), { code: 'ETIMEDOUT', killed: true, stdout, stderr: '' }); },
    });
    assert.deepEqual((await late.read()).python, { state: 'unknown' }, stdout);
  }
});

test('a timed-out probe is not cached and the next read asks again', async () => {
  let runs = 0;
  const read = createHostPrerequisites({
    platform: 'linux', environment: ENV,
    runCommand: async () => {
      runs++;
      if (runs === 1) throw Object.assign(new Error('command timed out'), { code: 'ETIMEDOUT', killed: true, stdout: 'old 3.8.10\n', stderr: '' });
      return { stdout: 'ok 3.9.6\n', stderr: '' };
    },
  });
  assert.deepEqual((await read()).python, { state: 'unknown' });
  assert.deepEqual((await read()).python, { state: 'ok', version: '3.9.6' });
  assert.equal(runs, 2);
});

function listen(t, handler) {
  const server = http.createServer(handler);
  return new Promise(resolve => server.listen(0, '127.0.0.1', () => {
    t.after(() => new Promise(done => { server.closeAllConnections?.(); server.close(done); }));
    resolve(`http://127.0.0.1:${server.address().port}`);
  }));
}

test('the route answers just the three fields behind the token and never caches', async t => {
  const answer = { platform: 'win32', gitBash: { found: false }, python: { state: 'missing' } };
  const app = express();
  app.use(createServicesRouter({
    services: {}, directory: __dirname, readPrerequisites: async () => answer,
    requireToken: (req, res, next) => req.headers.authorization === 'Bearer desk' ? next() : res.status(401).json({ error: 'unauthorized' }),
  }));
  const base = await listen(t, app);
  const denied = await fetch(`${base}/api/device/prerequisites`);
  assert.equal(denied.status, 401);
  const allowed = await fetch(`${base}/api/device/prerequisites`, { headers: { Authorization: 'Bearer desk' } });
  assert.equal(allowed.status, 200);
  assert.equal(allowed.headers.get('cache-control'), 'no-store');
  assert.deepEqual(await allowed.json(), answer);
});