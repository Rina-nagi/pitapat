require('./clean-caller-env');
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { EventEmitter } = require('node:events');
const { createFakeProcess: fakeProcess } = require('./fixtures/pi-fixture');
const { spawnSync } = require('node:child_process');
const washSession = require('../src/lib/session-wash');
const { AgentManager } = require('../src/lib/agent-manager');
const { normalizeAgent } = require('../src/config');
const { AgentRuntime } = require('../src/lib/agent-runtime');

// pi 1.4 answers a prompt ('started') before the run it starts.
function piStarts(proc) {
  const prompt = proc.written.join('').split('\n').filter(Boolean).map(line => JSON.parse(line))
    .filter(row => row.type === 'prompt').at(-1);
  proc.say({ type: 'response', command: 'prompt', id: prompt.id, success: true, data: { disposition: 'started' } });
  proc.say({ type: 'agent_start' });
}

const STARTED_AT = Date.parse('2026-10-01T01:02:03.000Z');
const WORK_HANDOFF = '这是测试窗\n\n## 正在做\n继续\n\n## 不属于哪件事的话\n无\n\n## 手上还有\n无\n\n## 想到但没深入的\n无';

const flush = () => new Promise(resolve => setImmediate(resolve));

test('quota isolation fails the process even when the caller catches the error', () => {
  const child = spawnSync(process.execPath, [
    '--require', require.resolve('./clean-caller-env'),
    '-e', `
      const { kimiQuota } = require(${JSON.stringify(require.resolve('../src/lib/kimi-quota'))});
      let credentialCalls = 0;
      let requestCalls = 0;
      kimiQuota.run = (_command, _args, _options, callback) => {
        credentialCalls++;
        callback(null, JSON.stringify({ status: 'ready', credentials: 'fake-guard-credential' }));
      };
      kimiQuota.request = async () => {
        requestCalls++;
        return { ok: true, json: async () => ({ usages: {} }) };
      };
      Promise.resolve().then(() => kimiQuota.get('pi')).catch(() => {}).then(() => {
        console.log(JSON.stringify({ credentialCalls, requestCalls }));
      });
    `,
  ], { encoding: 'utf8', timeout: 5000 });
  assert.ifError(child.error);
  assert.equal(child.status, 1, 'caught quota access must still fail the test process');
  assert.match(child.stderr, /default Kimi quota source used; inject a fake deps\.kimiQuota/);
  assert.deepEqual(JSON.parse(child.stdout), { credentialCalls: 0, requestCalls: 0 });
});

test('automatic timeout cancels only the wash turn, keeps the original IDs and queued human message', async t => {
  const { procs, runtime, manager } = automaticHarness(t);
  const first = runtime.send('first', { source: 'dm' });
  procs[0].say({ type: 'system', subtype: 'init', session_id: 'timeout-original' });
  await flush();
  procs[0].say({ type: 'result', result: 'done', session_id: 'timeout-original' });
  await first;
  closeLater(procs[0]);
  const local = runtime.localSessionId;
  const events = [];
  const wash = washSession(manager, 'auto', { auto: true, timeoutMs: 15, onProgress: e => events.push(e) });
  await flush();
  const next = runtime.send('human queued during wash', { source: 'dm', caller: 'dm' });
  next.catch(() => {});
  assert.equal((await wash).status, 'skipped');
  assert.equal(runtime.sessionId, 'timeout-original');
  assert.equal(runtime.localSessionId, local);
  assert.deepEqual(runtime.queue.map(j => j.message), ['human queued during wash']);
  assert.deepEqual(events.map(e => e.phase), ['start', 'skipped']);
  assert.equal(runtime._restartTimer, null, 'a cancelled wash turn is not a crash: no error-restart timer');
  assert.equal(procs.length, 1, 'the replacement waits for the old process to close');
  await flush();
  procs[1].say({ type: 'system', subtype: 'init', session_id: 'timeout-original' });
  await flush();
  assert.equal(runtime.currentJob.message, 'human queued during wash');
  procs[1].say({ type: 'result', result: 'retained', session_id: 'timeout-original' });
  assert.equal((await next).text, 'retained');
});

test('manual fallback that changes session records a queued rotate as verified', async t => {
  const { procs, runtime, manager } = automaticHarness(t);
  const first = runtime.send('first', { source: 'dm' });
  procs[0].say({ type: 'system', subtype: 'init', session_id: 'fallback-original' });
  procs[0].say({ type: 'result', result: 'done', session_id: 'fallback-original' });
  await first;
  const from = runtime.sessionId;

  const wash = washSession(manager, 'auto', { onProgress: () => {}, timeoutMs: 1000 });
  await flush();
  assert.deepEqual(runtime.rotate(), { queued: true });
  procs[0].say({ type: 'result', result: 'forgot', session_id: from });
  await flush();
  procs[0].say({ type: 'result', result: 'still forgot', session_id: from });
  assert.equal((await wash).status, 'fallback');
  await flush();

  const status = runtime.status();
  assert.equal(status.rotationStatus, 'verified');
  assert.equal(status.lastRotate.from, from);
  assert.notEqual(status.lastRotate.to, from);
  assert.equal(status.rotateQueued, false);
});

test('failed attempt-marker persistence refuses automatic work and releases reservation', async t => {
  const { runtime, manager } = automaticHarness(t);
  runtime.ensureLocalSession();
  runtime._sessionLedger.sessionMessages = 1;
  runtime._saveSession();
  const saved = fs.readFileSync(runtime.sessionFile);
  fs.unlinkSync(runtime.sessionFile);
  fs.mkdirSync(runtime.sessionFile);
  try {
    let calls = 0;
    manager.sendBackgroundMessage = async () => { calls++; };
    const result = await washSession(manager, 'auto', { auto: true, onProgress: () => {} });
    assert.equal(result.reason, 'state_save_failed');
    assert.equal(calls, 0);
    assert.equal(runtime.sessionChangeActive, false);
  } finally {
    fs.rmdirSync(runtime.sessionFile);
    fs.writeFileSync(runtime.sessionFile, saved);
  }
});

function automaticHarness(t, overrides = {}, deps = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mousecrew-auto-wash-'));
  const procs = [];
  const cfg = normalizeAgent({
    id: 'auto', transport: 'local', runner: 'claude', model: 'opus', workDir: root,
    claudeHome: path.join(root, 'claude-home'),
    permissions: 'never', localMcp: false, kimiCu: false,
    autoWash: { enabled: true, by: 'tokens', limit: 200000 },
    ...overrides,
  });
  const manager = new AgentManager([cfg], { ...deps, dataDir: root, spawn: () => {
    const proc = fakeProcess(); procs.push(proc); return proc;
  } });
  const runtime = manager.runtime('auto');
  const events = [];
  manager.on('wash', e => events.push(e));
  t.after(async () => { await manager.destroyAll(); fs.rmSync(root, { recursive: true, force: true }); });
  return { root, procs, cfg, manager, runtime, events };
}

function writeClaudeRecord(config, sessionId) {
  const directory = path.join(
    config.claudeHome, 'projects', path.resolve(config.workDir).replace(/[^A-Za-z0-9]/g, '-'),
  );
  fs.mkdirSync(directory, { recursive: true });
  const file = path.join(directory, `${sessionId}.jsonl`);
  fs.writeFileSync(file, `${sessionId}\n`);
  return file;
}

test('automatic lifecycle lets queued turns and background tasks finish; failure stays once per session across reload', async t => {
  const { root, procs, cfg, runtime, events, manager } = automaticHarness(t);
  const first = runtime.send('first', { source: 'dm' });
  procs[0].say({ type: 'system', subtype: 'init', session_id: 'original' });
  await flush();
  const original = runtime.localSessionId;
  const second = runtime.send('queued second', { source: 'dm' });
  runtime._handleSignal({ type: 'context', tokens: 200000, final: true });
  await flush();
  assert.equal(events.length, 0, 'busy does not wash');
  procs[0].say({ type: 'assistant', message: { usage: { input_tokens: 200000 }, content: [] } });
  procs[0].say({ type: 'result', result: 'first done', session_id: 'original' });
  await first;
  await flush();
  assert.equal(events.length, 0, 'queued message wins');
  assert.equal(runtime.currentJob.message, 'queued second');
  procs[0].say({ type: 'system', subtype: 'background_tasks_changed', tasks: [{ task_id: 'task-a', task_type: 'local_agent' }] });
  procs[0].say({ type: 'assistant', message: { usage: { input_tokens: 200000 }, content: [] } });
  procs[0].say({ type: 'result', result: 'second done', session_id: 'original' });
  await second;
  await flush();
  assert.equal(events.length, 0, 'background work holds wash');
  assert.equal(runtime.currentJob.opts.caller, 'auto-wash:background-hold', 'the held window is told why');
  assert.match(runtime.currentJob.message, /还有 1 个后台任务在跑/);
  assert.match(runtime.currentJob.message, /任务号 task-a/);
  procs[0].say({ type: 'assistant', message: { usage: { input_tokens: 200000 }, content: [] } });
  procs[0].say({ type: 'result', result: 'waiting for task-a', session_id: 'original' });
  await flush();
  assert.equal(events.length, 0, 'the notice turn ending does not wash past the task');
  assert.equal(runtime.currentJob, null, 'the same task is not announced twice');
  procs[0].say({ type: 'system', subtype: 'background_tasks_changed', tasks: [] });
  await flush();
  assert.equal(events[0].phase, 'start');
  assert.equal(events[0].auto, true);
  assert.equal(runtime.currentJob.opts.source, 'background');
  // Wash itself emits context/idle too; those must not recursively start a wash.
  runtime._handleSignal({ type: 'context', tokens: 210000, final: true });
  procs[0].say({ type: 'assistant', message: { usage: { input_tokens: 210000 }, content: [] } });
  procs[0].say({ type: 'result', result: 'forgot to write handoff', session_id: 'original' });
  await flush();
  assert.equal(events.at(-1).phase, 'rewrite');
  procs.at(-1).say({ type: 'result', result: 'still forgot', session_id: 'original' });
  await flush();
  assert.equal(events.at(-1).phase, 'skipped');
  assert.equal(runtime.localSessionId, original);
  assert.equal(runtime.sessionId, 'original');
  runtime.keepAlive();
  await flush();
  assert.equal(events.length, 3);
  await manager.destroyAll();
  const reloaded = new AgentRuntime(cfg, { dataDir: root });
  try {
    const token = reloaded.beginSessionChange();
    assert.deepEqual(reloaded.claimAutoWash(token), { ok: false, reason: 'already_attempted' });
    reloaded.endSessionChange(token);
    assert.equal(reloaded.localSessionId, original);
  } finally {
    await reloaded.destroy();
  }
});

test('automatic lifecycle waits for a known threshold; success switches session and tags all progress', async t => {
  const { procs, cfg, runtime, events, manager } = automaticHarness(t);
  const first = runtime.send('first', { source: 'dm' });
  procs[0].say({ type: 'system', subtype: 'init', session_id: 'original' });
  await flush();
  procs[0].say({ type: 'result', result: 'done', session_id: 'original' });
  await first;
  const sourceFile = writeClaudeRecord(cfg, 'original');
  fs.writeFileSync(sourceFile, `${[
    { type: 'user', uuid: 'start', parentUuid: null, isMeta: false,
      message: { role: 'user', content: 'START' } },
    { type: 'assistant', uuid: 'fork-boundary', parentUuid: 'start', isMeta: false,
      message: { id: 'answer', role: 'assistant', content: [{ type: 'text', text: 'BOUNDARY' }] } },
  ].map(row => JSON.stringify(row)).join('\n')}\n`);
  const original = runtime.localSessionId;
  for (const tokens of [null, 119999]) {
    runtime._handleSignal({ type: 'context', tokens, final: true });
    await flush();
    assert.equal(events.length, 0);
  }
  runtime._handleSignal({ type: 'context', tokens: 120000, final: true });
  await flush();
  const prewrite = manager._handoffPrewrites.get('auto').record;
  assert.ok(prewrite);
  assert.equal(events.length, 0);
  fs.mkdirSync(path.dirname(prewrite.forkSessionFile), { recursive: true });
  fs.writeFileSync(prewrite.forkSessionFile, 'fork session\n');
  fs.writeFileSync(prewrite.handoffPath, 'Continue the tiny amber map.');
  const future = new Date(Date.now() + 1000);
  fs.utimesSync(prewrite.handoffPath, future, future);
  procs[1].say({ type: 'result', result: 'written', session_id: prewrite.forkSessionId });
  await flush();
  procs[1].emit('close', 0);
  await flush();
  runtime._handleSignal({ type: 'context', tokens: 149999, final: true });
  await flush();
  assert.equal(events.length, 0);
  runtime._handleSignal({ type: 'context', tokens: 150000, final: true });
  await flush();
  assert.deepEqual(events.map(e => [e.phase, e.auto]), [['start', true], ['done', true]]);
  assert.notEqual(runtime.localSessionId, original);
  assert.notEqual(runtime.sessionId, 'original');
  const openingReminder = procs.at(-1);
  await flush();
  assert.equal(runtime.sessionChangeActive, false);
  assert.equal(runtime.currentJob?.opts.source, 'background');
  assert.equal(runtime.currentJob?.opts.sessionChangeToken, undefined);
  openingReminder.say({ type: 'system', subtype: 'init', session_id: runtime.sessionId });
  await flush();
  openingReminder.say({ type: 'result', result: 'reminder delivered', session_id: runtime.sessionId });
  await flush();
  assert.equal(runtime.sessions.find(s => s.localSessionId === original).autoWashAttempted, true);
  const token = runtime.beginSessionChange();
  assert.equal(runtime.switchSession(original, 'switch', token).ok, true);
  runtime.endSessionChange(token);
  const again = runtime.beginSessionChange();
  assert.equal(runtime.claimAutoWash(again).reason, 'already_attempted');
  runtime.endSessionChange(again);
});

for (const aborted of [false, true]) {
  test(`Pi tokens wash waits for fresh usage after ${aborted ? 'aborted' : 'successful'} compaction`, async t => {
    let quotaReads = 0;
    const kimiQuota = { get: async () => { quotaReads++; return null; } };
    const { procs, runtime, cfg, manager, events } = automaticHarness(t, {
      runner: 'pi', pi: { provider: 'kimi-coding', model: 'k3', extensions: [], args: [] },
      autoWash: { enabled: false, by: 'tokens', limit: 200000 },
    }, { kimiQuota });
    const first = runtime.send('first', { source: 'dm' });
    const proc = procs[0];
    proc.say({ type: 'response', command: 'get_state', success: true,
      data: { sessionId: 'pi-original', isStreaming: false } });
    await flush();
    proc.say({ type: 'agent_settled' });
    await first;
    const stats = tokens => proc.say({ type: 'response', command: 'get_session_stats', success: true,
      data: { contextUsage: { tokens, contextWindow: 1048576 } } });
    stats(250000);
    await flush();
    proc.say({ type: 'compaction_start', reason: 'manual' });
    manager.updateConfig('auto', { ...cfg, autoWash: { ...cfg.autoWash, enabled: true } }, false);
    await flush();
    assert.equal(events.length, 0, 'compaction holds the enabled rule');
    const local = runtime.localSessionId;
    const endSnapshots = [];
    manager.on('compaction', e => {
      if (e.phase === 'end') endSnapshots.push(runtime.status().context.tokens);
    });
    proc.say({ type: 'compaction_end', aborted,
      result: { tokensBefore: 250000, estimatedTokensAfter: 210000 } });
    // Leave the requested get_session_stats reply until another I/O turn.
    await flush();
    const observed = {
      events: events.length, tokens: runtime.contextTokens,
      attempted: runtime.sessions.find(s => s.localSessionId === local).autoWashAttempted === true,
      persisted: JSON.parse(fs.readFileSync(runtime.sessionFile)).contextTokens,
      requested: proc.written.some(line => JSON.parse(line).type === 'get_session_stats'),
    };
    // Clean up an erroneous wash before asserting, so the red test terminates too.
    if (runtime.currentJob) { proc.say({ type: 'agent_settled' }); await flush(); }
    assert.deepEqual(observed, { events: 0, tokens: null, attempted: false, persisted: null, requested: true });
    assert.deepEqual(endSnapshots, [null], 'even synchronous end listeners cannot see pre-compaction usage');
    for (const tokens of [null, 199999]) {
      stats(tokens);
      await flush();
      assert.equal(events.length, 0);
      assert.notEqual(runtime.sessions.find(s => s.localSessionId === local).autoWashAttempted, true);
    }
    stats(200000);
    await flush();
    assert.equal(events[0]?.phase, 'start', 'fresh measured usage can still trigger');
    assert.equal(runtime.sessions.find(s => s.localSessionId === local).autoWashAttempted, true);
    proc.say({ type: 'agent_settled' });
    await flush();
    assert.equal(events.at(-1).phase, 'rewrite');
    proc.say({ type: 'agent_settled' });
    await flush();
    assert.equal(events.at(-1).phase, 'skipped');
    assert.equal(runtime.localSessionId, local);
    assert.ok(quotaReads > 0, 'the runtime queried only the injected quota source');
    t.diagnostic(`fake quota reads: ${quotaReads}`);
  });
}

test('Pi compaction completion schedules wash from the runtime count, waits for work and cannot recurse', async t => {
  const { root, procs, runtime, events } = automaticHarness(t, {
    runner: 'pi', pi: { provider: 'openai-codex', model: 'gpt-5.5', extensions: [], args: [], command: ['pi'] },
    autoWash: { enabled: true, by: 'compactions', limit: 1 },
  }, { codexQuota: { get: async () => null } });
  const sessionFile = path.join(root, 'pi-original.jsonl');
  fs.writeFileSync(sessionFile, 'pi original\n');
  const first = runtime.send('first', { source: 'dm' });
  procs[0].say({ type: 'response', command: 'get_state', success: true,
    data: { sessionId: 'pi-original', sessionFile, isStreaming: false } });
  await flush();
  const second = runtime.send('queued', { source: 'dm' });
  procs[0].say({ type: 'compaction_start', reason: 'threshold' });
  procs[0].say({ type: 'compaction_end', aborted: false, result: { tokensBefore: 1200 } });
  await flush();
  assert.equal(runtime.status().compactions, 1);
  assert.equal(events.length, 0, 'ongoing turn holds wash');
  procs[0].say({ type: 'agent_settled' });
  await first;
  await flush();
  assert.equal(runtime.currentJob.message, 'queued');
  assert.equal(events.length, 0, 'queued turn wins');
  procs[0].say({ type: 'extension_ui_request', method: 'notify', message: 'mousecrew-background:' + JSON.stringify({ type: 'started', task: { id: 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa', status: 'running' } }) });
  procs[0].say({ type: 'agent_settled' });
  await second;
  await flush();
  assert.equal(events.length, 0);
  assert.equal(runtime.currentJob.opts.caller, 'auto-wash:background-hold', 'the held window is told why');
  assert.match(runtime.currentJob.message, /任务号 aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa/);
  const notice = procs[0].written.join('').split('\n').filter(Boolean).map(line => JSON.parse(line))
    .filter(row => row.type === 'prompt').at(-1);
  procs[0].say({ type: 'response', command: 'prompt', id: notice.id, success: true });
  procs[0].say({ type: 'agent_settled' });
  await flush();
  assert.equal(events.length, 0, 'the notice turn ending does not wash past the task');
  assert.equal(runtime.currentJob, null, 'the same task is not announced twice');
  // An idle manual compaction is independent of state/currentJob.
  procs[0].say({ type: 'compaction_start', reason: 'manual' });
  procs[0].say({ type: 'extension_ui_request', method: 'notify', message: 'mousecrew-background:' + JSON.stringify({ type: 'finished', task: { id: 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa', status: 'exited', exitCode: 0 } }) });
  await flush();
  const wake = procs[0].written.join('').split('\n').filter(Boolean).map(line => JSON.parse(line))
    .filter(row => row.type === 'prompt').at(-1);
  procs[0].say({ type: 'response', command: 'prompt', id: wake.id, success: true });
  procs[0].say({ type: 'agent_settled' });
  await flush();
  assert.equal(events.length, 0, 'compaction must hold an otherwise idle window');
  assert.equal(runtime.canArchive(), false);
  procs[0].say({ type: 'compaction_end', aborted: true });
  await flush();
  assert.equal(runtime.compactions, 1, 'aborted compaction does not count');
  assert.equal(events[0]?.phase, 'start', 'end notification rechecks without another context update');
  const local = runtime.localSessionId;
  const output = runtime.currentJob.message.match(/存到 (.+?)。/)[1];
  fs.writeFileSync(output, 'Continue the amber map.');
  const future = new Date(Date.now() + 1000);
  fs.utimesSync(output, future, future);
  procs[0].say({ type: 'compaction_start', reason: 'threshold' });
  procs[0].say({ type: 'compaction_end', aborted: false, result: { tokensBefore: 1300 } });
  await flush();
  assert.equal(events.length, 1, 'wash compaction cannot recursively wash');
  procs[0].say({ type: 'agent_settled' });
  await flush();
  assert.deepEqual(events.map(e => [e.phase, e.auto]), [['start', true], ['done', true]]);
  assert.notEqual(runtime.localSessionId, local);
  assert.equal(runtime.compactions, 0);
  const old = runtime.sessions.find(s => s.localSessionId === local);
  assert.equal(old.compactions, 2);
  assert.equal(old.autoWashAttempted, true);
});

test('idle Pi aborted compaction does not reach the threshold; successful completion alone does', async t => {
  const { procs, runtime, events } = automaticHarness(t, {
    runner: 'pi', pi: { provider: 'openai-codex', model: 'gpt-5.5', extensions: [], args: [], command: ['pi'] },
    autoWash: { enabled: true, by: 'compactions', limit: 1 },
  }, { codexQuota: { get: async () => null } });
  const work = runtime.send('first');
  procs[0].say({ type: 'response', command: 'get_state', success: true,
    data: { sessionId: 'pi-original', isStreaming: false } });
  await flush();
  procs[0].say({ type: 'agent_settled' });
  await work;
  runtime._handleSignal({ type: 'context', tokens: null, final: true });
  for (const aborted of [true, false]) {
    procs[0].say({ type: 'compaction_start', reason: 'manual' });
    procs[0].say({ type: 'compaction_end', aborted, result: { tokensBefore: 1200 } });
    await flush();
    assert.equal(events.length, aborted ? 0 : 1);
  }
  assert.equal(runtime.status().compactions, 1);
  procs[0].say({ type: 'agent_settled' });
  await flush();
  assert.equal(events.at(-1).phase, 'rewrite');
  procs[0].say({ type: 'agent_settled' });
  await flush();
  assert.equal(events.at(-1).phase, 'skipped');
  runtime._handleSignal({ type: 'context', tokens: null, final: true });
  await flush();
  assert.equal(events.length, 3);
  assert.equal(runtime.sessionId, 'pi-original');
});

// A real child's 'close' lands on a later turn of the event loop, never inside kill().
function closeLater(proc) {
  proc.kill = () => { proc.killed = true; setImmediate(() => proc.emit('close', 143)); };
  return proc;
}

function harness(t, {
  runner = 'claude', sessionMessages = 2, busy = false, compactKind = 'companion',
  background, openingHandoffFile = null, memory,
} = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mousecrew-wash-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const config = {
    id: 'washer', transport: 'local', runner, compactKind, workDir: root,
    ...(memory ? { memory } : {}),
    claudeHome: path.join(root, 'claude-home'),
    pi: {
      sessionDir: path.join(root, '.mousecrew', 'sessions', 'washer'),
      provider: 'provider-a', model: 'model-a',
      // 仓里那份打包的 cli（同 :866、:923、:982）：她这台 Mac 上真装的 /opt/homebrew/bin/pi 在 Windows 上不存在。
      command: [path.resolve(__dirname, '..', 'desktop/node_modules/@earendil-works/pi-coding-agent/dist/bundle/cli.js')],
    },
  };
  const recordDirectory = runner === 'pi'
    ? config.pi.sessionDir
    : path.join(config.claudeHome, 'projects', path.resolve(root).replace(/[^A-Za-z0-9]/g, '-'));
  fs.mkdirSync(recordDirectory, { recursive: true });
  const oldRecordFile = path.join(recordDirectory, `old-${runner}-only.jsonl`);
  const newRecordFile = path.join(recordDirectory, `new-${runner}-only.jsonl`);
  fs.writeFileSync(oldRecordFile, `old ${runner} record\n`);
  fs.writeFileSync(newRecordFile, `new ${runner} record\n`);
  const sessions = [{
    sessionId: 'old-session', title: 'old', localSessionId: 'local-old',
    runner, openingHandoffFile: null,
  }];
  const calls = { background: [], newSession: 0, switches: [], sequence: [], washFailure: null,
    failWashFallback: null, retries: 0, outcomes: [] };
  const sessionChangeToken = Symbol('session-change');
  const runtime = {
    claimAutoWash: () => ({ ok: true }),
    status: () => ({ context: { tokens: 4321 } }),
    markWashFailure: value => { calls.washFailure = value; return true; },
    failWashFallback: reason => { calls.failWashFallback = reason; return true; },
    prepareWashRetry: () => { calls.retries += 1; return true; },
    sessionMessages,
    contextTokens: 4321,
    beginSessionChange: () => (busy ? null : sessionChangeToken),
    endSessionChange: (token, options) => {
      assert.equal(token, sessionChangeToken);
      calls.sequence.push('end-session-change');
      calls.endOptions = options;
      return true;
    },
    cancelSessionChangeWork: token => {
      assert.equal(token, sessionChangeToken);
      return 0;
    },
    currentSessionHasContent: () => sessionMessages > 0,
    startupBlocked: () => false,
    currentSessionFile: () => oldRecordFile,
    currentOpeningHandoffFile: () => openingHandoffFile,
    newSession(token) {
      assert.equal(token, sessionChangeToken);
      calls.newSession += 1;
      return { previous: 'old-session' };
    },
    adoptSession(sessionId, title, adoptedRunner, adoptedOpeningHandoffFile) {
      assert.equal(adoptedRunner, runner);
      sessions.push({
        sessionId, title, localSessionId: `local-${sessionId}`,
        openingHandoffFile: adoptedOpeningHandoffFile,
      });
      return true;
    },
    listSessions: () => ({ sessions: sessions.map((entry) => ({ ...entry })) }),
    switchSession(localSessionId, reason, token) {
      assert.equal(token, sessionChangeToken);
      calls.switches.push({ localSessionId, reason });
      calls.sequence.push('switch');
      const session = sessions.find((entry) => entry.localSessionId === localSessionId);
      return { ok: true, localSessionId, sessionId: session.sessionId, previous: 'old-local' };
    },
  };
  const manager = {
    get: id => (id === 'washer' ? config : null),
    runtime: id => (id === 'washer' ? runtime : null),
    emit(name, payload) { if (name === 'wash-failure:outcome') calls.outcomes.push(payload); },
    async sendBackgroundMessage(id, message, options) {
      calls.background.push({ id, message, options });
      calls.sequence.push(message.match(/存到 /) ? 'handoff' : 'opening-reminder');
      if (background) return background({ root, message, options });
      const match = message.match(/存到 (.+?)。/);
      if (!match) return { text: 'opening reminder delivered' };
      assert.ok(match, 'wash prompt includes the output path');
      fs.writeFileSync(match[1], 'Remember the amber mailbox and continue the unfinished map.');
      fs.utimesSync(match[1], new Date(STARTED_AT + 1000), new Date(STARTED_AT + 1000));
      return { text: 'block written' };
    },
  };
  return {
    root, config, runtime, manager, calls, sessionChangeToken, oldRecordFile, newRecordFile,
  };
}

for (const mode of ['no_file', 'timeout']) {
  test(`automatic wash ${mode} retains original session, records the failure and locks the window`, async t => {
    const { manager, calls } = harness(t, {
      background: mode === 'timeout' ? () => new Promise(() => {}) : async () => {},
    });
    const events = [];
    const result = await washSession(manager, 'washer', {
      auto: true, now: () => STARTED_AT, timeoutMs: mode === 'timeout' ? 10 : 10000, onProgress: e => events.push(e),
    });
    assert.equal(result.status, 'skipped');
    assert.equal(calls.newSession, 0);
    assert.deepEqual(calls.switches, []);
    assert.equal(calls.background.some(call => call.options.showReply === true), false);
    assert.equal(calls.washFailure.reason, mode, 'the incident is what the failure report and the retry button read');
    assert.equal(calls.failWashFallback, mode, 'a real failure locks the window instead of skipping silently');
    assert.equal(calls.outcomes.length, 1, 'the failure is reported through the existing wash-failure outcome');
    assert.equal(calls.outcomes[0].phase, 'failed');
    assert.equal(calls.retries, 0, 'a real failure is not retried by itself');
    assert.deepEqual(events, [
      { type: 'wash', phase: 'start', auto: true },
      ...(mode === 'no_file' ? [{ type: 'wash', phase: 'rewrite', auto: true, reason: 'no_file' }] : []),
      { type: 'wash', phase: 'skipped', auto: true, reason: mode, locked: true },
    ]);
  });
}

for (const [outcome, locked] of [['restarted', false], ['process-lost', true]]) {
  test(`an automatic wash cut off by ${outcome} ${locked ? 'locks the window' : 'does not count as an attempt'}`, async t => {
    const { manager, calls } = harness(t, {
      background: async () => {
        throw Object.assign(new Error(`cut off: ${outcome}`), { interrupted: outcome });
      },
    });
    const events = [];
    const result = await washSession(manager, 'washer', {
      auto: true, now: () => STARTED_AT, timeoutMs: 10000, onProgress: e => events.push(e),
    });
    assert.equal(result.status, 'skipped');
    assert.equal(calls.newSession, 0);
    assert.equal(calls.retries, locked ? 0 : 1, 'only a requested restart hands the attempt back');
    assert.equal(calls.failWashFallback, locked ? 'wash_failed' : null);
    assert.equal(calls.washFailure?.reason || null, locked ? 'wash_failed' : null);
    assert.equal(calls.outcomes.length, locked ? 1 : 0);
    assert.deepEqual(events.at(-1),
      { type: 'wash', phase: 'skipped', auto: true, reason: 'wash_failed', ...(locked ? { locked: true } : {}) });
  });
}

test('a wash turn stopped by hand is not rewritten and hands the attempt back', async t => {
  const { manager, calls } = harness(t, {
    background: async ({ message }) => (message.includes('存到') ? { interrupted: true } : { text: 'opening reminder delivered' }),
  });
  const events = [];
  const result = await washSession(manager, 'washer', {
    auto: true, now: () => STARTED_AT, timeoutMs: 10000, onProgress: e => events.push(e),
  });
  assert.equal(result.status, 'skipped');
  assert.equal(result.reason, 'wash_interrupted');
  assert.deepEqual(calls.endOptions, { opening: false });
  assert.equal(calls.background.filter(call => call.message.includes('存到')).length, 1,
    'a stopped turn gets no 交接没写成 rewrite');
  assert.equal(calls.retries, 1, 'next idle turns try the switch again');
  assert.equal(calls.failWashFallback, null);
  assert.equal(calls.outcomes.length, 0, 'a stopped turn is not reported as a failure');
  assert.deepEqual(events.map(event => event.phase), ['start', 'skipped']);
});

test('rotate wash failure stays on the automatic safety branch and never opens a blank session', async t => {
  const { manager, calls } = harness(t, { background: async () => ({ text: 'forgot' }) });
  const events = [];
  const result = await washSession(manager, 'washer', {
    auto: true, rotate: true, now: () => STARTED_AT, timeoutMs: 1000,
    onProgress: event => events.push(event),
  });

  assert.deepEqual(result, { status: 'skipped', washed: false, reason: 'no_file' });
  assert.equal(calls.newSession, 0);
  assert.deepEqual(events.map(event => event.phase), ['start', 'rewrite', 'skipped']);
});

test('automatic wash does not consume an attempt while busy and refuses failed persistence', async t => {
  const { manager, runtime, calls, sessionChangeToken } = harness(t, { busy: true });
  let claims = 0;
  runtime.claimAutoWash = () => { claims++; return { ok: false, reason: 'state_save_failed' }; };
  const events = [];
  const options = { auto: true, onProgress: e => events.push(e) };
  assert.equal((await washSession(manager, 'washer', options)).status, 'busy');
  assert.equal(claims, 0);
  runtime.beginSessionChange = () => sessionChangeToken;
  assert.equal((await washSession(manager, 'washer', options)).status, 'skipped');
  assert.equal(claims, 1);
  assert.equal(calls.background.length, 0);
  assert.equal(calls.newSession, 0);
  assert.deepEqual(events, [{ type: 'wash', phase: 'skipped', auto: true, reason: 'state_save_failed' }]);
});

for (const succeeds of [true, false]) {
  test(`a locked wash ${succeeds ? 'switches and reports success' : 'keeps the session and reports fallback failure'}`, async t => {
    const { root, manager, runtime, calls } = harness(t, {
      background: succeeds ? undefined : async () => ({ text: 'forgot' }),
    });
    const incident = { reason: 'prewrite_exited', detail: 'EXIT_7',
      at: '2026-10-23T00:00:00.000Z', current: 10, limit: 20,
      by: 'tokens', stage: 'prewrite_failed' };
    const stages = [];
    const outcomes = [];
    let locked = null;
    runtime.washFailure = () => locked;
    runtime.beginWashFallback = token => { assert.ok(token); stages.push('fallback_running'); return true; };
    runtime.failWashFallback = reason => { stages.push(['fallback_failed', reason]); return true; };
    manager.takeHandoffPrewrite = async () => { locked = incident; return null; };
    manager.emit = (name, event) => outcomes.push({ name, event });

    const result = await washSession(manager, 'washer', {
      auto: true, onProgress: () => {}, now: () => STARTED_AT, timeoutMs: 1000,
    });

    if (succeeds) {
      assert.equal(result.status, 'done');
      assert.deepEqual(stages, ['fallback_running']);
      assert.equal(calls.newSession, 0);
      // the locked-fallback path sends the same full sentence to the window
      const skillFile = path.join(
        path.resolve(__dirname, '..'), 'kit', 'seat', 'skills',
        'mousecrew-compact-companion', 'SKILL.md',
      );
      const handoffFile = path.join(
        root, '.mousecrew', 'handoff', 'washer', '2026-10-01T01-02-03-000Z.md',
      );
      assert.equal(
        calls.background[0].message.trimEnd(),
        `【App 的提醒，不是她说的话】要换新会话了。照 ${skillFile} 里写的，把这一窗写成一份交接，存到 ${handoffFile}。手上没做完的先别做，写进交接里。写完就好，不用再回复别的。要翻以前的交接或压缩块，就单独一行跑「mousecrew-recall <要找的词> .mousecrew/handoff .mousecrew/compact」，前面不接 ls、cd，后面不接 | head、2>&1、|| true。`,
      );
      assert.deepEqual(outcomes, [{ name: 'wash-failure:outcome',
        event: { agent: 'washer', phase: 'done', incident } }]);
    } else {
      assert.deepEqual(result, { status: 'skipped', washed: false, reason: 'no_file' });
      assert.deepEqual(stages, ['fallback_running', ['fallback_failed', 'no_file']]);
      assert.equal(calls.newSession, 0, 'a locked failure never falls back to an empty session');
      assert.deepEqual(outcomes, [{ name: 'wash-failure:outcome',
        event: { agent: 'washer', phase: 'failed', incident, reason: 'no_file' } }]);
    }
  });
}

test('wash writes one block, forges a retain-none session, and switches with wash reason', async (t) => {
  const { root, manager, calls, sessionChangeToken } = harness(t);
  const progress = [];

  const result = await washSession(manager, 'washer', {
    onProgress: event => progress.push(event),
    now: () => STARTED_AT,
    timeoutMs: 1000,
  });

  assert.equal(result.status, 'done');
  assert.equal(result.washed, true);
  assert.equal(calls.newSession, 0);
  assert.equal(calls.background.length, 2, 'the opening, then the memory entries');
  assert.equal(calls.background[0].options.showReply, false);
  assert.equal(calls.background[0].options.sessionChangeToken, sessionChangeToken);
  assert.ok(calls.background[1].message.includes(`mousecrew-memory-entries${path.sep}SKILL.md`));
  assert.equal(calls.background[1].options.sessionChangeToken, sessionChangeToken);
  // self-write path: the whole sentence the window receives, placeholders
  // resolved — the extra clause lives only on this path
  const skillFile = path.join(
    path.resolve(__dirname, '..'), 'kit', 'seat', 'skills',
    'mousecrew-compact-companion', 'SKILL.md',
  );
  const handoffFile = path.join(
    root, '.mousecrew', 'handoff', 'washer', '2026-10-01T01-02-03-000Z.md',
  );
  assert.equal(
    calls.background[0].message.trimEnd(),
    `【App 的提醒，不是她说的话】要换新会话了。照 ${skillFile} 里写的，把这一窗写成一份交接，存到 ${handoffFile}。手上没做完的先别做，写进交接里。写完就好，不用再回复别的。要翻以前的交接或压缩块，就单独一行跑「mousecrew-recall <要找的词> .mousecrew/handoff .mousecrew/compact」，前面不接 ls、cd，后面不接 | head、2>&1、|| true。`,
  );
  assert.deepEqual(calls.switches, [{ localSessionId: result.localSessionId, reason: 'wash' }]);
  assert.deepEqual(progress, [
    { type: 'wash', phase: 'start' },
    { type: 'wash', phase: 'done', localSessionId: result.localSessionId },
  ]);

  const handoffDir = path.join(root, '.mousecrew', 'handoff', 'washer');
  const blocks = fs.readdirSync(handoffDir).filter(name => name.endsWith('.md'));
  assert.equal(blocks.length, 1);
  assert.deepEqual(fs.readdirSync(path.join(handoffDir, 'entries')), blocks);
  assert.match(fs.readFileSync(path.join(handoffDir, blocks[0]), 'utf8'), /amber mailbox/);
  const projectDirs = fs.readdirSync(path.join(root, 'claude-home', 'projects'));
  const forged = path.join(
    root, 'claude-home', 'projects', projectDirs[0], `${result.sessionId}.jsonl`,
  );
  assert.equal(fs.readFileSync(forged, 'utf8').trim().split('\n').length, 2);
});

test('a stopped Pi window resolves its ledger session file and retains paired tool rows', async t => {
  const { root, config, manager, runtime } = harness(t, { runner: 'pi' });
  config.pi.command = [path.resolve(
    __dirname, '..', 'desktop/node_modules/@earendil-works/pi-coding-agent/dist/bundle/cli.js',
  )];
  runtime.sessionId = 'old-session';
  runtime.currentSessionFile = () => null;
  const rows = [
    { type: 'session', version: 3, id: 'old-session', timestamp: '2026-10-01T00:00:00.000Z', cwd: root },
    { type: 'message', id: 'user', parentId: null, timestamp: '2026-10-01T00:00:01.000Z',
      message: { role: 'user', content: 'CHECK THE MAP' } },
    { type: 'message', id: 'call', parentId: 'user', timestamp: '2026-10-01T00:00:02.000Z',
      message: { role: 'assistant', stopReason: 'toolUse', content: [
        { type: 'toolCall', id: 'call-1', name: 'read', arguments: { path: 'map.txt' } },
      ] } },
    { type: 'message', id: 'result', parentId: 'call', timestamp: '2026-10-01T00:00:03.000Z',
      message: { role: 'toolResult', toolCallId: 'call-1', content: [{ type: 'text', text: 'AMBER' }] } },
  ];
  const stored = path.join(config.pi.sessionDir, '2026-10-01T00-00-00-000Z_old-session.jsonl');
  fs.writeFileSync(stored, `${rows.map(JSON.stringify).join('\n')}\n`);
  let forgedOptions;

  const result = await washSession(manager, 'washer', {
    onProgress: () => {}, now: () => STARTED_AT,
    toPiSession: (_conversation, options) => {
      forgedOptions = options;
      return { sessionId: 'forged-from-stopped', path: path.join(root, 'forged.jsonl') };
    },
  });

  assert.equal(result.status, 'done');
  assert.deepEqual(forgedOptions.sessionTail.sourceEntries.map(row => row.id), [
    'user', 'call', 'result',
  ]);
  assert.deepEqual(
    forgedOptions.sessionTail.sourceEntries.at(-1).message,
    rows.at(-1).message,
  );
  assert.match(forgedOptions.summary, new RegExp(`上一个会话的完整记录在：${stored.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`));
});

test('Pi wash uses a valid prewritten handoff without prompting the foreground and keeps only post-fork rows', async t => {
  const { root, manager, runtime, calls, oldRecordFile } = harness(t, { runner: 'pi' });
  const rows = [
    { type: 'session', version: 3, id: 'old-pi-session', timestamp: '2026-10-01T00:00:00.000Z', cwd: root },
    { type: 'message', id: 'before', parentId: null, timestamp: '2026-10-01T00:00:01.000Z',
      message: { role: 'user', content: 'BEFORE-FORK' } },
    { type: 'message', id: 'boundary', parentId: 'before', timestamp: '2026-10-01T00:00:02.000Z',
      message: { role: 'assistant', content: [{ type: 'text', text: 'FORK-BOUNDARY' }] } },
    { type: 'message', id: 'after-user', parentId: 'boundary', timestamp: '2026-10-01T00:00:03.000Z',
      message: { role: 'user', content: 'AFTER-FORK-USER' } },
    { type: 'message', id: 'after-assistant', parentId: 'after-user', timestamp: '2026-10-01T00:00:04.000Z',
      message: { role: 'assistant', stopReason: 'toolUse', content: [
        { type: 'toolCall', id: 'after-call-a', name: 'read', arguments: { path: 'a' } },
        { type: 'toolCall', id: 'after-call-b', name: 'read', arguments: { path: 'b' } },
      ] } },
    { type: 'message', id: 'after-result-a', parentId: 'after-assistant', timestamp: '2026-10-01T00:00:05.000Z',
      message: { role: 'toolResult', toolCallId: 'after-call-a', content: [{ type: 'text', text: 'A' }] } },
    { type: 'message', id: 'after-result-b', parentId: 'after-result-a', timestamp: '2026-10-01T00:00:06.000Z',
      message: { role: 'toolResult', toolCallId: 'after-call-b', content: [{ type: 'text', text: 'B' }] } },
  ];
  fs.writeFileSync(oldRecordFile, `${rows.map(row => JSON.stringify(row)).join('\n')}\n`);
  const temporaryHandoff = path.join(root, 'prewrite', 'handoff.md');
  fs.mkdirSync(path.dirname(temporaryHandoff), { recursive: true });
  fs.writeFileSync(temporaryHandoff, '> 会话 2 · 2026-10-31 01:00 ～ 2026-10-31 02:00 · 完整记录 /tmp/old.jsonl\n# PREWRITTEN\n\n## 手上的事·详情\nDETAILS\n');
  const temporaryEntries = path.join(root, 'prewrite', 'entries.md');
  fs.writeFileSync(temporaryEntries, '> 会话 2 · 2026-10-31 01:00 ～ 2026-10-31 02:00 · 完整记录 /tmp/old.jsonl\n```json\n[]\n```');
  const record = {
    afterEntryId: 'boundary', results: new Map([['companion', {
      handoffPath: temporaryHandoff, handoff: fs.readFileSync(temporaryHandoff, 'utf8'),
    }], ['entries', {
      handoffPath: temporaryEntries, handoff: fs.readFileSync(temporaryEntries, 'utf8'),
    }]]),
  };
  const lifecycle = [];
  let available = true;
  manager.takeHandoffPrewrite = async (id, candidateRuntime) => {
    assert.equal(id, 'washer');
    assert.equal(candidateRuntime, runtime);
    lifecycle.push('take');
    if (!available) return null;
    return record;
  };
  manager.commitHandoffPrewrite = (id, candidate, { name, target }) => {
    assert.equal(candidate, record);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.renameSync(candidate.results.get(name).handoffPath, target);
    lifecycle.push(['commit', target]);
  };
  manager.useHandoffPrewrite = (id, candidate) => {
    assert.equal(candidate, record);
    lifecycle.push('use');
    available = false;
    return true;
  };
  let forgedOptions;
  const result = await washSession(manager, 'washer', {
    onProgress: () => {}, now: () => STARTED_AT,
    toPiSession: (conversation, options) => {
      forgedOptions = options;
      return { sessionId: 'forged-from-prewrite', path: path.join(root, 'forged.jsonl') };
    },
  });

  assert.equal(result.status, 'done');
  assert.deepEqual(calls.background, [], 'the foreground receives no handoff prompt');
  assert.deepEqual(forgedOptions.sessionTail.sourceEntries.map(row => row.id), [
    'after-user', 'after-assistant', 'after-result-a', 'after-result-b',
  ]);
  assert.equal(JSON.stringify(forgedOptions.sessionTail).includes('BEFORE-FORK'), false);
  assert.match(forgedOptions.summary, /^# PREWRITTEN/);
  assert.equal(lifecycle[0], 'take');
  assert.equal(lifecycle[1][0], 'commit');
  assert.equal(fs.existsSync(lifecycle[1][1]), true);
  assert.equal(lifecycle[2][0], 'commit');
  assert.equal(path.basename(path.dirname(lifecycle[2][1])), 'entries');
  assert.equal(lifecycle[3], 'use');
  const oldToken = runtime.beginSessionChange();
  assert.equal(runtime.switchSession('local-old', 'switch', oldToken).ok, true);
  runtime.endSessionChange(oldToken);
  assert.equal(await manager.takeHandoffPrewrite('washer', runtime, 100), null);
});

test('Claude wash uses a valid prewritten handoff and keeps only post-fork rows', async t => {
  const { root, manager, runtime, calls, oldRecordFile } = harness(t);
  const rows = [
    { type: 'user', uuid: 'before', parentUuid: null, isMeta: false,
      message: { role: 'user', content: 'BEFORE-FORK' } },
    { type: 'assistant', uuid: 'boundary', parentUuid: 'before', isMeta: false,
      message: { id: 'boundary-answer', role: 'assistant', content: [{ type: 'text', text: 'BOUNDARY' }] } },
    { type: 'user', uuid: 'after-user', parentUuid: 'boundary', isMeta: false,
      message: { role: 'user', content: 'AFTER-FORK-USER' } },
    { type: 'assistant', uuid: 'after-answer', parentUuid: 'after-user', isMeta: false,
      message: { id: 'after-message', role: 'assistant', content: [{ type: 'text', text: 'AFTER-FORK-ANSWER' }] } },
  ];
  fs.writeFileSync(oldRecordFile, `${rows.map(row => JSON.stringify(row)).join('\n')}\n`);
  const temporaryHandoff = path.join(root, 'prewrite', 'handoff.md');
  fs.mkdirSync(path.dirname(temporaryHandoff), { recursive: true });
  fs.writeFileSync(temporaryHandoff, '# PREWRITTEN\n\n## 手上的事·详情\nDETAILS\n');
  const temporaryEntries = path.join(root, 'prewrite', 'entries.md');
  fs.writeFileSync(temporaryEntries, '```json\n[]\n```');
  const record = {
    afterEntryId: 'boundary', results: new Map([['companion', {
      handoffPath: temporaryHandoff, handoff: fs.readFileSync(temporaryHandoff, 'utf8'),
    }], ['entries', {
      handoffPath: temporaryEntries, handoff: fs.readFileSync(temporaryEntries, 'utf8'),
    }]]),
  };
  const lifecycle = [];
  manager.takeHandoffPrewrite = async () => { lifecycle.push('take'); return record; };
  manager.commitHandoffPrewrite = (_id, candidate, { name, target }) => {
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.renameSync(candidate.results.get(name).handoffPath, target);
    lifecycle.push('commit');
  };
  manager.useHandoffPrewrite = () => { lifecycle.push('use'); return true; };
  let forgedOptions;

  const result = await washSession(manager, 'washer', {
    onProgress: () => {}, now: () => STARTED_AT,
    toClaudeCodeSession: (_conversation, options) => {
      forgedOptions = options;
      return { sessionId: 'forged-claude', path: path.join(root, 'forged.jsonl') };
    },
  });

  assert.equal(result.status, 'done');
  assert.deepEqual(calls.background, []);
  assert.deepEqual(forgedOptions.sessionTail.entries.map(row => row.uuid), [
    'after-user', 'after-answer',
  ]);
  assert.equal(JSON.stringify(forgedOptions.sessionTail).includes('BEFORE-FORK'), false);
  assert.deepEqual(lifecycle, ['take', 'commit', 'commit', 'use']);
});

test('Claude compaction after prewrite discards it and completes through the foreground path', async t => {
  const { root, manager, runtime, calls, oldRecordFile } = harness(t);
  const rows = [
    { type: 'user', uuid: 'root', parentUuid: null, isMeta: false,
      message: { role: 'user', content: 'ROOT' } },
    { type: 'assistant', uuid: 'boundary', parentUuid: 'root', isMeta: false,
      message: { id: 'old-answer', role: 'assistant', content: [{ type: 'text', text: 'BOUNDARY' }] } },
    { type: 'system', subtype: 'compact_boundary', uuid: 'compact', parentUuid: null,
      compactMetadata: { preservedMessages: { uuids: ['root', 'boundary'] } } },
    { type: 'user', uuid: 'summary', parentUuid: 'compact', isMeta: false,
      isCompactSummary: true, message: { role: 'user', content: 'SUMMARY' } },
    { type: 'user', uuid: 'current', parentUuid: 'summary', isMeta: false,
      message: { role: 'user', content: 'CURRENT' } },
  ];
  fs.writeFileSync(oldRecordFile, `${rows.map(row => JSON.stringify(row)).join('\n')}\n`);
  const temporaryHandoff = path.join(root, 'prewrite', 'handoff.md');
  fs.mkdirSync(path.dirname(temporaryHandoff), { recursive: true });
  fs.writeFileSync(temporaryHandoff, '# OLD PREWRITE\n');
  manager.takeHandoffPrewrite = async () => ({
    afterEntryId: 'boundary', handoffPath: temporaryHandoff, handoff: '# OLD PREWRITE\n',
  });
  let discardReason;
  manager.discardHandoffPrewrite = (_id, reason) => { discardReason = reason; return true; };
  let forgedOptions;

  const result = await washSession(manager, 'washer', {
    onProgress: () => {}, now: () => STARTED_AT,
    toClaudeCodeSession: (_conversation, options) => {
      forgedOptions = options;
      return { sessionId: 'forged-after-fallback', path: path.join(root, 'forged.jsonl') };
    },
  });

  assert.equal(result.status, 'done');
  assert.match(discardReason, /compacted after the tail boundary/);
  assert.deepEqual(calls.background.map(call => call.options.handoffSkill.split(path.sep).at(-2)),
    ['mousecrew-compact-companion', 'mousecrew-memory-entries'],
    'the old foreground writes the replacement handoff and its memory entries');
  assert.equal(forgedOptions.sessionTail.entries.some(row => row.uuid === 'current'), true);
  assert.equal(forgedOptions.summary.includes('OLD PREWRITE'), false);
  assert.equal(runtime.currentSessionHasContent(), true);
});

test('Claude wash drops a prewrite whose post-fork rows outgrow the plain wash tail and writes the handoff now', async t => {
  const { root, manager, calls, oldRecordFile } = harness(t);
  const filler = 'x'.repeat(24_000);
  const rows = [
    { type: 'user', uuid: 'before', parentUuid: null, isMeta: false,
      message: { role: 'user', content: 'BEFORE-FORK' } },
    { type: 'assistant', uuid: 'boundary', parentUuid: 'before', isMeta: false,
      message: { id: 'boundary-answer', role: 'assistant', content: [{ type: 'text', text: 'BOUNDARY' }] } },
  ];
  let parent = 'boundary';
  for (const index of [1, 2, 3]) {
    rows.push({ type: 'user', uuid: `after-user-${index}`, parentUuid: parent, isMeta: false,
      message: { role: 'user', content: `AFTER-FORK-${index} ${filler}` } });
    rows.push({ type: 'assistant', uuid: `after-answer-${index}`, parentUuid: `after-user-${index}`, isMeta: false,
      message: { id: `after-message-${index}`, role: 'assistant', content: [{ type: 'text', text: filler }] } });
    parent = `after-answer-${index}`;
  }
  rows.push({ type: 'user', uuid: 'latest', parentUuid: parent, isMeta: false,
    message: { role: 'user', content: 'LATEST' } });
  fs.writeFileSync(oldRecordFile, `${rows.map(row => JSON.stringify(row)).join('\n')}\n`);
  const temporaryHandoff = path.join(root, 'prewrite', 'handoff.md');
  fs.mkdirSync(path.dirname(temporaryHandoff), { recursive: true });
  fs.writeFileSync(temporaryHandoff, '# OLD PREWRITE\n');
  manager.takeHandoffPrewrite = async () => ({
    afterEntryId: 'boundary', handoffPath: temporaryHandoff, handoff: '# OLD PREWRITE\n',
  });
  let discardReason;
  manager.discardHandoffPrewrite = (_id, reason) => { discardReason = reason; return true; };
  let used = 0;
  manager.useHandoffPrewrite = () => { used += 1; return true; };
  let forgedOptions;

  const result = await washSession(manager, 'washer', {
    onProgress: () => {}, now: () => STARTED_AT,
    toClaudeCodeSession: (_conversation, options) => {
      forgedOptions = options;
      return { sessionId: 'forged-after-long-prewrite', path: path.join(root, 'forged.jsonl') };
    },
  });

  assert.equal(result.status, 'done');
  assert.match(discardReason, /预写之后的原话约 \d+ tokens，超过普通换窗带的 20000/);
  assert.equal(used, 0);
  assert.deepEqual(calls.background.map(call => call.options.handoffSkill.split(path.sep).at(-2)),
    ['mousecrew-compact-companion', 'mousecrew-memory-entries'],
    'the old foreground writes the replacement handoff and its memory entries');
  const kept = forgedOptions.sessionTail.entries.map(row => row.uuid);
  assert.equal(kept.at(-1), 'latest');
  assert.equal(kept.includes('after-user-1'), false, 'the plain wash tail starts later than the prewrite boundary');
  assert.equal(forgedOptions.summary.includes('OLD PREWRITE'), false);
});

test('successful adoption cleans a real prewrite before switching back to the old session', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mousecrew-real-discard-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const cfg = normalizeAgent({ id: 'washer', transport: 'local', runner: 'pi', workDir: root,
    compactKind: 'work', autoWash: { enabled: true, by: 'tokens', limit: 200000 },
    pi: { command: [path.resolve(__dirname, '..', 'desktop/node_modules/@earendil-works/pi-coding-agent/dist/bundle/cli.js')], provider: 'provider-a', model: 'model-a',
      sessionDir: path.join(root, 'sessions'), extensions: [], args: [] } });
  fs.mkdirSync(cfg.pi.sessionDir, { recursive: true });
  const source = path.join(cfg.pi.sessionDir, 'session-a.jsonl');
  fs.writeFileSync(source, `${JSON.stringify({ type: 'session', id: 'session-a', version: 3 })}\n${JSON.stringify({ type: 'message', id: 'm1', parentId: null, timestamp: '2026-01-01T00:00:00.000Z', message: { role: 'user', content: 'hello' } })}\n`);
  fs.writeFileSync(path.join(root, 'session_washer.json'), JSON.stringify({
    sessionId: 'session-a', localSessionId: 'local-a', sessionMessages: 1,
    sessions: [{ localSessionId: 'local-a', sessionId: 'session-a', runner: 'pi', sessionMessages: 1 }],
  }));
  let proc;
  const manager = new AgentManager([cfg], { dataDir: root, spawn: () => (proc = fakeProcess()),
    packageDirectoryForCommand: () => path.resolve(__dirname, '..', 'desktop/node_modules/@earendil-works/pi-coding-agent'),
    readSessionTail: () => ({ sourceEntries: [{ id: 'm1' }], estimatedTokens: 1 }) });
  const runtime = manager.runtime('washer');
  runtime.ensureLocalSession();
  runtime.switchSession('local-a');
  runtime.currentSessionFile = () => source;
  manager.sendBackgroundMessage = async () => { throw new Error('prewrite should avoid foreground write'); };
  const prewrite = manager._handoffPrewrites.get('washer');
  assert.equal(prewrite.start(runtime), true);
  await flush();
  const record = prewrite.record;
  const prewriteRoot = record.root;
  const originalCommit = manager.commitHandoffPrewrite.bind(manager);
  let committedPath;
  manager.commitHandoffPrewrite = (id, candidate, { name, target }) => {
    originalCommit(id, candidate, { name, target });
    committedPath = target;
    assert.equal(fs.existsSync(target), true);
  };
  proc.say({ type: 'response', command: 'get_state', success: true,
    data: { sessionId: 'session-a', sessionFile: source } });
  await flush();
  piStarts(proc);
  proc.say({ type: 'message_end', message: { role: 'assistant', stopReason: 'stop',
    content: [{ type: 'text', text: WORK_HANDOFF }] } });
  proc.say({ type: 'agent_settled' });
  await flush();
  proc.emit('close', 0);
  await flush();
  const result = await washSession(manager, 'washer', { onProgress: () => {}, now: () => STARTED_AT });
  assert.equal(result.status, 'done');
  assert.equal(fs.existsSync(committedPath), true);
  const token = runtime.beginSessionChange();
  assert.equal(runtime.switchSession('local-a', 'switch', token).ok, true);
  runtime.endSessionChange(token);
  assert.equal(prewrite.record, null);
  assert.equal(proc.exitCode, 0);
  assert.equal(fs.existsSync(prewriteRoot), false);
  assert.equal(await manager.takeHandoffPrewrite('washer', runtime, 100), null);
});

test('rotate wash consumes a real prewrite without foreground writing', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mousecrew-real-discard-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const cfg = normalizeAgent({ id: 'washer', transport: 'local', runner: 'pi', workDir: root,
    compactKind: 'work', autoWash: { enabled: true, by: 'tokens', limit: 200000 },
    pi: { command: [path.resolve(__dirname, '..', 'desktop/node_modules/@earendil-works/pi-coding-agent/dist/bundle/cli.js')], provider: 'provider-a', model: 'model-a',
      sessionDir: path.join(root, 'sessions'), extensions: [], args: [] } });
  fs.mkdirSync(cfg.pi.sessionDir, { recursive: true });
  const source = path.join(cfg.pi.sessionDir, 'session-a.jsonl');
  fs.writeFileSync(source, `${JSON.stringify({ type: 'session', id: 'session-a', version: 3 })}\n${JSON.stringify({ type: 'message', id: 'm1', parentId: null, timestamp: '2026-01-01T00:00:00.000Z', message: { role: 'user', content: 'hello' } })}\n`);
  fs.writeFileSync(path.join(root, 'session_washer.json'), JSON.stringify({
    sessionId: 'session-a', localSessionId: 'local-a', sessionMessages: 1,
    sessions: [{ localSessionId: 'local-a', sessionId: 'session-a', runner: 'pi', sessionMessages: 1 }],
  }));
  let proc;
  const manager = new AgentManager([cfg], { dataDir: root, spawn: () => (proc = fakeProcess()),
    packageDirectoryForCommand: () => path.resolve(__dirname, '..', 'desktop/node_modules/@earendil-works/pi-coding-agent'),
    readSessionTail: () => ({ sourceEntries: [{ id: 'm1' }], estimatedTokens: 1 }) });
  const runtime = manager.runtime('washer');
  runtime.ensureLocalSession();
  runtime.switchSession('local-a');
  runtime.currentSessionFile = () => source;
  manager.sendBackgroundMessage = async () => { throw new Error('prewrite should avoid foreground write'); };
  const prewrite = manager._handoffPrewrites.get('washer');
  assert.equal(prewrite.start(runtime), true);
  await flush();
  const record = prewrite.record;
  const prewriteRoot = record.root;
  const originalCommit = manager.commitHandoffPrewrite.bind(manager);
  let committedPath;
  manager.commitHandoffPrewrite = (id, candidate, { name, target }) => {
    originalCommit(id, candidate, { name, target });
    committedPath = target;
    assert.equal(fs.existsSync(target), true);
  };
  proc.say({ type: 'response', command: 'get_state', success: true,
    data: { sessionId: 'session-a', sessionFile: source } });
  await flush();
  piStarts(proc);
  proc.say({ type: 'message_end', message: { role: 'assistant', stopReason: 'stop',
    content: [{ type: 'text', text: WORK_HANDOFF }] } });
  proc.say({ type: 'agent_settled' });
  await flush();
  proc.emit('close', 0);
  await flush();
  const result = await washSession(manager, 'washer', {
    auto: true, rotate: true, onProgress: () => {}, now: () => STARTED_AT,
  });
  assert.equal(result.status, 'done');
  assert.equal(fs.existsSync(committedPath), true);
  const token = runtime.beginSessionChange();
  assert.equal(runtime.switchSession('local-a', 'switch', token).ok, true);
  runtime.endSessionChange(token);
  assert.equal(prewrite.record, null);
  assert.equal(proc.exitCode, 0);
  assert.equal(fs.existsSync(prewriteRoot), false);
  assert.equal(await manager.takeHandoffPrewrite('washer', runtime, 100), null);
});

test('failed adoption discards a real committed prewritten handoff and permits the next session', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mousecrew-real-discard-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const cfg = normalizeAgent({ id: 'washer', transport: 'local', runner: 'pi', workDir: root,
    compactKind: 'work', autoWash: { enabled: true, by: 'tokens', limit: 200000 },
    pi: { command: [path.resolve(__dirname, '..', 'desktop/node_modules/@earendil-works/pi-coding-agent/dist/bundle/cli.js')], provider: 'provider-a', model: 'model-a',
      sessionDir: path.join(root, 'sessions'), extensions: [], args: [] } });
  fs.mkdirSync(cfg.pi.sessionDir, { recursive: true });
  const source = path.join(cfg.pi.sessionDir, 'session-a.jsonl');
  fs.writeFileSync(source, `${JSON.stringify({ type: 'session', id: 'session-a', version: 3 })}\n${JSON.stringify({ type: 'message', id: 'm1', parentId: null, timestamp: '2026-01-01T00:00:00.000Z', message: { role: 'user', content: 'hello' } })}\n`);
  fs.writeFileSync(path.join(root, 'session_washer.json'), JSON.stringify({
    sessionId: 'session-a', localSessionId: 'local-a', sessionMessages: 1,
    sessions: [{ localSessionId: 'local-a', sessionId: 'session-a', runner: 'pi', sessionMessages: 1 }],
  }));
  let proc;
  const manager = new AgentManager([cfg], { dataDir: root, spawn: () => (proc = fakeProcess()),
    packageDirectoryForCommand: () => path.resolve(__dirname, '..', 'desktop/node_modules/@earendil-works/pi-coding-agent'),
    readSessionTail: () => ({ sourceEntries: [{ id: 'm1' }], estimatedTokens: 1 }) });
  const runtime = manager.runtime('washer');
  runtime.ensureLocalSession();
  runtime.switchSession('local-a');
  runtime.currentSessionFile = () => source;
  manager.sendBackgroundMessage = async () => { throw new Error('prewrite should avoid foreground write'); };
  const prewrite = manager._handoffPrewrites.get('washer');
  assert.equal(prewrite.start(runtime), true);
  await flush();
  const record = prewrite.record;
  const originalCommit = manager.commitHandoffPrewrite.bind(manager);
  let committedPath;
  manager.commitHandoffPrewrite = (id, candidate, { name, target }) => {
    originalCommit(id, candidate, { name, target });
    committedPath = target;
    assert.equal(fs.existsSync(target), true);
  };
  proc.say({ type: 'response', command: 'get_state', success: true,
    data: { sessionId: 'session-a', sessionFile: source } });
  await flush();
  piStarts(proc);
  proc.say({ type: 'message_end', message: { role: 'assistant', stopReason: 'stop',
    content: [{ type: 'text', text: WORK_HANDOFF }] } });
  proc.say({ type: 'agent_settled' });
  await flush();
  proc.emit('close', 0);
  await flush();
  const result = await washSession(manager, 'washer', {
    onProgress: () => {}, now: () => STARTED_AT,
    toPiSession: () => ({ sessionId: 'session-a', path: path.join(root, 'forged.jsonl') }),
  });
  assert.equal(result.status, 'fallback');
  assert.equal(fs.existsSync(committedPath), false);
  assert.equal(prewrite.record, null);
  assert.notEqual(runtime.sessionId, 'session-a');
  assert.equal(prewrite.attempted.has(runtime.sessionId), false);
  fs.writeFileSync(path.join(cfg.pi.sessionDir, 'session-b.jsonl'), '{"type":"session","id":"session-b","version":3}\n{"type":"message","id":"m2","parentId":null,"timestamp":"2026-01-01T00:00:00.000Z","message":{"role":"user","content":"next"}}\n');
  const next = runtime.adoptSession('session-b', null, 'pi');
  const nextLocal = runtime.listSessions().sessions.find(entry => entry.sessionId === 'session-b').localSessionId;
  assert.equal(next, true);
  assert.equal(runtime.switchSession(nextLocal, 'switch').ok, true);
  runtime.currentSessionFile = () => path.join(cfg.pi.sessionDir, 'session-b.jsonl');
  assert.equal(prewrite.start(runtime), true);
  prewrite.discard('test cleanup');
});

test('failed adoption discards a committed prewritten handoff', async t => {
  const { root, manager, runtime } = harness(t, { runner: 'pi' });
  fs.writeFileSync(runtime.currentSessionFile(), `${[
    { type: 'session', id: 'old-pi-session', version: 3, cwd: root },
    { type: 'message', id: 'boundary', parentId: null, timestamp: '2026-10-01T00:00:00.500Z',
      message: { role: 'assistant', content: [{ type: 'text', text: 'BOUNDARY' }] } },
    { type: 'message', id: 'after', parentId: 'boundary', timestamp: '2026-10-01T00:00:01.000Z',
      message: { role: 'user', content: 'AFTER-FORK' } },
  ].map(row => JSON.stringify(row)).join('\n')}\n`);
  const handoff = path.join(root, 'prewrite', 'handoff.md');
  fs.mkdirSync(path.dirname(handoff), { recursive: true });
  fs.writeFileSync(handoff, '# PREWRITTEN\n');
  const record = { afterEntryId: 'boundary', results: new Map([['companion', { handoffPath: handoff, handoff: '# PREWRITTEN\n' }]]) };
  let discarded = 0;
  manager.takeHandoffPrewrite = async () => record;
  manager.commitHandoffPrewrite = (_id, candidate, { name, target }) => {
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.renameSync(candidate.results.get(name).handoffPath, target);
  };
  let discardReason;
  manager.discardHandoffPrewrite = (_id, reason) => { discarded += 1; discardReason = reason; };
  runtime.adoptSession = () => false;
  const result = await washSession(manager, 'washer', { onProgress: () => {}, now: () => STARTED_AT });
  assert.equal(result.status, 'fallback');
  assert.equal(discarded, 1);
  assert.equal(discardReason, 'forge_failed');
});

test('a busy switch to the washed session waits until the window frees up', async t => {
  const { manager, runtime, calls } = harness(t);
  const switchNow = runtime.switchSession.bind(runtime);
  let busyReplies = 0;
  runtime.switchSession = (localSessionId, reason, token) => {
    if (busyReplies < 2) {
      busyReplies += 1;
      return { ok: false, reason: 'busy' };
    }
    return switchNow(localSessionId, reason, token);
  };
  const result = await washSession(manager, 'washer', {
    onProgress: () => {}, now: () => STARTED_AT, timeoutMs: 5000,
  });
  assert.equal(result.status, 'done');
  assert.equal(busyReplies, 2);
  assert.equal(calls.switches.length, 1);
  assert.equal(result.localSessionId, calls.switches[0].localSessionId);
  assert.notEqual(result.localSessionId, 'local-old');
});

test('a switch still busy at the wash time limit fails and logs the step and cause', async t => {
  const { manager, runtime, calls } = harness(t);
  const logs = [];
  manager._say = (level, message) => logs.push({ level, message });
  runtime.switchSession = (localSessionId, reason) => {
    calls.switches.push({ localSessionId, reason });
    return { ok: false, reason: 'busy' };
  };
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: STARTED_AT });
  let settled = false;
  const wash = washSession(manager, 'washer', {
    onProgress: () => {}, now: () => STARTED_AT, timeoutMs: 700,
  }).then(result => { settled = true; return result; });
  await flush();
  assert.equal(calls.switches.length, 1);
  t.mock.timers.tick(499);
  await flush();
  assert.equal(calls.switches.length, 1, 'no retry before 500ms');
  assert.equal(settled, false);
  t.mock.timers.tick(1);
  await flush();
  assert.equal(calls.switches.length, 2, 'retried at 500ms');
  t.mock.timers.tick(199);
  await flush();
  assert.equal(settled, false, 'still waiting before the deadline');
  t.mock.timers.tick(1);
  await flush();
  assert.equal(settled, true, 'gave up at the 700ms deadline without a full retry pause');
  const result = await wash;
  assert.equal(result.status, 'fallback');
  assert.equal(result.reason, 'forge_failed');
  t.mock.timers.tick(500);
  await flush();
  assert.equal(calls.switches.length, 2, 'never retried at or after the deadline');
  const line = logs.find(entry => entry.message.includes('forge_failed'));
  assert.equal(line?.level, 'warn');
  assert.match(line.message, /switch: busy after waiting \d+ms/);
});

test('a switch that frees up only after the deadline is not taken', async t => {
  const { manager, runtime, calls } = harness(t);
  const logs = [];
  manager._say = (level, message) => logs.push({ level, message });
  let attempts = 0;
  runtime.switchSession = (localSessionId, reason) => {
    attempts += 1;
    calls.switches.push({ localSessionId, reason });
    return attempts === 1 ? { ok: false, reason: 'busy' } : { ok: true, localSessionId, sessionId: 'late', previous: 'old-local' };
  };
  // Frozen clock: a stalled event loop on a busy machine no longer eats this
  // deadline (the old real-clock `elapsed < 400` flipped under full-suite load:
  // the handoff write stalled past the 40ms line and the wash reported 'timeout'
  // before the switch was ever retried). The deadline still means the same:
  // once it has passed, a late-freeing switch is not taken.
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: STARTED_AT });
  let settled = false;
  const wash = washSession(manager, 'washer', {
    onProgress: () => {}, now: () => STARTED_AT, timeoutMs: 40,
  }).then(result => { settled = true; return result; });
  await flush();
  assert.equal(attempts, 1, 'first switch tried right after the handoff write');
  assert.equal(settled, false, 'parked in the retry pause before the deadline');
  t.mock.timers.tick(39);
  await flush();
  assert.equal(settled, false, 'still waiting before the deadline');
  t.mock.timers.tick(1);
  await flush();
  assert.equal(settled, true, 'gave up at the 40ms deadline');
  const result = await wash;
  assert.equal(result.status, 'fallback');
  assert.equal(result.reason, 'forge_failed');
  assert.equal(attempts, 1, 'no switch once the 40ms deadline has passed');
  t.mock.timers.tick(500);
  await flush();
  assert.equal(attempts, 1, 'never retried at or after the deadline');
  const line = logs.find(entry => entry.message.includes('forge_failed'));
  assert.match(line?.message ?? '', /switch: busy after waiting 40ms$/,
    'gave up at the deadline itself, not after a full retry pause');
});

test('time spent writing the handoff counts toward the deadline the switch retries share', async t => {
  const { manager, runtime, calls } = harness(t, { memory: { library: false, recall: true }, background: async ({ message }) => {
    const target = message.match(/存到 (.+?)。/)[1];
    await new Promise(resolve => setTimeout(resolve, 400));
    fs.writeFileSync(target, 'fresh block');
    fs.utimesSync(target, new Date(STARTED_AT + 1000), new Date(STARTED_AT + 1000));
    return { text: 'done' };
  } });
  const logs = [];
  manager._say = (level, message) => logs.push({ level, message });
  const switchNow = runtime.switchSession.bind(runtime);
  let busyReplies = 0;
  runtime.switchSession = (localSessionId, reason, token) => {
    if (busyReplies < 2) {
      busyReplies += 1;
      return { ok: false, reason: 'busy' };
    }
    return switchNow(localSessionId, reason, token);
  };
  // Frozen clock, same reason as the deadline test above: the old real-clock
  // `elapsed >= 950 && elapsed < 1300` had a 300ms window that a busy machine
  // stalls straight through. What is pinned instead: the write's 400ms lands
  // inside the shared budget, the two busy replies happen at 400ms and 900ms,
  // and the wash gives up at exactly the 1000ms deadline.
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: STARTED_AT });
  let settled = false;
  const wash = washSession(manager, 'washer', {
    onProgress: () => {}, now: () => STARTED_AT, timeoutMs: 1000,
  }).then(result => { settled = true; return result; });
  await flush();
  assert.equal(settled, false, 'handoff write still in flight');
  t.mock.timers.tick(399);
  await flush();
  assert.equal(busyReplies, 0, 'no switch before the write lands');
  t.mock.timers.tick(1);
  await flush();
  assert.equal(busyReplies, 1, 'busy at 400ms, right after the write');
  t.mock.timers.tick(499);
  await flush();
  assert.equal(busyReplies, 1, 'no retry before the 500ms switch pause');
  t.mock.timers.tick(1);
  await flush();
  assert.equal(busyReplies, 2, 'busy again at 900ms');
  t.mock.timers.tick(99);
  await flush();
  assert.equal(settled, false, 'still waiting before the shared deadline');
  t.mock.timers.tick(1);
  await flush();
  assert.equal(settled, true, 'gave up at the 1000ms deadline; the third try would land past it');
  const result = await wash;
  assert.equal(result.status, 'fallback');
  assert.equal(result.reason, 'forge_failed');
  assert.equal(calls.switches.length, 0);
  const line = logs.find(entry => entry.message.includes('forge_failed'));
  assert.match(line?.message ?? '', /switch: busy after waiting 600ms$/,
    'the 400ms write counted toward the shared deadline');
});

test('forge failures log the step: a write error keeps its message, a non-busy switch is not retried', async t => {
  const writing = harness(t);
  const writeLogs = [];
  writing.manager._say = (level, message) => writeLogs.push({ level, message });
  const written = await washSession(writing.manager, 'washer', {
    onProgress: () => {}, now: () => STARTED_AT, timeoutMs: 1000,
    toClaudeCodeSession: () => { throw new Error('ORANGE-LANTERN-WRITE'); },
  });
  assert.equal(written.reason, 'forge_failed');
  assert.match(writeLogs.find(entry => entry.message.includes('forge_failed')).message,
    /write: ORANGE-LANTERN-WRITE/);

  const missing = harness(t);
  const switchLogs = [];
  missing.manager._say = (level, message) => switchLogs.push({ level, message });
  missing.runtime.switchSession = (localSessionId, reason) => {
    missing.calls.switches.push({ localSessionId, reason });
    return { ok: false, reason: 'not_found' };
  };
  const switched = await washSession(missing.manager, 'washer', {
    onProgress: () => {}, now: () => STARTED_AT, timeoutMs: 5000,
  });
  assert.equal(switched.reason, 'forge_failed');
  assert.equal(missing.calls.switches.length, 1);
  assert.match(switchLogs.find(entry => entry.message.includes('forge_failed')).message,
    /switch: not_found$/);
});

test('automatic wash sends the opening reminder only after switching to the new session', async t => {
  const { manager, calls } = harness(t, { background: async ({ message }) => {
    if (!message.match(/存到 /)) return { text: 'opening reminder delivered' };
    const target = message.match(/存到 (.+?)。/)[1];
    fs.writeFileSync(target, 'Remember the amber mailbox and continue the unfinished map.');
    fs.utimesSync(target, new Date(STARTED_AT + 1000), new Date(STARTED_AT + 1000));
    return { text: 'block written' };
  } });

  const result = await washSession(manager, 'washer', {
    auto: true, onProgress: () => {}, now: () => STARTED_AT, timeoutMs: 1000,
  });

  assert.equal(result.status, 'done');
  assert.deepEqual(calls.sequence, ['handoff', 'handoff', 'switch', 'end-session-change', 'opening-reminder']);
  assert.deepEqual(calls.endOptions, { opening: true });
  assert.equal(calls.background.length, 3);
  assert.deepEqual(calls.background[2].options, { showReply: true, caller: 'wash' });
  assert.equal(
    calls.background[2].message,
    fs.readFileSync(path.join(__dirname, '..', 'kit', 'seat', 'opening-message.md'), 'utf8'),
  );
});

test('rotate wash skips the auto claim and settles after queueing the opening reminder', async t => {
  let releaseOpening;
  const opening = new Promise(resolve => { releaseOpening = resolve; });
  t.after(() => releaseOpening());
  const { manager, calls } = harness(t, { background: async ({ message }) => {
    if (!message.match(/存到 /)) return opening;
    const target = message.match(/存到 (.+?)。/)[1];
    fs.writeFileSync(target, 'Remember the amber mailbox and continue the unfinished map.');
    fs.utimesSync(target, new Date(STARTED_AT + 1000), new Date(STARTED_AT + 1000));
    return { text: 'block written' };
  } });

  let claims = 0;
  manager.runtime('washer').claimAutoWash = () => { claims += 1; return { ok: true }; };
  const work = washSession(manager, 'washer', {
    auto: true, rotate: true, onProgress: () => {}, now: () => STARTED_AT, timeoutMs: 1000,
  });
  for (let pass = 0; pass < 10 && calls.background.length < 3; pass++) await flush();
  let settled = false;
  work.then(() => { settled = true; });
  await flush();

  assert.equal(settled, true, 'the opening turn continues after rotate itself settles');
  const result = await work;
  assert.equal(result.status, 'done');
  assert.equal(claims, 0);
  assert.deepEqual(calls.sequence, ['handoff', 'handoff', 'switch', 'end-session-change', 'opening-reminder']);
  assert.deepEqual(calls.endOptions, { opening: true });
  assert.equal(calls.background.length, 3);
  assert.deepEqual(calls.background[2].options, { showReply: true, caller: 'wash' });
  assert.equal(
    calls.background[2].message,
    fs.readFileSync(path.join(__dirname, '..', 'kit', 'seat', 'opening-message.md'), 'utf8'),
  );
  releaseOpening();
});

test('a real rotate is verified while its opening turn runs and a second request stays queued', async t => {
  const { procs, cfg, runtime } = automaticHarness(t);
  const first = runtime.send('first', { source: 'dm' });
  procs[0].say({ type: 'system', subtype: 'init', session_id: 'opening-original' });
  procs[0].say({ type: 'result', result: 'done', session_id: 'opening-original' });
  await first;
  writeClaudeRecord(cfg, 'opening-original');

  assert.deepEqual(runtime.rotate(), { queued: false, rotating: true });
  await flush();
  const target = runtime.currentJob.message.match(/存到 (.+?)。/)[1];
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, WORK_HANDOFF);
  const future = new Date(Date.now() + 1000);
  fs.utimesSync(target, future, future);
  procs[0].say({ type: 'result', result: 'written', session_id: 'opening-original' });
  for (let pass = 0; pass < 20 && runtime.status().rotationStatus !== 'verified'; pass++) await flush();

  assert.equal(runtime.status().rotationStatus, 'verified');
  assert.equal(runtime.rotationPerforming(), false);
  assert.equal(runtime.currentJob.opts.caller, 'wash');
  assert.deepEqual(runtime.rotate(), { queued: true });
  assert.equal(runtime.status().rotateQueued, true);
});

test('manual wash has a dedicated no-opening-reminder assertion', async t => {
  const { manager, calls } = harness(t);

  const result = await washSession(manager, 'washer', {
    onProgress: () => {}, now: () => STARTED_AT, timeoutMs: 1000,
  });

  assert.equal(result.status, 'done');
  assert.equal(calls.background.some(call => call.options.showReply === true), false);
  assert.equal(calls.sequence.includes('opening-reminder'), false);
  assert.deepEqual(calls.endOptions, { opening: false });
});

test('an opening reminder delivery failure does not undo or retry a successful automatic wash', async t => {
  const messages = [];
  const { manager, calls } = harness(t, { background: async ({ message }) => {
    if (!message.match(/存到 /)) throw new Error('window gone');
    const target = message.match(/存到 (.+?)。/)[1];
    fs.writeFileSync(target, 'Remember the amber mailbox and continue the unfinished map.');
    fs.utimesSync(target, new Date(STARTED_AT + 1000), new Date(STARTED_AT + 1000));
    return { text: 'block written' };
  } });
  manager._say = (level, message) => messages.push({ level, message });

  const result = await washSession(manager, 'washer', {
    auto: true, onProgress: () => {}, now: () => STARTED_AT, timeoutMs: 1000,
  });

  assert.equal(result.status, 'done');
  assert.equal(calls.background.length, 3);
  assert.ok(messages.some(message => (
    message.level === 'warn' && message.message === 'automatic wash opening reminder failed: window gone'
  )));
});

test('wash asks once for a missing handoff to be rewritten and uses the second file', async t => {
  let attempts = 0;
  let handoffPath;
  const { manager, calls } = harness(t, {
    runner: 'pi', memory: { library: false, recall: true },
    background: async ({ message }) => {
      attempts += 1;
      if (attempts === 1) {
        handoffPath = message.match(/存到 (.+?)。/)[1];
        return { text: 'forgot' };
      }
      assert.equal(message, `【App 的提醒，不是她说的话】交接没写成：没有写出文件。照前面那段重写一份，存到：${handoffPath}。写完就好，不用再回复别的。`);
      fs.writeFileSync(handoffPath, 'second handoff');
      fs.utimesSync(handoffPath, new Date(STARTED_AT + 1000), new Date(STARTED_AT + 1000));
      return { text: 'rewritten' };
    },
  });
  const progress = [];

  const result = await washSession(manager, 'washer', {
    onProgress: event => progress.push(event), now: () => STARTED_AT, timeoutMs: 1000,
  });

  assert.equal(result.status, 'done');
  assert.equal(calls.background.length, 2);
  assert.deepEqual(progress, [
    { type: 'wash', phase: 'start' },
    { type: 'wash', phase: 'rewrite', reason: 'no_file' },
    { type: 'wash', phase: 'done', localSessionId: result.localSessionId },
  ]);
  assert.match(fs.readFileSync(handoffPath, 'utf8'), /^> 会话 .*\nsecond handoff$/);
});

test('wash rewrites only once when both handoff attempts are missing', async t => {
  const { manager, calls } = harness(t, { background: async () => ({ text: 'forgot' }) });
  const progress = [];

  const result = await washSession(manager, 'washer', {
    onProgress: event => progress.push(event), now: () => STARTED_AT, timeoutMs: 1000,
  });

  assert.equal(result.status, 'fallback');
  assert.equal(result.reason, 'no_file');
  assert.equal(calls.background.length, 2);
  assert.deepEqual(progress, [
    { type: 'wash', phase: 'start' },
    { type: 'wash', phase: 'rewrite', reason: 'no_file' },
    { type: 'wash', phase: 'fallback', reason: 'no_file' },
  ]);
});

test('handoff rewrite shares the original timeout instead of starting another timer', async t => {
  let attempts = 0;
  const { manager } = harness(t, {
    background: async () => {
      attempts += 1;
      if (attempts === 1) return { text: 'forgot' };
      return new Promise(() => {});
    },
  });
  // Mock 钟（同 :1131/:1167）：真钟 10ms 在忙机器上会在第二发重写排上之前就到点，
  // attempts 被吃成 1（六份并跑负载下翻过一回）。数的从真计时器换成 mock 计时器：
  // 重写那发照样要共用原先那只，不开新表。
  const realSetTimeout = global.setTimeout;
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: STARTED_AT });
  const mockSetTimeout = global.setTimeout;
  let timers = 0;
  global.setTimeout = (...args) => {
    timers += 1;
    return mockSetTimeout(...args);
  };
  t.after(() => { global.setTimeout = realSetTimeout; });

  const wash = washSession(manager, 'washer', {
    onProgress: () => {}, now: () => STARTED_AT, timeoutMs: 10,
  });
  for (let i = 0; i < 10 && attempts < 2; i++) await flush();
  assert.equal(attempts, 2, '钟没走：第一发写坏以后重写那发排上了');
  t.mock.timers.tick(10);
  const result = await wash;

  assert.equal(result.status, 'fallback');
  assert.equal(result.reason, 'timeout');
  assert.equal(attempts, 2);
  assert.equal(timers, 1);
});

test('a live side window\'s washed summary leads with the App\'s identity line; a collected one does not', async t => {
  const readSummary = async (side) => {
    const { config, manager } = harness(t, { runner: 'pi', compactKind: 'work' });
    Object.assign(config, { displayName: '示例乙 · 壳子 · 选一台当家', mouseName: '示例乙', side });
    const result = await washSession(manager, 'washer', {
      onProgress: () => {}, now: () => STARTED_AT, timeoutMs: 1000,
    });
    assert.equal(result.status, 'done');
    const forged = path.join(config.pi.sessionDir, `${result.sessionId}.jsonl`);
    return fs.readFileSync(forged, 'utf8').trim().split('\n').map(line => JSON.parse(line))
      .find(row => row.type === 'compaction').summary;
  };
  const side = { parent: 'main-window', branch: '示例乙 · 壳子 · 选一台当家', parentThread: '壳子 · 选一台当家' };

  const live = await readSummary(side);
  assert.ok(live.startsWith('你是「示例乙 · 壳子 · 选一台当家」——「示例乙」在「壳子 · 选一台当家」这条主线下拿着分支「示例乙 · 壳子 · 选一台当家」的副窗。'
    + '交接里写的身份和这句对不上时，以这句为准。\n\nRemember the amber mailbox'), live.slice(0, 200));

  const collected = await readSummary({ ...side, collected: true });
  assert.ok(collected.startsWith('Remember the amber mailbox'), collected.slice(0, 200));
  assert.equal(collected.includes('的副窗。'), false);
});

for (const runner of ['pi', 'claude']) {
  test(`${runner} wash appends the old record path and shared recall fallback to the forged summary`, async t => {
    const {
      root, config, manager, oldRecordFile, newRecordFile,
    } = harness(t, { runner, compactKind: 'work' });
    const result = await washSession(manager, 'washer', {
      onProgress: () => {}, now: () => STARTED_AT, timeoutMs: 1000,
    });

    assert.equal(result.status, 'done');
    const forged = runner === 'pi'
      ? path.join(config.pi.sessionDir, `${result.sessionId}.jsonl`)
      : path.join(
        config.claudeHome, 'projects', path.resolve(root).replace(/[^A-Za-z0-9]/g, '-'),
        `${result.sessionId}.jsonl`,
      );
    const rows = fs.readFileSync(forged, 'utf8').trim().split('\n').map(line => JSON.parse(line));
    const summary = runner === 'pi'
      ? rows.find(row => row.type === 'compaction').summary
      : rows.find(row => row.isCompactSummary).message.content;
    const handoffDirectory = path.join(root, '.mousecrew', 'handoff', 'washer');
    const handoff = path.join(handoffDirectory, fs.readdirSync(handoffDirectory)[0]);
    const shared = fs.readFileSync(
      path.join(__dirname, '..', 'kit', 'seat', 'recall-fallback.md'), 'utf8',
    ).trimEnd().replaceAll('{{full}}', handoff);
    assert.equal(summary, [
      'Remember the amber mailbox and continue the unfinished map.',
      '',
      `这份交接的文件在：${handoff}。上一个会话的完整记录在：${oldRecordFile}。`,
      '先核一遍现场再接着做；结果还不知道的动作先查，不直接重做。',
      shared,
    ].join('\n'));
    assert.equal(summary.includes(newRecordFile), false);
    assert.doesNotMatch(summary, /fresh session/i);
    const stored = fs.readFileSync(handoff, 'utf8');
    if (runner === 'pi') {
      assert.match(stored,
        /^> 会话 .* · 完整记录 .*\nRemember the amber mailbox and continue the unfinished map\.$/);
    } else {
      assert.equal(stored, 'Remember the amber mailbox and continue the unfinished map.');
    }
  });
}

test('wash summary stops before the exact details heading while the handoff file stays complete', async t => {
  const uniqueDetail = 'DETAIL-ONLY-PINECONE';
  const { root, manager } = harness(t, {
    compactKind: 'work',
    background: async ({ message }) => {
      const target = message.match(/存到 (.+?)。/)[1];
      fs.writeFileSync(target, `## 正在做\ncontinue here\n\n## 手上的事·详情\n${uniqueDetail}\n`);
      fs.utimesSync(target, new Date(STARTED_AT + 1000), new Date(STARTED_AT + 1000));
      return { text: 'done' };
    },
  });
  let summary;

  const result = await washSession(manager, 'washer', {
    onProgress: () => {}, now: () => STARTED_AT, timeoutMs: 1000,
    toClaudeCodeSession: (_conversation, options) => {
      summary = options.summary;
      return { sessionId: 'forged-session' };
    },
  });

  assert.equal(result.status, 'done');
  assert.equal(summary.startsWith('## 正在做\ncontinue here\n\n这份交接的文件在'), true);
  assert.equal(summary.includes('## 手上的事·详情'), false);
  assert.equal(summary.includes(uniqueDetail), false);
  const handoffDirectory = path.join(root, '.mousecrew', 'handoff', 'washer');
  const handoff = path.join(handoffDirectory, fs.readdirSync(handoffDirectory)[0]);
  assert.match(fs.readFileSync(handoff, 'utf8'), new RegExp(uniqueDetail));
});

test('a handoff written by a failed wash is not named in the next wash prompt', async t => {
  const opening = path.join(os.tmpdir(), 'true-opening-handoff.md');
  let attempt = 0;
  const { manager, calls } = harness(t, {
    openingHandoffFile: opening,
    background: async ({ message }) => {
      const target = message.match(/存到 (.+?)。/)[1];
      fs.writeFileSync(target, `attempt ${++attempt}`);
      fs.utimesSync(target, new Date(STARTED_AT + attempt * 2000), new Date(STARTED_AT + attempt * 2000));
      return { text: 'done' };
    },
  });
  const first = await washSession(manager, 'washer', {
    onProgress: () => {}, now: () => STARTED_AT, timeoutMs: 1000,
    toClaudeCodeSession: () => { throw new Error('synthetic forge failure'); },
  });
  const failedHandoff = calls.background[0].message.match(/存到 (.+?)。/)[1];
  assert.equal(first.status, 'fallback');

  const second = await washSession(manager, 'washer', {
    onProgress: () => {}, now: () => STARTED_AT + 2000, timeoutMs: 1000,
    toClaudeCodeSession: () => ({ sessionId: 'forged-session' }),
  });

  assert.equal(second.status, 'done');
  assert.equal(calls.background[1].message.includes('上一份在：'), false);
  assert.equal(calls.background[1].message.includes(opening), false);
  assert.equal(calls.background[1].message.includes(failedHandoff), false);
});

test('after runtime restart the next wash prompt does not name the opening handoff', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mousecrew-wash-opening-restart-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const cfg = normalizeAgent({
    id: 'washer', transport: 'local', runner: 'claude', workDir: root,
    claudeHome: path.join(root, 'claude-home'), compactKind: 'work',
  });
  const opening = path.join(root, '.mousecrew', 'handoff', 'washer', 'opening.md');
  const first = new AgentRuntime(cfg, { dataDir: root });
  first.adoptSession('opened-session', null, 'claude', opening);
  const opened = first.sessions.find(entry => entry.sessionId === 'opened-session');
  assert.equal(first.switchSession(opened.localSessionId, 'wash').ok, true);
  first.destroy();

  const resumed = new AgentRuntime(cfg, { dataDir: root });
  t.after(() => resumed.destroy());
  const oldRecord = resumed.currentSessionFile();
  fs.mkdirSync(path.dirname(oldRecord), { recursive: true });
  fs.writeFileSync(oldRecord, 'old record\n');
  let prompt;
  const manager = {
    get: () => cfg,
    runtime: () => resumed,
    _say: () => {},
    async sendBackgroundMessage(_id, message) {
      prompt = message;
      const target = message.match(/存到 (.+?)。/)[1];
      fs.writeFileSync(target, 'continue after restart');
      fs.utimesSync(target, new Date(STARTED_AT + 1000), new Date(STARTED_AT + 1000));
      return { text: 'done' };
    },
  };

  const result = await washSession(manager, 'washer', {
    onProgress: () => {}, now: () => STARTED_AT, timeoutMs: 1000,
  });

  assert.equal(result.status, 'done');
  assert.equal(prompt.includes('上一份在：'), false);
  assert.equal(prompt.includes(opening), false);
});

test('wash prompt names no compact path and archives live blocks', async t => {
  const opening = path.join(os.tmpdir(), 'opening-handoff.md');
  const { root, manager, calls } = harness(t, { openingHandoffFile: opening });
  const compactDirectory = path.join(root, '.mousecrew', 'compact', 'washer');
  const retiredDirectory = path.join(compactDirectory, 'retired', 'earlier-wash');
  fs.mkdirSync(retiredDirectory, { recursive: true });
  const older = path.join(compactDirectory, 'older.md');
  const newest = path.join(compactDirectory, 'newest.md');
  const retired = path.join(retiredDirectory, 'retired-newer.md');
  for (const file of [older, newest, retired]) fs.writeFileSync(file, path.basename(file));
  fs.utimesSync(older, new Date(1000), new Date(1000));
  fs.utimesSync(newest, new Date(2000), new Date(2000));
  fs.utimesSync(retired, new Date(3000), new Date(3000));

  const result = await washSession(manager, 'washer', {
    onProgress: () => {}, now: () => STARTED_AT, timeoutMs: 1000,
  });

  assert.equal(result.status, 'done');
  assert.equal(calls.background[0].message.includes('上一份在：'), false);
  assert.equal(calls.background[0].message.includes(newest), false);
  assert.equal(calls.background[0].message.includes(retired), false);
  assert.equal(calls.background[0].message.includes(opening), false);
  assert.deepEqual(fs.readdirSync(compactDirectory), ['retired']);
  assert.deepEqual(
    fs.readdirSync(path.join(compactDirectory, 'retired', '2026-10-01T01-02-03-000Z')).sort(),
    ['newest.md', 'older.md'],
  );
});

for (const openingHandoffFile of [path.join(os.tmpdir(), 'opening-handoff.md'), null]) {
  test(`wash prompt omits the previous handoff when the opening is ${openingHandoffFile ? 'known' : 'unknown'}`, async t => {
    const { manager, calls } = harness(t, { openingHandoffFile });
    const result = await washSession(manager, 'washer', {
      onProgress: () => {}, now: () => STARTED_AT, timeoutMs: 1000,
    });
    assert.equal(result.status, 'done');
    assert.equal(calls.background[0].message.includes('上一份在：'), false);
    if (openingHandoffFile) assert.equal(calls.background[0].message.includes(openingHandoffFile), false);
  });
}

test('a failed wash leaves compact blocks live', async t => {
  const { root, manager } = harness(t, { background: async () => {} });
  const compactDirectory = path.join(root, '.mousecrew', 'compact', 'washer');
  fs.mkdirSync(compactDirectory, { recursive: true });
  const block = path.join(compactDirectory, 'keep.md');
  fs.writeFileSync(block, 'keep');

  const result = await washSession(manager, 'washer', {
    onProgress: () => {}, now: () => STARTED_AT, timeoutMs: 1000,
  });

  assert.equal(result.status, 'fallback');
  assert.equal(fs.readFileSync(block, 'utf8'), 'keep');
  assert.equal(fs.existsSync(path.join(compactDirectory, 'retired')), false);
});

test('an archive move failure logs once without failing a successful wash', async t => {
  const { root, manager } = harness(t);
  const compactDirectory = path.join(root, '.mousecrew', 'compact', 'washer');
  fs.mkdirSync(compactDirectory, { recursive: true });
  fs.writeFileSync(path.join(compactDirectory, 'block.md'), 'block');
  const messages = [];
  manager._say = (level, message) => messages.push({ level, message });
  const fsImpl = new Proxy(fs, {
    get(target, property) {
      if (property === 'renameSync') return (from, to) => {
        if (to.includes(`${path.sep}retired${path.sep}`)) throw new Error('synthetic archive failure');
        return target.renameSync(from, to);
      };
      const value = target[property];
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });

  const result = await washSession(manager, 'washer', {
    fs: fsImpl, onProgress: () => {}, now: () => STARTED_AT, timeoutMs: 1000,
  });

  assert.equal(result.status, 'done');
  const archiveWarnings = messages.filter(message => /synthetic archive failure/.test(message.message));
  assert.equal(archiveWarnings.length, 1);
  assert.equal(archiveWarnings[0].level, 'warn');
});

test('a fallback handoff header failure logs once and still completes the wash', async t => {
  const { root, manager } = harness(t, { runner: 'pi', memory: { library: false, recall: true } });
  const messages = [];
  manager._say = (level, message) => messages.push({ level, message });
  const fsImpl = new Proxy(fs, {
    get(target, property) {
      if (property === 'renameSync') return (from, to) => {
        if (from.endsWith('.header')) throw new Error('synthetic header failure');
        return target.renameSync(from, to);
      };
      const value = target[property];
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });

  const result = await washSession(manager, 'washer', {
    fs: fsImpl, onProgress: () => {}, now: () => STARTED_AT, timeoutMs: 1000,
  });

  assert.equal(result.status, 'done');
  assert.equal(messages.filter(row => row.message.includes('wash handoff header failed')).length, 1);
  const directory = path.join(root, '.mousecrew', 'handoff', 'washer');
  const handoff = fs.readFileSync(path.join(directory, fs.readdirSync(directory)[0]), 'utf8');
  assert.equal(handoff, 'Remember the amber mailbox and continue the unfinished map.');
});

test('the forked-prewrite prompt never carries the self-write sentence', async (t) => {
  const { config, runtime, calls } = harness(t);
  const request = washSession.createHandoffRequest(config, runtime, {
    fsImpl: fs, now: () => STARTED_AT,
  });
  assert.ok(!request.prompt.includes('手上没做完的先别做'));
  assert.equal(calls.background.length, 0);
});

test('an unavailable recall fallback template uses the existing wash failure branch', async t => {
  const { root, manager, calls } = harness(t);
  const appRoot = path.join(root, 'incomplete-app');
  const seat = path.join(appRoot, 'kit', 'seat');
  fs.mkdirSync(seat, { recursive: true });
  fs.copyFileSync(path.join(__dirname, '..', 'kit', 'seat', 'wash-message.md'), path.join(seat, 'wash-message.md'));

  const result = await washSession(manager, 'washer', {
    appRoot, onProgress: () => {}, now: () => STARTED_AT, timeoutMs: 1000,
  });

  assert.equal(result.status, 'fallback');
  assert.equal(result.reason, 'wash_failed');
  assert.equal(calls.newSession, 1);
});

test('an unreadable recall fallback template also uses the existing wash failure branch', async t => {
  const { manager, calls } = harness(t);
  const fsImpl = new Proxy(fs, {
    get(target, property) {
      if (property === 'readFileSync') return (file, ...args) => {
        if (file.endsWith('recall-fallback.md')) {
          const error = new Error('permission denied');
          error.code = 'EACCES';
          throw error;
        }
        return target.readFileSync(file, ...args);
      };
      const value = target[property];
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });

  const result = await washSession(manager, 'washer', {
    fs: fsImpl, onProgress: () => {}, now: () => STARTED_AT, timeoutMs: 1000,
  });

  assert.equal(result.status, 'fallback');
  assert.equal(result.reason, 'wash_failed');
  assert.equal(calls.newSession, 1);
});

test('a missing old conversation file refuses to forge a misleading handoff', async t => {
  const { root, manager, runtime, calls } = harness(t);
  runtime.currentSessionFile = () => path.join(root, 'missing-old-session.jsonl');

  const result = await washSession(manager, 'washer', {
    onProgress: () => {}, now: () => STARTED_AT, timeoutMs: 1000,
  });

  assert.equal(result.status, 'fallback');
  assert.equal(result.reason, 'record_file_unavailable');
  assert.equal(calls.newSession, 1);
});

for (const runner of ['pi', 'claude']) {
  test(`${runner} unusable native tail completes empty and logs the omission`, async t => {
    const { manager, oldRecordFile, calls } = harness(t, { runner });
    const logs = [];
    manager._say = (level, message) => logs.push({ level, message });
    const rows = runner === 'pi'
      ? [
        { type: 'session', version: 3, id: 'pi-session' },
        { type: 'message', id: 'orphan-result', parentId: null, message: { role: 'toolResult', content: [] } },
        { type: 'message', id: 'orphan-result', parentId: 'orphan-result', message: { role: 'toolResult', content: [] } },
      ]
      : [{
        type: 'user', uuid: 'orphan-result', parentUuid: null, isMeta: false,
        message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'missing', content: 'RESULT' }] },
      }];
    fs.writeFileSync(oldRecordFile, `${rows.map(row => JSON.stringify(row)).join('\n')}\n`);

    const result = await washSession(manager, 'washer', {
      onProgress: () => {}, now: () => STARTED_AT, timeoutMs: 1000,
    });

    assert.equal(result.status, 'done');
    assert.equal(calls.newSession, 0);
    assert.equal(logs.length, 1);
    assert.equal(logs[0].level, 'warn');
    const expectedReason = runner === 'pi'
      ? 'Pi session entry id is duplicated'
      : 'no legal message start';
    assert.match(logs[0].message, new RegExp(
      `^wash session tail unavailable \\(${runner}\\): .*${expectedReason}.*; no prior transcript retained$`,
    ));
  });
}

test('wash captures the native tail before sending the handoff turn', async t => {
  const { root, config, manager, oldRecordFile } = harness(t, {
    runner: 'claude', compactKind: 'work',
    background: async ({ message }) => {
      const target = message.match(/存到 (.+?)。/)[1];
      fs.writeFileSync(oldRecordFile, [
        { type: 'user', uuid: 'late-user', parentUuid: null, isMeta: false, message: { role: 'user', content: 'HANDOFF-MUST-NOT-ENTER' } },
      ].map(JSON.stringify).join('\n') + '\n');
      fs.writeFileSync(target, 'continue after handoff');
      fs.utimesSync(target, new Date(STARTED_AT + 1000), new Date(STARTED_AT + 1000));
      return { text: 'done' };
    },
  });
  fs.writeFileSync(oldRecordFile, [
    { type: 'user', uuid: 'old-user', parentUuid: null, isMeta: false, message: { role: 'user', content: 'OLD-BEFORE-HANDOFF' } },
    { type: 'assistant', uuid: 'old-assistant', parentUuid: 'old-user', isMeta: false, message: { role: 'assistant', content: [{ type: 'text', text: 'OLD-ANSWER' }] } },
  ].map(JSON.stringify).join('\n') + '\n');

  const result = await washSession(manager, 'washer', {
    onProgress: () => {}, now: () => STARTED_AT, timeoutMs: 1000,
  });
  assert.equal(result.status, 'done');
  const forged = path.join(
    config.claudeHome, 'projects', path.resolve(root).replace(/[^A-Za-z0-9]/g, '-'),
    `${result.sessionId}.jsonl`,
  );
  const output = fs.readFileSync(forged, 'utf8').trim().split('\n').map(JSON.parse);
  assert.deepEqual(output.slice(0, 2).map(row => row.message.content), [
    'OLD-BEFORE-HANDOFF', [{ type: 'text', text: 'OLD-ANSWER' }],
  ]);
  assert.equal(output.some(row => JSON.stringify(row).includes('HANDOFF-MUST-NOT-ENTER')), false);
  assert.deepEqual(output.map(row => row.type), ['user', 'assistant', 'system', 'user']);
});

test('Pi wash forges the canonical working directory that its resumed process sees', async (t) => {
  const { root, config, manager } = harness(t, { runner: 'pi' });
  const realWorkDir = path.join(root, 'real-work');
  const linkedWorkDir = path.join(root, 'linked-work');
  fs.mkdirSync(realWorkDir);
  fs.symlinkSync(realWorkDir, linkedWorkDir);
  config.workDir = linkedWorkDir;
  config.pi.sessionDir = path.join(realWorkDir, '.mousecrew', 'sessions', 'washer');

  const result = await washSession(manager, 'washer', {
    onProgress: () => {}, now: () => STARTED_AT, timeoutMs: 1000,
  });

  assert.equal(result.status, 'done');
  const forged = path.join(config.pi.sessionDir, `${result.sessionId}.jsonl`);
  const header = JSON.parse(fs.readFileSync(forged, 'utf8').split('\n')[0]);
  assert.equal(header.cwd, fs.realpathSync(linkedWorkDir));
});

for (const { name, reason, background, options = {} } of [
  { name: 'missing block', reason: 'no_file', background: async () => ({ text: 'done' }) },
  {
    name: 'empty block', reason: 'empty_file',
    background: async ({ message }) => {
      const target = (message.match(/存到 (.+?)。/) || message.match(/存到：(.+?)。写完/))[1];
      fs.writeFileSync(target, '');
      return { text: 'done' };
    },
  },
  {
    name: 'non-file block', reason: 'invalid_file',
    background: async ({ message }) => {
      const target = (message.match(/存到 (.+?)。/) || message.match(/存到：(.+?)。写完/))[1];
      fs.mkdirSync(target, { recursive: true });
      return { text: 'done' };
    },
  },
  {
    name: 'stale block', reason: 'stale_file',
    background: async ({ message }) => {
      const target = (message.match(/存到 (.+?)。/) || message.match(/存到：(.+?)。写完/))[1];
      fs.writeFileSync(target, 'old block');
      fs.utimesSync(target, new Date(STARTED_AT - 1000), new Date(STARTED_AT - 1000));
      return { text: 'done' };
    },
  },
  {
    name: 'forge error', reason: 'forge_failed',
    background: async ({ message }) => {
      const target = message.match(/存到 (.+?)。/)[1];
      fs.writeFileSync(target, 'fresh block');
      fs.utimesSync(target, new Date(STARTED_AT + 1000), new Date(STARTED_AT + 1000));
      return { text: 'done' };
    },
    options: { toClaudeCodeSession: () => { throw new Error('synthetic forge failure'); } },
  },
  {
    name: 'timeout', reason: 'timeout',
    background: async () => new Promise(() => {}), options: { timeoutMs: 5 },
  },
]) test(`wash falls back to a plain new session after ${name}`, async (t) => {
  const { manager, calls } = harness(t, { background });
  const progress = [];
  const result = await washSession(manager, 'washer', {
    onProgress: event => progress.push(event),
    now: () => STARTED_AT,
    timeoutMs: 1000,
    ...options,
  });

  assert.deepEqual(result, {
    status: 'fallback', washed: false, reason, previous: 'old-session',
  });
  assert.equal(calls.newSession, 1);
  assert.deepEqual(progress, [
    { type: 'wash', phase: 'start' },
    ...(['no_file', 'invalid_file', 'empty_file', 'stale_file'].includes(reason)
      ? [{ type: 'wash', phase: 'rewrite', reason }]
      : []),
    { type: 'wash', phase: 'fallback', reason },
  ]);
});

test('empty and unsupported sessions rotate plainly, while a busy mouse is refused', async (t) => {
  const empty = harness(t, { sessionMessages: 0 });
  const unsupported = harness(t, { runner: 'exec' });
  const busy = harness(t, { busy: true });
  const progress = [];
  const options = {
    onProgress: event => progress.push(event), now: () => STARTED_AT, timeoutMs: 1000,
  };

  assert.deepEqual(await washSession(empty.manager, 'washer', {
    ...options, auto: true, rotate: true,
  }), { status: 'plain', previous: 'old-session' });
  assert.deepEqual(await washSession(unsupported.manager, 'washer', options), {
    status: 'plain', previous: 'old-session',
  });
  assert.deepEqual(await washSession(busy.manager, 'washer', options), { status: 'busy' });
  assert.equal(empty.calls.background.length + unsupported.calls.background.length, 0);
  assert.equal(busy.calls.newSession, 0);
  assert.deepEqual(progress, []);
});

test('real runtime keeps queued DMs across successful and timed-out wash transitions', async (t) => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: STARTED_AT });
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mousecrew-wash-runtime-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const procs = [];
  const cfg = normalizeAgent({
    id: 'washer', transport: 'local', runner: 'claude', workDir: root,
    claudeHome: path.join(root, 'claude-home'), compactKind: 'companion',
    idleTimeoutMs: 60_000, turnIdleMs: 60_000, turnHardMs: 120_000,
  });
  const manager = new AgentManager([cfg], {
    dataDir: root,
    spawn: (command, args) => {
      // pi's billing probe (`pi auth check`) is not a window process: it
      // answers itself and stays out of procs.
      if (Array.isArray(args) && args.includes('auth') && args.includes('check')) {
        const p = fakeProcess();
        process.nextTick(() => {
          p.say({ status: 'ready', provider: 'provider-a', authType: 'api_key' });
          p.emit('close', 0, null);
        });
        return p;
      }
      const proc = fakeProcess();
      procs.push(proc);
      return proc;
    },
  });
  const runtime = manager.runtime('washer');

  const initial = runtime.send('old conversation', { source: 'dm' });
  procs[0].say({ type: 'system', subtype: 'init', session_id: 'old-session' });
  procs[0].say({ type: 'result', result: 'old answer', session_id: 'old-session' });
  await initial;
  writeClaudeRecord(cfg, 'old-session');
  runtime.stop();

  const wash = washSession(manager, 'washer', {
    onProgress: () => {}, now: () => STARTED_AT, timeoutMs: 1000,
    toClaudeCodeSession: () => ({ sessionId: 'forged-session' }),
  });
  await new Promise(resolve => setImmediate(resolve));
  procs[1].say({ type: 'system', subtype: 'init', session_id: 'old-session' });
  await new Promise(resolve => setImmediate(resolve));
  closeLater(procs[1]);
  const prompt = procs[1].written
    .map(line => JSON.parse(line))
    .find(message => message.type === 'user')
    .message.content;
  const handoffPath = prompt.match(/存到 (.+?)。/)[1];
  const dm = runtime.send('arrived during wash', { source: 'dm' });
  assert.equal(runtime.queue.length, 1);
  fs.writeFileSync(handoffPath, 'compact state');
  fs.utimesSync(handoffPath, new Date(STARTED_AT + 1000), new Date(STARTED_AT + 1000));
  const entriesRequest = new Promise(resolve => {
    procs[1].stdin.once('data', chunk => resolve(JSON.parse(chunk.toString('utf8'))));
  });
  procs[1].say({ type: 'result', result: 'block written', session_id: 'old-session' });
  const entriesMessage = await entriesRequest;
  assert.equal(entriesMessage.type, 'user');
  const entriesPrompt = entriesMessage.message.content;
  assert.ok(entriesPrompt.includes(`mousecrew-memory-entries${path.sep}SKILL.md`));
  const entriesPath = entriesPrompt.match(/存到 (.+?)。/)[1];
  fs.writeFileSync(entriesPath, '```json\n[]\n```');
  fs.utimesSync(entriesPath, new Date(STARTED_AT + 1000), new Date(STARTED_AT + 1000));
  procs[1].say({ type: 'result', result: 'entries written', session_id: 'old-session' });
  await flush();
  t.mock.timers.tick(500);
  await flush();

  const washed = await wash;
  assert.equal(washed.washed, true);
  assert.equal(procs[1].written.some(line => line.includes('arrived during wash')), false);
  assert.equal(procs[1].killed, true);

  assert.equal(runtime._restartTimer, null, 'a session switch is not a crash: no error-restart timer');
  t.mock.timers.tick(0);
  await flush();
  procs[2].say({ type: 'system', subtype: 'init', session_id: 'forged-session' });
  await new Promise(resolve => setImmediate(resolve));
  closeLater(procs[2]);
  assert.equal(procs[2].written.some(line => line.includes('arrived during wash')), true);
  procs[2].say({ type: 'result', result: 'new answer', session_id: 'forged-session' });
  assert.equal((await dm).text, 'new answer');

  const timedOutWash = washSession(manager, 'washer', {
    onProgress: () => {}, now: () => STARTED_AT + 2000, timeoutMs: 5,
    toClaudeCodeSession: () => ({ sessionId: 'unused-session' }),
  });
  await new Promise(resolve => setImmediate(resolve));
  const afterTimeout = runtime.send('arrived before timeout fallback', { source: 'dm' });
  await flush();
  t.mock.timers.tick(5);
  const fallback = await timedOutWash;
  assert.equal(fallback.washed, false);
  assert.equal(fallback.reason, 'timeout');
  assert.equal(procs[2].written.some(line => line.includes('arrived before timeout fallback')), false);
  assert.equal(procs[2].killed, true);

  assert.equal(runtime._restartTimer, null, 'a timed-out wash is not a crash: no error-restart timer');
  t.mock.timers.tick(0);
  await flush();
  assert.equal(procs.length, 4, 'one replacement, on the fresh session');
  procs[3].say({ type: 'system', subtype: 'init', session_id: 'fallback-session' });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(procs[3].written.some(line => line.includes('arrived before timeout fallback')), true);
  procs[3].say({ type: 'result', result: 'fallback answer', session_id: 'fallback-session' });
  assert.equal((await afterTimeout).text, 'fallback answer');
  runtime.destroy();
});

test('automatic wash drains a queued human message before the opening reminder', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mousecrew-wash-order-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const procs = [];
  const cfg = normalizeAgent({
    id: 'washer', transport: 'local', runner: 'claude', workDir: root,
    claudeHome: path.join(root, 'claude-home'), compactKind: 'companion',
    idleTimeoutMs: 60_000, turnIdleMs: 60_000, turnHardMs: 120_000,
    autoWash: { enabled: true, by: 'tokens', limit: 200000 },
  });
  const manager = new AgentManager([cfg], {
    dataDir: root,
    spawn: () => { const proc = fakeProcess(); procs.push(proc); return proc; },
  });
  const runtime = manager.runtime('washer');

  const initial = runtime.send('old conversation', { source: 'dm' });
  procs[0].say({ type: 'system', subtype: 'init', session_id: 'old-session' });
  procs[0].say({ type: 'result', result: 'old answer', session_id: 'old-session' });
  await initial;
  writeClaudeRecord(cfg, 'old-session');
  runtime.stop();

  const wash = washSession(manager, 'washer', {
    // 预算给足：这条测的是排队的先后顺序，不是截止本身；真钟 1 秒在忙机器上被吃掉过一回
    //（wash 走了 skipped 支，procs.length 2 == 3），放宽到 10 秒。
    auto: true, onProgress: () => {}, now: () => STARTED_AT, timeoutMs: 10000,
  });
  await flush();
  procs[1].say({ type: 'system', subtype: 'init', session_id: 'old-session' });
  await flush();
  const handoffPrompt = procs[1].written
    .map(line => JSON.parse(line))
    .find(message => message.type === 'user').message.content;
  const handoffPath = handoffPrompt.match(/存到 (.+?)。/)[1];
  const queued = runtime.send('queued ordinary message', { source: 'dm' });
  assert.equal(runtime.queue.length, 1);
  fs.writeFileSync(handoffPath, 'queued-order handoff');
  fs.utimesSync(handoffPath, new Date(STARTED_AT + 1000), new Date(STARTED_AT + 1000));
  procs[1].say({ type: 'result', result: 'block written', session_id: 'old-session' });

  await flush();
  const oldPrompts = procs[1].written.map(line => JSON.parse(line)).filter(message => message.type === 'user')
    .map(message => message.message.content);
  assert.equal(oldPrompts.length, 2, 'the entries round runs in the old session before the queued message');
  assert.ok(oldPrompts[1].includes(`mousecrew-memory-entries${path.sep}SKILL.md`));
  const entriesPath = oldPrompts[1].match(/存到 (.+?)。/)[1];
  fs.writeFileSync(entriesPath, '```json\n[]\n```');
  fs.utimesSync(entriesPath, new Date(STARTED_AT + 1000), new Date(STARTED_AT + 1000));
  procs[1].say({ type: 'result', result: 'entries written', session_id: 'old-session' });

  await flush();
  assert.equal(procs.length, 3);
  procs[2].say({ type: 'system', subtype: 'init', session_id: runtime.sessionId });
  await flush();
  const messages = () => procs[2].written
    .map(line => JSON.parse(line))
    .filter(message => message.type === 'user')
    .map(message => message.message.content);
  assert.deepEqual(messages(), ['queued ordinary message']);

  procs[2].say({ type: 'result', result: 'ordinary answer', session_id: runtime.sessionId });
  assert.equal((await queued).text, 'ordinary answer');
  await flush();
  const openingMessage = fs.readFileSync(
    path.join(__dirname, '..', 'kit', 'seat', 'opening-message.md'), 'utf8',
  );
  assert.deepEqual(messages(), ['queued ordinary message', openingMessage]);
  procs[2].say({ type: 'result', result: 'opening answer', session_id: runtime.sessionId });
  assert.equal((await wash).status, 'done');
  runtime.destroy();
});

test('Pi handshake timeout cancels the queued wash job but preserves the queued DM', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mousecrew-wash-pi-timeout-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const procs = [];
  const cfg = normalizeAgent({
    id: 'washer', transport: 'local', runner: 'pi', workDir: root,
    compactKind: 'companion', permissions: 'never', localMcp: false, kimiCu: false,
    idleTimeoutMs: 60_000, turnIdleMs: 60_000, turnHardMs: 120_000,
    pi: {
      provider: 'provider-a', model: 'model-a', sessionDir: path.join(root, 'sessions'),
      extensions: [], args: [],
    },
  });
  const manager = new AgentManager([cfg], {
    dataDir: root,
    spawn: (command, args) => {
      // pi's billing probe (`pi auth check`) is not a window process: it
      // answers itself and stays out of procs.
      if (Array.isArray(args) && args.includes('auth') && args.includes('check')) {
        const p = fakeProcess();
        process.nextTick(() => {
          p.say({ status: 'ready', provider: 'provider-a', authType: 'api_key' });
          p.emit('close', 0, null);
        });
        return p;
      }
      const proc = fakeProcess();
      procs.push(proc);
      return proc;
    },
  });
  const runtime = manager.runtime('washer');
  const sendBackgroundMessage = manager.sendBackgroundMessage.bind(manager);
  let backgroundWork;
  manager.sendBackgroundMessage = (...args) => {
    backgroundWork = sendBackgroundMessage(...args);
    return backgroundWork;
  };

  const initial = runtime.send('old conversation', { source: 'dm' });
  procs[0].say({
    type: 'response', command: 'get_state', success: true,
    data: { sessionId: 'old-pi-session', isStreaming: false },
  });
  await new Promise(resolve => setImmediate(resolve));
  procs[0].say({
    type: 'message_end',
    message: { role: 'assistant', content: [{ type: 'text', text: 'remembered' }], usage: {} },
  });
  procs[0].say({ type: 'agent_settled' });
  await initial;
  runtime.stop();

  const wash = washSession(manager, 'washer', {
    onProgress: () => {}, timeoutMs: 5,
  });
  await new Promise(resolve => setImmediate(resolve));
  const dm = runtime.send('human waiting for fallback', { source: 'dm' });
  const fallback = await wash;
  assert.equal(fallback.reason, 'timeout');
  await assert.rejects(backgroundWork, /timeout/);
  assert.deepEqual(runtime.queue.map(job => job.opts.source), ['dm']);

  clearTimeout(runtime._restartTimer);
  runtime._restartTimer = null;
  runtime.start();
  procs[2].say({
    type: 'response', command: 'get_state', success: true,
    data: { sessionId: 'fallback-pi-session', isStreaming: false },
  });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(procs[2].written.some(line => line.includes('要换新会话了')), false);
  assert.equal(procs[2].written.some(line => line.includes('human waiting for fallback')), true);
  procs[2].say({
    type: 'message_end',
    message: { role: 'assistant', content: [{ type: 'text', text: 'human answer' }], usage: {} },
  });
  procs[2].say({ type: 'agent_settled' });
  assert.equal((await dm).text, 'human answer');
  runtime.destroy();
});

test('an empty Pi session created by its handshake rotates plainly without a wash prompt', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mousecrew-wash-pi-empty-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const procs = [];
  const cfg = normalizeAgent({
    id: 'washer', transport: 'local', runner: 'pi', workDir: root,
    compactKind: 'companion', permissions: 'never', localMcp: false, kimiCu: false,
    idleTimeoutMs: 60_000, turnIdleMs: 60_000, turnHardMs: 120_000,
    pi: {
      provider: 'provider-a', model: 'model-a', sessionDir: path.join(root, 'sessions'),
      extensions: [], args: [],
    },
  });
  const manager = new AgentManager([cfg], {
    dataDir: root,
    spawn: (command, args) => {
      // pi's billing probe (`pi auth check`) is not a window process: it
      // answers itself and stays out of procs.
      if (Array.isArray(args) && args.includes('auth') && args.includes('check')) {
        const p = fakeProcess();
        process.nextTick(() => {
          p.say({ status: 'ready', provider: 'provider-a', authType: 'api_key' });
          p.emit('close', 0, null);
        });
        return p;
      }
      const proc = fakeProcess();
      procs.push(proc);
      return proc;
    },
  });
  const runtime = manager.runtime('washer');
  runtime.start();
  procs[0].say({
    type: 'response', command: 'get_state', success: true,
    data: { sessionId: 'empty-pi-session', isStreaming: false },
  });
  await new Promise(resolve => setImmediate(resolve));

  assert.equal(runtime.sessionMessages, 0);
  assert.equal(runtime.sessions[0].sessionMessages, 0);
  assert.equal(runtime.currentSessionHasContent(), false);
  const result = await washSession(manager, 'washer', { onProgress: () => {} });
  assert.equal(result.status, 'plain');
  assert.equal(procs[0].written.some(line => line.includes('要换新会话了')), false);
  runtime.destroy();
});

test('the handoff round and its rewrite carry the skill path; the opening round does not', async t => {
  let round = 0;
  const { manager, calls } = harness(t, { background: async ({ message }) => {
    round += 1;
    if (round === 1) return { text: 'forgot to write the file' };
    if (round === 4) return { text: 'opening reminder delivered' };
    const target = message.match(/存到[:：]?\s*(.+?)。/)[1];
    fs.writeFileSync(target, 'Remember the amber mailbox and continue the unfinished map.');
    fs.utimesSync(target, new Date(STARTED_AT + 1000), new Date(STARTED_AT + 1000));
    return { text: 'block written' };
  } });
  const skillPath = path.join(__dirname, '..', 'kit', 'seat', 'skills',
    'mousecrew-compact-companion', 'SKILL.md');
  const result = await washSession(manager, 'washer', {
    auto: true, onProgress: () => {}, now: () => STARTED_AT, timeoutMs: 1000,
  });
  assert.equal(result.status, 'done');
  assert.equal(calls.background.length, 4, 'handoff, rewrite, entries, opening');
  assert.equal(calls.background[0].options.handoffSkill, skillPath, 'the handoff round names the skill file');
  assert.equal(calls.background[1].options.handoffSkill, skillPath, 'so does its rewrite');
  assert.ok(fs.existsSync(calls.background[0].options.handoffSkill), 'and that path is the real skill file');
  assert.equal(calls.background[2].options.handoffSkill, path.join(__dirname, '..', 'kit', 'seat', 'skills',
    'mousecrew-memory-entries', 'SKILL.md'), 'the entries round names its own skill file');
  assert.equal(calls.background[3].options.handoffSkill, undefined, 'the opening round carries no skill path');
});

test('a work wash prompt carries this session’s unclaimed thread lines', async t => {
  const { root, config, runtime, manager, calls } = harness(t, { runner: 'pi', compactKind: 'work' });
  const compactDir = path.join(root, '.mousecrew', 'compact', 'washer');
  fs.mkdirSync(compactDir, { recursive: true });
  const block = path.join(compactDir, 'block.md');
  fs.writeFileSync(block, [
    '## 手上的事·详情', 'd', '', '## 归线',
    '记忆库整理｜归到线上了 （待认领）',
    '新：还没影的事｜顺了个头 （待认领）',
    '别的线｜已归上行',
  ].join('\n'));

  const request = washSession.createHandoffRequest(config, runtime, {
    fsImpl: fs, now: () => STARTED_AT,
  });
  // 提示本体照旧（分叉预写自己拼提示，这一份收集交给自写那条用）。
  assert.equal(request.prompt.includes('待认领'), false);
  assert.deepEqual(request.pendingLines.map(item => item.line), [
    '记忆库整理｜归到线上了 （待认领）', '新：还没影的事｜顺了个头 （待认领）',
  ]);
});

test('a work wash without unclaimed lines keeps the prompt byte-identical', async t => {
  const { config, runtime } = harness(t, { runner: 'pi', compactKind: 'work' });
  const request = washSession.createHandoffRequest(config, runtime, {
    fsImpl: fs, now: () => STARTED_AT,
  });
  assert.equal(request.prompt.includes('待认领'), false);
  assert.deepEqual(request.pendingLines, []);
});

test('handoff product table has one leading opening and existing skills in every mode', () => {
  const { productsFor, productsForWindow } = require('../src/lib/handoff-products');
  const { COMPACT_KIND } = require('../src/lib/window-validation');
  for (const mode of Object.values(COMPACT_KIND)) {
    const rows = productsFor(mode);
    assert.equal(rows[0].role, 'opening');
    assert.equal(rows.filter(row => row.role === 'opening').length, 1);
    for (const row of rows) assert.equal(fs.statSync(path.join(__dirname, '..', 'kit/seat/skills', row.skill, 'SKILL.md')).isFile(), true);
  }
  const shape = mode => productsFor(mode).map(row => [row.name, row.role, row.titleSource]);
  assert.deepEqual(shape('work'), [['work', 'opening', true]]);
  assert.deepEqual(shape('companion'), [['companion', 'opening', false], ['entries', 'entries', false]]);
  assert.deepEqual(shape('work-companion'), [['companion', 'opening', false], ['work', 'pointer', true], ['entries', 'entries', false]]);
  // 记忆库关着：条目那份不出，开场和工作那份照旧。
  const window = (compactKind, library) => ({ compactKind, memory: { library, recall: true } });
  const windowShape = cfg => productsForWindow(cfg).map(row => [row.name, row.role, row.titleSource]);
  assert.deepEqual(windowShape(window('companion', false)), [['companion', 'opening', false]]);
  assert.deepEqual(windowShape(window('work-companion', false)),
    [['companion', 'opening', false], ['work', 'pointer', true]]);
  for (const mode of ['companion', 'work-companion', 'work']) {
    assert.deepEqual(windowShape(window(mode, true)), shape(mode));
  }
});

for (const mode of ['work', 'companion']) {
  test(`foreground ${mode} keeps the original prompt, file bytes and opening`, async t => {
    const body = '# ORIG\n\n## 手上的事·详情\n详情留在文件\n';
    const h = harness(t, { compactKind: mode, background: async ({ message }) => {
      fs.writeFileSync(message.match(/存到 (.+?)。/)[1], body);
    } });
    let opening;
    const outcome = await washSession(h.manager, 'washer', { now: () => STARTED_AT, onProgress() {},
      toClaudeCodeSession(_conversation, opts) { opening = opts.summary; return { sessionId: 'forged' }; },
    });
    assert.equal(outcome.status, 'done');
    const seat = path.resolve(__dirname, '..', 'kit/seat');
    const handoffPath = path.join(h.root, '.mousecrew', 'handoff', 'washer', '2026-10-01T01-02-03-000Z.md');
    const prompt = (skill, target) => fs.readFileSync(path.join(seat, 'wash-message.md'), 'utf8')
      .replaceAll('{{skill}}', path.join(seat, 'skills', skill, 'SKILL.md'))
      .replaceAll('{{path}}', target)
      .replace('。写完就好，不用再回复别的。', '。手上没做完的先别做，写进交接里。写完就好，不用再回复别的。');
    const entriesPath = path.join(path.dirname(handoffPath), 'entries', path.basename(handoffPath));
    assert.deepEqual(h.calls.background.map(row => row.message), [
      prompt(`mousecrew-compact-${mode}`, handoffPath),
      ...(mode === 'companion' ? [prompt('mousecrew-memory-entries', entriesPath)] : []),
    ]);
    const written = fs.readFileSync(handoffPath, 'utf8');
    if (mode === 'companion') {
      assert.match(written, /^> 会话 .* · 完整记录 /);
      assert.equal(require('../src/lib/handoff-file').stripHeader(written), body);
    } else assert.equal(written, body);
    const recall = fs.readFileSync(path.join(seat, 'recall-fallback.md'), 'utf8').trimEnd().replaceAll('{{full}}', handoffPath);
    assert.equal(opening, `# ORIG\n\n这份交接的文件在：${handoffPath}。上一个会话的完整记录在：${h.oldRecordFile}。\n先核一遍现场再接着做；结果还不知道的动作先查，不直接重做。\n${recall}`);
  });
}

for (const scenario of ['both', 'pointer-absent', 'pointer-timeout', 'opening-absent', 'opening-recovered']) {
  test(`mixed foreground wash: ${scenario}`, async t => {
    const h = harness(t, { compactKind: 'work-companion', background: async ({ message }) => {
      const target = message.match(/存到[： ]([^。]+\.md)/)[1];
      const isWork = path.basename(path.dirname(target)) === 'work';
      if (isWork && scenario === 'pointer-timeout') return new Promise(() => {});
      if (isWork && scenario === 'pointer-absent' || !isWork && scenario === 'opening-absent') return;
      fs.writeFileSync(target, isWork ? '## 标题\nFOREGROUND-TITLE\n\nPRIVATE-WORK-BODY' : 'COMPANION-OPENING');
    } });
    if (scenario === 'opening-recovered') {
      const scratch = path.join(h.root, 'prewrite-work.md');
      const text = `> 会话 2 · 2026-10-31 01:00 ～ 2026-10-31 02:00 · 完整记录 ${h.oldRecordFile}\n## 标题\nFOREGROUND-TITLE\n\nPRIVATE-WORK-BODY`;
      fs.writeFileSync(scratch, text);
      const old = { afterEntryId: 'boundary', results: new Map([['work', { handoffPath: scratch, handoff: text }]]) };
      fs.writeFileSync(h.oldRecordFile, `${JSON.stringify({ type: 'user', uuid: 'boundary', parentUuid: null,
        message: { role: 'user', content: 'before fork' } })}\n`);
      h.manager.takeHandoffPrewrite = async () => old;
      h.manager.commitHandoffPrewrite = (_id, record, { name, target }) => {
        assert.equal(record, old);
        assert.equal(name, 'work');
        fs.mkdirSync(path.dirname(target), { recursive: true });
        fs.renameSync(scratch, target);
      };
      h.manager.useHandoffPrewrite = () => {};
    }
    const logs = [];
    h.manager._say = (_, text) => logs.push(text);
    h.runtime.localSessionId = 'local-old';
    let titleRecord;
    h.runtime._sessionLedger = { recordSessionHandoff(...args) { titleRecord = args; return false; } };
    let opening;
    const outcome = await washSession(h.manager, 'washer', { now: () => STARTED_AT, onProgress() {},
      timeoutMs: scenario === 'pointer-timeout' ? 2000 : 5000,
      toClaudeCodeSession(_conversation, opts) { opening = opts.summary; return { sessionId: 'mixed' }; },
    });
    const prompts = h.calls.background.map(row => row.message);
    const base = path.join(h.root, '.mousecrew', 'handoff', 'washer');
    const filename = '2026-10-01T01-02-03-000Z.md';
    const openingPath = path.join(base, filename), pointerPath = path.join(base, 'work', filename);
    assert.ok(prompts[0].includes(`mousecrew-compact-companion${path.sep}SKILL.md`));
    if (scenario === 'opening-absent') {
      assert.equal(outcome.status, 'fallback');
      assert.equal(outcome.reason, 'no_file');
      assert.equal(prompts.length, 3, 'one opening retry and a work turn');
      assert.match(fs.readFileSync(pointerPath, 'utf8'), /PRIVATE-WORK-BODY/);
      assert.equal(titleRecord, undefined);
      return;
    }
    assert.equal(outcome.status, 'done');
    if (scenario !== 'opening-recovered') assert.ok(prompts[1].includes(`mousecrew-compact-work${path.sep}SKILL.md`));
    assert.match(fs.readFileSync(openingPath, 'utf8'), /^> 会话 .*\nCOMPANION-OPENING$/);
    assert.match(opening, /^COMPANION-OPENING\n/);
    assert.doesNotMatch(opening, /PRIVATE-WORK-BODY|FOREGROUND-TITLE/);
    const wroteWork = scenario === 'both' || scenario === 'opening-recovered';
    assert.deepEqual(titleRecord, ['local-old', openingPath, wroteWork ? ['FOREGROUND-TITLE'] : [], true]);
    if (scenario !== 'pointer-timeout') {
      assert.ok(prompts.at(-1).includes(`mousecrew-memory-entries${path.sep}SKILL.md`), 'the entries are written last');
    }
    if (wroteWork) {
      assert.equal(prompts.length, scenario === 'opening-recovered' ? 2 : 3);
      assert.match(fs.readFileSync(pointerPath, 'utf8'), /^> 会话 .*\n## 标题\nFOREGROUND-TITLE/);
      assert.ok(opening.endsWith(`这一窗的工作交接在：${pointerPath}。派活、查进度、接着干活之前先读它；只是陪她说话用不着。`));
    } else {
      const code = scenario === 'pointer-timeout' ? 'timeout' : 'no_file';
      assert.equal(prompts.length, scenario === 'pointer-timeout' ? 2 : 4);
      assert.equal(fs.existsSync(pointerPath), false);
      assert.ok(opening.endsWith(`这一窗的工作交接这次没写成（${code}）。要接着干活，先翻上面那份完整记录，再看线和单。`));
      assert.deepEqual(logs.filter(row => row.includes('产物没写成')), [`前台交接产物没写成：work code=${code}`,
        ...(scenario === 'pointer-timeout' ? ['前台交接产物没写成：entries code=timeout'] : [])]);
    }
  });
}

test('a failed entries prewrite is written again in the foreground after the opening', async t => {
  const h = harness(t, { compactKind: 'companion' });
  const failure = { error: { washReason: 'no_file' } };
  const { options } = memoryWash(t, h, new Map([['entries', failure]]));
  const outcome = await washSession(h.manager, 'washer', options);
  assert.equal(outcome.status, 'done');
  assert.equal(h.calls.background.length, 2, 'the foreground opening, then the entries');
  assert.equal(h.calls.background[0].message.includes('mousecrew-memory-entries'), false);
  assert.ok(h.calls.background[1].message.includes(`mousecrew-memory-entries${path.sep}SKILL.md`));
  assert.equal(fs.readdirSync(path.join(h.root, '.mousecrew/handoff/washer/entries')).length, 1);
});

function memoryWash(t, h, results, now = STARTED_AT) {
  const archiveLocality = require('../src/lib/archive-locality');
  const { replaceWithHeader } = require('../src/lib/handoff-file');
  h.config.workspace = 'desk';
  h.runtime.localSessionId = 'local-old';
  fs.writeFileSync(h.oldRecordFile, `${JSON.stringify({ type: 'user', uuid: 'boundary', parentUuid: null,
    message: { role: 'user', content: 'before fork' } })}\n`);
  const recorded = [];
  for (const [name, value] of results) {
    if (typeof value !== 'string') continue;
    const handoffPath = path.join(h.root, `${name}-${now}.md`);
    fs.writeFileSync(handoffPath, value);
    const { handoff } = replaceWithHeader(fs, handoffPath, value, { sessionNumber: 1,
      startedAt: STARTED_AT, endedAt: now, recordPath: h.oldRecordFile });
    results.set(name, { handoffPath, handoff });
  }
  const record = { results, afterEntryId: 'boundary' };
  h.manager.takeHandoffPrewrite = async () => record;
  h.manager.commitHandoffPrewrite = (_id, candidate, { name, target }) => {
    assert.equal(candidate, record);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.renameSync(results.get(name).handoffPath, target);
  };
  h.manager.useHandoffPrewrite = () => {};
  h.manager.discardHandoffPrewrite = () => {};
  h.manager.list = () => [h.config];
  const writer = h.manager.deps?.getMemory() || { write(_scope, items) { recorded.push(...items); return items.map(() => ({ inserted: true })); } };
  h.manager.deps = { getMemory: () => writer, archiveLocality };
  const capture = t.mock.fn((_conversation, opts) => ({ sessionId: `forged-${now}`, opening: opts.summary }));
  const options = { now: () => now, onProgress() {}, toClaudeCodeSession: capture };
  return { options, recorded, capture };
}

for (const [name, repairsOpening] of [
  ['uses the ready fork entries after the foreground repairs the opening', true],
  ['leaves no fork entry file or library row when the foreground cannot repair the opening', false],
]) {
  test(`companion wash ${name}`, async t => {
    const h = harness(t, { compactKind: 'companion', background: async ({ message }) => {
      if (!repairsOpening) return;
      const target = message.match(/存到 (.+?)。/)[1];
      fs.writeFileSync(target, '## 标题\nOPENING-TITLE\n\nOPENING-BODY');
      const writtenAt = new Date(STARTED_AT + 1000);
      fs.utimesSync(target, writtenAt, writtenAt);
    } });
    const entry = { title: 'ENTRY-ONLY-TITLE', content: '记录里留着一盏琥珀色的提灯。下次沿着地图就能找到它。',
      quote: 'before fork', triggers: ['琥珀提灯', '提灯地图'] };
    const store = require('../src/db').open(':memory:');
    t.after(() => store.close());
    const MemoryLibrary = require('../src/lib/memory-library');
    const library = new MemoryLibrary({ store, archive: { exportFor: () => [{ content: entry.quote }] } });
    h.manager.deps = { getMemory: () => library };
    const scope = { workspaceId: 'desk', partition: '' };
    const { options, capture } = memoryWash(t, h, new Map([
      ['companion', { error: { washReason: 'no_file' } }],
      ['entries', '```json\n' + JSON.stringify([entry]) + '\n```'],
    ]));
    const title = t.mock.fn(() => false);
    h.runtime._sessionLedger = { recordSessionHandoff: title };
    const openingPath = path.join(h.root, '.mousecrew', 'handoff', 'washer', '2026-10-01T01-02-03-000Z.md');
    const entriesDir = path.join(path.dirname(openingPath), 'entries');
    const entryPath = path.join(entriesDir, path.basename(openingPath));

    const outcome = await washSession(h.manager, 'washer', options);
    assert.equal(h.calls.background.length, repairsOpening ? 1 : 2);
    assert.ok(h.calls.background.every(call => call.options.handoffSkill.includes(`mousecrew-compact-companion${path.sep}SKILL.md`)));
    assert.deepStrictEqual(library.list(scope), [], 'no entry write before the wash returns');
    if (repairsOpening) {
      assert.equal(outcome.status, 'done');
      assert.ok(fs.existsSync(entryPath), 'foreground repair must keep the ready fork entries');
      assert.ok(fs.readFileSync(entryPath, 'utf8').includes(entry.content));
      const summary = capture.mock.calls[0].arguments[1].summary;
      assert.match(summary, /^## 标题\nOPENING-TITLE\n\nOPENING-BODY/);
      assert.doesNotMatch(summary, /ENTRY-ONLY-TITLE|琥珀色的提灯|[/\\]entries[/\\]/);
      assert.deepStrictEqual(title.mock.calls.map(call => call.arguments), [['local-old', openingPath, ['OPENING-TITLE'], false]]);
      await flush();
      assert.deepStrictEqual(library.list(scope).map(({ content, source, status, quoteChecked }) => [content, source, status, quoteChecked]),
        [[entry.content, 'hand', 'current', true]]);
    } else {
      assert.equal(outcome.status, 'fallback');
      assert.equal(outcome.reason, 'no_file');
      assert.equal(capture.mock.callCount(), 0);
      assert.equal(title.mock.callCount(), 0);
      assert.deepStrictEqual(fs.existsSync(entriesDir) ? fs.readdirSync(entriesDir) : [], [], 'failed opening must leave no formal entry file');
      await flush();
      assert.deepStrictEqual(library.list(scope), []);
    }
  });
}

test('entries live in a subdirectory and never enter the latest handoff or the opening', async t => {
  const h = harness(t, { compactKind: 'companion' });
  const entries = '\x60\x60\x60json\n[{"quote":"before fork","content":"ENTRIES-ONLY"}]\n\x60\x60\x60';
  const { options, capture } = memoryWash(t, h, new Map([['companion', 'OPENING ONLY'], ['entries', entries]]));
  const main = path.join(h.root, '.mousecrew/handoff/washer');
  const outcome = await washSession(h.manager, 'washer', options);
  assert.equal(outcome.status, 'done');
  const top = fs.readdirSync(main).filter(name => name.endsWith('.md'));
  assert.equal(top.length, 1);
  const file = path.join(main, 'entries', top[0]);
  assert.equal(fs.existsSync(file), true, 'entries must be under handoff/entries');
  assert.match(fs.readFileSync(file, 'utf8'), /ENTRIES-ONLY/);
  assert.equal(washSession.readLatestHandoff(fs, require('../kit/core/wash-dirs/washDirectories'), h.root, 'washer', 0), 'OPENING ONLY');
  const summary = capture.mock.calls[0].arguments[1].summary;
  assert.match(summary, /^OPENING ONLY/);
  assert.doesNotMatch(summary, /ENTRIES-ONLY|[/\\]entries[/\\]/);
  await new Promise(resolve => setImmediate(resolve));
});

test('C-002 failed wash removes the entries file; retry only imports the successful fork', async t => {
  const h = harness(t, { compactKind: 'companion' });
  const body = content => `\x60\x60\x60json\n${JSON.stringify([{ content, quote: 'before fork' }])}\n\x60\x60\x60`;
  const seed = content => new Map([['companion', 'OPENING ONLY'], ['entries', body(content)]]);
  const main = path.join(h.root, '.mousecrew/handoff/washer');
  const { options, recorded } = memoryWash(t, h, seed('failed entries'));
  const failed = await washSession(h.manager, 'washer', { ...options, toClaudeCodeSession() { throw new Error('fixture forge failed'); } });
  assert.equal(failed.status, 'fallback');
  assert.deepEqual(fs.readdirSync(path.join(main, 'entries')), []);
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(recorded, []);

  const retry = memoryWash(t, h, seed('successful entries'), STARTED_AT + 1000);
  assert.equal((await washSession(h.manager, 'washer', retry.options)).status, 'done');
  assert.deepEqual(recorded, [], 'the wash does not wait for the library');
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(recorded.map(item => item.content), ['successful entries']);
  const [entry] = fs.readdirSync(path.join(main, 'entries'));
  assert.deepEqual(fs.readdirSync(path.join(main, 'entries')), ['2026-10-01T01-02-04-000Z.md']);
  assert.match(fs.readFileSync(path.join(main, 'entries', entry), 'utf8'), /successful entries/);
  assert.doesNotMatch(washSession.readLatestHandoff(fs, require('../kit/core/wash-dirs/washDirectories'), h.root, 'washer', 0), /entries/);
  const summary = retry.capture.mock.calls[0].arguments[1].summary;
  assert.doesNotMatch(summary, /entries|successful entries/);
});

test('library failure is after a real wash result and leaves the original opening unchanged', async t => {
  const h = harness(t, { compactKind: 'companion' });
  const entries = '\x60\x60\x60json\n[{"content":"PRIVATE-ENTRY","quote":"PRIVATE-QUOTE","triggers":["PRIVATE-KEY"]}]\n\x60\x60\x60';
  const { options, capture } = memoryWash(t, h, new Map([['companion', 'OPENING ONLY'], ['entries', entries]]));
  const writer = t.mock.method(h.manager.deps.getMemory(), 'write', () => {
    throw Object.assign(new Error(entries), { code: 'archive_not_ready' });
  });
  const warns = [];
  h.manager._say = (_level, text, info) => { if (info?.kind === 'handoff-memory-entries') warns.push(text); };
  const result = await washSession(h.manager, 'washer', options);
  assert.equal(result.status, 'done');
  assert.equal(writer.mock.callCount(), 0);
  const summary = capture.mock.calls[0].arguments[1].summary;
  assert.match(summary, /^OPENING ONLY/);
  assert.doesNotMatch(summary, /PRIVATE|[/\\]entries[/\\]/);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(writer.mock.callCount(), 1);
  // 原话库读不到时条目写不进，重扫也一样读不到；重扫那一条不影响换窗结果，自己记一行。
  assert.deepEqual(warns, ['换窗记忆条目未写入 code=archive_not_ready', '换窗记忆条目未写入 code=rescan_failed']);
});

test('the self-write fork prompt carries the unclaimed section too', async t => {
  const { root, config, runtime, manager, calls } = harness(t, { runner: 'pi', compactKind: 'work' });
  const compactDir = path.join(root, '.mousecrew', 'compact', 'washer');
  fs.mkdirSync(compactDir, { recursive: true });
  fs.writeFileSync(path.join(compactDir, 'block.md'), '## 归线\n线甲｜一步 （待认领）\n');

  const request = washSession.createHandoffRequest(config, runtime, { fsImpl: fs, now: () => STARTED_AT });
  // 自写那句在 writeHandoff 里加：manager.sendBackgroundMessage 收到的消息要带着待认领节。
  await washSession(manager, 'washer', { fs: fs, now: () => STARTED_AT, timeoutMs: 5000, onProgress: () => {} });
  const handoffMessage = calls.background.map(c => c.message).find(m => m.includes('手上没做完的先别做'));
  assert.ok(handoffMessage, 'the self-write prompt went out');
  assert.match(handoffMessage, /## 压缩块里待认领的归线/);
  assert.match(handoffMessage, /线甲｜一步 （待认领）/);
});

// 纯陪伴 + 记忆库关着换一次窗：开场照常写成、新会话拿到它，
// 条目那份不出、库里一份也不写、触发词不重扫。预写那条路和前台当场写那条路各走一次。
for (const [runner, prewritten] of [['claude', true], ['pi', false]]) {
  test(`记忆库关着的纯陪伴窗口（${runner}，${prewritten ? '预写' : '前台'}那条路）换窗：只写开场那份`, async t => {
    const h = harness(t, { runner, compactKind: 'companion', memory: { library: false } });
    const writes = [];
    const scans = [];
    h.manager.deps = { getMemory: () => ({
      write(_scope, items) { writes.push(...items); return items.map(() => ({ inserted: true })); },
      rescanTriggers() { scans.push(1); return []; },
    }) };
    const { options } = memoryWash(t, h, new Map([['companion', 'OPENING ONLY']]));
    if (!prewritten) h.manager.takeHandoffPrewrite = async () => null;
    let forged;
    if (runner === 'pi') {
      fs.writeFileSync(h.oldRecordFile, `${[
        { type: 'session', version: 3, id: 'old-pi-session', timestamp: '2026-10-01T00:00:00.000Z', cwd: h.root },
        { type: 'message', id: 'boundary', parentId: null, timestamp: '2026-10-01T00:00:02.000Z',
          message: { role: 'assistant', content: [{ type: 'text', text: 'FORK-BOUNDARY' }] } },
      ].map(row => JSON.stringify(row)).join('\n')}\n`);
      options.toPiSession = (_conversation, opts) => {
        forged = opts;
        return { sessionId: 'forged-pi', path: path.join(h.root, 'forged.jsonl') };
      };
    } else {
      options.toClaudeCodeSession = (_conversation, opts) => {
        forged = opts;
        return { sessionId: 'forged-claude' };
      };
    }
    const outcome = await washSession(h.manager, 'washer', options);
    assert.equal(outcome.status, 'done');
    assert.equal(h.calls.background.length, prewritten ? 0 : 1, '预写那份直接用 / 前台只写开场那一份');
    assert.equal(fs.existsSync(path.join(h.root, '.mousecrew', 'handoff', 'washer', 'entries')), false);
    assert.match(forged.summary, prewritten ? /OPENING ONLY/ : /Remember the amber mailbox/,
      '新会话开头拿到开场');
    await flush();
    assert.deepEqual(writes, [], '库里一份也不写');
    assert.deepEqual(scans, [], '触发词不重扫');
  });
}

// 记忆库关着的纯陪伴窗口，走真的 Claude 预写器（假模型）→ 真换窗：
// 预写只写开场那份，新会话开头的就是它，条目那份不问、不出、不写库。
test('记忆库关着：真 Claude 预写器只写开场，换窗后新会话拿到的就是它', async t => {
  const ClaudeHandoffPrewrite = require('../src/lib/claude-handoff-prewrite');
  const h = harness(t, { runner: 'claude', compactKind: 'companion',
    memory: { library: false, recall: true } });
  fs.writeFileSync(path.join(h.root, 'window-prompt.md'), 'WINDOW-PROMPT\n');
  fs.writeFileSync(h.oldRecordFile, `${[
    { type: 'user', uuid: 'start', parentUuid: null, isMeta: false, message: { role: 'user', content: 'START' } },
    { type: 'assistant', uuid: 'boundary', parentUuid: 'start', isMeta: false,
      message: { id: 'answer', role: 'assistant', content: [{ type: 'text', text: 'BOUNDARY' }] } },
  ].map(row => JSON.stringify(row)).join('\n')}\n`);
  const config = {
    ...h.config, permissions: 'never', model: 'sonnet', effort: 'high', localMcp: false, kimiCu: false,
    systemPromptFile: 'window-prompt.md', crewMcp: { url: 'http://127.0.0.1:8123/mcp' },
    autoWash: { enabled: true, by: 'tokens', limit: 200000 }, wakeItems: [], extraArgs: [],
    env: { WORKSPACE_ENV: 'claude-prewrite-workspace' },
  };
  const proc = fakeProcess({ onKill() {} });
  proc.writes = [];
  proc.stdin.on('data', raw => proc.writes.push({ type: 'raw', text: raw.toString() }));
  proc.close = proc.closeNow;
  const prewrite = new ClaudeHandoffPrewrite(config, {
    spawn: () => proc,
    scopedTokens: { create: () => 'private-token', activate() {}, revoke() {} },
    createMcpConfig: (_cfg, context) => {
      fs.mkdirSync(context.processAccess.configDirectory, { recursive: true });
      const file = path.join(context.processAccess.configDirectory, 'washer-claude.json');
      fs.writeFileSync(file, '{}\n');
      return { claude: () => ({ args: ['--mcp-config', file, '--settings', '{}'] }) };
    },
    log: () => {}, runtimeExecutable: '/fixture/node runtime',
  });
  h.runtime.status = () => ({ sessionId: 'old-session', compactions: 0 });
  assert.equal(prewrite.start(h.runtime), true);
  const record = prewrite.record;
  assert.deepEqual(record.products.map(product => product.name), ['companion']);
  assert.equal(record.handoffPath, path.join(record.root, 'handoff.md'));
  assert.equal(proc.writes.some(({ text }) => text && text.includes('mousecrew-memory-entries')), false);
  fs.writeFileSync(record.handoffPath, 'OPENING-ONLY');
  const writtenAt = new Date(record.startedAt + 1000);
  fs.utimesSync(record.handoffPath, writtenAt, writtenAt);
  proc.say({ type: 'result', subtype: 'success', num_turns: 1, result: 'written', session_id: record.forkSessionId });
  proc.close(0);
  assert.equal(await prewrite.take(h.runtime, 10_000), record);
  const writes = [];
  const scans = [];
  h.manager.deps = { getMemory: () => ({
    write(_scope, items) { writes.push(...items); return items.map(() => ({ inserted: true })); },
    rescanTriggers() { scans.push(1); return []; },
  }) };
  h.manager.list = () => [h.config];
  h.manager.takeHandoffPrewrite = async (id, runtime) => prewrite.take(runtime);
  h.manager.commitHandoffPrewrite = (id, candidate, { name, target }) => prewrite.commit(candidate, { name, target });
  h.manager.useHandoffPrewrite = () => prewrite.used(prewrite.record);
  h.manager.discardHandoffPrewrite = (id, reason) => prewrite.discard(reason);
  let forged;
  const outcome = await washSession(h.manager, 'washer', { now: () => STARTED_AT, onProgress() {},
    toClaudeCodeSession(_conversation, opts) { forged = opts; return { sessionId: 'forged-claude' }; },
  });
  assert.equal(outcome.status, 'done');
  assert.equal(h.calls.background.length, 0, '预写那份直接用，前台不再写');
  assert.match(forged.summary, /^OPENING-ONLY/, '新会话开头就是预写写的那份开场');
  assert.doesNotMatch(forged.summary, /entries|mousecrew-memory-entries/);
  assert.equal(fs.existsSync(path.join(h.root, '.mousecrew', 'handoff', 'washer', 'entries')), false);
  assert.deepEqual(writes, []);
  assert.deepEqual(scans, []);
});
