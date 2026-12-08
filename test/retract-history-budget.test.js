'use strict';

const { StatementSync } = require('node:sqlite');
const { assert, boot, EventEmitter, flushEventLoop, fs, normalizeAgent, PassThrough, path, test } = require('./routes-helpers.cjs');
const { temporaryRoot } = require('./server-cli-fixture.cjs');
const { piSignal } = require('./fixtures/pi-fixture');
const ReferenceService = require('./fixtures/retract-reference/retract-service');
const referenceRows = require('./fixtures/retract-reference/round-rows');

async function scenario(t, history, reuse = false, oldBad = false) {
  const { root } = temporaryRoot(t);
  const raw = [{ id: 'local', transport: 'local', runner: 'pi', workDir: root,
    pi: { provider: 'fixture', model: 'fixture', sessionDir: path.join(root, 'sessions'), extensions: [], args: [] } }];
  const { call, ctx } = await boot(t, raw.map(normalizeAgent), {}, raw);
  ctx.conversationArchive.ready = true;
  ctx.store.transaction(() => {
    for (let i = 0; i < history; i++) ctx.store.msg.insert.run('dm-local', 'user', 'old', '2020-01-01T00:00:00.000Z',
      JSON.stringify({ localSessionId: 'old' }));
  })();
  if (oldBad) ctx.store.msg.insert.run('dm-local', 'user', 'bad old', '2020-01-01T00:00:00.000Z', '{bad');
  const proc = new EventEmitter();
  proc.stdout = new PassThrough(); proc.stderr = new PassThrough(); proc.stdin = new PassThrough(); proc.kill = () => true;
  ctx.manager.deps.spawn = () => proc;
  const runtime = ctx.manager.runtime('local');
  await call('POST', '/api/agent/local/chat', { message: 'first' });
  const file = path.join(root, 'session.jsonl');
  fs.writeFileSync(file, `${JSON.stringify({ type: 'session', id: 'budget-session' })}\n`);
  proc.stdout.write(`${JSON.stringify({ type: 'response', command: 'get_state', success: true,
    data: { sessionId: 'budget-session', sessionFile: file, isStreaming: false } })}\n`);
  await flushEventLoop();
  fs.appendFileSync(file, `${JSON.stringify({ type: 'message', id: 'first', parentId: null, message: { role: 'assistant', content: 'answer' } })}\n`);
  runtime._handleSignal(piSignal.done('answer'));
  await flushEventLoop();
  await call('POST', '/api/agent/local/chat', { message: 'target' });
  fs.appendFileSync(file, `${JSON.stringify({ type: 'message', id: 'second', parentId: 'first', message: { role: 'user', content: 'target' } })}\n`);
  let target = ctx.store.msg.all.all('dm-local').find(row => row.content === 'target');
  if (reuse) {
    ctx.store.db.prepare('DELETE FROM messages WHERE id = ?').run(target.id);
    const id = Number(ctx.store.msg.insert.run('dm-local', target.role, target.content, target.ts, target.metadata).lastInsertRowid);
    assert.equal(id, target.id);
    target = ctx.store.msg.all.all('dm-local').find(row => row.id === id);
  }
  const reference = new ReferenceService({ manager: ctx.manager, store: ctx.store, archive: ctx.conversationArchive });
  if (oldBad) {
    await assert.rejects(reference.retract('local', target.id, 'retract'), error => error.status === 409 && error.code === 'round_unavailable');
    assert.equal((await call('GET', `/api/agent/local/rounds?from=${target.id}&limit=1`)).body.rounds[0].messageId, target.id);
    assert.equal((await call('GET', `/api/agent/local/rounds?messageId=${target.id}`)).status, 200);
  }
  const before = ctx.store.msg.all.all('dm-local').filter(row => row.id >= target.id).map(row => row.id);
  const originals = { all: StatementSync.prototype.all, get: StatementSync.prototype.get, parse: JSON.parse };
  let rows = 0, parses = 0, counting = true, expected;
  const stop = runtime.stopForRetraction.bind(runtime);
  runtime.stopForRetraction = async token => {
    await stop(token);
    if (oldBad) return;
    counting = false;
    try {
      const inspected = reference.inspect('local');
      const selected = inspected.candidates.find(candidate => candidate.row.id === target.id);
      assert.ok(selected);
      expected = referenceRows.select(inspected.rows, selected.row).map(row => row.id);
    } finally { counting = true; }
  };
  StatementSync.prototype.all = function (...args) {
    const result = originals.all.apply(this, args);
    if (counting && /^\s*SELECT\b/i.test(this.sourceSQL)) rows += result.length;
    return result;
  };
  StatementSync.prototype.get = function (...args) {
    const result = originals.get.apply(this, args);
    if (counting && /^\s*SELECT\b/i.test(this.sourceSQL) && result !== undefined) rows++;
    return result;
  };
  JSON.parse = function (value, ...args) {
    if (counting && typeof value === 'string' && value.includes('localSessionId')) parses++;
    return originals.parse.call(this, value, ...args);
  };
  try {
    const request = call('POST', '/api/agent/local/rounds/retract', { messageId: target.id });
    await flushEventLoop();
    proc.emit('close', 0);
    const response = await request;
    assert.equal(response.status, 200);
    if (!oldBad) assert.deepEqual(response.body.removed.messageIds, expected);
    else assert.ok(response.body.removed.messageIds.includes(target.id));
    assert.ok(rows > 0 && parses > 0);
    const counts = [rows, parses];
    const remaining = ctx.store.msg.all.all('dm-local');
    assert.deepEqual(before.filter(id => !remaining.some(row => row.id === id)), before);
    return counts;
  } finally {
    StatementSync.prototype.all = originals.all;
    StatementSync.prototype.get = originals.get;
    JSON.parse = originals.parse;
  }
}

let withoutHistory;
test('real retract reads and parses rows with no older history', async t => {
  withoutHistory = await scenario(t, 0);
});
for (const history of [2000, 8000]) {
  test(`real retract reads and parses the same number of rows with ${history} older rows as with none`, async t => {
    if (!withoutHistory) await t.test('no older history', async child => { withoutHistory = await scenario(child, 0); });
    assert.ok(withoutHistory, 'the run without older history did not finish, nothing to compare');
    const counts = await scenario(t, history);
    assert.deepEqual(counts, withoutHistory, `database rows and JSON parses: ${JSON.stringify({ 0: withoutHistory, [history]: counts })}`);
  });
}

test('retract uses the current same-window row when SQLite reuses a deleted id', async t => {
  await scenario(t, 0, true);
});

test('an old malformed row outside the bound does not block a round without attachments', async t => {
  await scenario(t, 0, false, true);
});
