'use strict';

const { test, assert, fs, path, flushEventLoop } = require('./routes-helpers.cjs');
const piRoundWindow = require('./fixtures/round-windows/pi-round-window.cjs');
const { piSignal } = require('./fixtures/pi-fixture');
const sendBackgroundMessage = require('../src/lib/background-message');

const password = 'GROUP_RETRACT_PASSWORD_1130';
const metadata = row => JSON.parse(row.metadata || '{}');
const opening = h => h.rows().find(row => metadata(row).type === 'delivery' && metadata(row).delivery === 'group');
async function group(h) {
  assert.equal((await h.call('POST', '/api/group/chat', { message: `@local 这是本轮口令：${password}`, sender: 'human' })).status, 200);
  await flushEventLoop();
}

test('a dispatched group round is listed, rejects regeneration unchanged, and retracts through HTTP', async t => {
  const h = await piRoundWindow(t);
  const prior = fs.readFileSync(h.file);
  await group(h);
  assert.ok(!(await h.rounds()).some(round => round.directMessage === false), 'a still-running non-private round has no key');
  await h.finish('group answer');
  const target = opening(h);
  assert.ok(target, 'group opening is persisted');
  const round = (await h.rounds()).find(item => item.messageId === target.id);
  assert.equal(round?.directMessage, false, 'group round is in GET rounds');
  assert.equal(round.turnId, metadata(target).executionTurnId);
  const rows = h.rows(), bytes = fs.readFileSync(h.file);
  const denied = await h.call('POST', '/api/agent/local/rounds/regenerate', { messageId: target.id });
  assert.equal(denied.status, 409, 'non-private regenerate is rejected');
  assert.match(denied.body.error, /只能撤回/);
  assert.deepEqual(h.rows(), rows, 'denied regeneration does not delete database rows');
  assert.deepEqual(fs.readFileSync(h.file), bytes, 'denied regeneration does not change session');
  const result = await h.call('POST', '/api/agent/local/rounds/retract', { messageId: target.id });
  assert.equal(result.status, 200, JSON.stringify(result.body));
  assert.equal(result.body.text, '');
  assert.deepEqual(result.body.attachments, []);
  assert.deepEqual(fs.readFileSync(h.file), prior);
  assert.ok(h.rows().some(row => row.content === 'bootstrap answer'));
  assert.ok(!h.rows().some(row => row.id === target.id));
});

test('a refused group round has an opening without a reply, remains held after retract, and its password leaves the next request', async t => {
  const h = await piRoundWindow(t);
  await group(h);
  assert.ok(JSON.stringify(h.requests.at(-1)).includes(password), 'control: the refused request actually contains the password');
  const turnId = h.runtime.currentJob._turn.id;
  h.runtime._handleSignal(piSignal.failure('content_filter'));
  await flushEventLoop();
  assert.equal(h.runtime.humanReviewHeld(), true);
  assert.ok(!h.rows().some(row => row.role === 'assistant' && metadata(row).turn?.id === turnId));
  const target = opening(h);
  assert.ok(target);
  assert.ok((await h.rounds()).some(round => round.messageId === target.id), 'refused group round is in GET rounds');
  const result = await h.call('POST', '/api/agent/local/rounds/retract', { messageId: target.id });
  assert.equal(result.status, 200, JSON.stringify(result.body));
  assert.equal(h.runtime.humanReviewHeld(), true, 'retract does not release the hold');
  assert.ok(!h.rows().some(row => row.id === target.id));
  assert.equal((await h.call('POST', '/api/agent/local/chat', { message: '继续，只看新问题' })).status, 200);
  await flushEventLoop();
  assert.equal(h.runtime.humanReviewHeld(), false);
  assert.ok(!JSON.stringify(h.requests.at(-1)).includes(password), 'the next real prompt context contains no withdrawn password');
  assert.ok(JSON.stringify(h.requests.at(-1)).includes('preserved seed'), 'the preserved context is still read');
  await h.finish('fresh answer');
});

for (const scenario of ['old session', 'compaction', 'unreadable boundary']) {
  test(`a non-private ${scenario} round is absent and HTTP refuses without deleting`, async t => {
    const h = await piRoundWindow(t);
    await group(h);
    await h.finish('group answer');
    const target = opening(h);
    assert.ok((await h.rounds()).some(round => round.messageId === target.id), 'control: this round is eligible before the boundary changes');
    if (scenario === 'old session') {
      h.ctx.store.db.prepare('UPDATE messages SET metadata = ? WHERE id = ?').run(
        JSON.stringify({ ...metadata(target), localSessionId: 'previous-local-session' }), target.id);
    } else if (scenario === 'compaction') {
      h.native().appendCompaction('fixture summary', h.native().getBranch().at(-1).id, 10);
    } else fs.writeFileSync(h.file, 'not a session\n');
    const rows = h.rows(), bytes = fs.readFileSync(h.file);
    assert.ok(!(await h.rounds()).some(round => round.messageId === target.id));
    const result = await h.call('POST', '/api/agent/local/rounds/retract', { messageId: target.id });
    assert.equal(result.status, 409);
    assert.deepEqual(h.rows(), rows, 'unavailable boundary deletes no database rows');
    assert.deepEqual(fs.readFileSync(h.file), bytes, 'unavailable boundary changes no session bytes');
  });
}

test('an unlocatable non-private cut deletes no database rows or session bytes', async t => {
  const h = await piRoundWindow(t);
  await group(h);
  await h.finish('group answer');
  const target = opening(h), data = metadata(target);
  assert.ok((await h.rounds()).some(round => round.messageId === target.id), 'control: the original cut is locatable');
  data.retractBoundary.boundary.entryId = 'missing-native-entry';
  h.ctx.store.db.prepare('UPDATE messages SET metadata = ? WHERE id = ?').run(JSON.stringify(data), target.id);
  const rows = h.rows(), bytes = fs.readFileSync(h.file);
  const listed = await h.rounds();
  const result = await h.call('POST', '/api/agent/local/rounds/retract', { messageId: target.id });
  assert.deepEqual(h.rows(), rows, 'an unlocatable cut deletes no database rows');
  assert.deepEqual(fs.readFileSync(h.file), bytes, 'an unlocatable cut changes no session bytes');
  assert.ok(!listed.some(round => round.messageId === target.id));
  assert.equal(result.status, 409);
});

test('a delayed pi prompt acknowledgement reuses its delivery opening without adding another', async t => {
  const h = await piRoundWindow(t);
  const pending = sendBackgroundMessage(h.ctx.manager, 'local', 'fixture delayed delivery', { showReply: true, announceWhenWritten: true });
  await flushEventLoop();
  const early = h.rows().filter(row => metadata(row).delivery === 'background');
  const proc = h.runtime.proc;
  const request = proc.written.findLast(row => row.type === 'prompt');
  proc.say({ type: 'response', command: 'prompt', id: request.id, success: true });
  await flushEventLoop();
  const received = h.rows().filter(row => metadata(row).delivery === 'background');
  assert.equal(received.length, 1, 'control: the acknowledged prompt publishes its delivery');
  assert.equal(early.length, 0, 'the recorder does not race an unacknowledged prompt with a second opening');
  await h.finish('delayed delivery answer');
  await pending;
  assert.equal(h.rows().filter(row => metadata(row).delivery === 'background').length, 1);
  assert.ok((await h.rounds()).some(round => round.messageId === received[0].id));
});

test('a delivery arriving after the reply stays in that round without another marker', async t => {
  const h = await piRoundWindow(t);
  const prior = fs.readFileSync(h.file);
  const pending = sendBackgroundMessage(h.ctx.manager, 'local', 'fixture reply before acknowledgement', { showReply: true, announceWhenWritten: true });
  await flushEventLoop();
  const proc = h.runtime.proc, request = proc.written.findLast(row => row.type === 'prompt');
  await h.finish('reply before acknowledgement');
  await pending;
  const before = (await h.rounds()).filter(round => round.directMessage === false);
  assert.equal(before.length, 1);
  assert.equal(h.rows().find(row => row.id === before[0].messageId).role, 'assistant');
  proc.say({ type: 'response', command: 'prompt', id: request.id, success: true });
  await flushEventLoop();
  const delivery = h.rows().find(row => metadata(row).delivery === 'background');
  assert.equal(metadata(delivery).executionTurnId, before[0].turnId);
  assert.deepEqual((await h.rounds()).filter(round => round.directMessage === false), before);
  const result = await h.call('POST', '/api/agent/local/rounds/retract', { messageId: before[0].messageId });
  assert.equal(result.status, 200, JSON.stringify(result.body));
  assert.ok(!h.rows().some(row => row.id === delivery.id));
  assert.deepEqual(fs.readFileSync(h.file), prior);
});

test('a non-private turn with no stored row gets no synthetic opening, no key and no deletion', async t => {
  const h = await piRoundWindow(t);
  const before = h.rows();
  const pending = sendBackgroundMessage(h.ctx.manager, 'local', 'fixture no stored row', { showReply: true, delivery: null, caller: 'dm:home' });
  const failed = assert.rejects(pending);
  await flushEventLoop();
  assert.ok(JSON.stringify(h.requests.at(-1)).includes('fixture no stored row'), 'control: the model received the round');
  h.runtime._handleSignal(piSignal.failure('content_filter'));
  await failed;
  await flushEventLoop();
  assert.deepEqual(h.rows(), before, 'conversation row count is unchanged when nothing was stored');
  assert.equal((await h.rounds()).filter(round => round.directMessage === false).length, 0);
  const bytes = fs.readFileSync(h.file);
  const priorReply = before.find(row => row.role === 'assistant');
  assert.ok(priorReply && !metadata(priorReply).retractBoundary);
  const result = await h.call('POST', '/api/agent/local/rounds/retract', { messageId: priorReply.id });
  assert.equal(result.status, 409, 'an existing row without this turn boundary cannot serve as its target');
  assert.deepEqual(h.rows(), before);
  assert.deepEqual(fs.readFileSync(h.file), bytes);
});

for (const caller of ['order', 'heartbeat', 'thread-watch', 'side-opening', 'wash-opening', 'pi-background-task']) {
  test(`${caller} starts through the common background entry and gets exactly one non-private round`, async t => {
    const h = await piRoundWindow(t);
    const pending = sendBackgroundMessage(h.ctx.manager, 'local', `fixture ${caller}`, { showReply: true, caller });
    await flushEventLoop();
    await h.finish(`${caller} answer`);
    await pending;
    const candidates = (await h.rounds()).filter(round => round.directMessage === false);
    assert.equal(candidates.length, 1, `${caller} is captured by the common turn listener`);
    assert.equal(candidates[0].after, 1);
    const result = await h.call('POST', '/api/agent/local/rounds/retract', { messageId: candidates[0].messageId });
    assert.equal(result.status, 200, JSON.stringify(result.body));
    assert.equal(result.body.text, '');
  });
}

test('delivery:null follows the first existing reply without adding a conversation row, and earlier rounds remove later ones', async t => {
  const h = await piRoundWindow(t);
  const before = h.rows();
  for (const caller of ['dm:home', 'main-window-reply']) {
    const pending = sendBackgroundMessage(h.ctx.manager, 'local', `fixture ${caller}`, { showReply: true, caller, delivery: null });
    await flushEventLoop();
    await h.finish(`${caller} answer`);
    await pending;
  }
  const rows = h.rows();
  assert.equal(rows.length, before.length + 2, 'conversation row count is unchanged except for the two existing replies');
  const rounds = (await h.rounds()).filter(round => round.directMessage === false);
  assert.ok(rounds.every(round => rows.find(row => row.id === round.messageId)?.role === 'assistant'));
  assert.equal(rounds.length, 2);
  assert.deepEqual(rounds.map(round => round.after), [2, 1]);
  const result = await h.call('POST', '/api/agent/local/rounds/retract', { messageId: rounds[0].messageId });
  assert.equal(result.status, 200, JSON.stringify(result.body));
  assert.equal((await h.rounds()).filter(round => round.directMessage === false).length, 0);
});

test('100 common-entry rounds do not copy old history and preserve the middle cut with late rows', async t => {
  const h = await piRoundWindow(t);
  const statement = h.ctx.store.msg.all;
  const all = statement.all.bind(statement);
  let historyReads = 0;
  statement.all = (...args) => { historyReads++; return all(...args); };
  try {
    for (let i = 0; i < 100; i++) {
      const pending = sendBackgroundMessage(h.ctx.manager, 'local', `short round ${i}`, { showReply: true, delivery: null });
      await flushEventLoop();
      await h.finish(`short answer ${i}`);
      await pending;
    }
  } finally { statement.all = all; }
  const stored = h.rows().filter(row => metadata(row).retractBoundary && row.role === 'assistant');
  assert.equal(stored.length, 100, 'all 100 short replies are stored with their real cuts');
  const copied = stored.reduce((total, row) => total + metadata(row).retractBoundary.preceding.length, 0);
  assert.equal(copied, 0, 'common round cuts do not persist copied historical row references');
  assert.equal(historyReads, 0, 'starting and binding rounds do not read the entire conversation');
  const rounds = (await h.rounds()).filter(round => round.directMessage === false);
  assert.equal(rounds.length, 100);
  assert.equal(rounds[0].after, 100, 'the earliest round is still retractable');
  assert.equal(rounds.at(-1).after, 1, 'the latest round is still retractable');
  const oldTurn = metadata(stored[0]).turn.id;
  const selectedTurn = metadata(stored[50]).turn.id;
  h.ctx.manager.emit('delivery', { agent: 'local', delivery: 'background', turnId: oldTurn });
  h.ctx.manager.emit('delivery', { agent: 'local', delivery: 'background', turnId: selectedTurn });
  const late = h.rows().filter(row => metadata(row).type === 'delivery');
  assert.equal(late.length, 2, 'control: both old and selected turns have real late delivery rows');
  const result = await h.call('POST', '/api/agent/local/rounds/retract', { messageId: stored[50].id });
  assert.equal(result.status, 200, JSON.stringify(result.body));
  assert.equal(result.body.removed.rounds, 50, 'only the selected round and its later rounds are removed');
  const remaining = h.rows();
  assert.ok(remaining.some(row => row.id === late[0].id), 'late delivery of an earlier turn remains');
  assert.ok(!remaining.some(row => row.id === late[1].id), 'late delivery of the withdrawn turn is deleted');
  assert.equal(remaining.filter(row => row.role === 'assistant' && metadata(row).retractBoundary).length, 50);
  const native = JSON.stringify(h.native().constructor.open(h.file).buildSessionContext().messages);
  assert.ok(native.includes('short round 49'), 'authoritative session read keeps the preceding round');
  assert.ok(!native.includes('short round 50'), 'authoritative session read removes the selected prompt');
  assert.ok(!native.includes('short round 99'), 'authoritative session read removes later prompts');
});

test('a real running pi background task blocks non-private retraction without changing stored state', async t => {
  const h = await piRoundWindow(t);
  await group(h);
  await h.finish('group answer');
  const target = opening(h);
  const handlers = {}, tools = {};
  const extension = require('../kit/pi/background');
  extension({ registerFlag() {}, getFlag: name => name === 'mousecrew-background-ledger'
    ? path.join(h.root, 'tasks.json') : path.join(h.root, 'task-logs'),
    on: (name, callback) => { handlers[name] = callback; }, registerTool: tool => { tools[tool.name] = tool; }, sendMessage() {} });
  handlers.session_start({}, { cwd: h.root, isIdle: () => false, ui: { notify(message) {
    for (const signal of h.runtime.runner.translate({ type: 'extension_ui_request', method: 'notify', message })) h.runtime._handleSignal(signal);
  } } });
  try {
    const task = (await tools.background_run.execute('start', { command: 'sleep 30', waitSeconds: 0 })).details;
    assert.equal(task.status, 'running');
    assert.equal(h.runtime.backgroundTaskCount(), 1, 'control: the real task is observed by the runtime');
    await flushEventLoop();
    const rows = h.rows(), bytes = fs.readFileSync(h.file);
    const listed = await h.call('GET', '/api/agent/local/rounds?from=1');
    assert.equal(listed.body.reason, 'background_busy');
    const result = await h.call('POST', '/api/agent/local/rounds/retract', { messageId: target.id });
    assert.equal(result.status, 409);
    assert.equal(result.body.code, 'background_busy');
    assert.deepEqual(h.rows(), rows);
    assert.deepEqual(fs.readFileSync(h.file), bytes);
  } finally { await handlers.session_shutdown(); }
});
