'use strict';

const { assert, boot, EventEmitter, flushEventLoop, fs, normalizeAgent, os, PassThrough, path, test } = require('./routes-helpers.cjs');
const { piSignal } = require('./fixtures/pi-fixture');
const RetractService = require('../src/lib/retract-service');
const ConversationRepository = require('../src/lib/ConversationRepository');

test('retract deletes exactly the selected database rows and preserves the previous turn', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mousecrew-retract-service-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const raw = [{ id: 'local', transport: 'local', runner: 'pi', workDir: root,
    pi: { provider: 'fixture', model: 'fixture', sessionDir: path.join(root, 'sessions'), extensions: [], args: [] } }];
  const { call, ctx } = await boot(t, raw.map(normalizeAgent), {}, raw);
  ctx.conversationArchive.ready = true;
  const proc = new EventEmitter();
  proc.stdout = new PassThrough(); proc.stderr = new PassThrough(); proc.stdin = new PassThrough();
  proc.kill = () => true;
  ctx.manager.deps.spawn = () => proc;
  const runtime = ctx.manager.runtime('local');
  runtime.runner.interject = undefined;
  await call('POST', '/api/agent/local/chat', { message: 'first' });
  const file = path.join(root, 'session.jsonl');
  const header = JSON.stringify({ type: 'session', id: 'queue-session' });
  fs.writeFileSync(file, `${header}\n`);
  proc.stdout.write(`${JSON.stringify({ type: 'response', command: 'get_state', success: true,
    data: { sessionId: 'queue-session', sessionFile: file, isStreaming: false } })}\n`);
  await flushEventLoop();
  const firstEntry = JSON.stringify({ type: 'message', id: 'first-entry', parentId: null, message: { role: 'assistant', content: 'first answer' } });
  fs.appendFileSync(file, `${firstEntry}\n`);
  runtime._handleSignal(piSignal.done('first answer'));
  await flushEventLoop();
  await call('POST', '/api/agent/local/chat', { message: 'second' });
  const secondEntry = JSON.stringify({ type: 'message', id: 'second-entry', parentId: 'first-entry', message: { role: 'user', content: 'second' } });
  fs.appendFileSync(file, `${secondEntry}\n`);
  const target = ctx.store.msg.all.all('dm-local').find(row => row.content === 'second');
  const session = runtime.localSessionId;
  ctx.manager.emit('done', { agent: 'local', text: 'group answer', group: true, localSessionId: session, turn: { id: 'group-turn' } });
  ctx.manager.emit('done', { agent: 'local', text: 'hidden answer', background: true, showReply: false,
    localSessionId: session, turn: { id: 'hidden-turn' } });
  ctx.manager.emit('done', { agent: 'local', text: 'visible background', background: true, showReply: true,
    localSessionId: session, turn: { id: 'background-turn' } });
  await call('POST', '/api/agent/local/chat', { message: 'queued next' });
  const visibleRounds = await call('GET', '/api/agent/local/rounds?from=1');
  assert.ok(visibleRounds.body.rounds.some(round => round.messageId === target.id));
  assert.equal((await call('GET', `/api/agent/local/rounds?messageId=${target.id}`)).body.round.after, 5);
  const start = Date.parse(JSON.parse(target.metadata).retractBoundary.startedAt);
  for (const [output, offset] of [['old shell result', -1000], ['new shell result', 1000]]) {
    ctx.manager.emit('shell:done', { agent: 'local', id: output, command: 'fixture', output,
      localSessionId: runtime.localSessionId, startedAt: new Date(start + offset).toISOString() });
  }
  const before = ctx.store.msg.all.all('dm-local');
  const archive = { ready: true, directory: path.join(root, 'old-archive'), repository: new ConversationRepository(ctx.store) };
  const service = new RetractService({ manager: ctx.manager, store: ctx.store, archive });
  assert.ok(service.page('local', 1, 200).rounds.some(round => round.messageId === target.id));
  assert.equal(service.one('local', target.id).round.messageId, target.id);
  const sent = [], pushed = [];
  ctx.telegram.send = (...args) => { sent.push(args); return Promise.resolve(); };
  ctx.phonePush.notify = (...args) => { pushed.push(args); return Promise.resolve(); };
  const turnId = runtime.currentJob._turn.id;
  const request = service.retract('local', target.id, 'retract');
  await flushEventLoop();
  ctx.manager.emit('done', { agent: 'local', text: 'removed partial', localSessionId: session, turn: { id: turnId } });
  assert.equal(sent.length, 0);
  assert.equal(pushed.length, 0);
  ctx.manager.emit('done', { agent: 'local', text: 'another turn', localSessionId: session, turn: { id: 'unrelated-turn' } });
  assert.equal(sent.length, 1);
  assert.equal(pushed.length, 1);
  proc.emit('close', 0);
  const result = await request;
  const after = ctx.store.msg.all.all('dm-local');
  assert.equal(result.text, 'second');
  assert.deepEqual(result.manifest.messageIds, before.filter(row => !after.some(kept => kept.id === row.id)).map(row => row.id));
  const deletedTurns = [...new Set(before.filter(row => result.manifest.messageIds.includes(row.id)).map(row => {
    const metadata = JSON.parse(row.metadata || '{}');
    return metadata.executionTurnId || metadata.turn?.id;
  }).filter(Boolean))];
  assert.equal(deletedTurns.length, 4);
  assert.deepEqual(result.manifest.turnIds, deletedTurns);
  assert.deepEqual(after.filter(row => row.role !== 'system').map(row => row.content), ['first', 'first answer']);
  assert.equal(after.some(row => row.content === 'old shell result'), true);
  assert.equal(after.some(row => row.content === 'new shell result'), false);
  assert.equal(fs.readFileSync(file, 'utf8'), `${header}\n${firstEntry}\n`);
  assert.equal(result.rounds, 5);
});

test('an unacknowledged Pi interjection follows the stop and retract outcome', async t => {
  for (const scenario of ['success', 'shared attachment', 'cut fails', 'tree not collected', 'database fails', 'attachment removal fails']) await t.test(scenario, async t => {
    const failCut = scenario === 'cut fails';
    const failStop = scenario === 'tree not collected';
    const failDatabase = scenario === 'database fails';
    const failAttachment = scenario === 'attachment removal fails';
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mousecrew-retract-steer-'));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    const raw = [{ id: 'local', transport: 'local', runner: 'pi', workDir: root,
      pi: { provider: 'fixture', model: 'fixture', sessionDir: path.join(root, 'sessions'), extensions: [], args: [] } }];
    const { call, ctx } = await boot(t, raw.map(normalizeAgent), {}, raw);
    const newProc = () => {
      const proc = new EventEmitter();
      proc.stdout = new PassThrough(); proc.stderr = new PassThrough(); proc.stdin = new PassThrough(); proc.kill = () => true;
      return proc;
    };
    const proc = newProc();
    let firstSpawn = true;
    ctx.manager.deps.spawn = () => { if (firstSpawn) { firstSpawn = false; return proc; } return newProc(); };
    const runtime = ctx.manager.runtime('local');
    await call('POST', '/api/agent/local/chat', { message: 'first' });
    const file = path.join(root, 'session.jsonl');
    const header = JSON.stringify({ type: 'session', id: 'steer-session' });
    fs.writeFileSync(file, `${header}\n`);
    proc.stdout.write(`${JSON.stringify({ type: 'response', command: 'get_state', success: true,
      data: { sessionId: 'steer-session', sessionFile: file, isStreaming: false } })}\n`);
    await flushEventLoop();
    const firstEntry = JSON.stringify({ type: 'message', id: 'one', parentId: null, message: { role: 'assistant', content: 'first answer' } });
    fs.appendFileSync(file, `${firstEntry}\n`);
    runtime._handleSignal(piSignal.done('first answer'));
    await flushEventLoop();
    const data = Buffer.from('attachment proof').toString('base64');
    await call('POST', '/api/agent/local/chat', { message: 'second', attachments: [{ name: 'proof.txt', type: 'text/plain', data }] });
    const secondEntry = JSON.stringify({ type: 'message', id: 'two', parentId: 'one', message: { role: 'user', content: 'second' } });
    fs.appendFileSync(file, `${secondEntry}\n`);
    runtime.runner.turnOpenerDelivered = true;
    const sent = await call('POST', '/api/agent/local/chat', { message: 'steer pending' });
    assert.equal(sent.body.interjected, true);
    const turnId = runtime.currentJob._turn.id;
    for (const text of ['partial answer one', 'partial answer two']) {
      ctx.manager.emit('done', { agent: 'local', text, interjectionFollowup: true, localSessionId: runtime.localSessionId, turn: { id: turnId } });
    }
    const before = ctx.store.msg.all.all('dm-local');
    const target = before.find(row => row.content === 'second');
    const interjection = before.find(row => row.content === 'steer pending');
    assert.equal(JSON.parse(interjection.metadata).interjection, 'pending');
    const attachment = JSON.parse(target.metadata).attachments[0].path;
    if (scenario === 'shared attachment') {
      const old = before.find(row => row.content === 'first');
      const metadata = JSON.parse(old.metadata);
      metadata.attachments = [{ path: attachment }];
      const first = attachment.charCodeAt(0).toString(16).padStart(4, '0');
      const encoded = JSON.stringify(metadata).replace(JSON.stringify(attachment), `"\\u${first}${JSON.stringify(attachment).slice(2)}`);
      ctx.store.db.prepare('UPDATE messages SET metadata = ? WHERE id = ?').run(encoded, old.id);
    }
    const archive = { ready: true, directory: path.join(root, 'old-archive'), repository: new ConversationRepository(ctx.store) };
    const service = new RetractService({ manager: ctx.manager, store: ctx.store, archive });
    const SessionFile = require('../src/lib/retract-session-file');
    const DmAttachments = require('../src/lib/dm-attachments');
    const apply = SessionFile.prototype.apply;
    const deleteCaptured = DmAttachments.prototype.deleteCaptured;
    if (failCut) SessionFile.prototype.apply = () => { throw Object.assign(new Error('cut failed'), { code: 'EIO' }); };
    if (failDatabase) archive.repository.deleteMessages = () => { throw new Error('database failed'); };
    if (failAttachment) DmAttachments.prototype.deleteCaptured = function(items) {
      deleteCaptured.call(this, items);
      throw new Error('attachment failed');
    };
    if (failStop) {
      const stop = runtime.stopForRetraction.bind(runtime);
      runtime.stopForRetraction = async token => { await stop(token); throw Object.assign(new Error('tree'), { code: 'retract_stop_failed' }); };
    }
    try {
      const request = service.retract('local', target.id, 'retract');
      await flushEventLoop();
      proc.emit('close', 0);
      if (failCut || failStop || failDatabase || failAttachment) {
        await assert.rejects(request, error => error.status === 500 && error.message.includes('插的那句')
          && (!failStop || error.message.includes('没退干净')));
        const after = ctx.store.msg.all.all('dm-local');
        assert.deepEqual(after.map(row => row.id), before.map(row => row.id));
        assert.equal(JSON.parse(after.find(row => row.id === interjection.id).metadata).interjection, 'requeued');
        assert.equal(runtime.queue[0].opts.messageRowId, interjection.id);
        assert.equal(fs.readFileSync(file, 'utf8'), `${header}\n${firstEntry}\n${secondEntry}\n`);
        assert.equal(fs.readFileSync(attachment, 'utf8'), 'attachment proof');
      } else {
        const result = await request;
        assert.ok(result.manifest.messageIds.includes(interjection.id));
        assert.equal(JSON.parse(interjection.metadata).executionTurnId, turnId);
        assert.equal(before.filter(row => row.role === 'assistant' && row.content.startsWith('partial answer')).length, 2);
        assert.deepEqual(result.manifest.turnIds, [turnId]);
        assert.equal(ctx.store.msg.all.all('dm-local').some(row => row.id === interjection.id), false);
        assert.equal(runtime.queue.some(job => job.opts.messageRowId === interjection.id), false);
        assert.equal(runtime.currentJob, null);
        assert.equal(fs.existsSync(attachment), scenario === 'shared attachment');
        assert.equal(result.attachments[0].data, data);
      }
    } finally { SessionFile.prototype.apply = apply; DmAttachments.prototype.deleteCaptured = deleteCaptured; }
  });
});
