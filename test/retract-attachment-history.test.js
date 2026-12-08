'use strict';

const { assert, boot, EventEmitter, flushEventLoop, fs, normalizeAgent, PassThrough, path, test } = require('./routes-helpers.cjs');
const { temporaryRoot } = require('./server-cli-fixture.cjs');
const { piSignal } = require('./fixtures/pi-fixture');
const RetractService = require('../src/lib/retract-service');
const ReferenceService = require('./fixtures/retract-reference/retract-service');
const ConversationRepository = require('../src/lib/ConversationRepository');
const DmAttachments = require('../src/lib/dm-attachments');

for (const scenario of ['windows path', 'unicode escape', 'attachment object', 'string element', 'null metadata', 'json null metadata', 'malformed metadata', 'malformed reference']) {
  test(`retract handles retained historical metadata: ${scenario}`, async t => {
    const { root } = temporaryRoot(t);
    const raw = [{ id: 'local', transport: 'local', runner: 'pi', workDir: root,
      pi: { provider: 'fixture', model: 'fixture', sessionDir: path.join(root, 'sessions'), extensions: [], args: [] } }];
    const { call, ctx } = await boot(t, raw.map(normalizeAgent), {}, raw);
    const proc = new EventEmitter();
    proc.stdout = new PassThrough(); proc.stderr = new PassThrough(); proc.stdin = new PassThrough(); proc.kill = () => true;
    ctx.manager.deps.spawn = () => proc;
    const runtime = ctx.manager.runtime('local');
    await call('POST', '/api/agent/local/chat', { message: 'old message' });
    const session = path.join(root, 'session.jsonl');
    const header = JSON.stringify({ type: 'session', id: 'history-session' });
    fs.writeFileSync(session, `${header}\n`);
    proc.stdout.write(`${JSON.stringify({ type: 'response', command: 'get_state', success: true,
      data: { sessionId: 'history-session', sessionFile: session, isStreaming: false } })}\n`);
    await flushEventLoop();
    const first = JSON.stringify({ type: 'message', id: 'first', parentId: null, message: { role: 'assistant', content: 'answer' } });
    fs.appendFileSync(session, `${first}\n`);
    runtime._handleSignal(piSignal.done('answer'));
    await flushEventLoop();
    const data = Buffer.from('attachment proof').toString('base64');
    await call('POST', '/api/agent/local/chat', { message: 'target', attachments: [{ name: 'file.txt', type: 'text/plain', data }] });
    fs.appendFileSync(session, `${JSON.stringify({ type: 'message', id: 'second', parentId: 'first', message: { role: 'user', content: 'target' } })}\n`);
    const rows = ctx.store.msg.all.all('dm-local');
    const old = rows.find(row => row.content === 'old message');
    const target = rows.find(row => row.content === 'target');
    const targetMetadata = JSON.parse(target.metadata);
    targetMetadata.retractBoundary.preceding.push({ messageId: old.id, turnId: 'old-turn' });
    let attachment = targetMetadata.attachments[0].path;
    let deleted = [];
    if (scenario === 'windows path') {
      attachment = 'C:\\example\\folder\\file.txt';
      targetMetadata.attachments[0].path = attachment;
      t.mock.method(DmAttachments.prototype, 'capture', records => records.map(record => ({ ...record, bytes: Buffer.from('attachment proof') })));
      t.mock.method(DmAttachments.prototype, 'deleteCaptured', records => { deleted = records; });
    }
    ctx.store.db.prepare('UPDATE messages SET metadata = ? WHERE id = ?').run(JSON.stringify(targetMetadata), target.id);
    let historical = JSON.stringify({ localSessionId: 'old', attachments: [{ path: attachment }] });
    if (scenario === 'unicode escape') {
      const code = attachment.charCodeAt(0).toString(16).padStart(4, '0');
      historical = historical.replace(JSON.stringify(attachment), `"\\u${code}${JSON.stringify(attachment).slice(2)}`);
    }
    if (scenario === 'attachment object') historical = JSON.stringify({ localSessionId: 'old', attachments: { path: attachment } });
    if (scenario === 'string element') historical = JSON.stringify({ localSessionId: 'old', attachments: [attachment] });
    if (scenario === 'null metadata') historical = null;
    if (scenario === 'json null metadata') historical = 'null';
    if (scenario === 'malformed metadata' || scenario === 'malformed reference') historical = '{bad';
    ctx.store.db.prepare('UPDATE messages SET metadata = ?, ts = ? WHERE id = ?').run(historical, '2020-01-01T00:00:00.000Z', old.id);
    const archive = { ready: true, directory: path.join(root, 'old-archive'), repository: new ConversationRepository(ctx.store) };
    const Service = scenario === 'malformed reference' ? ReferenceService : RetractService;
    const service = new Service({ manager: ctx.manager, store: ctx.store, archive });
    const invalid = scenario === 'malformed metadata' || scenario === 'json null metadata';
    if (invalid) {
      t.mock.method(runtime, 'beginRetraction', () => assert.fail('must reject before stopping the window'));
      assert.throws(() => service.one('local', target.id),
        error => error.status === 409 && error.code === 'round_unavailable' && error.message === '这一轮现在不能撤回');
    }
    const request = service.retract('local', target.id, 'retract');
    if (!invalid) { await flushEventLoop(); proc.emit('close', 0); }
    if (invalid) {
      await assert.rejects(request, error => error.status === 409 && error.code === 'round_unavailable'
        && error.message === '这一轮现在不能撤回');
      assert.ok(ctx.store.msg.all.all('dm-local').some(row => row.id === target.id));
      assert.match(fs.readFileSync(session, 'utf8'), /"id":"second"/);
      assert.equal(fs.existsSync(attachment), true);
    } else if (scenario === 'malformed reference') {
      await assert.rejects(request, error => error.status === 500 && error.code === 'retract_failed'
        && error.message === '撤回失败；已经停下了，你插的那句会照停下以后的规矩接着发');
      assert.ok(ctx.store.msg.all.all('dm-local').some(row => row.id === target.id));
      assert.equal(fs.existsSync(attachment), true);
    } else {
      await request;
      if (scenario === 'windows path') assert.equal(deleted.length, 0);
      else assert.equal(fs.existsSync(attachment), scenario === 'unicode escape');
    }
  });
}
