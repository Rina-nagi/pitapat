'use strict';

const { assert, boot, EventEmitter, flushEventLoop, fs, normalizeAgent, os, PassThrough, path, test } = require('./routes-helpers.cjs');

test('a large removal writes one complete summary without the deleted text', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'retract-log-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const raw = [{ id: 'local', transport: 'local', runner: 'pi', workDir: root,
    pi: { provider: 'fixture', model: 'fixture', sessionDir: path.join(root, 'sessions'), extensions: [], args: [] } }];
  const { call, ctx } = await boot(t, raw.map(normalizeAgent), {}, raw);
  ctx.conversationArchive.ready = true;
  const proc = new EventEmitter();
  proc.stdout = new PassThrough(); proc.stderr = new PassThrough(); proc.stdin = new PassThrough(); proc.kill = () => true;
  ctx.manager.deps.spawn = () => proc;
  const runtime = ctx.manager.runtime('local');
  runtime.runner.interject = undefined;
  const secret = 'DELETED-PRIVATE-TEXT-846';
  await call('POST', '/api/agent/local/chat', { message: secret });
  const file = path.join(root, 'session.jsonl');
  fs.writeFileSync(file, `${JSON.stringify({ type: 'session', id: 'log-session' })}\n`);
  proc.stdout.write(`${JSON.stringify({ type: 'response', command: 'get_state', success: true,
    data: { sessionId: 'log-session', sessionFile: file, isStreaming: false } })}\n`);
  await flushEventLoop();
  const target = ctx.store.msg.all.all('dm-local').find(row => row.content === secret);
  for (let n = 0; n < 100; n++) {
    assert.equal((await call('POST', '/api/agent/local/chat', { message: `${secret}-${n}` })).status, 200);
  }
  const request = call('POST', '/api/agent/local/rounds/retract', { messageId: target.id });
  for (let n = 0; n < 100 && !runtime.retractionActive(); n++) await new Promise(resolve => setTimeout(resolve, 5));
  assert.equal(runtime.retractionActive(), true);
  proc.emit('close', 0);
  const result = await request;
  assert.equal(result.status, 200);
  const entries = ctx.logbook.query({ limit: 500 }).entries.filter(entry => entry.kind === 'retract' && entry.agent === 'local');
  assert.equal(entries.length, 2);
  for (const entry of entries) {
    assert.ok(entry.text.length < 500);
    assert.equal(entry.text.includes(secret), false);
  }
  const summaries = entries.map(entry => JSON.parse(entry.text)).filter(value => value.event !== 'timing');
  assert.equal(summaries.length, 1);
  const summary = summaries[0];
  assert.equal(summary.operation, 'retract');
  assert.equal(entries[0].agent, 'local');
  assert.equal(Object.hasOwn(summary, 'window'), false);
  assert.equal(summary.messageCount, result.body.removed.messageIds.length);
  assert.equal(summary.messageCount, 101);
  assert.equal(summary.minMessageId, Math.min(...result.body.removed.messageIds));
  assert.equal(summary.maxMessageId, Math.max(...result.body.removed.messageIds));
  assert.equal(summary.sessionId, 'log-session');
  assert.ok(summary.localSessionId && summary.startedAt && summary.endedAt);
  assert.equal(summary.attachmentBatches, 0);
  assert.equal(summary.toolResults, 0);
  assert.equal(summary.subagents, 0);
  assert.equal(summary.turnCount, 1);
});

test('a long window id is kept in the log entry without truncating the summary', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'retract-log-long-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const id = 'w'.repeat(240);
  const raw = [{ id, transport: 'local', runner: 'pi', workDir: root,
    pi: { provider: 'fixture', model: 'fixture', sessionDir: path.join(root, 'sessions'), extensions: [], args: [] } }];
  const { call, ctx } = await boot(t, raw.map(normalizeAgent), {}, raw);
  ctx.conversationArchive.ready = true;
  const runtime = ctx.manager.runtime(id);
  runtime._sessionLedger.save = () => true;
  const file = path.join(root, 'session.jsonl');
  fs.writeFileSync(file, `${JSON.stringify({ type: 'session', id: 'log-session' })}\n`);
  runtime.currentSessionFile = () => file;
  runtime._handleSignal({ type: 'session', sessionId: 'log-session' });
  runtime.send = async (_message, options) => {
    options.onStart(runtime.localSessionId, 'turn-1', new Date().toISOString());
    return { text: '', localSessionId: runtime.localSessionId };
  };
  assert.equal((await call('POST', `/api/agent/${id}/chat`, { message: 'first' })).status, 200);
  const target = ctx.store.msg.all.all(`dm-${id}`).find(row => row.content === 'first');
  assert.equal((await call('POST', `/api/agent/${id}/rounds/retract`, { messageId: target.id })).status, 200);
  const entry = ctx.logbook.query({ limit: 500 }).entries.find(item => item.kind === 'retract' && JSON.parse(item.text).event !== 'timing');
  assert.equal(entry.agent, id);
  assert.ok(entry.text.length < 500);
  const summary = JSON.parse(entry.text);
  assert.equal(summary.operation, 'retract');
  assert.equal(summary.sessionId, 'log-session');
  assert.equal(summary.localSessionId, runtime.localSessionId);
  assert.equal(summary.messageCount, 1);
});
