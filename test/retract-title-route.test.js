'use strict';

const { assert, boot, EventEmitter, flushEventLoop, fs, normalizeAgent, os, PassThrough, path, test } = require('./routes-helpers.cjs');
const { piSignal } = require('./fixtures/pi-fixture');

test('retracting the title source clears it and the next chat supplies a new one', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'retract-title-route-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const raw = [{ id: 'local', transport: 'local', runner: 'pi', workDir: root,
    pi: { provider: 'fixture', model: 'fixture', sessionDir: path.join(root, 'sessions'), extensions: [], args: [] } }];
  const { call, ctx } = await boot(t, raw.map(normalizeAgent), {}, raw);
  ctx.conversationArchive.ready = true;
  const makeProcess = () => {
    const proc = new EventEmitter();
    proc.stdout = new PassThrough(); proc.stderr = new PassThrough(); proc.stdin = new PassThrough(); proc.kill = () => true;
    return proc;
  };
  const proc = makeProcess();
  let first = true;
  ctx.manager.deps.spawn = () => { if (first) { first = false; return proc; } return makeProcess(); };
  const runtime = ctx.manager.runtime('local');
  await call('POST', '/api/agent/local/chat', { message: 'first title' });
  const file = path.join(root, 'session.jsonl');
  fs.writeFileSync(file, `${JSON.stringify({ type: 'session', id: 'title-session' })}\n`);
  proc.stdout.write(`${JSON.stringify({ type: 'response', command: 'get_state', success: true,
    data: { sessionId: 'title-session', sessionFile: file, isStreaming: false } })}\n`);
  await flushEventLoop();
  fs.appendFileSync(file, `${JSON.stringify({ type: 'message', id: 'one', parentId: null })}\n`);
  runtime._handleSignal(piSignal.done('answer'));
  await flushEventLoop();
  const target = ctx.store.msg.all.all('dm-local').find(row => row.content === 'first title');
  const title = async () => {
    const result = await call('GET', '/api/agents/local/sessions');
    assert.equal(result.status, 200);
    return result.body.sessions.find(entry => entry.sessionId === 'title-session')?.title;
  };
  assert.equal(await title(), 'first title');
  const request = call('POST', '/api/agent/local/rounds/retract', { messageId: target.id });
  for (let n = 0; n < 100 && !runtime.retractionActive(); n++) await new Promise(resolve => setTimeout(resolve, 5));
  assert.equal(runtime.retractionActive(), true);
  proc.emit('close', 0);
  assert.equal((await request).status, 200);
  assert.equal(runtime.listSessions().sessions.find(entry => entry.sessionId === 'title-session').title, null);
  assert.notEqual(await title(), 'first title');
  assert.equal((await call('POST', '/api/agent/local/chat', { message: 'next title' })).status, 200);
  assert.equal(await title(), 'next title');
});
