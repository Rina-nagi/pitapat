const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { pathToFileURL } = require('node:url');

async function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mousecrew-wash-stop-extension-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const piPath = path.resolve(
    __dirname, '../desktop/node_modules/@earendil-works/pi-coding-agent/dist/index.js',
  );
  const piModule = await import(pathToFileURL(piPath).href);
  const loader = new piModule.DefaultResourceLoader({
    cwd: root,
    agentDir: path.join(root, 'agent'),
    settingsManager: piModule.SettingsManager.inMemory({
      packages: [], extensions: [], skills: [], prompts: [], themes: [],
    }),
    noExtensions: true, noSkills: true, noPromptTemplates: true, noThemes: true,
    noContextFiles: true,
    additionalExtensionPaths: [path.resolve(__dirname, '../kit/pi/washStop.ts')],
  });
  await loader.reload();
  const loaded = loader.getExtensions();
  assert.deepEqual(loaded.errors, []);
  const handlers = loaded.extensions[0].handlers;
  const gate = path.join(root, 'gate.json');
  loaded.runtime.flagValues.set('mousecrew-wash-stop-gate', gate);
  const calls = [];
  const usage = { tokens: null };
  const ctx = {
    sessionManager: { getSessionId: () => 'session-a' },
    ui: { notify: message => calls.push(['notify', message]) },
    abort: () => calls.push(['abort']),
    getContextUsage: () => ({ tokens: usage.tokens, contextWindow: 200000, percent: null }),
  };
  return {
    gate,
    line: path.join(root, 'line.json'),
    change: path.join(root, 'session-change.json'),
    calls, ctx, usage,
    turnEnd: handlers.get('turn_end')[0],
    beforeCompact: handlers.get('session_before_compact')[0],
    settled: handlers.get('agent_settled')[0],
    toolCall: handlers.get('tool_call')[0],
  };
}

function writeGate(state, value) {
  fs.writeFileSync(state.gate, `${JSON.stringify(value)}\n`);
}

function writeLine(state, value) {
  fs.writeFileSync(state.line, `${JSON.stringify(value)}\n`);
}

test('wash-stop aborts a step, retains its gate for threshold cancellation, and resets on settle', async t => {
  const state = await fixture(t);
  writeGate(state, { session: 'stale', mode: 'step' });
  assert.equal(await state.turnEnd({ turnIndex: 2 }, state.ctx), undefined);
  assert.deepEqual(state.calls, []);

  writeGate(state, { session: 'session-a', mode: 'step' });
  assert.equal(await state.turnEnd({ turnIndex: 3 }, state.ctx), undefined);
  assert.deepEqual(state.calls.map(call => call[0]), ['notify', 'abort']);
  assert.match(state.calls[0][1], /"phase":"stop","turnIndex":3/);
  fs.rmSync(state.gate);
  assert.deepEqual(
    await state.beforeCompact({ reason: 'threshold' }, state.ctx),
    { cancel: true },
  );
  assert.equal(await state.beforeCompact({ reason: 'overflow' }, state.ctx), undefined);
  await state.settled({}, state.ctx);
  assert.equal(await state.beforeCompact({ reason: 'threshold' }, state.ctx), undefined);
});

test('compaction mode waits for the threshold boundary, then notifies, aborts and cancels', async t => {
  const state = await fixture(t);
  writeGate(state, { session: 'session-a', mode: 'compaction' });
  await state.turnEnd({ turnIndex: 7 }, state.ctx);
  assert.deepEqual(state.calls, []);
  assert.equal(await state.beforeCompact({ reason: 'overflow' }, state.ctx), undefined);
  assert.deepEqual(await state.beforeCompact({ reason: 'threshold' }, state.ctx), { cancel: true });
  assert.deepEqual(state.calls.map(call => call[0]), ['notify', 'abort']);
  assert.match(state.calls[0][1], /"turnIndex":7/);
});

test('wash-stop without a matching gate leaves every Pi boundary unchanged', async t => {
  const state = await fixture(t);
  assert.equal(await state.turnEnd({ turnIndex: 1 }, state.ctx), undefined);
  assert.equal(await state.beforeCompact({ reason: 'threshold' }, state.ctx), undefined);
  assert.deepEqual(state.calls, []);
});

test('a wash line written before the crossing stops the turn at its end and names the session it judged', async t => {
  const state = await fixture(t);
  writeLine(state, { session: 'session-a', tokens: 185000 });
  state.usage.tokens = 190000;
  await state.turnEnd({ turnIndex: 4 }, state.ctx);
  assert.deepEqual(state.calls.map(call => call[0]), ['notify', 'abort']);
  assert.match(state.calls[0][1], /"turnIndex":4,"session":"session-a"/);
});

test('a wash line crossed at the compaction boundary stops the turn the backend never gated', async t => {
  const state = await fixture(t);
  writeLine(state, { session: 'session-a', tokens: 185000 });
  state.usage.tokens = 190000;
  assert.deepEqual(await state.beforeCompact({ reason: 'threshold' }, state.ctx), { cancel: true });
  assert.deepEqual(state.calls.map(call => call[0]), ['notify', 'abort']);
  await state.turnEnd({ turnIndex: 4 }, state.ctx);
  assert.deepEqual(state.calls.map(call => call[0]), ['notify', 'abort']);
});

test('removing the wash line revokes the stop inside the same session', async t => {
  const state = await fixture(t);
  writeLine(state, { session: 'session-a', tokens: 185000 });
  state.usage.tokens = 184999;
  await state.turnEnd({ turnIndex: 1 }, state.ctx);
  assert.deepEqual(state.calls, []);
  fs.rmSync(state.line);
  state.usage.tokens = 190000;
  assert.equal(await state.beforeCompact({ reason: 'threshold' }, state.ctx), undefined);
  await state.turnEnd({ turnIndex: 2 }, state.ctx);
  assert.deepEqual(state.calls, []);
});

test('below the wash line Pi still compacts and finishes its turn alone', async t => {
  const state = await fixture(t);
  writeLine(state, { session: 'session-a', tokens: 185000 });
  state.usage.tokens = 184999;
  assert.equal(await state.beforeCompact({ reason: 'threshold' }, state.ctx), undefined);
  await state.turnEnd({ turnIndex: 5 }, state.ctx);
  assert.deepEqual(state.calls, []);
  state.usage.tokens = null;
  assert.equal(await state.beforeCompact({ reason: 'threshold' }, state.ctx), undefined);
  await state.turnEnd({ turnIndex: 6 }, state.ctx);
  assert.deepEqual(state.calls, []);
});

test('an overflow compaction and a stale line session leave Pi alone', async t => {
  const state = await fixture(t);
  writeLine(state, { session: 'session-a', tokens: 185000 });
  state.usage.tokens = 199000;
  writeLine(state, { session: 'stale', tokens: 1000 });
  assert.equal(await state.beforeCompact({ reason: 'overflow' }, state.ctx), undefined);
  assert.equal(await state.beforeCompact({ reason: 'threshold' }, state.ctx), undefined);
  assert.deepEqual(state.calls, []);
});

function writeChange(state, value) {
  fs.writeFileSync(state.change, `${JSON.stringify(value)}\n`);
}

test('a session-change marker naming this session blocks background_run before execution', async t => {
  const state = await fixture(t);
  writeChange(state, { session: 'session-a' });
  const blocked = await state.toolCall({ toolName: 'background_run', input: { command: 'npm test' } }, state.ctx);
  assert.equal(blocked.block, true);
  assert.equal(blocked.reason,
    '正在换新会话，这一轮不能起后台任务；要跑的写进交接，换完新会话再起。background_run 已拦下，别换工具重试。');

  assert.equal(await state.toolCall({ toolName: 'background_stop', input: { taskId: 'x' } }, state.ctx), undefined,
    'stopping a task still works while the session changes');
  assert.equal(await state.toolCall({ toolName: 'bash', input: { command: 'ls' } }, state.ctx), undefined);
  assert.equal(await state.toolCall({ toolName: 'background_output', input: {} }, state.ctx), undefined);
  assert.equal(await state.toolCall({ toolName: 'background_list', input: {} }, state.ctx), undefined);
  assert.equal(await state.toolCall({ toolName: 'background_input', input: {} }, state.ctx), undefined);
});

test('a missing, unreadable or foreign session-change marker lets background_run through', async t => {
  const state = await fixture(t);
  const run = { toolName: 'background_run', input: { command: 'npm test' } };
  assert.equal(await state.toolCall(run, state.ctx), undefined, 'no marker at all');

  writeChange(state, { session: 'session-b' });
  assert.equal(await state.toolCall(run, state.ctx), undefined, 'the marker names another session');

  fs.writeFileSync(state.change, 'not json\n');
  assert.equal(await state.toolCall(run, state.ctx), undefined, 'a corrupt marker blocks nothing');

  writeChange(state, { session: 'session-a' });
  fs.rmSync(state.change);
  assert.equal(await state.toolCall(run, state.ctx), undefined, 'end of the session change unblocks again');
});
