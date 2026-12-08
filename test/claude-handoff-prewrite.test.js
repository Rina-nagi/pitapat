'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { createFakeProcess } = require('./fixtures/pi-fixture');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const ClaudeRunner = require('../src/lib/runners/claude');
const ClaudeHandoffPrewrite = require('../src/lib/claude-handoff-prewrite');
const washDirectories = require('../kit/core/wash-dirs/washDirectories');

function flagValue(args, name) {
  const index = args.indexOf(name);
  assert.notEqual(index, -1, `${name} is present`);
  return args[index + 1];
}

function fakeProcess() {
  const proc = createFakeProcess({ input: 'json', onKill(proc, signal) {
    proc.killedWith = signal;
    proc.closeNow(143);
  } });
  proc.writes = proc.written;
  proc.close = proc.closeNow;
  return proc;
}

function fixture(t, overrides = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mousecrew-claude-prewrite-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const workDir = path.join(root, 'work');
  const claudeHome = path.join(root, 'claude-home');
  fs.mkdirSync(workDir, { recursive: true });
  fs.mkdirSync(claudeHome, { recursive: true });
  const promptSource = path.join(workDir, 'window-prompt.md');
  fs.writeFileSync(promptSource, 'WINDOW-PROMPT\n');
  const cfg = {
    id: 'claude-window', transport: 'local', runner: 'claude', compactKind: overrides.compactKind || 'work',
    workDir, claudeHome, claudeHomeExplicit: true, permissions: overrides.permissions || 'never',
    env: { WORKSPACE_ENV: 'claude-prewrite-workspace' },
    model: 'sonnet', effort: 'high', localMcp: false, kimiCu: false,
    systemPromptFile: 'window-prompt.md',
    crewMcp: { url: 'http://127.0.0.1:8123/mcp' },
    autoWash: { enabled: true, by: 'tokens', limit: 200000 },
    wakeItems: [{ name: 'identity', mode: 'file', path: path.join(workDir, 'identity.md'), maxBytes: 9000 }],
    extraArgs: ['--fixture-extra-arg'],
  };
  const mcpCalls = [];
  const createMcpConfig = overrides.realMcp ? undefined : (config, context) => ({
    claude(additionalSettings = {}) {
      mcpCalls.push(context.processAccess);
      fs.mkdirSync(context.processAccess.configDirectory, { recursive: true });
      const file = path.join(context.processAccess.configDirectory, `${config.id}-claude.json`);
      fs.writeFileSync(file, '{}\n');
      return { args: [
        '--mcp-config', file,
        '--settings', JSON.stringify({
          ...additionalSettings, existing: 'kept', permissions: { allow: ['existing-tool'] },
        }),
      ] };
    },
  });
  const foregroundAccess = { configDirectory: path.join(root, 'foreground-mcp'), token: 'foreground-fixture-token' };
  const foreground = new ClaudeRunner(cfg, { createMcpConfig });
  const foregroundBuilt = foreground.buildSpawnArgs(
    'session-a', null, null, null, null, foregroundAccess,
  );
  const generatedPrompt = path.join(workDir, '.mousecrew', 'system-prompts', 'claude-window.md');
  const promptBefore = fs.readFileSync(generatedPrompt);
  const sourceFile = foreground.sessionFile('session-a');
  fs.mkdirSync(path.dirname(sourceFile), { recursive: true });
  fs.writeFileSync(sourceFile, `${[
    { type: 'user', uuid: 'start', parentUuid: null, isMeta: false,
      message: { role: 'user', content: 'START' } },
    { type: 'assistant', uuid: 'fork-boundary', parentUuid: 'start', isMeta: false,
      message: { id: 'answer', role: 'assistant', content: [{ type: 'text', text: 'BOUNDARY' }] } },
  ].map(row => JSON.stringify(row)).join('\n')}\n`);
  let sessionId = 'session-a';
  const runtime = {
    status: () => ({ sessionId, compactions: 0 }),
    currentSessionFile: () => sourceFile,
    currentOpeningHandoffFile: () => null,
  };
  const tokens = { created: [], activated: [], revoked: [] };
  const scopedTokens = {
    create(id, options) { tokens.created.push({ id, options }); return 'private-token'; },
    activate(token) { tokens.activated.push(token); },
    revoke(token) { tokens.revoked.push(token); },
  };
  const processes = [];
  const spawns = [];
  const spawn = overrides.spawn || ((command, args, options) => {
    const proc = fakeProcess();
    processes.push(proc);
    spawns.push({ command, args, options });
    return proc;
  });
  let clock = Date.now();
  const logs = [];
  const subject = new ClaudeHandoffPrewrite(cfg, {
    spawn, scopedTokens, createMcpConfig, now: () => clock,
    runtimeExecutable: '/fixture/node runtime',
    onFailure: overrides.onFailure,
    stallMs: overrides.stallMs,
    timeoutMs: overrides.timeoutMs,
    setTimeout: overrides.setTimeout,
    clearTimeout: overrides.clearTimeout,
    log: message => logs.push(message),
  });
  return {
    root, cfg, runtime, subject, sourceFile, processes, spawns, logs, tokens, mcpCalls,
    createMcpConfig, foregroundAccess, generatedPrompt, promptBefore,
    foregroundArgs: foregroundBuilt.args,
    setSession(value) { sessionId = value; },
    advance(ms) { clock += ms; },
  };
}

for (const compactKind of ['companion', 'work-companion']) {
  test(`${compactKind}: Claude prewrite fork mounts memory with only memory_search allowed while foreground keeps both`, t => {
    const state = fixture(t, { compactKind, realMcp: true });
    assert.equal(state.subject.start(state.runtime), true);
    t.after(() => state.subject.destroy());
    const forkArgs = state.spawns[0].args;
    assert.equal(forkArgs.includes('--fork-session'), true);
    for (const [args, allowed] of [
      [state.foregroundArgs, ['mcp__mousecrew_memory__memory_add', 'mcp__mousecrew_memory__memory_search']],
      [forkArgs, ['mcp__mousecrew_memory__memory_search']],
    ]) {
      const { mcpServers } = JSON.parse(fs.readFileSync(flagValue(args, '--mcp-config'), 'utf8'));
      const { permissions } = JSON.parse(flagValue(args, '--settings'));
      assert.ok(Object.hasOwn(mcpServers, 'mousecrew_crew'));
      assert.deepEqual({
        memoryServer: Object.hasOwn(mcpServers, 'mousecrew_memory'),
        allowedTools: permissions.allow.filter(tool => tool.startsWith('mcp__mousecrew_memory__')).sort(),
      }, { memoryServer: true, allowedTools: allowed });
    }
  });
}

test('a Claude handoff fork reuses foreground args, merges one guard, and isolates files', async t => {
  const state = fixture(t);
  const windowMcp = path.join(
    state.cfg.workDir, '.mousecrew', 'mcp', `${state.cfg.id}-claude.json`,
  );
  const liveHandoff = washDirectories(state.cfg.workDir, state.cfg.id).handoff;
  fs.mkdirSync(liveHandoff, { recursive: true });
  fs.writeFileSync(path.join(liveHandoff, 'existing.md'), 'KEEP\n');
  const foregroundSettings = JSON.parse(flagValue(state.foregroundArgs, '--settings'));
  assert.equal(foregroundSettings.hooks.SessionStart.length, 1);
  assert.equal(foregroundSettings.hooks.PostToolUse[0].matcher, '*');
  assert.match(foregroundSettings.hooks.PostToolUse[0].hooks[0].command, /washReminder\.js/);

  assert.equal(state.subject.start(state.runtime), true);
  const record = state.subject.record;
  const spawn = state.spawns[0];
  assert.equal(flagValue(spawn.args, '--resume'), 'session-a');
  assert.equal(spawn.args.includes('--fork-session'), true);
  assert.equal(flagValue(spawn.args, '--session-id'), record.forkSessionId);
  assert.equal(spawn.args.includes('--fixture-extra-arg'), true);
  assert.equal(spawn.args.filter(value => value === '--system-prompt-file').length, 1);
  assert.equal(spawn.args.includes('--append-system-prompt-file'), false);
  assert.equal(spawn.args.filter(value => value === '--settings').length, 1);
  const settings = JSON.parse(flagValue(spawn.args, '--settings'));
  assert.equal(settings.existing, 'kept');
  assert.deepEqual(settings.permissions, { allow: ['existing-tool'] });
  assert.equal(settings.hooks.SessionStart, undefined, 'the prewrite fork never receives wake hooks');
  assert.equal(settings.hooks.PostToolUse, undefined, 'the prewrite fork never receives the wash reminder');
  assert.equal(settings.hooks.PreToolUse.length, 1);
  assert.match(settings.hooks.PreToolUse[0].hooks[0].command, /ELECTRON_RUN_AS_NODE=1/);
  assert.match(settings.hooks.PreToolUse[0].hooks[0].command, /handoffPrewriteGuard\.js/);
  assert.equal(flagValue(spawn.args, '--mcp-config').startsWith(path.join(record.root, 'mcp')), true);
  assert.equal(fs.existsSync(windowMcp), false);
  assert.deepEqual(fs.readdirSync(liveHandoff), ['existing.md']);
  assert.deepEqual(fs.readFileSync(state.generatedPrompt), state.promptBefore);
  assert.deepEqual(state.mcpCalls.at(-1), record.access);
  assert.equal(spawn.options.env.WORKSPACE_ENV, 'claude-prewrite-workspace');
  assert.equal(spawn.options.env.CLAUDE_CONFIG_DIR, state.cfg.claudeHome);
  assert.equal(spawn.options.env.MOUSECREW_TOKEN, 'private-token');
  assert.equal(spawn.options.env.MOUSECREW_RECALL_RECORDS, undefined);
  assert.equal(state.processes[0].writes.length, 2, 'initialize and prompt are sent before ready');
  assert.equal(state.processes[0].writes[0].request.subtype, 'initialize');
  assert.equal(state.processes[0].writes[1].type, 'user');

  const comparable = (args, fork) => {
    const output = [...args];
    output[output.indexOf('--mcp-config') + 1] = '<private-mcp>';
    const settingsIndex = output.indexOf('--settings');
    const value = JSON.parse(output[settingsIndex + 1]);
    if (!fork) delete value.hooks?.PostToolUse;
    if (value.hooks?.SessionStart) {
      delete value.hooks.SessionStart;
      if (!Object.keys(value.hooks).length) delete value.hooks;
    }
    if (fork) {
      value.hooks.PreToolUse.pop();
      if (!value.hooks.PreToolUse.length) delete value.hooks.PreToolUse;
      if (!Object.keys(value.hooks).length) delete value.hooks;
      output.splice(output.indexOf('--fork-session'), 1);
      output.splice(output.indexOf('--session-id'), 2);
    }
    output[settingsIndex + 1] = JSON.stringify(value);
    return output;
  };
  assert.deepEqual(
    comparable(spawn.args, true), comparable(state.foregroundArgs, false),
    'the fork keeps foreground arguments except its fork id, private MCP, guard, wake and reminder hooks',
  );

  fs.mkdirSync(path.dirname(record.forkSessionFile), { recursive: true });
  fs.writeFileSync(record.forkSessionFile, 'fork session\n');
  fs.writeFileSync(record.handoffPath, '# READY\n');
  fs.utimesSync(record.handoffPath,
    new Date(record.startedAt + 1000), new Date(record.startedAt + 1000));
  state.processes[0].say({ type: 'result', result: 'done', session_id: record.forkSessionId });
  await new Promise(resolve => setImmediate(resolve));
  state.processes[0].close(0);
  const ready = await state.subject.take(state.runtime, 10_000);
  assert.equal(ready, record);
  assert.equal(fs.existsSync(record.forkSessionFile), false);
  assert.equal(state.subject.used(ready), true);
  assert.equal(fs.existsSync(record.root), false);
  assert.equal(state.logs.some(line => line.includes('Claude 交接预写已写好')), true);
  assert.equal(state.tokens.revoked.includes('private-token'), true);
});

test('a prompt read failure stays in prewrite and leaves the foreground usable', t => {
  const failures = [];
  const state = fixture(t, { onFailure: failure => failures.push(failure) });
  const prompt = path.join(state.cfg.workDir, state.cfg.systemPromptFile);
  const sessionBefore = fs.readFileSync(state.sourceFile);
  fs.unlinkSync(prompt);
  fs.symlinkSync('missing-window-prompt.md', prompt);

  assert.equal(state.subject.start(state.runtime), false);
  assert.equal(state.subject.record, null);
  assert.equal(state.processes.length, 0);
  assert.deepEqual(failures.map(event => event.reason), ['prewrite_prepare_failed']);
  assert.equal(state.runtime.status().sessionId, 'session-a');
  assert.deepEqual(fs.readFileSync(state.sourceFile), sessionBefore);
  assert.deepEqual(fs.readFileSync(state.generatedPrompt), state.promptBefore);
  assert.equal(state.foregroundArgs.filter(value => value === '--system-prompt-file').length, 1);

  fs.unlinkSync(prompt);
  fs.writeFileSync(prompt, 'WINDOW-PROMPT-REPAIRED\n');
  const repaired = new ClaudeRunner(state.cfg, { createMcpConfig: state.createMcpConfig })
    .buildSpawnArgs('session-a', null, null, null, null, state.foregroundAccess);
  assert.equal(repaired.args.filter(value => value === '--system-prompt-file').length, 1);
});

test('Claude watches silence from start without waiting for take', async t => {
  const timers = [];
  const failures = [];
  const state = fixture(t, {
    stallMs: 10, timeoutMs: 30,
    setTimeout(fn, delay) { const timer = { fn, delay, cleared: false }; timers.push(timer); return timer; },
    clearTimeout(timer) { if (timer) timer.cleared = true; },
    onFailure: failure => failures.push(failure),
  });
  assert.equal(state.subject.start(state.runtime), true);
  const firstSilence = timers.find(timer => timer.delay === 10);
  assert.ok(firstSilence);
  state.processes[0].stdout.write('{"type":"fixture-progress"}\n');
  const secondSilence = timers.at(-1);
  assert.equal(firstSilence.cleared, true);
  secondSilence.fn();
  assert.equal(state.subject.record, null);
  assert.deepEqual(failures.map(event => event.reason), ['prewrite_stalled']);
});

test('Claude ask-mode approval allows only the handoff Write', t => {
  const state = fixture(t, { permissions: 'ask' });
  assert.equal(state.subject.start(state.runtime), true);
  const record = state.subject.record;
  const proc = state.processes[0];
  const request = (request_id, tool_name, input) => proc.say({
    type: 'control_request', request_id,
    request: { subtype: 'can_use_tool', tool_name, input },
  });
  request('allow', 'Write', { file_path: record.handoffPath, content: 'ok' });
  request('deny', 'Bash', { command: 'true' });
  const responses = proc.writes.filter(row => row.type === 'control_response');
  assert.equal(responses[0].response.response.behavior, 'allow');
  assert.equal(responses[1].response.response.behavior, 'deny');
  state.subject.discard('test cleanup');
});

test('Claude prewrite invalidates a changed session and never retries the attempted one', t => {
  const state = fixture(t);
  assert.equal(state.subject.start(state.runtime), true);
  const record = state.subject.record;
  fs.mkdirSync(path.dirname(record.forkSessionFile), { recursive: true });
  fs.writeFileSync(record.forkSessionFile, 'fork session\n');
  state.setSession('session-b');
  assert.equal(state.subject.reconcile(state.runtime), false);
  assert.equal(record.proc.killedWith, 'SIGTERM');
  assert.equal(fs.existsSync(record.forkSessionFile), false);
  state.setSession('session-a');
  assert.equal(state.subject.start(state.runtime), false);
});

test('a missing Claude handoff logs washReason without a Pi diagnostic line', async t => {
  const state = fixture(t);
  assert.equal(state.subject.start(state.runtime), true);
  const record = state.subject.record;
  state.processes[0].say({ type: 'result', result: 'done', session_id: record.forkSessionId });
  await new Promise(resolve => setImmediate(resolve));

  const failure = state.logs.findIndex(line => line.includes('交接预写分叉失败：子进程未完成'));
  assert.notEqual(failure, -1);
  assert.match(state.logs[failure], /code=no_file/);
  assert.equal(state.logs.some(line => line.includes('交接预写分叉诊断')), false);
});

test('a zero-turn background-notification result does not end the Claude prewrite', async t => {
  const state = fixture(t);
  assert.equal(state.subject.start(state.runtime), true);
  const record = state.subject.record;
  const proc = state.processes[0];
  proc.say({
    type: 'result', subtype: 'success', num_turns: 0, result: '',
    session_id: record.forkSessionId, origin: { kind: 'task-notification' },
  });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(record.settled, false);
  assert.equal(record.results.size, 0);
  assert.equal(proc.stdin.writableEnded, false, 'the prompt run is still waited for');
  assert.equal(state.logs.some(line => line.includes('交接预写分叉失败')), false);

  fs.writeFileSync(record.handoffPath, '# AFTER THE NOTIFICATION\n');
  fs.utimesSync(record.handoffPath,
    new Date(record.startedAt + 1000), new Date(record.startedAt + 1000));
  proc.say({ type: 'result', subtype: 'success', num_turns: 1, result: 'written', session_id: record.forkSessionId });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(proc.stdin.writableEnded, true);
  proc.close(0);
  const ready = await state.subject.take(state.runtime, 10_000);
  assert.equal(ready, record);
  assert.equal(ready.results.get('work').handoff, '# AFTER THE NOTIFICATION\n');
});

for (const mode of ['work', 'companion', 'work-companion']) {
  test(`Claude ${mode} prewrite preserves the existing round contract and isolates product files`, async t => {
    const state = fixture(t);
    state.cfg.compactKind = mode;
    assert.equal(state.subject.start(state.runtime), true);
    const { record } = state.subject;
    const proc = state.processes[0];
    const users = () => proc.writes.filter(row => row.type === 'user');
    const result = (num_turns = 1, origin) => proc.say({ type: 'result', subtype: 'success', num_turns, result: 'written',
      session_id: record.forkSessionId, ...(origin ? { origin } : {}) });
    const write = (text, extraMs) => {
      fs.writeFileSync(record.handoffPath, text);
      const time = new Date(record.startedAt + extraMs);
      fs.utimesSync(record.handoffPath, time, time);
    };
    const first = mode === 'work' ? 'work' : 'companion';
    const seat = path.resolve(__dirname, '..', 'kit/seat');
    const expected = fs.readFileSync(path.join(seat, 'wash-message.md'), 'utf8')
      .replaceAll('{{skill}}', path.join(seat, 'skills', `mousecrew-compact-${first}`, 'SKILL.md'))
      .replaceAll('{{path}}', record.handoffPath);
    assert.equal(users()[0].message.content, expected);
    write(`BODY-${first}`, 1000);
    result();
    if (mode === 'work-companion') {
      assert.equal(state.processes.length, 1);
      assert.equal(fs.existsSync(record.handoffPath), false, 'the one permitted scratch path was moved');
      assert.equal(users().length, 2);
      assert.match(users()[1].message.content, /只写下面指定的这一份/);
      assert.ok(users()[1].message.content.includes(`mousecrew-compact-work${path.sep}SKILL.md`));
      assert.ok(users()[1].message.content.includes(record.handoffPath));
      result(0, { kind: 'task-notification' });
      assert.equal(record.results.size, 1);
      assert.equal(proc.stdin.writableEnded, false);
      write('BODY-work', 2000);
      result();
    }
    if (mode !== 'work') {
      const last = users().at(-1).message.content;
      assert.match(last, /只写下面指定的这一份/);
      assert.ok(last.includes(`mousecrew-memory-entries${path.sep}SKILL.md`));
      assert.ok(last.includes(record.handoffPath));
      assert.equal(proc.stdin.writableEnded, false);
      write('```json\n[]\n```', 3000);
      result();
    }
    assert.equal(proc.stdin.writableEnded, true);
    let returned = false;
    const waiting = state.subject.take(state.runtime).then(ready => { returned = true; return ready; });
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(returned, mode !== 'work', 'only multi-product prewrite hands over the results before close');
    proc.close(0);
    const ready = await waiting;
    const names = mode === 'work-companion' ? ['companion', 'work', 'entries'] : mode === 'companion' ? ['companion', 'entries'] : [first];
    assert.deepEqual([...ready.results.keys()], names);
    for (const [name, { handoffPath, handoff }] of ready.results) {
      assert.equal(fs.readFileSync(handoffPath, 'utf8'), handoff);
      const body = name === 'entries' ? '```json\n[]\n```' : `BODY-${name}`;
      if (mode !== 'work') assert.match(handoff, /^> 会话 .*\n/);
      assert.equal(require('../src/lib/handoff-file').stripHeader(handoff), body);
    }
    state.subject.destroy();
  });
}

test('Claude prewrite cleans its private session on config change, nonzero exit, and shutdown', t => {
  const changed = fixture(t);
  assert.equal(changed.subject.start(changed.runtime), true);
  const changedRecord = changed.subject.record;
  fs.mkdirSync(path.dirname(changedRecord.forkSessionFile), { recursive: true });
  fs.writeFileSync(changedRecord.forkSessionFile, 'fork session\n');
  changed.subject.updateConfig({ ...changed.cfg, model: 'opus' });
  assert.equal(changedRecord.proc.killedWith, 'SIGTERM');
  assert.equal(fs.existsSync(changedRecord.forkSessionFile), false);
  assert.equal(fs.existsSync(changedRecord.root), false);

  const failed = fixture(t);
  assert.equal(failed.subject.start(failed.runtime), true);
  const failedRecord = failed.subject.record;
  fs.mkdirSync(path.dirname(failedRecord.forkSessionFile), { recursive: true });
  fs.writeFileSync(failedRecord.forkSessionFile, 'fork session\n');
  failed.processes[0].close(7);
  assert.equal(failed.subject.record, null);
  assert.equal(fs.existsSync(failedRecord.forkSessionFile), false);
  assert.equal(failed.logs.some(line => line.includes('code=EXIT_7')), true);

  const shutdown = fixture(t);
  assert.equal(shutdown.subject.start(shutdown.runtime), true);
  const shutdownRecord = shutdown.subject.record;
  fs.mkdirSync(path.dirname(shutdownRecord.forkSessionFile), { recursive: true });
  fs.writeFileSync(shutdownRecord.forkSessionFile, 'fork session\n');
  shutdown.subject.destroy();
  assert.equal(shutdownRecord.proc.killedWith, 'SIGTERM');
  assert.equal(fs.existsSync(shutdownRecord.forkSessionFile), false);
  assert.equal(fs.existsSync(shutdownRecord.root), false);
});

// 记忆库关着的纯陪伴窗口，预写只问开场那份、只落 handoff.md，条目那份从不问。
test('记忆库关着：Claude 预写只问开场、只出 handoff.md，条目那份不问', async t => {
  const state = fixture(t, { compactKind: 'companion' });
  state.cfg.memory = { library: false, recall: true };
  assert.equal(state.subject.start(state.runtime), true);
  const { record } = state.subject;
  const proc = state.processes[0];
  assert.deepEqual(record.products.map(product => product.name), ['companion']);
  const users = () => proc.writes.filter(row => row.type === 'user');
  assert.equal(users().length, 1);
  const seat = path.resolve(__dirname, '..', 'kit/seat');
  const expected = fs.readFileSync(path.join(seat, 'wash-message.md'), 'utf8')
    .replaceAll('{{skill}}', path.join(seat, 'skills', 'mousecrew-compact-companion', 'SKILL.md'))
    .replaceAll('{{path}}', record.handoffPath);
  assert.equal(users()[0].message.content, expected);
  assert.equal(users()[0].message.content.includes('mousecrew-memory-entries'), false);
  fs.writeFileSync(record.handoffPath, 'OPENING-ONLY');
  const writtenAt = new Date(record.startedAt + 1000);
  fs.utimesSync(record.handoffPath, writtenAt, writtenAt);
  proc.say({ type: 'result', subtype: 'success', num_turns: 1, result: 'written', session_id: record.forkSessionId });
  proc.close(0);
  const ready = await state.subject.take(state.runtime, 10_000);
  assert.deepEqual([...ready.results.keys()], ['companion']);
  const { handoff, handoffPath } = ready.results.get('companion');
  assert.equal(handoffPath, record.handoffPath);
  assert.equal(path.basename(handoffPath), 'handoff.md');
  assert.equal(handoff, 'OPENING-ONLY');
  assert.equal(proc.stdin.writableEnded, true);
  state.subject.destroy();
});

test('prewrite fork never mounts workspace hooks or touches the foreground hook files', t => {
  const state = fixture(t);
  const workDir = state.cfg.workDir;
  fs.mkdirSync(path.join(workDir, '.agents'), { recursive: true });
  fs.writeFileSync(path.join(workDir, '.agents', 'hooks.json'), JSON.stringify({
    hooks: { PreToolUse: [{ matcher: '*', hooks: [{ type: 'command', command: 'echo workspace-hook' }] }] },
  }));
  const sentinelDirectory = path.join(workDir, '.mousecrew', 'hooks');
  const sentinel = path.join(sentinelDirectory, 'sentinel.txt');
  fs.mkdirSync(sentinelDirectory, { recursive: true });
  fs.writeFileSync(sentinel, 'SENTINEL\n');
  const sentinelMtime = fs.statSync(sentinel).mtimeMs;
  const entriesBefore = fs.readdirSync(sentinelDirectory);

  assert.equal(state.subject.start(state.runtime), true);
  t.after(() => state.subject.destroy());
  const spawn = state.spawns[0];
  const settings = JSON.parse(flagValue(spawn.args, '--settings'));
  assert.equal(spawn.args.includes('--include-hook-events'), false, '分叉不带事件开关');
  for (const entries of Object.values(settings.hooks || {})) {
    for (const entry of entries) {
      for (const hook of entry.hooks || []) {
        assert.equal((hook.command || '').includes('workspace-hook'), false, '分叉不挂清单条目');
      }
    }
  }
  assert.equal(fs.readFileSync(sentinel, 'utf8'), 'SENTINEL\n', '哨兵内容不变');
  assert.equal(fs.statSync(sentinel).mtimeMs, sentinelMtime, '哨兵 mtime 不变');
  assert.deepEqual(fs.readdirSync(sentinelDirectory).sort(), entriesBefore.sort(), '目录里没多文件');
});
