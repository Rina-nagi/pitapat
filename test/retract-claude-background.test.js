'use strict';

const { test, assert, boot, fs, normalizeAgent, os, path, flushEventLoop } = require('./routes-helpers.cjs');
const { createFakeProcess } = require('./fixtures/pi-fixture');
const ClaudeRunner = require('../src/lib/runners/claude');
const roundBoundary = require('../src/lib/round-boundary');
const fixture = name => fs.readFileSync(path.join(__dirname, 'fixtures', 'round-windows', name), 'utf8').trim().split('\n').map(JSON.parse);
const stdout = fixture('stdout.jsonl'), stored = fixture('session.jsonl');
const inits = stdout.flatMap((event, at) => event.type === 'system' && event.subtype === 'init' ? [at] : []);
const main = events => events.filter(event => event.type === 'assistant' && event.parent_tool_use_id === null);
const previous = main(stdout.slice(0, inits[1])).at(-1);
const firstBackground = stdout.slice(inits[1], inits[2]);
const lastBackground = main(firstBackground).at(-1);
const priorRows = stored.slice(0, stored.findIndex(row => row.uuid === previous.uuid) + 1);
const nextRows = stored.slice(0, stored.findIndex(row => row.uuid === lastBackground.uuid) + 1);
const bytes = rows => Buffer.from(rows.map(row => JSON.stringify(row)).join('\n') + '\n');
const data = row => JSON.parse(row.metadata || '{}');
const relevant = event => event.subtype === 'init' || event.type === 'result' || (event.type === 'assistant' && event.parent_tool_use_id === null);

test('recorded main assistant UUIDs each name exactly one stored row and each background init excludes the notification', () => {
  for (const event of main(stdout)) assert.equal(stored.filter(row => row.uuid === event.uuid).length, 1);
  for (const init of inits.slice(1)) {
    const last = main(stdout.slice(0, init)).at(-1);
    const first = main(stdout.slice(init))[0];
    const at = stored.findIndex(row => row.uuid === first.uuid);
    assert.equal(stored.slice(0, at).findLast(row => row.type === 'assistant').uuid, last.uuid);
    const before = stored.findIndex(row => row.uuid === last.uuid);
    assert.ok(stored.slice(before + 1, at).some(row => row.origin?.kind === 'task-notification'));
  }
});

test('the runner retains init boundaries, excludes subagents, includes API errors, and clears on process/session changes', () => {
  const runner = new ClaudeRunner({ id: 'fixture', workDir: os.tmpdir() });
  const begin = event => runner.translate(event).find(signal => signal.type === 'background:turn-start').boundary;
  assert.deepEqual(begin(stdout[0].subtype === 'init' ? stdout[0] : stdout[inits[0]]), { unavailable: true });
  runner.translate(previous);
  runner.translate({ ...previous, uuid: 'child-uuid', parent_tool_use_id: 'subagent-tool' });
  assert.deepEqual(begin(stdout[inits[1]]), { uuid: previous.uuid }, 'a subagent never replaces the main boundary');
  const apiError = main(stdout.slice(0, inits[1]))[0];
  runner.translate({ ...apiError, is_api_error_message: true });
  assert.deepEqual(begin(stdout[inits[1]]), { uuid: apiError.uuid }, 'API error assistants update before the translator returns early');
  assert.deepEqual(begin({ ...stdout[inits[1]], session_id: 'other-session' }), { unavailable: true });
  runner.translate(previous);
  runner.initialize(createFakeProcess());
  assert.deepEqual(begin(stdout[inits[1]]), { unavailable: true });
});

async function window(t, seenAssistant = true) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'claude-round-'));
  const raw = [{ id: 'local', transport: 'local', runner: 'claude', workDir: root, claudeHome: path.join(root, 'claude') }];
  const h = await boot(t, raw.map(normalizeAgent), {}, raw);
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  h.ctx.conversationArchive.ready = true;
  const proc = createFakeProcess({ input: 'json' });
  h.ctx.manager.deps.spawn = () => proc;
  const runtime = h.ctx.manager.runtime('local');
  const file = runtime.runner.sessionFile(stdout[inits[0]].session_id);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, bytes(priorRows));
  await h.call('POST', '/api/agent/local/chat', { message: 'bootstrap fixture' });
  for (const event of stdout.slice(0, inits[1]).filter(relevant)) {
    if (seenAssistant || event.type !== 'assistant') proc.say(event);
  }
  await flushEventLoop();
  assert.equal(runtime.currentJob, null);
  assert.equal(runtime.currentSessionFile(), file);
  return { ...h, proc, runtime, file, rows: () => h.ctx.store.msg.all.all('dm-local') };
}

for (const order of ['diskAhead', 'pipeAhead', 'subagentBeforeInit']) {
  test(`Claude ${order} captures the previous main UUID and retracts all new notifications and assistant rows`, async t => {
    const h = await window(t);
    if (order === 'subagentBeforeInit') h.proc.say({ ...previous, uuid: 'child-uuid', parent_tool_use_id: 'subagent-tool' });
    const before = h.rows();
    if (order !== 'pipeAhead') fs.writeFileSync(h.file, bytes(nextRows));
    h.proc.say(firstBackground[0]);
    if (order === 'pipeAhead') fs.writeFileSync(h.file, bytes(nextRows));
    for (const event of firstBackground.slice(1).filter(relevant)) h.proc.say(event);
    await flushEventLoop();
    const target = h.rows().find(row => data(row).retractBoundary && !data(row).dm);
    assert.ok(target, 'self-started round has a durable first reply');
    assert.equal(target.role, 'assistant');
    assert.equal(h.rows().filter(row => row.role === 'system').length, before.filter(row => row.role === 'system').length, 'conversation row count is unchanged except for the existing reply');
    assert.deepEqual(data(target).retractBoundary.boundary, { uuid: previous.uuid }, 'self-started boundary is the prior main assistant');
    const listed = await h.call('GET', '/api/agent/local/rounds?from=1');
    assert.ok(listed.body.rounds.some(round => round.messageId === target.id && round.directMessage === false), 'self-started round is listed');
    assert.equal((await h.call('GET', `/api/agent/local/rounds?messageId=${target.id}`)).status, 200);
    const result = await h.call('POST', '/api/agent/local/rounds/retract', { messageId: target.id });
    assert.equal(result.status, 200, JSON.stringify(result.body));
    assert.deepEqual(fs.readFileSync(h.file), bytes(priorRows), 'notification and this turn are gone, prior assistant stays');
    assert.ok(!h.rows().some(row => row.id === target.id));
  });
}

test('no main assistant observed on this process gives no key, HTTP 409 and no deletion', async t => {
  const h = await window(t, false);
  fs.writeFileSync(h.file, bytes(nextRows));
  for (const event of firstBackground.filter(relevant)) h.proc.say(event);
  await flushEventLoop();
  const before = h.rows(), content = fs.readFileSync(h.file);
  const listed = await h.call('GET', '/api/agent/local/rounds?from=1');
  assert.equal(listed.body.rounds.filter(round => round.directMessage === false).length, 0, 'unknown pipe boundary exposes no key');
  const target = before.findLast(row => row.role === 'assistant');
  const checked = await h.call('GET', `/api/agent/local/rounds?messageId=${target.id}`);
  assert.equal(checked.status, 409, 'unknown pipe boundary refuses the single-round check');
  assert.equal(checked.body.code, 'round_unavailable');
  const result = await h.call('POST', '/api/agent/local/rounds/retract', { messageId: target.id });
  assert.equal(result.status, 409, 'unknown pipe boundary refuses HTTP retract');
  assert.deepEqual(h.rows(), before, 'unknown pipe boundary deletes no rows');
  assert.deepEqual(fs.readFileSync(h.file), content, 'unknown pipe boundary never clears the session');
});

test('two self-started rounds in one stdout chunk keep independent first replies and delete both when the earlier one is retracted', async t => {
  const h = await window(t);
  fs.writeFileSync(h.file, bytes(stored));
  h.proc.stdout.write(stdout.slice(inits[1]).filter(relevant).map(event => JSON.stringify(event)).join('\n') + '\n');
  await flushEventLoop();
  const listed = await h.call('GET', '/api/agent/local/rounds?from=1');
  const rounds = [];
  for (const { messageId } of listed.body.rounds.filter(round => round.directMessage === false)) {
    rounds.push((await h.call('GET', `/api/agent/local/rounds?messageId=${messageId}`)).body.round);
  }
  assert.deepEqual(rounds.map(round => round.after), [2, 1]);
  const turnIds = new Set(rounds.map(round => round.turnId));
  assert.ok(h.rows().some(row => row.role === 'assistant' && turnIds.has(data(row).turn?.id)), 'control: both replies were persisted before retract');
  const result = await h.call('POST', '/api/agent/local/rounds/retract', { messageId: rounds[0].messageId });
  assert.equal(result.status, 200, JSON.stringify(result.body));
  assert.deepEqual(fs.readFileSync(h.file), bytes(priorRows));
  assert.ok(!h.rows().some(row => turnIds.has(data(row).turn?.id || data(row).executionTurnId)), 'both early-persisted replies are deleted');
});

test('a supplied pipe boundary never reads the file and unavailable never becomes a file-start cut', () => {
  const runtime = { cfg: { transport: 'local', runner: 'claude' }, sessionId: 'fixture',
    _activeTurn: () => ({ roundBoundary: { uuid: previous.uuid } }), currentSessionFile: () => assert.fail('self-start capture must not read the file') };
  assert.deepEqual(roundBoundary.capture(runtime).boundary, { uuid: previous.uuid });
  runtime._activeTurn = () => ({ roundBoundary: { unavailable: true } });
  assert.equal(roundBoundary.capture(runtime), null);
});
