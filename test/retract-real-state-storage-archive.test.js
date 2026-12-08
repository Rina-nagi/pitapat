'use strict';

const { assert, boot, EventEmitter, flushEventLoop, fs, normalizeAgent, os, PassThrough, path, test } = require('./routes-helpers.cjs');

const { piSignal } = require('./fixtures/pi-fixture');
const { startBackground } = require('./retract-real-state-fixture.cjs');

test('older compacted and archived rounds remain unavailable across real window states', async t => {
  for (const state of ['idle', 'running', 'session change', 'compaction', 'background', 'stopped']) await t.test(state, async t => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'retract-real-history-'));
    const raw = [{ id: 'local', transport: 'local', runner: 'pi', workDir: root,
      pi: { provider: 'fixture', model: 'fixture', sessionDir: path.join(root, 'sessions'), extensions: [], args: [] } }];
    const { call, ctx } = await boot(t, raw.map(normalizeAgent), {}, raw);
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    ctx.conversationArchive.ready = true;
    const proc = new EventEmitter();
    proc.stdout = new PassThrough(); proc.stderr = new PassThrough(); proc.stdin = new PassThrough(); proc.kill = () => true;
    ctx.manager.deps.spawn = () => proc;
    const runtime = ctx.manager.runtime('local');
    assert.equal((await call('POST', '/api/agent/local/chat', { message: 'before compaction' })).status, 200);
    const file = path.join(root, 'session.jsonl');
    fs.writeFileSync(file, `${JSON.stringify({ type: 'session', id: 'history-session' })}\n`);
    proc.stdout.write(`${JSON.stringify({ type: 'response', command: 'get_state', success: true,
      data: { sessionId: 'history-session', sessionFile: file, isStreaming: false } })}\n`);
    await flushEventLoop();
    fs.appendFileSync(file, `${JSON.stringify({ type: 'message', id: 'one', parentId: null })}\n`);
    runtime._handleSignal(piSignal.done('answer'));
    await flushEventLoop();
    fs.appendFileSync(file, `${JSON.stringify({ type: 'compaction', id: 'compact', parentId: 'one' })}\n`);
    assert.equal((await call('POST', '/api/agent/local/chat', { message: 'archived message' })).status, 200);
    const rows = ctx.store.msg.all.all('dm-local');
    const old = rows.find(row => row.content === 'before compaction');
    const archived = rows.find(row => row.content === 'archived message');
    const RetractService = require('../src/lib/retract-service');
    const service = new RetractService({ manager: ctx.manager, store: ctx.store, archive: ctx.conversationArchive });
    const offered = id => service.inspect('local', undefined, id).candidates.some(candidate => candidate.row.id === id);
    assert.equal(offered(old.id), false);
    assert.equal(offered(archived.id), true);
    const project = require('../kit/core/conversationArchive/ArchiveMessage');
    const entry = project(archived, { ...ctx.manager.get('local'), workspace: 'fixture' }).entry;
    assert.ok(entry);
    fs.mkdirSync(ctx.conversationArchive.directory, { recursive: true });
    fs.writeFileSync(path.join(ctx.conversationArchive.directory, 'fixture.jsonl'), `${JSON.stringify(entry)}\n`);
    assert.equal(offered(archived.id), false);
    if (state !== 'running') {
      runtime._handleSignal(piSignal.done('second answer'));
      await flushEventLoop();
    }
    let token, shutdown;
    if (state === 'session change') { token = runtime.beginSessionChange(); assert.ok(token); }
    if (state === 'compaction') runtime._handleSignal({ type: 'compaction', phase: 'start', reason: 'manual' });
    if (state === 'background') {
      shutdown = await startBackground(t, root, runtime);
    }
    if (state === 'stopped') { runtime.stop(); proc.emit('close', 0); assert.equal(runtime.state, 'stopped'); }
    const before = ctx.store.msg.all.all('dm-local');
    const session = fs.readFileSync(file, 'utf8');
    for (const operation of ['retract', 'regenerate']) {
      for (const target of [old, archived]) {
        const result = await call('POST', `/api/agent/local/rounds/${operation}`, { messageId: target.id });
        assert.equal(result.status, 409, JSON.stringify(result.body));
        if (target === archived) {
          assert.equal(result.body.code, 'archived_round');
          assert.match(result.body.error, /旧原话档.*回填/);
        }
      }
      assert.equal((await call('POST', `/api/agent/local/rounds/${operation}`, { messageId: 987654321 })).status, 404);
    }
    assert.deepEqual(ctx.store.msg.all.all('dm-local'), before);
    assert.equal(fs.readFileSync(file, 'utf8'), session);
    if (shutdown) await shutdown();
    if (token) runtime.endSessionChange(token);
    if (state === 'compaction') runtime._handleSignal({ type: 'compaction', phase: 'end', reason: 'manual', ok: false });
  });
});

test('both operations remove a real queued message from the runtime and database', async t => {
  for (const operation of ['retract', 'regenerate']) await t.test(operation, async t => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'retract-real-queue-'));
    const raw = [{ id: 'local', transport: 'local', runner: 'pi', workDir: root,
      pi: { provider: 'fixture', model: 'fixture', sessionDir: path.join(root, 'sessions'), extensions: [], args: [] } }];
    const { call, ctx } = await boot(t, raw.map(normalizeAgent), {}, raw);
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    ctx.conversationArchive.ready = true;
    const children = [];
    ctx.manager.deps.spawn = () => {
      const proc = new EventEmitter();
      proc.stdout = new PassThrough(); proc.stderr = new PassThrough(); proc.stdin = new PassThrough(); proc.kill = () => true;
      children.push(proc); return proc;
    };
    const runtime = ctx.manager.runtime('local');
    assert.equal((await call('POST', '/api/agent/local/chat', { message: 'first' })).status, 200);
    const proc = children[0];
    const file = path.join(root, 'session.jsonl');
    fs.writeFileSync(file, `${JSON.stringify({ type: 'session', id: 'queue-session' })}\n`);
    proc.stdout.write(`${JSON.stringify({ type: 'response', command: 'get_state', success: true,
      data: { sessionId: 'queue-session', sessionFile: file, isStreaming: false } })}\n`);
    await flushEventLoop();
    assert.equal((await call('POST', '/api/agent/local/chat', { message: 'queued after' })).status, 200);
    const before = ctx.store.msg.all.all('dm-local');
    const target = before.find(row => row.content === 'first');
    const queued = before.find(row => row.content === 'queued after');
    assert.ok(runtime.queue.some(job => job.opts.messageRowId === queued.id));
    const request = call('POST', `/api/agent/local/rounds/${operation}`, { messageId: target.id });
    for (let n = 0; n < 100 && !runtime.retractionActive(); n++) await new Promise(resolve => setTimeout(resolve, 5));
    assert.equal(runtime.retractionActive(), true);
    proc.emit('close', 0);
    const result = await request;
    assert.equal(result.status, 200, JSON.stringify(result.body));
    assert.ok(result.body.removed.messageIds.includes(queued.id));
    assert.equal(ctx.store.msg.all.all('dm-local').some(row => row.content === 'queued after'), false);
    assert.equal(runtime.queue.some(job => job.message === 'queued after'), false);
  });
});

test('both operations restore session, database and attachment when storage fails', async t => {
  for (const operation of ['retract', 'regenerate']) for (const failure of ['database', 'attachment']) {
    await t.test(`${operation} / ${failure}`, async t => {
      const root = fs.mkdtempSync(path.join(os.tmpdir(), 'retract-real-rollback-'));
      const raw = [{ id: 'local', transport: 'local', runner: 'pi', workDir: root,
        pi: { provider: 'fixture', model: 'fixture', sessionDir: path.join(root, 'sessions'), extensions: [], args: [] } }];
      const { call, ctx } = await boot(t, raw.map(normalizeAgent), {}, raw);
      t.after(() => fs.rmSync(root, { recursive: true, force: true }));
      ctx.conversationArchive.ready = true;
      const proc = new EventEmitter();
      proc.stdout = new PassThrough(); proc.stderr = new PassThrough(); proc.stdin = new PassThrough(); proc.kill = () => true;
      ctx.manager.deps.spawn = () => proc;
      const runtime = ctx.manager.runtime('local');
      const data = Buffer.from('rollback proof').toString('base64');
      assert.equal((await call('POST', '/api/agent/local/chat', { message: 'first',
        attachments: [{ name: 'proof.txt', type: 'text/plain', data }] })).status, 200);
      const file = path.join(root, 'session.jsonl');
      const session = `${JSON.stringify({ type: 'session', id: 'rollback-session' })}\n${JSON.stringify({ type: 'message', id: 'one', parentId: null })}\n`;
      fs.writeFileSync(file, session);
      proc.stdout.write(`${JSON.stringify({ type: 'response', command: 'get_state', success: true,
        data: { sessionId: 'rollback-session', sessionFile: file, isStreaming: false } })}\n`);
      await flushEventLoop();
      const before = ctx.store.msg.all.all('dm-local');
      const target = before.find(row => row.content === 'first');
      const attachment = JSON.parse(target.metadata).attachments[0].path;
      const repository = ctx.conversationArchive.repository;
      const oldDelete = repository.deleteMessages;
      const DmAttachments = require('../src/lib/dm-attachments');
      const oldRemove = DmAttachments.prototype.deleteCaptured;
      if (failure === 'database') repository.deleteMessages = () => { throw new Error('fixture database failure'); };
      else DmAttachments.prototype.deleteCaptured = function(records) {
        oldRemove.call(this, records); throw new Error('fixture attachment failure');
      };
      try {
        const request = call('POST', `/api/agent/local/rounds/${operation}`, { messageId: target.id });
        for (let n = 0; n < 100 && !runtime.retractionActive(); n++) await new Promise(resolve => setTimeout(resolve, 5));
        assert.equal(runtime.retractionActive(), true);
        proc.emit('close', 0);
        const result = await request;
        assert.equal(result.status, 500, JSON.stringify(result.body));
        assert.equal(result.body.code, 'retract_storage_failed');
        assert.deepEqual(ctx.store.msg.all.all('dm-local'), before);
        assert.equal(fs.readFileSync(file, 'utf8'), session);
        assert.equal(fs.readFileSync(attachment, 'utf8'), 'rollback proof');
      } finally {
        repository.deleteMessages = oldDelete;
        DmAttachments.prototype.deleteCaptured = oldRemove;
      }
    });
  }
});

