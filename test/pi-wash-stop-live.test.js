const test = require('node:test');
const { spawn } = require('node:child_process');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { AgentManager } = require('../src/lib/agent-manager');
const PiHandoffPrewrite = require('../src/lib/pi-handoff-prewrite');
const { gateFile } = require('../src/lib/pi-wash-stop');
const { normalizeAgent } = require('../src/config');
const { DEFAULT_COMPACTION_SETTINGS } = require(
  '../desktop/node_modules/@earendil-works/pi-coding-agent/dist/index.js',
);

const PI_CLI = path.resolve(
  __dirname, '../desktop/node_modules/@earendil-works/pi-coding-agent/dist/bundle/cli.js',
);
const OPENING = fs.readFileSync(path.resolve(__dirname, '../kit/seat/opening-message.md'), 'utf8');

// Windows 上进程还活着就删不掉它的工作目录；限时盖过产品 5 秒的 SIGKILL 兜底。
function waitForExit(proc, timeoutMs) {
  if (!proc || proc.exitCode !== null || proc.signalCode !== null) return Promise.resolve();
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(
      `spawned pi child ${proc.pid} still running after ${timeoutMs}ms`)), timeoutMs);
    proc.once('exit', () => { clearTimeout(timer); resolve(); });
  });
}

function sse(res, events) {
  res.writeHead(200, { 'content-type': 'text/event-stream' });
  for (const event of events) res.write(`data: ${JSON.stringify(event)}\n\n`);
  res.write('data: [DONE]\n\n');
  res.end();
}

function textResponse(res, id, text, promptTokens) {
  sse(res, [
    { id, object: 'chat.completion.chunk', model: 'fake-1',
      choices: [{ index: 0, delta: { role: 'assistant', content: text }, finish_reason: null }] },
    { id, object: 'chat.completion.chunk', model: 'fake-1',
      choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] },
    { id, object: 'chat.completion.chunk', model: 'fake-1', choices: [],
      usage: { prompt_tokens: promptTokens, completion_tokens: 5, total_tokens: promptTokens + 5 } },
  ]);
}

function toolResponse(res, id, number, promptTokens, filler = '') {
  const text = `step-${number}${filler ? ` ${filler}` : ''}`;
  sse(res, [
    { id, object: 'chat.completion.chunk', model: 'fake-1',
      choices: [{ index: 0, delta: { role: 'assistant', content: text }, finish_reason: null }] },
    { id, object: 'chat.completion.chunk', model: 'fake-1', choices: [{
      index: 0, delta: { tool_calls: [{ index: 0, id: `${id}-call`, type: 'function',
        function: { name: 'read', arguments: JSON.stringify({ path: 'probe.txt' }) } }] },
      finish_reason: null,
    }] },
    { id, object: 'chat.completion.chunk', model: 'fake-1',
      choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }] },
    { id, object: 'chat.completion.chunk', model: 'fake-1', choices: [],
      usage: { prompt_tokens: promptTokens, completion_tokens: 5, total_tokens: promptTokens + 5 } },
  ]);
}

function messageText(message) {
  if (typeof message?.content === 'string') return message.content;
  return (message?.content || []).filter(block => block.type === 'text')
    .map(block => block.text).join('\n');
}

function lastUser(body) {
  return [...(body.messages || [])].reverse().find(message => message.role === 'user');
}

function sessionRows(directory) {
  return fs.readdirSync(directory).filter(name => name.endsWith('.jsonl')).map(name => {
    const rows = fs.readFileSync(path.join(directory, name), 'utf8').trim().split('\n').filter(Boolean)
      .map(line => JSON.parse(line));
    return { name, id: rows.find(row => row.type === 'session')?.id, rows };
  });
}

function paired(body) {
  const calls = [];
  const results = [];
  for (const message of body.messages || []) {
    for (const call of message.tool_calls || []) calls.push(call.id);
    if (message.role === 'tool') results.push(message.tool_call_id);
  }
  return calls.length === results.length && calls.every(id => results.includes(id));
}

function writeEvidence(name, state) {
  const directory = process.env.MOU306_EVIDENCE_DIR;
  if (!directory) return;
  fs.mkdirSync(directory, { recursive: true });
  const sessions = sessionRows(state.sessionDir).map(file => ({
    name: file.name, id: file.id,
    tail: file.rows.slice(-8).map(row => ({
      type: row.type,
      role: row.message?.role,
      stopReason: row.message?.stopReason,
      errorMessage: row.message?.errorMessage,
    })),
  }));
  fs.writeFileSync(path.join(directory, `${name}.json`), `${JSON.stringify({
    requests: state.requests.map((request, index) => ({
      index: index + 1, kind: request.kind, gate: request.gate,
      afterWashStop: request.afterWashStop,
      roles: (request.body.messages || []).map(message => message.role),
      tail: (request.body.messages || []).slice(-4).map(message => ({
        role: message.role,
        text: messageText(message).slice(0, 120),
        toolCalls: (message.tool_calls || []).map(call => call.function?.name),
      })),
      paired: paired(request.body),
    })),
    washStartRequests: state.washStartRequests(),
    washStopRequests: state.washStopRequests(),
    oldSessionId: state.oldSessionId,
    contexts: state.contexts,
    prewrite: state.usedPrewrite || null,
    signals: state.events.map(event => ({
      type: event.name, phase: event.value.phase, kind: event.value.kind,
      ok: event.value.ok,
    })),
    sessions,
  }, null, 2)}\n`);
}

async function waitUntil(predicate, label, timeoutMs = 20_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  throw new Error(`timed out waiting for ${label}`);
}

async function liveHarness(t, mode, { coldCompactions = false } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), `mousecrew-wash-stop-${mode}-`));
  const workDir = path.join(root, 'work');
  const agentDir = path.join(root, 'agent');
  const sessionDir = path.join(root, 'sessions');
  for (const directory of [workDir, agentDir, sessionDir, path.join(root, 'home'), path.join(root, 'tmp')]) {
    fs.mkdirSync(directory, { recursive: true });
  }
  fs.writeFileSync(path.join(workDir, 'probe.txt'), 'probe-result\n');
  const requests = [];
  let longCalls = 0;
  let gatePath = null;
  let washStopRequestCount = null;
  let releaseSlowFork = null;
  let slowForkBlocked = false;
  const server = http.createServer((req, res) => {
    let raw = '';
    req.setEncoding('utf8');
    req.on('data', chunk => { raw += chunk; });
    req.on('end', () => {
      const body = JSON.parse(raw);
      const user = messageText(lastUser(body));
      const serialized = JSON.stringify(body);
      const record = { user, body, gate: !!gatePath && fs.existsSync(gatePath),
        line: !!gatePath && fs.existsSync(path.join(path.dirname(gatePath), 'line.json')),
        afterWashStop: washStopRequestCount !== null };
      requests.push(record);
      const id = `fake-${requests.length}`;
      if (user.includes('要换新会话了')) {
        const tools = (body.messages || []).filter(message => message.role === 'tool').length;
        record.kind = `fork-${tools + 1}`;
        if (tools === 0) toolResponse(res, id, 1, 20);
        else if (tools === 1) {
          if (mode === 'tokens') {
            slowForkBlocked = true;
            releaseSlowFork = () => toolResponse(res, id, 2, 30);
          } else toolResponse(res, id, 2, 30);
        } else if (tools === 2) {
          const handoff = '这是 live 分叉窗\n\n## 正在做\n# slow fork handoff\n\n## 不属于哪件事的话\n无\n\n## 手上还有\n无\n\n## 想到但没深入的\n无';
          textResponse(res, id, handoff, 40);
        } else textResponse(res, id, 'unexpected extra fork call', 20);
      } else if ((body.messages || []).some(message => message.role === 'system'
          && messageText(message).includes('context summarization assistant'))) {
        record.kind = 'pi-summary';
        textResponse(res, id, 'PI SUMMARY', 64);
      } else if (serialized.includes('【App 的提醒，不是她说的话】上下文快满了')) {
        record.kind = 'summary';
        textResponse(res, id, '# live handoff\n\n## 手上的事·详情\ncontinue', 64);
      } else if (user.includes('MOU1015-FIRST')) {
        longCalls += 1;
        record.kind = `first-${longCalls}`;
        if (longCalls <= 6) toolResponse(res, id, longCalls, 190_000,
          coldCompactions ? 'first-turn history '.repeat(4_000) : '');
        else textResponse(res, id, 'first turn completed', 190_000);
      } else if (user.includes('MOU306-WARM')) {
        record.kind = 'warm';
        textResponse(res, id, mode === 'tokens' ? 'warm-done' : 'filler words '.repeat(2_000),
          mode === 'tokens' ? 160_000 : 5_000);
      } else if (user.includes(`MOU306-LONG-${mode}`)) {
        longCalls += 1;
        record.kind = `long-${longCalls}`;
        const tokens = mode === 'tokens'
          ? [170_000, 190_000, 190_000][longCalls - 1] || 190_000
          : 190_000;
        const filler = mode === 'compactions' ? 'filler words '.repeat(2_000) : '';
        if (longCalls <= 8) toolResponse(res, id, longCalls, tokens, filler);
        else textResponse(res, id, 'long-failsafe', tokens);
      } else if (user.includes('MOU306-QUEUED')) {
        record.kind = 'queued';
        textResponse(res, id, 'queued-done', 20);
      } else if (user.includes(OPENING.trim().slice(0, 24))) {
        record.kind = 'opening';
        textResponse(res, id, 'opening-done', 20);
      } else {
        record.kind = 'other';
        textResponse(res, id, 'other-done', 20);
      }
    });
  });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const port = server.address().port;
  fs.writeFileSync(path.join(agentDir, 'models.json'), JSON.stringify({ providers: {
    fake: { baseUrl: `http://127.0.0.1:${port}/v1`, api: 'openai-completions',
      apiKey: 'fake-key', models: [{ id: 'fake-1',
        contextWindow: mode === 'tokens' || coldCompactions ? 200_000 : 20_000,
        maxTokens: mode === 'tokens' || coldCompactions ? 200_000 : 20_000 }] },
  } }));
  const cfg = normalizeAgent({
    id: `live-${mode}`, transport: 'local', runner: 'pi', permissions: 'never',
    workDir, localMcp: false, kimiCu: false,
    autoWash: { enabled: true, by: mode,
      limit: mode === 'tokens' ? 185_000 : (coldCompactions ? 1 : 2) },
    pi: {
      provider: 'fake', model: 'fake-1', sessionDir, extensions: [], args: ['--no-skills'],
      command: [process.execPath, PI_CLI],
      env: {
        HOME: path.join(root, 'home'), TMPDIR: path.join(root, 'tmp'),
        PI_CODING_AGENT_DIR: agentDir, PI_OFFLINE: '1', PI_TELEMETRY: '0',
        PI_SKIP_VERSION_CHECK: '1',
      },
    },
  });
  // A test that times out still has to unwind and let the file exit: pending
  // send()s otherwise wait on the product's turn timers (turnIdleMs is ten
  // minutes) and the spawned pi holds its pipes open past teardown.
  const closing = {};
  closing.promise = new Promise((_, reject) => { closing.reject = reject; });
  closing.promise.catch(() => {});
  // The file's own test timeout may fire while t.after hasn't: unwind the
  // cancelled test ourselves a few seconds after the longest test would end.
  const teardownDeadline = setTimeout(() => {
    try { closing.reject(new Error('live harness deadline')); } catch { /* already rejected */ }
  }, 75_000);
  teardownDeadline.unref?.();
  const spawned = [];
  const manager = new AgentManager([cfg], { dataDir: path.join(root, 'data'),
    spawn: (command, args, options) => {
      const proc = spawn(command, args, options);
      spawned.push(proc);
      return proc;
    } });
  let prewrite = manager._handoffPrewrites.get(cfg.id);
  if (mode !== 'tokens') {
    prewrite?.destroy();
    const handoffPath = path.join(root, 'prewritten.md');
    const handoff = '# live handoff\n\n## 手上的事·详情\ncontinue';
    fs.writeFileSync(handoffPath, handoff);
    const prewritten = { results: new Map([['work', { handoffPath, handoff }]]) };
    manager._handoffPrewrites.set(cfg.id, {
      reconcile() {}, start() { return false; }, isReady: () => false,
      take: async () => prewritten,
      commit: (record, { name, target }) => {
        fs.mkdirSync(path.dirname(target), { recursive: true });
        fs.renameSync(record.results.get(name).handoffPath, target);
      },
      used: () => true, discard: () => true, invalidateSession() {}, destroy() {},
    });
    prewrite = null;
  }
  const runtime = manager.runtime(cfg.id);
  gatePath = gateFile(cfg.workDir, cfg.id);
  const events = [];
  const contexts = [];
  const prewriteLogs = [];
  let washStartRequests = null;
  for (const name of ['done', 'failure', 'flow', 'compaction', 'wash']) {
    manager.on(name, value => {
      events.push({ name, value });
      if (name === 'wash' && value.phase === 'start' && washStartRequests === null) {
        washStartRequests = requests.length;
      }
    });
  }
  manager.on('context', value => contexts.push({
    tokens: value.tokens, window: value.window,
  }));
  manager.on('log', value => prewriteLogs.push(value.message));
  runtime.on('wash-stop', () => {
    if (washStopRequestCount === null) washStopRequestCount = requests.length;
    const release = releaseSlowFork;
    releaseSlowFork = null;
    release?.();
  });
  t.after(async () => {
    // Every step must run: a thrown destroyAll must not leave the spawned pi
    // and the server's sockets alive — and must still be reported, or the
    // test turns a real teardown failure into a silent pass.
    const teardownErrors = [];
    const step = async (fn) => { try { return await fn(); } catch (error) { teardownErrors.push(error); } };
    clearTimeout(teardownDeadline);
    closing.reject(new Error('live harness torn down'));
    await step(() => releaseSlowFork?.());
    await step(() => manager.destroyAll());
    const exiting = spawned.map(async proc => {
      await step(() => proc.kill('SIGKILL'));
      await step(() => waitForExit(proc, 10_000));
    });
    await step(() => server.closeAllConnections?.());
    await new Promise(resolve => server.close(resolve));
    await Promise.all(exiting);
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 20, retryDelay: 50 });
    if (teardownErrors.length > 0) {
      console.error(`[live-${mode}] teardown errors:`,
        teardownErrors.map(e => e && e.message));
      throw new AggregateError(teardownErrors,
        `${teardownErrors.length} teardown step(s) failed`);
    }
  });
  return { root, cfg, manager, runtime, requests, events, sessionDir,
    send: (message, opts) => Promise.race([runtime.send(message, opts), closing.promise]),
    contexts, prewrite, prewriteLogs,
    longCalls: () => longCalls, washStartRequests: () => washStartRequests,
    washStopRequests: () => washStopRequestCount,
    slowForkBlocked: () => slowForkBlocked,
    releaseSlowFork: () => { const release = releaseSlowFork; releaseSlowFork = null; release?.(); } };
}

async function runLongScenario(t, mode) {
  const state = await liveHarness(t, mode);
  const warm = await state.send('MOU306-WARM', { source: 'dm' });
  assert.equal(mode === 'tokens' ? warm.text : warm.text.startsWith('filler words '),
    mode === 'tokens' ? 'warm-done' : true);
  state.oldSessionId = state.runtime.sessionId;
  let prewriteRecord = null;
  if (mode === 'tokens') {
    assert.ok(state.prewrite instanceof PiHandoffPrewrite);
    await waitUntil(() => state.slowForkBlocked(), 'slow real handoff fork');
    prewriteRecord = state.prewrite.record;
    assert.ok(prewriteRecord && !prewriteRecord.settled);
  }
  const work = state.send(`MOU306-LONG-${mode}`, { source: 'dm' });
  await waitUntil(() => state.runtime.state === 'busy', 'long turn');
  assert.deepEqual(state.runtime.rotate(), { queued: true });
  const queued = state.send('MOU306-QUEUED', { source: 'dm' });
  const [stopped, queuedResult] = await Promise.all([work, queued]);
  try {
    await waitUntil(
      () => state.events.some(event => event.name === 'wash' && event.value.phase === 'done'),
      'automatic wash',
    );
  } catch (error) {
    error.message += `; status=${JSON.stringify(state.runtime.status())}; requests=${JSON.stringify(state.requests.map(r => r.kind))}; events=${JSON.stringify(state.events.filter(e => e.name === 'wash').map(e => ({ phase: e.value.phase, reason: e.value.reason, error: e.value.error })))}`;
    throw error;
  }
  assert.equal(queuedResult.text, 'queued-done');
  assert.equal(stopped.text.includes('step-'), true);
  const rotation = state.runtime.status();
  assert.equal(rotation.rotateQueued, false);
  assert.equal(rotation.rotationStatus, 'verified');
  assert.equal(rotation.lastRotate.from, state.oldSessionId);
  assert.equal(rotation.lastRotate.to, rotation.sessionId);
  const opening = state.requests.findIndex(request => request.kind === 'opening');
  const queuedRequest = state.requests.findIndex(request => request.kind === 'queued');
  assert.ok(opening >= 0 && queuedRequest > opening,
    JSON.stringify(state.requests.map(request => ({ kind: request.kind, user: request.user.slice(0, 80) }))));
  assert.equal(JSON.stringify(state.requests[opening].body).includes('This operation was aborted'), false);
  assert.equal(paired(state.requests[opening].body), true);
  const errors = state.events.filter(event => event.name === 'failure'
    || (event.name === 'flow' && event.value.kind === 'error')
    || (event.name === 'compaction' && event.value.ok === false));
  assert.deepEqual(errors, []);
  if (prewriteRecord) {
    assert.notEqual(state.prewrite.record, prewriteRecord);
    assert.equal(fs.existsSync(prewriteRecord.root), false);
    const [finalPath] = prewriteRecord.finalPaths;
    assert.equal(fs.existsSync(finalPath), true);
    assert.equal(state.prewriteLogs.some(message => message.includes('交接预写已用上')), true);
    state.usedPrewrite = {
      afterEntryId: prewriteRecord.afterEntryId,
      finalPath,
      rootRemoved: !fs.existsSync(prewriteRecord.root),
    };
  }
  return state;
}

// A timed-out test's still-pending function can pin the test worker past the
// file's own timeout (node:test waits on the abandoned promise chain). After
// the file's tests have all reported, give the worker a short grace to exit on
// its own, then stop waiting on it.
const _grace = { armed: false };
function _armExitDeadline() {
  if (_grace.armed) return;
  _grace.armed = true;
  // If we still reach this point the worker is wedged on an abandoned test
  // chain — that is a failure, not a pass. Exit nonzero so the report keeps
  // the hang visible instead of turning leftover state into a green run.
  const t = setTimeout(() => {
    console.error('[live] worker failed to exit after all tests reported');
    process.exit(1);
  }, 8_000);
  t.unref();
}
test.after(() => _armExitDeadline());
test('real Pi and backend stop a token turn at the first gated boundary, wash, then deliver opening before queue', { timeout: 60_000 }, async t => {
  const state = await runLongScenario(t, 'tokens');
  assert.ok(state.longCalls() >= 2);
  const longRequests = state.requests.filter(request => request.kind.startsWith('long-'));
  const stoppedAt = state.washStopRequests();
  assert.ok(Number.isInteger(stoppedAt));
  assert.deepEqual(state.requests.slice(stoppedAt)
    .filter(request => request.kind.startsWith('long-')).map(request => request.kind), []);
  assert.ok(state.longCalls() <= 3);
  const firstGated = longRequests.findIndex(request => request.gate);
  if (firstGated >= 0) assert.equal(firstGated, longRequests.length - 1);
  const piLine = 200_000 - DEFAULT_COMPACTION_SETTINGS.reserveTokens;
  assert.equal(state.contexts.some(context => context.window === 200_000
    && context.tokens >= piLine), true);
  assert.equal(state.requests.filter(request => request.kind === 'pi-summary').length, 0);
  assert.deepEqual(state.requests.filter(request => request.kind.startsWith('fork-'))
    .map(request => request.kind), ['fork-1', 'fork-2', 'fork-3']);
  assert.equal(state.requests.find(request => request.kind === 'fork-3').afterWashStop, true);
  const opening = state.requests.find(request => request.kind === 'opening');
  const openingBody = JSON.stringify(opening.body);
  assert.match(openingBody, /slow fork handoff/);
  assert.match(openingBody, /step-2/);
  assert.match(openingBody, /probe-result/);
  assert.equal(paired(opening.body), true);
  const old = sessionRows(state.sessionDir).find(file => file.id === state.oldSessionId);
  assert.ok(old);
  assert.equal(old.rows.some(row => row.type === 'message'
    && row.message?.errorMessage === 'This operation was aborted'), true);
  assert.equal(old.rows.some(row => row.type === 'compaction'), false);
  writeEvidence('tokens', state);
});

test('real Pi aborts and cancels the second threshold compaction when the wash limit is two', { timeout: 60_000 }, async t => {
  const state = await runLongScenario(t, 'compactions');
  const beforeWash = state.requests.slice(0, state.washStartRequests());
  assert.ok(beforeWash.filter(request => request.kind.startsWith('long-')).length < 8);
  assert.equal(beforeWash.filter(request => request.kind === 'summary').length, 1);
  assert.equal(beforeWash.filter(request => request.kind === 'pi-summary').length, 1);
  assert.deepEqual(beforeWash.filter(request => request.gate).map(request => request.kind), ['long-4']);
  const old = sessionRows(state.sessionDir).find(file => file.id === state.oldSessionId);
  assert.ok(old);
  assert.equal(old.rows.some(row => row.type === 'message'
    && row.message?.errorMessage === 'This operation was aborted'), true);
  assert.equal(old.rows.filter(row => row.type === 'compaction').length, 1);
  writeEvidence('compactions', state);
});

test('a new Pi session crossing both lines in its first turn stops before it compacts', { timeout: 60_000 }, async t => {
  const state = await liveHarness(t, 'tokens');
  await state.send('MOU1015-FIRST', { source: 'dm' });
  const firstCalls = state.requests.filter(request => request.kind.startsWith('first-'));
  assert.ok(firstCalls.length >= 1);
  assert.deepEqual(firstCalls.map(request => request.line), firstCalls.map(() => true),
    `no wash line before the first model call: ${JSON.stringify(firstCalls.map(request => request.kind))}`);
  assert.deepEqual(state.events.filter(event => event.name === 'compaction' && event.value.ok === true),
    [], 'Pi compacted its own threshold before the wash');
  assert.ok(Number.isInteger(state.washStopRequests()), 'the backend heard the stop inside the first turn');
  assert.ok(state.events.some(event => event.name === 'wash' && event.value.phase === 'start'),
    `no automatic wash after the stop: ${JSON.stringify(state.events.filter(e => e.name === 'wash'))}`);
  writeEvidence('first-turn', state);
});

test('a Pi session washing by compactions still takes its first threshold compaction at limit one', { timeout: 60_000 }, async t => {
  const state = await liveHarness(t, 'compactions', { coldCompactions: true });
  assert.deepEqual(state.cfg.autoWash, { enabled: true, by: 'compactions', limit: 1 });
  assert.equal(state.runtime.currentSessionHasContent(), false);
  await state.send('MOU1015-FIRST', { source: 'dm' });
  const firstCalls = state.requests.filter(request => request.kind.startsWith('first-'));
  assert.ok(firstCalls.length > 0, 'a real Pi must have reached the mock model');
  assert.deepEqual(firstCalls.map(request => request.gate), firstCalls.map(() => false),
    'the cold compactions session arms no stop gate before it has content');
  assert.equal(state.events.some(event => event.name === 'compaction'
    && event.value.phase === 'end' && event.value.reason === 'threshold'
    && event.value.ok === true), true, 'Pi still takes its first threshold compaction');
  assert.equal(Number.isInteger(state.washStopRequests()), false,
    'the backend hears no wash stop in the first turn');
  writeEvidence('first-turn-compactions', state);
});
