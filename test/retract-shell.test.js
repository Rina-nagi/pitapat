'use strict';

const { assert, boot, EventEmitter, flushEventLoop, fs, normalizeAgent, os, PassThrough, path, test } = require('./routes-helpers.cjs');
const { piSignal } = require('./fixtures/pi-fixture');

async function until(check) {
  for (let n = 0; n < 200 && !check(); n++) await new Promise(resolve => setTimeout(resolve, 5));
  assert.ok(check(), 'expected state was never reached');
}

test('retracted shell results do not enter the next runner prompt', async t => {
  for (const [operation, fail] of [['retract', false], ['regenerate', false], ['retract', true], ['regenerate', true]]) await t.test(`${operation}${fail ? ' storage failure' : ''}`, async t => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'retract-shell-'));
    const raw = [{ id: 'local', transport: 'local', runner: 'pi', workDir: root, autoWash: { enabled: false },
      pi: { provider: 'fixture', model: 'fixture', sessionDir: path.join(root, 'sessions'), extensions: [], args: [] } }];
    const { call, ctx } = await boot(t, raw.map(normalizeAgent), {}, raw);
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    ctx.conversationArchive.ready = true;
    ctx.manager.deps.spawn = () => {
      const proc = new EventEmitter();
      proc.stdout = new PassThrough(); proc.stderr = new PassThrough(); proc.stdin = new PassThrough();
      proc.kill = () => true; proc.input = '';
      proc.stdin.on('data', data => { proc.input += data.toString(); });
      return proc;
    };
    const rt = ctx.manager.runtime('local');
    rt.runner.interject = undefined;
    assert.equal((await call('POST', '/api/agent/local/chat', { message: 'preserved first round' })).status, 200);
    const first = rt.proc;
    const file = path.join(root, 'session.jsonl');
    fs.writeFileSync(file, `${JSON.stringify({ type: 'session', id: 'fixture-session' })}\n`);
    const ready = proc => proc.stdout.write(`${JSON.stringify({ type: 'response', command: 'get_state', success: true,
      data: { sessionId: 'fixture-session', sessionFile: file, isStreaming: false } })}\n`);
    ready(first);
    await until(() => rt.currentJob?.message === 'preserved first round');
    fs.appendFileSync(file, `${JSON.stringify({ type: 'message', id: 'a1', parentId: null,
      message: { role: 'assistant', content: 'preserved answer' } })}\n`);
    rt._handleSignal(piSignal.done('preserved answer'));
    await flushEventLoop();
    const shellSpawn = rt._shellSpawn;
    const olderShell = new EventEmitter();
    olderShell.stdout = new PassThrough(); olderShell.stderr = new PassThrough(); olderShell.kill = () => true;
    rt._shellSpawn = () => olderShell;
    rt.startShell('echo PRESERVED_OLDER_OUTPUT');
    await new Promise(resolve => setTimeout(resolve, 5));
    assert.equal((await call('POST', '/api/agent/local/chat', { message: 'round to remove' })).status, 200);
    await until(() => rt.currentJob?.message === 'round to remove');
    fs.appendFileSync(file, `${JSON.stringify({ type: 'message', id: 'u2', parentId: 'a1',
      message: { role: 'user', content: 'round to remove' } })}\n`);
    const target = ctx.store.msg.all.all('dm-local').find(row => row.content === 'round to remove');
    const olderDone = new Promise(resolve => rt.once('shell:done', resolve));
    olderShell.stdout.write('PRESERVED_OLDER_OUTPUT');
    olderShell.emit('close', 0);
    await olderDone;
    rt._shellSpawn = shellSpawn;
    await new Promise(resolve => setTimeout(resolve, 5));
    const shellDone = new Promise(resolve => rt.once('shell:done', resolve));
    rt.startShell('echo RETRACTED_SHELL_OUTPUT');
    await shellDone;
    assert.ok(ctx.store.msg.all.all('dm-local').some(row => row.content.includes('RETRACTED_SHELL_OUTPUT')));
    const repository = ctx.conversationArchive.repository;
    const deleteMessages = repository.deleteMessages;
    if (fail) repository.deleteMessages = () => { throw new Error('fixture storage failure'); };
    const request = call('POST', `/api/agent/local/rounds/${operation}`, { messageId: target.id });
    await until(() => rt.retractionActive() && rt.proc === null);
    first.emit('close', 0);
    const removed = await request;
    repository.deleteMessages = deleteMessages;
    assert.equal(removed.status, fail ? 500 : 200, JSON.stringify(removed.body));
    assert.equal(ctx.store.msg.all.all('dm-local').some(row => row.content.includes('RETRACTED_SHELL_OUTPUT')), fail);
    if (operation === 'retract' || fail) {
      assert.equal((await call('POST', '/api/agent/local/chat', { message: 'fresh clean prompt' })).status, 200);
    }
    await until(() => rt.proc && rt.proc !== first);
    const next = rt.proc;
    ready(next);
    const nextMessage = operation === 'retract' || fail ? 'fresh clean prompt' : 'round to remove';
    await until(() => rt.currentJob?.message === nextMessage);
    const prompts = next.input.split('\n').filter(Boolean).map(line => JSON.parse(line)).filter(row => row.type === 'prompt');
    assert.equal(prompts.length, 1);
    assert.equal(prompts[0].message.includes('RETRACTED_SHELL_OUTPUT'), fail);
    assert.equal(prompts[0].message.includes('PRESERVED_OLDER_OUTPUT'), true);
    assert.equal(ctx.store.msg.all.all('dm-local').some(row => row.content.includes('PRESERVED_OLDER_OUTPUT')), true);
  });
});
