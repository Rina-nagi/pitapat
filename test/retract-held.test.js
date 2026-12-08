'use strict';

const { assert, boot, EventEmitter, flushEventLoop, fs, normalizeAgent, os, PassThrough, path, test } = require('./routes-helpers.cjs');

test('a safety-held session permits retract and regenerate', async t => {
  for (const operation of ['retract', 'regenerate']) await t.test(operation, async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'retract-held-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const raw = [{ id: 'local', transport: 'local', runner: 'pi', workDir: root,
    pi: { provider: 'fixture', model: 'fixture', sessionDir: path.join(root, 'sessions'), extensions: [], args: [] } }];
  const { call, ctx } = await boot(t, raw.map(normalizeAgent), {}, raw);
  ctx.conversationArchive.ready = true;
  const processes = [];
  ctx.manager.deps.spawn = () => {
    const proc = new EventEmitter();
    proc.stdout = new PassThrough(); proc.stderr = new PassThrough(); proc.stdin = new PassThrough(); proc.kill = () => true;
    processes.push(proc);
    return proc;
  };
  const runtime = ctx.manager.runtime('local');
  await call('POST', '/api/agent/local/chat', { message: 'held message' });
  const first = processes[0];
  const file = path.join(root, 'session.jsonl');
  fs.writeFileSync(file, `${JSON.stringify({ type: 'session', id: 'held-session' })}\n`);
  first.stdout.write(`${JSON.stringify({ type: 'response', command: 'get_state', success: true,
    data: { sessionId: 'held-session', sessionFile: file, isStreaming: false } })}\n`);
  await flushEventLoop();
  const target = ctx.store.msg.all.all('dm-local').find(row => row.content === 'held message');
  assert.equal(runtime.holdForHumanReview({ reason: 'cybersecurity' }), true);
  await flushEventLoop();
  first.emit('close', 0);
  await flushEventLoop();
  assert.equal(runtime.humanReviewHeld(), true);
  const removed = await call('POST', `/api/agent/local/rounds/${operation}`, { messageId: target.id });
  assert.equal(removed.status, 200, JSON.stringify(removed.body));
  if (operation === 'retract') {
    assert.equal(runtime.humanReviewHeld(), true);
    assert.equal((await call('POST', '/api/agent/local/chat', { message: 'new message' })).status, 200);
  } else {
    assert.equal(ctx.store.msg.all.all('dm-local').filter(row => row.role === 'user' && row.content === 'held message').length, 1);
  }
  assert.equal(runtime.humanReviewHeld(), false);
  assert.ok(runtime.proc);
  assert.notEqual(runtime.proc, first);
  });
});
