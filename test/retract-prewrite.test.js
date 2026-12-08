'use strict';

const { assert, boot, EventEmitter, flushEventLoop, fs, normalizeAgent, openNumberedAgentEvents, os, PassThrough, path, test } = require('./routes-helpers.cjs');
const PiHandoffPrewrite = require('../src/lib/pi-handoff-prewrite');
const RetractService = require('../src/lib/retract-service');

test('prewrite cleanup failure is reported and the abandoned private copy is removed', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'retract-prewrite-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const raw = [{ id: 'local', transport: 'local', runner: 'pi', workDir: root,
    pi: { provider: 'fixture', model: 'fixture', sessionDir: path.join(root, 'sessions'), extensions: [], args: [] } }];
  const { call, ctx, base } = await boot(t, raw.map(normalizeAgent), {}, raw);
  ctx.conversationArchive.ready = true;
  const proc = new EventEmitter();
  proc.stdout = new PassThrough(); proc.stderr = new PassThrough(); proc.stdin = new PassThrough(); proc.kill = () => true;
  ctx.manager.deps.spawn = () => proc;
  const runtime = ctx.manager.runtime('local');
  await call('POST', '/api/agent/local/chat', { message: 'to be removed' });
  const file = path.join(root, 'session.jsonl');
  fs.writeFileSync(file, `${JSON.stringify({ type: 'session', id: 'prewrite-session' })}\n`);
  proc.stdout.write(`${JSON.stringify({ type: 'response', command: 'get_state', success: true,
    data: { sessionId: 'prewrite-session', sessionFile: file, isStreaming: false } })}\n`);
  await flushEventLoop();
  const target = ctx.store.msg.all.all('dm-local').find(row => row.content === 'to be removed');
  const prewrite = new PiHandoffPrewrite(ctx.manager.get('local'));
  const privateCopy = path.join(prewrite.privateRoot(prewrite.cfg), 'fixture', 'copied-session.jsonl');
  fs.mkdirSync(path.dirname(privateCopy), { recursive: true });
  fs.writeFileSync(privateCopy, 'to be removed');
  const handoffPath = path.join(path.dirname(privateCopy), 'handoff.md');
  const handoff = 'to be removed';
  fs.writeFileSync(handoffPath, handoff);
  const record = { settled: true, products: [{ name: 'work' }], results: new Map([['work', { handoffPath, handoff }]]),
    finalPaths: new Set(), root: path.dirname(privateCopy), access: null, proc: null };
  prewrite.record = record;
  prewrite.invalidReason = () => null;
  assert.equal(prewrite.isReady(runtime), true);
  let cleanupAttempts = 0;
  prewrite.cleanup = () => { cleanupAttempts++; throw Object.assign(new Error('fixture cleanup failed'), { code: 'EIO' }); };
  ctx.manager._handoffPrewrites.set('local', prewrite);
  const retract = RetractService.prototype.retract;
  let manifest;
  RetractService.prototype.retract = function(id, messageId, operation, onRemoved) {
    return retract.call(this, id, messageId, operation, result => { manifest = result.manifest; return onRemoved(result); });
  };
  t.after(() => { RetractService.prototype.retract = retract; });
  const events = await openNumberedAgentEvents(base, 'local');
  t.after(() => events.cancel());
  assert.equal((await events.next()).data.type, 'hello');
  const request = call('POST', '/api/agent/local/rounds/retract', { messageId: target.id });
  for (let n = 0; n < 100 && !runtime.retractionActive(); n++) await new Promise(resolve => setTimeout(resolve, 5));
  assert.equal(runtime.retractionActive(), true);
  proc.emit('close', 0);
  const result = await request;
  assert.equal(result.status, 200);
  assert.equal(cleanupAttempts, 1);
  assert.equal(manifest.prewriteCleanupIncomplete, true);
  assert.deepEqual(manifest.messageIds, result.body.removed.messageIds);
  assert.equal(ctx.store.msg.all.all('dm-local').some(row => row.id === target.id), false);
  assert.equal(fs.existsSync(privateCopy), false);
  assert.equal(await prewrite.take(runtime), null);
  assert.throws(() => ctx.manager.commitHandoffPrewrite('local', record, { name: 'work', target: path.join(root, 'handoff.md') }), /unavailable/);
  let event;
  for (let n = 0; n < 20; n++) {
    event = await events.next();
    if (event.data.type === 'rounds:removed') break;
  }
  assert.deepEqual(event.data.messageIds, result.body.removed.messageIds);
});
