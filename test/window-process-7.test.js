'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const net = require('node:net');
const { once } = require('node:events');
const { fixture, until, table, tree, rows, killBackend, captureWindow } = require('./window-process-fixture.cjs');

const posix = { skip: process.platform === 'win32', timeout: 60000 };

test('the connection fallback still waits for the TERM-ignoring window to close', posix, async t => {
  const f = fixture(t);
  f.environment.WINDOW_PROCESS_IGNORE_TERM = '1';
  const backend = await f.launch();
  await backend.call('send', 'worker', 'before shutdown');
  const root = await captureWindow(f, backend, 'worker');
  const socket = net.createConnection({ host: '127.0.0.1', port: backend.port });
  t.after(() => socket.destroy());
  socket.on('error', () => {});
  await once(socket, 'connect');
  socket.write('GET /healthz HTTP/1.1\r\nHost: localhost\r\n');
  backend.child.kill('SIGTERM');
  await backend.exited;
  assert.equal((await table()).some(row => row.pid === root.pid && !row.zombie), false,
    'the connection fallback must not exit at three seconds ahead of the window SIGKILL');
  assert.ok(rows(path.join(f.root, 'fake/claude.term.jsonl')).length, 'window ignored the normal TERM');
});

test('the six-second close ceiling exits and retains a window whose descendant holds its pipes', posix, async t => {
  const f = fixture(t);
  f.environment.WINDOW_PROCESS_HOLD_PIPE = '1';
  const backend = await f.launch();
  await backend.call('send', 'worker', 'before bounded shutdown');
  const root = await captureWindow(f, backend, 'worker');
  const file = await backend.call('manifest');
  const branch = tree(root, await table());
  const held = branch.find(row => row.pid !== root.pid);
  assert.ok(held, 'real descendant holds the window output open');
  backend.child.kill('SIGTERM');
  await backend.exited;
  const remaining = JSON.parse(fs.readFileSync(file, 'utf8')).entries;
  assert.equal(remaining.length, 1, 'no close event arrived, so the record survives for the next backend');
  assert.equal(remaining[0].pid, root.pid);
  assert.ok((await table()).some(row => row.pid === held.pid && !row.zombie), 'the backend did not wait indefinitely for inherited pipes');
});

test('live replay: kill backend during a turn, resume the same session once, then SIGTERM without connections', {
  timeout: 80000,
}, async t => {
  const f = fixture(t);
  f.environment.WINDOW_PROCESS_TURN_DELAY_MS = '10000';
  const first = await f.launch();
  first.call('send', 'worker', 'active work at crash').catch(() => {});
  await until(() => rows(path.join(f.root, 'fake/claude.user.jsonl')).length, 'CLI actively processing the turn');
  const old = await captureWindow(f, first, 'worker');
  const before = await first.call('status');
  assert.equal(before.state, 'busy');
  await killBackend(first);
  f.environment.WINDOW_PROCESS_TURN_DELAY_MS = '0';
  const second = await f.launch();
  const result = await second.call('send', 'worker', 'resume after backend crash');
  assert.ok(result.text.length >= 200000);
  const current = await captureWindow(f, second, 'worker');
  assert.equal((await second.call('status')).localSessionId, before.localSessionId);
  assert.equal((await table()).some(row => row.pid === old.pid && row.birthMs === old.birthMs && !row.zombie), false);
  const records = rows(path.join(f.root, 'data/server-log.jsonl'));
  const recovered = records.find(row => row.kind === 'window-processes' && row.text?.includes(`pid=${old.pid} `) && row.text.includes('收掉'));
  const started = records.filter(row => row.kind === 'turn-start').at(-1);
  assert.ok(recovered && started && recovered.seq < started.seq, 'real identity recovery precedes the replacement turn');
  second.child.kill('SIGTERM');
  await second.exited;
  assert.equal((await table()).some(row => row.pid === current.pid && !row.zombie), false);
  t.diagnostic(JSON.stringify({ oldPid: old.pid, replacementPid: current.pid, localSessionId: before.localSessionId,
    recoverySeq: recovered.seq, replacementTurnSeq: started.seq, orderlyExit: second.child.exitCode }));
});
