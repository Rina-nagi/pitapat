'use strict';

const { assert, boot, EventEmitter, flushEventLoop, fs, normalizeAgent, os, PassThrough, path, test } = require('./routes-helpers.cjs');

async function until(check) {
  for (let n = 0; n < 200 && !check(); n++) await new Promise(resolve => setTimeout(resolve, 5));
  assert.ok(check(), 'expected state was never reached');
}

test('a running shell blocks both operations until it has stopped', async t => {
  for (const operation of ['retract', 'regenerate']) await t.test(operation, async t => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'retract-shell-running-'));
    const raw = [{ id: 'local', transport: 'local', runner: 'pi', workDir: root, autoWash: { enabled: false },
      pi: { provider: 'fixture', model: 'fixture', sessionDir: path.join(root, 'sessions'), extensions: [], args: [] } }];
    const { call, ctx } = await boot(t, raw.map(normalizeAgent), {}, raw);
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    ctx.conversationArchive.ready = true;
    ctx.manager.deps.spawn = () => {
      const proc = new EventEmitter();
      proc.stdout = new PassThrough(); proc.stderr = new PassThrough(); proc.stdin = new PassThrough();
      proc.kill = () => true;
      return proc;
    };
    const rt = ctx.manager.runtime('local');
    rt.runner.interject = undefined;
    assert.equal((await call('POST', '/api/agent/local/chat', { message: 'first' })).status, 200);
    const first = rt.proc;
    const file = path.join(root, 'session.jsonl');
    const original = `${JSON.stringify({ type: 'session', id: 'fixture-session' })}\n`;
    fs.writeFileSync(file, original);
    first.stdout.write(`${JSON.stringify({ type: 'response', command: 'get_state', success: true,
      data: { sessionId: 'fixture-session', sessionFile: file, isStreaming: false } })}\n`);
    await until(() => rt.currentJob?.message === 'first');
    await flushEventLoop();
    const target = ctx.store.msg.all.all('dm-local').find(row => row.content === 'first');
    const shellProc = new EventEmitter();
    shellProc.stdout = new PassThrough(); shellProc.stderr = new PassThrough(); shellProc.kill = () => true;
    rt._shellSpawn = () => shellProc;
    const start = await call('POST', '/api/agent/local/shell', { command: 'echo still-running' });
    assert.equal(start.status, 202, JSON.stringify(start.body));
    const before = ctx.store.msg.all.all('dm-local');
    const result = await call('POST', `/api/agent/local/rounds/${operation}`, { messageId: target.id });
    assert.equal(result.status, 409, JSON.stringify(result.body));
    assert.equal(result.body.code, 'shell_busy');
    assert.match(result.body.error, /命令还在跑.*先停它/);
    assert.equal((await call('GET', '/api/agent/local/rounds?from=1')).body.reason, 'shell_busy');
    assert.deepEqual(ctx.store.msg.all.all('dm-local'), before);
    assert.equal(fs.readFileSync(file, 'utf8'), original);
    assert.equal(rt.proc, first);
    const finished = new Promise(resolve => rt.once('shell:done', resolve));
    assert.equal((await call('POST', '/api/agent/local/shell/abort')).status, 202);
    shellProc.emit('close', 0);
    const stopped = await finished;
    assert.equal(stopped.cancelled, true);
    const request = call('POST', `/api/agent/local/rounds/${operation}`, { messageId: target.id });
    await until(() => rt.retractionActive() && rt.proc === null);
    first.emit('close', 0);
    const removed = await request;
    assert.equal(removed.status, 200, JSON.stringify(removed.body));
  });
});
