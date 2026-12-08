'use strict';

const { assert, boot, EventEmitter, flushEventLoop, fs, normalizeAgent, os, PassThrough, path, test } = require('./routes-helpers.cjs');
const { piSignal } = require('./fixtures/pi-fixture');
const roundRows = require('../src/lib/round-rows');

test('a queued message can start before the preceding reply is persisted', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mousecrew-retract-queue-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const raw = [{ id: 'local', transport: 'local', runner: 'pi', workDir: root,
    pi: { provider: 'fixture', model: 'fixture', sessionDir: path.join(root, 'sessions'), extensions: [], args: [] } }];
  const { call, ctx } = await boot(t, raw.map(normalizeAgent), {}, raw);
  const proc = new EventEmitter();
  proc.stdout = new PassThrough();
  proc.stderr = new PassThrough();
  proc.stdin = new PassThrough();
  proc.kill = () => {};
  ctx.manager.deps.spawn = () => proc;
  const runtime = ctx.manager.runtime('local');
  runtime.runner.interject = undefined;
  const first = await call('POST', '/api/agent/local/chat', { message: 'first' });
  assert.equal(first.status, 200);
  const sessionFile = path.join(root, 'session.jsonl');
  fs.writeFileSync(sessionFile, `${JSON.stringify({ type: 'session', id: 'queue-session' })}\n`);
  proc.stdout.write(`${JSON.stringify({ type: 'response', command: 'get_state', success: true,
    data: { sessionId: 'queue-session', sessionFile, isStreaming: false } })}\n`);
  await flushEventLoop();
  assert.equal(runtime.currentJob.message, 'first');
  const second = await call('POST', '/api/agent/local/chat', { message: 'second' });
  assert.equal(second.status, 200);
  assert.equal(runtime.queue.length, 1);
  runtime._handleSignal(piSignal.done('first answer'));
  assert.equal(runtime.currentJob.message, 'second');
  assert.deepEqual(ctx.store.msg.all.all('dm-local').filter(row => row.role !== 'system').map(row => row.content), ['first', 'second']);
  await flushEventLoop();
  const rows = ctx.store.msg.all.all('dm-local').filter(row => row.role !== 'system');
  assert.deepEqual(rows.map(row => row.content), ['first', 'second', 'first answer']);
  const firstTurn = JSON.parse(rows[0].metadata).retractBoundary.turnId;
  const secondBoundary = JSON.parse(rows[1].metadata).retractBoundary;
  const secondTurn = secondBoundary.turnId;
  assert.deepEqual(secondBoundary.preceding, [{ messageId: rows[0].id, turnId: firstTurn }]);
  assert.notEqual(firstTurn, secondTurn);
  assert.equal(JSON.parse(rows[2].metadata).turn.id, firstTurn);
  assert.deepEqual(roundRows.select(ctx.store.msg.all.all('dm-local'), rows[1], roundRows.createParser()).map(row => row.content), ['second']);
  runtime.currentJob._chunks.push('second partial');
  const token = runtime.beginRetraction();
  assert.ok(token);
  const stopped = runtime.stopForRetraction(token);
  let exited = false;
  stopped.then(() => { exited = true; });
  await flushEventLoop();
  assert.equal(exited, false);
  assert.equal(ctx.store.msg.all.all('dm-local').some(row => row.content === 'second partial'), false);
  proc.emit('close', 0);
  await stopped;
  assert.equal(runtime.endRetraction(token), true);
});
