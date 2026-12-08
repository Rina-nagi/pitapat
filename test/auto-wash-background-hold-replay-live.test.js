'use strict';

const test = require('node:test');
const { spawn } = require('node:child_process');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { AgentManager } = require('../src/lib/agent-manager');
const { normalizeAgent } = require('../src/config');

const PI_CLI = path.resolve(
  __dirname, '../desktop/node_modules/@earendil-works/pi-coding-agent/dist/bundle/cli.js',
);
const START = 'HOLD-LIVE-START';
const WARMUP = 'HOLD-LIVE-WARMUP';
const RELEASE_LIMIT_SECONDS = 120;
const HOLD_NOTICE = '个后台任务在跑';
const WAKE = 'Background tasks finished';
const OPENING = '你已经在新会话里了';
const WASH_LIMIT = 185_000;
const PREWRITE_TOKENS = 160_000;
const LINE_TOKENS = 190_000;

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

function toolResponse(res, id, name, args, promptTokens) {
  sse(res, [
    { id, object: 'chat.completion.chunk', model: 'fake-1', choices: [{
      index: 0, delta: { role: 'assistant', tool_calls: [{
        index: 0, id: `${id}-call`, type: 'function',
        function: { name, arguments: JSON.stringify(args) },
      }] }, finish_reason: null,
    }] },
    { id, object: 'chat.completion.chunk', model: 'fake-1',
      choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }] },
    { id, object: 'chat.completion.chunk', model: 'fake-1', choices: [],
      usage: { prompt_tokens: promptTokens, completion_tokens: 8, total_tokens: promptTokens + 8 } },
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

async function waitUntil(predicate, label, timeoutMs = 30_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const value = predicate();
    if (value) return value;
    await new Promise(resolve => setTimeout(resolve, 50));
  }
  throw new Error(`timed out waiting for ${typeof label === 'function' ? label() : label}`);
}

async function harness(t, { side }) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mousecrew-hold-live-'));
  const workDir = path.join(root, 'work');
  const agentDir = path.join(root, 'agent');
  const sessionDir = path.join(root, 'sessions');
  for (const directory of [workDir, agentDir, sessionDir, path.join(root, 'home'), path.join(root, 'tmp')]) {
    fs.mkdirSync(directory, { recursive: true });
  }
  fs.writeFileSync(path.join(workDir, 'probe.txt'), 'probe-result\n');
  const releaseFile = path.join(root, 'release-hold').replace(/\\/g, '/');
  const taskCommand = `n=0; while [ ! -f '${releaseFile}' ] && [ $n -lt ${RELEASE_LIMIT_SECONDS * 5} ];`
    + ' do sleep 0.2; n=$((n+1)); done; exit 1';

  const requests = [];
  let steps = 0;
  let noticeSteps = 0;
  const gates = { prewriteReady: false };
  const server = http.createServer((req, res) => {
    let raw = '';
    req.setEncoding('utf8');
    req.on('data', chunk => { raw += chunk; });
    req.on('end', () => {
      const body = JSON.parse(raw);
      const user = messageText(lastUser(body));
      const record = { user, kind: 'other', at: Date.now(), all: raw };
      requests.push(record);
      const id = `hold-${requests.length}`;
      const toolMessages = (body.messages || []).filter(message => message.role === 'tool').length;
      if (user.includes(WARMUP)) {
        record.kind = 'warmup';
        textResponse(res, id, 'warmup done', 1_000);
      } else if (user.includes(START) && toolMessages === 0) {
        record.kind = 'start-task';
        toolResponse(res, id, 'background_run',
          { command: taskCommand, label: 'hold-live', waitSeconds: 0 }, PREWRITE_TOKENS);
      } else if (user.includes(START)) {
        steps += 1;
        record.kind = `step-${steps}`;
        if (steps === 1) {
          toolResponse(res, id, 'read', { path: 'probe.txt' }, PREWRITE_TOKENS);
        } else {
          const answer = () => {
            if (res.writableEnded || res.destroyed) return;
            toolResponse(res, id, 'read', { path: 'probe.txt' }, LINE_TOKENS);
          };
          const poll = () => {
            if (gates.prewriteReady) return answer();
            const timer = setTimeout(poll, 25);
            timer.unref?.();
            res.once('close', () => clearTimeout(timer));
          };
          poll();
        }
      } else if (user.includes('后台分叉')) {
        record.kind = 'prewrite';
        const handoff = '交接：这一窗做到这里。\n\n## 正在做\n预写写完了\n\n## 不属于哪件事的话\n无\n\n## 手上还有\n无\n\n## 想到但没深入的\n无';
        textResponse(res, id, handoff, 20);
      } else if (user.includes(HOLD_NOTICE)) {
        noticeSteps += 1;
        if (noticeSteps === 1) {
          record.kind = 'hold-notice-step';
          toolResponse(res, id, 'read', { path: 'notice.txt' }, LINE_TOKENS);
        } else {
          record.kind = 'hold-notice';
          textResponse(res, id, 'notice turn done', LINE_TOKENS);
        }
      } else if (user.includes(WAKE)) {
        record.kind = 'wake';
        textResponse(res, id, 'wake read', 20);
      } else if (user.includes('要换新会话了')) {
        record.kind = 'handoff-turn';
        const handoff = '交接：这一窗做到这里。\n\n## 正在做\n交接写完了\n\n## 不属于哪件事的话\n无\n\n## 手上还有\n无\n\n## 想到但没深入的\n无';
        textResponse(res, id, handoff, 20);
      } else {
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
      apiKey: 'fake-key', models: [{ id: 'fake-1', contextWindow: 200_000, maxTokens: 200_000 }] },
  } }));
  const cfg = normalizeAgent({
    id: 'hold-live', transport: 'local', runner: 'pi', permissions: 'never',
    ...(side ? {
      workspace: 'mousecrew',
      side: { branch: '壳子 · 后台任务挡着换窗', parentThread: '壳子 · 后台任务挡着换窗', parent: 'main-window' },
    } : {}),
    workDir, localMcp: false, kimiCu: false,
    autoWash: { enabled: true, by: 'tokens', limit: WASH_LIMIT },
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

  const closing = {};
  closing.promise = new Promise((_, reject) => { closing.reject = reject; });
  closing.promise.catch(() => {});
  const spawned = [];
  const manager = new AgentManager([cfg], {
    dataDir: path.join(root, 'data'),
    spawn: (command, args, options) => {
      const proc = spawn(command, args, options);
      spawned.push(proc);
      return proc;
    },
  });
  const deliveries = [];
  const states = [];
  if (side) {
    manager.onSideDelivery = (id, opts) => {
      if (opts?.resumeTrigger === true || !manager.get(id)?.side) return;
      deliveries.push({ id, at: Date.now() });
    };
    manager.on('state', event => states.push(event));
  }
  const runtime = manager.runtime(cfg.id);
  const events = [];
  for (const name of ['wash', 'flow', 'failure', 'background-task', 'state', 'queue:update', 'context', 'session']) {
    const record = value => events.push({ name, value, at: Date.now() });
    if (name === 'state' || name === 'queue:update') runtime.on(name, record);
    else manager.on(name, record);
  }
  const washStops = [];
  runtime.on('wash-stop', value => washStops.push({ value, at: Date.now() }));

  t.after(async () => {
    const teardownErrors = [];
    const step = (fn) => { try { return fn(); } catch (error) { teardownErrors.push(error); } };
    closing.reject(new Error('live harness torn down'));
    step(() => manager.destroyAll());
    const exiting = spawned.map(proc => {
      step(() => proc.kill('SIGKILL'));
      return waitForExit(proc, 10_000);
    });
    step(() => server.closeAllConnections?.());
    await new Promise(resolve => server.close(resolve));
    for (const exit of exiting) {
      try { await exit; } catch (error) { teardownErrors.push(error); }
    }
    step(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 20, retryDelay: 50 }));
    if (teardownErrors.length > 0) throw new AggregateError(teardownErrors,
      `${teardownErrors.length} teardown step(s) failed`);
  });

  const prewriteReady = () => manager._handoffPrewrites.get(cfg.id)?.isReady(runtime) === true;

  return {
    root, cfg, manager, runtime, requests, events, washStops, gates, prewriteReady, deliveries, states,
    releaseFile,
    send: (message, opts) => Promise.race([runtime.send(message, opts), closing.promise]),
  };
}

function washPhases(events) {
  return events.filter(event => event.name === 'wash').map(event => event.value.phase);
}

async function replay(t, { side }) {
  const state = await harness(t, { side });
  const warm = await state.send(WARMUP, { source: 'dm' }).catch(error => ({ error }));
  assert.ok(!warm.error);
  assert.ok(state.runtime.status().sessionMessages > 0);
  const sessionBefore = state.runtime.currentSessionFile();
  const localBefore = state.runtime.localSessionId;
  const first = state.send(START, { source: 'dm' }).catch(error => ({ error }));
  const dump = () => JSON.stringify({
    kinds: state.requests.map(request => `${request.kind}:${String(request.user || '').slice(0, 40)}`),
    prewrite: (() => {
      const prewrite = state.manager._handoffPrewrites.get(state.cfg.id);
      return prewrite ? { hasRecord: !!prewrite.record, attempted: [...prewrite.attempted],
        record: prewrite.record ? { settled: prewrite.record.settled,
          results: [...prewrite.record.results.keys()] } : null } : 'no prewrite object';
    })(),
    sessionFile: state.runtime.currentSessionFile(),
    caps: require('../src/lib/runners').capabilitiesFor(state.cfg.runner).handoffPrewrite,
    canPrepare: state.manager._handoffPrewrites.get(state.cfg.id)?.canPrepare(state.runtime),
    threshold: require('../src/lib/auto-wash').prewriteThresholdReached(
      state.cfg, state.runtime.status(), undefined),
    contexts: state.events.filter(event => event.name === 'context')
      .map(event => `${event.value.tokens}/${event.value.window}`),
    status: state.runtime.status(),
    tasks: state.runtime.readBackgroundTasks().tasks.map(task => ({ id: task.taskId, status: task.status })),
    events: state.events.map(event => `${event.name}:${JSON.stringify(event.value?.phase
      || event.value?.status || event.value?.state || event.value?.kind || '')}`),
  });
  const ready = await waitUntil(
    () => state.prewriteReady(), () => `the handoff prewrite ${dump()}`, 20_000);
  assert.ok(ready);
  assert.equal(state.washStops.length, 0);
  assert.equal(washPhases(state.events).includes('start'), false);
  assert.ok(state.runtime.status().context.tokens < WASH_LIMIT);
  assert.ok(state.requests.some(request => request.kind === 'prewrite'));
  state.gates.prewriteReady = true;

  await waitUntil(() => state.washStops.length > 0, 'the wash stop', 60_000);
  const notice = await waitUntil(
    () => state.requests.find(request => request.kind === 'hold-notice-step'),
    () => `the hold notice turn ${dump()}`, 30_000);
  assert.ok(notice);
  await waitUntil(() => state.runtime.state === 'idle', 'the window back to idle', 30_000);
  assert.equal(washPhases(state.events).includes('start'), false);
  let queuedResolved = false;
  const queued = state.manager.sendBackgroundMessage(state.cfg.id, 'HOLD-LIVE-GROUP', {
    caller: 'bridge', showReply: true,
  }).then((value) => { queuedResolved = true; return value; }, error => ({ error }));
  fs.writeFileSync(state.releaseFile, 'go');

  const taskEnd = await waitUntil(
    () => state.events.find(event => event.name === 'background-task'
      && event.value?.action === 'finished'), 'the task ending', 60_000);
  assert.ok(taskEnd);
  assert.equal(taskEnd.value?.status, 'failed');
  assert.equal(queuedResolved, false);
  assert.equal(state.runtime.status().queueLength >= 1, true);
  const washes = await waitUntil(
    () => { const phases = washPhases(state.events); return phases.includes('start') && phases; },
    () => `the wash starting after the task ended ${dump()}`, 45_000);
  assert.ok(washes.includes('start'));

  const wake = await waitUntil(
    () => state.requests.find(request => request.kind === 'wake'), () => `the wake turn ${dump()}`, 40_000);
  assert.equal(state.requests.filter(request => request.kind === 'handoff-turn').length, 0);
  assert.ok(state.requests.indexOf(wake) >= 0);
  assert.ok(state.requests.findIndex(request => request.kind === 'prewrite')
    < state.requests.findIndex(request => request.kind === 'wake'));
  assert.ok(!(await queued).error);
  assert.ok(!(await first).error);

  const openingIndex = await waitUntil(
    () => state.requests.findIndex(request => request.user.includes(OPENING)),
    () => `the opening turn of the new session ${dump()}`, 40_000);
  const opening = state.requests[openingIndex];
  assert.ok(openingIndex > 0, dump());
  assert.equal(state.requests.slice(0, openingIndex)
    .some(request => request.all.includes(OPENING)), false,
  `the opening turned up before the switch: ${dump()}`);
  assert.notEqual(state.runtime.currentSessionFile(), sessionBefore,
    `the window kept its session file through the wash: ${dump()}`);
  assert.notEqual(state.runtime.localSessionId, localBefore,
    `the window kept its local session through the wash: ${dump()}`);
  const firstInputAfterOpening = (text, label) => {
    assert.equal(state.requests.slice(0, openingIndex + 1).some(request => request.all.includes(text)),
      false, `${label} came in no later than the opening itself: ${dump()}`);
    const first = state.requests.findIndex(request => request.user.includes(text));
    assert.ok(first > openingIndex,
      `${label} first came in as new input no later than the opening: ${dump()}`);
    return first;
  };
  firstInputAfterOpening('HOLD-LIVE-GROUP', 'the queued group message');
  firstInputAfterOpening(WAKE, 'the wake');
  if (side) {
    assert.equal(state.cfg.side.collected, undefined);
    assert.ok(state.deliveries.length > 0, dump());
    assert.ok(state.states.length > 0, dump());
  }
}

test('a prewrite finished before the line was crossed still washes after the blocking task ends',
  { timeout: 120_000 }, async t => replay(t, { side: false }));

test('[side window] a prewrite finished before the line was crossed still washes after the blocking task ends',
  { timeout: 120_000 }, async t => replay(t, { side: true }));