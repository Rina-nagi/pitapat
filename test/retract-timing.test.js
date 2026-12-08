'use strict';

const { performance } = require('node:perf_hooks');
const { assert, boot, EventEmitter, flushEventLoop, fs, normalizeAgent, PassThrough, path, test } = require('./routes-helpers.cjs');
const { temporaryRoot } = require('./server-cli-fixture.cjs');
const { piSignal } = require('./fixtures/pi-fixture');
const { SessionManager } = require('../desktop/node_modules/@earendil-works/pi-coding-agent/dist/index.js');
const RetractService = require('../src/lib/retract-service');
const RetractSessionFile = require('../src/lib/retract-session-file');
const DmAttachments = require('../src/lib/dm-attachments');
const { FILE_NAME } = require('../src/lib/logbook');

async function scene(t) {
  const { root } = temporaryRoot(t);
  const raw = [{ id: 'local', transport: 'local', runner: 'pi', workDir: root,
    pi: { provider: 'fixture', model: 'fixture', sessionDir: path.join(root, 'sessions'), extensions: [], args: [] } }];
  const { call, ctx, dir } = await boot(t, raw.map(normalizeAgent), {}, raw);
  ctx.conversationArchive.ready = true;
  const proc = new EventEmitter();
  proc.stdout = new PassThrough(); proc.stderr = new PassThrough(); proc.stdin = new PassThrough();
  proc.kill = () => true;
  ctx.manager.deps.spawn = () => proc;
  const runtime = ctx.manager.runtime('local');
  const session = SessionManager.create(root, raw[0].pi.sessionDir);
  session.appendMessage({ role: 'user', content: 'retained', timestamp: Date.now() });
  session.appendMessage({ role: 'assistant', content: [{ type: 'text', text: 'retained answer' }], stopReason: 'stop', timestamp: Date.now() });
  assert.equal((await call('POST', '/api/agent/local/chat', { message: 'first' })).status, 200);
  proc.stdout.write(JSON.stringify({ type: 'response', command: 'get_state', success: true,
    data: { sessionId: session.getSessionId(), sessionFile: session.getSessionFile(), isStreaming: false } }) + '\n');
  await flushEventLoop();
  session.appendMessage({ role: 'user', content: 'first', timestamp: Date.now() });
  session.appendMessage({ role: 'assistant', content: [{ type: 'text', text: 'first answer' }], stopReason: 'stop', timestamp: Date.now() });
  runtime._handleSignal(piSignal.done('first answer'));
  await flushEventLoop();
  assert.equal((await call('POST', '/api/agent/local/chat', { message: 'target',
    attachments: [{ name: 'timed.txt', type: 'text/plain', data: Buffer.from('timed attachment').toString('base64') }] })).status, 200);
  session.appendMessage({ role: 'user', content: 'target', timestamp: Date.now() });
  const target = ctx.store.msg.all.all('dm-local').find(row => row.content === 'target');
  assert.ok(target);
  const service = new RetractService({ manager: ctx.manager, store: ctx.store, archive: ctx.conversationArchive,
    logbook: ctx.logbook, traces: { clean() {} } });
  return { ctx, dir, proc, runtime, service, target, attachment: JSON.parse(target.metadata).attachments[0].path };
}

test('the real retract entry persists each phase on failed precheck, immediate exit, hard kill, held pipes and timeout', async t => {
  for (const mode of ['precheck failure', 'immediate', 'ignores TERM', 'held pipes', 'timeout']) await t.test(mode, async t => {
    const { ctx, dir, proc, service, target } = await scene(t);
    let now = 0;
    const signals = [];
    const step = milliseconds => { now += milliseconds; t.mock.timers.tick(milliseconds); };
    t.mock.method(performance, 'now', () => now);
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const inspected = service.inspect;
    t.mock.method(service, 'inspect', function(...args) { now += 7; return inspected.apply(this, args); });
    const apply = RetractSessionFile.prototype.apply;
    t.mock.method(RetractSessionFile.prototype, 'apply', function() { now += 11; return apply.call(this); });
    const deleteMessages = ctx.conversationArchive.repository.deleteMessages;
    t.mock.method(ctx.conversationArchive.repository, 'deleteMessages', function(...args) {
      now += 13; return deleteMessages.apply(this, args);
    });
    t.mock.method(service.traces, 'clean', () => { now += 17; });
    const precheckError = new Error('fixture read failure');
    if (mode === 'precheck failure') t.mock.method(service, 'findCandidate', () => { now += 7; throw precheckError; });
    proc.stdin.end = () => {
      if (mode === 'immediate' || mode === 'held pipes') {
        now += 10; proc.emit('exit', 0);
        if (mode === 'immediate') { now += 4; proc.emit('close', 0); }
      }
    };
    proc.kill = signal => {
      signals.push(signal);
      if (mode === 'ignores TERM' && signal === 'SIGKILL') {
        proc.emit('exit', null, 'SIGKILL'); now += 4; proc.emit('close', null, 'SIGKILL');
      }
      return true;
    };
    try {
      let settled = false;
      const request = service.retract('local', target.id, 'retract').then(value => { settled = true; return value; });
      const rejected = mode === 'precheck failure'
        ? assert.rejects(request, error => error === precheckError, 'precheck failures preserve the original error before stopping')
        : mode === 'timeout' ? assert.rejects(request, { code: 'retract_stop_timeout' }) : null;
      if (mode === 'ignores TERM') { step(200); assert.deepEqual(signals, ['SIGTERM']); step(4800); }
      if (mode === 'held pipes') {
        await Promise.resolve();
        assert.equal(settled, false, 'an exit alone cannot authorize truncating the session');
        assert.ok(ctx.store.msg.all.all('dm-local').some(row => row.id === target.id));
        step(40); proc.emit('close', 0);
      }
      if (mode === 'precheck failure') await rejected;
      else if (mode === 'timeout') { step(200); step(4800); step(5000); await rejected; }
      else await request;
      const entries = ctx.logbook.query({ agent: 'local', kind: 'retract' }).entries;
      const timings = entries.filter(entry => entry.text.startsWith('{"event":"timing"'));
      assert.equal(timings.length, 1, 'each request has exactly one timing line');
      const timing = JSON.parse(timings[0].text);
      const expected = mode === 'precheck failure' ? [null, null, null] : mode === 'immediate' ? [14, 10, 4]
        : mode === 'ignores TERM' ? [5004, 5000, 4] : mode === 'held pipes' ? [50, 10, 40] : [10000, null, null];
      const failed = mode === 'precheck failure' || mode === 'timeout';
      assert.deepEqual([timing.stopMs, timing.exitMs, timing.pipeCloseMs], expected);
      assert.equal(timing.readMs, failed ? 7 : 14);
      assert.deepEqual([timing.sessionMs, timing.databaseMs, timing.tracesMs], failed ? [null, null, null] : [11, 13, 17]);
      assert.equal(timing.totalMs, (expected[0] ?? 0) + (failed ? 7 : 55));
      assert.equal(timing.ok, !failed);
      assert.equal(timing.code, mode === 'timeout' ? 'retract_stop_timeout' : null);
      assert.equal(ctx.store.msg.all.all('dm-local').some(row => row.id === target.id), failed);
      const disk = fs.readFileSync(path.join(dir, FILE_NAME), 'utf8').trim().split('\n').map(JSON.parse);
      assert.deepEqual(disk.find(entry => entry.seq === timings[0].seq), timings[0]);
      ctx.logbook.append({ agent: 'local', kind: 'stderr', text: 'known removable text' });
      ctx.logbook.removeRetracted('local', '2000-01-01', '2099-01-01');
      const retained = ctx.logbook.query({ agent: 'local' }).entries;
      assert.ok(retained.some(entry => entry.kind === 'stderr' && entry.text === '（这一轮已撤回）'));
      assert.deepEqual(retained.find(entry => entry.seq === timings[0].seq), timings[0], 'later retractions retain timing diagnostics');
    } finally {
      t.mock.timers.reset();
      t.mock.restoreAll();
    }
  });
});

test('real retract timing separates transaction work from attachment, prewrite and rollback file work', async t => {
  for (const mode of ['success', 'rollback']) await t.test(mode, async t => {
    const { ctx, proc, runtime, service, target, attachment } = await scene(t);
    const sessionBefore = fs.readFileSync(runtime.currentSessionFile());
    assert.match(sessionBefore.toString('utf8'), /target/);
    assert.equal(fs.readFileSync(attachment, 'utf8'), 'timed attachment');
    let now = 0, transactionMs = 0;
    t.mock.method(performance, 'now', () => now);
    const transaction = ctx.store.transaction;
    t.mock.method(ctx.store, 'transaction', function(action) {
      const run = transaction.call(this, action);
      return () => {
        now += 3; transactionMs += 3;
        try { return run(); }
        finally { now += 5; transactionMs += 5; }
      };
    });
    const remove = ctx.conversationArchive.repository.deleteMessages;
    t.mock.method(ctx.conversationArchive.repository, 'deleteMessages', function(...args) {
      now += 2; return remove.apply(this, args);
    });
    const deleteCaptured = DmAttachments.prototype.deleteCaptured;
    t.mock.method(DmAttachments.prototype, 'deleteCaptured', function(items) {
      now += 7000; return deleteCaptured.call(this, items);
    });
    const restoreCaptured = DmAttachments.prototype.restoreCaptured;
    t.mock.method(DmAttachments.prototype, 'restoreCaptured', function(items) {
      now += 3000; return restoreCaptured.call(this, items);
    });
    const restore = RetractSessionFile.prototype.restore;
    t.mock.method(RetractSessionFile.prototype, 'restore', function() { now += 11; return restore.call(this); });
    const clearTitle = runtime.clearRetractedTitle;
    t.mock.method(runtime, 'clearRetractedTitle', function(ids) {
      now += 7;
      if (mode === 'rollback') throw Object.assign(new Error('fixture title failure'), { code: 'EIO' });
      return clearTitle.call(this, ids);
    });
    const discard = ctx.manager.discardHandoffPrewrite;
    t.mock.method(ctx.manager, 'discardHandoffPrewrite', function(...args) {
      now += 500; return discard.apply(this, args);
    });
    t.mock.method(service.traces, 'clean', () => { now += 17; });
    proc.stdin.end = () => { proc.emit('exit', 0); proc.emit('close', 0); };
    try {
      if (mode === 'rollback') await assert.rejects(service.retract('local', target.id, 'retract'), { code: 'retract_storage_failed' });
      else await service.retract('local', target.id, 'retract');
      const entries = ctx.logbook.query({ agent: 'local', kind: 'retract' }).entries;
      const entry = entries.find(item => item.text.startsWith('{"event":"timing"'));
      const timing = JSON.parse(entry.text);
      assert.ok(transactionMs > 0, 'the real transaction boundary was reached');
      assert.equal(timing.databaseMs, 2 + transactionMs, 'database time includes transaction work but excludes file cleanup');
      assert.equal(timing.tracesMs, mode === 'success' ? 7524 : 10007, 'file cleanup, prewrite and file restoration have their own time');
      assert.equal(timing.sessionMs, mode === 'success' ? 0 : 11);
      assert.equal(timing.totalMs, timing.stopMs + timing.readMs + timing.sessionMs + timing.databaseMs + timing.tracesMs);
      assert.equal(timing.ok, mode === 'success');
      assert.equal(ctx.store.msg.all.all('dm-local').some(row => row.id === target.id), mode === 'rollback');
      if (mode === 'rollback') {
        assert.deepEqual(fs.readFileSync(runtime.currentSessionFile()), sessionBefore);
        assert.equal(fs.readFileSync(attachment, 'utf8'), 'timed attachment');
      } else assert.equal(fs.existsSync(attachment), false);
    } finally { t.mock.restoreAll(); }
  });
});
