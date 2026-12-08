// usage.test.js — one ledger row per model call: runners emit the usage signal,
// the runtime attaches the live turn's id and source, the ledger persists and
// sums. Real runners + real db + real route; only the child process is fake.

const test = require('node:test');
const cleanupDirs = [];
test.after(() => {
  for (const dir of cleanupDirs) fs.rmSync(dir, { recursive: true, force: true });
});

const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const express = require('express');
const { createFakeProcess } = require('./fixtures/pi-fixture');
const { AgentRuntime } = require('../src/lib/agent-runtime');
const { LogBook } = require('../src/lib/logbook');
const { normalizeAgent } = require('../src/config');
const { open } = require('../src/db');
const { UsageLedger } = require('../src/lib/usage-ledger');
const { createUsageRouter } = require('../src/routes/usage');
const { createRequireToken } = require('../src/lib/require-token');

function fakeProcess({ holdClose = false } = {}) {
  return createFakeProcess({ onKill(proc, signal) {
    if (!holdClose) proc.closeNow(signal === 'SIGKILL' ? 137 : 143, signal);
  } });
}

function makeRuntime(t, over = {}, deps = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mousecrew-usage-'));
  const procs = [];
  const authChecks = [];
  const cfg = normalizeAgent({
    id: 'tester', transport: 'local', runner: 'pi', workDir: dir,
    idleTimeoutMs: 60_000, turnIdleMs: 60_000, turnHardMs: 120_000,
    pi: { provider: 'provider-a', model: 'model-a', sessionDir: '/tmp/pi-sessions', extensions: [], args: [] },
    ...over,
  });
  const book = new LogBook(dir, { mirror: false });
  t.after(() => { try { book.close(); } catch {} });
  const store = open(path.join(dir, 'usage.db'));
  t.after(() => { try { store.close(); } catch {} });
  const ledger = new UsageLedger(store.db);
  const rt = new AgentRuntime(cfg, {
    dataDir: dir,
    logbook: book,
    kimiQuota: { get: () => Promise.resolve(null) },
    codexQuota: { get: () => Promise.resolve(null) },
    spawn: (command, args) => {
      // pi's billing probe (`pi auth check …`) is not a window process: it is
      // answered per over.__authCheck (null = stays silent, billing keeps
      // 'unknown') and stays out of procs.
      if (Array.isArray(args) && args.includes('auth') && args.includes('check')) {
        const p = fakeProcess();
        const entry = { command, args, proc: p };
        authChecks.push(entry);
        const spec = over.__authCheck === undefined
          ? { status: 'ready', provider: 'provider-a', authType: 'api_key' }
          : over.__authCheck;
        // 'manual' = the test answers the probe by hand, at the moment it chooses
        // (late-answer ordering regressions); null = stays silent.
        if (spec !== null && spec !== 'manual') {
          process.nextTick(() => { p.say(spec); p.emit('close', 0, null); });
        }
        return p;
      }
      const p = fakeProcess(over.__spawn || {});
      procs.push(p);
      return p;
    },
    ...deps,
  });
  rt.on('flow', (event) => book.recordFlow(event));
  rt.on('log', (event) => book.recordAgentLog(event));
  // Wired the way server.js wires it: the runtime's usage event lands in the ledger.
  rt.on('usage', (row) => ledger.record(row));
  t.after(() => { try { rt.destroy(); } catch {} });
  return { rt, procs, authChecks, book, ledger, store, dir };
}

async function tick() {
  await new Promise(resolve => setImmediate(resolve));
}

async function handshake(procs, index = 0, sessionId = 'pi-sess') {
  procs[index].say({
    type: 'response', command: 'get_state', success: true,
    data: { sessionId, isStreaming: false },
  });
  await tick();
}

async function backgroundWakeTurn(procs, index = 0) {
  const task = {
    id: '01234567-89ab-cdef-0123-456789abcdef', label: 'Build',
    startedAt: new Date().toISOString(),
  };
  for (const [type, value] of [
    ['started', { ...task, status: 'running' }],
    ['finished', { ...task, status: 'exited', exitCode: 0, endedAt: new Date().toISOString() }],
  ]) {
    procs[index].say({
      type: 'extension_ui_request', method: 'notify',
      message: 'mousecrew-background:' + JSON.stringify({ type, task: value }),
    });
    await tick();
  }
}

function sayAssistantEnd(procs, usage, { text = 'an answer', stopReason = 'stop', provider = 'kimi-coding', model = 'k3', responseModel } = {}, index = 0) {
  procs[index].say({
    type: 'message_end',
    message: {
      role: 'assistant', stopReason, provider, model,
      ...(responseModel ? { responseModel } : {}),
      content: [{ type: 'text', text }],
      usage,
    },
  });
}

function settle(procs, index = 0) {
  procs[index].say({ type: 'agent_settled' });
}

// --- recording ---

test('pi: two assistant message_ends in one turn record two rows, every field matches', async (t) => {
  const { rt, procs, ledger } = makeRuntime(t);
  const work = rt.send('hello', { source: 'dm' });
  await tick();
  await handshake(procs);

  sayAssistantEnd(procs, {
    input: 1000, output: 50, cacheRead: 900, cacheWrite: 100,
    reasoning: 12, cost: { total: 0.0123 },
  }, { text: 'first answer' });
  await tick();
  sayAssistantEnd(procs, {
    input: 2000, output: 80, cacheRead: 1800, cacheWrite: 0,
    reasoning: 0, cost: { total: 0.0456 },
  }, { text: 'second answer', responseModel: 'k3-fast' });
  settle(procs);
  await work;

  const { groups } = ledger.summarize({ by: 'agent', to: Date.now() + 60_000 });
  assert.equal(groups.length, 1);
  assert.equal(groups[0].calls, 2, 'one row per model call');
  assert.equal(groups[0].input, 3000);
  assert.equal(groups[0].cacheRead, 2700);
  assert.equal(groups[0].cacheWrite, 100);
  assert.equal(groups[0].output, 130);
  assert.equal(groups[0].reasoning, 12);
  assert.ok(Math.abs(groups[0].listPriceUsd - 0.0579) < 1e-9, 'the list-price numbers sum');
  assert.equal(groups[0].withoutListPrice, 0);

  const rows = ledger.db.prepare('SELECT * FROM usage_rows ORDER BY id').all();
  assert.equal(rows[0].provider, 'kimi-coding');
  assert.equal(rows[0].model, 'k3');
  assert.equal(rows[1].model, 'k3-fast', 'responseModel wins, like pi’s own ledger');
  assert.ok(rows[0].turn_id, 'the row carries the turn it belongs to');
  assert.equal(rows[0].source, 'dm');
});

test('pi: a call that ended in an error still records its row', async (t) => {
  const { rt, procs, ledger } = makeRuntime(t);
  const work = rt.send('hello', { source: 'dm' });
  await tick();
  await handshake(procs);
  sayAssistantEnd(procs, { input: 500, output: 0, cost: { total: 0.005 } }, { stopReason: 'error', text: '' });
  settle(procs);
  await work.catch(() => {});

  const { groups } = ledger.summarize({ by: 'agent', to: Date.now() + 60_000 });
  assert.equal(groups[0].calls, 1, 'the errored call was spent too');
  assert.equal(groups[0].input, 500);
});

test('claude: one row per call, final counts from message_delta; a call without usage records none', async (t) => {
  const { rt, procs, ledger } = makeRuntime(t, {
    runner: 'claude', pi: undefined,
    claude: { command: 'fake', args: [], permissions: 'never' },
  });
  const work = rt.send('hello', { source: 'dm' });
  await tick();
  procs[0].say({ type: 'system', subtype: 'init', session_id: 'claude-sess' });
  await tick();
  // Real stream shape: message_start carries the counts known at the start of
  // the call (output still reads 1), assistant events repeat that snapshot, and
  // message_delta lands the final output count.
  const started = { input_tokens: 300, output_tokens: 1, cache_read_input_tokens: 250, cache_creation_input_tokens: 20 };
  procs[0].say({ type: 'stream_event', event: { type: 'message_start', message: { id: 'msg_a', model: 'claude-opus-4-1', usage: started } } });
  procs[0].say({ type: 'assistant', message: { id: 'msg_a', model: 'claude-opus-4-1', usage: started, content: [{ type: 'text', text: 'claude answer' }] } });
  procs[0].say({ type: 'stream_event', event: { type: 'message_delta', usage: { output_tokens: 40 } } });
  procs[0].say({ type: 'stream_event', event: { type: 'message_stop' } });
  procs[0].say({ type: 'stream_event', event: { type: 'message_start', message: { id: 'msg_b', model: 'claude-opus-4-1' } } });
  procs[0].say({ type: 'assistant', message: { id: 'msg_b', model: 'claude-opus-4-1', content: [{ type: 'text', text: 'no usage here' }] } });
  procs[0].say({ type: 'stream_event', event: { type: 'message_stop' } });
  procs[0].say({ type: 'result', subtype: 'success', is_error: false, result: 'claude answer' });
  await work;

  const rows = ledger.db.prepare('SELECT * FROM usage_rows').all();
  assert.equal(rows.length, 1, 'only the call with usage lands');
  assert.equal(rows[0].provider, 'claude');
  assert.equal(rows[0].model, 'claude-opus-4-1');
  assert.equal(rows[0].input_tokens, 300);
  assert.equal(rows[0].cache_read_tokens, 250);
  assert.equal(rows[0].cache_write_tokens, 20);
  assert.equal(rows[0].output_tokens, 40, 'the final output count comes from message_delta');
  assert.equal(rows[0].list_price_usd, null, 'claude rows carry no list-price figure');
});

test('claude: rows of a turn add up to the result usage, field by field', async (t) => {
  const { rt, procs, ledger } = makeRuntime(t, {
    runner: 'claude', pi: undefined,
    claude: { command: 'fake', args: [], permissions: 'never' },
  });
  const work = rt.send('hello', { source: 'dm' });
  await tick();
  procs[0].say({ type: 'system', subtype: 'init', session_id: 'claude-sess' });
  await tick();
  // The real-stream shape, two calls — the first split into two assistant
  // events (one per content block, same message.id, same usage snapshot).
  const startUsage = { input_tokens: 10, output_tokens: 1, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 };
  procs[0].say({ type: 'stream_event', event: { type: 'message_start', message: { id: 'msg_1', model: 'claude-sonnet-5-5', usage: startUsage } } });
  procs[0].say({ type: 'assistant', message: { id: 'msg_1', model: 'claude-sonnet-5-5', usage: startUsage, content: [{ type: 'text', text: 'Running it now.' }] } });
  procs[0].say({ type: 'assistant', message: { id: 'msg_1', model: 'claude-sonnet-5-5', usage: startUsage, content: [{ type: 'tool_use', id: 'toolu_1', name: 'Bash', input: { command: 'echo hi' } }] } });
  procs[0].say({ type: 'stream_event', event: { type: 'message_delta', usage: { output_tokens: 5 } } });
  procs[0].say({ type: 'stream_event', event: { type: 'message_stop' } });
  procs[0].say({ type: 'stream_event', event: { type: 'message_start', message: { id: 'msg_2', model: 'claude-sonnet-5-5', usage: startUsage } } });
  procs[0].say({ type: 'assistant', message: { id: 'msg_2', model: 'claude-sonnet-5-5', usage: startUsage, content: [{ type: 'text', text: 'done' }] } });
  procs[0].say({ type: 'stream_event', event: { type: 'message_delta', usage: { output_tokens: 5 } } });
  procs[0].say({ type: 'stream_event', event: { type: 'message_stop' } });
  const resultUsage = { input_tokens: 20, cache_read_input_tokens: 0, cache_creation_input_tokens: 0, output_tokens: 10 };
  procs[0].say({ type: 'result', subtype: 'success', is_error: false, result: 'done', usage: resultUsage });
  await work;

  const rows = ledger.db.prepare('SELECT * FROM usage_rows ORDER BY id').all();
  assert.equal(rows.length, 2, 'one row per call, not per assistant event');
  const sum = (key) => rows.reduce((acc, row) => acc + row[key], 0);
  assert.equal(sum('input_tokens'), resultUsage.input_tokens, 'inputs add up to the result usage');
  assert.equal(sum('cache_read_tokens'), resultUsage.cache_read_input_tokens, 'cache reads add up');
  assert.equal(sum('cache_write_tokens'), resultUsage.cache_creation_input_tokens, 'cache writes add up');
  assert.equal(sum('output_tokens'), resultUsage.output_tokens, 'outputs add up to the result usage');
  assert.equal(rows[0].output_tokens, 5, 'the split call keeps its final output count, counted once');
});

test('claude: a call cut off before message_delta records the counts known at message_start', async (t) => {
  const { rt, procs, ledger } = makeRuntime(t, {
    runner: 'claude', pi: undefined,
    claude: { command: 'fake', args: [], permissions: 'never' },
  });
  const work = rt.send('hello', { source: 'dm' });
  await tick();
  procs[0].say({ type: 'system', subtype: 'init', session_id: 'claude-sess' });
  await tick();
  const started = { input_tokens: 10, output_tokens: 1 };
  procs[0].say({ type: 'stream_event', event: { type: 'message_start', message: { id: 'msg_x', model: 'claude-opus-4-1', usage: started } } });
  procs[0].say({ type: 'assistant', message: { id: 'msg_x', model: 'claude-opus-4-1', usage: started, content: [{ type: 'text', text: 'half an answer' }] } });
  procs[0].say({ type: 'result', subtype: 'error_during_execution', is_error: true, result: 'interrupted', usage: { input_tokens: 10, output_tokens: 1 } });
  await work.catch(() => {});

  const rows = ledger.db.prepare('SELECT * FROM usage_rows').all();
  assert.equal(rows.length, 1, 'the interrupted call was spent too');
  assert.equal(rows[0].input_tokens, 10);
  assert.equal(rows[0].output_tokens, 1, 'no message_delta arrived, so the start-of-call count stands');
});

test('claude: a requested restart mid-call settles the pending row onto the interrupted turn', async (t) => {
  const { rt, procs, ledger } = makeRuntime(t, {
    runner: 'claude', pi: undefined,
    claude: { command: 'fake', args: [], permissions: 'never' },
  });
  const work = rt.send('hello', { source: 'dm' });
  await tick();
  procs[0].say({ type: 'system', subtype: 'init', session_id: 'claude-sess' });
  await tick();
  const started = { input_tokens: 10, output_tokens: 1, cache_read_input_tokens: 20, cache_creation_input_tokens: 3 };
  procs[0].say({ type: 'stream_event', event: { type: 'message_start', message: { id: 'msg_r', model: 'claude-opus-4-1', usage: started } } });
  procs[0].say({ type: 'assistant', message: { id: 'msg_r', model: 'claude-opus-4-1', usage: started, content: [{ type: 'text', text: 'half an answer' }] } });
  await tick();

  rt.restart();
  procs[0].closeNow(143, 'SIGTERM');
  await work.catch(() => {});

  const rows = ledger.db.prepare('SELECT * FROM usage_rows').all();
  assert.equal(rows.length, 1, 'the call the model already reported counts for is not lost with the process');
  assert.equal(rows[0].input_tokens, 10);
  assert.equal(rows[0].cache_read_tokens, 20);
  assert.equal(rows[0].cache_write_tokens, 3);
  assert.equal(rows[0].output_tokens, 1, 'no delta ever arrived — the start-of-call count stands');
  assert.ok(rows[0].turn_id, 'settled while the interrupted turn was still attributable');
  assert.equal(rows[0].source, 'dm');
});

test('claude: a process exit mid-call settles the pending row with the last merged counts', async (t) => {
  const { rt, procs, ledger } = makeRuntime(t, {
    runner: 'claude', pi: undefined,
    claude: { command: 'fake', args: [], permissions: 'never' },
  });
  const work = rt.send('hello', { source: 'dm' });
  await tick();
  procs[0].say({ type: 'system', subtype: 'init', session_id: 'claude-sess' });
  await tick();
  const started = { input_tokens: 10, output_tokens: 1 };
  procs[0].say({ type: 'stream_event', event: { type: 'message_start', message: { id: 'msg_e', model: 'claude-opus-4-1', usage: started } } });
  procs[0].say({ type: 'stream_event', event: { type: 'message_delta', usage: { output_tokens: 9 } } });
  await tick();

  procs[0].closeNow(1);

  const rows = ledger.db.prepare('SELECT * FROM usage_rows').all();
  assert.equal(rows.length, 1, 'an unexpected exit still settles the call');
  assert.equal(rows[0].output_tokens, 9, 'the merged delta survives the exit');
  assert.ok(rows[0].turn_id);
  assert.equal(rows[0].source, 'dm');
  rt.stop();
  await work.catch(() => {});
  assert.deepEqual(ledger.db.prepare('SELECT * FROM usage_rows').all(), rows);
});

test('claude: teardown settles once and never fabricates — finished calls stay single, silent turns stay empty', async (t) => {
  const { rt, procs, ledger } = makeRuntime(t, {
    runner: 'claude', pi: undefined,
    claude: { command: 'fake', args: [], permissions: 'never' },
  });
  const work = rt.send('hello', { source: 'dm' });
  await tick();
  procs[0].say({ type: 'system', subtype: 'init', session_id: 'claude-sess' });
  await tick();
  const started = { input_tokens: 10, output_tokens: 1 };
  // First call settles normally at message_stop.
  procs[0].say({ type: 'stream_event', event: { type: 'message_start', message: { id: 'msg_1', model: 'claude-opus-4-1', usage: started } } });
  procs[0].say({ type: 'stream_event', event: { type: 'message_delta', usage: { output_tokens: 5 } } });
  procs[0].say({ type: 'stream_event', event: { type: 'message_stop' } });
  // Second call is still open when the restart hits.
  procs[0].say({ type: 'stream_event', event: { type: 'message_start', message: { id: 'msg_2', model: 'claude-opus-4-1', usage: started } } });
  await tick();

  rt.restart();
  procs[0].closeNow(143, 'SIGTERM');

  const rows = ledger.db.prepare('SELECT * FROM usage_rows ORDER BY id').all();
  assert.equal(rows.length, 2, 'the settled call is not settled twice, the open one is settled once');
  assert.equal(rows[0].output_tokens, 5);
  assert.equal(rows[1].output_tokens, 1);
  rt.stop();
  await work.catch(() => {});
  assert.deepEqual(ledger.db.prepare('SELECT * FROM usage_rows ORDER BY id').all(), rows);

  const silent = makeRuntime(t, {
    runner: 'claude', pi: undefined,
    claude: { command: 'fake', args: [], permissions: 'never' },
  });
  const silentWork = silent.rt.send('hello', { source: 'dm' });
  await tick();
  silent.procs[0].say({ type: 'system', subtype: 'init', session_id: 'claude-sess-2' });
  await tick();
  silent.rt.restart();
  silent.procs[0].closeNow(143, 'SIGTERM');
  assert.equal(silent.ledger.db.prepare('SELECT * FROM usage_rows').all().length, 0,
    'a turn whose model never reported usage gets no fabricated row');
  silent.rt.stop();
  await silentWork.catch(() => {});
  assert.equal(silent.ledger.db.prepare('SELECT * FROM usage_rows').all().length, 0);
});

test('claude: the idle-timer recovery settles the pending row too', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1_000 });
  const { rt, procs, ledger } = makeRuntime(t, {
    runner: 'claude', pi: undefined,
    claude: { command: 'fake', args: [], permissions: 'never' },
    turnIdleMs: 1_000, turnHardMs: 120_000, idleTimeoutMs: 3_600_000,
  });
  const work = rt.send('hello', { source: 'dm' });
  await tick();
  procs[0].say({ type: 'system', subtype: 'init', session_id: 'claude-sess' });
  await tick();
  const started = { input_tokens: 10, output_tokens: 1, cache_read_input_tokens: 20, cache_creation_input_tokens: 3 };
  procs[0].say({ type: 'stream_event', event: { type: 'message_start', message: { id: 'msg_idle', model: 'claude-opus-4-1', usage: started } } });
  await tick();

  t.mock.timers.tick(1_001); // the real turn-idle timer fires the recovery path
  procs[0].closeNow(143, 'SIGTERM');
  await work.catch(() => {});

  const rows = ledger.db.prepare('SELECT * FROM usage_rows').all();
  assert.equal(rows.length, 1, 'the timeout recovery settles the call it cuts off');
  assert.equal(rows[0].input_tokens, 10);
  assert.equal(rows[0].cache_read_tokens, 20);
  assert.equal(rows[0].cache_write_tokens, 3);
  assert.equal(rows[0].output_tokens, 1);
  assert.ok(rows[0].turn_id, 'settled onto the turn the idle recovery ended');
  assert.equal(rows[0].source, 'dm');
});

test('claude: the hard-step-timer recovery settles the pending row too', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1_000 });
  const { rt, procs, ledger } = makeRuntime(t, {
    runner: 'claude', pi: undefined,
    claude: { command: 'fake', args: [], permissions: 'never' },
    turnIdleMs: 120_000, turnHardMs: 2_000, idleTimeoutMs: 3_600_000,
  });
  const work = rt.send('hello', { source: 'dm' });
  await tick();
  procs[0].say({ type: 'system', subtype: 'init', session_id: 'claude-sess' });
  await tick();
  const started = { input_tokens: 10, output_tokens: 1 };
  procs[0].say({ type: 'stream_event', event: { type: 'message_start', message: { id: 'msg_hard', model: 'claude-opus-4-1', usage: started } } });
  await tick();

  t.mock.timers.tick(2_001); // the real turn-hard timer fires the recovery path
  procs[0].closeNow(143, 'SIGTERM');
  await work.catch(() => {});

  const rows = ledger.db.prepare('SELECT * FROM usage_rows').all();
  assert.equal(rows.length, 1, 'the hard-timeout recovery settles the call it cuts off');
  assert.equal(rows[0].output_tokens, 1);
  assert.ok(rows[0].turn_id);
  assert.equal(rows[0].source, 'dm');
});

test('claude: subagent events never touch the main line’s row', async (t) => {
  const { rt, procs, ledger } = makeRuntime(t, {
    runner: 'claude', pi: undefined,
    claude: { command: 'fake', args: [], permissions: 'never' },
  });
  const work = rt.send('hello', { source: 'dm' });
  await tick();
  procs[0].say({ type: 'system', subtype: 'init', session_id: 'claude-sess' });
  await tick();
  const mainStart = { input_tokens: 10, output_tokens: 1 };
  procs[0].say({ type: 'stream_event', event: { type: 'message_start', message: { id: 'msg_main', model: 'claude-opus-4-1', usage: mainStart } } });
  procs[0].say({ type: 'assistant', message: { id: 'msg_main', model: 'claude-opus-4-1', usage: mainStart, content: [{ type: 'text', text: 'asking a subagent' }] } });
  // A subagent's call, if a future Claude Code ever streams one, arrives marked
  // with parent_tool_use_id — none of it may open, merge into, or settle the
  // main line's pending call.
  const subStart = { input_tokens: 100, output_tokens: 1 };
  procs[0].say({ type: 'stream_event', parent_tool_use_id: 'toolu_task1', event: { type: 'message_start', message: { id: 'msg_sub', model: 'claude-opus-4-1', usage: subStart } } });
  procs[0].say({ type: 'assistant', parent_tool_use_id: 'toolu_task1', message: { id: 'msg_sub', model: 'claude-opus-4-1', usage: subStart, content: [{ type: 'text', text: 'subagent answer' }] } });
  procs[0].say({ type: 'stream_event', parent_tool_use_id: 'toolu_task1', event: { type: 'message_delta', usage: { output_tokens: 50 } } });
  procs[0].say({ type: 'stream_event', parent_tool_use_id: 'toolu_task1', event: { type: 'message_stop' } });
  procs[0].say({ type: 'stream_event', event: { type: 'message_delta', usage: { output_tokens: 7 } } });
  procs[0].say({ type: 'stream_event', event: { type: 'message_stop' } });
  procs[0].say({ type: 'result', subtype: 'success', is_error: false, result: 'done', usage: { input_tokens: 10, output_tokens: 7 } });
  await work;

  const rows = ledger.db.prepare('SELECT * FROM usage_rows').all();
  assert.equal(rows.length, 1, 'only the main line lands');
  assert.equal(rows[0].input_tokens, 10);
  assert.equal(rows[0].output_tokens, 7, 'the subagent’s delta never merged into the main row');
});

test('a row never carries text: a unique word from the body and the tool args stays out of the table', async (t) => {
  const secret = 'usage-guard-word-never-stored';
  const { rt, procs, ledger } = makeRuntime(t);
  const work = rt.send(`hello ${secret}`, { source: 'dm' });
  await tick();
  await handshake(procs);
  procs[0].say({
    type: 'tool_execution_start', toolCallId: 'tool-1', toolName: 'read',
    args: { path: `/tmp/${secret}` },
  });
  await tick();
  procs[0].say({
    type: 'tool_execution_end', toolCallId: 'tool-1', toolName: 'read',
    result: { content: [{ type: 'text', text: `file about ${secret}` }] }, isError: false,
  });
  sayAssistantEnd(procs, { input: 10, output: 5, cost: { total: 0.001 } }, { text: `talking about ${secret}` });
  settle(procs);
  await work;

  const rows = ledger.db.prepare('SELECT * FROM usage_rows').all();
  assert.equal(rows.length, 1);
  for (const row of rows) {
    for (const value of Object.values(row)) {
      assert.ok(!String(value).includes(secret), `the secret stayed out of ${JSON.stringify(row)}`);
    }
  }
});

test('a group-called turn and a background follow-up each record their source', async (t) => {
  const { rt, procs, ledger } = makeRuntime(t);
  const groupWork = rt.send('a group message', { source: 'group' });
  await tick();
  await handshake(procs);
  sayAssistantEnd(procs, { input: 10, output: 5, cost: { total: 0.001 } }, { text: 'to the group' });
  settle(procs);
  await groupWork;

  await backgroundWakeTurn(procs);
  sayAssistantEnd(procs, { input: 20, output: 6, cost: { total: 0.002 } }, { text: 'background answer' });
  settle(procs);
  await tick();

  const rows = ledger.db.prepare('SELECT source FROM usage_rows ORDER BY id').all();
  assert.deepEqual(rows.map((row) => row.source), ['group', 'background']);
});

test('rows survive a restart of the backend (same data directory, new ledger)', async (t) => {
  const { rt, procs, ledger, dir } = makeRuntime(t);
  const work = rt.send('hello', { source: 'dm' });
  await tick();
  await handshake(procs);
  sayAssistantEnd(procs, { input: 42, output: 7, cost: { total: 0.01 } });
  settle(procs);
  await work;

  const again = new UsageLedger(open(path.join(dir, 'usage.db')).db);
  const { groups } = again.summarize({ by: 'agent' });
  assert.equal(groups[0].calls, 1, 'still there after reopening');
  assert.equal(groups[0].input, 42);
});

test('the default window covers the current millisecond; an explicit window stays right-open', (t) => {
  const FIXED = 1_700_000_000_000;
  t.mock.timers.enable({ apis: ['Date'], now: FIXED });
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mousecrew-usage-clock-'));
  const store = open(path.join(dir, 'usage.db'));
  t.after(() => { try { store.close(); } catch {} });
  const ledger = new UsageLedger(store.db);
  ledger.record({ agent: 'tester', provider: 'p', model: 'm', input: 1, output: 1 });

  // The row's ts and the query land on the same mocked millisecond: the
  // default "up to now" must still include the row just written.
  const def = ledger.summarize({ by: 'agent' });
  assert.equal(def.groups.length, 1, 'default window includes the current millisecond');
  assert.equal(def.groups[0].calls, 1);

  // An explicit window keeps its right-open edge: ts == to is outside.
  assert.equal(ledger.summarize({ by: 'agent', to: FIXED }).groups.length, 0,
    'explicit [from, to) excludes a row at exactly to');
  assert.equal(ledger.summarize({ by: 'agent', to: FIXED + 1 }).groups[0].calls, 1);
});

// --- the read-only door ---

async function makeRoute(t, seed) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mousecrew-usage-route-'));
  const store = open(path.join(dir, 'usage.db'));
  t.after(() => { try { store.close(); } catch {} });
  const ledger = new UsageLedger(store.db);
  for (const row of seed) ledger.record(row);
  const app = express();
  const gate = createRequireToken({ loadToken: () => 'test-token' });
  // Same wrapping server.js applies: the gate answers 401 itself, otherwise next().
  const requireToken = (req, res, next) => { if (gate(req, res, req.path)) next(); };
  app.use(createUsageRouter({ usageLedger: ledger, requireToken }));
  const server = http.createServer(app);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => {
    // fetch keep-alives would otherwise hold the listener open past the test.
    if (server.closeAllConnections) server.closeAllConnections();
    server.close(resolve);
  }));
  const base = `http://127.0.0.1:${server.address().port}`;
  const get = async (query, token = 'test-token') => {
    const res = await fetch(`${base}/api/usage${query}`, {
      headers: token ? { Authorization: `Bearer ${token}` } : {},
    });
    return { status: res.status, body: await res.json().catch(() => null) };
  };
  return { get, app };
}

test('the door sums by agent, by model, and by day; window boundaries are [from, to)', async (t) => {
  const now = Date.now();
  const iso = (ms) => new Date(ms).toISOString();
  const { get } = await makeRoute(t, [
    { ts: iso(now - 1000), agent: 'shu', provider: 'kimi-coding', model: 'k3', input: 100, output: 10, listPriceUsd: 0.01 },
    { ts: iso(now - 2000), agent: 'shu', provider: 'kimi-coding', model: 'k3', input: 200, output: 20, listPriceUsd: 0.02 },
    { ts: iso(now - 3000), agent: 'heng', provider: 'openai-codex', model: 'gpt-6', input: 500, output: 50 },
    { ts: iso(now - 10 * 24 * 3600 * 1000), agent: 'shu', model: 'k3', input: 999, output: 99 }, // outside the default 7 days
  ]);

  const byAgent = await get('');
  assert.equal(byAgent.status, 200);
  assert.equal(byAgent.body.by, 'agent');
  const shu = byAgent.body.groups.find((row) => row.key === 'shu');
  const heng = byAgent.body.groups.find((row) => row.key === 'heng');
  assert.equal(shu.calls, 2, 'the ten-days-old row is outside the default window');
  assert.equal(shu.input, 300);
  assert.equal(shu.listPriceUsd, 0.03);
  assert.equal(shu.withoutListPrice, 0);
  assert.equal(heng.calls, 1);
  assert.equal(heng.listPriceUsd, null, 'no figure to sum');
  assert.equal(heng.withoutListPrice, 1, 'and the reply says how many rows had none');

  const byModel = await get('?by=model');
  assert.deepEqual(byModel.body.groups.map((row) => row.key), ['gpt-6', 'k3']);

  const byDay = await get('?by=day');
  assert.equal(byDay.body.groups.length, 1, 'both in-window rows share one UTC day');

  const wide = await get(`?by=agent&from=${encodeURIComponent(iso(now - 30 * 24 * 3600 * 1000))}`);
  assert.equal(wide.body.groups.find((row) => row.key === 'shu').calls, 3, 'a wider from reaches the old row');

  const narrow = await get(`?from=${encodeURIComponent(iso(now - 1500))}&to=${encodeURIComponent(iso(now))}`);
  assert.equal(narrow.body.groups.find((row) => row.key === 'shu').calls, 1, '[from, to): the -2s row is out, the -1s row is in');

  const badBy = await get('?by=turn');
  assert.equal(badBy.status, 400);
  const badRange = await get(`?from=${encodeURIComponent(iso(now))}&to=${encodeURIComponent(iso(now - 1000))}`);
  assert.equal(badRange.status, 400);
  const noToken = await get('', null);
  assert.equal(noToken.status, 401);
});

test('parameterless HTTP usage retains the 3fe7514 sample with only agent providers added', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.parse('2026-10-15T12:00:00.000Z') });
  const { get } = await makeRoute(t, [
    { ts: '2026-10-15T11:00:00.000Z', agent: 'a', provider: 'openai-codex', model: 'm', input: 100, cacheWrite: 5, cacheRead: 50, output: 20, reasoning: 2, listPriceUsd: 0.5, billing: 'subscription' },
    { ts: '2026-10-15T10:00:00.000Z', agent: 'a', provider: 'kimi-coding', model: 'n', input: 30, output: 5, billing: 'metered' },
    { ts: '2026-10-14T10:00:00.000Z', agent: 'b', provider: 'claude', model: 'm', input: 7, cacheRead: 8, output: 3 },
    { ts: '2026-10-01T10:00:00.000Z', agent: 'a', input: 999 },
  ]);
  const sample = {
    from: '2026-10-08T12:00:00.001Z', to: '2026-10-15T12:00:00.001Z', by: 'agent',
    groups: [
      { key: 'a', calls: 2, input: 130, cacheRead: 50, cacheWrite: 5, output: 25, reasoning: 2, listPriceUsd: 0.5, withoutListPrice: 1 },
      { key: 'b', calls: 1, input: 7, cacheRead: 8, cacheWrite: 0, output: 3, reasoning: 0, listPriceUsd: null, withoutListPrice: 1 },
    ],
  };
  const response = await get('');
  assert.equal(response.status, 200);
  assert.deepStrictEqual(response.body, { ...sample, groups: sample.groups.map((row, i) => ({ ...row, providers: i === 0 ? ['kimi-coding', 'openai-codex'] : ['claude'] })) });
});

// --- billing ---

test('pi: one auth check at process start pins OpenAI oauth rows as subscription', async (t) => {
  for (const provider of ['openai', 'openai-codex']) {
    const { rt, procs, authChecks, ledger } = makeRuntime(t, {
      pi: { provider, model: 'm', sessionDir: '/tmp/s', extensions: [], args: [] },
      __authCheck: { status: 'ready', provider, authType: 'oauth' },
    });
    const work = rt.send('hello', { source: 'dm', caller: 'dm' });
    await tick();
    await handshake(procs);
    sayAssistantEnd(procs, { input: 10, output: 5, cost: { total: 0.001 } });
    settle(procs);
    await work;

    assert.equal(authChecks.length, 1, `asked pi exactly once for ${provider}`);
    assert.ok(authChecks[0].args.includes('--no-refresh'), 'never refreshes her credentials');
    assert.ok(!authChecks[0].args.includes('--credentials'), 'never asks for the credential itself');
    const rows = ledger.db.prepare('SELECT billing FROM usage_rows').all();
    assert.deepEqual(rows.map((r) => r.billing), ['subscription'], provider);
  }
});

test('pi: api_key reads metered; kimi-coding reads subscription even with an api_key', async (t) => {
  for (const [provider, expected] of [['openai', 'metered'], ['deepseek', 'metered'], ['kimi-coding', 'subscription']]) {
    const { rt, procs, ledger } = makeRuntime(t, {
      pi: { provider, model: 'm', sessionDir: '/tmp/s', extensions: [], args: [] },
      __authCheck: { status: 'ready', provider, authType: 'api_key' },
    });
    const work = rt.send('hello', { source: 'dm', caller: 'dm' });
    await tick();
    await handshake(procs);
    sayAssistantEnd(procs, { input: 10, output: 5, cost: { total: 0.001 } });
    settle(procs);
    await work;
    const rows = ledger.db.prepare('SELECT billing FROM usage_rows').all();
    assert.deepEqual(rows.map((r) => r.billing), [expected], provider);
  }
});

test('pi: an unanswered auth check leaves billing unknown — never guessed', async (t) => {
  const { rt, procs, ledger } = makeRuntime(t, { __authCheck: null });
  const work = rt.send('hello', { source: 'dm', caller: 'dm' });
  await tick();
  await handshake(procs);
  sayAssistantEnd(procs, { input: 10, output: 5, cost: { total: 0.001 } });
  settle(procs);
  await work;
  const rows = ledger.db.prepare('SELECT billing FROM usage_rows').all();
  assert.deepEqual(rows.map((r) => r.billing), ['unknown']);
});

// The probe belongs to the process it was spawned for. Regression: the old
// process's probe answers only AFTER the replacement already settled metered —
// it must not rewrite the new process's billing.
test('pi: a late auth answer from the old process never rewrites the new process’s billing (restart)', async (t) => {
  const { rt, procs, authChecks, ledger } = makeRuntime(t, {
    pi: { provider: 'openai-codex', model: 'm', sessionDir: '/tmp/s', extensions: [], args: [] },
    __authCheck: 'manual',
  });
  const first = rt.send('hello', { source: 'dm', caller: 'dm' });
  await tick();
  await handshake(procs, 0);
  sayAssistantEnd(procs, { input: 10, output: 5 }, undefined, 0);
  settle(procs, 0);
  await first;
  assert.equal(authChecks.length, 1, 'process A probed once');

  rt.restart();
  procs[0].closeNow(143, 'SIGTERM');
  for (let i = 0; i < 20 && procs.length < 2; i++) await tick();
  assert.equal(procs.length, 2, 'the old close started the replacement');
  assert.equal(authChecks.length, 2, 'the new process asked pi again');
  await handshake(procs, 1);

  // The NEW process's probe answers first: api_key ⇒ metered.
  authChecks[1].proc.say({ status: 'ready', provider: 'openai-codex', authType: 'api_key' });
  authChecks[1].proc.emit('close', 0, null);
  await tick();
  // Only now does the OLD process's probe come back: oauth would say subscription.
  authChecks[0].proc.say({ status: 'ready', provider: 'openai-codex', authType: 'oauth' });
  authChecks[0].proc.emit('close', 0, null);
  await tick();

  const second = rt.send('again', { source: 'dm', caller: 'dm' });
  await tick();
  sayAssistantEnd(procs, { input: 10, output: 5 }, undefined, 1);
  settle(procs, 1);
  await second;
  const rows = ledger.db.prepare('SELECT billing FROM usage_rows ORDER BY id').all();
  assert.deepEqual(rows.map((r) => r.billing), ['unknown', 'metered'],
    'the late answer belongs to the old process — the new one stays metered');
});

test('pi: a probe answered after stop never rewrites the next process’s billing', async (t) => {
  const { rt, procs, authChecks, ledger } = makeRuntime(t, {
    pi: { provider: 'openai-codex', model: 'm', sessionDir: '/tmp/s', extensions: [], args: [] },
    __authCheck: 'manual',
  });
  const first = rt.send('hello', { source: 'dm', caller: 'dm' });
  await tick();
  await handshake(procs, 0);
  sayAssistantEnd(procs, { input: 10, output: 5 }, undefined, 0);
  settle(procs, 0);
  await first;
  assert.equal(authChecks.length, 1);

  rt.stop();
  await tick();

  const second = rt.send('again', { source: 'dm', caller: 'dm' });
  for (let i = 0; i < 20 && procs.length < 2; i++) await tick();
  assert.equal(procs.length, 2, 'the wake after stop started a new process');
  assert.equal(authChecks.length, 2, 'the new process asked pi again');
  await handshake(procs, 1);

  authChecks[1].proc.say({ status: 'ready', provider: 'openai-codex', authType: 'api_key' });
  authChecks[1].proc.emit('close', 0, null);
  await tick();
  authChecks[0].proc.say({ status: 'ready', provider: 'openai-codex', authType: 'oauth' });
  authChecks[0].proc.emit('close', 0, null);
  await tick();

  sayAssistantEnd(procs, { input: 10, output: 5 }, undefined, 1);
  settle(procs, 1);
  await second;
  const rows = ledger.db.prepare('SELECT billing FROM usage_rows ORDER BY id').all();
  assert.deepEqual(rows.map((r) => r.billing), ['unknown', 'metered'],
    'the probe answered after stop belongs to the stood-down process');
});

test('claude: billing is read off the init event’s apiKeySource', async (t) => {
  for (const [apiKeySource, expected] of [['none', 'unknown'], ['ANTHROPIC_API_KEY', 'metered'], [undefined, 'unknown']]) {
    const { rt, procs, ledger } = makeRuntime(t, {
      runner: 'claude', pi: undefined,
      claude: { command: 'fake', args: [], permissions: 'never' },
    });
    const work = rt.send('hello', { source: 'dm', caller: 'dm' });
    await tick();
    procs[0].say({
      type: 'system', subtype: 'init', session_id: 'claude-sess',
      ...(apiKeySource !== undefined ? { apiKeySource } : {}),
    });
    await tick();
    const started = { input_tokens: 10, output_tokens: 1 };
    procs[0].say({ type: 'stream_event', event: { type: 'message_start', message: { id: 'msg_a', model: 'claude-opus-4-1', usage: started } } });
    procs[0].say({ type: 'stream_event', event: { type: 'message_delta', usage: { output_tokens: 4 } } });
    procs[0].say({ type: 'stream_event', event: { type: 'message_stop' } });
    procs[0].say({ type: 'result', subtype: 'success', is_error: false, result: 'answer' });
    await work;
    const rows = ledger.db.prepare('SELECT billing FROM usage_rows').all();
    assert.deepEqual(rows.map((r) => r.billing), [expected], String(apiKeySource));
  }
});

function claudeInitializeId(proc) {
  const rows = proc.written.join('').split('\n').filter(Boolean).map((row) => JSON.parse(row));
  return rows.find((row) => row.type === 'control_request' && row.request && row.request.subtype === 'initialize').request_id;
}

function claudeAccountReply(requestId, account) {
  return { type: 'control_response', response: { subtype: 'success', request_id: requestId, response: { commands: [], account } } };
}

let claudeMessages = 0;
async function claudeTurn(rt, procs, index, { reply = () => null, apiKeySource = 'none' } = {}) {
  const work = rt.send('hello', { source: 'dm', caller: 'dm' });
  await tick();
  const proc = procs[index];
  const event = reply(claudeInitializeId(proc));
  if (event) proc.say(event);
  proc.say({ type: 'system', subtype: 'init', session_id: 'claude-sess', apiKeySource });
  await tick();
  proc.say({ type: 'stream_event', event: { type: 'message_start', message: { id: `msg_${++claudeMessages}`, model: 'claude-opus-4-1', usage: { input_tokens: 10, output_tokens: 1 } } } });
  proc.say({ type: 'stream_event', event: { type: 'message_stop' } });
  proc.say({ type: 'result', subtype: 'success', is_error: false, result: 'answer' });
  await work;
}

const claudeWindow = { runner: 'claude', pi: undefined, claude: { command: 'fake', args: [], permissions: 'never' } };

test('claude: the initialize reply names the plan — a subscription login is billed as subscription', async (t) => {
  const cases = [
    ['claude.ai login', (id) => claudeAccountReply(id, { email: 'x', subscriptionType: 'Claude Ultra', apiProvider: 'firstParty' }), 'none', 'subscription'],
    ['ANTHROPIC_AUTH_TOKEN', (id) => claudeAccountReply(id, { tokenSource: 'ANTHROPIC_AUTH_TOKEN', apiProvider: 'firstParty' }), 'none', 'unknown'],
    ['ANTHROPIC_API_KEY over a stored login', (id) => claudeAccountReply(id, { tokenSource: 'claude.ai', apiKeySource: 'ANTHROPIC_API_KEY' }), 'ANTHROPIC_API_KEY', 'metered'],
    ['a key in play even with a plan', (id) => claudeAccountReply(id, { subscriptionType: 'Claude Max' }), 'ANTHROPIC_API_KEY', 'metered'],
    ['a reply for another request', () => claudeAccountReply('someone-else', { subscriptionType: 'Claude Ultra' }), 'none', 'unknown'],
    ['an error reply', (id) => ({ type: 'control_response', response: { subtype: 'error', request_id: id, error: 'nope' } }), 'none', 'unknown'],
    ['no reply', () => null, 'none', 'unknown'],
  ];
  for (const [label, reply, apiKeySource, expected] of cases) {
    const { rt, procs, ledger } = makeRuntime(t, claudeWindow);
    await claudeTurn(rt, procs, 0, { reply, apiKeySource });
    const rows = ledger.db.prepare('SELECT billing FROM usage_rows').all();
    assert.deepEqual(rows.map((r) => r.billing), [expected], label);
  }
});

test('claude: a new process forgets the old plan; only its own initialize reply counts', async (t) => {
  const { rt, procs, ledger } = makeRuntime(t, claudeWindow);
  await claudeTurn(rt, procs, 0, { reply: (id) => claudeAccountReply(id, { subscriptionType: 'Claude Ultra' }) });
  const first = claudeInitializeId(procs[0]);
  procs[0].closeNow(0);
  await tick();
  await claudeTurn(rt, procs, 1);
  assert.equal(procs.length, 2, 'the second turn started a new process');
  assert.notEqual(claudeInitializeId(procs[1]), first);
  await claudeTurn(rt, procs, 1, { reply: () => claudeAccountReply(first, { subscriptionType: 'Claude Ultra' }) });
  await claudeTurn(rt, procs, 1, { reply: (id) => claudeAccountReply(id, { subscriptionType: 'Claude Max' }) });
  await claudeTurn(rt, procs, 1, { reply: () => claudeAccountReply('someone-else', { tokenSource: 'ANTHROPIC_AUTH_TOKEN' }) });
  const rows = ledger.db.prepare('SELECT billing FROM usage_rows ORDER BY id').all();
  assert.deepEqual(rows.map((r) => r.billing), ['subscription', 'unknown', 'unknown', 'subscription', 'subscription']);
});

test('the caller rides from send opts into the row; source keeps its old values', async (t) => {
  const { rt, procs, ledger } = makeRuntime(t);
  const done = [];
  rt.on('done', event => done.push(event));
  const work = rt.send('hello', { source: 'dm', caller: 'dm:telegram' });
  await tick();
  await handshake(procs);
  sayAssistantEnd(procs, { input: 10, output: 5, cost: { total: 0.001 } });
  settle(procs);
  await work;
  const rows = ledger.db.prepare('SELECT source, caller FROM usage_rows').all();
  assert.deepEqual(rows, [{ source: 'dm', caller: 'dm:telegram' }], 'caller is recorded and source is untouched');
  assert.equal(done[0].caller, 'dm:telegram', 'the persistence listener receives the same caller');
});

test('a background self-wake turn records caller self-wake (source stays background)', async (t) => {
  const { rt, procs, ledger } = makeRuntime(t);
  const done = [];
  rt.on('done', event => done.push(event));
  const work = rt.send('hello', { source: 'dm', caller: 'dm' });
  await tick();
  await handshake(procs);
  sayAssistantEnd(procs, { input: 10, output: 5, cost: { total: 0.001 } });
  settle(procs);
  await work;

  await backgroundWakeTurn(procs);
  sayAssistantEnd(procs, { input: 20, output: 6, cost: { total: 0.002 } }, { text: 'background answer' });
  settle(procs);
  await tick();

  const rows = ledger.db.prepare('SELECT source, caller FROM usage_rows ORDER BY id').all();
  assert.deepEqual(rows, [
    { source: 'dm', caller: 'dm' },
    { source: 'background', caller: 'self-wake' },
  ]);
  assert.deepEqual(done.map(event => event.caller), ['dm', 'self-wake']);
});

// --- the per-call door (GET /api/usage/rows) ---

test('rows door: newest first, cursor pages neither skip nor repeat same-millisecond rows', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mousecrew-usage-rows-'));
  cleanupDirs.push(dir);
  const store = open(path.join(dir, 'usage.db'));
  t.after(() => { try { store.close(); } catch {} });
  const ledger = new UsageLedger(store.db);
  const sameMs = new Date('2026-10-14T12:00:00.000Z').toISOString();
  // 数据时刻写死，查询范围也由测试自己定——不走「默认最近七天」，不然跨出窗口那天测试自己红
  const dayRange = { from: Date.parse('2026-10-14T00:00:00Z'), to: Date.parse('2026-10-15T00:00:00Z') };
  // Five rows inside one millisecond — the same-ms edge the ledger met before.
  for (let i = 0; i < 5; i += 1) {
    ledger.record({
      ts: sameMs, agent: 'tester', provider: 'p', model: 'm',
      input: i + 1, output: 1, listPriceUsd: 0.001, billing: i % 2 ? 'metered' : 'subscription', caller: 'dm',
    });
  }
  const seen = new Set();
  let cursor;
  let pages = 0;
  do {
    const page = ledger.listRows({
      ...dayRange,
      limit: 2, ...(cursor ? { cursor } : {}),
    });
    pages += 1;
    for (const row of page.rows) {
      assert.ok(!seen.has(row.input), `row repeated across pages: ${JSON.stringify(row)}`);
      seen.add(row.input);
    }
    cursor = page.nextCursor;
  } while (cursor);
  assert.equal(seen.size, 5, 'every same-ms row appears exactly once');
  assert.equal(pages, 3, 'limit 2 over 5 rows takes three pages');

  // Newest first.
  const first = ledger.listRows({ ...dayRange, limit: 1 });
  assert.equal(first.rows[0].input, 5, 'newest row first');
  // Filters: billing and agent.
  const subOnly = ledger.listRows({ ...dayRange, billing: 'subscription', limit: 50 });
  assert.deepEqual(subOnly.rows.map((r) => r.input), [5, 3, 1]);
  const meteredOnly = ledger.listRows({ ...dayRange, billing: 'metered', limit: 50 });
  assert.deepEqual(meteredOnly.rows.map((r) => r.input), [4, 2]);
  const nobody = ledger.listRows({ ...dayRange, agent: 'someone-else', limit: 50 });
  assert.equal(nobody.rows.length, 0);
  // Rows carry billing/caller; older rows without them read unknown / null.
  ledger.record({ ts: sameMs, agent: 'oldie', provider: 'p', model: 'm', input: 99 });
  const withOld = ledger.listRows({ ...dayRange, agent: 'oldie', limit: 50 });
  assert.equal(withOld.rows[0].billing, 'unknown');
  assert.equal(withOld.rows[0].caller, null);
});

test('rows door over HTTP: token required, bad params answered 400, page shape exact', async (t) => {
  const sameMs = new Date().toISOString();
  const seed = [0, 1, 2].map((i) => ({
    ts: sameMs, agent: 'tester', provider: 'p', model: 'm',
    input: i + 1, output: 1, billing: 'metered', caller: 'dm',
  }));
  const { get } = await makeRoute(t, seed);
  const ok = await get('/rows?limit=2');
  assert.equal(ok.status, 200);
  assert.equal(ok.body.rows.length, 2);
  assert.ok(ok.body.nextCursor, 'a next page exists');
  assert.deepEqual(Object.keys(ok.body.rows[0]).sort(), [
    'agent', 'billing', 'cacheRead', 'cacheWrite', 'caller', 'input',
    'listPriceUsd', 'model', 'output', 'provider', 'reasoning', 'ts',
  ].sort(), 'a row is exactly the contract’s fields');
  const next = await get(`/rows?limit=2&cursor=${ok.body.nextCursor}`);
  assert.equal(next.body.rows.length, 1);
  assert.equal(next.body.nextCursor, null, 'last page ends the cursor');

  assert.equal((await get('/rows', null)).status, 401, 'token required');
  assert.equal((await get('/rows?cursor=abc')).status, 400);
  assert.equal((await get('/rows?limit=201')).status, 400);
  assert.equal((await get('/rows?limit=0')).status, 400);
  assert.equal((await get('/rows?billing=friendly')).status, 400);
  const badRange = await get(`/rows?from=${encodeURIComponent(sameMs)}&to=${encodeURIComponent(new Date(Date.parse(sameMs) - 1000).toISOString())}`);
  assert.equal(badRange.status, 400);
});

// --- summary by billing ---

test('the summary splits by billing; by agent says which providers each agent used', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mousecrew-usage-sum-'));
  cleanupDirs.push(dir);
  const store = open(path.join(dir, 'usage.db'));
  t.after(() => { try { store.close(); } catch {} });
  const ledger = new UsageLedger(store.db);
  const ts = new Date().toISOString();
  ledger.record({ ts, agent: 'a', provider: 'openai-codex', model: 'm', input: 10, output: 1, listPriceUsd: 0.01, billing: 'subscription' });
  ledger.record({ ts, agent: 'a', provider: 'deepseek', model: 'm', input: 20, output: 2, listPriceUsd: 0.02, billing: 'metered' });
  ledger.record({ ts, agent: 'b', provider: 'kimi-coding', model: 'm', input: 40, output: 4, listPriceUsd: 0.04, billing: 'subscription' });

  const sub = ledger.summarize({ by: 'agent', billing: 'subscription' });
  assert.equal(sub.groups.length, 2);
  assert.equal(sub.groups.find((g) => g.key === 'a').input, 10);
  assert.equal(sub.groups.find((g) => g.key === 'b').input, 40);
  assert.equal(sub.billing, 'subscription');
  const metered = ledger.summarize({ by: 'agent', billing: 'metered' });
  assert.deepEqual(metered.groups.map((g) => g.key), ['a']);
  assert.equal(metered.groups[0].input, 20);

  const all = ledger.summarize({ by: 'agent' });
  const a = all.groups.find((g) => g.key === 'a');
  assert.deepEqual(a.providers, ['deepseek', 'openai-codex'], 'agent a used both providers');
  assert.equal(a.input, 30, 'no billing filter sums everything, as before');
  assert.equal(all.billing, undefined, 'no billing key without the parameter');
});

test('a summary call without the new parameters answers exactly what it answered before', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mousecrew-usage-old-'));
  cleanupDirs.push(dir);
  const store = open(path.join(dir, 'usage.db'));
  t.after(() => { try { store.close(); } catch {} });
  const ledger = new UsageLedger(store.db);
  ledger.record({ ts: new Date().toISOString(), agent: 'a', provider: 'p', model: 'm', input: 10, output: 1, listPriceUsd: 0.01 });
  const got = ledger.summarize({ by: 'day' });
  // Sample from before this change: the answer was exactly these fields with these values.
  const sample = {
    by: 'day',
    groups: [{
      calls: 1, input: 10, cacheRead: 0, cacheWrite: 0, output: 1, reasoning: 0,
      listPriceUsd: 0.01, withoutListPrice: 0,
    }],
  };
  assert.equal(got.by, sample.by);
  assert.equal(got.groups.length, 1);
  for (const [key, value] of Object.entries(sample.groups[0])) {
    assert.deepEqual(got.groups[0][key], value, `groups[0].${key} matches the old answer`);
  }
  assert.ok(Array.isArray(got.groups[0].providers) === false || got.by === 'agent', 'providers only rides on by=agent');
  assert.equal(got.groups[0].providers, undefined, 'by=day carries no providers field');
});

// --- migration ---

test('an older database gains the columns; its old rows read unknown / no caller, triggers intact', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mousecrew-usage-mig-'));
  cleanupDirs.push(dir);
  const file = path.join(dir, 'old.db');
  const { DatabaseSync } = require('node:sqlite');
  const raw = new DatabaseSync(file);
  raw.exec(`
    CREATE TABLE usage_rows (
      id INTEGER PRIMARY KEY, ts TEXT NOT NULL, agent TEXT NOT NULL, provider TEXT, model TEXT,
      input_tokens INTEGER, cache_read_tokens INTEGER, cache_write_tokens INTEGER,
      output_tokens INTEGER, reasoning_tokens INTEGER, list_price_usd REAL,
      turn_id TEXT, source TEXT
    );
    CREATE TRIGGER usage_rows_no_update BEFORE UPDATE ON usage_rows
      BEGIN SELECT RAISE(ABORT, 'usage_rows is append-only'); END;
    CREATE TRIGGER usage_rows_no_delete BEFORE DELETE ON usage_rows
      BEGIN SELECT RAISE(ABORT, 'usage_rows is append-only'); END;
    INSERT INTO usage_rows (ts, agent, provider, model, input_tokens, output_tokens, list_price_usd, source)
      VALUES ('2026-10-13T00:00:00.000Z', 'oldie', 'p', 'm', 7, 1, 0.007, 'dm');
  `);
  raw.close();

  const store = open(file);
  t.after(() => { try { store.close(); } catch {} });
  const cols = store.db.prepare("PRAGMA table_info(usage_rows)").all().map((c) => c.name);
  assert.ok(cols.includes('billing') && cols.includes('caller'), 'columns added');
  const old = store.db.prepare('SELECT billing, caller FROM usage_rows').all();
  assert.deepEqual(old, [{ billing: null, caller: null }], 'old rows keep NULL, read side translates');
  assert.throws(
    () => store.db.prepare("UPDATE usage_rows SET billing = 'metered'").run(),
    /append-only/,
    'the append-only trigger still guards the table',
  );
  const ledger = new UsageLedger(store.db);
  // 查询范围由测试自己定（盖住写死的那一行），不走「默认最近七天」
  const listed = ledger.listRows({ from: Date.parse('2026-10-12T00:00:00Z'), to: Date.parse('2026-10-14T00:00:00Z'), limit: 10 });
  assert.equal(listed.rows[0].billing, 'unknown', 'an old row reads unknown, not a guess');
  assert.equal(listed.rows[0].caller, null);
});

// --- the live-balance door ---

async function makeBalanceRoute(t, providerBalance) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mousecrew-usage-balance-'));
  const store = open(path.join(dir, 'usage.db'));
  t.after(() => { try { store.close(); } catch {} });
  const ledger = new UsageLedger(store.db);
  const app = express();
  const gate = createRequireToken({ loadToken: () => 'test-token' });
  const requireToken = (req, res, next) => { if (gate(req, res, req.path)) next(); };
  app.use(createUsageRouter({ usageLedger: ledger, requireToken, providerBalance }));
  const server = http.createServer(app);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => {
    if (server.closeAllConnections) server.closeAllConnections();
    server.close(resolve);
  }));
  const base = `http://127.0.0.1:${server.address().port}`;
  return (token = 'test-token', query = '') => fetch(`${base}/api/usage/balances${query}`, {
    headers: token ? { Authorization: `Bearer ${token}` } : {},
  }).then(async (res) => ({ status: res.status, body: await res.json().catch(() => null) }));
}

test('balances door answers the service rows behind the same token gate', async (t) => {
  const sample = { providers: [
    { providerId: 'deepseek', name: 'DeepSeek', status: 'found', metrics: [{ id: 'total', label: 'Total', value: '3.19', unit: 'currency', currency: 'CNY' }], capturedAt: 1, expiresAt: 2 },
    { providerId: 'kimi-coding', name: 'Kimi', status: 'unsupported' },
  ] };
  const get = await makeBalanceRoute(t, { balances: async () => sample });
  const denied = await get(null);
  assert.strictEqual(denied.status, 401, 'the gate still guards the door');
  const answer = await get();
  assert.strictEqual(answer.status, 200);
  assert.deepStrictEqual(answer.body, sample);
});

test('balances door passes fresh only for the literal single value 1', async (t) => {
  const calls = [];
  const get = await makeBalanceRoute(t, {
    balances: async (options) => {
      calls.push(options);
      return { providers: [] };
    },
  });
  for (const query of ['?fresh=1', '', '?fresh=0', '?fresh=true', '?fresh=1&fresh=1']) {
    assert.strictEqual((await get(undefined, query)).status, 200);
  }
  assert.deepStrictEqual(calls, [
    { fresh: true },
    undefined,
    undefined,
    undefined,
    undefined,
  ]);
});

test('balances door stays 200 when the service throws or is absent', async (t) => {
  const broken = await makeBalanceRoute(t, { balances: async () => { throw new Error('bang'); } });
  assert.deepStrictEqual(await broken(), { status: 200, body: { providers: [] } });
});
