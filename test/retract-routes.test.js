'use strict';

const { assert, boot, EventEmitter, flushEventLoop, fs, normalizeAgent, openNumberedAgentEvents, os, PassThrough, path, test } = require('./routes-helpers.cjs');
const { piSignal } = require('./fixtures/pi-fixture');
const { randomUUID } = require('node:crypto');
const RetractService = require('../src/lib/retract-service');

test('round endpoints require a token and refuse a key belonging to another window', async t => {
  const raw = [{ id: 'local', transport: 'local', runner: 'pi', workDir: os.tmpdir(),
    pi: { provider: 'fixture', model: 'fixture', extensions: [], args: [] } }];
  const { call } = await boot(t, raw.map(normalizeAgent), {}, raw);
  const issued = await call('POST', '/api/device-keys', { name: 'other device', issueId: randomUUID() });
  assert.equal(issued.status, 200);
  const pushed = await call('POST', '/api/group/roster', { device: 'other-device', entries: [
    { id: 'other-window', mouse: 'other-mouse', name: 'Other window', kind: 'main' },
  ] }, { token: issued.body.key });
  assert.equal(pushed.status, 200);
  assert.equal((await call('POST', '/api/agent/missing/chat', { message: 'hello' }, { token: issued.body.key })).status, 404);
  assert.equal((await call('POST', '/api/agent/missing/shell', { command: 'echo hello' })).status, 404);
  assert.equal((await call('POST', '/api/agent/missing/shell', { command: 'echo hello' }, { token: issued.body.key })).status, 403);
  assert.equal((await call('POST', '/api/agent/local/shell', { command: 'echo hello' }, { token: issued.body.key })).status, 403);
  for (const [method, suffix, body] of [['GET', '?from=1', undefined], ['POST', '/retract', { messageId: 1 }], ['POST', '/regenerate', { messageId: 1 }]]) {
    const url = `/api/agent/local/rounds${suffix}`;
    assert.equal((await call(method, url, body, { token: null })).status, 401);
    assert.equal((await call(method, url, body, { token: issued.body.key })).status, 403);
  }
});

test('HTTP retract exposes only the agreed fields and emits the deleted row ids', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'retract-route-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const raw = [{ id: 'local', transport: 'local', runner: 'pi', workDir: root,
    pi: { provider: 'fixture', model: 'fixture', sessionDir: path.join(root, 'sessions'), extensions: [], args: [] } }];
  const { call, ctx, base } = await boot(t, raw.map(normalizeAgent), {}, raw);
  ctx.conversationArchive.ready = true;
  const proc = new EventEmitter();
  proc.stdout = new PassThrough(); proc.stderr = new PassThrough(); proc.stdin = new PassThrough(); proc.kill = () => true;
  ctx.manager.deps.spawn = () => proc;
  const runtime = ctx.manager.runtime('local');
  await call('POST', '/api/agent/local/chat', { message: 'first' });
  const file = path.join(root, 'session.jsonl');
  fs.writeFileSync(file, `${JSON.stringify({ type: 'session', id: 'route-session' })}\n`);
  proc.stdout.write(`${JSON.stringify({ type: 'response', command: 'get_state', success: true,
    data: { sessionId: 'route-session', sessionFile: file, isStreaming: false } })}\n`);
  await flushEventLoop();
  fs.appendFileSync(file, `${JSON.stringify({ type: 'message', id: 'one', parentId: null })}\n`);
  runtime._handleSignal(piSignal.done('first answer'));
  await flushEventLoop();
  const legacy = ctx.store.msg.all.all('dm-local').find(row => row.content === 'first');
  const oldMetadata = JSON.parse(legacy.metadata);
  delete oldMetadata.retractBoundary;
  ctx.store.db.prepare('UPDATE messages SET metadata = ? WHERE id = ?').run(JSON.stringify(oldMetadata), legacy.id);
  const beforeLegacy = ctx.store.msg.all.all('dm-local');
  const legacyRounds = await call('GET', '/api/agent/local/rounds?from=1');
  assert.equal(legacyRounds.body.rounds.some(row => row.messageId === legacy.id), false);
  const legacyRound = await call('GET', `/api/agent/local/rounds?messageId=${legacy.id}`);
  assert.equal(legacyRound.status, 409);
  assert.equal(legacyRound.body.code, 'missing_boundary');
  for (const operation of ['retract', 'regenerate']) {
    const result = await call('POST', `/api/agent/local/rounds/${operation}`, { messageId: legacy.id });
    assert.equal(result.status, 409);
    assert.equal(result.body.code, 'missing_boundary');
    assert.match(result.body.error, /上线以前.*没记下从哪截/);
  }
  assert.deepEqual(ctx.store.msg.all.all('dm-local'), beforeLegacy);
  await call('POST', '/api/agent/local/chat', { message: 'second' });
  fs.appendFileSync(file, `${JSON.stringify({ type: 'message', id: 'two', parentId: 'one' })}\n`);
  const target = ctx.store.msg.all.all('dm-local').find(row => row.content === 'second');
  const removedTurn = runtime.currentJob._turn.id;
  ctx.manager.emit('done', { agent: 'local', text: 'second answer', background: true, showReply: true, localSessionId: runtime.localSessionId, turn: { id: removedTurn } });
  for (const backgroundPlacement of ['standalone', 'opener', 'turn']) ctx.manager.emit('background-task', {
    agent: 'local', action: 'finished', sessionId: runtime.localSessionId, taskId: `task-${backgroundPlacement}`,
    kind: 'pi', runId: null, status: 'completed', ts: new Date().toISOString(), backgroundPlacement,
    ...(backgroundPlacement === 'standalone' ? {} : { turnId: removedTurn }),
  });
  const independent = ctx.store.msg.all.all('dm-local').find(row => JSON.parse(row.metadata || '{}').backgroundPlacement === 'standalone');
  assert.ok(independent);
  const list = await call('GET', '/api/agent/local/rounds?from=1');
  assert.equal(list.status, 200);
  const listed = list.body.rounds.find(row => row.messageId === target.id);
  assert.ok(listed, 'her line is offered as a round');
  assert.equal((await call('GET', `/api/agent/local/rounds?messageId=${target.id}`)).status, 200);
  assert.equal(listed.turnId, JSON.parse(target.metadata).executionTurnId || null,
    'each round carries the turn id her line was answered in, so the window can match replies');
  for (const operation of ['retract', 'regenerate']) {
    assert.equal((await call('POST', `/api/agent/local/rounds/${operation}`, { messageId: 987654321 })).status, 404);
  }
  const events = await openNumberedAgentEvents(base, 'local');
  t.after(() => events.cancel());
  assert.equal((await events.next()).data.type, 'hello');
  const append = ctx.logbook.append;
  const logAttempts = { info: 0, warn: 0 };
  let warningAttempted;
  const warning = new Promise(resolve => { warningAttempted = resolve; });
  ctx.logbook.append = function(entry, ...rest) {
    if (entry.kind === 'retract') {
      logAttempts[entry.level] = (logAttempts[entry.level] || 0) + 1;
      if (entry.level === 'warn') warningAttempted();
      throw Object.assign(new Error('fixture log failure'), { code: 'EIO' });
    }
    return append.call(this, entry, ...rest);
  };
  const retract = RetractService.prototype.retract;
  let deliveredManifest;
  RetractService.prototype.retract = function(id, messageId, operation, onRemoved) {
    return retract.call(this, id, messageId, operation, result => { deliveredManifest = result.manifest; return onRemoved(result); });
  };
  t.after(() => { ctx.logbook.append = append; RetractService.prototype.retract = retract; });
  const request = call('POST', '/api/agent/local/rounds/retract', { messageId: target.id });
  for (let n = 0; n < 100 && !runtime.retractionActive(); n++) await new Promise(resolve => setTimeout(resolve, 5));
  assert.equal(runtime.retractionActive(), true);
  const other = await call('POST', '/api/device-keys', { name: 'unrelated device', issueId: randomUUID() });
  assert.equal(other.status, 200);
  assert.equal((await call('POST', '/api/agent/local/chat', { message: 'while removing' }, { token: other.body.key })).status, 403);
  assert.equal((await call('POST', '/api/agent/local/chat', { message: 'while removing' })).status, 409);
  let shellStarts = 0;
  runtime._shellSpawn = () => { shellStarts++; throw new Error('unexpected shell start'); };
  assert.equal((await call('POST', '/api/agent/local/shell', { command: 'echo test' }, { token: other.body.key })).status, 403);
  const shellDuringRemoval = await call('POST', '/api/agent/local/shell', { command: 'echo test' });
  assert.equal(shellDuringRemoval.status, 409);
  assert.equal(shellDuringRemoval.body.code, 'retract_busy');
  assert.equal(shellStarts, 0);
  for (const operation of ['retract', 'regenerate']) {
    assert.equal((await call('POST', `/api/agent/local/rounds/${operation}`, { messageId: target.id })).status, 409);
  }
  proc.emit('close', 0);
  const result = await request;
  assert.equal(result.status, 200);
  assert.deepEqual(Object.keys(result.body).sort(), ['attachments', 'ok', 'removed', 'text']);
  assert.equal(result.body.text, 'second');
  await warning;
  assert.equal(logAttempts.info, 2);
  assert.ok(logAttempts.warn >= 1);
  assert.equal(ctx.store.msg.all.all('dm-local').some(row => row.id === target.id), false);
  const history = (await call('GET', '/api/agent/local/history')).body.messages;
  const kept = history.find(row => row.id === independent.id);
  assert.ok(kept);
  assert.equal(kept.ts, independent.ts);
  assert.equal(kept.metadata, independent.metadata);
  assert.equal(kept.content, independent.content);
  assert.equal(history.some(row => ['opener', 'turn'].includes(JSON.parse(row.metadata || '{}').backgroundPlacement)), false);
  assert.equal(result.body.removed.messageIds.includes(independent.id), false);
  assert.deepEqual(deliveredManifest.messageIds, result.body.removed.messageIds);
  assert.deepEqual(deliveredManifest.turnIds, [removedTurn]);
  assert.deepEqual(Object.keys(result.body.removed).sort(), ['messageIds', 'rounds']);
  let event;
  for (let n = 0; n < 20; n++) {
    event = await events.next();
    if (event.data.type === 'rounds:removed') break;
  }
  assert.equal(event.data.type, 'rounds:removed');
  assert.ok(Number.isSafeInteger(event.id));
  assert.deepEqual(event.data.messageIds, result.body.removed.messageIds);
});

test('HTTP retract refuses a later message delivered to an earlier Claude subagent', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'retract-claude-relay-route-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const raw = [{ id: 'local', transport: 'local', runner: 'claude', workDir: root }];
  const { call, ctx } = await boot(t, raw.map(normalizeAgent), {}, raw);
  ctx.conversationArchive.ready = true;
  const runtime = ctx.manager.runtime('local');
  runtime.send = async (_message, options) => {
    const session = runtime.ensureLocalSession();
    options.onStart(session, randomUUID(), new Date().toISOString());
    return { text: '', localSessionId: session };
  };
  await call('POST', '/api/agent/local/chat', { message: 'start agent' });
  const file = path.join(root, 'session.jsonl');
  const agents = path.join(root, 'session', 'subagents');
  fs.mkdirSync(agents, { recursive: true });
  fs.writeFileSync(path.join(agents, 'agent-a123.jsonl'), 'agent log includes the delivered message');
  fs.writeFileSync(path.join(agents, 'agent-a123.meta.json'), JSON.stringify({ name: 'subby' }));
  const row = value => `${JSON.stringify(value)}\n`;
  const kept = row({ type: 'assistant', uuid: 'launch', message: { content: [{ type: 'tool_use', id: 'call', name: 'Agent', input: { name: 'subby' } }] } })
    + row({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'call' }] }, toolUseResult: { agentId: 'a123' } })
    + row({ type: 'assistant', uuid: 'boundary', message: { content: [{ type: 'text', text: 'agent started' }] } });
  fs.writeFileSync(file, kept);
  runtime.currentSessionFile = () => file;
  await call('POST', '/api/agent/local/chat', { message: 'send to agent' });
  const target = ctx.store.msg.all.all('dm-local').find(item => item.content === 'send to agent');
  assert.deepEqual(JSON.parse(target.metadata).retractBoundary.boundary, { uuid: 'boundary' });
  fs.appendFileSync(file, row({ type: 'assistant', uuid: 'send', message: { content: [{ type: 'tool_use', id: 'send', name: 'SendMessage', input: { to: 'subby' } }] } }));
  const original = fs.readFileSync(file, 'utf8');
  const rows = ctx.store.msg.all.all('dm-local');
  const inspection = new RetractService({ manager: ctx.manager, store: ctx.store, archive: ctx.conversationArchive }).inspect('local', undefined, target.id);
  assert.ok(inspection.candidates.some(item => item.row.id === target.id));
  const result = await call('POST', '/api/agent/local/rounds/retract', { messageId: target.id });
  assert.equal(result.status, 409);
  assert.match(JSON.stringify(result.body), /这几轮给更早起的子代理递过话/);
  assert.deepEqual(ctx.store.msg.all.all('dm-local'), rows);
  assert.equal(fs.readFileSync(file, 'utf8'), original);
  assert.equal(fs.readFileSync(path.join(agents, 'agent-a123.jsonl'), 'utf8'), 'agent log includes the delivered message');
  fs.writeFileSync(path.join(agents, 'agent-b456.jsonl'), 'new agent log');
  fs.writeFileSync(path.join(agents, 'unknown.txt'), 'unknown file');
  fs.writeFileSync(file, kept + row({ type: 'assistant', uuid: 'new-agent', message: { content: [{ type: 'tool_use', id: 'new-call', name: 'Agent', input: { name: 'new-agent' } }] } }));
  const removed = await call('POST', '/api/agent/local/rounds/retract', { messageId: target.id });
  assert.equal(removed.status, 200, JSON.stringify(removed.body));
  assert.equal(fs.readFileSync(file, 'utf8'), kept);
  assert.equal(fs.existsSync(path.join(agents, 'agent-a123.jsonl')), true);
  assert.equal(fs.existsSync(path.join(agents, 'agent-b456.jsonl')), false);
  assert.equal(fs.readFileSync(path.join(agents, 'unknown.txt'), 'utf8'), 'unknown file');
});

test('regenerate feeds the same text and attachment form through the original chat delivery', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'regenerate-route-'));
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
  await call('POST', '/api/agent/local/chat', { message: 'first' });
  const file = path.join(root, 'session.jsonl');
  fs.writeFileSync(file, `${JSON.stringify({ type: 'session', id: 'regenerate-session' })}\n`);
  proc.stdout.write(`${JSON.stringify({ type: 'response', command: 'get_state', success: true,
    data: { sessionId: 'regenerate-session', sessionFile: file, isStreaming: false } })}\n`);
  await flushEventLoop();
  fs.appendFileSync(file, `${JSON.stringify({ type: 'message', id: 'one', parentId: null })}\n`);
  runtime._handleSignal(piSignal.done('first answer'));
  await flushEventLoop();
  const data = Buffer.from('attached proof').toString('base64');
  await call('POST', '/api/agent/local/chat', { message: 'second', attachments: [{ name: 'proof.txt', type: 'text/plain', data }] });
  const previous = ctx.store.msg.all.all('dm-local').find(row => row.content === 'second');
  const removedTurn = runtime.currentJob._turn.id;
  ctx.manager.emit('done', { agent: 'local', text: 'second answer', background: true, showReply: true, localSessionId: runtime.localSessionId, turn: { id: removedTurn } });
  const originalAttachment = JSON.parse(previous.metadata).attachments[0];
  const oldIds = ctx.store.msg.all.all('dm-local').filter(row => row.id >= previous.id).map(row => row.id);
  let manifestAtDelivery;
  const retract = RetractService.prototype.retract;
  RetractService.prototype.retract = function(id, messageId, operation, onRemoved) {
    return retract.call(this, id, messageId, operation, async removed => {
      manifestAtDelivery = { value: removed.manifest, rows: ctx.store.msg.all.all('dm-local') };
      return onRemoved(removed);
    });
  };
  t.after(() => { RetractService.prototype.retract = retract; });
  const append = ctx.logbook.append;
  let logAttempts = 0;
  ctx.logbook.append = function(entry, ...rest) {
    if (entry.kind === 'retract' && entry.text.startsWith('{')) { logAttempts++; throw Object.assign(new Error('fixture log failure'), { code: 'EIO' }); }
    return append.call(this, entry, ...rest);
  };
  t.after(() => { ctx.logbook.append = append; });
  const discard = ctx.manager.discardHandoffPrewrite;
  ctx.manager.discardHandoffPrewrite = () => { throw Object.assign(new Error('fixture prewrite failure'), { code: 'EIO' }); };
  t.after(() => { ctx.manager.discardHandoffPrewrite = discard; });
  const originalPrompt = runtime.currentJob.message;
  assert.ok(originalPrompt.includes(originalAttachment.path));
  fs.appendFileSync(file, `${JSON.stringify({ type: 'message', id: 'two', parentId: 'one' })}\n`);
  const request = call('POST', '/api/agent/local/rounds/regenerate', { messageId: previous.id });
  for (let n = 0; n < 100 && !runtime.retractionActive(); n++) await new Promise(resolve => setTimeout(resolve, 5));
  assert.equal(runtime.retractionActive(), true);
  proc.emit('close', 0);
  const result = await request;
  assert.equal(result.status, 200);
  assert.equal(logAttempts, 2);
  assert.deepEqual(Object.keys(result.body).sort(), ['ok', 'removed']);
  const replacement = ctx.store.msg.all.all('dm-local').find(row => row.content === 'second');
  assert.deepEqual(manifestAtDelivery.value.messageIds, oldIds);
  assert.deepEqual(manifestAtDelivery.value.turnIds, [removedTurn]);
  assert.equal(manifestAtDelivery.value.prewriteCleanupIncomplete, true);
  assert.equal(manifestAtDelivery.value.messageIdScope, 'reused_after_resend_use_before_resend');
  assert.equal(manifestAtDelivery.rows.some(row => oldIds.includes(row.id)), false);
  assert.equal(replacement.id, previous.id);
  assert.equal(replacement.content, previous.content);
  assert.ok(result.body.removed.messageIds.includes(previous.id));
  const attachment = JSON.parse(replacement.metadata).attachments[0];
  assert.deepEqual({ name: attachment.name, type: attachment.type, size: attachment.size },
    { name: originalAttachment.name, type: originalAttachment.type, size: originalAttachment.size });
  assert.equal(fs.readFileSync(attachment.path).toString('base64'), data);
  assert.equal(fs.existsSync(originalAttachment.path), false);
  assert.equal(runtime.queue[0].message, originalPrompt.replace(originalAttachment.path, attachment.path));
});
