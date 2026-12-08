'use strict';

const { assert, boot, EventEmitter, flushEventLoop, fs, normalizeAgent, os, PassThrough, path, test } = require('./routes-helpers.cjs');

test('retract returns the original text rather than the attachment-enriched runner prompt', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'retract-original-text-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const raw = [{ id: 'local', transport: 'local', runner: 'pi', workDir: root,
    pi: { provider: 'fixture', model: 'fixture', sessionDir: path.join(root, 'sessions'), extensions: [], args: [] } }];
  const { call, ctx } = await boot(t, raw.map(normalizeAgent), {}, raw);
  ctx.conversationArchive.ready = true;
  const proc = new EventEmitter();
  proc.stdout = new PassThrough(); proc.stderr = new PassThrough(); proc.stdin = new PassThrough(); proc.kill = () => true;
  ctx.manager.deps.spawn = () => proc;
  const runtime = ctx.manager.runtime('local');
  const data = Buffer.from('attachment contents').toString('base64');
  assert.equal((await call('POST', '/api/agent/local/chat', {
    message: 'original words', attachments: [{ name: 'proof.txt', type: 'text/plain', data }],
  })).status, 200);
  const file = path.join(root, 'session.jsonl');
  fs.writeFileSync(file, `${JSON.stringify({ type: 'session', id: 'original-session' })}\n`);
  proc.stdout.write(`${JSON.stringify({ type: 'response', command: 'get_state', success: true,
    data: { sessionId: 'original-session', sessionFile: file, isStreaming: false } })}\n`);
  await flushEventLoop();
  const target = ctx.store.msg.all.all('dm-local').find(row => row.content === 'original words');
  const attachment = JSON.parse(target.metadata).attachments[0];
  assert.ok(runtime.currentJob.message.includes(attachment.path));
  assert.notEqual(runtime.currentJob.message, target.content);
  const request = call('POST', '/api/agent/local/rounds/retract', { messageId: target.id });
  for (let n = 0; n < 100 && !runtime.retractionActive(); n++) await new Promise(resolve => setTimeout(resolve, 5));
  assert.equal(runtime.retractionActive(), true);
  proc.emit('close', 0);
  const result = await request;
  assert.equal(result.status, 200);
  assert.equal(result.body.text, 'original words');
  assert.deepEqual(result.body.attachments, [{ name: 'proof.txt', type: 'text/plain', data }]);
});
