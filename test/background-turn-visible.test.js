'use strict';

const { EventEmitter, assert, boot, flushEventLoop, fs, normalizeAgent, openNumberedAgentEvents, os, path, test } = require('./routes-helpers.cjs');
const { createFakeProcess, piRpc } = require('./fixtures/pi-fixture');
const { PassThrough } = require('node:stream');
const { createMainWindowMessage } = require('../src/lib/main-window-message');

async function bootWindow(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'background-turn-visible-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const raw = [{
    id: 'w', transport: 'local', runner: 'pi', workDir: root,
    pi: { provider: 'provider-a', model: 'k3', sessionDir: path.join(root, 'sessions'), extensions: [], args: [] },
  }];
  const exits = [];
  const telegram = new EventEmitter();
  telegram.send = async (...args) => { exits.push(['tg', args]); return true; };
  const phonePush = { notify: async (...args) => { exits.push(['push', args]); } };
  const { call, ctx, base } = await boot(t, raw.map(normalizeAgent), {}, raw, {
    telegram, phonePush, kimiQuota: { get: () => Promise.resolve(null) },
  });
  const procs = [];
  ctx.manager.deps.spawn = (_command, args) => {
    const proc = createFakeProcess({ onKill: p => p.closeNow(143, 'SIGTERM') });
    if (Array.isArray(args) && args.includes('auth') && args.includes('check')) {
      process.nextTick(() => {
        proc.say({ status: 'ready', provider: 'provider-a', authType: 'api_key' });
        proc.emit('close', 0, null);
      });
      return proc;
    }
    procs.push(proc);
    return proc;
  };
  return { call, ctx, base, procs, exits };
}

async function until(check, what) {
  for (let i = 0; i < 200; i++) {
    if (check()) return;
    await new Promise(resolve => setTimeout(resolve, 5));
  }
  assert.fail(`${what} did not happen`);
}

// One background turn over the real wiring: the prompt goes in, the fake pi
// works (a tool, then text) and settles; `during` runs while the turn is live.
async function runTurn(h, prompt, options, during = () => {},
  start = () => h.ctx.manager.sendBackgroundMessage('w', prompt, options)) {
  const stream = await openNumberedAgentEvents(h.base, 'w');
  const spawned = h.procs.length;
  const pending = start();
  if (!spawned) {
    await until(() => h.procs.length, 'window process');
    h.procs[0].say(piRpc.getState({ sessionId: 'background-visible' }));
  }
  const proc = h.procs[0];
  await until(() => proc.written.some(chunk => chunk.includes(prompt)), 'prompt written');
  proc.say({ type: 'message_start', message: { role: 'user', content: [{ type: 'text', text: prompt }] } });
  await flushEventLoop();
  during();
  proc.say(piRpc.toolStart({ toolName: 'read', toolCallId: 'read-1', args: { path: 'notes.md' } }));
  proc.say(piRpc.toolEnd({ toolName: 'read', toolCallId: 'read-1', result: { content: [{ type: 'text', text: 'ok' }] } }));
  proc.say(piRpc.messageUpdate({ type: 'text_delta', delta: `answer to ${prompt}` }));
  proc.say(piRpc.messageEnd(`answer to ${prompt}`));
  proc.say(piRpc.agentSettled());
  const events = [];
  for (;;) {
    const { data } = await stream.next();
    events.push(data);
    if (data.type === 'reply') break;
  }
  await stream.cancel();
  await pending;
  await flushEventLoop();
  return events;
}

const rowsOf = async h => (await h.call('GET', '/api/agent/w/history')).body.messages
  .map(row => ({ ...row, metadata: JSON.parse(row.metadata || '{}') }));
const replyTurnId = rows => rows.find(row => row.role === 'assistant')?.metadata.turn?.id;

const promptRows = proc => proc.written
  .flatMap(chunk => chunk.split('\n')).filter(Boolean)
  .map(line => { try { return JSON.parse(line); } catch { return null; } })
  .filter(row => row && row.type === 'prompt');

const shape = events => events
  .filter(event => ['delivery', 'tool', 'chunk', 'reply'].includes(event.type))
  .map(event => event.type)
  .filter((type, i, all) => type !== all[i - 1]);

for (const caller of ['wash', 'failure-report']) {
  test(`a background turn whose reply is not hers (${caller}) opens with 收到后台消息, is drawn live, and keeps its reply here only`, async t => {
    const h = await bootWindow(t);
    const runtime = h.ctx.manager.runtime('w');
    const prompt = `PROMPT_${caller}`;
    let joinable, attachError;
    const events = await runTurn(h, prompt, { showReply: false, caller }, () => {
      joinable = runtime.canInterject({ source: 'dm', caller: 'dm' });
      try { runtime.attachReplyFiles(['notes.md']); } catch (error) { attachError = error; }
    });

    assert.deepEqual(shape(events), ['delivery', 'tool', 'chunk', 'reply']);
    const delivery = events.find(event => event.type === 'delivery');
    const turnId = events.at(-1).turn?.id;
    assert.ok(turnId, 'the closing reply names its turn');
    assert.deepEqual({ ...delivery, ts: undefined }, {
      type: 'delivery', delivery: 'background', text: '收到后台消息', content: prompt, turnId, ts: undefined,
    });
    assert.equal(events.at(-1).text, `answer to ${prompt}`);
    assert.equal(joinable, false, 'her message does not join this turn');
    assert.match(attachError?.message || '', /reply files are unavailable/);

    const history = (await h.call('GET', '/api/agent/w/history')).body.messages
      .filter(row => row.role !== 'system' || JSON.parse(row.metadata || '{}').type === 'delivery');
    assert.deepEqual(history.map(row => {
      const metadata = JSON.parse(row.metadata || '{}');
      return [row.role, row.content, metadata.delivery || metadata.caller, metadata.content,
        metadata.executionTurnId || metadata.turn?.id];
    }), [
      ['system', '收到后台消息', 'background', prompt, turnId],
      ['assistant', `answer to ${prompt}`, caller, undefined, turnId],
    ]);
    assert.deepEqual(h.exits, [], 'no Telegram, no phone push');
  });
}

test('a shown background turn (a side window collect report) gets the same opening line and its reply goes out as before', async t => {
  const h = await bootWindow(t);
  const prompt = 'PROMPT_collect_report';
  let joinable;
  const events = await runTurn(h, prompt, { showReply: true, caller: 'side-collect-report' }, () => {
    joinable = h.ctx.manager.runtime('w').canInterject({ source: 'dm', caller: 'dm' });
  });

  assert.deepEqual(shape(events), ['delivery', 'tool', 'chunk', 'reply']);
  const delivery = events.find(event => event.type === 'delivery');
  assert.equal(delivery.content, prompt);
  const rows = (await h.call('GET', '/api/agent/w/history')).body.messages;
  assert.deepEqual(rows.filter(row => JSON.parse(row.metadata || '{}').type === 'delivery').map(row => row.content),
    ['收到后台消息']);
  const turnId = replyTurnId(await rowsOf(h));
  assert.ok(turnId, 'the reply row names its turn');
  assert.equal(delivery.turnId, turnId);
  assert.equal((await rowsOf(h)).find(row => row.metadata.type === 'delivery').metadata.executionTurnId, turnId);
  assert.ok(rows.some(row => row.role === 'assistant' && row.content === `answer to ${prompt}`));
  assert.deepEqual(h.exits.filter(([exit]) => exit === 'tg').map(([, args]) => args[1]), [`answer to ${prompt}`],
    'the reply still goes to Telegram');
  assert.equal(joinable, true, 'her message still joins a turn whose reply is hers');
});

test('a turn that brings its own opening line (delivery null) never also says 收到后台消息', async t => {
  const h = await bootWindow(t);
  const events = await runTurn(h, 'PROMPT_relay', { showReply: true, delivery: null, caller: 'main-window-message' });
  assert.equal(events.some(event => event.type === 'delivery'), false);
  const rows = (await h.call('GET', '/api/agent/w/history')).body.messages;
  assert.equal(rows.some(row => JSON.parse(row.metadata || '{}').type === 'delivery'), false);
});

for (const [name, start] of [
  ['a heartbeat', h => h.ctx.manager.sendBackgroundMessage('w', 'PROMPT_tick',
    { showReply: true, delivery: 'lifetick', caller: 'heartbeat' })],
  ['an App group message', h => h.call('POST', '/api/group/chat', { message: '@w PROMPT_group' })],
]) {
  test(`${name} opening row carries the id of the turn it woke, stored and live`, async t => {
    const h = await bootWindow(t);
    const prompt = name === 'a heartbeat' ? 'PROMPT_tick' : 'PROMPT_group';
    const events = await runTurn(h, prompt, null, () => {}, () => start(h));
    const rows = await rowsOf(h);
    const turnId = replyTurnId(rows);
    assert.ok(turnId, 'the reply row names its turn');
    const delivery = events.find(event => event.type === 'delivery');
    assert.equal(delivery.delivery, name === 'a heartbeat' ? 'lifetick' : 'group');
    assert.equal(delivery.turnId, turnId);
    assert.deepEqual(rows.filter(row => row.metadata.type === 'delivery').map(row => row.metadata.executionTurnId),
      [turnId]);
  });
}

const piBackground = (type, task) => ({ type: 'extension_ui_request', method: 'notify',
  message: `mousecrew-background:${JSON.stringify({ type, task })}` });
const piObserved = taskId => ({ type: 'extension_ui_request', method: 'notify',
  message: `mousecrew-background:${JSON.stringify({ type: 'observed', taskId })}` });
const tick = { showReply: true, delivery: 'lifetick', caller: 'heartbeat' };

test('a background task starts in its launching turn and finishes in the turn running when it returns', async t => {
  const h = await bootWindow(t);
  const task = { id: 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa', label: 'Run tests', startedAt: new Date().toISOString() };
  const put = await runTurn(h, 'PROMPT_put', tick, () => h.procs[0].say(piBackground('started', { ...task, status: 'running' })));
  const putTurn = replyTurnId(await rowsOf(h));
  const later = await runTurn(h, 'PROMPT_later', tick, () => h.procs[0].say(piBackground('finished',
    { ...task, status: 'exited', exitCode: 0, endedAt: new Date().toISOString() })));
  const rows = await rowsOf(h);
  const laterTurn = rows.filter(row => row.role === 'assistant').at(-1).metadata.turn.id;
  assert.ok(putTurn && laterTurn && putTurn !== laterTurn, 'two different turns');
  assert.deepEqual(rows.filter(row => row.metadata.type === 'background-task')
    .map(row => [row.metadata.action, row.metadata.executionTurnId, 'turnId' in row.metadata]),
  [['started', putTurn, false], ['finished', laterTurn, false]]);
  const rowEvents = events => events.filter(event => event.type === 'background-task' && event.action !== 'snapshot')
    .map(event => [event.action, event.turnId]);
  assert.deepEqual(rowEvents(put), [['started', putTurn]]);
  assert.deepEqual(rowEvents(later), [['finished', laterTurn]]);
  assert.equal(later.find(event => event.action === 'finished').backgroundPlacement, 'turn');
  assert.equal(rows.find(row => row.metadata.action === 'finished').metadata.backgroundPlacement, 'turn');
  assert.equal(h.ctx.manager.runtime('w').backgroundLedger.getEntry(h.ctx.manager.runtime('w').localSessionId, task.id)?.turnId, putTurn);
});

test('a task finishing after answer text but before the launching turn closes still belongs to that turn', async t => {
  const h = await bootWindow(t);
  const task = { id: 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa', label: 'Run tests', startedAt: new Date().toISOString() };
  const events = await runTurn(h, 'PROMPT_same_turn', tick, () => {
    const proc = h.procs[0];
    proc.say(piBackground('started', { ...task, status: 'running' }));
    proc.say(piRpc.messageUpdate({ type: 'text_delta', delta: 'An answer before completion' }));
    proc.say(piRpc.messageEnd('An answer before completion'));
    proc.say(piBackground('finished', { ...task, status: 'exited', exitCode: 0, endedAt: new Date().toISOString() }));
  });
  const rows = await rowsOf(h), turnId = replyTurnId(rows);
  assert.ok(turnId);
  assert.deepEqual(events.filter(event => event.type === 'background-task' && event.action !== 'snapshot')
    .map(event => [event.action, event.turnId]), [['started', turnId], ['finished', turnId]]);
  assert.deepEqual(rows.filter(row => row.metadata.type === 'background-task')
    .map(row => [row.metadata.action, row.metadata.executionTurnId]), [['started', turnId], ['finished', turnId]]);
  assert.ok(events.findIndex(event => event.type === 'chunk') < events.findIndex(event => event.action === 'finished'));
});

test('an idle Pi completion wakes the queued turn after its own row, live and saved', async t => {
  const h = await bootWindow(t);
  const task = { id: 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa', label: 'Run tests', startedAt: new Date().toISOString() };
  await runTurn(h, 'PROMPT_launch', tick, () => h.procs[0].say(piBackground('started', { ...task, status: 'running' })));
  const launchingTurn = replyTurnId(await rowsOf(h));
  const runtime = h.ctx.manager.runtime('w');
  assert.equal(runtime._activeTurn(), null);
  const stream = await openNumberedAgentEvents(h.base, 'w'), proc = h.procs[0];
  proc.say(piBackground('finished', { ...task, status: 'exited', exitCode: 0, endedAt: new Date().toISOString() }));
  await until(() => runtime._activeTurn()?._turn?.id, 'the awakened turn');
  const awakenedTurn = runtime._activeTurn()._turn.id;
  const wakeRow = promptRows(proc).at(-1);
  proc.say({ type: 'response', command: 'prompt', id: wakeRow.id, success: true });
  await flushEventLoop();
  proc.say({ type: 'agent_start' });
  proc.say(piRpc.toolStart({ toolName: 'read', toolCallId: 'wake-read', args: { path: 'notes.md' } }));
  proc.say(piRpc.toolEnd({ toolName: 'read', toolCallId: 'wake-read', result: { content: [{ type: 'text', text: 'ok' }] } }));
  proc.say(piRpc.messageUpdate({ type: 'text_delta', delta: 'The background task ended' }));
  proc.say(piRpc.messageEnd('The background task ended'));
  proc.say(piRpc.agentSettled());
  const events = [];
  while (!events.some(event => event.type === 'reply')) events.push((await stream.next()).data);
  await stream.cancel();
  await until(() => !runtime._activeTurn(), 'the awakened turn ended');
  const finished = events.find(event => event.type === 'background-task' && event.action === 'finished');
  assert.ok(finished);
  assert.notEqual(launchingTurn, awakenedTurn);
  assert.equal(finished.turnId, undefined);
  assert.equal(finished.backgroundPlacement, 'standalone');
  assert.equal(Object.hasOwn(finished, 'turnId'), false);
  const openings = events.filter(event => event.type === 'delivery' && event.delivery === 'background');
  assert.equal(openings.length, 1, 'the awakened turn opens with 收到后台消息');
  assert.equal(openings[0].content, wakeRow.message, 'the opening carries the very text the turn was handed, composed at dequeue');
  assert.equal(openings[0].turnId, awakenedTurn, 'the opening names the wake turn');
  const rows = await rowsOf(h), actions = rows.filter(row => row.metadata.type === 'background-task');
  assert.deepEqual(actions.map(row => [row.metadata.action, row.metadata.executionTurnId]), [['started', launchingTurn], ['finished', undefined]]);
  assert.equal(Object.hasOwn(actions[0].metadata, 'executionTurnId'), true);
  assert.equal(Object.hasOwn(actions[1].metadata, 'executionTurnId'), false);
  assert.equal(actions[1].metadata.backgroundPlacement, 'standalone');
  assert.equal(rows.filter(row => row.role === 'assistant').at(-1).metadata.turn.id, awakenedTurn);
});

test('another task finishing after the awakened turn spoke belongs inside that turn, live and saved', async t => {
  const h = await bootWindow(t);
  const tasks = [
    { id: 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa', label: 'Run tests', startedAt: new Date().toISOString() },
    { id: 'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb', label: 'Check history', startedAt: new Date().toISOString() },
  ];
  await runTurn(h, 'PROMPT_launch_two', tick, () => {
    for (const task of tasks) h.procs[0].say(piBackground('started', { ...task, status: 'running' }));
  });
  const runtime = h.ctx.manager.runtime('w'), proc = h.procs[0];
  const stream = await openNumberedAgentEvents(h.base, 'w');
  proc.say(piBackground('finished', { ...tasks[0], status: 'exited', exitCode: 0, endedAt: new Date().toISOString() }));
  await until(() => runtime._activeTurn()?._turn?.id, 'the awakened turn');
  const awakenedTurn = runtime._activeTurn()._turn.id;
  proc.say({ type: 'response', command: 'prompt', id: promptRows(proc).at(-1).id, success: true, data: { disposition: 'started' } });
  proc.say({ type: 'agent_start' });
  proc.say(piRpc.messageEnd('The first task ended'));
  assert.ok(runtime._activeTurn()._turnTextSerial > 0);
  proc.say(piBackground('finished', { ...tasks[1], status: 'exited', exitCode: 0, endedAt: new Date().toISOString() }));
  proc.say(piRpc.agentSettled());
  const events = [];
  while (!events.some(event => event.type === 'reply')) events.push((await stream.next()).data);
  await stream.cancel();
  await until(() => runtime._activeTurn() !== null, 'a second wake turn for the unread task');
  proc.say(piRpc.messageEnd('The second task ended'));
  proc.say(piRpc.agentSettled());
  await until(() => !runtime._activeTurn(), 'the awakened turn ended');
  const finished = events.filter(event => event.type === 'background-task' && event.action === 'finished');
  assert.deepEqual(finished.map(event => [event.taskId, event.backgroundPlacement, event.turnId]),
    [[tasks[0].id, 'standalone', undefined], [tasks[1].id, 'turn', awakenedTurn]]);
  const saved = (await rowsOf(h)).filter(row => row.metadata.type === 'background-task' && row.metadata.action === 'finished');
  assert.deepEqual(saved.map(row => [row.metadata.taskId, row.metadata.backgroundPlacement, row.metadata.executionTurnId]),
    [[tasks[0].id, 'standalone', undefined], [tasks[1].id, 'turn', awakenedTurn]]);
});

test('a Claude background task returned while idle keeps its launching turn only on the start row', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'background-turn-claude-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const raw = [{ id: 'c', transport: 'local', runner: 'claude', workDir: root, claudeHome: path.join(root, 'home') }];
  const { call, ctx, base } = await boot(t, raw.map(normalizeAgent), {}, raw);
  const proc = new EventEmitter();
  proc.stdout = new PassThrough(); proc.stderr = new PassThrough(); proc.stdin = new PassThrough(); proc.kill = () => true;
  ctx.manager.deps.spawn = () => proc;
  const say = event => proc.stdout.write(`${JSON.stringify(event)}\n`);
  const runtime = ctx.manager.runtime('c');
  const task = { task_id: 'bg-task', run_id: 'bg-run', task_type: 'local_bash', description: 'bg sleep' };
  const stream = await openNumberedAgentEvents(base, 'c');
  assert.equal((await call('POST', '/api/agent/c/chat', { message: 'PROMPT_claude' })).status, 200);
  const sessionId = require('node:crypto').randomUUID();
  say({ type: 'system', subtype: 'init', session_id: sessionId });
  say({ type: 'system', subtype: 'background_tasks_changed', tasks: [task] });
  say({ type: 'system', subtype: 'task_started', ...task, tool_use_id: 'toolu_bg', is_backgrounded: true });
  say({ type: 'result', result: 'answer', session_id: sessionId });
  await until(() => !runtime._activeTurn(), 'the turn ended');
  say({ type: 'system', subtype: 'task_notification', ...task, tool_use_id: 'toolu_bg', status: 'completed', summary: 'done' });
  const events = [];
  while (events.length < 2) {
    const { data } = await stream.next();
    if (data.type === 'background-task' && data.action !== 'snapshot') events.push(data);
  }
  await stream.cancel();
  const rows = (await call('GET', '/api/agent/c/history')).body.messages.map(row => ({ ...row, metadata: JSON.parse(row.metadata || '{}') }));
  const turnId = rows.find(row => row.role === 'assistant')?.metadata.turn?.id;
  assert.ok(turnId, 'the turn has a record');
  assert.deepEqual(events.map(event => [event.action, event.turnId]), [['started', turnId], ['finished', undefined]]);
  assert.equal(Object.hasOwn(events[0], 'turnId'), true);
  assert.equal(Object.hasOwn(events[1], 'turnId'), false);
  assert.equal(events[1].backgroundPlacement, 'standalone');
  const actions = rows.filter(row => row.metadata.type === 'background-task');
  assert.deepEqual(actions.map(row => [row.metadata.action, row.metadata.executionTurnId]),
    [['started', turnId], ['finished', undefined]]);
  assert.equal(Object.hasOwn(actions[0].metadata, 'executionTurnId'), true);
  assert.equal(Object.hasOwn(actions[1].metadata, 'executionTurnId'), false);
  assert.equal(actions[1].metadata.backgroundPlacement, 'standalone');
});

test('a compaction inside a turn is stored and streamed with that turn', async t => {
  const h = await bootWindow(t);
  const events = await runTurn(h, 'PROMPT_compact', tick, () => {
    h.procs[0].say({ type: 'compaction_start', reason: 'threshold' });
    h.procs[0].say({ type: 'compaction_end', reason: 'threshold', result: { tokensBefore: 900, estimatedTokensAfter: 90 } });
  });
  const rows = await rowsOf(h);
  const turnId = replyTurnId(rows);
  assert.deepEqual(rows.filter(row => row.metadata.type === 'compaction').map(row => row.metadata.executionTurnId), [turnId]);
  assert.deepEqual(events.filter(event => event.type === 'compaction').map(event => [event.phase, event.turnId]),
    [['start', turnId], ['end', turnId]]);
});

test('a compaction end copies the turn its start was in; a turn:false line keeps its turn on the row, not inside flow', async t => {
  const h = await bootWindow(t);
  const stream = await openNumberedAgentEvents(h.base, 'w');
  const ts = new Date().toISOString();
  h.ctx.manager.emit('compaction', { agent: 'w', phase: 'start', reason: 'manual', turnId: 'turn-began' });
  h.ctx.manager.emit('compaction', { agent: 'w', phase: 'end', reason: 'manual', ok: true, count: 1, turnId: 'turn-ended' });
  h.ctx.manager.emit('flow', { agent: 'w', showInConversation: true, turn: false, kind: 'progress', text: 'OWNED_LINE', ts, turnId: 'turn-owner' });
  h.ctx.manager.emit('flow', { agent: 'w', showInConversation: true, turn: false, kind: 'progress', text: 'IDLE_LINE', ts });
  const events = [];
  while (events.length < 4) {
    const { data } = await stream.next();
    if (['compaction', 'flow'].includes(data.type)) events.push(data);
  }
  await stream.cancel();
  assert.deepEqual(events.map(event => [event.type, event.phase || event.text, event.turnId]),
    [['compaction', 'start', 'turn-began'], ['compaction', 'end', 'turn-began'],
      ['flow', 'OWNED_LINE', 'turn-owner'], ['flow', 'IDLE_LINE', undefined]]);
  const rows = await rowsOf(h);
  assert.equal(rows.find(row => row.metadata.type === 'compaction').metadata.executionTurnId, 'turn-began');
  const owned = rows.find(row => row.content === 'OWNED_LINE').metadata, idle = rows.find(row => row.content === 'IDLE_LINE').metadata;
  assert.equal(owned.executionTurnId, 'turn-owner');
  assert.equal('turnId' in owned.flow, false);
  assert.equal('executionTurnId' in idle, false);
});

test('a line waiting for its turn gets that turn on its one row and is streamed once more under its id; plain lines with ids and later calls are left alone', async t => {
  const h = await bootWindow(t);
  const stream = await openNumberedAgentEvents(h.base, 'w');
  const ts = new Date(Date.now() - 1000).toISOString();
  const line = (text, extra) => h.ctx.manager.emit('flow', {
    agent: 'w', showInConversation: true, turn: false, kind: 'progress', text, ts, ...extra,
  });
  const waitingFlow = { turn: false, kind: 'progress', text: 'WAITING_LINE', ts, id: 'relay-1:received', mainWindowMessage: { id: 'relay-1', phase: 'received' } };
  line('WAITING_LINE', { id: 'relay-1:received', awaitsTurn: true, mainWindowMessage: { id: 'relay-1', phase: 'received' } });
  line('PROCESS_ONE', { id: 'process-1' });
  line('PROCESS_ONE', { id: 'process-1' });
  h.ctx.manager.emit('flow:turn', { agent: 'w', id: 'relay-1:received', turnId: 'turn-B' });
  h.ctx.manager.emit('flow:turn', { agent: 'w', id: 'process-1', turnId: 'turn-B' });
  h.ctx.manager.emit('flow:turn', { agent: 'w', id: 'relay-1:received', turnId: 'turn-C' });
  line('LAST_LINE', {});
  const events = [];
  while (!events.some(event => event.text === 'LAST_LINE')) {
    const { data } = await stream.next();
    if (data.type === 'flow') events.push(data);
  }
  await stream.cancel();
  assert.deepEqual(events.map(event => [event.text, event.id, event.ts, event.turnId]), [
    ['WAITING_LINE', 'relay-1:received', ts, undefined],
    ['PROCESS_ONE', 'process-1', ts, undefined],
    ['PROCESS_ONE', 'process-1', ts, undefined],
    ['WAITING_LINE', 'relay-1:received', ts, 'turn-B'],
    ['LAST_LINE', undefined, ts, undefined],
  ]);
  assert.equal(events.some(event => 'awaitsTurn' in event), false);
  assert.deepEqual(events[3], { type: 'flow', ...waitingFlow, turnId: 'turn-B' });
  const rows = await rowsOf(h);
  const waiting = rows.filter(row => row.content === 'WAITING_LINE');
  assert.equal(waiting.length, 1);
  assert.equal(waiting[0].metadata.executionTurnId, 'turn-B');
  assert.deepEqual(waiting[0].metadata.flow, waitingFlow);
  const plain = rows.filter(row => row.content === 'PROCESS_ONE');
  assert.equal(plain.length, 2);
  assert.equal(plain.some(row => 'executionTurnId' in row.metadata), false);
});

for (const takenBy of ['nothing', 'a new line in this window', 'a new message in another window']) {
  test(`a waiting line removed before its turn starts, its row id then taken by ${takenBy}, writes nothing and is not streamed again`, async t => {
    const h = await bootWindow(t);
    const db = h.ctx.store.db;
    const logs = [];
    h.ctx.manager.on('log', event => { if (event.kind === 'conversation-flow') logs.push(event); });
    const stream = await openNumberedAgentEvents(h.base, 'w');
    const line = (text, extra) => h.ctx.manager.emit('flow', {
      agent: 'w', showInConversation: true, turn: false, kind: 'progress', text, ts: new Date().toISOString(), ...extra,
    });
    line('GONE_LINE', { id: 'relay-2:received', awaitsTurn: true });
    const gone = db.prepare("SELECT id FROM messages WHERE content = 'GONE_LINE'").get().id;
    db.prepare('DELETE FROM messages WHERE id = ?').run(gone);
    if (takenBy === 'a new line in this window') line('NEW_LINE', {});
    if (takenBy === 'a new message in another window') {
      db.prepare('INSERT INTO messages (channel, role, content, ts, metadata) VALUES (?, ?, ?, ?, ?)')
        .run('dm-elsewhere', 'user', 'NEW_LINE', new Date().toISOString(), JSON.stringify({ localSessionId: 'elsewhere-session' }));
    }
    const before = db.prepare('SELECT channel, content, metadata FROM messages WHERE id = ?').get(gone);
    if (takenBy === 'nothing') assert.equal(before, undefined);
    else assert.equal(before.content, 'NEW_LINE', 'the new row took the removed row id');
    h.ctx.manager.emit('flow:turn', { agent: 'w', id: 'relay-2:received', turnId: 'turn-late' });
    const after = db.prepare('SELECT channel, content, metadata FROM messages WHERE id = ?').get(gone);
    line('LAST_LINE', {});
    const events = [];
    while (!events.some(event => event.text === 'LAST_LINE')) {
      const { data } = await stream.next();
      if (data.type === 'flow') events.push(data);
    }
    await stream.cancel();
    assert.deepEqual(events.filter(event => event.text === 'GONE_LINE').map(event => event.turnId), [undefined]);
    assert.equal(events.some(event => event.turnId), false);
    assert.deepEqual(after, before);
    assert.equal(logs.length, 1);
    assert.match(logs[0].message, /relay-2:received/);
  });
}

test('a relay opening line is stored once with the turn that answers it, and streamed again under its id when that turn starts', async t => {
  const h = await bootWindow(t);
  const send = createMainWindowMessage({ manager: h.ctx.manager, dispatcher: h.ctx.dispatcher, openings: { fallbackWindow: () => 'w' } });
  const side = { id: 'side-gone', workspace: h.ctx.manager.get('w').workspace, displayName: 'Side', side: { parentThread: 'Thread' } };
  const events = await runTurn(h, 'PROMPT_relay_opening', null, () => {}, () => send(side, { text: 'PROMPT_relay_opening' }));
  const rows = await rowsOf(h);
  const turnId = replyTurnId(rows);
  assert.ok(turnId, 'the reply row names its turn');
  const received = rows.filter(row => row.metadata.flow?.mainWindowMessage?.phase === 'received');
  assert.equal(received.length, 1);
  assert.equal(received[0].metadata.executionTurnId, turnId);
  const live = events.filter(event => event.type === 'flow' && event.mainWindowMessage?.phase === 'received');
  assert.deepEqual(live.map(event => [event.id, event.ts, event.turnId]),
    [[received[0].metadata.flow.id, received[0].metadata.flow.ts, undefined], [received[0].metadata.flow.id, received[0].metadata.flow.ts, turnId]]);
  const started = events.findIndex(event => event.type === 'flow' && event.mainWindowMessage?.phase === 'started');
  assert.ok(events.indexOf(live[1]) < started, 'the line names its turn before that turn says it started');
});

test('a task read while the wake waits drops out of the opening line that turn really gets', async t => {
  const h = await bootWindow(t);
  const runtime = h.ctx.manager.runtime('w');
  const read = { id: 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa', label: 'Read me', startedAt: new Date().toISOString() };
  const kept = { id: 'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb', label: 'Keep me', startedAt: new Date().toISOString() };
  const spawned = h.procs.length;
  const hold = runtime.send('PROMPT_hold', { source: 'dm', caller: 'dm' });
  if (!spawned) {
    await until(() => h.procs.length, 'window process');
    h.procs[0].say(piRpc.getState({ sessionId: 'background-visible' }));
  }
  const proc = h.procs[0];
  await until(() => proc.written.some(chunk => chunk.includes('PROMPT_hold')), 'the holding turn opened');
  proc.say(piBackground('started', { ...read, status: 'running' }));
  proc.say(piBackground('started', { ...kept, status: 'running' }));
  const stream = await openNumberedAgentEvents(h.base, 'w');
  proc.say(piBackground('finished', { ...read, status: 'exited', exitCode: 0, endedAt: new Date().toISOString() }));
  proc.say(piBackground('finished', { ...kept, status: 'exited', exitCode: 0, endedAt: new Date().toISOString() }));
  await until(() => runtime.queue.some(job => job.opts.caller === 'self-wake'), 'the wake waits behind the holding turn');
  proc.say(piObserved(read.id));
  await flushEventLoop();
  proc.say(piRpc.messageEnd('held'));
  proc.say(piRpc.agentSettled());
  await hold;

  await until(() => runtime._activeTurn()?._turn?.id, 'the awakened turn');
  const awakenedTurn = runtime._activeTurn()._turn.id;
  const wakeRow = promptRows(proc).at(-1);
  proc.say({ type: 'response', command: 'prompt', id: wakeRow.id, success: true });
  await flushEventLoop();
  proc.say({ type: 'agent_start' });
  proc.say(piRpc.messageEnd('The background task ended'));
  proc.say(piRpc.agentSettled());
  const openings = [];
  let replies = 0;
  for (; replies < 2;) {
    const next = await stream.next();
    if (next.done) break;
    if (next.data?.type === 'delivery' && next.data.delivery === 'background') openings.push(next.data);
    if (next.data?.type === 'reply') replies += 1;
  }
  await stream.cancel();
  assert.equal(openings.length, 1, 'the wake turn opens with 收到后台消息');
  assert.match(openings[0].content, new RegExp(kept.id), 'the unread task is in the opening');
  assert.doesNotMatch(openings[0].content, new RegExp(read.id), 'the task already read is not');
  assert.equal(openings[0].turnId, awakenedTurn, 'the opening names the wake turn');
});
