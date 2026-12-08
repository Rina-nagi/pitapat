'use strict';

const { assert, boot, flushEventLoop, fs, normalizeAgent, path, test } = require('./routes-helpers.cjs');
const { temporaryRoot } = require('./server-cli-fixture.cjs');
const { createFakeProcess } = require('./fixtures/pi-fixture');

const row = value => `${JSON.stringify(value)}\n`;

test('local DM stores only the replay answer under the first turn id, and retract cuts before both prompts and Claude synthetic', async t => {
  const { root } = temporaryRoot(t);
  const raw = [{ id: 'local', transport: 'local', runner: 'claude', workDir: root,
    claudeHome: path.join(root, 'claude'), idleShutdown: false }];
  const { call, ctx } = await boot(t, raw.map(normalizeAgent), {}, raw);
  ctx.conversationArchive.ready = true;
  const procs = [], events = [];
  ctx.manager.deps.spawn = () => {
    const proc = createFakeProcess({ input: 'json' });
    procs.push(proc);
    return proc;
  };
  for (const kind of ['state', 'activity', 'done']) ctx.manager.on(kind, event => events.push({ kind, ...event }));
  const rt = ctx.manager.runtime('local');
  const native = fs.readFileSync(path.join(__dirname, 'fixtures/claude-interrupted-replay.jsonl'), 'utf8')
    .trim().split('\n').map(line => JSON.parse(line));
  const sessionId = native[0].sessionId;
  const file = rt.runner.sessionFile(sessionId);
  const prior = structuredClone(native.find(entry => entry.type === 'assistant'));
  prior.uuid = native[0].parentUuid;
  prior.parentUuid = null;
  prior.message.model = 'fixture-model';
  prior.message.content = [{ type: 'text', text: 'prior answer' }];
  const before = row(prior);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, before);
  const prime = rt.send('prime', { source: 'dm' });
  await flushEventLoop();
  procs[0].say({ type: 'system', subtype: 'init', session_id: sessionId });
  procs[0].say({ type: 'result', result: 'prior answer', session_id: sessionId });
  await prime;
  const beforeHistory = (await call('GET', '/api/agent/local/history')).body.messages;
  assert.ok(beforeHistory.some(item => item.role === 'system'));
  assert.equal((await call('POST', '/api/agent/local/chat', { message: native[0].message.content })).status, 200);
  await flushEventLoop();
  const target = ctx.store.msg.all.all('dm-local').find(item => item.role === 'user');
  const metadata = JSON.parse(target.metadata);
  assert.equal(metadata.retractBoundary.boundary.uuid, prior.uuid);
  assert.equal(metadata.executionTurnId, rt.currentJob._turn.id);
  const opener = procs[0].written.filter(item => item.type === 'user').at(-1);
  assert.match(JSON.stringify(opener), /replay fixture opener/);
  fs.appendFileSync(file, native.slice(0, 2).map(row).join(''));
  rt.restart();
  await flushEventLoop();
  assert.equal(ctx.store.msg.all.all('dm-local').filter(item => item.role === 'assistant').length, 0,
    'the interrupted attempt must not store an empty incomplete bubble');
  procs[0].closeNow(143, 'SIGTERM');
  await flushEventLoop();
  procs[1].say({ type: 'system', subtype: 'init', session_id: sessionId });
  await flushEventLoop();
  const repeated = procs[1].written.filter(item => item.type === 'user');
  assert.equal(repeated.length, 1);
  assert.deepEqual(repeated[0].message.content, opener.message.content);
  fs.appendFileSync(file, native.slice(2).map(row).join(''));
  const answer = { type: 'assistant', uuid: 'fixture-answer', parentUuid: native.at(-1).uuid,
    sessionId, message: { role: 'assistant', model: 'fixture-model', content: [{ type: 'text', text: 'real replay answer' }] } };
  fs.appendFileSync(file, row(answer));
  procs[1].say(answer);
  procs[1].say({ type: 'result', result: 'real replay answer', session_id: sessionId });
  await flushEventLoop();
  const history = (await call('GET', '/api/agent/local/history')).body.messages;
  const replies = history.filter(item => item.role === 'assistant');
  assert.equal(replies.length, 1);
  assert.equal(replies[0].content, 'real replay answer');
  assert.equal(JSON.parse(replies[0].metadata).turn?.id, metadata.executionTurnId,
    'the persisted replay answer keeps the original execution owner');
  assert.deepEqual(JSON.parse(ctx.store.msg.all.all('dm-local').find(item => item.id === target.id).metadata).retractBoundary,
    metadata.retractBoundary, 'the boundary is still the first captured boundary');
  assert.equal(fs.readFileSync(file, 'utf8').includes('No response requested.'), true,
    'the native synthetic is in the session before retract, not filtered by the test');
  const removed = await call('POST', '/api/agent/local/rounds/retract', { messageId: target.id });
  assert.equal(removed.status, 200, JSON.stringify(removed.body));
  assert.equal(fs.readFileSync(file, 'utf8'), before, 'the next model turn sees neither opener nor synthetic');
  assert.deepEqual((await call('GET', '/api/agent/local/history')).body.messages, beforeHistory);
  assert.equal(events.filter(event => event.kind === 'done').length, 2, 'prime and the one real replay answer');
});
