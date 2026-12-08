const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { EventEmitter } = require('node:events');
const { AgentRuntime } = require('../src/lib/agent-runtime');
const { load, normalizeAgent } = require('../src/config');
const { CREW_TOOL_NAMES, TODO_TOOL_NAMES, REPLY_ATTACHMENT_TOOL_NAMES, MEMORY_TOOL_NAMES } = require('../src/lib/McpConfig');
const ClaudeRunner = require('../src/lib/runners/claude');
const washDirectories = require('../kit/core/wash-dirs/washDirectories');
const PiRunner = require('../src/lib/runners/pi');
const createRunner = require('../src/lib/runners');
const quotaExtension = require('../kit/pi/quota');
const approvalExtension = require('../kit/pi/approval');
const assertPrivateFile = require('./assert-private-file');
// A path spliced into a bash command has to look the way bash will read it: on Windows
// the native `D:\…` spelling loses its backslashes to bash escapes, so the command really
// names a different place. The assertions stay as they were; only the spelling changes.
const inCommand = value => value.replace(/\\/g, '/');
const MCP_EXTENSION = require.resolve('pi-mcp-adapter');
const BACKGROUND_EXTENSION = path.resolve(__dirname, '../kit/pi/background.js');
const BASH_DESCRIPTION_EXTENSION = path.resolve(__dirname, '../kit/pi/bashDescription.js');
const PGREP_GUARD_EXTENSION = path.resolve(__dirname, '../kit/pi/pgrepFlGuard.js');
const WEB_EXTENSION = path.resolve(__dirname, '../kit/pi/web.js');
const QUOTA_EXTENSION = path.resolve(__dirname, '../kit/pi/quota.js');
const WAKE_EXTENSION = path.resolve(__dirname, '../kit/pi/wake.ts');
const WASH_STOP_EXTENSION = path.resolve(__dirname, '../kit/pi/washStop.ts');
const SELF_COMPACTION_EXTENSION = path.resolve(__dirname, '../kit/pi/selfCompaction.ts');
const REMOTE_COMPACTION_EXTENSION = path.resolve(__dirname, '../kit/pi/remoteCompaction.ts');
const OPENING_LINE = path.resolve(__dirname, '../kit/seat/opening-line.md');
const BASE_PROMPT = path.resolve(__dirname, '../kit/seat/base-prompt.md');
const { ATTACHED_NOTE, COMMON_HABITS, EMBEDDED_MANUAL, HARNESS_MANUAL, renderManual } = require('../src/lib/runners/system-prompt');
const residentManual = () => [COMMON_HABITS, HARNESS_MANUAL].map(file => renderManual(fs.readFileSync(file), { claudeMd: true }).toString('utf8')).join('\n\n');
const attachedManual = () => [ATTACHED_NOTE, ...EMBEDDED_MANUAL].map(file => fs.readFileSync(file, 'utf8'));

function washStopArgs(workDir = PI_MCP_DIR, id = 'test-pi') {
  return ['-e', WASH_STOP_EXTENSION, '--mousecrew-wash-stop-gate',
    path.join(workDir, '.mousecrew', 'wash-stop', id, 'gate.json')];
}

const SEAT = path.resolve(__dirname, '../kit/seat');
// 每种模式上下文快满时写哪份：skill、后面接的详情文件（可空）、要不要详情那一节。
const COMPACTION_BY_MODE = {
  work: { skill: 'mousecrew-compact' },
  companion: { skill: 'mousecrew-compact-companion', requireDetails: false },
  'work-companion': { skill: 'mousecrew-compact-companion', detailsFile: 'compact-details-work-companion.md' },
};

function selfCompactionArgs(workDir = PI_MCP_DIR, id = 'test-pi', openingHandoffFile = null, compactKind = 'work') {
  const mode = COMPACTION_BY_MODE[compactKind];
  return [
    '-e', SELF_COMPACTION_EXTENSION,
    '--mousecrew-self-compaction', JSON.stringify({
      directory: path.join(workDir, '.mousecrew', 'compact', id),
      openingHandoffFile,
      threadsPath: path.join(workDir, '.mousecrew', 'compact-threads', `${id}.json`),
      skillPath: path.join(SEAT, 'skills', mode.skill, 'SKILL.md'),
      ...(mode.detailsFile ? { detailsPath: path.join(SEAT, mode.detailsFile) } : {}),
      ...(mode.requireDetails === false ? { requireDetails: false } : {}),
      reminderPath: path.resolve(__dirname, '../kit/seat/compact-reminder.md'),
      locationPath: path.resolve(__dirname, '../kit/seat/compact-location.md'),
      fallbackPath: path.resolve(__dirname, '../kit/seat/recall-fallback.md'),
      threadsNotePath: path.resolve(__dirname, '../kit/seat/compact-threads-note.md'),
    }),
  ];
}

const APPROVAL_POLICY = {
  safeTools: ['read', 'grep', 'find', 'ls'],
  safeMcpTools: {
    mousecrew_browser: ['snapshot', 'screenshot', 'state'],
    mousecrew_reply_attachment: REPLY_ATTACHMENT_TOOL_NAMES,
    mousecrew_crew: CREW_TOOL_NAMES,
    mousecrew_todo: TODO_TOOL_NAMES,
    mousecrew_memory: MEMORY_TOOL_NAMES,
  },
};

// Every assistant message end also emits the per-call usage signal now; with an
// empty/absent usage object every field reports null.
const USAGE_EMPTY = {
  type: 'usage', input: null, cacheRead: null, cacheWrite: null, output: null,
  reasoning: null, listPriceUsd: null, billing: 'unknown', provider: null, model: null,
  stepMs: null,
};
const CLAUDE_MCP_DIR = path.join(os.tmpdir(), 'mousecrew-test-claude');
const PI_MCP_DIR = path.join(os.tmpdir(), 'mousecrew-test-pi');

function runner(overrides = {}) {
  const cfg = {
    id: 'test-claude', runner: 'claude', contextLimit: 200_000, compactKind: 'work',
    workDir: CLAUDE_MCP_DIR, claudeHome: path.join(os.tmpdir(), 'missing-claude-home'),
    localMcp: true, kimiCu: false, ...overrides,
  };
  fs.mkdirSync(cfg.workDir, { recursive: true });
  return new ClaudeRunner(cfg);
}

function claudePromptFixture(t) {
  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'claude-prompts-'));
  t.after(() => fs.rmSync(workDir, { recursive: true, force: true }));
  const custom = path.join(workDir, 'own.md');
  fs.writeFileSync(custom, 'WINDOW-ONLY-APRICOT\n');
  const make = overrides => runner({ workDir, localMcp: false, ...overrides });
  const promptPath = instance => {
    const args = instance.buildSpawnArgs().args;
    const files = args.filter((_, i) => args[i - 1] === '--system-prompt-file');
    assert.equal(files.length, 1, 'Claude accepts exactly one replacement file');
    assert.equal(args.includes('--append-system-prompt-file'), false);
    assert.ok(!args.includes(fs.readFileSync(HARNESS_MANUAL, 'utf8')));
    assert.ok(!args.includes(fs.readFileSync(custom, 'utf8')));
    return files[0];
  };
  return { workDir, custom, make, promptPath };
}

test('Claude always generates one private replacement prompt', t => {
  const { workDir, make, promptPath } = claudePromptFixture(t);
  const generated = promptPath(make());
  assert.ok(generated.startsWith(path.join(workDir, '.mousecrew') + path.sep));
  assert.equal(fs.readFileSync(generated, 'utf8'), [
    fs.readFileSync(OPENING_LINE, 'utf8'),
    fs.readFileSync(BASE_PROMPT, 'utf8'),
    residentManual(),
    ...attachedManual(),
  ].join('\n\n'));
});

test('Claude regenerates a private per-window prompt from all configured sources in order', t => {
  const { workDir, custom, make, promptPath } = claudePromptFixture(t);
  const instance = make({ systemPromptFile: 'own.md' });
  const generated = promptPath(instance);
  assert.ok(generated.startsWith(path.join(workDir, '.mousecrew') + path.sep));
  assert.notEqual(generated, custom);
  const fixed = [fs.readFileSync(OPENING_LINE, 'utf8'), fs.readFileSync(BASE_PROMPT, 'utf8'),
    residentManual(), ...attachedManual()].join('\n\n');
  assert.equal(fs.readFileSync(generated, 'utf8'), fixed + '\n\nWINDOW-ONLY-APRICOT\n');
  assertPrivateFile(generated, () => assert.equal(fs.statSync(generated).mode & 0o777, 0o600));
  fs.writeFileSync(generated, 'stale generated content must never become a source');
  fs.writeFileSync(custom, 'UPDATED-WINDOW\n');
  assert.equal(promptPath(instance), generated);
  assert.equal(fs.readFileSync(generated, 'utf8'), fixed + '\n\nUPDATED-WINDOW\n');
  const other = promptPath(make({ id: 'another-window', systemPromptFile: custom }));
  assert.notEqual(other, generated);
});

test('Claude refuses missing, non-file or unreadable prompt sources with the exact path', t => {
  const { workDir, custom, make } = claudePromptFixture(t);
  const lstat = fs.lstatSync;
  const missing = t.mock.method(fs, 'lstatSync', (file, ...args) => {
    if (file === HARNESS_MANUAL) throw Object.assign(new Error('missing fixture'), { code: 'ENOENT' });
    return lstat(file, ...args);
  });
  assert.throws(() => make().buildSpawnArgs(), e => e.message.includes(HARNESS_MANUAL) && e.message.includes('ENOENT'));
  missing.mock.restore();
  const absent = path.join(workDir, 'missing.md');
  assert.throws(() => make({ systemPromptFile: absent }).buildSpawnArgs(), e => e.message.includes(absent));
  assert.throws(() => make({ systemPromptFile: workDir }).buildSpawnArgs(), e => e.message.includes(workDir) && e.message.includes('file'));
  const access = fs.accessSync;
  for (const denied of [HARNESS_MANUAL, custom]) {
    const mock = t.mock.method(fs, 'accessSync', (file, ...args) => {
      if (file === denied) throw Object.assign(new Error('unreadable fixture'), { code: 'EACCES' });
      return access(file, ...args);
    });
    assert.throws(() => make({ systemPromptFile: custom }).buildSpawnArgs(), e => e.message.includes(denied) && e.message.includes('EACCES'));
    mock.mock.restore();
  }
});

test('Claude failed prompt replacement leaves the old complete file and no temporary file', t => {
  const { custom, make, promptPath } = claudePromptFixture(t);
  const instance = make({ systemPromptFile: custom });
  const generated = promptPath(instance);
  const before = fs.readFileSync(generated, 'utf8');
  fs.writeFileSync(custom, 'new source');
  const rename = fs.renameSync;
  t.mock.method(fs, 'renameSync', (from, to) => {
    if (to === generated) throw Object.assign(new Error('rename fixture failure'), { code: 'EACCES' });
    return rename(from, to);
  });
  assert.throws(() => instance.buildSpawnArgs(), e => e.message.includes(generated));
  assert.equal(fs.readFileSync(generated, 'utf8'), before);
  assert.deepEqual(fs.readdirSync(path.dirname(generated)), [path.basename(generated)]);
});

test('Claude cannot use the generated prompt as its source, including a source symlink', t => {
  const { custom, make, promptPath, workDir } = claudePromptFixture(t);
  const generated = promptPath(make({ systemPromptFile: custom }));
  assert.throws(() => make({ systemPromptFile: generated }).buildSpawnArgs(), /must not be its generated file/);
  const link = path.join(workDir, 'linked-source.md');
  fs.symlinkSync(generated, link);
  assert.throws(() => make({ systemPromptFile: link }).buildSpawnArgs(), /must not be its generated file/);
});

test('Claude refuses a redirected private prompt directory without writing outside the workspace', t => {
  const { workDir, custom, make } = claudePromptFixture(t);
  const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'claude-prompt-outside-'));
  t.after(() => fs.rmSync(outside, { recursive: true, force: true }));
  fs.symlinkSync(outside, path.join(workDir, '.mousecrew'));
  assert.throws(() => make({ systemPromptFile: custom }).buildSpawnArgs(), /private prompt directory/);
  assert.deepEqual(fs.readdirSync(outside), []);
});

test('the Claude init event publishes its filtered command list before ready', () => {
  assert.deepEqual(runner().translate({
    type: 'system',
    subtype: 'init',
    session_id: 'session-a',
    slash_commands: ['usage', 'cost', 'context', 'skill-a', 'mcp', 'clear', 'compact', 'model', 'doctor'],
    terminal_slash_commands: ['doctor'],
    skills: ['skill-a'],
  }), [
    { type: 'session', sessionId: 'session-a' },
    { type: 'commands:replace', commands: [
      { name: 'usage', execution: 'local' },
      { name: 'cost', execution: 'local' },
      { name: 'context', execution: 'local' },
      { name: 'skill-a', execution: 'model' },
      { name: 'mcp', execution: 'unknown' },
    ] },
    { type: 'ready' },
    { type: 'background:turn-start', boundary: { unavailable: true } },
  ]);
});

test('Claude opens interjection delivery after the ordinary replay and keeps duplicate FIFO order', () => {
  const claude = runner();
  assert.equal(claude.buildSpawnArgs().args.includes('--replay-user-messages'), true);
  claude.thinkingBlocks.set(3, { id: 'thought-active' });
  claude.pendingUsage = { input: 12 };
  const writes = [];
  const proc = { stdin: { writable: true, write: value => writes.push(JSON.parse(value)) } };
  claude.write(proc, 'same words');
  assert.equal(claude.interjectionReady(), false);
  const replay = text => claude.translate({
    type: 'user', isReplay: true, message: { role: 'user', content: [{ type: 'text', text }] },
  });
  assert.deepEqual(replay('same words'), [{ type: 'prompt:accepted' }]);
  assert.equal(claude.interjectionReady(), true);
  claude.thinkingBlocks.set(3, { id: 'thought-active' });
  claude.pendingUsage = { input: 12 };
  claude.interject(proc, 'same words', [
    { type: 'image', data: 'cGljdHVyZQ==', mimeType: 'image/jpeg' },
  ]);
  claude.interject(proc, 'same words');
  claude.interject(proc, 'different words');
  assert.deepEqual(writes, [{
    type: 'user', message: { role: 'user', content: 'same words' },
  }, {
    type: 'user',
    message: { role: 'user', content: [
      { type: 'text', text: 'same words' },
      { type: 'image', source: { type: 'base64', media_type: 'image/jpeg', data: 'cGljdHVyZQ==' } },
    ] },
  }, {
    type: 'user', message: { role: 'user', content: 'same words' },
  }, {
    type: 'user', message: { role: 'user', content: 'different words' },
  }]);
  assert.equal(claude.thinkingBlocks.get(3).id, 'thought-active');
  assert.deepEqual(claude.pendingUsage, { input: 12 });
  assert.deepEqual(replay('same words'), [{ type: 'interjection:delivered', text: 'same words' }]);
  assert.deepEqual(replay('same words'), [{ type: 'interjection:delivered', text: 'same words' }]);
  assert.deepEqual(replay('different words'), [{
    type: 'interjection:delivered', text: 'different words',
  }]);
});

test('Claude delivers a previous-turn interjection when it replays before the new opener', () => {
  for (const [leftover, nextPrompt] of [
    ['same words', 'same words'],
    ['leftover words', 'new prompt'],
  ]) {
    const claude = runner();
    const proc = { stdin: { writable: true, write: () => {} } };
    const replay = text => claude.translate({
      type: 'user', isReplay: true, message: { role: 'user', content: [{ type: 'text', text }] },
    });

    claude.write(proc, 'old prompt');
    replay('old prompt');
    claude.interject(proc, leftover);
    claude.translate({ type: 'result', subtype: 'success', result: 'stopped' });
    claude.write(proc, nextPrompt);

    assert.deepEqual(replay(leftover), [{ type: 'interjection:delivered', text: leftover }]);
    assert.equal(claude.interjectionReady(), false);
    assert.deepEqual(replay(nextPrompt), [{ type: 'prompt:accepted' }]);
    assert.equal(claude.interjectionReady(), true);
  }
});

test('Claude local command output is one command result without assistant text or usage', () => {
  const claude = runner();
  claude.translate({ type: 'system', subtype: 'init' });
  assert.deepEqual(claude.translate({
    type: 'assistant',
    message: {
      model: '<synthetic>',
      content: [{ type: 'text', text: 'usage output' }],
      usage: { input_tokens: 0, output_tokens: 0 },
    },
    local_command_run: { command: 'usage', args: '' },
  }), []);
  assert.deepEqual(claude.translate({
    type: 'result', num_turns: 0, local_command: 'usage',
    result: 'usage output', total_cost_usd: 12.34,
  }), [{ type: 'command:done', command: 'usage', text: 'usage output' }]);
  assert.equal(claude.settleUsage(), null);
});

test('Claude local command output without a result command still stays out of assistant text', () => {
  const claude = runner();
  assert.deepEqual(claude.translate({
    type: 'assistant',
    message: { model: '<synthetic>', content: [{ type: 'text', text: 'unavailable here' }] },
    local_command_outcome: { kind: 'unavailable_headless' },
  }), []);
  assert.deepEqual(claude.translate({
    type: 'result', num_turns: 0, result: 'unavailable here',
  }), [{ type: 'command:done', command: null, text: 'unavailable here' }]);
});

test('Claude keeps background subagent events out of the main turn and preserves follow-up', () => {
  const claude = runner();
  const parent = 'toolu_agent504';
  const assistant = content => ({ type: 'assistant', message: { content } });
  const user = content => ({ type: 'user', message: { content } });
  const tool = (id, name) => ({ type: 'tool_use', id, name, input: { command: 'echo probe' } });
  const result = id => ({ type: 'tool_result', tool_use_id: id, content: 'done' });
  const marked = event => ({ ...event, parent_tool_use_id: parent });
  const mainTool = assistant([tool('main-tool', 'Bash')]);
  assert.equal(claude.translate(mainTool).find(signal => signal.type === 'tool').name, 'Bash');
  const subEvents = [
    assistant([tool('sub-tool', 'Bash')]),
    user([result('sub-tool')]),
    assistant([{ type: 'text', text: 'sub finished' }]),
    assistant([{ type: 'thinking', thinking: 'sub thought' }]),
    { type: 'stream_event', event: { type: 'content_block_start', index: 0, content_block: { type: 'thinking' } } },
    { type: 'stream_event', event: { type: 'content_block_delta', index: 0, delta: { type: 'thinking_delta', thinking: 'sub thought' } } },
    { type: 'stream_event', event: { type: 'content_block_stop', index: 0 } },
    { type: 'stream_event', event: { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'sub text' } } },
    { type: 'system', subtype: 'init' },
    { type: 'unknown-subagent-event', detail: 'sub raw' },
  ];
  for (const event of subEvents) assert.deepEqual(claude.translate(marked(event)), []);
  assert.deepEqual([...claude.toolNames.keys()], ['main-tool']);
  assert.equal(claude.translate(user([result('main-tool')])).find(signal => signal.type === 'tool').name, 'Bash');
  assert.ok(claude.translate(assistant([{ type: 'text', text: 'main text' }])).some(signal => signal.type === 'delta' && signal.text === 'main text'));
  assert.deepEqual(claude.translate(assistant([{ type: 'thinking', thinking: 'main thought' }])), []);
  assert.ok(claude.translate({ type: 'stream_event', event: { type: 'content_block_start', index: 0, content_block: { type: 'thinking' } } }).some(signal => signal.type === 'thinking' && signal.phase === 'start'));
  assert.ok(claude.translate({ type: 'stream_event', event: { type: 'content_block_delta', index: 0, delta: { type: 'thinking_delta', thinking: 'main thought' } } }).some(signal => signal.type === 'thinking' && signal.text === 'main thought'));
  assert.ok(claude.translate({ type: 'stream_event', event: { type: 'content_block_stop', index: 0 } }).some(signal => signal.type === 'thinking' && signal.phase === 'end'));
  assert.ok(claude.translate({ type: 'system', subtype: 'init' }).some(signal => signal.type === 'background:turn-start'));
  assert.ok(claude.translate({ type: 'system', subtype: 'task_notification', task_id: 'task-a', run_id: 'run-a', status: 'completed' }).some(signal => signal.type === 'background:notification'));
  assert.ok(claude.translate({ type: 'system', subtype: 'init' }).some(signal => signal.type === 'background:turn-start'));
});

test('Claude recorded background sequence does not add a turn between main result and task notification', () => {
  const claude = runner();
  const events = [
    { type: 'system', subtype: 'init' },
    { type: 'assistant', parent_tool_use_id: null, message: { content: [{ type: 'tool_use', id: 'agent', name: 'Agent', input: {} }] } },
    { type: 'assistant', parent_tool_use_id: 'agent', message: { content: [{ type: 'tool_use', id: 'sub-1', name: 'Bash', input: {} }] } },
    { type: 'result', subtype: 'success', result: 'main finished' },
    { type: 'user', parent_tool_use_id: 'agent', message: { content: [{ type: 'tool_result', tool_use_id: 'sub-1', content: 'done' }] } },
    { type: 'assistant', parent_tool_use_id: 'agent', message: { content: [{ type: 'tool_use', id: 'sub-2', name: 'Bash', input: {} }] } },
    { type: 'user', parent_tool_use_id: 'agent', message: { content: [{ type: 'tool_result', tool_use_id: 'sub-2', content: 'done' }] } },
    { type: 'assistant', parent_tool_use_id: 'agent', message: { content: [{ type: 'text', text: 'sub finished' }] } },
    { type: 'system', subtype: 'task_notification', task_id: 'task-a', run_id: 'run-a', status: 'completed' },
    { type: 'system', subtype: 'init' },
    { type: 'assistant', parent_tool_use_id: null, message: { content: [{ type: 'text', text: 'follow-up' }] } },
    { type: 'result', subtype: 'success', result: 'follow-up' },
  ];
  const translated = events.map(event => claude.translate(event));
  for (const index of [4, 5, 6, 7]) assert.deepEqual(translated[index], []);
  assert.ok(translated[8].some(signal => signal.type === 'background:notification'));
  assert.ok(translated[9].some(signal => signal.type === 'background:turn-start'));
  assert.ok(translated[10].some(signal => signal.type === 'delta' && signal.text === 'follow-up'));
  assert.ok(translated[11].some(signal => signal.type === 'done'));
});

test('Claude task lifecycle events become runner-neutral background signals', () => {
  const claude = runner();
  const session = { type: 'session', sessionId: 'session-a' };
  assert.deepEqual(claude.translate({ type: 'system', subtype: 'task_started', session_id: 'session-a',
    task_id: 'task-a', description: 'Inspect package', subagent_type: 'Explore', is_backgrounded: true }), [session, {
    type: 'background:started', taskId: 'task-a', runId: null, toolUseId: null, taskType: null,
    subagentType: 'Explore', description: 'Inspect package', lastTool: null, status: null,
    endTime: null, summary: null, outputFile: null, usage: null,
  }]);
  assert.deepEqual(claude.translate({ type: 'system', subtype: 'task_progress', session_id: 'session-a',
    task_id: 'task-a', description: 'Reading package.json', last_tool_name: 'Read',
    usage: { total_tokens: 1200, tool_uses: 2, duration_ms: 350 } }), [session, {
    type: 'background:progress', taskId: 'task-a', runId: null, toolUseId: null, taskType: null,
    subagentType: null, description: 'Reading package.json', lastTool: 'Read', status: null,
    endTime: null, summary: null, outputFile: null, usage: { tokens: 1200, toolUses: 2, durationMs: 350 },
  }]);
  assert.deepEqual(claude.translate({ type: 'system', subtype: 'task_updated', session_id: 'session-a',
    task_id: 'task-a', patch: { status: 'completed' } }), [session, {
    type: 'background:updated', taskId: 'task-a', runId: null, toolUseId: null, taskType: null,
    subagentType: null, description: '', lastTool: null, status: 'completed',
    endTime: null, summary: null, outputFile: null, usage: null,
  }]);
  assert.deepEqual(claude.translate({ type: 'system', subtype: 'task_notification', session_id: 'session-a',
    task_id: 'task-a', run_id: 'run-a', status: 'completed', summary: 'Package inspected',
    usage: { total_tokens: 1800, tool_uses: 3, duration_ms: 500 } }), [session, {
    type: 'background:notification', taskId: 'task-a', runId: 'run-a', toolUseId: null, taskType: null,
    subagentType: null, description: '', lastTool: null, status: 'completed',
    endTime: null, summary: 'Package inspected', outputFile: null, usage: { tokens: 1800, toolUses: 3, durationMs: 500 },
  }]);
});

test('Claude recognizes only task-notification replays with a run ID', () => {
  const claude = runner();
  const replay = { type: 'user', isReplay: true, origin: { kind: 'task-notification', runId: 'run-a' }, message: { content: 'done' } };
  assert.deepEqual(claude.translate(replay), [{ type: 'background:replay', runId: 'run-a' }]);
  for (const event of [
    { ...replay, isReplay: false },
    { ...replay, origin: { kind: 'task-notification' } },
    { ...replay, origin: { kind: 'other', runId: 'run-a' } },
  ]) assert.equal(claude.translate(event).some(signal => signal.type === 'background:replay'), false);
});

test('recording A excludes the two internal foreground Bash starts', () => {
  const events = fs.readFileSync(path.join(__dirname, 'fixtures/claude-background-stream/A.jsonl'), 'utf8').trim().split('\n').map(JSON.parse);
  const claude = runner();
  for (const line of [52, 53]) assert.deepEqual(claude.translate(events[line - 1]), []);
});

test('Claude filters subsequent events for subagent tasks and top-level foreground tasks until a snapshot lists them', () => {
  const claude = runner();
  const start = { type: 'system', subtype: 'task_started', session_id: 'session-a',
    task_id: 'inner', parent_task_id: 'parent', is_backgrounded: false };
  assert.deepEqual(claude.translate(start), []);
  for (const subtype of ['task_progress', 'task_updated', 'task_notification']) {
    assert.deepEqual(claude.translate({ type: 'system', subtype, session_id: 'session-a', task_id: 'inner' }), []);
  }
  assert.deepEqual(claude.translate({ type: 'system', subtype: 'task_started', session_id: 'session-a',
    task_id: 'foreground', is_backgrounded: false }), []);
  for (const subtype of ['task_progress', 'task_updated', 'task_notification']) {
    assert.deepEqual(claude.translate({ type: 'system', subtype, session_id: 'session-a', task_id: 'foreground' }), []);
  }
  claude.translate({ type: 'system', subtype: 'background_tasks_changed', session_id: 'session-a',
    tasks: [{ task_id: 'foreground', task_type: 'local_bash' }, { task_id: 'inner', task_type: 'local_bash' }] });
  assert.ok(claude.translate({ type: 'system', subtype: 'task_notification', session_id: 'session-a',
    task_id: 'foreground' }).some(signal => signal.type === 'background:notification'));
  assert.deepEqual(claude.translate({ type: 'system', subtype: 'task_notification', session_id: 'session-a', task_id: 'inner' }), []);
  assert.ok(claude.translate({ type: 'system', subtype: 'task_notification', session_id: 'session-b',
    task_id: 'inner' }).some(signal => signal.type === 'background:notification'));
});

test('Claude declares per-task stop before work and preserves follow-up result origin', () => {
  const claude = runner();
  const writes = [];
  assert.equal(claude.initialize({
    stdin: { writable: true, write: value => writes.push(JSON.parse(value)) },
  }), false);
  assert.equal(writes.length, 1);
  assert.equal(writes[0].type, 'control_request');
  assert.equal(typeof writes[0].request_id, 'string');
  assert.deepEqual(writes[0].request, {
    subtype: 'initialize', perTaskStopAffordance: true,
  });

  assert.deepEqual(claude.translate({
    type: 'result', result: 'follow-up', session_id: null,
    origin: { kind: 'task-notification', producer: 'session-task', runId: 'run-a' },
  }).at(-1), {
    type: 'done', text: 'follow-up', sessionId: null, cost: 0,
    origin: { kind: 'task-notification', runId: 'run-a' },
  });
});

test('Claude marks only a zero-turn empty notification result', () => {
  const result = { type: 'result', num_turns: 0, result: '', origin: { kind: 'task-notification' } };
  assert.equal(runner().translate(result).at(-1).emptyNotification, true);
  for (const event of [
    { ...result, num_turns: 1 },
    { ...result, result: 'modeled answer' },
    { ...result, origin: { kind: 'user' } },
  ]) assert.equal(runner().translate(event).at(-1).emptyNotification, undefined);
});

test('Claude wake hooks are absent byte-for-byte without items and one-per-item when configured', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "mousecrew-claude-wake-'$()-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const without = runner({ workDir: root }).buildSpawnArgs(null).args;
  const empty = runner({ workDir: root, wakeItems: [] }).buildSpawnArgs(null).args;
  assert.deepEqual(empty, without);
  const baselineSettings = JSON.parse(without[without.indexOf('--settings') + 1]);
  assert.equal(baselineSettings.hooks?.SessionStart, undefined);

  const wakeItems = [
    { name: "身份 '$()\n一", mode: 'file', path: path.join(root, "identity '$()\n.md"), maxBytes: 9000 },
    {
      name: '记忆二', mode: 'command', command: [path.join(root, "command ' $()")],
      timeoutMs: 5000, maxBytes: 9000,
    },
  ];
  const args = runner({ workDir: root, wakeItems }).buildSpawnArgs(null).args;
  const settings = JSON.parse(args[args.indexOf('--settings') + 1]);
  assert.equal(settings.hooks.SessionStart.length, 2);
  for (const entry of settings.hooks.SessionStart) {
    assert.equal(entry.matcher, '');
    assert.equal(entry.hooks.length, 1);
    assert.equal(entry.hooks[0].type, 'command');
    assert.match(entry.hooks[0].command, /wakeItem\.js/);
    assert.match(entry.hooks[0].command, /ELECTRON_RUN_AS_NODE=1/);
  }
});

test('Claude wake hooks follow the window config after updateConfig, not the one the window was built with', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mousecrew-claude-wake-update-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const first = { name: 'first', mode: 'file', path: path.join(root, 'first-only.md'), maxBytes: 9000 };
  const second = { name: 'second', mode: 'file', path: path.join(root, 'second-added.md'), maxBytes: 9000 };
  const runtime = new AgentRuntime(normalizeAgent({
    id: 'claude-wake-update', transport: 'local', runner: 'claude', workDir: root,
    claudeHome: path.join(root, 'missing-claude-home'), wakeItems: [first],
  }), { dataDir: root, spawn: () => { throw new Error('no process expected'); } });
  const sessionStart = () => {
    const args = runtime.runner.buildSpawnArgs(null).args;
    return JSON.parse(args[args.indexOf('--settings') + 1]).hooks?.SessionStart || [];
  };
  assert.equal(sessionStart().length, 1);
  runtime.updateConfig({ ...runtime.cfg, wakeItems: [first, second] });
  const hooks = sessionStart();
  assert.equal(hooks.length, 2);
  assert.ok(hooks[0].hooks[0].command.includes('first-only.md'));
  assert.ok(hooks[1].hooks[0].command.includes('second-added.md'));
  runtime.updateConfig({ ...runtime.cfg, wakeItems: [] });
  assert.deepEqual(sessionStart(), []);
});

test('Claude hides Mousecrew wake hook progress and responses while preserving every user hook event', () => {
  const claude = runner({
    wakeItems: [{ name: 'identity', mode: 'file', path: '/tmp/identity', maxBytes: 9000 }],
  });
  const tag = '__MOUSECREW_CLAUDE_WAKE_HOOK_V1__\n';
  const started = (hook_id, hook_name = 'SessionStart:startup') => ({
    type: 'system', subtype: 'hook_started', hook_id, hook_name, hook_event: 'SessionStart',
  });
  const progress = (hook_id, overrides = {}) => ({
    type: 'system', subtype: 'hook_progress', hook_id, hook_name: 'SessionStart:startup',
    hook_event: 'SessionStart', stdout: '', stderr: '', output: '', ...overrides,
  });
  const response = (hook_id, overrides = {}) => ({
    type: 'system', subtype: 'hook_response', hook_id, hook_name: 'SessionStart:startup',
    hook_event: 'SessionStart', exit_code: 0, outcome: 'success', ...overrides,
  });

  assert.deepEqual(claude.translate(started('ours-ok')), []);
  assert.deepEqual(claude.translate({
    type: 'control_response', response: { subtype: 'success' },
  }), []);
  assert.deepEqual(claude.translate(progress('ours-ok', { stderr: tag })), []);
  assert.deepEqual(claude.translate(response('ours-ok', {
    stderr: tag, output: 'wake body',
  })), []);
  const hiddenBody = 'MOU640_SECRET_PROGRESS_BODY';
  const hidden = claude.translate(progress('ours-secret', {
    stderr: tag, stdout: hiddenBody, output: hiddenBody,
  }));
  assert.deepEqual(hidden, []);
  assert.doesNotMatch(JSON.stringify(hidden), new RegExp(hiddenBody));

  assert.deepEqual(claude.translate(started('ours-fail')), []);
  const failed = claude.translate(response('ours-fail', {
    exit_code: 1, outcome: 'error', stderr: `${tag}/private/path`,
    stdout: 'secret wake body', output: 'secret wake body',
  }));
  assert.equal(failed.length, 1);
  assert.match(failed[0].text, /开窗文件没递成/);
  assert.doesNotMatch(failed[0].text, /private|secret|wake body/);

  const userStart = started('user-hook', 'SessionStart:user-hook');
  const userProgress = progress('user-hook', {
    hook_name: 'SessionStart:user-hook', stdout: 'user progress', output: 'user progress',
  });
  const userResponse = response('user-hook', {
    hook_name: 'SessionStart:user-hook', stdout: 'user stdout', output: 'user output',
  });
  assert.deepEqual(claude.translate(userStart), []);
  const drawnProgress = claude.translate(userProgress);
  assert.equal(drawnProgress.length, 2);
  assert.match(drawnProgress[0].text, /system\/hook_started/);
  assert.match(drawnProgress[0].text, /user-hook/);
  assert.match(drawnProgress[1].text, /system\/hook_progress/);
  assert.match(drawnProgress[1].text, /user progress/);
  const drawnResponse = claude.translate(userResponse);
  assert.equal(drawnResponse.length, 1);
  assert.match(drawnResponse[0].text, /system\/hook_response/);
  assert.match(drawnResponse[0].text, /user stdout/);
});

test('Claude only overrides its child config directory when claudeHome was explicit', () => {
  assert.deepEqual(runner({
    claudeHome: '/tmp/explicit-claude-home', claudeHomeExplicit: true,
  }).buildSpawnArgs(null).env, {
    CLAUDE_CONFIG_DIR: '/tmp/explicit-claude-home',
  });
  assert.equal(runner({ claudeHomeExplicit: false }).buildSpawnArgs(null).env, undefined);
});

test('Claude ask and never modes build their exact permission arguments', () => {
  const ask = runner({ permissions: 'ask' }).buildSpawnArgs(null).args;
  assert.equal(ask.includes('--dangerously-skip-permissions'), false);
  assert.deepEqual(ask.slice(ask.indexOf('--permission-mode'), ask.indexOf('--permission-mode') + 4), [
    '--permission-mode', 'default', '--permission-prompt-tool', 'stdio',
  ]);
  const never = runner({ permissions: 'never' }).buildSpawnArgs(null).args;
  assert.ok(never.includes('--dangerously-skip-permissions'));
  assert.equal(never.includes('--permission-prompt-tool'), false);
});

const TASK_TOOLS = ['TaskCreate', 'TaskGet', 'TaskList', 'TaskUpdate'];
const UNUSED_CLAUDE_TOOLS = ['Workflow', 'ScheduleWakeup', 'ListAgents'];

test('Claude replaces native todo tools and injects the three standalone MCPs', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'runner-todo-context-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const configFile = path.join(dir, 'config.json');
  const agentsFile = path.join(dir, 'agents.json');
  const tokenFile = path.join(dir, 'auth.json');
  fs.writeFileSync(configFile, JSON.stringify({
    host: '127.0.0.1', port: 4567, tokenFile,
  }));
  fs.writeFileSync(agentsFile, JSON.stringify({
    agents: [{
      id: 'mouse', runner: 'claude', workDir: dir, localMcp: false, kimiCu: false,
    }],
  }));
  fs.writeFileSync(tokenFile, JSON.stringify({ token: 'todo-test-token' }), { mode: 0o600 });
  const processAccess = name => ({
    token: 'runner-scoped-token', configDirectory: path.join(dir, 'mcp', name),
  });

  const standalone = load({ configFile, agentsFile, root: dir });
  const standaloneArgs = new ClaudeRunner(standalone.agents[0])
    .buildSpawnArgs(null, null, undefined, undefined, undefined, processAccess('standalone-claude')).args;
  const standaloneConfig = JSON.parse(fs.readFileSync(
    standaloneArgs[standaloneArgs.indexOf('--mcp-config') + 1], 'utf8',
  ));
  assert.deepEqual(Object.keys(standaloneConfig.mcpServers).sort(), [
    'mousecrew_crew', 'mousecrew_reply_attachment', 'mousecrew_todo',
  ]);
  const standaloneDenied = standaloneArgs[standaloneArgs.indexOf('--disallowedTools') + 1].split(',');
  assert.deepEqual(standaloneDenied, [...TASK_TOOLS, ...UNUSED_CLAUDE_TOOLS]);
  assert.equal(standaloneDenied.includes('TaskStop'), false);
  const standalonePi = normalizeAgent({
    id: 'mouse-pi', runner: 'pi', workDir: dir, permissions: 'never',
    localMcp: false, kimiCu: false,
    pi: { provider: 'provider-a', model: 'model-a', extensions: [], args: [] },
  }, [], {
    replyAttachmentMcp: standalone.config.replyAttachmentMcp,
    crewMcp: standalone.config.crewMcp,
    todoMcp: standalone.config.todoMcp,
  });
  const standalonePiArgs = new PiRunner(standalonePi)
    .buildSpawnArgs(null, null, undefined, undefined, undefined, processAccess('standalone-pi')).args;
  const standalonePiConfig = JSON.parse(fs.readFileSync(
    standalonePiArgs[standalonePiArgs.indexOf('--mcp-config') + 1], 'utf8',
  ));
  assert.deepEqual(Object.keys(standalonePiConfig.mcpServers).sort(), [
    'mousecrew_crew', 'mousecrew_reply_attachment', 'mousecrew_todo',
  ]);

  const app = load({ configFile, agentsFile, root: dir, appContext: true });
  const appArgs = new ClaudeRunner(app.agents[0])
    .buildSpawnArgs(null, null, undefined, undefined, undefined, processAccess('app-claude')).args;
  const mcpConfig = JSON.parse(fs.readFileSync(
    appArgs[appArgs.indexOf('--mcp-config') + 1], 'utf8',
  ));
  assert.deepEqual(Object.keys(mcpConfig.mcpServers).sort(), [
    'mousecrew_browser', 'mousecrew_crew', 'mousecrew_image',
    'mousecrew_reply_attachment', 'mousecrew_todo',
  ]);
  const denied = appArgs[appArgs.indexOf('--disallowedTools') + 1].split(',');
  assert.deepEqual(denied, [...TASK_TOOLS, ...UNUSED_CLAUDE_TOOLS]);
  assert.equal(denied.includes('TaskStop'), false);
});

test('Claude without the App todo keeps native todo tools and still drops unused ones', () => {
  const args = runner().buildSpawnArgs(null).args;
  assert.equal(args.filter(arg => arg === '--disallowedTools').length, 1);
  assert.deepEqual(args[args.indexOf('--disallowedTools') + 1].split(','), UNUSED_CLAUDE_TOOLS);
});

test('Claude translates tool approval and writes allow and deny protocol bytes', () => {
  const claude = runner();
  const input = { command: 'touch marker-file' };
  const [approval] = claude.translate({
    type: 'control_request', request_id: 'approval-1',
    request: {
      subtype: 'can_use_tool', tool_name: 'Bash', display_name: 'Run shell command',
      input, tool_use_id: 'tool-1',
    },
  });
  assert.deepEqual(approval, {
    type: 'approval', requestId: 'approval-1', tool: 'Bash', title: 'Run shell command',
    input: JSON.stringify(input), source: 'builtin', protocol: { input },
  });
  assert.deepEqual(claude.translate({
    type: 'control_request', request_id: 'approval-mcp',
    request: {
      subtype: 'can_use_tool', tool_name: 'mcp__kimi-cu__list_apps', input: {},
      mcp_server: { name: 'kimi-cu', source: 'user' },
    },
  })[0], {
    type: 'approval', requestId: 'approval-mcp', tool: 'mcp__kimi-cu__list_apps',
    title: 'mcp__kimi-cu__list_apps', input: '{}', source: 'mcp', server: 'kimi-cu',
    protocol: { input: {} },
  });
  const writes = [];
  const proc = { stdin: { writable: true, write: value => writes.push(JSON.parse(value)) } };
  claude.respondApproval(proc, approval, 'allow');
  claude.respondApproval(proc, { ...approval, requestId: 'approval-2' }, 'deny');
  assert.deepEqual(writes, [
    {
      type: 'control_response', response: {
        subtype: 'success', request_id: 'approval-1',
        response: { behavior: 'allow', updatedInput: input },
      },
    },
    {
      type: 'control_response', response: {
        subtype: 'success', request_id: 'approval-2',
        response: { behavior: 'deny', message: 'User denied this tool call' },
      },
    },
  ]);
});

test('Claude flags session-wash writes for instant approval and still asks for everything else', (t) => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'mousecrew-wash-claude-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const dirs = washDirectories(root, 'test-claude');
  for (const directory of [dirs.handoff, dirs.compact]) fs.mkdirSync(directory, { recursive: true });
  const claude = runner({ workDir: root });
  const ask = (tool_name, input, overrides = {}) => (Object.keys(overrides).length ? runner({ workDir: root, ...overrides }) : claude)
    .translate({
      type: 'control_request', request_id: 'r-1',
      request: { subtype: 'can_use_tool', tool_name, display_name: tool_name, input },
    })[0];
  const instant = signal => signal.instantAllow === true;
  // Git Bash treats unquoted native backslashes as escapes rather than path separators.
  const handoff = process.platform === 'win32' ? dirs.handoff.replace(/\\/g, '/') : dirs.handoff;
  const compact = process.platform === 'win32' ? dirs.compact.replace(/\\/g, '/') : dirs.compact;

  assert.equal(instant(ask('Write', { file_path: path.join(dirs.handoff, 'h.md'), content: 'x' })), true, 'own handoff write');
  assert.equal(instant(ask('Edit', { file_path: path.join(dirs.compact, 'c.md'), old_string: 'a', new_string: 'b' })), true, 'own compact edit');
  assert.equal(instant(ask('Bash', { command: `mkdir -p ${handoff}` })), true, 'bare mkdir -p of the handoff dir');
  assert.equal(instant(ask('Bash', { command: `mkdir -p "${compact}/sub dir"` })), true, 'quoted path under compact');

  assert.equal(instant(ask('Write', { file_path: path.join(dirs.handoff, '..', 'x.md') })), false, '".." escape');
  assert.equal(instant(ask('Write', { file_path: dirs.handoff + '/sub/../x.md' })), false, 'any ".." segment asks (raw string, never joined)');
  assert.equal(instant(ask('Write', { file_path: '@' + path.join(dirs.handoff, 'x.md') })), false, 'a tool-rewritten `@` prefix asks');
  assert.equal(instant(ask('Write', { file_path: 'file://' + dirs.handoff + '/x.md' })), false, 'a tool-rewritten `file:` prefix asks');
  assert.equal(instant(ask('Write', { file_path: '~/x.md' })), false, 'a tool-rewritten `~` prefix asks');
  assert.equal(instant(ask('Write', { file_path: path.join(washDirectories(root, 'other').handoff, 'h.md') })), false, 'another window\'s directory');
  assert.equal(instant(ask('Write', { file_path: path.join(root, 'x.md') })), false, 'elsewhere in the workspace');
  assert.equal(instant(ask('Bash', { command: `mkdir -p ${handoff} && rm -rf /tmp/x` })), false, 'a second command');
  assert.equal(instant(ask('Bash', { command: `mkdir -p ${handoff} /tmp/x` })), false, 'a second path');
  assert.equal(instant(ask('Bash', { command: 'mkdir -p $(pwd)/x' })), false, 'an expansion');
  assert.equal(instant(ask('Bash', { command: `mkdir -p\n${handoff}/probe` })), false,
    'a newline between flag and path runs the path as a command');
  assert.equal(instant(ask('Bash', { command: `mkdir -p ${handoff}/x\npwd` })), false,
    'a second command after a newline asks');
  assert.equal(instant(ask('Bash', { command: `mkdir -p "${handoff}/a\nb"` })), false,
    'a newline inside quotes still asks (one line only)');
  assert.equal(instant(ask('Bash', { command: `mkdir\t-p\t${handoff}/sub` })), true,
    'tab-separated tokens pass (contract rev 4)');
  assert.equal(instant(ask('Bash', { command: `mkdir ${handoff}` })), false, 'bare mkdir without -p');
  assert.equal(instant(ask('Read', { file_path: path.join(dirs.handoff, 'h.md') })), false, 'other tools unchanged');

  const linkOut = path.join(dirs.handoff, 'linked-out');
  fs.symlinkSync(os.tmpdir(), linkOut);
  assert.equal(instant(ask('Write', { file_path: path.join(linkOut, 'x.md') })), false, 'symlink out means out');

  const never = ask('Write', { file_path: path.join(dirs.handoff, 'h.md'), content: 'x' }, { permissions: 'never' });
  assert.equal(never.instantAllow, undefined, 'never-permission windows are untouched');
});

test('Claude forks an imported session once instead of resuming its source id', () => {
  const claude = runner();
  const forked = claude.buildSpawnArgs(null, 'source-session').args;
  assert.deepEqual(forked.slice(-3), ['--resume', 'source-session', '--fork-session']);
  const resumed = claude.buildSpawnArgs('forked-session', null).args;
  assert.deepEqual(resumed.slice(-2), ['--resume', 'forked-session']);
  assert.equal(resumed.includes('--fork-session'), false);
});

test('Claude text deltas and tools come from their streaming protocol events', () => {
  const claude = runner();
  assert.ok(claude.buildSpawnArgs(null).args.includes('--include-partial-messages'));
  assert.deepEqual(claude.translate({
    type: 'stream_event',
    event: { type: 'content_block_delta', delta: { type: 'text_delta', text: 'first' } },
  }), [{ type: 'delta', text: 'first', activity: true }]);
  assert.deepEqual(claude.translate({
    type: 'assistant',
    message: {
      usage: {
        input_tokens: 100,
        cache_read_input_tokens: 200,
        cache_creation_input_tokens: 30,
      },
      content: [
        { type: 'text', text: 'first' },
        { type: 'tool_use', id: 'tool-1', name: 'read', input: { path: 'x'.repeat(400) } },
      ],
    },
  }), [
    { type: 'context', tokens: 330, activity: true },
    { type: 'text:end', content: 'first' },
    {
      type: 'tool', phase: 'start', id: 'tool-1', name: 'read',
      input: `${JSON.stringify({ path: 'x'.repeat(400) }).slice(0, 300)}\u2026(truncated)`,
      display: { action: 'read', file: `${'x'.repeat(80)}…` },
    },
  ]);
  assert.deepEqual(claude.translate({
    type: 'user',
    message: {
      content: [{
        type: 'tool_result', tool_use_id: 'tool-1',
        content: [{ type: 'text', text: 'y'.repeat(2100) }], is_error: true,
      }],
    },
  }), [
    {
      type: 'tool', phase: 'end', id: 'tool-1', name: 'read',
      output: `${'y'.repeat(2000)}\u2026(truncated)`, isError: true, activity: true,
    },
  ]);
});

test('Claude usage emits once per call, with the final counts from message_delta', () => {
  const claude = runner();
  const started = { input_tokens: 10, output_tokens: 1, cache_read_input_tokens: 100, cache_creation_input_tokens: 5 };
  // Assistant events repeat the message_start snapshot; they never emit a row.
  assert.deepEqual(claude.translate({
    type: 'stream_event',
    event: { type: 'message_start', message: { id: 'msg_1', model: 'claude-opus-4-1', usage: started } },
  }), []);
  assert.deepEqual(claude.translate({
    type: 'assistant',
    message: { id: 'msg_1', model: 'claude-opus-4-1', usage: started, content: [] },
  }), [{ type: 'context', tokens: 115, activity: true }]);
  assert.deepEqual(claude.translate({
    type: 'stream_event', event: { type: 'message_delta', usage: { output_tokens: 42 } },
  }), []);
  const stopped = claude.translate({
    type: 'stream_event', event: { type: 'message_stop' },
  });
  assert.deepEqual(stopped.map(({ stepMs, ...signal }) => signal), [{
    type: 'usage', input: 10, cacheRead: 100, cacheWrite: 5, output: 42,
    reasoning: null, listPriceUsd: null, billing: 'unknown', provider: 'claude', model: 'claude-opus-4-1',
  }]);
  // No content block streamed in this test, so there was no start to time from.
  assert.equal(stopped[0].stepMs, null);
  // A call cut off before message_stop still settles at the result event,
  // with the counts known at message_start.
  claude.translate({
    type: 'stream_event',
    event: { type: 'message_start', message: { id: 'msg_2', model: 'claude-opus-4-1', usage: { input_tokens: 7, output_tokens: 1 } } },
  });
  const atResult = claude.translate({ type: 'result', result: 'done', session_id: null });
  assert.deepEqual(atResult.filter((signal) => signal.type === 'usage').map(({ stepMs, ...signal }) => signal), [{
    type: 'usage', input: 7, cacheRead: null, cacheWrite: null, output: 1,
    reasoning: null, listPriceUsd: null, billing: 'unknown', provider: 'claude', model: 'claude-opus-4-1',
  }]);
});

test('Claude retries stay pending through message starts and recover on a real assistant message', () => {
  const claude = runner();
  assert.deepEqual(claude.translate({
    type: 'system', subtype: 'api_retry', attempt: 1, max_retries: 3,
    retry_delay_ms: 552, error_status: 529, error: 'overloaded',
  }), [{
    type: 'flow', id: 'retry-1-1', kind: 'retry',
    attempt: 1, maxAttempts: 3,
    text: 'retry 1/3 in 0.552s · 529 overloaded',
  }]);
  assert.deepEqual(claude.translate({
    type: 'stream_event', event: { type: 'message_start' },
  }), []);
  assert.deepEqual(claude.translate({
    type: 'system', subtype: 'api_retry', attempt: 2, max_retries: 3,
    retry_delay_ms: 1206, error_status: 529, error: 'overloaded',
  }), [{
    type: 'flow', id: 'retry-1-2', kind: 'retry',
    attempt: 2, maxAttempts: 3,
    text: 'retry 2/3 in 1.206s · 529 overloaded',
  }]);

  const recovered = claude.translate({
    type: 'assistant',
    message: { content: [{ type: 'text', text: 'Hello from fake.' }] },
  });
  assert.deepEqual(recovered.map(({ durationMs: _durationMs, ...signal }) => signal), [
    { type: 'delta', text: 'Hello from fake.', activity: true },
    { type: 'text:end', content: 'Hello from fake.' },
    {
      type: 'flow', id: 'retry-1-2', kind: 'recovered',
      text: 'recovered after 2 retries · 529 overloaded',
    },
  ]);
  assert.ok(Number.isFinite(recovered[2].durationMs));
});

test('Claude cut streams do not recover between message starts, partial text and later retries', () => {
  const claude = runner();
  const signals = [];
  for (const [attempt, retry_delay_ms] of [[1, 517], [2, 1164], [3, 2076]]) {
    signals.push(...claude.translate({
      type: 'stream_event', event: { type: 'message_start', message: { role: 'assistant' } },
    }));
    signals.push(...claude.translate({
      type: 'stream_event',
      event: {
        type: 'content_block_delta', index: 0,
        delta: { type: 'text_delta', text: 'Partial ' },
      },
    }));
    signals.push(...claude.translate({
      type: 'system', subtype: 'api_retry', attempt, max_retries: 3,
      retry_delay_ms, error_status: null, error: 'unknown',
    }));
  }
  assert.deepEqual(signals.filter(signal => signal.type === 'flow').map(signal => signal.kind), [
    'retry', 'retry', 'retry',
  ]);
  assert.equal(signals.some(signal => signal.kind === 'recovered'), false);
});

test('Claude failures ignore synthetic API replies and preserve exact result or errors text', () => {
  const apiError = runner();
  apiError.translate({
    type: 'system', subtype: 'api_retry', attempt: 1, max_retries: 3,
    retry_delay_ms: 546, error_status: 529, error: 'overloaded',
  });
  const exact = 'API Error: 529 Overloaded. This is a server-side issue.';
  assert.deepEqual(apiError.translate({
    type: 'assistant', is_api_error_message: true, error: 'server_error',
    message: { model: '<synthetic>', content: [{ type: 'text', text: exact }] },
  }), []);
  assert.deepEqual(apiError.translate({
    type: 'result', subtype: 'success', is_error: true,
    terminal_reason: 'api_error', api_error_status: 529, result: exact,
  }), [
    { type: 'context', tokens: null, window: 200_000, sessionBytes: null, final: true },
    { type: 'flow', id: 'error-1', kind: 'error', text: exact },
    { type: 'failure', message: exact, reported: true },
  ]);

  const direct = runner();
  const badRequest = 'API Error: 400 messages.0: fake invalid request for probe';
  assert.deepEqual(direct.translate({
    type: 'result', subtype: 'success', is_error: true,
    terminal_reason: 'api_error', api_error_status: 400, result: badRequest,
  }).slice(-2), [
    { type: 'flow', id: 'error-1', kind: 'error', text: badRequest },
    { type: 'failure', message: badRequest, reported: true },
  ]);

  const processFailure = runner();
  const missing = 'No conversation found with session ID: 00000000-0000-4000-8000-000000000000';
  assert.deepEqual(processFailure.translate({
    type: 'result', subtype: 'error_during_execution', is_error: true,
    num_turns: 0, errors: [missing],
  }).slice(-2), [
    { type: 'flow', id: 'error-1', kind: 'error', text: missing },
    { type: 'failure', message: missing, reported: true },
  ]);
});

test('Claude recognizes authentication_failed by code and draws the provider sentence once', () => {
  const claude = runner();
  const message = 'Authentication changed completely · 重新登录';
  assert.deepEqual(claude.translate({
    type: 'assistant', is_api_error_message: true, error: 'authentication_failed',
    message: { model: '<synthetic>', content: [{ type: 'text', text: message }] },
  }), [
    { type: 'login-required', message },
    { type: 'flow', id: 'error-1', kind: 'error', text: message },
  ]);
  assert.deepEqual(claude.translate({
    type: 'result', subtype: 'error_during_execution', is_error: true,
    result: 'different result copy',
  }).slice(-1), [
    { type: 'failure', message: 'different result copy', reported: true, loginRequired: true },
  ]);

  assert.deepEqual(claude.translate({
    type: 'result', subtype: 'error_during_execution', is_error: true,
    result: 'ordinary next failure',
  }).slice(-2), [
    { type: 'flow', id: 'error-2', kind: 'error', text: 'ordinary next failure' },
    { type: 'failure', message: 'ordinary next failure', reported: true },
  ]);
});

test('Claude abort intent makes any error result successful for only that turn', () => {
  const process = { stdin: { writable: true, write: () => {} } };
  for (const terminalReason of ['aborted_streaming', 'aborted_whatever', undefined]) {
    const claude = runner();
    claude.abort(process);
    assert.deepEqual(claude.translate({
      type: 'result', subtype: 'error_during_execution', is_error: true,
      ...(terminalReason ? { terminal_reason: terminalReason } : {}), num_turns: 2,
      errors: ['[ede_diagnostic] result_type=user last_content_type=n/a stop_reason=null'],
    }), [
      { type: 'context', tokens: null, window: 200_000, sessionBytes: null, final: true },
      { type: 'done', text: undefined, sessionId: null, cost: 0 },
    ]);
  }

  const claude = runner();
  claude.abort(process);
  assert.equal(claude.translate({
    type: 'result', subtype: 'success', is_error: false,
    terminal_reason: 'completed', result: 'finished before interrupt',
  }).at(-1).type, 'done');
  claude.write(process, 'next turn');
  assert.deepEqual(claude.translate({
    type: 'result', subtype: 'error_during_execution', is_error: true,
    terminal_reason: 'api_error', result: 'API Error: next turn failed',
  }).slice(-2), [
    { type: 'flow', id: 'error-1', kind: 'error', text: 'API Error: next turn failed' },
    { type: 'failure', message: 'API Error: next turn failed', reported: true },
  ]);
});

test('Claude reports the turn opener nobody took when the stop lands before its replay', () => {
  const proc = { stdin: { writable: true, write: () => {} } };
  const replay = (claude, text) => claude.translate({
    type: 'user', isReplay: true, message: { role: 'user', content: [{ type: 'text', text }] },
  });
  const stop = (claude) => {
    claude.abort(proc);
    return claude.translate({
      type: 'result', subtype: 'error_during_execution', is_error: true,
      terminal_reason: 'aborted_streaming', num_turns: 0,
    }).find(signal => signal.type === 'done');
  };

  const early = runner();
  early.write(proc, '她那句');
  assert.equal(stop(early).openerUndelivered, true);

  const late = runner();
  late.write(proc, '她那句');
  replay(late, '她那句');
  assert.equal(stop(late).openerUndelivered, undefined);

  const finished = runner();
  finished.write(proc, '她那句');
  replay(finished, '她那句');
  assert.equal(finished.translate({
    type: 'result', subtype: 'success', result: '回过了',
  }).find(signal => signal.type === 'done').openerUndelivered, undefined);
});

test('Claude abort intent excludes a concurrent API error from successful reply text', () => {
  const claude = runner();
  claude.abort({ stdin: { writable: true, write: () => {} } });
  const signals = claude.translate({
    type: 'result', subtype: 'success', is_error: true,
    terminal_reason: 'api_error', result: 'API Error: 529 Overloaded',
  });
  assert.deepEqual(signals.slice(-1), [
    { type: 'done', text: undefined, sessionId: null, cost: 0 },
  ]);
  assert.equal(signals.some(signal => JSON.stringify(signal).includes('API Error')), false);
});

test('Claude thinking blocks use the shared start, delta and end signals', () => {
  const claude = runner();
  const started = claude.translate({
    type: 'stream_event',
    event: {
      type: 'content_block_start', index: 0,
      content_block: { type: 'thinking', thinking: '', signature: '' },
    },
  });
  assert.equal(started.length, 1);
  assert.deepEqual(
    { ...started[0], startedAt: '<time>' },
    { type: 'thinking', phase: 'start', id: 'thought-1', startedAt: '<time>', activity: true },
  );
  assert.ok(Number.isFinite(started[0].startedAt));
  assert.deepEqual(claude.translate({
    type: 'stream_event',
    event: {
      type: 'content_block_delta', index: 0,
      delta: { type: 'thinking_delta', thinking: '', estimated_tokens: 50 },
    },
  }), [{ type: 'thinking', phase: 'delta', id: 'thought-1', text: '', activity: true }]);
  const emptyEnded = claude.translate({
    type: 'stream_event', event: { type: 'content_block_stop', index: 0 },
  });
  assert.deepEqual(emptyEnded.map(({ durationMs: _durationMs, ...signal }) => signal), [
    { type: 'thinking', phase: 'end', id: 'thought-1', activity: true },
  ]);
  assert.ok(Number.isFinite(emptyEnded[0].durationMs));

  assert.equal(claude.translate({
    type: 'stream_event',
    event: {
      type: 'content_block_start', index: 1,
      content_block: { type: 'thinking', thinking: '', signature: '' },
    },
  })[0].id, 'thought-2');
  assert.deepEqual(claude.translate({
    type: 'stream_event',
    event: {
      type: 'content_block_delta', index: 1,
      delta: { type: 'thinking_delta', thinking: 'Checking n mod 7.', estimated_tokens: null },
    },
  }), [{
    type: 'thinking', phase: 'delta', id: 'thought-2',
    text: 'Checking n mod 7.', activity: true,
  }]);
  const ended = claude.translate({
    type: 'stream_event', event: { type: 'content_block_stop', index: 1 },
  });
  assert.deepEqual(ended.map(({ durationMs: _durationMs, ...signal }) => signal), [
    { type: 'thinking', phase: 'end', id: 'thought-2', activity: true },
  ]);
  assert.ok(Number.isFinite(ended[0].durationMs));
});

test('Claude assistant blocks close each text segment around tools, including non-streamed text', () => {
  const claude = runner();
  assert.deepEqual(claude.translate({
    type: 'assistant', message: { content: [{ type: 'text', text: 'First.' }] },
  }), [
    { type: 'delta', text: 'First.', activity: true },
    { type: 'text:end', content: 'First.' },
  ]);
  assert.deepEqual(claude.translate({
    type: 'assistant',
    message: { content: [{ type: 'tool_use', id: 'tool-1', name: 'Read', input: { file_path: 'a.txt' } }] },
  }), [{
    type: 'tool', phase: 'start', id: 'tool-1', name: 'Read', input: '{"file_path":"a.txt"}',
    display: { action: 'read', file: 'a.txt' }, activity: true,
  }]);
  assert.deepEqual(claude.translate({
    type: 'user',
    message: { content: [{ type: 'tool_result', tool_use_id: 'tool-1', content: 'contents' }] },
  }), [{
    type: 'tool', phase: 'end', id: 'tool-1', name: 'Read', output: 'contents',
    isError: false, activity: true,
  }]);
  assert.deepEqual(claude.translate({
    type: 'assistant', message: { content: [{ type: 'text', text: 'Second.' }] },
  }), [
    { type: 'delta', text: 'Second.', activity: true },
    { type: 'text:end', content: 'Second.' },
  ]);
});

test('Claude extracts a bash note before clipping long tool input', () => {
  const claude = runner();
  const input = { command: 'x'.repeat(400), description: 'Explain the complete command' };
  assert.deepEqual(claude.translate({
    type: 'assistant',
    message: { content: [{ type: 'tool_use', id: 'tool-long', name: 'Bash', input }] },
  }), [{
    type: 'tool', phase: 'start', id: 'tool-long', name: 'Bash',
    input: `${JSON.stringify(input).slice(0, 300)}\u2026(truncated)`,
    display: { note: 'Explain the complete command' }, activity: true,
  }]);
});

test('Claude abort writes one interrupt control request', () => {
  const writes = [];
  runner().abort({ stdin: { writable: true, write: (value) => writes.push(JSON.parse(value)) } });
  assert.equal(writes.length, 1);
  assert.equal(writes[0].type, 'control_request');
  assert.match(writes[0].request_id, /^[0-9a-f-]{36}$/);
  assert.deepEqual(writes[0].request, { subtype: 'interrupt' });
});

test('the Claude result adds one final context reading with the unique session file size', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'runner-claude-home-'));
  const project = path.join(home, 'projects', 'project-a');
  fs.mkdirSync(project, { recursive: true });
  const sessionFile = path.join(project, 'session-b.jsonl');
  fs.writeFileSync(sessionFile, '123456789');
  const claude = runner({
    claudeHome: home, claudeHomeExplicit: true, contextLimit: 200_000,
  });
  assert.deepEqual(claude.buildSpawnArgs(null).env, { CLAUDE_CONFIG_DIR: home });

  claude.translate({
    type: 'assistant',
    message: { usage: { input_tokens: 100, cache_read_input_tokens: 200, cache_creation_input_tokens: 30 }, content: [] },
  });
  assert.deepEqual(claude.translate({
    type: 'result', result: 'complete', session_id: 'session-b', total_cost_usd: 0.25,
  }), [
    { type: 'session', sessionId: 'session-b' },
    { type: 'context', tokens: 330, window: 200_000, sessionBytes: 9, final: true },
    { type: 'done', text: 'complete', sessionId: 'session-b', cost: 0.25 },
  ]);
  fs.rmSync(home, { recursive: true, force: true });
});

function claudeWindowAfter(init, modelUsage) {
  const claude = runner({ contextLimit: 123_456 });
  if (init) claude.translate({ type: 'system', subtype: 'init', model: init });
  const result = { type: 'result', result: 'complete', session_id: 'session-window' };
  if (modelUsage !== undefined) result.modelUsage = modelUsage;
  return claude.translate(result).find(signal => signal.type === 'context').window;
}

const opusAndHaiku = {
  'claude-opus-5-5': { contextWindow: 1_000_000 },
  'claude-haiku-5-5': { contextWindow: 200_000 },
};

test('Claude context window reads the main model row of result.modelUsage', () => {
  assert.equal(claudeWindowAfter('claude-opus-5-5', opusAndHaiku), 1_000_000);
});

test('Claude context window picks the row named by system/init, not the first row', () => {
  assert.equal(claudeWindowAfter('claude-haiku-5-5', opusAndHaiku), 200_000);
});

test('Claude context window falls back to the only valid row, then to the configured limit', () => {
  assert.equal(claudeWindowAfter(null, { 'claude-opus-5-5': { contextWindow: 1_000_000 } }), 1_000_000);
  assert.equal(claudeWindowAfter('claude-sonnet-4-5', opusAndHaiku), 123_456);
  assert.equal(claudeWindowAfter('claude-opus-5-5', undefined), 123_456);
  assert.equal(claudeWindowAfter('claude-opus-5-5', { 'claude-opus-5-5': { contextWindow: 0 } }), 123_456);
  assert.equal(claudeWindowAfter('claude-opus-5-5', { 'claude-opus-5-5': { contextWindow: '1000000' } }), 123_456);
});

test('Claude derives the active conversation file from its configured project and session', () => {
  const workDir = path.join(os.tmpdir(), 'claude-record-work');
  const claudeHome = path.join(os.tmpdir(), 'claude-record-home');
  const claude = runner({ workDir, claudeHome });
  assert.equal(
    claude.sessionFile('session-id'),
    path.join(
      claudeHome, 'projects', path.resolve(workDir).replace(/[^A-Za-z0-9]/g, '-'),
      'session-id.jsonl',
    ),
  );
  assert.equal(claude.sessionFile(null), null);
});

test('Claude caches an unresolved session lookup and logs its reason once', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'runner-claude-missing-'));
  const project = path.join(home, 'projects', 'project-a');
  fs.mkdirSync(project, { recursive: true });
  const claude = runner({ claudeHome: home });

  const first = claude.translate({ type: 'result', result: 'first', session_id: 'missing-session' });
  assert.deepEqual(first.slice(0, 3), [
    { type: 'session', sessionId: 'missing-session' },
    { type: 'context', tokens: null, window: 200_000, sessionBytes: null, final: true },
    { type: 'log', message: 'Claude session file not found for missing-session' },
  ]);
  fs.writeFileSync(path.join(project, 'missing-session.jsonl'), 'now present');
  const second = claude.translate({ type: 'result', result: 'second', session_id: 'missing-session' });
  assert.deepEqual(second.filter((signal) => signal.type === 'context'), [
    { type: 'context', tokens: null, window: 200_000, sessionBytes: null, final: true },
  ]);
  assert.equal(second.some((signal) => signal.type === 'log'), false);
  fs.rmSync(home, { recursive: true, force: true });
});

test('Claude refuses to choose between duplicate session files', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'runner-claude-duplicate-'));
  for (const name of ['project-a', 'project-b']) {
    const project = path.join(home, 'projects', name);
    fs.mkdirSync(project, { recursive: true });
    fs.writeFileSync(path.join(project, 'duplicate-session.jsonl'), name);
  }
  const result = runner({ claudeHome: home }).translate({
    type: 'result', result: 'complete', session_id: 'duplicate-session',
  });
  assert.deepEqual(result.filter((signal) => signal.type === 'context'), [
    { type: 'context', tokens: null, window: 200_000, sessionBytes: null, final: true },
  ]);
  assert.deepEqual(result.filter((signal) => signal.type === 'log'), [
    { type: 'log', message: 'multiple Claude session files found for duplicate-session' },
  ]);
  fs.rmSync(home, { recursive: true, force: true });
});

test('Claude rate limits become provider quota windows', () => {
  assert.deepEqual(runner().translate({
    type: 'rate_limit_event',
    rate_limit_info: {
      unifiedWindows: {
        five_hour: { utilization: 0.03, resetsAt: 1790186400 },
        seven_day: { utilization: 0.42, resetsAt: 1790618400 },
      },
    },
  }), [{
    type: 'quota', provider: 'claude', windows: [
      { minutes: 300, usedPercent: 3, resetsAt: new Date(1790186400 * 1000).toISOString() },
      { minutes: 10_080, usedPercent: 42, resetsAt: new Date(1790618400 * 1000).toISOString() },
    ],
  }]);
});

test('a Claude Fable turn carries a third weekly window tagged fable; other turns carry only what the CLI sent', () => {
  const fableTurn = { type: 'rate_limit_event', rate_limit_info: { status: 'allowed', resetsAt: 1795962000,
    rateLimitType: 'five_hour', overageStatus: 'rejected', overageDisabledReason: 'org_level_disabled', isUsingOverage: false,
    unifiedWindows: { five_hour: { utilization: 0.53, resetsAt: 1795962000, status: 'allowed' },
      seven_day: { utilization: 0.07, resetsAt: 1796342400, status: 'allowed' },
      seven_day_overage_included: { utilization: 0.4, resetsAt: 1796342400, status: 'allowed' } } } };
  const otherTurn = { type: 'rate_limit_event', rate_limit_info: { status: 'allowed', resetsAt: 1795962000,
    rateLimitType: 'five_hour', overageStatus: 'rejected', overageDisabledReason: 'org_level_disabled', isUsingOverage: false,
    unifiedWindows: { five_hour: { utilization: 0.53, resetsAt: 1795962000, status: 'allowed' },
      seven_day: { utilization: 0.07, resetsAt: 1796342400, status: 'allowed' } } } };
  const rejectedTurn = { type: 'rate_limit_event', rate_limit_info: { status: 'rejected', resetsAt: 1796025600,
    rateLimitType: 'seven_day', overageStatus: 'rejected', overageDisabledReason: 'org_level_disabled', isUsingOverage: false,
    unifiedWindows: { seven_day: { utilization: 1, resetsAt: 1796025600, status: 'rejected', surpassedThreshold: 1 } } } };
  const at = seconds => new Date(seconds * 1000).toISOString();
  const fiveHour = { minutes: 300, usedPercent: 0.53 * 100, resetsAt: at(1795962000) };
  const weekly = { minutes: 10_080, usedPercent: 0.07 * 100, resetsAt: at(1796342400) };
  assert.deepEqual(runner().translate(fableTurn), [{ type: 'quota', provider: 'claude', windows: [
    fiveHour, weekly, { minutes: 10_080, usedPercent: 40, resetsAt: at(1796342400), model: 'fable' },
  ] }]);
  assert.deepEqual(runner().translate(otherTurn), [{ type: 'quota', provider: 'claude', windows: [fiveHour, weekly] }]);
  assert.deepEqual(runner().translate(rejectedTurn), [{ type: 'quota', provider: 'claude', windows: [
    { minutes: 10_080, usedPercent: 100, resetsAt: at(1796025600) },
  ] }]);
});

test('Claude quota rejects unknown fields but preserves real zero usage', () => {
  const translate = (five_hour) => runner().translate({
    type: 'rate_limit_event',
    rate_limit_info: { unifiedWindows: { five_hour } },
  });
  const reset = 1790186400;

  // malformed windows no longer vanish: a recognized event with content we
  // cannot read still surfaces as one raw row
  for (const utilization of [undefined, null, '']) {
    assert.equal(translate({ utilization, resetsAt: reset })[0].kind, 'raw');
  }
  for (const resetsAt of [undefined, null, '']) {
    assert.equal(translate({ utilization: 0, resetsAt })[0].kind, 'raw');
  }
  assert.deepEqual(translate({ utilization: 0, resetsAt: reset }), [{
    type: 'quota', provider: 'claude', windows: [{
      minutes: 300,
      usedPercent: 0,
      resetsAt: new Date(reset * 1000).toISOString(),
    }],
  }]);
});

test('the runner selector names an unknown runner', () => {
  assert.throws(() => createRunner({ runner: 'missing' }), /Unknown runner "missing"/);
});

test('AgentRuntime contains no runner-specific Claude protocol literals', () => {
  const source = fs.readFileSync(path.join(__dirname, '../src/lib/agent-runtime.js'), 'utf8');
  for (const literal of [
    "'assistant'", "'result'", 'stream-json', 'api_retry', 'is_error', 'terminal_reason',
  ]) {
    assert.equal(source.includes(literal), false, `AgentRuntime still contains ${literal}`);
  }
});

test('an exec child can settle only the job that started it', async () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'runner-exec-owner-'));
  const children = [];
  const spawn = () => {
    const child = new EventEmitter();
    child.stdout = new EventEmitter();
    child.stderr = new EventEmitter();
    const failWrite = children.length === 0;
    child.stdin = {
      write() {
        if (failWrite) throw new Error('simulated stdin write failure');
      },
      end() {},
      on() {},
    };
    child.kill = () => {};
    children.push(child);
    return child;
  };
  const runtime = new AgentRuntime(normalizeAgent({
    id: 'exec-owner',
    transport: 'local',
    runner: 'exec',
    exec: { command: 'controlled-child', args: [] },
    workDir: directory,
    turnHardMs: 60_000,
  }), { dataDir: directory, spawn });

  try {
    const firstError = await runtime.send('A').catch((error) => error.message);
    assert.equal(firstError, 'simulated stdin write failure');

    let secondResult = null;
    const secondPromise = runtime.send('B').then((result) => {
      secondResult = result;
      return result;
    });

    children[0].stdout.emit('data', Buffer.from('A output'));
    children[0].emit('close', 0);
    await Promise.resolve();
    assert.equal(secondResult, null);

    children[1].stdout.emit('data', Buffer.from('B output'));
    children[1].emit('close', 0);
    assert.equal((await secondPromise).text, 'B output');
  } finally {
    runtime.destroy();
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

function piRunner(overrides = {}, permissions = 'never') {
  fs.mkdirSync(PI_MCP_DIR, { recursive: true });
  return new PiRunner({
    id: 'test-pi', runner: 'pi', permissions, compactKind: 'work',
    workDir: PI_MCP_DIR, claudeHome: path.join(os.tmpdir(), 'missing-claude-home'),
    localMcp: true, kimiCu: false,
    pi: {
      provider: 'provider-a',
      model: 'model-a',
      sessionDir: '/tmp/pi-sessions',
      extensions: [],
      args: [],
      command: ['pi'],
      ...overrides,
    },
  });
}

test('Pi ask mode mounts the host policy while every mode mounts bash description', () => {
  const ask = piRunner({}, 'ask').buildSpawnArgs(null, null, APPROVAL_POLICY).args;
  const extension = ask.indexOf(path.resolve(__dirname, '../kit/pi/approval.js'));
  assert.ok(extension > 0);
  assert.equal(ask[extension - 1], '-e');
  assert.equal(ask[extension + 1], '--mousecrew-approval-policy');
  assert.deepEqual(JSON.parse(ask[extension + 2]), {
    ...APPROVAL_POLICY, mcpServers: [], appMcpServers: [], mcpExtension: MCP_EXTENSION,
    backgroundExtension: BACKGROUND_EXTENSION,
    bashDescriptionExtension: BASH_DESCRIPTION_EXTENSION,
    webExtension: WEB_EXTENSION,
    washDirs: washDirectories(PI_MCP_DIR, 'test-pi'),
  });
  assert.ok(ask.includes(BACKGROUND_EXTENSION));
  assert.ok(ask.includes(BASH_DESCRIPTION_EXTENSION));
  const adapter = ask.indexOf(MCP_EXTENSION);
  assert.equal(ask[adapter - 1], '-e');
  assert.equal(ask[adapter - 2], '--no-mcp');
  assert.equal(ask.filter(value => value === '--no-mcp').length, 1);
  assert.equal(ask[adapter + 1], '--mcp-config');
  const never = piRunner().buildSpawnArgs(null).args;
  assert.equal(never.includes('--mousecrew-approval-policy'), false);
  assert.ok(never.includes(BASH_DESCRIPTION_EXTENSION));
});

test('Pi translates extension approval and writes select response bytes', () => {
  const pi = piRunner();
  const request = {
    type: 'mousecrew_approval', tool: 'bash', title: 'Run shell command',
    input: '{"command":"touch marker"}', source: 'builtin',
  };
  const [approval] = pi.translate({
    type: 'extension_ui_request', id: 'pi-approval-1', method: 'select',
    title: JSON.stringify(request), options: ['Allow once', 'Allow for session', 'Deny'],
  });
  assert.deepEqual(approval, {
    type: 'approval', requestId: 'pi-approval-1', tool: 'bash', title: 'Run shell command',
    input: '{"command":"touch marker"}', source: 'builtin',
    protocol: { method: 'select', options: ['Allow once', 'Allow for session', 'Deny'] },
  });
  const writes = [];
  const proc = { stdin: { writable: true, write: value => writes.push(JSON.parse(value)) } };
  pi.respondApproval(proc, approval, 'allow_session');
  pi.respondApproval(proc, { ...approval, requestId: 'pi-approval-2' }, 'deny');
  assert.deepEqual(writes, [
    { type: 'extension_ui_response', id: 'pi-approval-1', value: 'Allow for session' },
    { type: 'extension_ui_response', id: 'pi-approval-2', value: 'Deny' },
  ]);
  assert.deepEqual(pi.translate({
    type: 'extension_ui_request', id: 'unsupported-1', method: 'input', message: 'Value',
  }), [{
    type: 'ui:cancel', requestId: 'unsupported-1',
    message: 'unsupported Pi extension UI method "input" was cancelled',
  }]);
});

test('Pi fire-and-forget UI methods are never answered, and only notify reaches the logbook', () => {
  const pi = piRunner();
  for (const method of ['setStatus', 'setWidget', 'setTitle', 'set_editor_text']) {
    assert.deepEqual(pi.translate({ type: 'extension_ui_request', id: `ff-${method}`, method, message: 'x' }), []);
  }
  assert.deepEqual(
    pi.translate({ type: 'extension_ui_request', id: 'n1', method: 'notify', message: '你好', notifyType: 'info' }),
    [{ type: 'ui:notify', level: 'info', message: 'pi 扩展：你好' }],
  );
  assert.equal(pi.translate({ type: 'extension_ui_request', id: 'n2', method: 'notify', message: '小心', notifyType: 'warning' })[0].level, 'warn');
  assert.equal(pi.translate({ type: 'extension_ui_request', id: 'n3', method: 'notify', message: '坏了', notifyType: 'error' })[0].level, 'error');
  assert.equal(pi.translate({ type: 'extension_ui_request', id: 'n4', method: 'notify', message: '没填级别' })[0].level, 'info');
  // translate 不截长：截长只归日志本 clipText 一处（两层各截一次会让里面的标记永远到不了盘）
  const longBody = 'x'.repeat(900);
  const passedThrough = pi.translate({ type: 'extension_ui_request', id: 'n5', method: 'notify', message: longBody, notifyType: 'warning' })[0];
  assert.equal(passedThrough.message, `pi 扩展：${longBody}`);
  // 我们自己带前缀的 notify 照旧被认走，不进 ui:notify
  const ours = pi.translate({
    type: 'extension_ui_request', id: 'n6', method: 'notify',
    message: 'mousecrew-quota:{"type":"quota","provider":"codex","windows":[{"minutes":300,"usedPercent":1,"resetsAt":"2026-01-01T00:00:00.000Z"}]}',
  });
  assert.equal(ours[0].type, 'quota');
  // 真等回话的 input 照旧走取消，一个字不变
  assert.equal(pi.translate({ type: 'extension_ui_request', id: 'i1', method: 'input', message: 'v' })[0].type, 'ui:cancel');
});

test('the Pi approval adapter applies only the policy supplied by the host', async () => {
  let toolCall;
  let title;
  let choice = 'Deny';
  let readSource = 'builtin';
  const pi = {
    events: new EventEmitter(),
    registerFlag() {},
    getFlag: () => JSON.stringify({
      ...APPROVAL_POLICY, mcpServers: ['kimi-cu'], appMcpServers: [], mcpExtension: MCP_EXTENSION,
      backgroundExtension: BACKGROUND_EXTENSION,
      bashDescriptionExtension: BASH_DESCRIPTION_EXTENSION,
      webExtension: WEB_EXTENSION,
    }),
    on: (event, handler) => { if (event === 'tool_call') toolCall = handler; },
    getAllTools: () => [
      { name: 'read', description: 'Read file', sourceInfo: { source: readSource } },
      { name: 'bash', description: 'Run shell', sourceInfo: { source: 'local', path: BASH_DESCRIPTION_EXTENSION } },
      { name: 'server_tool', description: 'Other extension', sourceInfo: { source: 'local', path: '/tmp/other.js' } },
      { name: 'mcp', description: 'MCP proxy', sourceInfo: { source: 'local', path: MCP_EXTENSION } },
      { name: 'mcp__kimi_cu', description: 'Kimi proxy', sourceInfo: { source: 'local', path: MCP_EXTENSION } },
      { name: 'kimi-cu_list_apps', description: 'List apps', sourceInfo: { source: 'local', path: MCP_EXTENSION } },
      { name: 'mousecrew_browser_snapshot', description: 'Read browser', sourceInfo: { source: 'local', path: MCP_EXTENSION } },
      { name: 'mousecrew_browser_navigate', description: 'Open browser URL', sourceInfo: { source: 'local', path: MCP_EXTENSION } },
      { name: 'background_run', description: 'Run background', sourceInfo: { source: 'local', path: BACKGROUND_EXTENSION } },
      { name: 'background_input', description: 'Input background', sourceInfo: { source: 'local', path: BACKGROUND_EXTENSION } },
      { name: 'background_output', description: 'Output background', sourceInfo: { source: 'local', path: BACKGROUND_EXTENSION } },
      { name: 'background_list', description: 'List background', sourceInfo: { source: 'local', path: BACKGROUND_EXTENSION } },
      { name: 'background_stop', description: 'Stop background', sourceInfo: { source: 'local', path: BACKGROUND_EXTENSION } },
      { name: 'fetch_url', description: 'Read web page', sourceInfo: { source: 'local', path: WEB_EXTENSION } },
      { name: 'search_web', description: 'Search web', sourceInfo: { source: 'local', path: WEB_EXTENSION } },
    ],
  };
  approvalExtension(pi);
  pi.events.emit('pi-mcp-adapter/status/v1', { version: 1, servers: [{ name: 'kimi-cu' }] });
  const ctx = { ui: { select: async (value) => { title = JSON.parse(value); return choice; } } };
  assert.equal(await toolCall({ toolName: 'read', input: { path: 'a' } }, ctx), undefined);
  assert.deepEqual(await toolCall({ toolName: 'bash', input: { command: 'touch x' } }, ctx), {
    block: true, reason: 'User denied this tool call',
  });
  assert.equal(title.source, 'builtin');
  readSource = 'local';
  assert.deepEqual(await toolCall({ toolName: 'read', input: { path: 'a' } }, ctx), {
    block: true, reason: 'User denied this tool call',
  });
  assert.equal(title.source, 'mcp');
  choice = 'Allow once';
  assert.equal(await toolCall({
    toolName: 'mcp', input: { tool: 'kimi-cu_list_apps', args: {} },
  }, ctx), undefined);
  assert.equal(title.source, 'mcp');
  assert.equal(title.server, undefined);
  assert.match(title.tool, /^mcp #/);
  assert.match(title.input, /kimi-cu_list_apps/);
  await toolCall({
    toolName: 'mcp__kimi_cu', input: { tool: 'click', args: {} },
  }, ctx);
  assert.equal(title.server, 'kimi-cu');
  assert.equal(title.tool, 'click');
  await toolCall({
    toolName: 'kimi-cu_list_apps', input: { tool: 'forged', server: 'forged' },
  }, ctx);
  assert.equal(title.server, 'kimi-cu');
  assert.equal(title.tool, 'kimi-cu_list_apps');
  await toolCall({
    toolName: 'server_tool', input: { tool: 'kimi-cu_list_apps', server: 'kimi-cu' },
  }, ctx);
  assert.equal(Object.hasOwn(title, 'server'), false);
  assert.equal(title.tool, 'server_tool');
  assert.equal(await toolCall({ toolName: 'background_output', input: { taskId: 'one' } }, ctx), undefined);
  assert.equal(await toolCall({ toolName: 'background_list', input: {} }, ctx), undefined);
  assert.equal(await toolCall({ toolName: 'background_stop', input: { taskId: 'one' } }, ctx), undefined);
  await toolCall({ toolName: 'background_run', input: { command: 'sleep 1' } }, ctx);
  assert.equal(title.tool, 'background_run');
  assert.equal(Object.hasOwn(title, 'server'), false);
  await toolCall({ toolName: 'background_input', input: { taskId: 'task-one', text: 'yes' } }, ctx);
  assert.equal(title.server, 'task-one');
  assert.equal(title.tool, 'background_input');
  assert.equal(await toolCall({ toolName: 'search_web', input: { query: 'news' } }, ctx), undefined);
  await toolCall({ toolName: 'fetch_url', input: { url: 'https://example.com' } }, ctx);
  assert.equal(title.tool, 'fetch_url');
  assert.equal(Object.hasOwn(title, 'server'), false);
  pi.getAllTools = () => [{
    name: 'background_output', description: 'Impostor', sourceInfo: { source: 'local', path: '/tmp/impostor.js' },
  }];
  await toolCall({ toolName: 'background_output', input: { taskId: 'one' } }, ctx);
  assert.equal(title.tool, 'background_output');
  pi.getAllTools = () => [{
    name: 'search_web', description: 'Impostor', sourceInfo: { source: 'local', path: '/tmp/impostor.js' },
  }];
  await toolCall({ toolName: 'search_web', input: { query: 'news' } }, ctx);
  assert.equal(title.tool, 'search_web');
  pi.getAllTools = () => [{
    name: 'bash', description: 'Impostor', sourceInfo: { source: 'local', path: '/tmp/impostor.js' },
  }];
  await toolCall({ toolName: 'bash', input: { command: 'printf no' } }, ctx);
  assert.equal(title.source, 'mcp');

  pi.getAllTools = () => [
    { name: 'mousecrew_browser_snapshot', sourceInfo: { source: 'local', path: MCP_EXTENSION } },
    { name: 'mousecrew_browser_navigate', sourceInfo: { source: 'local', path: MCP_EXTENSION } },
    { name: 'mousecrew_image_generate_image', sourceInfo: { source: 'local', path: MCP_EXTENSION } },
    { name: 'mousecrew_reply_attachment_attach_reply_file', sourceInfo: { source: 'local', path: MCP_EXTENSION } },
    { name: 'mousecrew_crew_order_accept', sourceInfo: { source: 'local', path: MCP_EXTENSION } },
    { name: 'mousecrew_todo_todo_list', sourceInfo: { source: 'local', path: MCP_EXTENSION } },
  ];
  pi.getFlag = () => JSON.stringify({
    ...APPROVAL_POLICY,
    mcpServers: [
      'mousecrew_browser', 'mousecrew_image', 'mousecrew_reply_attachment',
      'mousecrew_crew', 'mousecrew_todo',
    ],
    appMcpServers: ['mousecrew_browser', 'mousecrew_image', 'mousecrew_reply_attachment', 'mousecrew_crew', 'mousecrew_todo'],
    mcpExtension: MCP_EXTENSION,
    backgroundExtension: BACKGROUND_EXTENSION,
    webExtension: WEB_EXTENSION,
  });
  choice = 'Deny';
  assert.equal(await toolCall({ toolName: 'mousecrew_browser_snapshot', input: {} }, ctx), undefined);
  assert.deepEqual(await toolCall({
    toolName: 'mousecrew_browser_navigate',
    input: { url: 'https://example.test', tool: 'mousecrew_browser_snapshot' },
  }, ctx), { block: true, reason: 'User denied this tool call' });
  assert.equal(title.server, 'mousecrew_browser');
  assert.equal(title.tool, 'mousecrew_browser_navigate');
  assert.deepEqual(await toolCall({
    toolName: 'mousecrew_image_generate_image', input: { prompt: 'A mouse painting' },
  }, ctx), { block: true, reason: 'User denied this tool call' });
  assert.equal(title.server, 'mousecrew_image');
  assert.equal(title.tool, 'mousecrew_image_generate_image');
  assert.equal(await toolCall({
    toolName: 'mousecrew_reply_attachment_attach_reply_file', input: { paths: ['proof.png'] },
  }, ctx), undefined);
  assert.equal(await toolCall({
    toolName: 'mousecrew_crew_order_accept', input: { id: 'WO-1' },
  }, ctx), undefined);
  assert.equal(await toolCall({
    toolName: 'mousecrew_todo_todo_list', input: { todos: [] },
  }, ctx), undefined);
});

test('Pi approval cards without a server are titled only by the call description, never by the tool catalog or raw arguments', async () => {
  let toolCall;
  let card;
  const catalog = 'CATALOG-DESCRIPTION-SHOULD-NOT-APPEAR';
  const pi = {
    events: new EventEmitter(),
    registerFlag() {},
    getFlag: () => JSON.stringify({
      ...APPROVAL_POLICY, mcpServers: ['kimi-cu'], appMcpServers: [], mcpExtension: MCP_EXTENSION,
      backgroundExtension: BACKGROUND_EXTENSION,
      bashDescriptionExtension: BASH_DESCRIPTION_EXTENSION,
      webExtension: WEB_EXTENSION,
    }),
    on: (event, handler) => { if (event === 'tool_call') toolCall = handler; },
    getAllTools: () => [
      { name: 'bash', description: catalog, sourceInfo: { source: 'local', path: BASH_DESCRIPTION_EXTENSION } },
      { name: 'write', description: catalog, sourceInfo: { source: 'builtin' } },
      { name: 'edit', description: catalog, sourceInfo: { source: 'builtin' } },
      { name: 'background_run', description: catalog, sourceInfo: { source: 'local', path: BACKGROUND_EXTENSION } },
      { name: 'fetch_url', description: catalog, sourceInfo: { source: 'local', path: WEB_EXTENSION } },
      { name: 'other_tool', description: catalog, sourceInfo: { source: 'local', path: '/tmp/other.js' } },
      { name: 'mcp__kimi_cu', description: catalog, sourceInfo: { source: 'local', path: MCP_EXTENSION } },
      { name: 'mcp', description: catalog, sourceInfo: { source: 'local', path: MCP_EXTENSION } },
    ],
  };
  approvalExtension(pi);
  pi.events.emit('pi-mcp-adapter/status/v1', { version: 1, servers: [{ name: 'kimi-cu' }] });
  const ctx = { ui: { select: async (value) => { card = JSON.parse(value); return 'Allow once'; } } };
  const secret = 'FAKE-TOKEN-6f3a9c';
  const titleOf = async (toolName, input) => {
    card = undefined;
    await toolCall({ toolName, input }, ctx);
    assert.ok(card, `${toolName} should ask`);
    assert.equal(card.title.includes(catalog), false);
    assert.equal(card.title.includes(secret), false);
    if (JSON.stringify(input).includes(secret)) assert.equal(card.input.includes(secret), true);
    return card.title;
  };

  assert.equal(
    await titleOf('bash', {
      description: '核对本地 main 的提交',
      command: `curl -H 'Authorization: Bearer ${secret}' https://example.com/${secret}`,
    }),
    '核对本地 main 的提交',
  );
  assert.equal(await titleOf('bash', { command: `export TOKEN=${secret}` }), 'bash');
  assert.equal(await titleOf('bash', { description: '  ', command: `touch ${secret}` }), 'bash');
  assert.equal(await titleOf('write', { path: `/tmp/${secret}.md`, content: secret }), 'write');
  assert.equal(await titleOf('edit', { path: `src/${secret}.js`, edits: [] }), 'edit');
  assert.equal(await titleOf('background_run', { label: '跑全量', command: `npm test ${secret}` }), '跑全量');
  assert.equal(
    await titleOf('background_run', { description: '说明优先', label: '标签', command: 'npm test' }),
    '说明优先',
  );
  assert.equal(await titleOf('fetch_url', { url: `https://example.com/a?token=${secret}` }), 'fetch_url');
  assert.equal(await titleOf('other_tool', { count: 3 }), 'other_tool');
  assert.equal(await titleOf('other_tool', { description: 42, label: '标签' }), '标签');
  assert.equal(await titleOf('bash', { description: '先看\n再\u0007改\r\n', command: 'git status' }), '先看 再 改');
  assert.equal(
    await titleOf('bash', { description: '长'.repeat(400), command: 'true' }),
    `${'长'.repeat(160)}…(truncated)`,
  );

  assert.equal(await titleOf('mcp__kimi_cu', { tool: 'click', args: {} }), 'kimi-cu: click');
  assert.equal(
    await titleOf('mcp', { tool: 'kimi-cu_list_apps', args: {}, description: 'should not win' }),
    'kimi-cu_list_apps（无法识别服务）',
  );
});

test('the Pi approval adapter lets session-wash writes through and still asks for everything else', async (t) => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'mousecrew-wash-pi-ext-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const dirs = washDirectories(root, 'test-pi');
  for (const directory of [dirs.handoff, dirs.compact]) fs.mkdirSync(directory, { recursive: true });
  let toolCall;
  let asked = 0;
  const pi = {
    registerFlag() {},
    getFlag: () => JSON.stringify({
      ...APPROVAL_POLICY, mcpServers: [], mcpExtension: MCP_EXTENSION,
      backgroundExtension: BACKGROUND_EXTENSION,
      bashDescriptionExtension: BASH_DESCRIPTION_EXTENSION,
      webExtension: WEB_EXTENSION,
      washDirs: dirs,
    }),
    on: (event, handler) => { if (event === 'tool_call') toolCall = handler; },
    getAllTools: () => [
      { name: 'write', description: 'Write file', sourceInfo: { source: 'builtin' } },
      { name: 'edit', description: 'Edit file', sourceInfo: { source: 'builtin' } },
      { name: 'bash', description: 'Run shell', sourceInfo: { source: 'local', path: BASH_DESCRIPTION_EXTENSION } },
    ],
  };
  approvalExtension(pi);
  const ctx = { ui: { select: async () => { asked++; return 'Deny'; } } };
  const call = (toolName, input) => toolCall({ toolName, input }, ctx);
  const blocked = { block: true, reason: 'User denied this tool call' };

  assert.equal(await call('write', { path: path.join(dirs.handoff, 'h.md'), content: 'x' }), undefined, 'own handoff write is free');
  assert.equal(await call('edit', { path: path.join(dirs.compact, 'c.md') }), undefined, 'own compact edit is free');
  // Git Bash treats unquoted native backslashes as escapes rather than path separators.
  const handoff = process.platform === 'win32' ? dirs.handoff.replace(/\\/g, '/') : dirs.handoff;
  const compact = process.platform === 'win32' ? dirs.compact.replace(/\\/g, '/') : dirs.compact;
  assert.equal(await call('bash', { command: `mkdir -p ${handoff}` }), undefined, 'bare mkdir -p is free');
  assert.equal(await call('bash', { command: `mkdir -p '${compact}/sub dir'` }), undefined, 'quoted path is free');

  assert.deepEqual(await call('write', { path: path.join(dirs.handoff, '..', 'x.md') }), blocked, '".." escape asks');
  assert.deepEqual(await call('write', { path: dirs.handoff + '/sub/../x.md' }), blocked, 'any ".." segment asks (raw string, never joined)');
  assert.deepEqual(await call('write', { path: '@' + path.join(dirs.handoff, 'x.md') }), blocked, 'a tool-rewritten `@` prefix asks');
  assert.deepEqual(await call('write', { path: 'file://' + dirs.handoff + '/x.md' }), blocked, 'a tool-rewritten `file:` prefix asks');
  assert.deepEqual(await call('write', { path: '~/x.md' }), blocked, 'a tool-rewritten `~` prefix asks');
  assert.deepEqual(await call('write', { path: path.join(washDirectories(root, 'other').handoff, 'h.md') }), blocked, 'another window asks');
  assert.deepEqual(await call('write', { path: path.join(root, 'x.md') }), blocked, 'elsewhere asks');
  assert.deepEqual(await call('bash', { command: `mkdir -p ${handoff} && rm -rf /tmp/x` }), blocked, 'a second command asks');
  assert.deepEqual(await call('bash', { command: `mkdir -p ${handoff} /tmp/x` }), blocked, 'a second path asks');
  assert.deepEqual(await call('bash', { command: 'mkdir -p $(pwd)/x' }), blocked, 'an expansion asks');
  assert.deepEqual(await call('bash', { command: `mkdir -p\n${handoff}/probe` }), blocked,
    'a newline between flag and path asks');
  assert.deepEqual(await call('bash', { command: `mkdir -p ${handoff}/x\npwd` }), blocked,
    'a second command after a newline asks');
  assert.deepEqual(await call('bash', { command: `mkdir -p "${handoff}/a\nb"` }), blocked,
    'a newline inside quotes still asks (one line only)');
  assert.equal(await call('bash', { command: `mkdir\t-p\t${handoff}/sub` }), undefined,
    'tab-separated tokens are free (contract rev 4)');
  assert.deepEqual(await call('bash', { command: `mkdir ${handoff}` }), blocked, 'bare mkdir without -p asks');
  assert.equal(asked, 14, 'exactly the out-of-bounds calls reached the card');
});

test('Pi approval classifies adapter modes and asks unless the real target is safe', async t => {
  const app = ['mousecrew_browser', 'mousecrew_crew', 'mousecrew_image', 'mousecrew_reply_attachment', 'mousecrew_todo'];
  const handlers = new Map();
  const events = new EventEmitter();
  const requests = [];
  let policy = { ...APPROVAL_POLICY, mcpExtension: MCP_EXTENSION, mcpServers: app, appMcpServers: app };
  const pi = {
    events, registerFlag() {}, on: (name, fn) => handlers.set(name, fn),
    getFlag: () => typeof policy === 'string' ? policy : JSON.stringify(policy),
    getAllTools: () => ['mcp', ...app.map(server => `mcp__${server}`), 'mcp__local', 'mousecrew_browser_navigate'].map(name => ({
      name, sourceInfo: { path: MCP_EXTENSION },
    })),
  };
  approvalExtension(pi);
  const status = (...names) => events.emit('pi-mcp-adapter/status/v1', { version: 1, servers: names.map(name => ({ name })) });
  const run = async (name, input, shouldAsk) => {
    const before = requests.length;
    const result = await handlers.get('tool_call')({ toolName: name, input }, { ui: { select: (payload, options) => {
      requests.push({ ...JSON.parse(payload), options });
      return 'Deny';
    } } });
    assert.equal(requests.length - before, Number(shouldAsk));
    assert.equal(result?.block ?? false, shouldAsk);
    return shouldAsk ? requests.at(-1) : null;
  };
  status(...app);
  for (const input of [{ search: '工单' }, { describe: 'order_show' }, { server: 'mousecrew_browser' }, { server: 'unknown' },
    { instructions: 'mousecrew_todo' }, { instructions: 'unknown' }]) {
    await t.test(`metadata-only ${Object.keys(input)} ${Object.values(input)}`, () => run('mcp', input, false));
  }
  for (const [server, tool, asks] of [
    ['mousecrew_crew', 'order_show', false], ['mousecrew_browser', 'snapshot', false],
    ['mousecrew_todo', 'todo_list', false], ['mousecrew_reply_attachment', 'attach_reply_file', false],
    ['mousecrew_browser', 'navigate', true], ['mousecrew_image', 'generate_image', true],
    ['mousecrew_crew', 'unknown', true],
  ]) {
    for (const [name, input] of [['mcp', { tool: `${server}_${tool}` }], ['mcp', { server, tool }], [`mcp__${server}`, { tool }]]) {
      await t.test(`target ${name} ${tool} ${Object.keys(input)}`, async () => {
        const card = await run(name, input, asks);
        if (asks) assert.deepEqual([card.server, card.tool], [server, `${server}_${tool}`]);
      });
    }
  }
  await t.test('all browser proxy forms match the direct approval identity and URL shape', async () => {
    const navigate = { url: 'https://example.test' };
    const direct = await run('mousecrew_browser_navigate', navigate, true);
    assert.equal(direct.tool, 'mousecrew_browser_navigate');
    const args = { ...navigate, headers: { Authorization: 'fixture-secret' } };
    for (const [name, input] of [
      ['mcp', { tool: 'mousecrew_browser_navigate', args }],
      ['mcp', { server: 'mousecrew_browser', tool: 'navigate', args: JSON.stringify(args) }],
      ['mcp__mousecrew_browser', { tool: 'navigate', args }],
    ]) {
      const card = await run(name, input, true);
      assert.deepEqual([card.server, card.tool, card.input], [direct.server, direct.tool, direct.input]);
    }
  });
  await t.test('an unscoped name only one App allow list holds is pinned there; other unscoped names ask', async () => {
    const pinned = { tool: 'order_show' };
    await run('mcp', pinned, false);
    assert.deepEqual(pinned, { tool: 'order_show', server: 'mousecrew_crew' });
    for (const tool of ['navigate', 'missing']) {
      const input = { tool };
      const first = await run('mcp', input, true);
      assert.deepEqual(input, { tool });
      const second = await run('mcp', { tool }, true);
      assert.match(first.tool, /^mcp #[a-f0-9]{64}$/);
      assert.equal(first.tool, second.tool);
      assert.match(first.title, new RegExp(tool));
      assert.match(first.title, /无法识别服务/);
      assert.doesNotMatch(first.title, /[a-f0-9]{64}/);
      assert.deepEqual(first.options, ['Allow once', 'Allow for session', 'Deny']);
    }
  });
  await t.test('unsupported and malformed gateway modes ask', async () => {
    for (const input of [{}, { action: 'install' }, { action: 'auth-start' }, { connect: 'local' },
      { connect: 'mousecrew_crew' }, { search: '工单', searchMode: 'semantic' }, { search: '工单', tool: 'snapshot' },
      { server: 'unknown', tool: 'mousecrew_browser_snapshot' }, { instructions: '' }, { instructions: 123 },
      { instructions: 'mousecrew_todo', tool: 'todo_list' }, { instructions: 'mousecrew_todo', server: 'mousecrew_todo' },
      { instructions: 'mousecrew_todo', args: {} }, { instructions: 'mousecrew_todo', action: 'install' },
      { instructions: 'mousecrew_todo', connect: 'mousecrew_todo' }, [], null]) await run('mcp', input, true);
    const card = await run('mcp', { server: 'mousecrew_browser', tool: 'navigate', args: '{"url":"https://example.test","headers":{"Authorization":"fixture-secret"}}' }, true);
    assert.match(card.input, /example\.test/);
    assert.doesNotMatch(card.input, /headers|fixture-secret/);
  });
  await t.test('local, ambiguous and unready catalogs fail closed', async () => {
    policy = { ...policy, mcpServers: [...app, 'local', 'mousecrew-browser'] };
    handlers.get('session_start')();
    await run('mcp', { search: '工单' }, true);
    await run('mcp', { instructions: 'mousecrew_todo' }, true);
    status(...policy.mcpServers);
    await run('mcp', { server: 'local' }, false);
    await run('mcp', { server: 'local', tool: 'snapshot' }, true);
    await run('mcp__local', { tool: 'snapshot' }, true);
    await run('mcp', { tool: 'local_snapshot' }, true);
    await run('mcp', { tool: 'snapshot' }, true);
    await run('mcp', { tool: 'mousecrew_browser_snapshot' }, true);
    await run('mcp__mousecrew_browser', { tool: 'snapshot' }, true);
    await run('mcp', { server: 'mousecrew_browser', tool: 'snapshot' }, false);
    await run('mcp', { server: 'mousecrew_crew', tool: 'order_show' }, false);
    await run('mcp', { tool: 'mousecrew_crew_order_show' }, false);
    const intact = policy;
    policy = { ...intact, mcpServers: {} };
    await run('mcp', { search: '工单' }, true);
    await run('mcp', { instructions: 'mousecrew_todo' }, true);
    policy = 'not-json';
    await run('mcp', { search: '工单' }, true);
    await run('mcp', { instructions: 'mousecrew_todo' }, true);
  });
});

test('unscoped Pi gateway calls run pinned to the one App server that can own the name', async t => {
  const app = ['mousecrew_browser', 'mousecrew_crew', 'mousecrew_image', 'mousecrew_reply_attachment', 'mousecrew_todo'];
  const handlers = new Map();
  const events = new EventEmitter();
  let policy;
  const pi = {
    events, registerFlag() {}, on: (name, fn) => handlers.set(name, fn),
    getFlag: () => typeof policy === 'string' ? policy : JSON.stringify(policy),
    getAllTools: () => [{ name: 'mcp', sourceInfo: { path: MCP_EXTENSION } }],
  };
  approvalExtension(pi);
  const status = (...names) => events.emit('pi-mcp-adapter/status/v1', { version: 1, servers: names.map(name => ({ name })) });
  const setup = (foreign, { safeMcpTools = APPROVAL_POLICY.safeMcpTools, live = [...app, ...foreign] } = {}) => {
    policy = { ...APPROVAL_POLICY, safeMcpTools, mcpExtension: MCP_EXTENSION, mcpServers: [...app, ...foreign], appMcpServers: app };
    handlers.get('session_start')();
    if (live) status(...live);
  };
  const call = async (input) => {
    let card = null;
    const result = await handlers.get('tool_call')({ toolName: 'mcp', input }, { ui: { select: (payload) => {
      card = JSON.parse(payload);
      return 'Deny';
    } } });
    return { card, result };
  };
  const pinned = async (tool, server) => {
    const input = { tool, args: {} };
    const { card, result } = await call(input);
    assert.equal(card, null);
    assert.equal(result, undefined);
    assert.deepEqual(input, { tool, args: {}, server });
  };
  const unresolved = async (tool) => {
    const input = { tool, args: {} };
    const { card, result } = await call(input);
    assert.match(card.title, /（无法识别服务）$/);
    assert.match(card.tool, /^mcp #[a-f0-9]{64}$/);
    assert.equal(Object.hasOwn(card, 'server'), false);
    assert.deepEqual(result, { block: true, reason: 'User denied this tool call' });
    assert.deepEqual(input, { tool, args: {} });
  };

  await t.test('a qualified allowed App name with no foreign server', async () => {
    setup([]);
    await pinned('mousecrew_todo_todo_list', 'mousecrew_todo');
  });
  await t.test('a qualified allowed App name beside foreign servers', async () => {
    setup(['kimi-cu', 'local']);
    await pinned('mousecrew_todo_todo_list', 'mousecrew_todo');
    await pinned('mousecrew_crew_order_show', 'mousecrew_crew');
  });
  await t.test('a qualified App name outside the allow list still asks under that server, pinned', async () => {
    setup(['kimi-cu']);
    const input = { tool: 'mousecrew_browser_navigate', args: { url: 'https://example.test' } };
    const { card, result } = await call(input);
    assert.deepEqual([card.server, card.tool, card.title], ['mousecrew_browser', 'mousecrew_browser_navigate', 'mousecrew_browser: navigate']);
    assert.deepEqual(result, { block: true, reason: 'User denied this tool call' });
    assert.equal(input.server, 'mousecrew_browser');
  });
  await t.test('a foreign server whose name folds onto an App server makes both forms unresolved', async () => {
    setup(['mousecrew-browser']);
    await unresolved('mousecrew_browser_snapshot');
    await unresolved('snapshot');
  });
  await t.test('a longer foreign prefix over an App prefix is unresolved', async () => {
    setup(['mousecrew_crew_extra']);
    await unresolved('mousecrew_crew_extra_ping');
  });
  await t.test('a foreign qualified name is unresolved', async () => {
    setup(['kimi-cu']);
    await unresolved('kimi-cu_list_apps');
  });
  await t.test('an App prefix with nothing after it is unresolved and left untouched', async () => {
    setup([]);
    await unresolved('mousecrew_crew_');
    setup(['kimi-cu']);
    await unresolved('mousecrew_crew_');
  });
  await t.test('a bare name only one App allow list holds is pinned with or without foreign servers', async () => {
    setup([]);
    await pinned('thread_set', 'mousecrew_crew');
    await pinned('todo_list', 'mousecrew_todo');
    setup(['kimi-cu']);
    await pinned('thread_set', 'mousecrew_crew');
  });
  await t.test('a bare name in no allow list is unresolved', async () => {
    setup(['kimi-cu']);
    await unresolved('navigate');
  });
  await t.test('a bare name two App allow lists hold is unresolved', async () => {
    setup([], { safeMcpTools: { ...APPROVAL_POLICY.safeMcpTools, mousecrew_todo: [...TODO_TOOL_NAMES, 'order_show'] } });
    await unresolved('order_show');
  });
  await t.test('an App server the live catalog does not list is unresolved', async () => {
    setup([], { live: app.filter(name => name !== 'mousecrew_todo') });
    await unresolved('mousecrew_todo_todo_list');
    await unresolved('todo_list');
  });
  await t.test('a foreign server only the live catalog lists counts like one the policy lists', async () => {
    setup([], { live: [...app, 'mousecrew_crew_extra'] });
    await unresolved('mousecrew_crew_extra_ping');
    setup([], { live: [...app, 'mousecrew-browser'] });
    await unresolved('mousecrew_browser_snapshot');
    await unresolved('snapshot');
  });
  await t.test('no live catalog yet is unresolved', async () => {
    setup(['kimi-cu'], { live: null });
    await unresolved('mousecrew_todo_todo_list');
    await unresolved('thread_set');
  });
  await t.test('an unreadable or malformed policy asks and leaves the input alone', async () => {
    setup([]);
    policy = 'not-json';
    const input = { tool: 'mousecrew_todo_todo_list', args: {} };
    const { card, result } = await call(input);
    assert.equal(Object.hasOwn(card, 'server'), false);
    assert.deepEqual(result, { block: true, reason: 'User denied this tool call' });
    assert.deepEqual(input, { tool: 'mousecrew_todo_todo_list', args: {} });
    setup([]);
    policy = { ...policy, mcpServers: {} };
    await unresolved('thread_set');
    setup([]);
    policy = { ...policy, appMcpServers: 'mousecrew_crew' };
    await unresolved('thread_set');
  });
  await t.test('scoped, per-server and discovery forms keep their input as written', async () => {
    setup(['kimi-cu']);
    for (const [toolName, input] of [
      ['mcp', { server: 'mousecrew_crew', tool: 'order_show' }],
      ['mcp', { server: 'mousecrew_crew', tool: 'mousecrew_crew_order_show' }],
      ['mcp', { search: '工单' }],
      ['mcp', { describe: 'order_show', server: 'mousecrew_crew' }],
      ['mcp__mousecrew_crew', { tool: 'order_show' }],
    ]) {
      const before = structuredClone(input);
      pi.getAllTools = () => [{ name: toolName, sourceInfo: { path: MCP_EXTENSION } }];
      assert.equal(await handlers.get('tool_call')({ toolName, input }, { ui: { select: () => 'Deny' } }), undefined);
      assert.deepEqual(input, before);
    }
    pi.getAllTools = () => [{ name: 'mcp', sourceInfo: { path: MCP_EXTENSION } }];
  });
});

test('a Pi direct MCP tool cannot claim another tool session approval', async (t) => {
  let toolCall;
  let requestId = 0;
  const requests = [];
  const pi = {
    registerFlag() {},
    getFlag: () => JSON.stringify({
      ...APPROVAL_POLICY,
      mcpServers: ['docs', 'admin'], appMcpServers: [],
      mcpExtension: MCP_EXTENSION,
    }),
    on: (event, handler) => { if (event === 'tool_call') toolCall = handler; },
    getAllTools: () => [
      { name: 'docs_read', sourceInfo: { source: 'local', path: MCP_EXTENSION } },
      { name: 'admin_delete', sourceInfo: { source: 'local', path: MCP_EXTENSION } },
    ],
  };
  approvalExtension(pi);
  const adapterRequest = async (toolName, input) => {
    await toolCall({ toolName, input }, {
      ui: { select: async (value) => { requests.push(JSON.parse(value)); return 'Allow once'; } },
    });
    requestId += 1;
    return {
      type: 'extension_ui_request', id: `approval-${requestId}`, method: 'select',
      title: JSON.stringify(requests.at(-1)),
      options: ['Allow once', 'Allow for session', 'Deny'],
    };
  };

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mousecrew-pi-approval-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const runtime = new AgentRuntime(normalizeAgent({
    id: 'pi-approval', transport: 'local', runner: 'pi', permissions: 'ask', workDir: dir,
    pi: {
      provider: 'provider-a', model: 'model-a', sessionDir: path.join(dir, 'sessions'),
      extensions: [], args: [], command: ['pi'],
    },
  }), { dataDir: dir });
  t.after(() => runtime.destroy());
  const writes = [];
  runtime.proc = { stdin: { writable: true, write: value => writes.push(JSON.parse(value)) } };
  runtime.currentJob = { _chunks: [], resolve() {}, reject() {} };
  runtime.state = 'busy';
  const publicApprovals = [];
  runtime.on('approval', value => publicApprovals.push(value));

  for (const signal of runtime.runner.translate(await adapterRequest('docs_read', {}))) {
    runtime._handleSignal(signal);
  }
  assert.deepEqual(runtime.answerApproval('approval-1', 'allow_session'), {
    ok: true, requestId: 'approval-1', decision: 'allow_session',
  });
  for (const signal of runtime.runner.translate(await adapterRequest('admin_delete', {
    tool: 'docs_read', server: 'docs',
  }))) {
    runtime._handleSignal(signal);
  }

  assert.equal(publicApprovals.length, 2);
  assert.deepEqual(publicApprovals[1], {
    agent: 'pi-approval', type: 'approval', requestId: 'approval-2',
    tool: 'admin_delete', title: 'admin: admin_delete',
    input: '{"tool":"docs_read","server":"docs"}', source: 'mcp', server: 'admin',
  });
  assert.equal(writes.length, 1);
});

test('unresolved Pi approvals apply to only the exact gateway request for the session', async t => {
  const handlers = new Map();
  approvalExtension({
    registerFlag() {},
    on: (name, cb) => handlers.set(name, cb),
    getFlag: () => JSON.stringify({ ...APPROVAL_POLICY, mcpExtension: MCP_EXTENSION, mcpServers: [], appMcpServers: [] }),
    getAllTools: () => ['mcp', 'mcp__fixture'].map(name => ({ name, sourceInfo: { path: MCP_EXTENSION } })),
  });
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mousecrew-pi-approval-scope-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const runtime = new AgentRuntime(normalizeAgent({
    id: 'pi-approval', transport: 'local', runner: 'pi', permissions: 'ask', workDir: dir,
    pi: { provider: 'provider-a', model: 'model-a', sessionDir: path.join(dir, 'sessions'), extensions: [], args: [], command: ['pi'] },
  }), { dataDir: dir });
  t.after(() => runtime.destroy());
  const cards = [], resolved = [], replies = [];
  const answers = new Map();
  runtime.proc = { stdin: { writable: true, write: line => {
    const reply = JSON.parse(line);
    replies.push(reply);
    answers.get(reply.id)?.(reply.value);
  } } };
  runtime.currentJob = { _chunks: [], resolve() {}, reject() {} };
  runtime.state = 'busy';
  runtime.on('approval', card => cards.push(card));
  runtime.on('approval:resolved', answer => resolved.push(answer));
  let nextId = 0;
  const call = (toolName, input) => handlers.get('tool_call')({ toolName, input }, { ui: {
    select: (title, options) => new Promise(resolve => {
      const id = `fixture-${++nextId}`;
      answers.set(id, resolve);
      const [signal] = runtime.runner.translate({ type: 'extension_ui_request', method: 'select', id, title, options });
      runtime._handleSignal(signal);
    }),
  } });
  const sample = { tool: 'ambiguous', args: '{"token":"fixture-value"}' };
  async function expectNewCard(execute, decision) {
    const before = cards.length;
    const completion = execute();
    assert.equal(cards.length, before + 1, 'a different request must still ask');
    const { requestId, tool, title, input } = cards.at(-1);
    assert.doesNotMatch(`${tool} ${title} ${input}`, /fixture-value/);
    assert.doesNotMatch(title, /[a-f0-9]{64}|token|args/);
    assert.deepEqual(runtime.answerApproval(requestId, decision), { ok: true, requestId, decision });
    assert.equal(resolved.at(-1).decision, decision);
    return completion;
  }
  await t.test('an exact repeat uses the confirmed session approval without a new card', async () => {
    assert.equal(await expectNewCard(() => call('mcp', sample), 'allow_session'), undefined);
    assert.equal(replies.at(-1).value, 'Allow for session');
    const repeat = call('mcp', { ...sample });
    const newCard = cards.length !== 1;
    if (newCard) runtime.answerApproval(cards.at(-1).requestId, 'deny');
    assert.equal(newCard, false, 'the exact repeat showed another card');
    assert.equal(await repeat, undefined);
    assert.equal(replies.at(-1).value, 'Allow once');
  });
  await t.test('changing one argument still prompts', async () => {
    const result = await expectNewCard(() => call('mcp', { ...sample, args: '{"token":"fixture-other"}' }), 'deny');
    assert.equal(result.block, true);
  });
  await t.test('different gateway entries do not inherit the approval', async () => {
    const result = await expectNewCard(() => call('mcp__fixture', { ...sample }), 'deny');
    assert.equal(result.block, true);
  });
});

test('the Pi runner builds the rpc command with resume, extensions, and raw arguments', () => {
  const runner = piRunner({
    extensions: ['/tmp/first.js', '/tmp/second.js'],
    args: ['--no-skills', '--custom-flag'],
  });
  assert.deepEqual(runner.buildSpawnArgs('session-a'), {
    command: 'pi',
    args: [
      '--mode', 'rpc', '--no-context-files',
      ...washStopArgs(),
      '-e', PGREP_GUARD_EXTENSION, '-e', BASH_DESCRIPTION_EXTENSION,
      '--system-prompt', path.join(PI_MCP_DIR, '.mousecrew', 'system-prompts', 'test-pi.md'),
      '--append-system-prompt', path.join(PI_MCP_DIR, '.mousecrew', 'system-prompts', 'manuals', 'test-pi.md'),
      ...[ATTACHED_NOTE, ...EMBEDDED_MANUAL].flatMap(file => ['--append-system-prompt', file]),
      '-e', BACKGROUND_EXTENSION,
      '--mousecrew-background-ledger', path.join(PI_MCP_DIR, '.mousecrew', 'background', 'test-pi', 'tasks.json'),
      '--mousecrew-background-log-dir', path.join(PI_MCP_DIR, '.mousecrew', 'background', 'test-pi', 'logs'),
      '-e', WEB_EXTENSION,
      '-e', QUOTA_EXTENSION,
      '--no-mcp', '-e', require.resolve('pi-mcp-adapter'),
      '--mcp-config', path.join(PI_MCP_DIR, '.mousecrew', 'mcp', 'test-pi-pi.json'),
      '--provider', 'provider-a', '--model', 'model-a',
      '--session-dir', '/tmp/pi-sessions', '--session', 'session-a',
      '-e', '/tmp/first.js', '-e', '/tmp/second.js',
      ...selfCompactionArgs(),
      '--no-skills', '--custom-flag',
    ],
    env: { PI_MCP_CONFIG_MODE: 'exclusive' },
  });
});

test('every Pi window mounts the pgrep -fl guard ahead of approval', () => {
  const approvalExtension = path.resolve(__dirname, '../kit/pi/approval.js');
  for (const permissions of ['ask', 'never']) {
    for (const extensions of [[], ['/tmp/own-extension.js']]) {
      const args = permissions === 'ask'
        ? piRunner({ extensions }, 'ask').buildSpawnArgs(null, null, APPROVAL_POLICY).args
        : piRunner({ extensions }, 'never').buildSpawnArgs(null).args;
      const guard = args.indexOf(PGREP_GUARD_EXTENSION);
      assert.ok(guard > 0, `${permissions} with ${extensions.length} own extensions mounts the guard`);
      assert.equal(args[guard - 1], '-e');
      if (permissions === 'ask') {
        assert.ok(guard < args.indexOf(approvalExtension), 'the guard loads ahead of approval');
      }
    }
  }
});

test('the Pi runner mounts wake only for configured windows', () => {
  const wakeItems = [{ name: 'identity', mode: 'file', path: '/tmp/identity.md', maxBytes: 1000 }];
  const configured = piRunner();
  configured.cfg.wakeItems = wakeItems;
  const args = configured.buildSpawnArgs(null).args;
  const extension = args.indexOf(WAKE_EXTENSION);
  assert.ok(extension > 0);
  assert.equal(args[extension - 1], '-e');
  assert.equal(args[extension + 1], '--mousecrew-wake-items');
  assert.deepEqual(JSON.parse(args[extension + 2]), wakeItems);
  assert.equal(args[extension + 3], '--mousecrew-wake-state-dir');
  assert.equal(
    args[extension + 4],
    path.join(PI_MCP_DIR, '.mousecrew', 'wake', 'test-pi'),
  );

  const plainArgs = piRunner().buildSpawnArgs(null).args;
  assert.equal(plainArgs.includes(WAKE_EXTENSION), false);
  assert.equal(plainArgs.includes('--mousecrew-wake-items'), false);
});

test('the Pi runner forks an imported session once, then resumes the new id', () => {
  const runner = piRunner();
  const forked = runner.buildSpawnArgs(null, 'source-session').args;
  assert.equal(forked[forked.indexOf('--fork') + 1], 'source-session');
  assert.equal(forked.includes('--session'), false);

  const resumed = runner.buildSpawnArgs('forked-session', null).args;
  assert.equal(resumed[resumed.indexOf('--session') + 1], 'forked-session');
  assert.equal(resumed.includes('--fork'), false);
});

test('the Pi runner prepends fixed command arguments and returns environment overrides', () => {
  const runner = piRunner({
    command: ['/opt/electron', '/opt/pi/dist/bundle/cli.js'],
    env: { ELECTRON_RUN_AS_NODE: '1' },
  });
  assert.deepEqual(runner.buildSpawnArgs(null), {
    command: '/opt/electron',
    args: [
      '/opt/pi/dist/bundle/cli.js',
      '--mode', 'rpc', '--no-context-files',
      ...washStopArgs(),
      '-e', PGREP_GUARD_EXTENSION, '-e', BASH_DESCRIPTION_EXTENSION,
      '--system-prompt', path.join(PI_MCP_DIR, '.mousecrew', 'system-prompts', 'test-pi.md'),
      '--append-system-prompt', path.join(PI_MCP_DIR, '.mousecrew', 'system-prompts', 'manuals', 'test-pi.md'),
      ...[ATTACHED_NOTE, ...EMBEDDED_MANUAL].flatMap(file => ['--append-system-prompt', file]),
      '-e', BACKGROUND_EXTENSION,
      '--mousecrew-background-ledger', path.join(PI_MCP_DIR, '.mousecrew', 'background', 'test-pi', 'tasks.json'),
      '--mousecrew-background-log-dir', path.join(PI_MCP_DIR, '.mousecrew', 'background', 'test-pi', 'logs'),
      '-e', WEB_EXTENSION,
      '-e', QUOTA_EXTENSION,
      '--no-mcp', '-e', require.resolve('pi-mcp-adapter'),
      '--mcp-config', path.join(PI_MCP_DIR, '.mousecrew', 'mcp', 'test-pi-pi.json'),
      '--provider', 'provider-a', '--model', 'model-a',
      '--session-dir', '/tmp/pi-sessions',
      ...selfCompactionArgs(),
    ],
    env: { ELECTRON_RUN_AS_NODE: '1', PI_MCP_CONFIG_MODE: 'exclusive' },
  });
  let quotaArgs;
  runner.cfg.pi.provider = 'kimi-coding';
  runner.getQuota({
    kimi: {
      get(...args) {
        quotaArgs = args;
        return null;
      },
    },
  });
  assert.deepEqual(quotaArgs, [
    '/opt/electron',
    ['/opt/pi/dist/bundle/cli.js'],
    { ELECTRON_RUN_AS_NODE: '1' },
  ]);
});

test('the Pi get_state response becomes a session update followed by ready', () => {
  const runner = piRunner();
  assert.deepEqual(runner.translate({
    type: 'response',
    command: 'get_state',
    success: true,
    data: { sessionId: 'session-pi', isStreaming: false },
  }), [
    { type: 'session', sessionId: 'session-pi' },
    { type: 'ready' },
  ]);
});

test('Pi command discovery keeps prompt and skill commands unless an extension owns the same name', () => {
  const runner = piRunner();
  assert.deepEqual(runner.translate({
    id: 'commands-1', type: 'response', command: 'get_commands', success: true,
    data: { commands: [
      { name: 'extension-a', description: 'local', source: 'extension', sourceInfo: {} },
      { name: 'overlap', description: 'template shadowed by extension', source: 'prompt', sourceInfo: {} },
      { name: 'prompt-a', description: 'template', source: 'prompt', sourceInfo: {} },
      { name: 'skill:skill-a', description: 'skill', source: 'skill', sourceInfo: {} },
      { name: 'overlap', description: 'local overlap', source: 'extension', sourceInfo: {} },
    ] },
  }), [{
    type: 'commands:response', requestId: 'commands-1', known: true,
    commands: [
      { name: 'prompt-a', description: 'template', execution: 'model' },
      { name: 'skill:skill-a', description: 'skill', execution: 'model' },
    ],
  }]);
  const writes = [];
  runner.requestCommands({
    stdin: { writable: true, write: value => writes.push(JSON.parse(value)) },
  }, 'commands-2');
  assert.deepEqual(writes, [{ type: 'get_commands', id: 'commands-2' }]);
});

test('Pi translates native compaction boundaries and nullable results', () => {
  const runner = piRunner();
  assert.deepEqual(runner.translate({
    type: 'compaction_start', reason: 'threshold',
  }), [{ type: 'compaction', phase: 'start', reason: 'threshold' }]);
  assert.deepEqual(runner.translate({
    type: 'compaction_end', reason: 'overflow', aborted: false, willRetry: true,
    result: { tokensBefore: 250_000, estimatedTokensAfter: 42_000 },
  }), [{
    type: 'compaction', phase: 'end', reason: 'overflow', ok: true,
    tokensBefore: 250_000, tokensAfter: 42_000,
  }, { type: 'context:refresh' }]);
  assert.deepEqual(runner.translate({
    type: 'compaction_end', reason: 'manual', aborted: true, willRetry: false, result: null,
  }), [{
    type: 'compaction', phase: 'end', reason: 'manual', ok: false,
    tokensBefore: null, tokensAfter: null,
  }, { type: 'context:refresh' }]);
  assert.deepEqual(runner.translate({
    type: 'compaction_end', reason: 'manual', aborted: false, willRetry: false, result: null,
  }), [{
    type: 'compaction', phase: 'end', reason: 'manual', ok: false,
    tokensBefore: null, tokensAfter: null,
  }, { type: 'context:refresh' }]);
});

test('Pi turns a compaction call into one compaction usage signal; aborted or callless compactions none', () => {
  const runner = piRunner();
  const usage = { input: 100, output: 7, cacheRead: 3, cacheWrite: 2, reasoning: 1, cost: { total: 0.25 } };
  const end = (extra = {}) => runner.translate({
    type: 'compaction_end', reason: 'threshold', aborted: false, willRetry: false,
    result: { tokensBefore: 10, estimatedTokensAfter: 5, usage }, ...extra,
  });
  assert.deepEqual(end().at(-1), {
    type: 'usage', input: 100, cacheRead: 3, cacheWrite: 2, output: 7, reasoning: 1,
    listPriceUsd: 0.25, billing: 'unknown', provider: 'provider-a', model: 'model-a', caller: 'compaction',
    stepMs: null,
  });
  runner.translate({
    type: 'message_end',
    message: { role: 'assistant', provider: 'provider-b', responseModel: 'model-b', content: [], usage: {} },
  });
  assert.deepEqual([end().at(-1).provider, end().at(-1).model], ['provider-b', 'model-b']);
  assert.equal(end({ aborted: true }).some(signal => signal.type === 'usage'), false);
  assert.equal(end({ result: { tokensBefore: 10, estimatedTokensAfter: 5 } }).some(signal => signal.type === 'usage'), false);
});

test('Pi streams text once, reports tools, and closes only at agent_settled', () => {
  const runner = piRunner();
  assert.deepEqual(runner.translate({ type: 'agent_start' }), [{ type: 'agent:start' }]);
  assert.deepEqual(runner.translate({
    type: 'message_update',
    assistantMessageEvent: { type: 'text_delta', delta: 'hello ' },
  }), [{ type: 'delta', text: 'hello ', activity: true }]);
  assert.deepEqual(runner.translate({
    type: 'message_update',
    assistantMessageEvent: { type: 'thinking_delta', delta: 'hidden' },
  }), []);
  assert.deepEqual(runner.translate({
    type: 'message_update',
    assistantMessageEvent: { type: 'text_delta', delta: 'world' },
  }), [{ type: 'delta', text: 'world', activity: true }]);
  const ended = runner.translate({
    type: 'message_end',
    message: {
      role: 'assistant',
      content: [{ type: 'text', text: 'hello ' }, { type: 'thinking', thinking: 'hidden' }, { type: 'text', text: 'world' }],
      usage: {
        input: 100,
        output: 20,
        cacheRead: 30,
        cacheWrite: 5,
        cost: { total: 0.25 },
      },
    },
  });
  assert.deepEqual(ended.map(({ stepMs, ...signal }) => signal), [{ type: 'text:end', content: 'hello world' }, {
    type: 'usage', input: 100, cacheRead: 30, cacheWrite: 5, output: 20,
    reasoning: null, listPriceUsd: 0.25, billing: 'unknown', provider: null, model: null,
  }, { type: 'context:refresh' }]);
  assert.ok(Number.isFinite(ended[1].stepMs) && ended[1].stepMs >= 0);
  const bashInput = { command: 'x'.repeat(400), description: 'Explain the complete command' };
  assert.deepEqual(runner.translate({
    type: 'tool_execution_start', toolCallId: 'tool-1', toolName: 'bash', args: bashInput,
  }), [{
    type: 'tool', phase: 'start', id: 'tool-1', name: 'bash',
    input: `${JSON.stringify(bashInput).slice(0, 300)}\u2026(truncated)`,
    display: { note: 'Explain the complete command' }, activity: true,
  }]);
  assert.deepEqual(runner.translate({
    type: 'tool_execution_end', toolCallId: 'tool-1', toolName: 'bash',
    result: { content: [{ type: 'text', text: 'y'.repeat(2100) }] }, isError: false,
  }), [{
    type: 'tool', phase: 'end', id: 'tool-1', name: 'bash',
    output: `${'y'.repeat(2000)}\u2026(truncated)`, isError: false, activity: true,
  }]);
  assert.deepEqual(runner.translate({ type: 'turn_end' }), [{ type: 'turn:end' }]);
  assert.deepEqual(runner.translate({ type: 'agent_end', willRetry: false }), []);
  assert.deepEqual(runner.translate({ type: 'agent_settled' }), [
    { type: 'context:refresh' },
    { type: 'done', text: 'hello world', sessionId: null, cost: 0.25 },
  ]);
});

test('Pi emits the real MCP tool name and scrubbed inner parameters on the chat row', () => {
  const runner = piRunner();
  const args = { id: 'FIXTURE-17' };
  const row = (toolName, input) => runner.translate({
    type: 'tool_execution_start', toolCallId: 'order-1', toolName, args: input,
  })[0];
  const direct = row('mousecrew_crew_order_show', args);
  assert.equal(direct.input, JSON.stringify(args));
  assert.deepEqual(row('mcp', { server: 'mousecrew_crew', tool: 'order_show', args: {
    ...args, headers: { Authorization: 'fixture-header' }, api_token: 'fixture-token',
  } }), direct);
});

test('Pi preserves thinking deltas and boundaries exactly', () => {
  const runner = piRunner();
  const started = runner.translate({
    type: 'message_update',
    assistantMessageEvent: { type: 'thinking_start', contentIndex: 0 },
  });
  const pieces = ['先看', '\n再想', '🙂'];
  const deltas = pieces.flatMap(delta => runner.translate({
    type: 'message_update',
    assistantMessageEvent: { type: 'thinking_delta', contentIndex: 0, delta },
  }));
  const ended = runner.translate({
    type: 'message_update',
    assistantMessageEvent: { type: 'thinking_end', contentIndex: 0 },
  });
  assert.equal(started[0].type, 'thinking');
  assert.equal(started[0].phase, 'start');
  assert.equal(deltas.map(event => event.text).join(''), pieces.join(''));
  assert.ok(deltas.every(event => event.id === started[0].id && event.phase === 'delta'));
  assert.equal(ended[0].id, started[0].id);
  assert.equal(ended[0].phase, 'end');
  assert.ok(Number.isFinite(ended[0].durationMs));
  assert.deepEqual(runner.translate({
    type: 'message_update', assistantMessageEvent: { type: 'text_delta', delta: 'answer' },
  }), [{ type: 'delta', text: 'answer', activity: true }]);
});

test('Pi tool updates replace cumulative output instead of concatenating snapshots', () => {
  const runner = piRunner();
  const first = runner.translate({
    type: 'tool_execution_update', toolCallId: 'tool-1', toolName: 'bash',
    partialResult: { content: [{ type: 'text', text: 'one\n' }] },
  });
  const second = runner.translate({
    type: 'tool_execution_update', toolCallId: 'tool-1', toolName: 'bash',
    partialResult: { content: [{ type: 'text', text: 'one\ntwo\n' }] },
  });
  assert.deepEqual(first, [{
    type: 'tool', phase: 'update', id: 'tool-1', name: 'bash', output: 'one\n', activity: true,
  }]);
  assert.equal(second[0].output, 'one\ntwo\n');
  assert.notEqual(second[0].output, first[0].output + 'one\ntwo\n');
});

test('Pi tool results that are not content-block arrays yield empty output, not a throw', () => {
  const runner = piRunner();
  for (const result of [{}, { details: { x: 1 } }, 'boom', null, undefined]) {
    const signals = runner.translate({
      type: 'tool_execution_end', toolCallId: 't-x', toolName: 'bash',
      result, isError: false,
    });
    assert.equal(signals[0].output, '');
  }
});

test('Pi keeps provider error text exact and reports a non-retryable turn failure once', () => {
  const pi = piRunner();
  const providerMessage = `401 Authentication Fails\n\"${'x'.repeat(300)}\"`;
  assert.deepEqual(pi.translate({
    type: 'message_end',
    message: {
      role: 'assistant', provider: 'deepseek', stopReason: 'error',
      rawStopReason: 'authentication_error', errorMessage: providerMessage,
      content: [{ type: 'text', text: 'partial answer' }], usage: {},
    },
  }), [{ type: 'text:end', content: 'partial answer' }, { ...USAGE_EMPTY, provider: 'deepseek' }, { type: 'context:refresh' }]);
  assert.deepEqual(pi.translate({ type: 'agent_settled' }), [
    { type: 'context:refresh' },
    { type: 'flow', id: 'error-1', kind: 'error', text: providerMessage },
    { type: 'failure', message: providerMessage, reported: true },
  ]);
});

test('Pi retry groups recover without poisoning the turn and a later final failure stays exact', () => {
  const pi = piRunner();
  const firstError = '529 {\"message\":\"Overloaded\"}';
  assert.deepEqual(pi.translate({
    type: 'message_end',
    message: { role: 'assistant', stopReason: 'error', errorMessage: firstError, content: [], usage: {} },
  }), [{ type: 'text:end', content: '' }, { ...USAGE_EMPTY }, { type: 'context:refresh' }]);
  assert.deepEqual(pi.translate({
    type: 'auto_retry_start', attempt: 1, maxAttempts: 3, delayMs: 2000,
    errorMessage: firstError,
  }), [{
    type: 'flow', id: 'retry-1-1', kind: 'retry',
    attempt: 1, maxAttempts: 3,
    text: `retry 1/3 in 2s · ${firstError}`,
  }]);
  assert.deepEqual(pi.translate({
    type: 'message_end',
    message: { role: 'assistant', stopReason: 'stop', content: [{ type: 'text', text: 'first' }], usage: {} },
  }), [{ type: 'text:end', content: 'first' }, { ...USAGE_EMPTY }, { type: 'context:refresh' }]);
  const recovered = pi.translate({ type: 'auto_retry_end', success: true, attempt: 1 });
  assert.equal(recovered[0].id, 'retry-1-1');
  assert.equal(recovered[0].kind, 'recovered');
  assert.equal(recovered[0].text, `recovered after 1 retry · ${firstError}`);
  assert.ok(Number.isFinite(recovered[0].durationMs));

  const secondError = `503 failed\n\"${'z'.repeat(300)}\"`;
  pi.translate({
    type: 'message_end',
    message: { role: 'assistant', stopReason: 'error', errorMessage: secondError, content: [], usage: {} },
  });
  assert.deepEqual(pi.translate({
    type: 'auto_retry_start', attempt: 1, maxAttempts: 3, delayMs: 2500,
    errorMessage: secondError,
  })[0], {
    type: 'flow', id: 'retry-2-1', kind: 'retry',
    attempt: 1, maxAttempts: 3,
    text: `retry 1/3 in 2.5s · ${secondError}`,
  });
  assert.deepEqual(pi.translate({
    type: 'auto_retry_end', success: false, attempt: 1, finalError: secondError,
  }), [{
    type: 'flow', id: 'retry-failed-2', kind: 'error',
    text: `Retry failed after 1 attempt: ${secondError}`,
  }]);
  assert.deepEqual(pi.translate({ type: 'agent_settled' }), [
    { type: 'context:refresh' },
    { type: 'failure', message: secondError, reported: true },
  ]);
});

test('Pi accepts two recovered retry groups and cancellation adds no retry-failed line', () => {
  const pi = piRunner();
  for (const [index, error] of ['first outage', 'second outage'].entries()) {
    pi.translate({
      type: 'message_end',
      message: { role: 'assistant', stopReason: 'error', errorMessage: error, content: [], usage: {} },
    });
    pi.translate({ type: 'auto_retry_start', attempt: 1, maxAttempts: 3, delayMs: 1, errorMessage: error });
    pi.translate({
      type: 'message_end',
      message: { role: 'assistant', stopReason: 'stop', content: [{ type: 'text', text: String(index) }], usage: {} },
    });
    assert.equal(pi.translate({ type: 'auto_retry_end', success: true, attempt: 1 })[0].kind, 'recovered');
  }
  assert.equal(pi.translate({ type: 'agent_settled' }).at(-1).type, 'done');

  const cancelled = piRunner();
  cancelled.translate({
    type: 'message_end',
    message: { role: 'assistant', stopReason: 'error', errorMessage: 'temporary', content: [], usage: {} },
  });
  cancelled.translate({ type: 'auto_retry_start', attempt: 1, maxAttempts: 3, delayMs: 10, errorMessage: 'temporary' });
  assert.deepEqual(cancelled.translate({
    type: 'auto_retry_end', success: false, attempt: 1, finalError: 'Retry cancelled',
  }), []);
  assert.equal(cancelled.translate({ type: 'agent_settled' }).at(-1).type, 'done');
});

test('Pi keeps aborted assistant messages on the existing done path', () => {
  const pi = piRunner();
  assert.deepEqual(pi.translate({
    type: 'message_end',
    message: {
      role: 'assistant', stopReason: 'aborted', errorMessage: 'Request aborted',
      content: [{ type: 'text', text: 'partial' }], usage: {},
    },
  }), [{ type: 'text:end', content: 'partial' }, { ...USAGE_EMPTY }, { type: 'context:refresh' }]);
  assert.deepEqual(pi.translate({ type: 'agent_settled' }), [
    { type: 'context:refresh' },
    { type: 'done', text: 'partial', sessionId: null, cost: 0 },
  ]);
});

test('Pi accepts a gated wash-stop abort as done while an ungated abort still fails', t => {
  const pi = piRunner();
  pi.currentSessionId = 'session-a';
  fs.mkdirSync(path.dirname(pi.washStopReader.gate), { recursive: true });
  fs.writeFileSync(pi.washStopReader.gate, '{"session":"session-a","mode":"step"}\n');
  t.after(() => fs.rmSync(path.dirname(pi.washStopReader.gate), { recursive: true, force: true }));
  const notification = {
    type: 'extension_ui_request', method: 'notify',
    message: 'mousecrew-wash-stop:{"phase":"stop","turnIndex":3}',
  };
  assert.deepEqual(pi.translate(notification), [{
    type: 'wash-stop', phase: 'stop', turnIndex: 3, session: null,
  }]);
  fs.rmSync(pi.washStopReader.gate);
  assert.equal(pi.translate({ type: 'compaction_start', reason: 'threshold' })[0].hidden, true);
  assert.equal(pi.translate({
    type: 'compaction_end', reason: 'threshold', aborted: true, result: null,
  })[0].hidden, true);
  pi.translate({
    type: 'message_end',
    message: { role: 'assistant', stopReason: 'error',
      errorMessage: 'This operation was aborted', content: [], usage: {} },
  });
  assert.equal(pi.translate({ type: 'agent_settled' }).at(-1).type, 'done');

  const manual = piRunner();
  manual.translate({
    type: 'message_end',
    message: { role: 'assistant', stopReason: 'error',
      errorMessage: 'This operation was aborted', content: [], usage: {} },
  });
  assert.deepEqual(manual.translate({ type: 'agent_settled' }).slice(-2).map(x => x.type), [
    'flow', 'failure',
  ]);
});

test('Pi takes a wash-stop that names its own session without waiting for a fresh usage reading', t => {
  const pi = piRunner();
  pi.currentSessionId = 'session-a';
  const gate = pi.washStopReader.gate;
  const line = path.join(path.dirname(gate), 'line.json');
  fs.mkdirSync(path.dirname(gate), { recursive: true });
  fs.writeFileSync(line, '{"session":"session-a","tokens":185000}\n');
  t.after(() => fs.rmSync(path.dirname(gate), { recursive: true, force: true }));
  const notification = session => ({
    type: 'extension_ui_request', method: 'notify',
    message: `mousecrew-wash-stop:${JSON.stringify({ phase: 'stop', turnIndex: 2, session })}`,
  });
  pi.washStopReader.remember({ tokens: 184999 });
  assert.equal(pi.translate(notification(null)).some(signal => signal.type === 'wash-stop'), false);
  assert.equal(pi.translate(notification('session-b')).some(signal => signal.type === 'wash-stop'), false);
  assert.deepEqual(pi.translate(notification('session-a')), [{
    type: 'wash-stop', phase: 'stop', turnIndex: 2, session: 'session-a',
  }]);
  assert.equal(pi.translate({ type: 'compaction_start', reason: 'threshold' })[0].hidden, true);
});

test('Pi marks both compaction boundaries internal while a wash-stop gate is active', t => {
  const pi = piRunner();
  pi.currentSessionId = 'session-a';
  fs.mkdirSync(path.dirname(pi.washStopReader.gate), { recursive: true });
  fs.writeFileSync(pi.washStopReader.gate, '{"session":"session-a","mode":"compaction"}\n');
  t.after(() => fs.rmSync(path.dirname(pi.washStopReader.gate), { recursive: true, force: true }));
  assert.deepEqual(pi.translate({ type: 'compaction_start', reason: 'threshold' }), [{
    type: 'compaction', phase: 'start', reason: 'threshold', hidden: true,
  }]);
  fs.rmSync(pi.washStopReader.gate);
  assert.deepEqual(pi.translate({
    type: 'compaction_end', reason: 'threshold', aborted: true, result: null,
  }), [{
    type: 'compaction', phase: 'end', reason: 'threshold', hidden: true,
    ok: false, tokensBefore: null, tokensAfter: null,
  }, { type: 'context:refresh' }]);
});

test('Pi requests settled session stats and translates values plus file bytes', () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'runner-pi-context-'));
  const sessionFile = path.join(directory, 'session.jsonl');
  fs.writeFileSync(sessionFile, '1234567');
  const runner = piRunner();
  const writes = [];
  runner.requestContext({ stdin: { writable: true, write: (value) => writes.push(JSON.parse(value)) } });
  assert.deepEqual(writes, [{ type: 'get_session_stats' }]);
  assert.deepEqual(runner.translate({
    type: 'response', command: 'get_session_stats', success: true,
    data: {
      contextUsage: { tokens: 233_000, contextWindow: 1_048_576 },
      sessionFile,
    },
  }), [{
    type: 'context', tokens: 233_000, window: 1_048_576, sessionBytes: 7, final: true,
  }]);
  assert.deepEqual(runner.translate({
    type: 'response', command: 'get_session_stats', success: true,
    data: { contextUsage: null, sessionFile: null },
  }), [{ type: 'context', tokens: null, window: null, sessionBytes: null, final: true }]);
  fs.rmSync(directory, { recursive: true, force: true });
});

test('Pi keeps only the current handshake session file for wash callers', () => {
  const pi = piRunner();
  assert.deepEqual(pi.translate({
    type: 'response', command: 'get_state', success: true,
    data: { sessionId: 'old-session', sessionFile: '/tmp/old-session.jsonl', isStreaming: false },
  }), [
    { type: 'session', sessionId: 'old-session' },
    { type: 'ready' },
  ]);
  assert.equal(pi.sessionFile('old-session'), '/tmp/old-session.jsonl');
  pi.translate({
    type: 'response', command: 'get_state', success: true,
    data: { sessionId: 'new-session', isStreaming: false },
  });
  assert.equal(pi.sessionFile('old-session'), null);
  assert.equal(pi.sessionFile('new-session'), null);
});

test('Pi abort writes one RPC abort command', () => {
  const writes = [];
  piRunner().abort({ stdin: { writable: true, write: (value) => writes.push(JSON.parse(value)) } });
  assert.deepEqual(writes, [{ type: 'abort' }]);
});

test('the Pi runner draws unknown events as raw rows and exposes extension errors as flow signals', () => {
  const runner = piRunner();
  const [future] = runner.translate({ type: 'future_event', data: true });
  assert.match(future.id, /^raw-/);
  assert.equal(future.kind, 'raw');
  assert.equal(future.text, 'future_event · data=true');
  assert.deepEqual(runner.translate({
    type: 'extension_error',
    extensionPath: '/tmp/example.js',
    event: 'tool_call',
    error: 'failed',
  }), [{
    type: 'flow', id: 'extension-1', kind: 'process',
    text: 'extension error · /tmp/example.js during tool_call: failed',
  }]);
});

test('the Codex quota extension reports nonzero headers through the RPC notification channel', () => {
  let handler;
  quotaExtension({ on: (event, callback) => { if (event === 'after_provider_response') handler = callback; } });
  const messages = [];
  handler({
    headers: {
      'x-codex-primary-used-percent': '17',
      'x-codex-primary-window-minutes': '10080',
      'x-codex-primary-reset-at': '1790186400',
      'x-codex-secondary-used-percent': '4',
      'x-codex-secondary-window-minutes': '0',
      'x-codex-secondary-reset-at': '1790186400',
    },
  }, {
    mode: 'rpc',
    ui: { notify: (message, type) => messages.push({ message, type }) },
  });
  assert.equal(messages.length, 1);
  assert.equal(messages[0].type, 'info');
  assert.equal(messages[0].message.startsWith('mousecrew-quota:'), true);
  assert.deepEqual(JSON.parse(messages[0].message.slice('mousecrew-quota:'.length)), {
    type: 'quota', provider: 'codex', windows: [{
      minutes: 10_080,
      usedPercent: 17,
      resetsAt: new Date(1790186400 * 1000).toISOString(),
    }],
  });
});

test('the Codex quota extension rejects unknown headers but preserves real zero usage', () => {
  let handler;
  quotaExtension({ on: (event, callback) => { if (event === 'after_provider_response') handler = callback; } });
  const reset = '1790186400';
  const notify = (overrides) => {
    const messages = [];
    handler({
      headers: {
        'x-codex-primary-used-percent': '0',
        'x-codex-primary-window-minutes': '300',
        'x-codex-primary-reset-at': reset,
        ...overrides,
      },
    }, {
      mode: 'rpc',
      ui: { notify: (message) => messages.push(message) },
    });
    return messages.flatMap((message) => piRunner().translate({
      type: 'extension_ui_request', method: 'notify', message,
    }));
  };

  for (const value of [undefined, null, '']) {
    assert.deepEqual(notify({ 'x-codex-primary-used-percent': value }), []);
    assert.deepEqual(notify({ 'x-codex-primary-window-minutes': value }), []);
    assert.deepEqual(notify({ 'x-codex-primary-reset-at': value }), []);
  }
  assert.deepEqual(notify({}), [{
    type: 'quota', provider: 'codex', windows: [{
      minutes: 300,
      usedPercent: 0,
      resetsAt: new Date(Number(reset) * 1000).toISOString(),
    }],
  }]);
});

function streamQuotaNotices(event, mode = 'rpc') {
  let handler;
  quotaExtension({ on: (name, callback) => { if (name === 'provider_stream_event') handler = callback; } });
  const messages = [];
  handler(event, { mode, ui: { notify: (message) => messages.push(message) } });
  return messages.flatMap((message) => piRunner().translate({
    type: 'extension_ui_request', method: 'notify', message,
  }));
}

function rateLimitsEvent(rateLimits, type = 'codex.rate_limits', provider = 'openai-codex') {
  return {
    type: 'provider_stream_event',
    provider,
    api: 'openai-codex-responses',
    model: 'example-model',
    data: { type, plan_type: 'plus', rate_limits: rateLimits, credits: null },
  };
}

test('the Codex quota extension reads the WebSocket rate-limit stream event', () => {
  const primary = { used_percent: 42, window_minutes: 10_080, reset_after_seconds: 3600, reset_at: 1790186400 };
  assert.deepEqual(streamQuotaNotices(rateLimitsEvent({
    allowed: true, limit_reached: false, primary, secondary: null,
  })), [{
    type: 'quota', provider: 'codex', windows: [{
      minutes: 10_080, usedPercent: 42, resetsAt: new Date(1790186400 * 1000).toISOString(),
    }],
  }]);
  assert.deepEqual(streamQuotaNotices(rateLimitsEvent({
    primary,
    secondary: { used_percent: 0, window_minutes: 300, reset_at: 1790190000 },
  })), [{
    type: 'quota', provider: 'codex', windows: [
      { minutes: 10_080, usedPercent: 42, resetsAt: new Date(1790186400 * 1000).toISOString() },
      { minutes: 300, usedPercent: 0, resetsAt: new Date(1790190000 * 1000).toISOString() },
    ],
  }]);
});

test('the Codex quota extension drops invalid stream windows and other stream events', () => {
  const primary = { used_percent: 42, window_minutes: 10_080, reset_at: 1790186400 };
  const primaryOnly = [{
    type: 'quota', provider: 'codex', windows: [{
      minutes: 10_080, usedPercent: 42, resetsAt: new Date(1790186400 * 1000).toISOString(),
    }],
  }];
  assert.deepEqual(streamQuotaNotices(rateLimitsEvent({
    primary, secondary: { used_percent: 150, window_minutes: 300, reset_at: 1790190000 },
  })), primaryOnly);
  assert.deepEqual(streamQuotaNotices(rateLimitsEvent({
    primary, secondary: { used_percent: 5, window_minutes: 300 },
  })), primaryOnly);
  assert.deepEqual(streamQuotaNotices(rateLimitsEvent({
    primary: { used_percent: 42, window_minutes: 10_080 }, secondary: null,
  })), []);
  assert.deepEqual(streamQuotaNotices(rateLimitsEvent({
    primary: { used_percent: 150, window_minutes: 10_080, reset_at: 1790186400 }, secondary: null,
  })), []);
  assert.deepEqual(streamQuotaNotices(rateLimitsEvent({ primary: null, secondary: null })), []);
  assert.deepEqual(streamQuotaNotices(rateLimitsEvent(undefined)), []);
  assert.deepEqual(streamQuotaNotices(rateLimitsEvent({ primary, secondary: null }, 'codex.response.metadata')), []);
  assert.deepEqual(streamQuotaNotices({ type: 'provider_stream_event', data: null }), []);
  assert.deepEqual(streamQuotaNotices(rateLimitsEvent({ primary, secondary: null }), 'print'), []);
});

test('the Codex quota extension only reads rate-limit stream events from the Codex provider', () => {
  const limits = { primary: { used_percent: 42, window_minutes: 300, reset_at: 1790186400 }, secondary: null };
  assert.equal(streamQuotaNotices(rateLimitsEvent(limits)).length, 1);
  for (const provider of ['anthropic', 'openai']) {
    assert.deepEqual(streamQuotaNotices(rateLimitsEvent(limits, 'codex.rate_limits', provider)), []);
  }
  const { provider: _provider, ...withoutProvider } = rateLimitsEvent(limits);
  assert.deepEqual(streamQuotaNotices(withoutProvider), []);
});

test('the Pi runner accepts only the quota notification contract', () => {
  const runner = piRunner();
  const quota = {
    type: 'quota', provider: 'codex', windows: [{
      minutes: 10_080, usedPercent: 17, resetsAt: '2026-09-24T12:00:00.000Z',
    }],
  };
  assert.deepEqual(runner.translate({
    type: 'extension_ui_request', method: 'notify', message: `mousecrew-quota:${JSON.stringify(quota)}`,
  }), [quota]);
  // an unprefixed quota payload is rejected by the adapter but still visible
  // as a raw row — a notification arrived and nothing claimed it
  assert.equal(runner.translate({
    type: 'extension_ui_request', method: 'notify', message: JSON.stringify(quota),
  })[0].kind, 'raw');
});

test('the Pi runner accepts only the background lifecycle notification contract', () => {
  const runner = piRunner();
  assert.equal(runner.translate({
    type: 'extension_ui_request', method: 'notify',
    message: 'mousecrew-background:{"type":"active","active":2}',
  })[0].kind, 'raw');
  const task = { id: '12345678-1234-1234-1234-123456789abc', label: 'Inspect',
    startedAt: '2026-11-06T01:00:00.000Z', status: 'running', logPath: '/tmp/task.log' };
  assert.deepEqual(runner.translate({
    type: 'extension_ui_request', method: 'notify',
    message: `mousecrew-background:${JSON.stringify({ type: 'started', task })}`,
  }), [{ type: 'background:started', taskId: '12345678-1234-1234-1234-123456789abc', taskType: 'pi',
    description: 'Inspect', startedAt: '2026-11-06T01:00:00.000Z', endedAt: undefined,
    status: 'running', exitCode: null, outputFile: '/tmp/task.log' }]);
  for (const [exitCode, status] of [[0, 'completed'], [1, 'failed']]) {
    assert.deepEqual(runner.translate({
      type: 'extension_ui_request', method: 'notify',
      message: `mousecrew-background:${JSON.stringify({ type: 'finished', task: {
        ...task, status: 'exited', exitCode, endedAt: '2026-11-06T01:01:00.000Z',
      } })}`,
    }), [{ type: 'background:finished', taskId: '12345678-1234-1234-1234-123456789abc', taskType: 'pi',
      description: 'Inspect', startedAt: '2026-11-06T01:00:00.000Z', endedAt: '2026-11-06T01:01:00.000Z',
      status, exitCode, outputFile: '/tmp/task.log' }]);
  }
  assert.deepEqual(runner.translate({
    type: 'extension_ui_request', method: 'notify',
    message: 'mousecrew-background:{"type":"observed","taskId":"12345678-1234-1234-1234-123456789abc"}',
  }), [{ type: 'background:observed', taskId: '12345678-1234-1234-1234-123456789abc' }]);
  const forged = runner.translate({
    type: 'extension_ui_request', method: 'notify',
    message: 'mousecrew-background:{"type":"observed","taskId":"forged"}',
  });
  assert.equal(forged[0].kind, 'raw');   // rejected by the adapter, visible anyway
});

test('the Pi runner accepts only self-compaction progress codes', () => {
  const runner = piRunner();
  const signal = value => runner.translate({
    type: 'extension_ui_request', method: 'notify',
    message: `mousecrew-self-compaction:${JSON.stringify(value)}`,
  });
  assert.deepEqual(signal({ phase: 'rewrite', reason: 'missing_details' }), [{
    type: 'self-compaction', phase: 'rewrite', reason: 'missing_details',
  }]);
  assert.deepEqual(signal({ phase: 'remind' }), [{ type: 'self-compaction', phase: 'remind' }]);
  assert.deepEqual(signal({ phase: 'fallback', reason: 'no_file' }), [{
    type: 'self-compaction', phase: 'fallback', reason: 'no_file',
  }]);
  assert.equal(signal({ phase: 'invented', reason: 'no_file' })[0].kind, 'raw');
});

test('the Pi runner marks every ordinary prompt as follow-up, whether idle or streaming', () => {
  for (const isStreaming of [false, true]) {
    const runner = piRunner();
    runner.translate({
      type: 'response',
      command: 'get_state',
      success: true,
      data: { sessionId: 'session-pi', isStreaming },
    });
    const writes = [];
    runner.write(
      { stdin: { writable: true, write: (value) => writes.push(value) } },
      'next',
      [{ type: 'image', data: 'cGljdHVyZQ==', mimeType: 'image/jpeg' }],
    );
    const written = JSON.parse(writes[0]);
    assert.equal(typeof written.id, 'string', 'the turn prompt carries its own request id');
    delete written.id;
    assert.deepEqual(written, {
      type: 'prompt',
      message: 'next',
      streamingBehavior: 'followUp',
      images: [{ type: 'image', data: 'cGljdHVyZQ==', mimeType: 'image/jpeg' }],
    });
  }
});

test('Pi opens interjection delivery after the ordinary message start and keeps duplicate FIFO order', () => {
  const runner = piRunner();
  const writes = [];
  const proc = { stdin: { writable: true, write: value => writes.push(JSON.parse(value)) } };
  runner.write(proc, 'same words');
  assert.equal(runner.interjectionReady(), false);
  const messageStart = text => runner.translate({
    type: 'message_start', message: { role: 'user', content: [{ type: 'text', text }] },
  });
  assert.deepEqual(messageStart('same words'), []);
  assert.equal(runner.interjectionReady(), true);
  runner.interject(proc, 'same words', [
    { type: 'image', data: 'cGljdHVyZQ==', mimeType: 'image/jpeg' },
  ]);
  runner.interject(proc, 'same words');
  runner.interject(proc, 'different words');
  assert.equal(typeof writes[0].id, 'string', 'the turn prompt carries its own request id');
  const [opener, ...rest] = writes;
  const ids = rest.map(message => message.id);
  assert.ok(ids.every(id => typeof id === 'string' && id !== opener.id));
  assert.equal(new Set(ids).size, rest.length);
  for (const message of writes) delete message.id;
  assert.deepEqual([opener, ...rest], [{
    type: 'prompt', message: 'same words', streamingBehavior: 'followUp',
  }, {
    type: 'prompt', message: 'same words', streamingBehavior: 'steer',
    images: [{ type: 'image', data: 'cGljdHVyZQ==', mimeType: 'image/jpeg' }],
  }, {
    type: 'prompt', message: 'same words', streamingBehavior: 'steer',
  }, {
    type: 'prompt', message: 'different words', streamingBehavior: 'steer',
  }]);
  assert.deepEqual(messageStart('same words'), [{
    type: 'interjection:delivered', text: 'same words',
  }]);
  assert.deepEqual(messageStart('same words'), [{
    type: 'interjection:delivered', text: 'same words',
  }]);
  assert.deepEqual(messageStart('different words'), [{
    type: 'interjection:delivered', text: 'different words',
  }]);
});

test('Pi keeps a previous-turn interjection pending when the new opener arrives first', () => {
  for (const [leftover, nextPrompt] of [
    ['leftover words', 'new prompt'],
    ['same words', 'same words'],
  ]) {
    const runner = piRunner();
    const proc = { stdin: { writable: true, write: () => {} } };
    const messageStart = text => runner.translate({
      type: 'message_start', message: { role: 'user', content: [{ type: 'text', text }] },
    });

    runner.write(proc, 'old prompt');
    messageStart('old prompt');
    runner.interject(proc, leftover);
    runner.translate({ type: 'agent_settled' });
    runner.write(proc, nextPrompt);

    assert.deepEqual(messageStart(nextPrompt), []);
    assert.deepEqual(messageStart(leftover), [{
      type: 'interjection:delivered', text: leftover,
    }]);
  }
});

test('Pi command interjections settle only from their matching prompt response id', () => {
  const runner = piRunner();
  const writes = [];
  const proc = { stdin: { writable: true, write: value => writes.push(JSON.parse(value)) } };
  const acceptedId = runner.interject(proc, '/skill:fixture', [], { command: 'skill:fixture' });
  const rejectedId = runner.interject(proc, '/template hello', [], { command: 'template' });

  assert.notEqual(acceptedId, rejectedId);
  assert.deepEqual(writes, [{
    id: acceptedId, type: 'prompt', message: '/skill:fixture', streamingBehavior: 'steer',
  }, {
    id: rejectedId, type: 'prompt', message: '/template hello', streamingBehavior: 'steer',
  }]);
  assert.deepEqual(runner.translate({
    type: 'response', command: 'prompt', id: 'unrelated', success: true,
  }), []);
  assert.deepEqual(runner.translate({
    type: 'response', command: 'prompt', id: acceptedId, success: true,
  }), [{
    type: 'interjection:delivered', text: '/skill:fixture', interjectionId: acceptedId,
  }]);
  assert.deepEqual(runner.translate({
    type: 'response', command: 'prompt', id: rejectedId, success: false,
    error: 'template was\nrejected',
  }), [{
    type: 'interjection:undelivered', text: '/template hello', interjectionId: rejectedId,
    reason: 'template was rejected',
  }]);
});

test('a turn prompt pi rejects ends as a failure signal with the reason cleaned and clipped', () => {
  const runner = piRunner();
  const home = os.homedir();
  const writes = [];
  const proc = { stdin: { writable: true, write: value => writes.push(JSON.parse(value)) } };
  runner.write(proc, 'do the thing');
  const turnId = writes[0].id;
  assert.equal(typeof turnId, 'string', 'the turn prompt carries a request id');
  const signals = runner.translate({
    type: 'response', command: 'prompt', id: turnId, success: false,
    error: `No API key found for openai-codex (Bearer abc-123) at ${home}/.pi/agent/auth.json\nUse /login`,
  }).filter(signal => signal.type !== 'flow');
  const [signal, ...rest] = signals;
  assert.deepEqual(rest, []);
  assert.equal(signal.type, 'failure');
  assert.match(signal.message, /^No API key found for openai-codex/);
  assert.equal(signal.message.includes('abc-123'), false, 'the bearer token is redacted');
  assert.equal(signal.message.includes('Bearer abc'), false, 'the bearer token is redacted');
  assert.equal(signal.message.includes(home), false, 'the home directory is shown as ~');
  assert.match(signal.message, /~\/\.pi\/agent\/auth\.json/);
  runner.write(proc, 'again');
  const long = runner.translate({
    type: 'response', command: 'prompt', id: writes[1].id, success: false, error: 'x'.repeat(400),
  }).filter(signal => signal.type !== 'flow');
  assert.equal(long[0].type, 'failure');
  assert.ok(long[0].message.length <= 220, long[0].message.length);
  // Acceptance confirms receipt, not completion; unknown or missing ids settle nothing.
  runner.write(proc, 'third');
  const settled = response => runner.translate(response).filter(signal => signal.type !== 'flow');
  assert.deepEqual(settled({ type: 'response', command: 'prompt', id: writes[2].id, success: true }), [{ type: 'prompt:accepted' }]);
  assert.deepEqual(settled({ type: 'response', command: 'prompt', success: false, error: 'no' }), []);
  assert.deepEqual(settled({ type: 'response', command: 'prompt', id: 'unrelated', success: false, error: 'no' }), []);
});

test('a plain interjection pi rejects leaves the running turn alone', () => {
  const runner = piRunner();
  const writes = [];
  const proc = { stdin: { writable: true, write: value => writes.push(JSON.parse(value)) } };
  runner.write(proc, 'first');
  const turnId = writes[0].id;
  const messageStart = text => runner.translate({ type: 'message_start', message: { role: 'user', content: text } });
  assert.deepEqual(messageStart('first'), []);
  runner.interject(proc, 'second', [], { source: 'dm', caller: 'dm' });
  assert.equal(typeof writes[1].id, 'string');
  assert.notEqual(writes[1].id, turnId);
  const settled = response => runner.translate(response).filter(signal => signal.type !== 'flow');
  const reason = 'Cannot submit a prompt while compaction is in progress. Wait for compaction to finish.';
  assert.deepEqual(settled({
    type: 'response', command: 'prompt', id: writes[1].id, success: false, error: reason,
  }), [{ type: 'interjection:undelivered', text: 'second', reason }], 'a rejection of the steer is not the turn failing');
  assert.equal(runner.interject(proc, 'third'), null);
  assert.deepEqual(settled({ type: 'response', command: 'prompt', id: writes[2].id, success: true }), []);
  assert.deepEqual(messageStart('third'), [{ type: 'interjection:delivered', text: 'third' }]);
  assert.deepEqual(settled({
    type: 'response', command: 'prompt', id: turnId, success: true,
  }), [{ type: 'prompt:accepted' }], 'receipt confirms the prompt but the turn itself is still running');
  const failed = settled({
    type: 'response', command: 'prompt', id: turnId, success: false, error: 'No API key found.',
  });
  assert.equal(failed[0].type, 'failure', 'the turn own prompt still fails the turn');
});

test('Pi loads the auto-compact adapter for the stored switch and lets the extension check capacity', () => {
  const AUTO_COMPACT_EXTENSION = path.resolve(__dirname, '../kit/pi/autoCompact.js');
  const args = (provider, model, autoCompact) => {
    const runner = piRunner({ provider, model });
    if (autoCompact !== undefined) runner.cfg.autoCompact = autoCompact;
    return runner.buildSpawnArgs(null).args;
  };
  for (const [provider, model] of [
    ['kimi-coding', 'kimi-for-coding'], ['kimi-coding', 'k3'], ['deepseek', 'deepseek-flash'],
    ['kimi-coding', 'k3-256k'], ['openai-codex', 'gpt-5.5'], ['unknown', 'unknown'],
  ]) {
    const off = args(provider, model, false);
    const on = args(provider, model, true);
    assert.deepEqual(args(provider, model), off);
    assert.equal(off.includes(AUTO_COMPACT_EXTENSION), false);
    const at = on.indexOf(AUTO_COMPACT_EXTENSION);
    assert.equal(on[at - 1], '-e');
    assert.deepEqual([...on.slice(0, at - 1), ...on.slice(at + 1)], off);
    assert.equal(on.some(arg => /auto.?compact/i.test(arg) && arg !== AUTO_COMPACT_EXTENSION), false);
  }
  assert.ok(fs.statSync(AUTO_COMPACT_EXTENSION).isFile());
});

test('Pi loads agent-written compaction by default but not beside Codex remote compaction', () => {
  const plain = piRunner().buildSpawnArgs(null).args;
  const at = plain.indexOf(SELF_COMPACTION_EXTENSION);
  assert.equal(plain[at - 1], '-e');
  assert.equal(plain[at + 1], '--mousecrew-self-compaction');
  assert.deepEqual(JSON.parse(plain[at + 2]), JSON.parse(selfCompactionArgs()[3]));

  const opening = '/tmp/opening-handoff.md';
  const withOpening = piRunner().buildSpawnArgs(null, null, APPROVAL_POLICY, undefined, opening).args;
  const openingAt = withOpening.indexOf(SELF_COMPACTION_EXTENSION);
  assert.equal(JSON.parse(withOpening[openingAt + 2]).openingHandoffFile, opening);

  const remote = piRunner({ extensions: [REMOTE_COMPACTION_EXTENSION] }).buildSpawnArgs(null).args;
  assert.equal(remote.includes(SELF_COMPACTION_EXTENSION), false);
  assert.equal(remote.filter(argument => argument === REMOTE_COMPACTION_EXTENSION).length, 1);
});

test('Pi picks the agent-written compaction by window mode and leaves the work arguments untouched', () => {
  const compactArgs = kind => {
    const runner = piRunner();
    runner.cfg.compactKind = kind;
    const args = runner.buildSpawnArgs(null).args;
    const at = args.indexOf(SELF_COMPACTION_EXTENSION);
    return { args, payload: JSON.parse(args[at + 2]) };
  };
  const work = compactArgs('work');
  assert.deepEqual(work.args, piRunner().buildSpawnArgs(null).args);
  assert.deepEqual(work.payload, JSON.parse(selfCompactionArgs()[3]));
  assert.equal(Object.hasOwn(work.payload, 'detailsPath'), false);
  assert.equal(Object.hasOwn(work.payload, 'requireDetails'), false);

  const companion = compactArgs('companion').payload;
  assert.equal(companion.skillPath, path.join(SEAT, 'skills', 'mousecrew-compact-companion', 'SKILL.md'));
  assert.equal(companion.requireDetails, false);
  assert.equal(Object.hasOwn(companion, 'detailsPath'), false);

  const mixed = compactArgs('work-companion').payload;
  assert.equal(mixed.skillPath, path.join(SEAT, 'skills', 'mousecrew-compact-companion', 'SKILL.md'));
  assert.equal(mixed.detailsPath, path.join(SEAT, 'compact-details-work-companion.md'));
  assert.equal(Object.hasOwn(mixed, 'requireDetails'), false);
});

test('Pi always mounts the quota extension, deduping by how pi resolves the window list', () => {
  const plain = piRunner().buildSpawnArgs(null).args;
  assert.equal(plain.filter(argument => argument === QUOTA_EXTENSION).length, 1);
  assert.equal(plain[plain.indexOf(QUOTA_EXTENSION) - 1], '-e');

  const absolute = piRunner({ extensions: [QUOTA_EXTENSION] }).buildSpawnArgs(null).args;
  assert.equal(absolute.filter(argument => argument === QUOTA_EXTENSION).length, 1);

  // 后台 cwd ≠ 窗口 cwd：窗口列表里是「从窗口目录看指向内置」的相对路径，
  // 后台 cwd 认不出来，但 pi 加载时认得 ⇒ 内置照样只挂一遍（窗口那串原样带上，固定挂载跳过）
  const relativeToBuiltin = path.relative(PI_MCP_DIR, QUOTA_EXTENSION);
  const relativeListed = piRunner({ extensions: [relativeToBuiltin] }).buildSpawnArgs(null).args;
  assert.equal(relativeListed.filter(argument => argument === relativeToBuiltin).length, 1);
  assert.equal(relativeListed.filter(argument => argument === QUOTA_EXTENSION).length, 0);

  // 窗口列表里是同名的相对路径但（从窗口目录看）指窗口自己的文件 ⇒ 固定挂载不能省：内置一遍、窗口那串也带上
  const ownFile = piRunner({ extensions: ['kit/pi/quota.js'] }).buildSpawnArgs(null).args;
  assert.equal(ownFile.filter(argument => argument === QUOTA_EXTENSION).length, 1);
  assert.equal(ownFile.filter(argument => argument === 'kit/pi/quota.js').length, 1);

  // 窗口列表里是 ~ 路径：pi 用它自己的 HOME 展开 ⇒ 指向内置时还是一遍
  const tilde = piRunner({ extensions: ['~/quota.js'], env: { HOME: path.dirname(QUOTA_EXTENSION) } }).buildSpawnArgs(null).args;
  assert.equal(tilde.filter(argument => argument === '~/quota.js').length, 1);
  assert.equal(tilde.filter(argument => argument === QUOTA_EXTENSION).length, 0);
});

test('launch extras reach both runners as argv and Pi effort uses thinking', () => {
  const extras = ['--label', 'two words', '$(literal)'];
  assert.deepEqual(runner({ extraArgs: extras }).buildSpawnArgs().args.slice(-3), extras);
  const cfg = normalizeAgent({ id: 'extra-pi', runner: 'pi', workDir: PI_MCP_DIR, effort: 'xhigh', permissions: 'never', extraArgs: '--label "two words"', pi: { provider: 'openai-codex', model: 'model', command: ['pi'], args: ['--legacy'], extensions: [] } });
  const args = new PiRunner(cfg).buildSpawnArgs().args;
  assert.deepEqual(args.slice(-5), ['--legacy', '--thinking', 'xhigh', '--label', 'two words']);
  assert.equal(args.includes('--yolo'), false);
});

test('Pi strips citation markers from a single delta', () => {
  const runner = piRunner();
  runner.translate({ type: 'agent_start' });
  assert.deepEqual(runner.translate({
    type: 'message_update',
    assistantMessageEvent: { type: 'text_delta', delta: '看这里\uE200cite\uE202turn1view0\uE201就好' },
  }), [{ type: 'delta', text: '看这里就好', activity: true }]);
});

test('Pi strips citation markers split across deltas', () => {
  const runner = piRunner();
  runner.translate({ type: 'agent_start' });
  const pieces = ['前\uE200ci', 'te\uE202turn1vi', 'ew0\uE201后'];
  const emitted = pieces.map((delta) => runner.translate({
    type: 'message_update',
    assistantMessageEvent: { type: 'text_delta', delta },
  }));
  assert.deepEqual(emitted[0], [{ type: 'delta', text: '前', activity: true }]);
  assert.deepEqual(emitted[1], []);
  assert.deepEqual(emitted[2], [{ type: 'delta', text: '后', activity: true }]);
  assert.equal(emitted.map((signals) => signals.map((signal) => signal.text || '').join('')).join(''), '前后');
});

test('Pi strips a citation marker split inside the cite token and before the closer', () => {
  const runner = piRunner();
  runner.translate({ type: 'agent_start' });
  const pieces = ['a\uE200', 'cit', 'e\uE202turn0search3', '\uE201', 'b'];
  const emitted = pieces.map((delta) => runner.translate({
    type: 'message_update',
    assistantMessageEvent: { type: 'text_delta', delta },
  }).map((signal) => signal.text || '').join('')).join('');
  assert.equal(emitted, 'ab');
});

test('Pi strips three citation markers in one message', () => {
  const runner = piRunner();
  runner.translate({ type: 'agent_start' });
  assert.deepEqual(runner.translate({
    type: 'message_update',
    assistantMessageEvent: { type: 'text_delta', delta: '甲\uE200cite\uE202turn1view2\uE201乙\uE200cite\uE202turn1view0\uE202turn1view1\uE201丙\uE200cite\uE202turn1view0\uE201丁' },
  }), [{ type: 'delta', text: '甲乙丙丁', activity: true }]);
});

test('Pi message_end full text matches the cleaned real-time stream', () => {
  const runner = piRunner();
  runner.translate({ type: 'agent_start' });
  const full = '头部\uE200cite\uE202turn0search0\uE201中部\uE200cite\uE202turn0search3\uE202turn0search1\uE201尾部';
  const streamed = ['头部\uE200cite', '\uE202turn0search0\uE201中', '部\uE200cite\uE202turn0search3\uE202turn0search1\uE201', '尾部']
    .map((delta) => runner.translate({
      type: 'message_update',
      assistantMessageEvent: { type: 'text_delta', delta },
    }).map((signal) => signal.text || '').join('')).join('');
  runner.translate({
    type: 'message_end',
    message: { role: 'assistant', content: [{ type: 'text', text: full }], usage: {} },
  });
  const settled = runner.translate({ type: 'agent_settled' });
  const done = settled.find((signal) => signal.type === 'done');
  assert.equal(streamed, '头部中部尾部');
  assert.equal(done.text, '头部中部尾部');
  assert.equal(streamed, done.text);
});

test('Pi releases held text minus the codepoints at the message boundary', (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: 100_000 });
  const runner = piRunner();
  runner.translate({ type: 'agent_start' });
  assert.deepEqual(runner.translate({
    type: 'message_update',
    assistantMessageEvent: { type: 'text_delta', delta: '前面\uE200cite\uE202turn9view9 没收尾' },
  }), [{ type: 'delta', text: '前面', activity: true }]);
  assert.deepEqual(runner.translate({
    type: 'message_end',
    message: { role: 'assistant', content: [{ type: 'text', text: '前面\uE200cite\uE202turn9view9 没收尾' }], usage: {} },
  }), [
    { type: 'delta', text: 'citeturn9view9 没收尾', activity: true },
    { type: 'text:end', content: '前面citeturn9view9 没收尾' },
    { ...USAGE_EMPTY, stepMs: 0 },
    { type: 'context:refresh' },
  ]);
  const settled = runner.translate({ type: 'agent_settled' });
  const done = settled.find((signal) => signal.type === 'done');
  assert.equal(done.text, '前面citeturn9view9 没收尾');
  assert.equal(settled.filter((signal) => signal.type === 'delta').length, 0);
});

test('Pi keeps inner text of non-cite markers, dropping only the codepoints', () => {
  const runner = piRunner();
  runner.translate({ type: 'agent_start' });
  const delta = '前\uE200entity\uE202["people","某人"]\uE201后';
  assert.deepEqual(runner.translate({
    type: 'message_update',
    assistantMessageEvent: { type: 'text_delta', delta },
  }), [{ type: 'delta', text: '前entity["people","某人"]后', activity: true }]);
  runner.translate({
    type: 'message_end',
    message: { role: 'assistant', content: [{ type: 'text', text: delta }], usage: {} },
  });
  const done = runner.translate({ type: 'agent_settled' }).find((signal) => signal.type === 'done');
  assert.equal(done.text, '前entity["people","某人"]后');
});

test('Pi drops an empty cite segment whole', () => {
  const runner = piRunner();
  runner.translate({ type: 'agent_start' });
  assert.deepEqual(runner.translate({
    type: 'message_update',
    assistantMessageEvent: { type: 'text_delta', delta: '甲\uE200cite\uE201乙' },
  }), [{ type: 'delta', text: '甲乙', activity: true }]);
});

test('Pi never lets a lone opener swallow text up to a distant closer', () => {
  const runner = piRunner();
  runner.translate({ type: 'agent_start' });
  assert.deepEqual(runner.translate({
    type: 'message_update',
    assistantMessageEvent: { type: 'text_delta', delta: '甲\uE200乙乙乙\uE200cite\uE202turn0search0\uE201丙' },
  }), [{ type: 'delta', text: '甲乙乙乙丙', activity: true }]);
});

test('Pi never lets an unclosed cite borrow the closer of a later marker', (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: 110_000 });
  const runner = piRunner();
  runner.translate({ type: 'agent_start' });
  const delta = '前\uE200cite\uE202未闭合正文\uE200cite\uE202turn0search0\uE201尾';
  assert.deepEqual(runner.translate({
    type: 'message_update',
    assistantMessageEvent: { type: 'text_delta', delta },
  }), [{ type: 'delta', text: '前cite未闭合正文尾', activity: true }]);
  assert.deepEqual(runner.translate({
    type: 'message_end',
    message: { role: 'assistant', content: [{ type: 'text', text: delta }], usage: {} },
  }), [{ type: 'text:end', content: '前cite未闭合正文尾' }, { ...USAGE_EMPTY, stepMs: 0 }, { type: 'context:refresh' }]);
  const done = runner.translate({ type: 'agent_settled' }).find((signal) => signal.type === 'done');
  assert.equal(done.text, '前cite未闭合正文尾');
});

test('Pi keeps the unclosed-cite boundary stable across split deltas', () => {
  const runner = piRunner();
  runner.translate({ type: 'agent_start' });
  const parts = ['前\uE200cite\uE202未', '闭合正文\uE200ci', 'te\uE202turn0search0\uE201尾'];
  const full = parts.join('');
  const live = [];
  for (const delta of parts) {
    live.push(...runner.translate({
      type: 'message_update',
      assistantMessageEvent: { type: 'text_delta', delta },
    }).map((signal) => signal.text || ''));
  }
  live.push(...runner.translate({
    type: 'message_end',
    message: { role: 'assistant', content: [{ type: 'text', text: full }], usage: {} },
  }).map((signal) => signal.text || ''));
  const done = runner.translate({ type: 'agent_settled' }).find((signal) => signal.type === 'done');
  assert.equal(live.join(''), '前cite未闭合正文尾');
  assert.equal(done.text, '前cite未闭合正文尾');
});

test('Pi does not pair citation state across assistant messages', () => {
  const runner = piRunner();
  runner.translate({ type: 'agent_start' });
  const one = '前\uE200cite\uE202未闭合正文';
  const two = '下一条正文\uE201尾';
  const streamed = [];
  streamed.push(...runner.translate({ type: 'message_update', assistantMessageEvent: { type: 'text_delta', delta: one } }));
  streamed.push(...runner.translate({
    type: 'message_end',
    message: { role: 'assistant', content: [{ type: 'text', text: one }], usage: {} },
  }));
  streamed.push(...runner.translate({ type: 'message_update', assistantMessageEvent: { type: 'text_delta', delta: two } }));
  streamed.push(...runner.translate({
    type: 'message_end',
    message: { role: 'assistant', content: [{ type: 'text', text: two }], usage: {} },
  }));
  const settled = runner.translate({ type: 'agent_settled' });
  const done = settled.find((signal) => signal.type === 'done');
  const live = streamed.map((signal) => signal.text || '').join('');
  assert.equal(done.text, '前cite未闭合正文下一条正文尾');
  assert.equal(live, done.text);
});

test('Pi drops unpaired citation codepoints and leaves other private-use glyphs alone', () => {
  const runner = piRunner();
  runner.translate({ type: 'agent_start' });
  assert.deepEqual(runner.translate({
    type: 'message_update',
    assistantMessageEvent: { type: 'text_delta', delta: '单\uE201个\uE202码，电源线\uE0B0🐾中文\n保留' },
  }), [{ type: 'delta', text: '单个码，电源线\uE0B0🐾中文\n保留', activity: true }]);
});

test('Pi fails the assertions if either text exit skips the citation rule', () => {
  const source = require('node:fs').readFileSync(
    require('node:path').resolve(__dirname, '../src/lib/runners/pi.js'), 'utf8');
  const deltaSite = source.indexOf("update.type === 'text_delta'");
  const endSite = source.indexOf("event.type === 'message_end'");
  assert.notEqual(deltaSite, -1);
  assert.notEqual(endSite, -1);
  assert.ok(source.indexOf('citationFilter.push', deltaSite) !== -1);
  assert.ok(source.indexOf('CitationMarkerFilter.strip', endSite) !== -1);
});

// ---------- every event yields a line, unknown ones a gray one ----------

test('Claude draws a raw row for an invented event type, a known-type unknown subtype, and unknown blocks', () => {
  const r = runner();
  assert.equal(r.translate({ type: 'zz_probe_7f3a9c', message: 'probe text' })[0].kind, 'raw');
  assert.match(r.translate({ type: 'zz_probe_7f3a9c', message: 'probe text' })[0].text, /zz_probe_7f3a9c/);
  // session side-signals must not swallow the unknown event (B2)
  const withSession = r.translate({ type: 'zz_probe_sid', session_id: 's-1', detail: 'x' });
  assert.ok(withSession.some((s) => s.kind === 'raw'), 'unknown event with session_id still draws');
  const sub = r.translate({ type: 'system', subtype: 'zz_probe_subtype', status: 'idling' });
  assert.equal(sub[0].kind, 'raw');
  assert.match(sub[0].text, /system\/zz_probe_subtype/);
  // a known event shape producing nothing parseable still surfaces
  const evt = r.translate({ type: 'assistant', message: { role: 'assistant',
    content: [{ type: 'zz_probe_block', payload: 'x' }] } });
  assert.equal(evt[0].kind, 'raw');
  assert.match(evt[0].text, /block:zz_probe_block/);
  // B1: an unknown assistant block carrying token/api_key scrubs both while
  // the visible payload still shows
  const secretBlock = r.translate({ type: 'assistant', message: { role: 'assistant',
    content: [{ type: 'zz_probe_secret_block',
      token: 'FAKE_TOKEN_SENTINEL', api_key: 'FAKE_KEY_SENTINEL', payload: 'visible' }] } });
  const secretRow = secretBlock.find((s) => s.kind === 'raw');
  assert.ok(secretRow);
  assert.ok(!secretRow.text.includes('FAKE_TOKEN_SENTINEL'));
  assert.ok(!secretRow.text.includes('FAKE_KEY_SENTINEL'));
  assert.match(secretRow.text, /visible/);
  // B1: same guarantee through the user-message entry, nested inside an array
  const userBlock = r.translate({ type: 'user', message: { role: 'user',
    content: [{ type: 'zz_probe_user_block',
      nested: { token: 'FAKE_NESTED_SENTINEL' }, api_key: 'FAKE_UKEY_SENTINEL', detail: 'show me' }] } });
  const userRow = userBlock.find((s) => s.kind === 'raw');
  assert.ok(userRow);
  assert.match(userRow.text, /block:zz_probe_user_block/);
  assert.ok(!userRow.text.includes('FAKE_NESTED_SENTINEL'));
  assert.ok(!userRow.text.includes('FAKE_UKEY_SENTINEL'));
  assert.match(userRow.text, /show me/);
  // a known envelope carrying an unknown inner block still draws (B2)
  const inner = r.translate({ type: 'stream_event', session_id: 's-1',
    event: { type: 'content_block_start', content_block: { type: 'zz_probe_inner' } } });
  assert.ok(inner.some((s) => s.kind === 'raw'));
  const innerDelta = r.translate({ type: 'stream_event', session_id: 's-1',
    event: { type: 'content_block_delta', delta: { type: 'zz_probe_delta', delta: 'x' } } });
  assert.ok(innerDelta.some((s) => s.kind === 'raw'));
});

test('Claude keeps know-silent events silent and scrubs secrets from raw rows', () => {
  const r = runner();
  assert.deepEqual(r.translate({ type: 'system', subtype: 'thinking_tokens', estimated_tokens: 9 }), []);
  // C-001: status/requesting is silent; a never-seen status value still draws
  assert.deepEqual(r.translate({ type: 'system', subtype: 'status', status: 'requesting' }), []);
  assert.equal(r.translate({ type: 'system', subtype: 'status', status: 'zz_probe_state' })[0].kind, 'raw');
  assert.deepEqual(r.translate({ type: 'control_response', response: { subtype: 'success' } }), []);
  assert.equal(r.translate({ type: 'control_response', response: { subtype: 'error', error: 'bad' } })[0].kind, 'raw');
  const raw = r.translate({ type: 'zz_probe_secret',
    authorization: 'Bearer sk-live-value', token: 'abc123', note: 'visible' })[0];
  assert.equal(raw.kind, 'raw');
  assert.match(raw.text, /visible/);
  assert.ok(!raw.text.includes('sk-live-value') && !raw.text.includes('abc123'),
    'secret-looking field values never reach the line');
  const long = r.translate({ type: 'zz_probe_long', text: 'x'.repeat(600) })[0];
  assert.match(long.text, /…截断 \d+ 字$/);
  // B3: a prose-keyed non-string field stays in the JSON shape instead of
  // vanishing when no string wins the prose pick
  const [objErr] = r.translate({ type: 'zz_probe_err', error: { code: 503, retryable: true } });
  assert.match(objErr.text, /503/);
  // B3: non-BMP characters count by code points, not UTF-16 units
  const emoji = '🙂'.repeat(600);
  const [e] = r.translate({ type: 'zz_probe_emoji', text: emoji });
  assert.match(e.text, /…截断 \d+ 字$/);
  const prefix = e.text.slice(0, e.text.indexOf('…截断'));
  assert.ok(!prefix.includes('\uFFFD'), 'no broken surrogate halves');
  // the reported count is the real dropped code points
  const dropped = Number((e.text.match(/…截断 (\d+) 字$/) || [])[1]);
  const body = Array.from(e.text.replace(/…截断 \d+ 字$/, ''));
  assert.equal(body.length - 'zz_probe_emoji · '.length + dropped, 600);
  // B5: raw row ids are per-event UUIDs — a rebuilt runner can never reissue
  // an id a persisted history row already owns, so old rows survive App
  // reopen instead of being overwritten by an unrelated new event
  const first = r.translate({ type: 'zz_probe_first' })[0].id;
  const rebuilt = runner().translate({ type: 'zz_probe_second' })[0].id;
  assert.match(first, /^raw-[0-9a-f-]{36}$/);
  assert.notEqual(first, rebuilt);
});

test('Pi draws a raw row for an invented event type and a known-type unknown subtype', () => {
  const r = piRunner();
  assert.equal(r.translate({ type: 'zz_probe_b21f07', message: 'probe text' })[0].kind, 'raw');
  assert.match(r.translate({ type: 'zz_probe_b21f07', message: 'probe text' })[0].text, /zz_probe_b21f07/);
  const upd = r.translate({ type: 'message_update', usage: {},
    assistantMessageEvent: { type: 'zz_probe_delta', delta: 'd' } });
  assert.equal(upd[0].kind, 'raw');
  // look-alike prefixes must not match the known set (B2)
  assert.equal(r.translate({ type: 'message_update', usage: {},
    assistantMessageEvent: { type: 'text_delta_zz_probe', delta: 'd' } })[0].kind, 'raw');
  assert.equal(r.translate({ type: 'message_update', usage: {},
    assistantMessageEvent: { type: 'toolcall_checkpoint', partial: {} } })[0].kind, 'raw');
  // an unknown block inside a known assistant message gets its own row (B2)
  const blocks = r.translate({ type: 'message_end', message: { role: 'assistant',
    stopReason: 'stop', usage: {},
    content: [{ type: 'text', text: 'hello' }, { type: 'zz_probe_block', token: 'sk-pi' }] } });
  const blockRow = blocks.find((s) => s.kind === 'raw');
  assert.ok(blockRow, 'unknown assistant block inside message_end draws a raw row');
  assert.match(blockRow.text, /block:zz_probe_block/);
  assert.ok(!blockRow.text.includes('sk-pi'), 'block token must not appear');
});

test('Pi keeps know-silent events silent and scrubs secrets from raw rows', () => {
  const r = piRunner();
  assert.deepEqual(r.translate({ type: 'entry_appended', entry: {} }), []);
  assert.deepEqual(r.translate({ type: 'bash_execution_update', id: 'b1', delta: 'x' }), []);
  assert.equal(r.translate({ type: 'user_bash', message: 'ls' })[0].kind, 'raw');
  assert.deepEqual(r.translate({ type: 'response', command: 'zz_probe_cmd', success: true }), []);
  assert.equal(r.translate({ type: 'response', command: 'zz_probe_cmd', success: false,
    error: 'nope' })[0].kind, 'raw');
  const raw = r.translate({ type: 'zz_probe_secret', api_key: 'sk-live', note: 'visible' })[0];
  assert.match(raw.text, /visible/);
  assert.ok(!raw.text.includes('sk-live'), 'secret-looking field values never reach the line');
});

test('Pi times a call from its first content block to message_end (thinking first)', t => {
  t.mock.timers.enable({ apis: ['Date'], now: 10_000 });
  const r = piRunner();
  r.translate({ type: 'agent_start' });
  r.translate({ type: 'message_update', assistantMessageEvent: { type: 'start' } });
  t.mock.timers.tick(800); // 'start' is the stream opening, not output — the clock is not running
  r.translate({
    type: 'message_update', assistantMessageEvent: { type: 'thinking_start', contentIndex: 0 },
  });
  t.mock.timers.tick(2500);
  const ended = r.translate({
    type: 'message_end',
    message: { role: 'assistant', content: [{ type: 'thinking', thinking: 'hmm' }], usage: { output: 20 } },
  });
  assert.equal(ended.find(signal => signal.type === 'usage').stepMs, 2500);
});

test('Pi times a call whose first content is text (text first)', t => {
  t.mock.timers.enable({ apis: ['Date'], now: 20_000 });
  const r = piRunner();
  r.translate({ type: 'message_update', assistantMessageEvent: { type: 'text_start' } });
  t.mock.timers.tick(1200);
  const ended = r.translate({
    type: 'message_end',
    message: { role: 'assistant', content: [{ type: 'text', text: 'hi' }], usage: { output: 5 } },
  });
  assert.equal(ended.find(signal => signal.type === 'usage').stepMs, 1200);
});

test('Pi times a call whose only content is a tool call', t => {
  t.mock.timers.enable({ apis: ['Date'], now: 30_000 });
  const r = piRunner();
  r.translate({ type: 'message_update', assistantMessageEvent: { type: 'toolcall_start', contentIndex: 0 } });
  t.mock.timers.tick(600);
  r.translate({ type: 'message_update', assistantMessageEvent: { type: 'toolcall_delta', contentIndex: 0, delta: '{}' } });
  t.mock.timers.tick(900);
  const ended = r.translate({
    type: 'message_end',
    message: {
      role: 'assistant', content: [{ type: 'toolCall', id: 't1', name: 'read', arguments: {} }],
      usage: { output: 8 },
    },
  });
  assert.equal(ended.find(signal => signal.type === 'usage').stepMs, 1500);
});

test('Pi reports no step time when the call never emitted a content block', () => {
  const r = piRunner();
  r.translate({ type: 'message_update', assistantMessageEvent: { type: 'start' } });
  const ended = r.translate({
    type: 'message_end',
    message: { role: 'assistant', content: [], usage: { output: 5 } },
  });
  assert.equal(ended.find(signal => signal.type === 'usage').stepMs, null);
});

test('Claude times a call from its first content block (thinking first)', t => {
  t.mock.timers.enable({ apis: ['Date'], now: 40_000 });
  const claude = runner();
  claude.translate({
    type: 'stream_event',
    event: { type: 'message_start', message: { model: 'claude-opus-4-1', usage: {} } },
  });
  t.mock.timers.tick(700); // message_start opened the response; no output yet
  claude.translate({
    type: 'stream_event',
    event: { type: 'content_block_start', index: 0, content_block: { type: 'thinking' } },
  });
  t.mock.timers.tick(2400);
  const stopped = claude.translate({ type: 'stream_event', event: { type: 'message_stop' } });
  assert.equal(stopped.find(signal => signal.type === 'usage').stepMs, 2400);
});

test('Claude times a call whose first content is text, and one whose only block is a tool call', t => {
  t.mock.timers.enable({ apis: ['Date'], now: 50_000 });
  const claude = runner();
  claude.translate({
    type: 'stream_event',
    event: { type: 'message_start', message: { model: 'm', usage: {} } },
  });
  claude.translate({
    type: 'stream_event',
    event: { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'a' } },
  });
  t.mock.timers.tick(1000);
  const first = claude.translate({ type: 'stream_event', event: { type: 'message_stop' } });
  assert.equal(first.find(signal => signal.type === 'usage').stepMs, 1000);

  claude.translate({
    type: 'stream_event',
    event: { type: 'message_start', message: { model: 'm', usage: {} } },
  });
  t.mock.timers.tick(300);
  claude.translate({
    type: 'stream_event',
    event: { type: 'content_block_start', index: 0, content_block: { type: 'tool_use', name: 'Read' } },
  });
  t.mock.timers.tick(800);
  const second = claude.translate({ type: 'stream_event', event: { type: 'message_stop' } });
  assert.equal(second.find(signal => signal.type === 'usage').stepMs, 800);
});

test('Claude never times subagent calls, and they do not mark the main call either', t => {
  t.mock.timers.enable({ apis: ['Date'], now: 60_000 });
  const claude = runner();
  // A subagent stream produces no usage row — its content blocks don't count.
  claude.translate({
    type: 'stream_event', parent_tool_use_id: 'tool_1',
    event: { type: 'content_block_start', index: 0, content_block: { type: 'text' } },
  });
  t.mock.timers.tick(500);
  claude.translate({ type: 'stream_event', parent_tool_use_id: 'tool_1', event: { type: 'message_stop' } });
  // The main call starts fresh — its first block is what counts.
  claude.translate({
    type: 'stream_event',
    event: { type: 'message_start', message: { model: 'm', usage: {} } },
  });
  t.mock.timers.tick(700);
  claude.translate({
    type: 'stream_event',
    event: { type: 'content_block_start', index: 0, content_block: { type: 'text' } },
  });
  t.mock.timers.tick(900);
  const stopped = claude.translate({ type: 'stream_event', event: { type: 'message_stop' } });
  assert.equal(stopped.find(signal => signal.type === 'usage').stepMs, 900);
});

test('Claude ends a cut-off call at the next message_start, timing what streamed', t => {
  t.mock.timers.enable({ apis: ['Date'], now: 70_000 });
  const claude = runner();
  claude.translate({
    type: 'stream_event',
    event: { type: 'message_start', message: { model: 'm', usage: { output_tokens: 3 } } },
  });
  claude.translate({
    type: 'stream_event',
    event: { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'cut' } },
  });
  t.mock.timers.tick(1500);
  // No message_stop — the next call's message_start settles this call's row.
  const flushed = claude.translate({
    type: 'stream_event',
    event: { type: 'message_start', message: { model: 'm', usage: { output_tokens: 1 } } },
  });
  assert.equal(flushed.find(signal => signal.type === 'usage').stepMs, 1500);
  // The new call times its own start; a contentless stop reports null.
  const stopped = claude.translate({ type: 'stream_event', event: { type: 'message_stop' } });
  assert.equal(stopped.find(signal => signal.type === 'usage').stepMs, null);
});

for (const kind of ['pi', 'claude']) test(`${kind} only marks a final truncated assistant and resets for the next turn`, () => {
  const value = kind === 'pi' ? piRunner() : runner();
  const assistant = truncated => value.translate(kind === 'pi' ? {
    type: 'message_end', message: { role: 'assistant', content: [], usage: {}, stopReason: truncated ? 'length' : 'stop' },
  } : { type: 'assistant', message: { content: [], stop_reason: truncated ? 'max_tokens' : 'end_turn' } });
  const finish = () => value.translate(kind === 'pi' ? { type: 'agent_settled' } : { type: 'result', result: 'partial' }).find(signal => signal.type === 'done');
  assistant(true);
  assert.equal(finish().truncated, true);
  assert.equal(Object.hasOwn(finish(), 'truncated'), false);
  assistant(true);
  assistant(false);
  assert.equal(Object.hasOwn(finish(), 'truncated'), false);
  assistant(true);
  value.write({ stdin: { writable: true, write() {} } }, 'new turn');
  assert.equal(Object.hasOwn(finish(), 'truncated'), false);
  assistant(true);
  const failed = value.translate(kind === 'pi' ? { type: 'message_end', message: {
    role: 'assistant', content: [], stopReason: 'error', errorMessage: 'fixture-error',
  } } : { type: 'result', is_error: true, result: 'fixture-error' });
  const failure = kind === 'pi' ? value.translate({ type: 'agent_settled' }).find(signal => signal.type === 'failure') : failed.find(signal => signal.type === 'failure');
  assert.equal(failure.message, 'fixture-error');
  assert.equal(Object.hasOwn(failure, 'truncated'), false);
});

test('Claude only marks the final assistant refusal, including API error assistants, and resets each turn', () => {
  const value = runner();
  const assistant = (stop_reason, is_api_error_message = false) => value.translate({
    type: 'assistant', is_api_error_message, message: { content: [], stop_reason },
  });
  const finish = () => value.translate({ type: 'result', result: 'fixture refusal' }).find(signal => signal.type === 'done');
  assistant('refusal'); assert.equal(finish().refused, true);
  assert.equal(Object.hasOwn(finish(), 'refused'), false);
  assistant('refusal', true); assert.equal(finish().refused, true);
  assistant('refusal'); assistant('end_turn'); assert.equal(Object.hasOwn(finish(), 'refused'), false);
  assistant('refusal'); value.write({ stdin: { writable: true, write() {} } }, 'next');
  assert.equal(Object.hasOwn(finish(), 'refused'), false);
  assistant('refusal');
  const failed = value.translate({ type: 'result', is_error: true, result: 'fixture legal/aup error' }).find(signal => signal.type === 'failure');
  assert.equal(failed.message, 'fixture legal/aup error'); assert.equal(Object.hasOwn(failed, 'refused'), false);
});

test('Pi approval extension marks a wash-dir recall for the host and still asks everyone else', async (t) => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'mousecrew-wash-pi-recall-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const dirs = washDirectories(root, 'test-pi');
  for (const directory of [dirs.handoff, dirs.compact]) fs.mkdirSync(directory, { recursive: true });
  const policy = { safeTools: [], mcpServers: [], washDirs: dirs };
  let handler = null;
  require('../kit/pi/approval.js')({
    registerFlag() {},
    on(name, fn) { if (name === 'tool_call') handler = fn; },
    getFlag: () => JSON.stringify(policy),
    getAllTools: () => [{ name: 'bash', description: 'Run shell', sourceInfo: { source: 'builtin' } }],
  });
  const cards = [];
  const ctx = { ui: { select: async (title) => { cards.push(JSON.parse(title)); return 'Deny'; } } };
  const run = (command) => handler({ toolName: 'bash', input: { command } }, ctx);

  const denied = await run(`mousecrew-recall 写交接 ${inCommand(dirs.handoff)}`);
  assert.deepEqual(denied, { block: true, reason: 'User denied this tool call' });
  assert.equal(cards.length, 1, 'the extension always hands the request to the host');
  assert.equal(cards[0].washRecall, true, 'and marks the recall it judged allowed');
  assert.equal(cards[0].tool, 'bash');

  await run('mousecrew-recall 口令 ~/.ssh/id_rsa');
  assert.equal(cards[1].washRecall, undefined, 'a recall outside the wash dirs is unmarked');
  await run('ls');
  assert.equal(cards[2].washRecall, undefined, 'so is any other command');
});

test('the wash-recall mark only ever covers a shell command, never a write or an edit', () => {
  const washRoundAllow = require('../src/lib/runners/wash-round-allow');
  const config = { id: 'test-agent', workDir: '/tmp/wash-round', permissions: 'ask' };
  const turn = { id: 'turn', opts: { caller: 'wash', handoffSkill: '/tmp/wash-round/SKILL.md' } };
  for (const tool of ['write', 'edit', 'read', 'write_file', 'bash -c']) {
    assert.equal(washRoundAllow({ tool, washRecall: true }, turn, config), false, tool);
  }
  assert.equal(washRoundAllow({ tool: 'write', washRecall: true }, { id: 'turn', opts: { caller: 'dm' } }, config),
    false, 'and never on another round');
});

test('Pi passes the wash-recall mark through its approval signal', () => {
  const pi = piRunner();
  const signal = request => pi.translate({
    type: 'extension_ui_request', id: 'pi-approval-9', method: 'select',
    title: JSON.stringify({ type: 'mousecrew_approval', tool: 'bash', title: 'Run shell command',
      input: '{"command":"mousecrew-recall x .mousecrew/handoff"}', source: 'builtin', ...request }),
    options: ['Allow once', 'Allow for session', 'Deny'],
  })[0];
  assert.equal(signal({ washRecall: true }).washRecall, true, 'the mark survives translation');
  assert.equal(signal({}).washRecall, undefined, 'absent when the extension did not set it');
});

test('both brains’ own signals pass the one wash-round judge: Read of the skill, recall in the dirs', (t) => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'mousecrew-wash-both-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const dirs = washDirectories(root, 'test-agent');
  for (const directory of [dirs.handoff, dirs.compact]) fs.mkdirSync(directory, { recursive: true });
  const skill = path.join(root, 'SKILL.md');
  fs.writeFileSync(skill, 'the skill');
  const config = { id: 'test-agent', workDir: root, permissions: 'ask' };
  const round = (opts) => ({ id: 'turn', opts });
  const claude = runner({ workDir: root });
  const fromClaude = (tool_name, input) => claude.translate({
    type: 'control_request', request_id: 'r-1',
    request: { subtype: 'can_use_tool', tool_name, display_name: tool_name, input },
  })[0];
  const pi = piRunner();
  const fromPi = (title) => pi.translate({
    type: 'extension_ui_request', id: 'pi-1', method: 'select',
    title: JSON.stringify(title), options: ['Allow once', 'Allow for session', 'Deny'],
  })[0];
  const judge = require('../src/lib/runners/wash-round-allow');
  const wash = round({ caller: 'wash', handoffSkill: skill });
  const opening = round({ caller: 'wash' });

  const read = fromClaude('Read', { file_path: skill });
  assert.equal(judge(read, wash, config), true, 'Claude’s Read of the skill file, handoff round');
  assert.equal(judge(read, opening, config), false, 'same Read on the opening round');
  assert.equal(judge(fromClaude('Read', { file_path: path.join(root, 'x.md') }), wash, config), false,
    'Claude’s Read of something else');
  const recall = fromClaude('Bash', { command: `mousecrew-recall 口令 ${inCommand(dirs.handoff)}` });
  assert.equal(judge(recall, wash, config), true, 'Claude’s recall inside the handoff dir');
  assert.equal(judge(recall, opening, config), false, 'same recall on the opening round');
  assert.equal(judge(fromClaude('Bash', { command: 'mousecrew-recall 口令 /tmp/x' }), wash, config), false,
    'Claude’s recall outside the wash dirs');

  const piRead = fromPi({ type: 'mousecrew_approval', tool: 'read', title: 'read', input: '{}', source: 'builtin' });
  assert.equal(judge(piRead, wash, config), false, 'Pi’s read-shaped card is not the skill read');
  const piRecall = fromPi({ type: 'mousecrew_approval', tool: 'bash', title: 'bash',
    input: '{"command":"mousecrew-recall 口令 .mousecrew/handoff"}', source: 'builtin', washRecall: true });
  assert.equal(judge(piRecall, wash, config), true, 'Pi’s marked recall on the handoff round');
  assert.equal(judge(piRecall, opening, config), false, 'the same mark on the opening round');
  assert.equal(judge(fromPi({ type: 'mousecrew_approval', tool: 'bash', title: 'bash',
    input: '{"command":"rm -rf /tmp/x"}', source: 'builtin' }), wash, config), false,
    'an unmarked Pi bash call on the handoff round');
});

test('Pi carries a used self-written block and a turn_end signal', () => {
  const runner = piRunner();
  assert.deepEqual(runner.translate({ type: 'turn_end', turnIndex: 3 }), [{ type: 'turn:end' }]);
  assert.deepEqual(runner.translate({
    type: 'compaction_end', reason: 'threshold', aborted: false, willRetry: false,
    result: {
      tokensBefore: 250_000, estimatedTokensAfter: 42_000,
      details: { mousecrewSelfCompaction: { file: '/tmp/block.md', threadNames: ['线甲'] } },
    },
  })[0], {
    type: 'compaction', phase: 'end', reason: 'threshold', ok: true,
    tokensBefore: 250_000, tokensAfter: 42_000,
    compactFile: '/tmp/block.md', threadNames: ['线甲'],
  });
  // 中止的压缩不带块、pi 自己压的（没有 details）也不带。
  assert.equal(runner.translate({
    type: 'compaction_end', reason: 'threshold', aborted: true,
    result: { details: { mousecrewSelfCompaction: { file: '/tmp/block.md' } } },
  })[0].compactFile, undefined);
  assert.equal(runner.translate({
    type: 'compaction_end', reason: 'threshold', aborted: false,
    result: { tokensBefore: 1, estimatedTokensAfter: 1 },
  })[0].compactFile, undefined);
});
