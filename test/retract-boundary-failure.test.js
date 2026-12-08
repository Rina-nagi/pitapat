'use strict';

const { assert, boot, EventEmitter, flushEventLoop, fs, normalizeAgent, os, PassThrough, path, test } = require('./routes-helpers.cjs');
const { piSignal } = require('./fixtures/pi-fixture');

test('a broken session boundary does not block chat or the next valid boundary', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mousecrew-boundary-failure-'));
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
  const sessionFile = path.join(root, 'session.jsonl');
  fs.writeFileSync(sessionFile, 'private-broken-session-content');
  assert.equal((await call('POST', '/api/agent/local/chat', { message: 'first' })).status, 200);
  proc.stdout.write(`${JSON.stringify({ type: 'response', command: 'get_state', success: true,
    data: { sessionId: 'failure-session', sessionFile, isStreaming: false } })}\n`);
  await flushEventLoop();
  assert.equal(runtime.currentJob.message, 'first');
  runtime._handleSignal(piSignal.done('first answer'));
  await flushEventLoop();
  const first = ctx.store.msg.all.all('dm-local').find(row => row.content === 'first');
  assert.equal(JSON.parse(first.metadata).retractBoundary, undefined);
  assert.ok(ctx.store.msg.all.all('dm-local').some(row => row.content === 'first answer'));
  const entries = ctx.logbook.query({ q: 'code=session_unrecognized' }).entries;
  const diagnostic = entries.find(entry => entry.kind === 'retract-boundary');
  assert.match(diagnostic.text, new RegExp(`window=local messageId=${first.id} code=session_unrecognized`));
  assert.doesNotMatch(diagnostic.text, /private-broken-session-content/);
  fs.writeFileSync(sessionFile, `${JSON.stringify({ type: 'session', id: 'failure-session' })}\n`);
  assert.equal((await call('POST', '/api/agent/local/chat', { message: 'second' })).status, 200);
  const second = ctx.store.msg.all.all('dm-local').find(row => row.content === 'second');
  assert.equal(JSON.parse(second.metadata).retractBoundary.sessionId, 'failure-session');
  runtime._handleSignal(piSignal.done('second answer'));
  await flushEventLoop();
});
