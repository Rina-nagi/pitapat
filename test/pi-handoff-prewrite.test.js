const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { createFakeProcess, readSessionTailWithRepoPi } = require('./fixtures/pi-fixture');
const { spawn: spawnChild } = require('node:child_process');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const express = require('express');
const { AgentManager } = require('../src/lib/agent-manager');
const { normalizeAgent } = require('../src/config');
const { AgentRuntime } = require('../src/lib/agent-runtime');
const PiRunner = require('../src/lib/runners/pi');
const PiHandoffForkSource = require('../src/lib/pi-handoff-fork-source');
const PiHandoffPrewrite = require('../src/lib/pi-handoff-prewrite');
const approvalExtension = require('../kit/pi/approval');
const McpConfig = require('../src/lib/McpConfig');
const { ScopedTokenRegistry, createRequireToken } = require('../src/lib/require-token');
const { createCrewMcpRouter } = require('../src/routes/crew-mcp');
const { createThreadsRouter } = require('../src/routes/threads');
const { open: openStore } = require('../src/db');
const { LogBook, FILE_NAME, TEXT_LIMIT } = require('../src/lib/logbook');
const { createSideThreads } = require('../src/lib/side-threads');
const { summaryBeforeDetails } = require('../src/lib/handoff-file');
const { validate } = require('../src/lib/pi-handoff-content');
const { productsFor } = require('../src/lib/handoff-products');

const GUARD = path.resolve(__dirname, '../kit/pi/handoffPrewriteGuard.ts');
const PI_PACKAGE = path.resolve(
  __dirname, '../desktop/node_modules/@earendil-works/pi-coding-agent/dist/index.js',
);
const PREWRITE_NOTE = path.resolve(__dirname, '../kit/seat/handoff-prewrite-note.md');
const WORK_PREWRITE_NOTE = path.resolve(__dirname, '../kit/seat/handoff-prewrite-work-note.md');
const FAILURE_DIRECTORY = '.mousecrew-handoff-prewrite-failed';

function openingResult(record) { return record?.results.get(record.products[0].name); }
function privateHandoff(record) { return path.join(record.root, 'handoff.md'); }
function lastPrompt(record) { return record.proc.writes.filter(row => row.type === 'prompt').at(-1).message; }
const FIX_NOTE_HEAD = fs.readFileSync(path.resolve(__dirname, '../kit/seat/handoff-prewrite-fix-note.md'), 'utf8')
  .split('{{reason}}')[0];
function resendPrompts(proc) {
  return proc.writes.filter(row => row.type === 'prompt' && row.message.startsWith(FIX_NOTE_HEAD)).map(row => row.message);
}
async function replyTurn(proc, text, { start = true, stopReason = 'stop' } = {}) {
  if (start) proc.say({ type: 'agent_start' });
  proc.say({ type: 'message_end', message: { role: 'assistant', stopReason, content: [{ type: 'text', text }] } });
  proc.say({ type: 'agent_settled' });
  await new Promise(resolve => setImmediate(resolve));
}

function flagValue(args, name) {
  const index = args.indexOf(name);
  assert.notEqual(index, -1, `${name} is present`);
  return args[index + 1];
}

async function listen(t, app) {
  const server = http.createServer(app);
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => {
    if (server.closeAllConnections) server.closeAllConnections();
    server.close(resolve);
  }));
  return `http://127.0.0.1:${server.address().port}`;
}

async function loadHandoffGuard(cwd, crewTools = true) {
  const piModule = await import(pathToFileURL(PI_PACKAGE).href);
  const loader = new piModule.DefaultResourceLoader({
    cwd,
    agentDir: path.join(cwd, 'guard-agent'),
    settingsManager: piModule.SettingsManager.inMemory({
      packages: [], extensions: [], skills: [], prompts: [], themes: [],
    }),
    noExtensions: true,
    noSkills: true,
    noPromptTemplates: true,
    noThemes: true,
    noContextFiles: true,
    additionalExtensionPaths: [GUARD],
  });
  await loader.reload();
  const loaded = loader.getExtensions();
  assert.deepEqual(loaded.errors, []);
  assert.equal(loaded.extensions.length, 1);
  if (crewTools) loaded.runtime.flagValues.set('mousecrew-handoff-crew-tools', true);
  return loaded.extensions[0].handlers.get('tool_call')[0];
}

function writePiRows(t, rows) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mousecrew-pi-fork-rows-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const source = path.join(root, 'source.jsonl');
  const header = { type: 'session', id: 'session-a', version: 3 };
  fs.writeFileSync(source, `${[header, ...rows].map(row => JSON.stringify(row)).join('\n')}\n`);
  return { root, source };
}

function fakeProcess() {
  const proc = createFakeProcess({ input: 'json', onKill(proc, signal) {
    proc.killedWith = signal;
    proc.closeNow(143, null, setImmediate);
  } });
  proc.writes = proc.written;
  proc.on('stdin-message', row => {
    if (row.type === 'prompt') proc.say({ type: 'response', command: 'prompt', id: row.id, success: true, data: { disposition: 'started' } });
  });
  return proc;
}

function fixture(t, overrides = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), overrides.rootPrefix || 'mousecrew-pi-handoff-prewrite-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const id = overrides.id || 'pi-window';
  const workDir = path.join(root, 'work');
  const sessionDir = overrides.sessionDir
    || path.join(root, ...(overrides.sessionDirSegments || ['window-sessions']));
  const sourceFile = path.join(sessionDir, 'source.jsonl');
  const opening = path.join(root, 'opening.md');
  fs.mkdirSync(workDir, { recursive: true });
  fs.mkdirSync(sessionDir, { recursive: true });
  fs.writeFileSync(sourceFile, `${JSON.stringify({ type: 'session', id: 'session-a', version: 3 })}\n${JSON.stringify({
    type: 'message', id: 'fork-boundary', parentId: null,
    message: { role: 'user', content: 'hello' },
  })}\n`);
  fs.writeFileSync(opening, '# previous\n');
  fs.writeFileSync(path.join(workDir, 'wake.md'), 'WAKE\n');
  const foregroundWake = path.join(workDir, '.mousecrew', 'wake', id);
  fs.mkdirSync(foregroundWake, { recursive: true });
  fs.writeFileSync(path.join(foregroundWake, 'session-a.done'), 'injected\n');
  const cfg = {
    id, transport: 'local', runner: 'pi', compactKind: 'work',
    workDir, permissions: overrides.permissions || 'never', autoCompact: true,
    env: { FIXTURE_ENV: 'workspace', WORKSPACE_ENV: 'pi-prewrite-workspace' },
    wakeItems: [{ name: 'wake', mode: 'file', path: path.join(workDir, 'wake.md') }],
    crewMcp: { url: 'http://127.0.0.1:8123/mcp' },
    pi: {
      command: ['pi-fixture', 'entry.js'], provider: 'provider-a', model: 'model-a',
      sessionDir, extensions: ['/fixture/window-extension.ts'],
      args: ['--fixture-pi-arg'], env: { FIXTURE_ENV: 'kept' },
    },
    extraArgs: ['--fixture-extra-arg'],
  };
  let sessionId = 'session-a';
  let compactions = 2;
  const runtime = {
    sessionId,
    localSessionId: 'local-a',
    sessionNumber: 7,
    status: () => ({ sessionId, compactions }),
    currentSessionFile: () => sourceFile,
    currentOpeningHandoffFile: () => opening,
    listSessions: () => ({ sessions: [{
      sessionId, localSessionId: 'local-a', startedAt: '2026-10-01T01:00:00.000Z',
    }] }),
  };
  const tokens = { created: [], activated: [], revoked: [] };
  const scopedTokens = {
    create(id, options) {
      tokens.created.push({ id, options });
      return `token-${tokens.created.length}`;
    },
    activate(token) { tokens.activated.push(token); },
    revoke(token) { tokens.revoked.push(token); },
  };
  const mcpCalls = [];
  const createMcpConfig = (config, context) => ({
    pi() {
      mcpCalls.push({ config, access: context.processAccess });
      fs.mkdirSync(context.processAccess.configDirectory, { recursive: true });
      const file = path.join(context.processAccess.configDirectory, `${config.id}-pi.json`);
      fs.writeFileSync(file, '{}\n');
      const appServerNames = ['mousecrew_crew', ...(overrides.appServerNames || [])];
      return { path: file, serverNames: [...appServerNames, ...(overrides.localServerNames || [])], appServerNames };
    },
  });
  const processes = [];
  const spawns = [];
  const spawn = overrides.spawn || ((command, args, options) => {
    const proc = fakeProcess();
    processes.push(proc);
    spawns.push({ command, args, options });
    return proc;
  });
  let clock = overrides.now ?? Date.now();
  const logs = [];
  const subject = new PiHandoffPrewrite(cfg, {
    spawn, scopedTokens: overrides.scopedTokens || scopedTokens,
    fs: overrides.fs,
    readSessionTail: overrides.readSessionTail || readSessionTailWithRepoPi,
    createMcpConfig: overrides.createMcpConfig || createMcpConfig,
    openThreadRows: overrides.openThreadRows,
    threadRowsTimeoutMs: overrides.threadRowsTimeoutMs,
    now: () => clock,
    onReady: overrides.onReady,
    onFailure: overrides.onFailure,
    stallMs: overrides.stallMs,
    timeoutMs: overrides.timeoutMs,
    setTimeout: overrides.setTimeout,
    clearTimeout: overrides.clearTimeout,
    log: overrides.log || (message => logs.push(message)),
  });
  return {
    root, cfg, runtime, subject, sourceFile, opening, processes, spawns, logs, tokens, mcpCalls,
    createMcpConfig,
    setSession(value) { sessionId = value; runtime.sessionId = value; },
    setCompactions(value) { compactions = value; },
    advance(ms) { clock += ms; },
    now() { return clock; },
  };
}

function reportForkSession(record, proc) {
  const sessionFile = path.join(record.root, 'sessions', `${record.sessionId}.jsonl`);
  const sessionContent = `${JSON.stringify({
    type: 'session', id: record.sessionId, version: 3,
  })}\n${JSON.stringify({
    type: 'message', id: `fork-${record.sessionId}`, parentId: null,
    message: { role: 'assistant', stopReason: 'stop', content: 'fork trace' },
  })}\n`;
  fs.mkdirSync(path.dirname(sessionFile), { recursive: true });
  fs.writeFileSync(sessionFile, sessionContent);
  proc.say({ type: 'response', command: 'get_state', success: true,
    data: { sessionId: record.sessionId, sessionFile } });
  return { sessionFile, sessionContent };
}

function failureFiles(state) {
  const directory = path.join(state.cfg.pi.sessionDir, FAILURE_DIRECTORY);
  try {
    return fs.readdirSync(directory)
      .filter(name => name.endsWith('.jsonl'))
      .sort()
      .map(name => path.join(directory, name));
  } catch (error) {
    if (error.code === 'ENOENT' || error.code === 'ENOTDIR') return [];
    throw error;
  }
}

function workHandoff(marker = 'READY') {
  return `这是测试窗 ${marker}\n\n## 正在做\n${marker}\n\n## 不属于哪件事的话\n无\n\n## 手上还有\n无\n\n## 想到但没深入的\n无`;
}


async function finishPrewrite(state, marker = 'READY') {
  const record = state.subject.record;
  const proc = record.proc;
  reportForkSession(record, proc);
  await new Promise(resolve => setImmediate(resolve));
  proc.say({ type: 'agent_start' });
  proc.say({ type: 'message_end', message: {
    role: 'assistant', stopReason: 'stop', content: [{ type: 'text', text: workHandoff(marker) }],
  } });
  proc.say({ type: 'agent_settled' });
  setImmediate(() => proc.emit('close', 0));
  return state.subject.take(state.runtime, 10_000);
}

async function startPromptedFork(state) {
  assert.equal(state.subject.start(state.runtime), true);
  const record = state.subject.record;
  const proc = record.proc;
  const session = reportForkSession(record, proc);
  await new Promise(resolve => setImmediate(resolve));
  proc.say({ type: 'agent_start' });
  return { record, proc, ...session };
}

function idleWashRuntime(cfg, status, onClaim) {
  return {
    cfg, state: 'idle', sessions: [],
    canArchive: () => true,
    currentSessionHasContent: () => true,
    status: () => status,
    beginSessionChange: () => ({}),
    claimAutoWash: () => {
      onClaim();
      return { ok: false, reason: 'already_attempted' };
    },
    endSessionChange() {},
  };
}

async function runAutoWashCheck(manager, id, runtime) {
  manager._scheduleAutoWash(id, runtime);
  await new Promise(resolve => setImmediate(resolve));
}

test('a Pi handoff fork receives App-built context and stores only its final reply', async t => {
  const state = fixture(t, {
    permissions: 'ask',
    now: Date.parse('2026-10-01T01:00:59.000Z'),
    openThreadRows: async () => [
      { name: '记忆库整理', owner: 'worker', goal: '把换窗交接改成 App 存盘', status: 'doing' },
      { name: '已经完成', owner: 'worker', goal: '不能出现在还开着的线里', status: 'done' },
    ],
  });
  const compactDir = path.join(state.cfg.workDir, '.mousecrew', 'compact', state.cfg.id);
  fs.mkdirSync(compactDir, { recursive: true });
  const olderCompact = path.join(compactDir, 'older.md');
  const latestCompact = path.join(compactDir, 'latest.md');
  fs.writeFileSync(olderCompact, '## 手上的事·详情\nOLD-COMPACT-MUST-NOT-APPEAR');
  fs.writeFileSync(latestCompact, [
    'SUMMARY', '', '## 手上的事·详情', 'COMPACT-DETAIL-ONLY-397',
  ].join('\n'));
  fs.utimesSync(olderCompact, new Date('2026-10-01T01:00:10.000Z'), new Date('2026-10-01T01:00:10.000Z'));
  fs.utimesSync(latestCompact, new Date('2026-10-01T01:00:20.000Z'), new Date('2026-10-01T01:00:20.000Z'));

  assert.equal(state.subject.start(state.runtime), true);
  const { args, options } = state.spawns[0];
  const record = state.subject.record;
  assert.equal(privateHandoff(record).startsWith(path.join(state.cfg.workDir, '.mousecrew', 'handoff')), false);
  assert.equal(options.cwd, state.cfg.workDir);
  assert.equal(options.env.WORKSPACE_ENV, 'pi-prewrite-workspace');
  assert.equal(options.env.FIXTURE_ENV, 'kept');
  assert.equal(flagValue(args, '--fork'), record.forkSourceFile);
  assert.equal(flagValue(args, '--session-id'), 'session-a');
  assert.equal(flagValue(args, '--session-dir'), path.join(record.root, 'sessions'));
  assert.equal(flagValue(args, '--mousecrew-background-ledger'), path.join(record.root, 'background', 'tasks.json'));
  assert.equal(flagValue(args, '--mousecrew-background-log-dir'), path.join(record.root, 'background', 'logs'));
  assert.equal(flagValue(args, '--mousecrew-wash-stop-gate'), path.join(record.root, 'wash-stop', 'gate.json'));
  assert.equal(flagValue(args, '--mousecrew-wake-state-dir'), path.join(record.root, 'wake'));
  assert.equal(JSON.parse(flagValue(args, '--mousecrew-self-compaction')).directory,
    path.join(record.root, 'compact'));
  assert.equal(args.includes('--mousecrew-handoff-file'), false);
  assert.equal(args.includes('--mousecrew-handoff-crew-tools'), true);
  const approvalPolicy = JSON.parse(flagValue(args, '--mousecrew-approval-policy'));
  assert.deepEqual(approvalPolicy.safeMcpTools, {
    mousecrew_crew: ['thread_list', 'thread_show', 'thread_new', 'thread_log', 'order_show'],
    mousecrew_memory: ['memory_search'],
  });

  let approvalHandler;
  let approvalTool = 'mcp';
  const approvalPi = {
    events: new EventEmitter(),
    registerFlag() {},
    getFlag: () => JSON.stringify(approvalPolicy),
    on: (event, handler) => { if (event === 'tool_call') approvalHandler = handler; },
    getAllTools: () => [{
      name: approvalTool, sourceInfo: { source: 'local', path: approvalPolicy.mcpExtension },
    }],
  };
  approvalExtension(approvalPi);
  approvalPi.events.emit('pi-mcp-adapter/status/v1', { version: 1, servers: [{ name: 'mousecrew_crew' }] });
  const noApprovalCard = { ui: { select: async () => { throw new Error('safe crew call asked'); } } };
  const guardHandler = await loadHandoffGuard(record.root);
  const throughDoors = async event => {
    const guarded = await guardHandler(event, {});
    return guarded?.block ? guarded : approvalHandler(event, noApprovalCard);
  };
  assert.equal(await guardHandler({ toolName: 'read', input: { path: 'notes.md' } }, {}), undefined);
  for (const tool of approvalPolicy.safeMcpTools.mousecrew_crew) {
    const args = tool === 'thread_log'
      ? { name: 'Work', what: 'progress', no_plan_change: true }
      : {};
    approvalTool = 'mcp';
    assert.equal(await throughDoors({
      toolName: 'mcp', input: {
        server: 'mousecrew_crew', tool: `mousecrew_crew_${tool}`, args,
      },
    }), undefined, `${tool} passes guard and approval`);
    approvalTool = `mousecrew_crew_${tool}`;
    assert.equal(await approvalHandler({ toolName: approvalTool, input: args }, noApprovalCard), undefined,
      `${tool} passes direct approval`);
  }
  approvalTool = 'mcp__mousecrew_crew';
  assert.equal(await approvalHandler({
    toolName: approvalTool, input: { tool: 'thread_show', args: {} },
  }, noApprovalCard), undefined, 'namespaced MCP adapter passes approval');
  approvalTool = 'mcp';
  const actionProxy = {
    toolName: 'mcp', input: {
      action: 'install', server: 'mousecrew_crew',
      tool: 'mousecrew_crew_thread_log', args: {},
    },
  };
  assert.equal((await throughDoors(actionProxy)).block, true);

  const approvalRequests = [];
  const deny = { ui: { select: async title => { approvalRequests.push(JSON.parse(title)); return 'Deny'; } } };
  const namespaced = {
    toolName: 'mcp__mousecrew_crew__thread_log', input: {
      name: 'Work', what: 'blocked shape', no_plan_change: true,
    },
  };
  assert.equal((await guardHandler(namespaced, {})).block, true);
  for (const [toolName, event] of [
    ['mcp__mousecrew_crew__thread_log', namespaced],
    ['mcp', { toolName: 'mcp', input: {
      server: 'mousecrew_crew', tool: 'mousecrew_crew_thread_set', args: {},
    } }],
    ['mcp', { toolName: 'mcp', input: {
      server: 'mousecrew_crew', tool: 'mousecrew_crew_thread_finish', args: {},
    } }],
    ['mousecrew_crew_thread_set', { toolName: 'mousecrew_crew_thread_set', input: {} }],
    ['mousecrew_crew_thread_log_x', { toolName: 'mousecrew_crew_thread_log_x', input: {} }],
    ['mcp', { toolName: 'mcp', input: {
      server: 'mousecrew_browser', tool: 'thread_log', args: {},
    } }],
  ]) {
    approvalTool = toolName;
    assert.deepEqual(await approvalHandler(event, deny), {
      block: true, reason: 'User denied this tool call',
    });
  }
  assert.deepEqual(approvalRequests.map(row => [row.server, row.tool.replace(/ #[a-f0-9]{64}$/, ' #opaque')]), [
    [undefined, 'mcp__mousecrew_crew__thread_log #opaque'],
    ['mousecrew_crew', 'mousecrew_crew_thread_set'],
    ['mousecrew_crew', 'mousecrew_crew_thread_finish'],
    ['mousecrew_crew', 'mousecrew_crew_thread_set'],
    ['mousecrew_crew', 'mousecrew_crew_thread_log_x'],
    [undefined, 'mcp #opaque'],
  ]);

  const blockedWrite = await guardHandler({
    toolName: 'write', input: { path: privateHandoff(record), content: 'forbidden' },
  }, {});
  assert.equal(blockedWrite.block, true);
  assert.equal(blockedWrite.reason.includes(privateHandoff(record)), false);

  const foregroundAccess = { token: 'front-token', configDirectory: path.join(state.root, 'front-mcp') };
  const foreground = new PiRunner(state.cfg, { createMcpConfig: state.createMcpConfig })
    .buildSpawnArgs('session-a', null, approvalPolicy, null, state.opening, foregroundAccess).args;
  for (const name of ['--session-dir', '--mousecrew-background-ledger', '--mousecrew-background-log-dir',
    '--mousecrew-wash-stop-gate', '--mousecrew-wake-state-dir', '--mousecrew-self-compaction', '--mcp-config']) {
    assert.notEqual(flagValue(args, name), flagValue(foreground, name), `${name} is isolated`);
  }

  const proc = state.processes[0];
  reportForkSession(record, proc);
  await new Promise(resolve => setImmediate(resolve));
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(proc.writes[0].type, 'get_state');
  assert.equal(proc.writes[1].type, 'prompt');
  const prompt = proc.writes[1].message;
  const note = fs.readFileSync(WORK_PREWRITE_NOTE, 'utf8').trimEnd();
  const skill = fs.readFileSync(path.resolve(
    __dirname, '../kit/seat/skills/mousecrew-compact-work/SKILL.md',
  ), 'utf8').replace(/^---\n[\s\S]*?\n---\n/, '').trim();
  assert.equal(prompt.startsWith(`${note}\n\n${skill}\n\n`), true);
  assert.match(prompt, /记忆库整理 · 主人 worker · 目标 把换窗交接改成 App 存盘/);
  assert.equal(prompt.includes('已经完成'), false);
  assert.match(prompt, /## 手上的事·详情\nCOMPACT-DETAIL-ONLY-397/);
  assert.equal(prompt.includes('SUMMARY'), false);
  assert.equal(prompt.includes('OLD-COMPACT-MUST-NOT-APPEAR'), false);
  assert.equal(prompt.includes(privateHandoff(record)), false);
  assert.equal(prompt.includes('.mousecrew'), false);
  assert.equal(prompt.includes('handoff.md'), false);
  assert.equal(prompt.includes('先读完上一份'), false);

  proc.say({ type: 'agent_settled' });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(record.settled, false, 'the initial idle signal is not the prompted turn');
  proc.say({ type: 'agent_start' });
  proc.say({
    type: 'extension_ui_request', id: 'deny-write', method: 'select',
    title: JSON.stringify({
      type: 'mousecrew_approval', tool: 'write', source: 'builtin', title: 'write handoff',
      input: JSON.stringify({ path: privateHandoff(record) }),
    }),
    options: ['Allow once', 'Allow for session', 'Deny'],
  });
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(proc.writes.at(-1), {
    type: 'extension_ui_response', id: 'deny-write', value: 'Deny',
  });

  proc.say({ type: 'message_end', message: {
    role: 'assistant', stopReason: 'toolUse',
    content: [{ type: 'text', text: 'INTERMEDIATE-MUST-NOT-PERSIST' }],
  } });
  const final = workHandoff('FINAL-ONLY');
  proc.say({ type: 'message_end', message: {
    role: 'assistant', stopReason: 'stop', content: [{ type: 'text', text: final }],
  } });
  state.advance(2500);
  proc.say({ type: 'agent_settled' });
  proc.emit('close', 0);
  const ready = await state.subject.take(state.runtime, 10_000);
  assert.equal(ready, record);
  assert.equal(openingResult(ready).handoff.includes('INTERMEDIATE-MUST-NOT-PERSIST'), false);
  assert.equal(openingResult(ready).handoff.endsWith(final), true);
  const localMinute = value => {
    const date = new Date(value);
    const minute = number => String(number).padStart(2, '0');
    return `${date.getFullYear()}-${minute(date.getMonth() + 1)}-${minute(date.getDate())} ${minute(date.getHours())}:${minute(date.getMinutes())}`;
  };
  assert.equal(openingResult(ready).handoff.split('\n')[0],
    `> 会话 7 · ${localMinute('2026-10-01T01:00:00.000Z')} ～ ${localMinute(state.now())} · 完整记录 ${state.sourceFile}`);
  assert.equal(fs.readFileSync(privateHandoff(record), 'utf8'), openingResult(ready).handoff);
  assert.deepEqual(state.tokens.activated, ['token-1']);
  assert.deepEqual(state.tokens.revoked, ['token-1']);

  const finalPath = path.join(state.root, 'work', '.mousecrew', 'handoff', state.cfg.id, 'used.md');
  state.subject.commit(ready, { name: 'work', target: finalPath });
  assert.equal(state.subject.used(ready), true);
  assert.equal(fs.existsSync(record.root), false);
  assert.equal(fs.readFileSync(finalPath, 'utf8'), openingResult(ready).handoff);
  assert.equal(state.logs.some(line => /已写好（2500ms）/.test(line)), true);
  assert.equal(state.logs.some(line => /已用上（2500ms）/.test(line)), true);
  assert.deepEqual(failureFiles(state), []);
  assert.equal(state.subject.start(state.runtime), false, 'a used session is not prewritten twice');
});

test('mixed Pi prewrite separates three replies, waits for done, and gives work the pending lines and tools', async t => {
  const state = fixture(t, { openThreadRows: async () => [{ name: '线甲', owner: 'worker' }] });
  state.cfg.compactKind = 'work-companion';
  const compactDir = path.join(state.cfg.workDir, '.mousecrew', 'compact', state.cfg.id);
  fs.mkdirSync(compactDir, { recursive: true });
  fs.writeFileSync(path.join(compactDir, 'pending.md'), '## 归线\n线甲｜次步 （待认领）\n');
  const { record, proc } = await startPromptedFork(state);
  const prompts = () => proc.writes.filter(row => row.type === 'prompt');
  const reply = text => proc.say({ type: 'message_end', message: { role: 'assistant', stopReason: 'stop', content: [{ type: 'text', text }] } });
  assert.equal(prompts().length, 1);
  assert.ok(lastPrompt(record).startsWith(fs.readFileSync(WORK_PREWRITE_NOTE, 'utf8').trimEnd()));
  assert.ok(state.spawns[0].args.includes('--mousecrew-handoff-crew-tools'));
  assert.doesNotMatch(lastPrompt(record), /压缩块里待认领的归线|现在还开着的线/);
  reply('陪伴正文');
  assert.equal(prompts().length, 1);
  let returned = false;
  const waiting = state.subject.take(state.runtime).then(result => { returned = true; return result; });
  proc.say({ type: 'agent_settled' });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(prompts().length, 2);
  assert.equal(returned, false);
  assert.match(lastPrompt(record), /只写下面指定的这一份/);
  assert.match(lastPrompt(record), /线甲｜次步 （待认领）/);
  assert.match(lastPrompt(record), /线甲 · 主人 worker/);
  const pointerSkill = fs.readFileSync(path.resolve(
    __dirname, '../kit/seat/skills/mousecrew-compact-work/SKILL.md',
  ), 'utf8').replace(/^---\n[\s\S]*?\n---\n/, '').trim();
  assert.ok(lastPrompt(record).includes(pointerSkill), 'the pointer asks for the ordinary work handoff skill');
  assert.equal(proc.stdin.writableEnded, false);
  proc.say({ type: 'agent_start' });
  reply(workHandoff('WORK-ONLY'));
  proc.say({ type: 'agent_settled' });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(prompts().length, 3);
  assert.equal(returned, false);
  assert.match(lastPrompt(record), /这一份不是交接，是记忆条目/);
  assert.doesNotMatch(lastPrompt(record), /线甲｜次步|线甲 · 主人/);
  proc.say({ type: 'agent_start' });
  reply('```json\n[]\n```');
  proc.say({ type: 'agent_settled' });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(proc.stdin.writableEnded, true);
  assert.equal(returned, true, 'the final done makes all products available without waiting for close');
  const ready = await waiting;
  proc.emit('close', 1);
  assert.equal(await state.subject.take(state.runtime), ready, 'late nonzero close cannot undo delivery');
  assert.equal(state.spawns.length, 1);
  assert.deepEqual([...ready.results.keys()], ['companion', 'work', 'entries']);
  const companion = ready.results.get('companion'), work = ready.results.get('work');
  assert.equal(new Set([...ready.results.values()].map(value => value.handoffPath)).size, 3);
  assert.match(fs.readFileSync(ready.results.get('entries').handoffPath, 'utf8'), /^> 会话 .*\n```json\n\[\]\n```$/);
  assert.match(fs.readFileSync(companion.handoffPath, 'utf8'), /^> 会话 .*\n陪伴正文$/);
  assert.match(fs.readFileSync(work.handoffPath, 'utf8'), /^> 会话 .*\n.*WORK-ONLY/);
  assert.doesNotMatch(companion.handoff, /WORK-ONLY/);
  state.subject.destroy();
});

test('mixed Pi prewrite reaps the used fork at its original deadline without undoing the handoff', async t => {
  const timers = new Map(), failures = [];
  let proc, closed;
  t.after(async () => {
    if (proc?.exitCode === null && proc.signalCode === null) proc.kill('SIGKILL');
    await closed;
  });
  const state = fixture(t, {
    spawn(_command, _args, options) {
      let opening;
      reportForkSession(state.subject.record, { say(event) { opening = event; } });
      const script = `
        const [opening, ...bodies] = process.argv.slice(1);
        const send = event => console.log(JSON.stringify(event));
        const lines = require('node:readline').createInterface({ input: process.stdin });
        lines.on('line', line => {
          const { type, id } = JSON.parse(line);
          if (type === 'get_state') console.log(opening);
          if (type !== 'prompt') return;
          send({ type: 'response', command: 'prompt', id, success: true, data: { disposition: 'started' } });
          send({ type: 'agent_start' });
          send({ type: 'message_end', message: { role: 'assistant', stopReason: 'stop',
            content: [{ type: 'text', text: bodies.shift() }] } });
          send({ type: 'agent_settled' });
        });
        setInterval(() => {}, 1000);
      `;
      proc = spawnChild(process.execPath, ['-e', script, JSON.stringify(opening), '陪伴正文', workHandoff('SAVED-WORK'), '```json\n[]\n```'],
        { ...options, cwd: __dirname });
      closed = new Promise(resolve => proc.once('close', (code, signal) => resolve({ code, signal })));
      return proc;
    },
    stallMs: 10, timeoutMs: 30,
    setTimeout(fn, delay) { const timer = { fn }; timers.set(delay, timer); return timer; },
    clearTimeout(timer) { if (timer) timer.cleared = true; },
    onFailure: failure => failures.push(failure),
  });
  state.cfg.compactKind = 'work-companion';
  assert.equal(state.subject.start(state.runtime), true);
  const record = state.subject.record;
  const within = async (promise, ms) => {
    let timer;
    try { return await Promise.race([promise, new Promise(resolve => { timer = setTimeout(resolve, ms); })]); }
    finally { clearTimeout(timer); }
  };
  const done = await within(state.subject.take(state.runtime), 8000);
  assert.equal(done, record, 'all products are usable while the child is still open');
  assert.deepEqual([...done.results.keys()], ['companion', 'work', 'entries']);
  const files = [...done.results.keys()].map(name => {
    const target = path.join(state.root, 'formal', `${name}.md`);
    state.subject.commit(done, { name, target });
    return [target, fs.readFileSync(target, 'utf8')];
  });
  assert.equal(state.subject.used(done), true);
  assert.equal(proc.exitCode, null);
  assert.equal(proc.signalCode, null);
  assert.equal(timers.get(10).cleared, true);
  const deadline = timers.get(30);
  assert.notEqual(deadline.cleared, true, 'using the files must not cancel the fork deadline');
  state.advance(30);
  deadline.fn();
  assert.ok(await within(closed, 5000), 'the owned child must close after the deadline');
  state.subject.destroy();
  assert.equal(fs.existsSync(record.root), false);
  assert.deepEqual(failures, []);
  for (const [target, contents] of files) assert.equal(fs.readFileSync(target, 'utf8'), contents);
});

for (const missing of ['companion', 'work']) {
  test(`mixed Pi prewrite reports only a broken opening (${missing} invalid)`, async t => {
    const failures = [];
    const state = fixture(t, { onFailure: event => failures.push(event) });
    state.cfg.compactKind = 'work-companion';
    const { record, proc } = await startPromptedFork(state);
    const replies = [['companion', '陪伴正文'], ['work', workHandoff('WORK-ONLY')], ['entries', '```json\n[]\n```']]
      .flatMap(([name, body]) => missing !== name ? [body] : name === 'work' ? ['invalid', 'invalid'] : ['', '']);
    for (const [index, text] of replies.entries()) await replyTurn(proc, text, { start: index > 0 });
    assert.equal(resendPrompts(proc).length, 1);
    proc.emit('close', 0);
    assert.equal(await state.subject.take(state.runtime), record);
    assert.equal(record.results.get(missing).handoffPath, undefined);
    assert.ok(fs.existsSync(record.results.get(missing === 'work' ? 'companion' : 'work').handoffPath));
    assert.equal(failures.length, missing === 'companion' ? 1 : 0);
    const logs = state.logs.filter(line => line.includes('产物没写成'));
    assert.equal(logs.length, 1);
    assert.ok(logs[0].includes(`${missing} code=`));
    state.subject.destroy();
  });
}

test('a work-companion pointer is checked against the ordinary work sections', () => {
  const pointer = productsFor('work-companion').find(row => row.role === 'pointer');
  const workProduct = productsFor('work')[0];
  assert.deepEqual({ ...pointer, role: workProduct.role }, workProduct);
  const message = text => ({ role: 'assistant', stopReason: 'stop', content: [{ type: 'text', text }] });
  const full = workHandoff('POINTER');
  assert.deepEqual(validate(message(full), pointer), { text: full });
  assert.deepEqual(validate(message(full.replace('\n\n## 想到但没深入的\n无', '')), pointer),
    { error: '少了 ## 想到但没深入的', fixable: true });
  const reordered = '这一窗\n\n## 不属于哪件事的话\n无\n\n## 正在做\nx\n\n## 手上还有\n无\n\n## 想到但没深入的\n无';
  assert.deepEqual(validate(message(reordered), pointer), { error: '节名顺序不对', fixable: true });
  const oldFour = '这一窗\n\n## 标题\nx\n\n## 做到一半的\n无\n\n## 她拍了板、还没动手的\n无\n\n## 随口提的\n无';
  assert.deepEqual(validate(message(oldFour), pointer),
    { error: '少了 ## 正在做、## 不属于哪件事的话、## 手上还有、## 想到但没深入的', fixable: true });

  const body = full.slice(full.indexOf('## 正在做'));
  assert.deepEqual(validate(message(`前面一句\n\n\`\`\`markdown\n${body}\n\`\`\``), pointer),
    { text: `前面一句\n\n${body}` });

  for (const validation of ['no-such-table', 'work-companion-sections', 'constructor']) {
    assert.throws(() => validate(message(full), { ...pointer, validation }), new RegExp(validation));
    assert.throws(() => validate(message(''), { ...pointer, validation }), new RegExp(validation));
  }
});

test('Pi JSON events preserve a long handoff when a UTF-8 character is split across chunks', async t => {
  const state = fixture(t);
  assert.equal(state.subject.start(state.runtime), true);
  const record = state.subject.record;
  const proc = record.proc;
  reportForkSession(record, proc);
  await new Promise(resolve => setImmediate(resolve));
  proc.say({ type: 'agent_start' });
  const final = workHandoff(`UTF8-${'多'.repeat(30_000)}-END`);
  const event = Buffer.from(`${JSON.stringify({
    type: 'message_end', message: {
      role: 'assistant', stopReason: 'stop', content: [{ type: 'text', text: final }],
    },
  })}\n`);
  const character = Buffer.from('多');
  const start = event.indexOf(character);
  assert.notEqual(start, -1);
  proc.stdout.write(event.subarray(0, start + 1));
  proc.stdout.write(event.subarray(start + 1));
  proc.say({ type: 'agent_settled' });
  proc.emit('close', 0);
  const ready = await state.subject.take(state.runtime, 10_000);
  assert.equal(openingResult(ready).handoff.endsWith(final), true);
  assert.equal(openingResult(ready).handoff.includes('\uFFFD'), false);
});

test('a product handoff token cannot write before spawn returns and activation occurs', t => {
  const registry = new ScopedTokenRegistry();
  const requireToken = createRequireToken({
    loadToken: () => 'full-token', scopedTokens: registry,
  });
  const attemptLog = token => {
    const result = { allowed: null, status: null, body: null, who: null };
    const req = {
      method: 'POST', originalUrl: '/api/threads/work/log',
      headers: { authorization: `Bearer ${token}` }, body: {},
    };
    const res = {
      status(value) { result.status = value; return this; },
      json(value) { result.body = value; return this; },
    };
    result.allowed = requireToken(req, res, 'prewrite token');
    result.who = req.body.who || null;
    return result;
  };
  let beforeActivation;
  const state = fixture(t, {
    scopedTokens: registry,
    spawn(_command, _args, options) {
      beforeActivation = attemptLog(options.env.MOUSECREW_TOKEN);
      return fakeProcess();
    },
  });

  assert.equal(state.subject.start(state.runtime), true);
  assert.deepEqual(beforeActivation, {
    allowed: false, status: 401, body: { error: 'unauthorized' }, who: null,
  });
  assert.deepEqual(attemptLog(state.subject.record.access.token), {
    allowed: true, status: null, body: null, who: 'pi-window',
  });
  state.subject.destroy();
});

test('a companion Pi handoff receives the approved prompt, blocks writes and accepts plain final text', async t => {
  const state = fixture(t, { permissions: 'ask', appServerNames: ['mousecrew_memory'] });
  state.cfg.compactKind = 'companion';
  assert.equal(state.subject.start(state.runtime), true);
  const { args } = state.spawns[0];
  const record = state.subject.record;
  assert.equal(args.includes('--mousecrew-handoff-crew-tools'), false);
  assert.equal(args.includes('--mousecrew-handoff-file'), false);
  const policy = JSON.parse(flagValue(args, '--mousecrew-approval-policy'));
  assert.deepEqual(policy.safeMcpTools, { mousecrew_memory: ['memory_search'] });
  const guardHandler = await loadHandoffGuard(record.root, false);
  const crewEvent = {
    toolName: 'mousecrew_crew_thread_log',
    input: { name: 'Companion', what: 'private', no_plan_change: true },
  };
  for (const event of [{ toolName: 'write', input: {} }, crewEvent]) {
    const result = await guardHandler(event, {});
    assert.equal(result.block, true);
    assert.equal(result.reason.includes(privateHandoff(record)), false);
  }
  let approvalHandler;
  const approvalPi = {
    registerFlag() {},
    getFlag: () => JSON.stringify(policy),
    on: (name, handler) => { if (name === 'tool_call') approvalHandler = handler; },
    getAllTools: () => [crewEvent.toolName, 'mousecrew_memory_memory_search'].map(name => ({
      name, sourceInfo: { source: 'local', path: policy.mcpExtension },
    })),
  };
  approvalExtension(approvalPi);
  const searchEvent = { toolName: 'mousecrew_memory_memory_search', input: { query: '晚饭' } };
  assert.equal(await guardHandler(searchEvent, {}), undefined);
  assert.equal(await approvalHandler(searchEvent, {
    ui: { select: async () => { throw new Error('memory_search asked'); } },
  }), undefined);
  assert.equal((await guardHandler({
    toolName: 'mousecrew_memory_memory_add', input: { content: 'x', quote: 'x' },
  }, {})).block, true);
  let cards = 0;
  assert.deepEqual(await approvalHandler(crewEvent, {
    ui: { select: async () => { cards += 1; return 'Deny'; } },
  }), { block: true, reason: 'User denied this tool call' });
  assert.equal(cards, 1);

  const proc = record.proc;
  reportForkSession(record, proc);
  await new Promise(resolve => setImmediate(resolve));
  await new Promise(resolve => setImmediate(resolve));
  proc.say({ type: 'agent_start' });
  const note = fs.readFileSync(PREWRITE_NOTE, 'utf8').trimEnd();
  const skill = fs.readFileSync(path.resolve(
    __dirname, '../kit/seat/skills/mousecrew-compact-companion/SKILL.md',
  ), 'utf8').replace(/^---\n[\s\S]*?\n---\n/, '').trim();
  assert.equal(lastPrompt(record), `${note}\n\n${skill}\n`);
  assert.equal(lastPrompt(record).includes(privateHandoff(record)), false);
  const final = '记得她想把晚饭提前。\n下一窗先确认时间。';
  proc.say({ type: 'message_end', message: {
    role: 'assistant', stopReason: 'stop', content: [{ type: 'text', text: final }],
  } });
  proc.say({ type: 'agent_settled' });
  await new Promise(resolve => setImmediate(resolve));
  assert.match(lastPrompt(record), /这一份不是交接，是记忆条目/);
  proc.say({ type: 'agent_start' });
  proc.say({ type: 'message_end', message: { role: 'assistant', stopReason: 'stop',
    content: [{ type: 'text', text: '```json\n[]\n```' }] } });
  proc.say({ type: 'agent_settled' });
  proc.emit('close', 0);
  const ready = await state.subject.take(state.runtime, 1000);
  assert.equal(openingResult(ready).handoff.endsWith(final), true);
  assert.match(ready.results.get('entries').handoff, /```json\n\[\]\n```$/);
});

test('a fake Pi uses the generated crew MCP config to log as main and side workspace owner', { timeout: 60_000 }, async t => {
  const roster = new Map([
    ['main-live', { id: 'main-live', workspaceIdentity: { id: 'mouse-live' } }],
    ['side-live', { id: 'side-live', workspaceIdentity: { id: 'mouse-live' }, side: {} }],
  ]);
  const registry = new ScopedTokenRegistry({
    parentOf: id => roster.get(id)?.workspaceIdentity?.id || null,
  });
  const requireToken = createRequireToken({ loadToken: () => 'full-token', scopedTokens: registry });
  const gate = (req, res, next) => { if (requireToken(req, res, req.path)) next(); };
  const liveRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'mousecrew-fake-pi-backend-'));
  const store = openStore(path.join(liveRoot, 'mousecrew.db'));
  t.after(() => {
    store.close();
    fs.rmSync(liveRoot, { recursive: true, force: true });
  });
  store.thread.create.run('Handoff live', 'mouse-live', 'building', 'public', 'main', '', '', null, '', '', null, '');
  const app = express();
  app.use(express.json());
  app.use(createCrewMcpRouter({
    requireToken: gate, scopedTokens: registry, manager: { get: id => roster.get(id) },
  }));
  app.use(createThreadsRouter({ store, requireToken: gate, projects: null, askFlow: null }));
  const base = await listen(t, app);
  const scriptRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'mousecrew-fake-pi-live-'));
  t.after(() => fs.rmSync(scriptRoot, { recursive: true, force: true }));
  const script = path.join(scriptRoot, 'fake-pi.cjs');
  fs.writeFileSync(script, `
const fs = require('node:fs');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const { Client } = require(${JSON.stringify(require.resolve('@modelcontextprotocol/sdk/client/index.js'))});
const { StreamableHTTPClientTransport } = require(${JSON.stringify(require.resolve('@modelcontextprotocol/sdk/client/streamableHttp.js'))});
const args = process.argv.slice(2);
const flag = name => args[args.indexOf(name) + 1];
const say = value => process.stdout.write(JSON.stringify(value) + '\\n');
const sessionFile = path.join(path.dirname(flag('--session-dir')), 'fake-pi-session.jsonl');
fs.writeFileSync(sessionFile, JSON.stringify({ type: 'session', id: 'fake-live', version: 3 }) + '\\n');
let buffer = '';
let prompted = false;
process.stdin.on('data', raw => {
  buffer += raw.toString();
  let newline;
  while ((newline = buffer.indexOf('\\n')) >= 0) {
    const line = buffer.slice(0, newline).trim();
    buffer = buffer.slice(newline + 1);
    if (!line) continue;
    const event = JSON.parse(line);
    if (event.type === 'get_state') {
      say({ type: 'response', command: 'get_state', success: true,
        data: { sessionId: 'fake-live', sessionFile } });
    } else if (event.type === 'prompt' && !prompted) {
      prompted = true;
      run(event.id).catch(error => { process.stderr.write(error.stack + '\\n'); process.exit(1); });
    }
  }
});
process.stdin.on('end', () => process.exit(0));
async function run(promptId) {
  say({ type: 'response', command: 'prompt', id: promptId, success: true, data: { disposition: 'started' } });
  say({ type: 'agent_start' });
  const piModule = await import(pathToFileURL(${JSON.stringify(PI_PACKAGE)}).href);
  const guardPath = args[args.indexOf('-e') + 1];
  const loader = new piModule.DefaultResourceLoader({
    cwd: process.cwd(),
    agentDir: path.join(process.cwd(), '.fake-pi-agent'),
    settingsManager: piModule.SettingsManager.inMemory({
      packages: [], extensions: [], skills: [], prompts: [], themes: [],
    }),
    noExtensions: true,
    noSkills: true,
    noPromptTemplates: true,
    noThemes: true,
    noContextFiles: true,
    additionalExtensionPaths: [guardPath],
  });
  await loader.reload();
  const loaded = loader.getExtensions();
  if (loaded.errors.length || loaded.extensions.length !== 1) throw new Error('guard did not load');
  if (args.includes('--mousecrew-handoff-crew-tools')) {
    loaded.runtime.flagValues.set('mousecrew-handoff-crew-tools', true);
  }
  const guard = loaded.extensions[0].handlers.get('tool_call')[0];
  const allowed = await guard({
    toolName: 'mousecrew_crew_thread_log',
    input: { name: 'Handoff live', what: 'allowed', no_plan_change: true },
  }, { cwd: process.cwd() });
  if (allowed !== undefined) throw new Error('thread_log was blocked');
  const blocked = [];
  for (const event of [
    { toolName: 'mousecrew_crew_thread_set', input: { name: 'Handoff live', field: 'next', value: 'bad' } },
    { toolName: 'mcp', input: { action: 'install', server: 'mousecrew_crew', tool: 'mousecrew_crew_thread_log', args: {} } },
    { toolName: 'mcp', input: { server: 'mousecrew_crew', tool: 'mousecrew_crew_thread_log', args: {}, unknown: true } },
    { toolName: 'mcp__mousecrew_crew__thread_log', input: { name: 'Handoff live', what: 'bad shape' } },
    { toolName: 'bash', input: { command: 'printf bad' } },
  ]) {
    const result = await guard(event, { cwd: process.cwd() });
    if (!result?.block) throw new Error(event.toolName + ' was not blocked');
    blocked.push(result.reason);
  }
  const config = JSON.parse(fs.readFileSync(flag('--mcp-config'), 'utf8'));
  const crew = config.mcpServers.mousecrew_crew;
  if (crew?.directTools !== true || 'lifecycle' in crew || 'searchKeywords' in crew) {
    throw new Error('handoff crew must remain direct without eager discovery');
  }
  const client = new Client({ name: 'fake-pi-live', version: '1.0.0' });
  const transport = new StreamableHTTPClientTransport(new URL(crew.url), {
    requestInit: { headers: crew.headers },
  });
  await client.connect(transport);
  const what = 'LIVE-OK ' + crew.headers['X-Mousecrew-Agent'];
  const logged = await client.callTool({ name: 'thread_log', arguments: {
    name: 'Handoff live', what, no_plan_change: true,
  } });
  if (logged.isError) throw new Error(logged.content?.[0]?.text || 'thread_log failed');
  const shown = await client.callTool({ name: 'thread_show', arguments: { name: 'Handoff live' } });
  if (shown.isError) throw new Error(shown.content?.[0]?.text || 'thread_show failed');
  await client.close();
  const handoff = '这是 LIVE-OK 窗\\n\\n## 正在做\\n' + shown.content[0].text
    + '\\n' + blocked.join('\\n')
    + '\\n\\n## 不属于哪件事的话\\n无\\n\\n## 手上还有\\n无\\n\\n## 想到但没深入的\\n无';
  say({ type: 'message_end', message: { role: 'assistant', stopReason: 'stop',
    content: [{ type: 'text', text: handoff }] } });
  say({ type: 'agent_settled' });
}
`);
  const spawn = (_command, args, options) => spawnChild(process.execPath, [script, ...args], options);
  const createMcpConfig = (cfg, context) => new McpConfig(cfg, {
    processAccess: context.processAccess,
  });

  for (const id of ['main-live', 'side-live']) {
    const state = fixture(t, { id, spawn, scopedTokens: registry, createMcpConfig });
    state.cfg.localMcp = true;
    state.cfg.kimiCu = false;
    state.cfg.claudeHome = path.join(state.root, 'claude');
    state.cfg.claudeHomeExplicit = true;
    fs.mkdirSync(state.cfg.claudeHome, { recursive: true });
    state.cfg.crewMcp = { url: `${base}/mcp/crew` };
    assert.equal(state.subject.start(state.runtime), true, state.logs.join('\n'));
    const ready = await Promise.race([
      state.subject.take(state.runtime),
      new Promise((_, reject) => {
        const timer = setTimeout(() => reject(new Error(`${id} fake Pi timed out`)), 20000);
        timer.unref();
      }),
    ]);
    assert.match(openingResult(ready)?.handoff ?? '', /LIVE-OK/,
      `fake Pi produced no handoff:\n${state.logs.join('\n')}`);
    assert.match(openingResult(ready).handoff, /mousecrew_crew_thread_set 已拦下/);
    assert.match(openingResult(ready).handoff, /mcp 已拦下/);
    assert.match(openingResult(ready).handoff, /mcp__mousecrew_crew__thread_log 已拦下/);
    assert.match(openingResult(ready).handoff, /bash 已拦下/);
    assert.match(openingResult(ready).handoff, /"who":"mouse-live"/);
    const persisted = store.threadLog.byThread.all('Handoff live');
    t.diagnostic(`LIVE-OK ${id} handoff=${openingResult(ready).handoffPath} persisted=${JSON.stringify(persisted.at(-1))}`);
    assert.equal(state.subject.used(ready), true);
  }
  assert.deepEqual(store.threadLog.byThread.all('Handoff live').map(({ who, what }) => ({ who, what })), [
    { who: 'mouse-live', what: 'LIVE-OK main-live' },
    { who: 'mouse-live', what: 'LIVE-OK side-live' },
  ]);
});

test('the Pi handoff prompt never exposes a private path containing replacement characters', async t => {
  const state = fixture(t, { rootPrefix: 'mousecrew-pi-$&-' });
  assert.equal(state.subject.start(state.runtime), true);
  const record = state.subject.record;
  assert.equal(privateHandoff(record).includes('$&'), true);
  reportForkSession(record, record.proc);
  await new Promise(resolve => setImmediate(resolve));
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(lastPrompt(record).includes(privateHandoff(record)), false);
  assert.equal(lastPrompt(record).includes('$&'), false);
  state.subject.destroy();
});

test('Pi fork source stops at the last complete tool boundary and preserves source bytes', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mousecrew-pi-fork-source-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const source = path.join(root, 'live.jsonl');
  const header = { type: 'session', id: 'session-a', version: 3 };
  const user = { type: 'message', id: 'user', parentId: null,
    message: { role: 'user', content: 'start' } };
  const calls = { type: 'message', id: 'calls', parentId: 'user',
    message: { role: 'assistant', stopReason: 'toolUse', content: [
      { type: 'toolCall', id: 'call-a', name: 'read', arguments: {} },
      { type: 'toolCall', id: 'call-b', name: 'read', arguments: {} },
    ] } };
  const resultA = { type: 'message', id: 'result-a', parentId: 'calls',
    message: { role: 'toolResult', toolCallId: 'call-a', content: [] } };
  const firstLines = [header, user, calls, resultA].map(row => JSON.stringify(row));
  const partial = '{"type":"message","id":"half"';
  const firstContent = Buffer.from(`${firstLines.join('\n')}\n${partial}`);
  fs.writeFileSync(source, firstContent);

  const subject = new PiHandoffForkSource();
  const first = subject.create(source, path.join(root, 'first'));
  const expectedFirst = Buffer.from(`${firstLines.slice(0, 2).join('\n')}\n`);
  assert.equal(first.afterEntryId, 'user');
  assert.deepEqual(fs.readFileSync(first.file), expectedFirst);
  assert.deepEqual(fs.readFileSync(source), firstContent, 'the live session is untouched');

  const resultB = { type: 'message', id: 'result-b', parentId: 'result-a',
    message: { role: 'toolResult', toolCallId: 'call-b', content: [] } };
  const failed = { type: 'message', id: 'failed', parentId: 'result-b',
    message: { role: 'assistant', stopReason: 'error', content: [] } };
  const aborted = { type: 'message', id: 'aborted', parentId: 'failed',
    message: { role: 'assistant', stopReason: 'aborted', content: [] } };
  const secondLines = [...firstLines, resultB, failed, aborted].map(row => (
    typeof row === 'string' ? row : JSON.stringify(row)
  ));
  const secondContent = Buffer.from(`${secondLines.join('\n')}\n${partial}`);
  fs.writeFileSync(source, secondContent);
  const second = subject.create(source, path.join(root, 'second'));
  const expectedSecond = Buffer.from(`${secondLines.slice(0, 5).join('\n')}\n`);
  assert.equal(second.afterEntryId, 'result-b');
  assert.deepEqual(fs.readFileSync(second.file), expectedSecond);
  assert.deepEqual(fs.readFileSync(source), secondContent, 'error tails and partial writes are not changed');
});

test('Pi fork source follows the active branch selected by the real Pi SessionManager', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mousecrew-pi-fork-branch-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const { SessionManager } = require(PI_PACKAGE);
  const session = SessionManager.create(root, path.join(root, 'sessions'));
  const common = session.appendMessage({ role: 'user', content: 'common', timestamp: Date.now() });
  session.appendMessage({
    role: 'assistant', stopReason: 'toolUse', timestamp: Date.now(),
    content: [{ type: 'toolCall', id: 'old-call', name: 'read', arguments: {} }],
  });
  session.branch(common);
  const currentUser = session.appendMessage({ role: 'user', content: 'current', timestamp: Date.now() });
  const currentDone = session.appendMessage({
    role: 'assistant', stopReason: 'stop', timestamp: Date.now(),
    content: [{ type: 'text', text: 'ACTIVE-DONE' }],
  });

  const source = session.getSessionFile();
  const subject = new PiHandoffForkSource();
  const snapshot = subject.create(source, path.join(root, 'snapshot'));
  assert.equal(snapshot.afterEntryId, currentDone);
  assert.deepEqual(fs.readFileSync(snapshot.file), fs.readFileSync(source));

  const reopened = SessionManager.open(snapshot.file, path.join(root, 'reopened'));
  assert.deepEqual(reopened.getBranch().map(entry => entry.id), [common, currentUser, currentDone]);
});

test('Pi fork source closes abandoned calls exactly when Pi would synthesize their results', t => {
  const user = (id, parentId) => ({
    type: 'message', id, parentId, message: { role: 'user', content: id },
  });
  const assistant = (id, parentId, calls = [], stopReason = 'stop') => ({
    type: 'message', id, parentId, message: {
      role: 'assistant', stopReason,
      content: calls.length
        ? calls.map(call => ({ type: 'toolCall', id: call, name: 'read', arguments: {} }))
        : [{ type: 'text', text: id }],
    },
  });
  const result = (id, parentId, call) => ({
    type: 'message', id, parentId,
    message: { role: 'toolResult', toolCallId: call, content: [] },
  });
  const cases = [
    {
      name: 'an errored assistant never leaves its partial call pending',
      rows: [user('u1', null), assistant('failed', 'u1', ['broken'], 'error'),
        assistant('a5', 'failed')],
      expected: 'a5',
    },
    {
      name: 'a user closes the previous assistant pending calls',
      rows: [user('u1', null), assistant('a1', 'u1', ['abandoned']), user('u2', 'a1'),
        assistant('a3', 'u2')],
      expected: 'a3',
    },
    {
      name: 'a later assistant closes the prior call and its own completed step can be cut',
      rows: [user('u1', null), assistant('a1', 'u1', ['abandoned']),
        assistant('a2', 'a1', ['current']), result('r2', 'a2', 'current')],
      expected: 'r2',
    },
    {
      name: 'a system message does not close pending calls',
      rows: [user('u1', null), assistant('a1', 'u1', ['pending']), {
        type: 'message', id: 'system', parentId: 'a1', message: { role: 'system', content: 'hold' },
      }],
      expected: 'u1',
    },
  ];

  const actual = cases.map(item => {
    const { root, source } = writePiRows(t, item.rows);
    const snapshot = new PiHandoffForkSource().create(source, path.join(root, 'snapshot'));
    return { name: item.name, afterEntryId: snapshot.afterEntryId };
  });
  assert.deepEqual(actual, cases.map(item => ({
    name: item.name,
    afterEntryId: item.expected,
  })));
});

test('Pi fork source treats every convertToLlm user role as a pending-call boundary', t => {
  const convertedUsers = [
    { type: 'message', id: 'bash', message: { role: 'bashExecution', command: 'true', output: '' } },
    { type: 'message', id: 'custom-role', message: { role: 'custom', content: 'custom' } },
    { type: 'message', id: 'branch-role', message: { role: 'branchSummary', summary: 'branch' } },
    { type: 'message', id: 'compact-role', message: { role: 'compactionSummary', summary: 'compact' } },
    { type: 'custom_message', id: 'custom-entry', content: 'custom' },
    { type: 'branch_summary', id: 'branch-entry', summary: 'branch' },
    { type: 'compaction', id: 'compact-entry', summary: 'compact' },
  ];
  for (const converted of convertedUsers) {
    const rows = [
      { type: 'message', id: 'u1', parentId: null, message: { role: 'user', content: 'start' } },
      { type: 'message', id: 'calls', parentId: 'u1', message: {
        role: 'assistant', stopReason: 'toolUse',
        content: [{ type: 'toolCall', id: 'pending', name: 'read', arguments: {} }],
      } },
      { ...converted, parentId: 'calls' },
    ];
    const { root, source } = writePiRows(t, rows);
    const snapshot = new PiHandoffForkSource().create(source, path.join(root, 'snapshot'));
    assert.equal(snapshot.afterEntryId, converted.id, converted.id);
  }

  const excluded = writePiRows(t, [
    { type: 'message', id: 'u1', parentId: null, message: { role: 'user', content: 'start' } },
    { type: 'message', id: 'calls', parentId: 'u1', message: {
      role: 'assistant', stopReason: 'toolUse',
      content: [{ type: 'toolCall', id: 'pending', name: 'read', arguments: {} }],
    } },
    { type: 'message', id: 'excluded', parentId: 'calls', message: {
      role: 'bashExecution', command: 'true', output: '', excludeFromContext: true,
    } },
  ]);
  const snapshot = new PiHandoffForkSource().create(
    excluded.source, path.join(excluded.root, 'snapshot'),
  );
  assert.equal(snapshot.afterEntryId, 'u1');
});

test('a complete intermediate reply cannot replace an invalid final reply', async t => {
  const state = fixture(t);
  const { record, proc, sessionContent } = await startPromptedFork(state);
  for (const round of [1, 2]) {
    if (round === 2) proc.say({ type: 'agent_start' });
    proc.say({ type: 'message_end', message: {
      role: 'assistant', stopReason: 'toolUse', content: [{ type: 'text', text: workHandoff('MIDDLE') }],
    } });
    proc.say({ type: 'message_end', message: {
      role: 'assistant', stopReason: 'stop', content: [{ type: 'text', text: '写好了' }],
    } });
    proc.say({ type: 'agent_settled' });
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(resendPrompts(proc).length, 1);
  }
  assert.equal(state.subject.record, null);
  assert.equal(fs.existsSync(privateHandoff(record)), false);
  assert.equal(state.logs.some(line => line.includes('交接校验：少了 ## 正在做')), true);
  const retained = failureFiles(state);
  assert.equal(retained.length, 1);
  assert.equal(fs.readFileSync(retained[0], 'utf8'), sessionContent);
});

test('a non-assistant message end cannot replace the final assistant handoff', async t => {
  const state = fixture(t);
  const { proc } = await startPromptedFork(state);
  const final = workHandoff('ASSISTANT-FINAL');
  proc.say({ type: 'message_end', message: {
    role: 'assistant', stopReason: 'stop', content: [{ type: 'text', text: final }],
  } });
  proc.say({ type: 'message_end', message: {
    role: 'user', stopReason: 'stop', content: [{ type: 'text', text: 'USER-MUST-NOT-REPLACE' }],
  } });
  proc.say({ type: 'agent_settled' });
  proc.emit('close', 0);
  const ready = await state.subject.take(state.runtime, 1000);
  assert.equal(openingResult(ready).handoff.includes('ASSISTANT-FINAL'), true);
  assert.equal(openingResult(ready).handoff.includes('USER-MUST-NOT-REPLACE'), false);
});

test('a thinking-only Pi handoff stopped normally gets one resend, then succeeds or fails with that reply', async t => {
  for (const corrected of [true, false]) {
    await t.test(corrected ? 'corrected text is stored' : 'another empty reply fails', async t2 => {
      const failures = [];
      const state = fixture(t2, { onFailure: event => failures.push(event) });
      const { record, proc } = await startPromptedFork(state);
      proc.say({ type: 'message_end', message: { role: 'assistant', stopReason: 'stop',
        content: [{ type: 'thinking', thinking: 'private' }] } });
      proc.say({ type: 'agent_settled' });
      await new Promise(resolve => setImmediate(resolve));
      assert.deepEqual(resendPrompts(proc).map(prompt => prompt.includes('：没有文字。')), [true]);
      assert.equal(state.subject.record, record);
      await replyTurn(proc, corrected ? workHandoff('AFTER-THINKING') : ' \n\t');
      proc.exitCode = 0;
      proc.emit('close', 0);
      const ready = await state.subject.take(state.runtime, 1000);
      assert.equal(resendPrompts(proc).length, 1);
      if (corrected) {
        assert.equal(ready, record);
        assert.match(fs.readFileSync(openingResult(ready).handoffPath, 'utf8'), /AFTER-THINKING/);
        assert.deepEqual(failures, []);
      } else {
        assert.equal(ready, null);
        assert.equal(failures.length, 1);
        assert.equal(fs.existsSync(privateHandoff(record)), false);
        assert.ok(state.logs.some(line => line.includes('code=INVALID_HANDOFF')));
      }
    });
  }
});

test('work handoff validation reports missing, renamed, empty, and invalid final replies', async t => {
  const cases = [
    ['missing section', '这是窗\n\n## 正在做\nx\n\n## 不属于哪件事的话\n无\n\n## 手上还有\n无', '少了 ## 想到但没深入的', 'stop', true],
    ['renamed section', workHandoff('RENAMED').replace('## 手上还有', '## 还有'), '少了 ## 手上还有', 'stop', true],
    ['wrong order', '这是窗\n\n## 正在做\nx\n\n## 手上还有\n无\n\n## 不属于哪件事的话\n无\n\n## 想到但没深入的\n无', '节名顺序不对', 'stop', true],
    ['no text', null, '没有文字', 'stop', true],
    ...['toolUse', 'length', 'error', 'aborted', 'unknown'].map(reason =>
      [`no text with ${reason}`, null, '没有文字', reason, false]),
    ['truncated final', workHandoff('TRUNCATED'), '最后一条被截断', 'length', false],
    ['tool call final', workHandoff('TOOL'), '最后一条停在工具调用', 'toolUse', false],
    ['unknown stop reason', workHandoff('FAILED'), '最后一条以 unknown 结束', 'unknown', false],
    ['details in the middle', '这是窗\n\n## 正在做\nx\n\n## 手上的事·详情\n详情\n\n## 不属于哪件事的话\n无\n\n## 手上还有\n无\n\n## 想到但没深入的\n无', '少了 ## 不属于哪件事的话、## 手上还有、## 想到但没深入的', 'stop', true],
  ];
  for (const [name, text, expected, stopReason, fixable] of cases) {
    await t.test(name, async t2 => {
      const state = fixture(t2);
      const { proc } = await startPromptedFork(state);
      for (const round of fixable ? [1, 2] : [1]) {
        if (round === 2) proc.say({ type: 'agent_start' });
        proc.say({ type: 'message_end', message: {
          role: 'assistant', stopReason,
          content: text === null ? [{ type: 'thinking', thinking: 'private' }] : [{ type: 'text', text }],
        } });
        proc.say({ type: 'agent_settled' });
        await new Promise(resolve => setImmediate(resolve));
        assert.deepEqual(resendPrompts(proc).map(prompt => prompt.includes(`：${expected}。`)), fixable ? [true] : []);
      }
      assert.equal(state.subject.record, null);
      const failure = stopReason === 'error' ? 'code=FORK_FAILED' : `交接校验：${expected}`;
      assert.equal(state.logs.some(line => line.includes(failure)), true);
    });
  }
});

test('a handoff missing one character of a section name is sent back with the reason and the corrected resend is used', async t => {
  const failures = [];
  const state = fixture(t, { onFailure: event => failures.push(event) });
  const { record, proc } = await startPromptedFork(state);
  await replyTurn(proc, workHandoff('FIRST-TRY').replace('## 想到但没深入的', '## 想到但没深入'), { start: false });
  assert.deepEqual(resendPrompts(proc).map(prompt => prompt.includes('：少了 ## 想到但没深入的。')), [true],
    'the fork is told what is wrong instead of being dropped');
  assert.equal(state.subject.record, record);
  assert.equal(state.logs.some(line => line.includes('带原因让分叉重交一次') && line.includes('少了 ## 想到但没深入的')), true);
  await replyTurn(proc, workHandoff('SECOND-TRY'));
  proc.exitCode = 0;
  proc.emit('close', 0);
  const ready = await state.subject.take(state.runtime, 1000);
  assert.equal(ready, record);
  const stored = fs.readFileSync(openingResult(ready).handoffPath, 'utf8');
  assert.equal(stored.includes('SECOND-TRY'), true);
  assert.equal(stored.includes('FIRST-TRY'), false);
  assert.equal(resendPrompts(proc).length, 1);
  assert.deepEqual(failures, []);
});

test('a handoff that still misses a section after the one resend fails as before', async t => {
  const failures = [];
  const state = fixture(t, { onFailure: event => failures.push(event) });
  const { record, proc } = await startPromptedFork(state);
  await replyTurn(proc, workHandoff('FIRST-TRY').replace('## 想到但没深入的', '## 想到但没深入'), { start: false });
  await replyTurn(proc, workHandoff('SECOND-TRY').replace('## 手上还有', '## 还有'));
  assert.equal(resendPrompts(proc).length, 1, 'only one resend per handoff');
  assert.equal(state.subject.record, null);
  assert.equal(failures.length, 1);
  assert.equal(fs.existsSync(privateHandoff(record)), false);
  assert.equal(state.logs.some(line => line.includes('交接校验：少了 ## 手上还有')), true);
  assert.equal(state.logs.some(line => line.includes('code=INVALID_HANDOFF')), true);
  assert.equal(await state.subject.take(state.runtime, 1000), null);
});

test('a broken fork pipe while sending the resend ends only that fork, once', async t => {
  const failures = [];
  const state = fixture(t, { onFailure: event => failures.push(event) });
  const { record, proc } = await startPromptedFork(state);
  const delivered = [];
  proc.stdin.on(require('node:events').errorMonitor, error => delivered.push(error.code));
  proc.stdin._write = (_chunk, _encoding, callback) => {
    setImmediate(() => callback(Object.assign(new Error('fork pipe closed'), { code: 'EPIPE' })));
  };
  await replyTurn(proc, workHandoff('FIRST-TRY').replace('## 想到但没深入的', '## 想到但没深入'), { start: false });
  await new Promise(resolve => setImmediate(resolve));
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(delivered, ['EPIPE']);
  assert.equal(failures.length, 1);
  assert.equal(failures[0].detail, 'EPIPE');
  assert.equal(state.subject.record, null);
  assert.equal(fs.existsSync(privateHandoff(record)), false);
  assert.equal(state.logs.some(line => line.includes('分叉失败') && line.includes('code=EPIPE')), true);
  assert.equal(await state.subject.take(state.runtime, 1000), null);
});

test('a pipe error after the only handoff is collected leaves the close to decide', async t => {
  const failures = [];
  const state = fixture(t, { onFailure: event => failures.push(event) });
  const { record, proc } = await startPromptedFork(state);
  await replyTurn(proc, workHandoff('KEPT'), { start: false });
  proc.stdin.emit('error', Object.assign(new Error('fork pipe closed'), { code: 'EOF' }));
  await new Promise(resolve => setImmediate(resolve));
  proc.exitCode = 0;
  proc.emit('close', 0);
  assert.equal(await state.subject.take(state.runtime, 1000), record);
  assert.deepEqual(failures, []);
});

test('details after all four work sections remain valid', async t => {
  const state = fixture(t);
  const { proc } = await startPromptedFork(state);
  const final = `${workHandoff('DETAILS-LAST')}\n\n## 手上的事·详情\nDETAILS-STAY-IN-FILE`;
  proc.say({ type: 'message_end', message: {
    role: 'assistant', stopReason: 'stop', content: [{ type: 'text', text: final }],
  } });
  proc.say({ type: 'agent_settled' });
  proc.exitCode = 0;
  proc.emit('close', 0);
  const ready = await state.subject.take(state.runtime, 1000);
  assert.equal(openingResult(ready).handoff.includes('DETAILS-STAY-IN-FILE'), true);
});

test('an outer markdown fence is removed from the file and new-window summary', async t => {
  const state = fixture(t);
  const { proc } = await startPromptedFork(state);
  const sections = workHandoff('FENCED')
    .slice(workHandoff('FENCED').indexOf('## 正在做'))
    .replace('FENCED', 'FENCED\n\n```js\nconst keep = true;\n```');
  const final = `示例甲前面带的一句话\n\n\`\`\`markdown\n${sections}\n\`\`\``;
  proc.say({ type: 'message_end', message: {
    role: 'assistant', stopReason: 'stop', content: [{ type: 'text', text: final }],
  } });
  proc.say({ type: 'agent_settled' });
  proc.exitCode = 0;
  proc.emit('close', 0);
  const ready = await state.subject.take(state.runtime, 1000);
  const stored = fs.readFileSync(openingResult(ready).handoffPath, 'utf8');
  const injected = summaryBeforeDetails(stored);
  assert.match(stored, /^> 会话 /);
  assert.equal(stored.includes('示例甲前面带的一句话'), true);
  assert.equal(stored.includes('```markdown'), false);
  assert.equal(stored.includes('```js\nconst keep = true;\n```'), true);
  assert.equal(injected.includes('```markdown'), false);
  assert.equal(injected.includes('```js\nconst keep = true;\n```'), true);
  assert.equal(injected.includes('## 想到但没深入的'), true);
  const fenceLines = text => text.split('\n').filter(line => line.trim().startsWith('```'));
  assert.deepEqual(fenceLines(stored), ['```js', '```']);
  assert.deepEqual(fenceLines(injected), ['```js', '```']);
});

test('a tool-call final followed by process exit zero still fails without a handoff', async t => {
  const state = fixture(t);
  const { record, proc } = await startPromptedFork(state);
  proc.say({ type: 'message_end', message: {
    role: 'assistant', stopReason: 'toolUse', content: [{ type: 'text', text: workHandoff('TOOL-EXIT') }],
  } });
  proc.exitCode = 0;
  proc.emit('close', 0);
  assert.equal(await state.subject.take(state.runtime, 1000), null);
  assert.equal(fs.existsSync(privateHandoff(record)), false);
  assert.equal(state.logs.some(line => line.includes('code=EXIT_0')), true);
});

test('server-shaped home bridge thread rows keep only active lines, newest first', async t => {
  const homeBridge = {
    threadProtocol: new (require('../src/lib/HomeThreadProtocol'))('external'),
    requestData: async (method, url) => {
      assert.deepEqual([method, url], ['get', homeBridge.threadProtocol.listQuery('open')]);
      return { threads: [
        { thread: '家桥旧线', status: '施工中', owner: 'worker', updated: '2026-10-28' },
        { thread: '家桥没有目标', status: '施工中', owner: 'worker', updated: '2026-10-29' },
        { thread: '家桥新线', status: '施工中', owner: 'worker', updated: '2026-10-30' },
      ], nextCursor: null };
    },
  };
  const threads = createSideThreads({
    store: null, homeBridge, createThread: () => assert.fail('openRows must not create a thread'),
  });
  const state = fixture(t, { openThreadRows: threads.openRows });
  assert.equal(state.subject.start(state.runtime), true);
  reportForkSession(state.subject.record, state.subject.record.proc);
  await new Promise(resolve => setImmediate(resolve));
  await new Promise(resolve => setImmediate(resolve));
  const prompt = lastPrompt(state.subject.record);
  assert.equal(prompt.includes('家桥已经完成'), false);
  assert.match(prompt, /家桥新线 · 主人 worker/);
  assert.match(prompt, /家桥没有目标 · 主人 worker/);
  assert.match(prompt, /家桥旧线 · 主人 worker/);
  assert.equal(prompt.includes('目标 未写'), false);
  assert.equal(prompt.indexOf('家桥新线') < prompt.indexOf('家桥没有目标'), true);
  assert.equal(prompt.indexOf('家桥没有目标') < prompt.indexOf('家桥旧线'), true);
  state.subject.destroy();
});

test('home bridge rows sort by updated even when arrival order is neither sorted nor reversed', async () => {
  const threads = createSideThreads({
    store: null,
    homeBridge: { threadProtocol: new (require('../src/lib/HomeThreadProtocol'))('external'), requestData: async () => ({ threads: [
      { thread: '家桥中间', status: '施工中', owner: 'worker', updated: '2026-10-29' },
      { thread: '家桥最新', status: '施工中', owner: 'worker', updated: '2026-10-30' },
      { thread: '家桥最旧', status: '施工中', owner: 'worker', updated: '2026-10-28' },
    ], nextCursor: null }) },
    createThread: () => assert.fail('openRows must not create a thread'),
  });
  assert.deepEqual((await threads.openRows()).map(row => row.name), ['家桥最新', '家桥中间', '家桥最旧']);
});

test('a home bridge row carrying only goal_head shows that goal in the fork prompt', async t => {
  const threads = createSideThreads({
    store: null,
    homeBridge: { threadProtocol: new (require('../src/lib/HomeThreadProtocol'))('external'), requestData: async () => ({ threads: [
      { thread: '家桥带目标', status: '施工中', owner: 'worker', updated: '2026-10-30', goal_head: '家桥给的目标开头' },
    ], nextCursor: null }) },
    createThread: () => assert.fail('openRows must not create a thread'),
  });
  const state = fixture(t, { openThreadRows: threads.openRows });
  assert.equal(state.subject.start(state.runtime), true);
  reportForkSession(state.subject.record, state.subject.record.proc);
  await new Promise(resolve => setImmediate(resolve));
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(lastPrompt(state.subject.record).includes('家桥带目标 · 主人 worker · 目标 家桥给的目标开头'), true);
  state.subject.destroy();
});

test('local goal and goal_head use the first sixty characters, with goal_head taking priority', async t => {
  const longGoal = '🙂'.repeat(61);
  const longGoalHead = '头'.repeat(61);
  const state = fixture(t, { openThreadRows: async () => [
    { name: '本机长目标', status: 'doing', owner: 'worker', goal: longGoal },
    { name: '双值目标', status: 'doing', owner: 'worker', goal_head: longGoalHead, goal: '不能出现的完整目标' },
  ] });
  assert.equal(state.subject.start(state.runtime), true);
  reportForkSession(state.subject.record, state.subject.record.proc);
  await new Promise(resolve => setImmediate(resolve));
  await new Promise(resolve => setImmediate(resolve));
  const prompt = lastPrompt(state.subject.record);
  assert.equal(prompt.includes(`本机长目标 · 主人 worker · 目标 ${'🙂'.repeat(60)}`), true);
  assert.equal(prompt.includes('🙂'.repeat(61)), false);
  assert.equal(prompt.includes(`双值目标 · 主人 worker · 目标 ${'头'.repeat(60)}`), true);
  assert.equal(prompt.includes('头'.repeat(61)), false);
  assert.equal(prompt.includes('不能出现的完整目标'), false);
  state.subject.destroy();
});

test('an all-completed home thread list adds no open-thread section', async t => {
  const threads = createSideThreads({
    store: null,
    homeBridge: { threadProtocol: new (require('../src/lib/HomeThreadProtocol'))('external'),
      requestData: async () => ({ threads: [], nextCursor: null }) },
    createThread: () => assert.fail('openRows must not create a thread'),
  });
  const state = fixture(t, { openThreadRows: threads.openRows });
  assert.equal(state.subject.start(state.runtime), true);
  reportForkSession(state.subject.record, state.subject.record.proc);
  await new Promise(resolve => setImmediate(resolve));
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(lastPrompt(state.subject.record).includes('## 现在还开着的线（App 拉的）'), false);
  state.subject.destroy();
});

test('a missing, failed, or pending thread reader never prevents the fork prompt', async t => {
  for (const openThreadRows of [undefined, async () => { throw new Error('home down'); }]) {
    const state = fixture(t, { openThreadRows });
    assert.equal(state.subject.start(state.runtime), true);
    const record = state.subject.record;
    reportForkSession(record, record.proc);
    await new Promise(resolve => setImmediate(resolve));
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(lastPrompt(record).includes('## 现在还开着的线（App 拉的）'), false);
    assert.equal(lastPrompt(record).includes('## 手上的事·详情'), false);
    state.subject.destroy();
  }

  const timed = fixture(t, {
    openThreadRows: () => new Promise(() => {}), threadRowsTimeoutMs: 1,
  });
  assert.equal(timed.subject.start(timed.runtime), true);
  reportForkSession(timed.subject.record, timed.subject.record.proc);
  await new Promise(resolve => setTimeout(resolve, 10));
  assert.equal(lastPrompt(timed.subject.record).includes('## 现在还开着的线（App 拉的）'), false);
  timed.subject.destroy();

  let exitedRelease;
  const exited = fixture(t, { openThreadRows: () => new Promise(resolve => { exitedRelease = resolve; }) });
  assert.equal(exited.subject.start(exited.runtime), true);
  reportForkSession(exited.subject.record, exited.subject.record.proc);
  await new Promise(resolve => setImmediate(resolve));
  exited.subject.record.proc.exitCode = 1;
  exitedRelease([{ name: 'too late after exit', owner: 'nobody', goal: 'must not prompt' }]);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(exited.subject.record.proc.writes.some(event => event.type === 'prompt'), false);
  exited.subject.destroy();

  let release;
  const state = fixture(t, { openThreadRows: () => new Promise(resolve => { release = resolve; }) });
  assert.equal(state.subject.start(state.runtime), true);
  const record = state.subject.record;
  reportForkSession(record, record.proc);
  await new Promise(resolve => setImmediate(resolve));
  state.setCompactions(3);
  assert.equal(state.subject.reconcile(state.runtime), false);
  const failuresBefore = state.logs.filter(line => line.includes('交接预写分叉失败')).length;
  release([{ name: 'too late', owner: 'nobody', goal: 'must not prompt' }]);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(record.proc.writes.some(event => event.type === 'prompt'), false);
  assert.equal(state.logs.filter(line => line.includes('交接预写分叉失败')).length, failuresBefore);
});

test('a session with no compactions ignores compact blocks left by an earlier session', async t => {
  const state = fixture(t);
  state.setCompactions(0);
  const compactDir = path.join(state.cfg.workDir, '.mousecrew', 'compact', state.cfg.id);
  fs.mkdirSync(compactDir, { recursive: true });
  fs.writeFileSync(path.join(compactDir, 'prior-session.md'),
    '## 手上的事·详情\nPRIOR-SESSION-DETAIL-MUST-NOT-APPEAR');
  assert.equal(state.subject.start(state.runtime), true);
  reportForkSession(state.subject.record, state.subject.record.proc);
  await new Promise(resolve => setImmediate(resolve));
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(lastPrompt(state.subject.record).includes('PRIOR-SESSION-DETAIL-MUST-NOT-APPEAR'), false);
  assert.equal(lastPrompt(state.subject.record).includes('## 手上的事·详情'), false);
  state.subject.destroy();
});

test('one native compaction with only a pre-session compact block adds no stale details', async t => {
  const state = fixture(t);
  state.setCompactions(1);
  const compactDir = path.join(state.cfg.workDir, '.mousecrew', 'compact', state.cfg.id);
  const compact = path.join(compactDir, 'prior-session.md');
  fs.mkdirSync(compactDir, { recursive: true });
  fs.writeFileSync(compact, '## 手上的事·详情\nPRIOR-SESSION-DETAIL-MUST-NOT-APPEAR');
  fs.utimesSync(compact, new Date('2026-09-30T23:59:00.000Z'), new Date('2026-09-30T23:59:00.000Z'));
  assert.equal(state.subject.start(state.runtime), true);
  reportForkSession(state.subject.record, state.subject.record.proc);
  await new Promise(resolve => setImmediate(resolve));
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(lastPrompt(state.subject.record).includes('PRIOR-SESSION-DETAIL-MUST-NOT-APPEAR'), false);
  assert.equal(lastPrompt(state.subject.record).includes('## 手上的事·详情'), false);
  state.subject.destroy();
});

test('an unreadable latest compact block does not add details or prevent prompting', async t => {
  const state = fixture(t);
  const compactDir = path.join(state.cfg.workDir, '.mousecrew', 'compact', state.cfg.id);
  const compact = path.join(compactDir, 'latest.md');
  fs.mkdirSync(compactDir, { recursive: true });
  fs.writeFileSync(compact, '## 手上的事·详情\nUNREADABLE-DETAIL');
  state.subject.fs = new Proxy(fs, {
    get(target, property) {
      if (property === 'readFileSync') return (file, ...args) => {
        if (file === compact) throw Object.assign(new Error('unreadable compact'), { code: 'EACCES' });
        return target.readFileSync(file, ...args);
      };
      const value = target[property];
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
  assert.equal(state.subject.start(state.runtime), true);
  reportForkSession(state.subject.record, state.subject.record.proc);
  await new Promise(resolve => setImmediate(resolve));
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(lastPrompt(state.subject.record).includes('UNREADABLE-DETAIL'), false);
  state.subject.destroy();
});

test('an overlong thread list is truncated in update order with an explicit remainder', async t => {
  const rows = Array.from({ length: 500 }, (_, index) => ({
    name: `线-${index}-${'名'.repeat(20)}`, owner: `owner-${index}`, goal: `目标-${index}-${'字'.repeat(40)}`,
  }));
  const state = fixture(t, { openThreadRows: async () => rows });
  assert.equal(state.subject.start(state.runtime), true);
  reportForkSession(state.subject.record, state.subject.record.proc);
  await new Promise(resolve => setImmediate(resolve));
  await new Promise(resolve => setImmediate(resolve));
  const prompt = lastPrompt(state.subject.record);
  assert.match(prompt, /线-0-/);
  assert.equal(prompt.includes('线-499-'), false);
  assert.match(prompt, /还有 \d+ 条没列，用 thread_list。/);
  const section = prompt.slice(prompt.indexOf('## 现在还开着的线（App 拉的）'));
  assert.equal(section.length <= 8000, true);
  state.subject.destroy();
});

test('a handoff header failure keeps the App-written body usable and logs once', async t => {
  const fsImpl = new Proxy(fs, {
    get(target, property) {
      if (property === 'renameSync') return (from, to) => {
        if (from.endsWith('.header')) throw Object.assign(new Error('header rename failed'), { code: 'EACCES' });
        return target.renameSync(from, to);
      };
      const value = target[property];
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
  const state = fixture(t, { fs: fsImpl });
  const { proc } = await startPromptedFork(state);
  const final = workHandoff('NO-HEADER');
  proc.say({ type: 'message_end', message: {
    role: 'assistant', stopReason: 'stop', content: [{ type: 'text', text: final }],
  } });
  proc.say({ type: 'agent_settled' });
  proc.emit('close', 0);
  const ready = await state.subject.take(state.runtime, 1000);
  assert.equal(openingResult(ready).handoff, final);
  assert.equal(fs.readFileSync(openingResult(ready).handoffPath, 'utf8'), final);
  assert.equal(state.logs.filter(line => line.includes('交接抬头没盖成')).length, 1);
});

test('a denied Pi approval stays on one complete tool lifecycle', async t => {
  const state = fixture(t);
  const { proc } = await startPromptedFork(state);
  proc.say({
    type: 'tool_execution_start', toolCallId: 'denied-write', toolName: 'write',
    args: { path: path.join(state.root, 'denied.md'), content: 'PRIVATE-CONTENT' },
  });
  proc.say({
    type: 'extension_ui_request', id: 'deny-write', method: 'select',
    title: JSON.stringify({
      type: 'mousecrew_approval', tool: 'write', source: 'builtin', title: 'write handoff', input: '{}',
    }),
    options: ['Allow once', 'Allow for session', 'Deny'],
  });
  await new Promise(resolve => setImmediate(resolve));
  proc.say({
    type: 'tool_execution_end', toolCallId: 'denied-write', toolName: 'write', isError: true,
    result: [{ type: 'text', text: 'User denied this tool call' }],
  });
  proc.say({ type: 'agent_settled' });
  await new Promise(resolve => setImmediate(resolve));
  const diagnostic = state.logs.find(line => line.includes('交接预写分叉诊断'));
  assert.match(diagnostic, /工具 write×1（出错1）/);
  assert.equal(state.logs.join('\n').includes('PRIVATE-CONTENT'), false);
});

test('an approval denial marks an error before a tool-end event arrives', async t => {
  const state = fixture(t);
  const { proc } = await startPromptedFork(state);
  proc.say({
    type: 'extension_ui_request', id: 'deny-write', method: 'select',
    title: JSON.stringify({
      type: 'mousecrew_approval', tool: 'write', source: 'builtin', title: 'write handoff', input: '{}',
    }),
    options: ['Allow once', 'Allow for session', 'Deny'],
  });
  await new Promise(resolve => setImmediate(resolve));
  proc.say({ type: 'agent_settled' });
  await new Promise(resolve => setImmediate(resolve));
  assert.match(state.logs.find(line => line.includes('交接预写分叉诊断')), /工具 write×1（出错1）/);
});

test('Pi handoff diagnostics count App tools by full name and attach errors to the right tool', async t => {
  const state = fixture(t, { localServerNames: ['mousecrew_crew_local'] });
  const { proc } = await startPromptedFork(state);
  for (const [toolCallId, toolName, isError] of [
    ['log-1', 'mousecrew_crew_thread_log', false],
    ['log-2', 'mousecrew_crew_thread_log', false],
    ['set-1', 'mousecrew_crew_thread_set', true],
    ['local-1', 'mousecrew_crew_local_unusually_long_tool_name', false],
  ]) {
    proc.say({ type: 'tool_execution_start', toolCallId, toolName, args: {} });
    proc.say({ type: 'tool_execution_end', toolCallId, toolName, isError, result: [] });
  }
  proc.say({ type: 'agent_settled' });
  await new Promise(resolve => setImmediate(resolve));
  const diagnostic = state.logs.find(line => line.includes('交接预写分叉诊断'));
  assert.match(diagnostic, /工具 mousecrew_crew_thread_log×2 mousecrew_crew_thread_set×1（出错1） mousecrew_crew_local×1$/);
});

test('tool diagnostics stay bounded and ignore duplicate end events', async t => {
  const state = fixture(t);
  const { proc } = await startPromptedFork(state);
  proc.say({ type: 'tool_execution_start', toolCallId: 'duplicate', toolName: 'duplicate', args: {} });
  proc.say({ type: 'tool_execution_end', toolCallId: 'duplicate', toolName: 'duplicate', isError: false, result: [] });
  proc.say({ type: 'tool_execution_end', toolCallId: 'duplicate', toolName: 'duplicate', isError: true, result: [] });
  for (let index = 0; index < 20; index += 1) {
    proc.say({ type: 'tool_execution_start', toolCallId: `bounded-${index}`, toolName: `bounded-${index}`, args: {} });
    proc.say({ type: 'tool_execution_end', toolCallId: `bounded-${index}`, toolName: `bounded-${index}`, isError: false, result: [] });
  }
  proc.say({ type: 'agent_settled' });
  await new Promise(resolve => setImmediate(resolve));
  const diagnostic = state.logs.find(line => line.includes('交接预写分叉诊断'));
  assert.match(diagnostic, /工具 duplicate×1 /);
  assert.equal(diagnostic.includes('duplicate×1（出错1）'), false);
  assert.match(diagnostic, /（另\d+类）$/);
});

test('the persisted Pi failure diagnostic stays within the real logbook limit', async t => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'mousecrew-pi-handoff-budget-'));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const prefix = 'Pi 交接预写分叉诊断：';
  const sessionDirOfLength = length => {
    let dir = base;
    while (dir.length < length) {
      const room = length - dir.length - path.sep.length;
      assert.equal(room >= 1, true, `cannot build a ${length}-character session directory under ${base}`);
      dir = path.join(dir, 's'.repeat(room <= 200 ? room : Math.min(200, room - 2)));
    }
    assert.equal(dir.length, length);
    return dir;
  };
  const diagnoseAt = async sessionDir => {
    const logRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'mousecrew-pi-handoff-logbook-'));
    t.after(() => fs.rmSync(logRoot, { recursive: true, force: true }));
    const book = new LogBook(logRoot);
    t.after(() => book.close());
    const rawLogs = [];
    const state = fixture(t, {
      sessionDir,
      log: message => {
        rawLogs.push(message);
        book.append({ agent: 'pi-window', kind: 'agent', text: message }, { mirror: false });
      },
    });
    const { record, proc } = await startPromptedFork(state);
    for (let index = 0; index < 40; index += 1) {
      proc.say({
        type: 'tool_execution_start', toolCallId: `tool-${index}`, toolName: `tool-${index}`,
        args: {},
      });
      proc.say({
        type: 'tool_execution_end', toolCallId: `tool-${index}`, toolName: `tool-${index}`,
        isError: index % 2 === 0, result: [],
      });
    }
    await replyTurn(proc, 'invalid final', { start: false });
    await replyTurn(proc, 'invalid final again');
    assert.equal(resendPrompts(proc).length, 1);
    const raw = rawLogs.find(line => line.includes('交接预写分叉诊断'));
    const persisted = fs.readFileSync(path.join(logRoot, FILE_NAME), 'utf8').trim().split('\n')
      .map(line => JSON.parse(line)).find(entry => entry.text.includes('交接预写分叉诊断'));
    const retained = failureFiles(state)[0];
    assert.equal(raw.length <= TEXT_LIMIT, true, `${raw.length}: ${raw}`);
    assert.equal(persisted.text, raw);
    assert.equal(fs.existsSync(record.root), false);
    const tail = raw.slice(raw.indexOf('；') + 1);
    return {
      raw, retained, tail,
      full: `${prefix}失败记录在 ${retained}；${tail}`,
      relative: `${prefix}失败记录相对窗口会话目录在 ${path.join(FAILURE_DIRECTORY, path.basename(retained))}；${tail}`,
    };
  };
  const shortTail = /^交接校验：少了 [^；]+；工具（省略40次）$/;

  const shortDir = sessionDirOfLength(base.length + path.sep.length + 1);
  const probe = await diagnoseAt(shortDir);
  assert.equal(probe.raw.includes(`失败记录在 ${probe.retained}；`), true);
  const suffix = probe.retained.length - shortDir.length;

  const pathFitsAlone = TEXT_LIMIT - `${prefix}失败记录在 ；`.length;
  const overByTail = await diagnoseAt(sessionDirOfLength(pathFitsAlone - suffix));
  assert.equal(`${prefix}失败记录在 ${overByTail.retained}；`.length, TEXT_LIMIT);
  assert.match(overByTail.tail, shortTail);
  assert.equal(overByTail.full.length > TEXT_LIMIT, true);
  assert.equal(overByTail.raw, overByTail.relative);

  const longestFull = TEXT_LIMIT - `${prefix}失败记录在 ；${overByTail.tail}`.length;
  const atLimit = await diagnoseAt(sessionDirOfLength(longestFull - suffix));
  assert.match(atLimit.tail, shortTail);
  assert.equal(atLimit.raw.length, TEXT_LIMIT);
  assert.equal(atLimit.raw, atLimit.full);

  const oneOver = await diagnoseAt(sessionDirOfLength(longestFull + 1 - suffix));
  assert.match(oneOver.tail, shortTail);
  assert.equal(`${prefix}失败记录在 ${oneOver.retained}；`.length <= TEXT_LIMIT, true);
  assert.equal(oneOver.raw, oneOver.relative);
});

test('an over-limit Pi failure path stays locatable relative to the session directory', async t => {
  const logRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'mousecrew-pi-handoff-logbook-'));
  t.after(() => fs.rmSync(logRoot, { recursive: true, force: true }));
  const book = new LogBook(logRoot);
  t.after(() => book.close());
  const rawLogs = [];
  const state = fixture(t, {
    sessionDirSegments: Array.from({ length: 7 }, () => 's'.repeat(60)),
    log: message => {
      rawLogs.push(message);
      book.append({ agent: 'pi-window', kind: 'agent', text: message }, { mirror: false });
    },
  });
  const { record, proc } = await startPromptedFork(state);
  proc.say({ type: 'agent_settled' });
  await new Promise(resolve => setImmediate(resolve));
  const retained = failureFiles(state)[0];
  const relative = path.join(FAILURE_DIRECTORY, path.basename(retained));
  const rawDiagnostic = rawLogs.find(line => line.includes('交接预写分叉诊断'));
  const persisted = fs.readFileSync(path.join(logRoot, FILE_NAME), 'utf8').trim().split('\n')
    .map(line => JSON.parse(line)).find(entry => entry.text.includes('交接预写分叉诊断'));
  assert.equal(retained.length > TEXT_LIMIT, true);
  assert.equal(rawDiagnostic.length <= TEXT_LIMIT, true);
  assert.equal(persisted.text, rawDiagnostic);
  assert.equal(persisted.text.includes(`失败记录相对窗口会话目录在 ${relative}`), true);
  assert.equal(persisted.text.includes(retained), false);
  assert.equal(fs.existsSync(record.root), false);
});

test('four failed Pi handoff forks keep only the latest three session records', async t => {
  const state = fixture(t);
  const expected = [];
  for (let index = 0; index < 4; index += 1) {
    state.setSession(`session-${index}`);
    const { proc, sessionContent } = await startPromptedFork(state);
    expected.push(sessionContent);
    proc.say({ type: 'agent_settled' });
    await new Promise(resolve => setImmediate(resolve));
    state.advance(1000);
  }

  const retained = failureFiles(state);
  assert.equal(retained.length, 3);
  assert.deepEqual(retained.map(file => fs.readFileSync(file, 'utf8')), expected.slice(-3));
});

test('windows with delimiter-related ids sharing a Pi session directory retain separate records', async t => {
  const sharedRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'mousecrew-pi-shared-failures-'));
  t.after(() => fs.rmSync(sharedRoot, { recursive: true, force: true }));
  const sessionDir = path.join(sharedRoot, 'sessions');
  const parent = fixture(t, { id: 'window', sessionDir });
  const child = fixture(t, { id: 'window--child', sessionDir });
  const expected = new Map([[parent, []], [child, []]]);
  for (let index = 0; index < 4; index += 1) {
    for (const state of [parent, child]) {
      state.setSession(`${state.cfg.id}-${index}`);
      const { proc, sessionContent } = await startPromptedFork(state);
      expected.get(state).push(sessionContent);
      proc.say({ type: 'agent_settled' });
      await new Promise(resolve => setImmediate(resolve));
      state.advance(1000);
    }
  }

  const all = failureFiles(parent);
  const contents = all.map(file => fs.readFileSync(file, 'utf8'));
  assert.equal(all.length, 6);
  for (const state of [parent, child]) {
    const retained = contents.filter(content => expected.get(state).includes(content));
    assert.deepEqual(retained, expected.get(state).slice(-3));
    const reported = state.logs
      .map(line => line.match(/失败记录在 ([^；]+)；/)?.[1])
      .filter(Boolean)
      .slice(-3);
    assert.equal(reported.length, 3);
    for (const file of reported) assert.equal(fs.existsSync(file), true);
  }
});

test('each retained Pi failure record carries the reason and detail reported for that failure', async t => {
  const failures = [];
  const state = fixture(t, { onFailure: failure => failures.push(failure) });
  const directory = path.join(state.cfg.pi.sessionDir, FAILURE_DIRECTORY);
  fs.mkdirSync(directory, { recursive: true });
  const legacy = path.join(directory, 'pi%2Dwindow--2020-01-01T00-00-00-000Z-legacy.jsonl');
  fs.writeFileSync(legacy, '{"type":"session","id":"legacy","version":3}\n');
  const causeFile = file => `${file.slice(0, -'.jsonl'.length)}.json`;
  const latestPair = () => {
    const files = failureFiles(state);
    const newest = files[files.length - 1];
    return {
      newest,
      cause: JSON.parse(fs.readFileSync(causeFile(newest), 'utf8')),
      reported: (({ reason, detail }) => ({ reason, detail }))(failures[failures.length - 1]),
    };
  };

  state.setSession('session-a');
  const invalid = await startPromptedFork(state);
  invalid.proc.say({ type: 'agent_settled' });
  await new Promise(resolve => setImmediate(resolve));
  const invalidPair = latestPair();
  assert.deepEqual(invalidPair.cause, invalidPair.reported);
  const firstPair = [path.basename(invalidPair.newest), path.basename(causeFile(invalidPair.newest))];
  assert.deepEqual(fs.readdirSync(directory).filter(name => !name.includes('-legacy')).sort(),
    firstPair.slice().sort());
  state.advance(1000);

  state.setSession('session-b');
  const exited = await startPromptedFork(state);
  exited.proc.emit('close', 7);
  await new Promise(resolve => setImmediate(resolve));
  const exitPair = latestPair();
  assert.deepEqual(exitPair.cause, exitPair.reported);
  state.advance(1000);

  state.setSession('session-c');
  const errored = await startPromptedFork(state);
  const secretPath = path.join(state.root, 'secret-session.jsonl');
  const forkError = new Error('fixture fork error');
  forkError.code = secretPath;
  errored.proc.emit('error', forkError);
  await new Promise(resolve => setImmediate(resolve));
  const errorPair = latestPair();
  assert.equal(errorPair.reported.detail, secretPath);
  assert.deepEqual(errorPair.cause, { reason: errorPair.reported.reason, detail: 'unknown' });
  state.advance(1000);

  state.setSession('session-d');
  const clean = await startPromptedFork(state);
  clean.proc.emit('close', 0);
  await new Promise(resolve => setImmediate(resolve));
  const cleanPair = latestPair();
  assert.deepEqual(cleanPair.cause, cleanPair.reported);

  const retained = failureFiles(state);
  assert.equal(fs.existsSync(legacy), false);
  for (const name of firstPair) assert.equal(fs.existsSync(path.join(directory, name)), false);
  assert.equal(retained.length, 3);
  assert.equal(fs.readdirSync(directory).filter(name => name.endsWith('.json')).length, 3);
  for (const name of fs.readdirSync(directory)) {
    assert.equal(fs.readFileSync(path.join(directory, name), 'utf8').includes(secretPath), false);
  }
  if (process.platform !== 'win32') {
    for (const file of retained) assert.equal(fs.statSync(causeFile(file)).mode & 0o777, 0o600);
  }
});

test('a failure-reason write error keeps no session copy for that failure', async t => {
  const failures = [];
  const state = fixture(t, {
    onFailure: failure => failures.push(failure),
    fs: {
      ...fs,
      writeFileSync(file, data, options) {
        if (typeof file === 'string' && file.endsWith('.json')) {
          const error = new Error('fixture reason write failed');
          error.code = 'EIO';
          throw error;
        }
        return fs.writeFileSync(file, data, options);
      },
    },
  });
  const { record, proc } = await startPromptedFork(state);
  proc.say({ type: 'agent_settled' });
  await new Promise(resolve => setImmediate(resolve));

  assert.deepEqual(failureFiles(state), []);
  const directory = path.join(state.cfg.pi.sessionDir, FAILURE_DIRECTORY);
  assert.deepEqual(fs.readdirSync(directory).filter(name => name.endsWith('.json')), []);
  assert.equal(state.logs.filter(line => line.includes('交接预写失败记录没留成：EIO')).length, 1);
  assert.equal(state.logs.some(line => line.includes('交接预写分叉诊断')), true);
  assert.equal(failures.length, 1);
  assert.equal(fs.existsSync(record.root), false);
});

test('a Pi fork exit before get_state retains an unreported session file and names an empty root', async t => {
  const state = fixture(t);
  assert.equal(state.subject.start(state.runtime), true);
  const record = state.subject.record;
  const proc = record.proc;
  const sessionFile = path.join(record.root, 'sessions', 'unreported.jsonl');
  const sessionContent = '{"type":"session","id":"unreported","version":3}\n';
  fs.mkdirSync(path.dirname(sessionFile), { recursive: true });
  fs.writeFileSync(sessionFile, sessionContent);
  proc.emit('close', 1);
  await new Promise(resolve => setImmediate(resolve));

  const retained = failureFiles(state);
  assert.equal(retained.length, 1);
  assert.equal(fs.readFileSync(retained[0], 'utf8'), sessionContent);
  assert.equal(state.logs.some(line => line.includes(`失败记录在 ${retained[0]}`)), true);
  assert.equal(fs.existsSync(record.root), false);

  const empty = fixture(t);
  assert.equal(empty.subject.start(empty.runtime), true);
  const emptyRoot = empty.subject.record.root;
  empty.subject.record.proc.emit('close', 1);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(failureFiles(empty).length, 0);
  assert.equal(empty.logs.some(line => line.includes('没有会话记录可留')), true);
  assert.equal(fs.existsSync(emptyRoot), false);
});

test('a Pi fork exit retains its session record before private cleanup', async t => {
  const failures = [];
  const state = fixture(t, { onFailure: failure => failures.push(failure) });
  const { record, proc, sessionContent } = await startPromptedFork(state);
  proc.emit('close', 7);
  await new Promise(resolve => setImmediate(resolve));

  const retained = failureFiles(state);
  assert.equal(retained.length, 1);
  assert.equal(fs.readFileSync(retained[0], 'utf8'), sessionContent);
  assert.equal(fs.existsSync(record.root), false);
  assert.deepEqual(failures.map(({ reason, detail }) => ({ reason, detail })),
    [{ reason: 'prewrite_exited', detail: 'EXIT_7' }]);
});

test('a failure handler exception keeps private details out of the real Pi prewrite diagnostics', async t => {
  let calls = 0;
  const state = fixture(t, { onFailure() { calls++; throw new SyntaxError('PRIVATE-JSON-FRAGMENT'); } });
  const { proc } = await startPromptedFork(state);
  proc.emit('close', 7);
  await new Promise(resolve => setImmediate(resolve));
  const reported = state.logs.filter(line => line.includes('交接预写失败处理没成'));
  assert.equal(calls, 1);
  assert.equal(reported.length, 1);
  assert.doesNotMatch(reported[0], /PRIVATE-JSON-FRAGMENT/);
  assert.match(reported[0], /SyntaxError/);
  assert.equal(state.subject.record, null);
});

test('a failure-record write error logs once without blocking failure reporting or diagnostics', async t => {
  const failures = [];
  const state = fixture(t, { onFailure: failure => failures.push(failure) });
  fs.writeFileSync(path.join(state.cfg.pi.sessionDir, FAILURE_DIRECTORY), 'not a directory');
  const { record, proc } = await startPromptedFork(state);
  proc.say({ type: 'agent_settled' });
  await new Promise(resolve => setImmediate(resolve));

  assert.equal(state.logs.filter(line => line.includes('交接预写失败记录没留成')).length, 1);
  assert.equal(state.logs.some(line => line.includes('交接预写分叉诊断')), true);
  assert.equal(state.logs.some(line => line.includes('code=INVALID_HANDOFF')), true);
  assert.equal(failures.length, 1);
  assert.equal(fs.existsSync(record.root), false);
});

test('discarding a Pi handoff fork with a session record leaves no failure copy', async t => {
  const state = fixture(t);
  const { record } = await startPromptedFork(state);
  assert.equal(state.subject.discard('fixture discard'), true);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(fs.existsSync(record.root), false);
  assert.deepEqual(failureFiles(state), []);
});

test('a failed Pi handoff fork is cleaned up and never retried in the same session', t => {
  const failures = [];
  const state = fixture(t, { spawn: () => { throw new Error('fixture spawn failed'); },
    onFailure: failure => failures.push(failure) });

  assert.equal(state.subject.start(state.runtime), true);
  assert.equal(state.subject.record, null);
  assert.equal(state.subject.start(state.runtime), false);
  assert.equal(state.logs.filter(line => line.includes('交接预写分叉失败：子进程未完成')).length, 1);
  assert.deepEqual(state.tokens.created.map(row => row.id), ['pi-window']);
  assert.deepEqual(state.tokens.revoked, ['token-1']);
  assert.deepEqual(failures.map(({ reason, detail }) => ({ reason, detail })),
    [{ reason: 'prewrite_failed', detail: 'Error' }]);
});

test('preparation failure revokes a token allocated before spawn', t => {
  const failures = [];
  const state = fixture(t, { createMcpConfig: () => { throw new Error('rpc-secret-token'); },
    onFailure: failure => failures.push(failure) });
  assert.equal(state.subject.start(state.runtime), false);
  assert.deepEqual(state.tokens.revoked, ['token-1']);
  assert.equal(state.logs.some(line => line.includes('rpc-secret-token')), false);
  const failure = state.logs.findIndex(line => line.includes('name=Error') && line.includes('code=PREPARE_FAILED'));
  assert.notEqual(failure, -1);
  assert.match(state.logs[failure + 1], /交接预写分叉诊断：分叉没起来；最后一条回复以 未出现 结束；工具 没调过/);
  assert.deepEqual(failures.map(({ reason, detail }) => ({ reason, detail })),
    [{ reason: 'prewrite_prepare_failed', detail: 'Error' }]);
});

test('a Pi prewrite without a process-reported session file stays unattempted and starts later', t => {
  const failures = [];
  const state = fixture(t, { onFailure: failure => failures.push(failure) });
  state.runtime.currentSessionFile = () => null;

  assert.equal(state.subject.start(state.runtime), false);
  assert.equal(state.subject.attempted.has('session-a'), false);
  assert.equal(state.spawns.length, 0);
  assert.equal(state.tokens.created.length, 0);
  assert.deepEqual(failures, []);
  assert.equal(state.logs.some(line => line.includes('失败')), false);

  state.runtime.currentSessionFile = () => state.sourceFile;
  assert.equal(state.subject.start(state.runtime), true);
  assert.equal(state.subject.attempted.has('session-a'), true);
  assert.equal(state.spawns.length, 1);
  state.subject.destroy();
});

test('a handoff written before a non-zero fork exit is never adoptable or logged with stderr', async t => {
  const failures = [];
  const state = fixture(t, { onFailure: failure => failures.push(failure) });
  assert.equal(state.subject.start(state.runtime), true);
  const record = state.subject.record;
  const proc = record.proc;
  proc.stderr.write('secret-token-should-not-leak\n');
  proc.say({ type: 'response', command: 'get_state', success: true,
    data: { sessionId: record.sessionId, sessionFile: path.join(record.root, 'sessions', 'session.jsonl') } });
  await new Promise(resolve => setImmediate(resolve));
  proc.say({ type: 'agent_start' });
  proc.say({ type: 'message_end', message: {
    role: 'assistant', stopReason: 'stop', content: [{ type: 'text', text: workHandoff('EXIT') }],
  } });
  proc.say({ type: 'agent_settled' });
  proc.emit('close', 7);
  assert.equal(await state.subject.take(state.runtime, 1000), null);
  assert.equal(state.logs.some(line => line.includes('secret-token-should-not-leak')), false);
  assert.equal(state.logs.some(line => line.includes('code=EXIT_7')), true);
  assert.equal(fs.existsSync(record.root), false);
  assert.deepEqual(failures.map(({ reason, detail }) => ({ reason, detail })),
    [{ reason: 'prewrite_exited', detail: 'EXIT_7' }]);
});

test('session and compaction changes invalidate a fork, while a process-only restart does not', t => {
  const failures = [];
  const state = fixture(t, { onFailure: failure => failures.push(failure) });
  assert.equal(state.subject.start(state.runtime), true);
  const first = state.subject.record;
  assert.equal(state.subject.reconcile(state.runtime), true);
  assert.equal(state.subject.record, first, 'same session facts survive a foreground restart');

  state.setCompactions(3);
  assert.equal(state.subject.reconcile(state.runtime), false);
  assert.equal(state.subject.record, null);
  assert.equal(first.proc.killedWith, 'SIGTERM');
  assert.equal(fs.existsSync(first.root), false);

  state.setSession('session-b');
  assert.equal(state.subject.start(state.runtime), true);
  const second = state.subject.record;
  state.setSession('session-c');
  assert.equal(state.subject.reconcile(state.runtime), false);
  assert.equal(second.proc.killedWith, 'SIGTERM');
  assert.equal(state.logs.some(line => line.includes('分叉后发生过压缩')), true);
  assert.equal(state.logs.some(line => line.includes('会话已变')), true);
  assert.deepEqual(failures, []);
});

test('ready is reported once and only while the fork session facts still match', async t => {
  let readyCalls = 0;
  const state = fixture(t, { onReady: () => { readyCalls += 1; } });
  assert.equal(state.subject.start(state.runtime), true);
  assert.equal(state.subject.isReady(state.runtime), false);
  const record = await finishPrewrite(state);
  assert.equal(readyCalls, 1);
  assert.equal(state.subject.isReady(state.runtime), true);
  state.setCompactions(record.compactions + 1);
  assert.equal(state.subject.isReady(state.runtime), false);
});

test('waiting, configuration, and shutdown clean both writing and completed forks', async t => {
  const failures = [];
  let stallTimer;
  const timed = fixture(t, { stallMs: 10_000,
    setTimeout(fn, delay) {
      const timer = { fn, delay, cleared: false };
      if (delay === 10_000) stallTimer = timer;
      return timer;
    },
    clearTimeout(timer) { if (timer) timer.cleared = true; },
    onFailure: failure => failures.push(failure) });
  assert.equal(timed.subject.start(timed.runtime), true);
  const timedRecord = timed.subject.record;
  const waiting = timed.subject.take(timed.runtime);
  timed.advance(10_001);
  stallTimer.fn();
  assert.equal(await waiting, null);
  assert.equal(timed.subject.record, null);
  assert.equal(timedRecord.proc.killedWith, 'SIGTERM');
  assert.equal(fs.existsSync(timedRecord.root), false);
  assert.equal(timed.logs.some(line => line.includes('code=prewrite_stalled')), true);
  assert.deepEqual(failures.map(event => event.reason), ['prewrite_stalled']);

  const writingConfig = fixture(t);
  assert.equal(writingConfig.subject.start(writingConfig.runtime), true);
  const writingRecord = writingConfig.subject.record;
  writingConfig.subject.updateConfig({ ...writingConfig.cfg, model: 'changed' });
  assert.equal(writingConfig.subject.record, null);
  assert.equal(writingRecord.proc.killedWith, 'SIGTERM');
  assert.equal(fs.existsSync(writingRecord.root), false);

  const readyConfig = fixture(t);
  assert.equal(readyConfig.subject.start(readyConfig.runtime), true);
  const completedRecord = await finishPrewrite(readyConfig, 'CONFIG-READY');
  assert.equal(completedRecord, readyConfig.subject.record);
  readyConfig.subject.updateConfig({ ...readyConfig.cfg, model: 'changed' });
  assert.equal(readyConfig.subject.record, null);
  assert.equal(fs.existsSync(completedRecord.root), false);
  assert.deepEqual(failureFiles(readyConfig), []);

  const writingShutdown = fixture(t);
  assert.equal(writingShutdown.subject.start(writingShutdown.runtime), true);
  const shutdownWritingRecord = writingShutdown.subject.record;
  writingShutdown.subject.destroy();
  assert.equal(shutdownWritingRecord.proc.killedWith, 'SIGTERM');
  assert.equal(fs.existsSync(shutdownWritingRecord.root), false);

  const readyShutdown = fixture(t);
  assert.equal(readyShutdown.subject.start(readyShutdown.runtime), true);
  const shutdownReadyRecord = await finishPrewrite(readyShutdown, 'SHUTDOWN-READY');
  readyShutdown.subject.destroy();
  assert.equal(readyShutdown.subject.record, null);
  assert.equal(fs.existsSync(shutdownReadyRecord.root), false);
});

test('Pi watches silence and total time from start without waiting for take', async t => {
  const timers = [];
  const failures = [];
  const setTimer = (fn, delay) => {
    const timer = { fn, delay, cleared: false };
    timers.push(timer);
    return timer;
  };
  const clearTimer = timer => { if (timer) timer.cleared = true; };
  const state = fixture(t, { stallMs: 10, timeoutMs: 30,
    setTimeout: setTimer, clearTimeout: clearTimer,
    onFailure: failure => failures.push(failure) });
  assert.equal(state.subject.start(state.runtime), true);
  const firstSilence = timers.find(timer => timer.delay === 10);
  const total = timers.find(timer => timer.delay === 30);
  assert.ok(firstSilence);
  assert.ok(total);
  state.processes[0].stdout.write('{"type":"fixture-progress"}\n');
  const secondSilence = timers.at(-1);
  assert.equal(firstSilence.cleared, true);
  assert.equal(secondSilence.delay, 10);
  assert.equal(total.cleared, false);

  total.fn();
  assert.equal(state.subject.record, null);
  assert.equal(secondSilence.cleared, true);
  assert.deepEqual(failures.map(event => event.reason), ['prewrite_timeout']);
});

test('AgentManager exposes the assembled side-thread reader to existing Pi prewrites', async t => {
  const state = fixture(t);
  state.cfg.autoWash = { enabled: true, by: 'tokens', limit: 200_000 };
  const manager = new AgentManager([state.cfg]);
  const rows = [{ name: '记忆库整理', owner: 'worker', goal: '继续实现' }];
  manager.setHandoffThreadRows(async () => rows);
  assert.deepEqual(await manager._handoffPrewrites.get(state.cfg.id).openThreadRows(), rows);
});

test('AgentManager starts Pi prewrite while busy but waits for idle before washing', async t => {
  const state = fixture(t);
  state.cfg.autoWash = { enabled: true, by: 'tokens', limit: 200_000 };
  const manager = new AgentManager([state.cfg]);
  let tokens = 169_999;
  let archive = false;
  let starts = 0;
  let claims = 0;
  let attempted = false;
  const prewrite = {
    reconcile() {},
    start() {
      if (attempted) return false;
      attempted = true;
      starts += 1;
      return true;
    },
    isReady: () => true,
  };
  manager._handoffPrewrites.set(state.cfg.id, prewrite);
  const runtime = manager.runtime(state.cfg.id);
  runtime.state = 'busy';
  runtime.canArchive = () => archive;
  runtime.currentSessionHasContent = () => true;
  runtime.beginSessionChange = () => ({});
  runtime.claimAutoWash = () => { claims += 1; return { ok: false, reason: 'already_attempted' }; };
  runtime.endSessionChange = () => {};
  runtime.status = () => ({ sessionId: 'session-a', compactions: 0, context: { tokens } });
  const check = async () => {
    runtime.emit('context', { tokens });
    await new Promise(resolve => setImmediate(resolve));
  };

  await check();
  assert.equal(starts, 0);
  tokens = 170_000;
  await check();
  assert.equal(starts, 1);
  assert.equal(claims, 0);
  await check();
  assert.equal(starts, 1, 'the session attempt owner prevents a second fork');
  assert.equal(claims, 0);
  runtime.state = 'idle';
  archive = true;
  tokens = 200_000;
  await check();
  assert.equal(starts, 1);
  assert.equal(claims, 1);
});

test('AgentManager keeps Claude handoff prewrite behind the idle gate', async t => {
  const state = fixture(t);
  state.cfg.runner = 'claude';
  state.cfg.autoWash = { enabled: true, by: 'tokens', limit: 150_000 };
  const manager = new AgentManager([state.cfg]);
  let starts = 0;
  const runtime = manager.runtime(state.cfg.id);
  runtime.state = 'busy';
  runtime.canArchive = () => true;
  runtime.currentSessionHasContent = () => true;
  runtime.status = () => ({ sessionId: 'session-a', context: { tokens: 120_000 } });
  manager._handoffPrewrites.set(state.cfg.id, {
    reconcile() {}, start() { starts += 1; return true; }, isReady: () => false,
  });

  runtime.emit('context', { tokens: 120_000 });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(starts, 0);
  runtime.state = 'idle';
  runtime.emit('context', { tokens: 120_000 });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(starts, 1);
});

test('AgentManager starts compaction prewrite at Pi line and uses ready work at the next idle check', async t => {
  const state = fixture(t);
  state.cfg.autoWash = { enabled: true, by: 'compactions', limit: 2 };
  let loads = 0;
  const manager = new AgentManager([state.cfg], {
    packageDirectoryForCommand: () => '/fixture/pi-package',
    loadPiModule: () => {
      loads += 1;
      return { DEFAULT_COMPACTION_SETTINGS: { reserveTokens: 16_384 } };
    },
  });
  let starts = 0;
  let ready = false;
  let claims = 0;
  const status = { sessionId: 'session-a', compactions: 0,
    context: { window: 200_000, tokens: 83_616 } };
  const prewrite = {
    reconcile() {},
    start() { starts += 1; return starts === 1; },
    isReady: () => ready,
  };
  manager._handoffPrewrites.set(state.cfg.id, prewrite);
  const runtime = idleWashRuntime(state.cfg, status, () => { claims += 1; });
  manager.instances.set(state.cfg.id, runtime);

  await runAutoWashCheck(manager, state.cfg.id, runtime);
  assert.equal(starts, 0);
  status.compactions = 1;
  status.context.tokens -= 1;
  await runAutoWashCheck(manager, state.cfg.id, runtime);
  assert.equal(starts, 0);
  status.context.tokens += 1;
  await runAutoWashCheck(manager, state.cfg.id, runtime);
  assert.equal(starts, 1);
  assert.equal(claims, 0);
  assert.equal(loads, 1, 'the actual Pi default is cached for this config');

  ready = true;
  runtime.state = 'busy';
  await runAutoWashCheck(manager, state.cfg.id, runtime);
  assert.equal(claims, 0);
  runtime.state = 'idle';
  await runAutoWashCheck(manager, state.cfg.id, runtime);
  assert.equal(claims, 1);
});

test('a ready callback rechecks an already-idle compaction window immediately', async t => {
  const state = fixture(t);
  state.cfg.autoWash = { enabled: true, by: 'compactions', limit: 2 };
  const manager = new AgentManager([state.cfg], {
    packageDirectoryForCommand: () => '/fixture/pi-package',
    loadPiModule: () => ({ DEFAULT_COMPACTION_SETTINGS: { reserveTokens: 16_384 } }),
  });
  const onReady = manager._handoffPrewrites.get(state.cfg.id).onReady;
  let claims = 0;
  const status = { sessionId: 'session-a', compactions: 1,
    context: { window: 200_000, tokens: 83_616 } };
  manager._handoffPrewrites.set(state.cfg.id, {
    reconcile() {}, start() { return false; }, isReady: () => true,
  });
  const runtime = idleWashRuntime(state.cfg, status, () => { claims += 1; });
  manager.instances.set(state.cfg.id, runtime);

  onReady();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(claims, 1);
});

test('an unreadable Pi default is cached, redacted, and never guessed', async t => {
  const state = fixture(t);
  state.cfg.autoWash = { enabled: true, by: 'compactions', limit: 2 };
  let loads = 0;
  const manager = new AgentManager([state.cfg], {
    packageDirectoryForCommand: () => '/fixture/pi-package',
    loadPiModule: () => {
      loads += 1;
      throw new Error('secret-package-path');
    },
  });
  const logs = [];
  manager.on('log', event => logs.push(event.message));
  let starts = 0;
  manager._handoffPrewrites.set(state.cfg.id, {
    reconcile() {}, start() { starts += 1; }, isReady: () => false,
  });
  const status = { sessionId: 'session-a', compactions: 1,
    context: { window: 200_000, tokens: 200_000 } };
  const runtime = idleWashRuntime(state.cfg, status, () => {});
  manager.instances.set(state.cfg.id, runtime);

  await runAutoWashCheck(manager, state.cfg.id, runtime);
  await runAutoWashCheck(manager, state.cfg.id, runtime);
  assert.equal(loads, 1);
  assert.equal(starts, 0);
  assert.equal(logs.filter(line => line.includes('Pi 压缩线读取失败')).length, 1);
  assert.equal(logs.some(line => line.includes('secret-package-path')), false);
});

test('token windows ignore ready state until their original wash threshold', async t => {
  const state = fixture(t);
  state.cfg.autoWash = { enabled: true, by: 'tokens', limit: 200_000 };
  const manager = new AgentManager([state.cfg]);
  let claims = 0;
  const status = { sessionId: 'session-a', compactions: 1, context: { tokens: 199_999 } };
  manager._handoffPrewrites.set(state.cfg.id, {
    reconcile() {}, start() { return false; }, isReady: () => true,
  });
  const runtime = idleWashRuntime(state.cfg, status, () => { claims += 1; });
  manager.instances.set(state.cfg.id, runtime);

  await runAutoWashCheck(manager, state.cfg.id, runtime);
  assert.equal(claims, 0);
  status.context.tokens = 200_000;
  await runAutoWashCheck(manager, state.cfg.id, runtime);
  assert.equal(claims, 1);
});

test('a final compaction invalidates ready work and uses the existing threshold path once', async t => {
  const state = fixture(t);
  state.cfg.autoWash = { enabled: true, by: 'compactions', limit: 2 };
  const manager = new AgentManager([state.cfg], {
    packageDirectoryForCommand: () => '/fixture/pi-package',
    loadPiModule: () => ({ DEFAULT_COMPACTION_SETTINGS: { reserveTokens: 16_384 } }),
  });
  let ready = true;
  let discards = 0;
  let claims = 0;
  const status = { sessionId: 'session-a', compactions: 2,
    context: { window: 200_000, tokens: 60_000 } };
  manager._handoffPrewrites.set(state.cfg.id, {
    reconcile() { ready = false; discards += 1; },
    start() { return false; },
    isReady: () => ready,
  });
  const runtime = idleWashRuntime(state.cfg, status, () => { claims += 1; });
  manager.instances.set(state.cfg.id, runtime);

  await runAutoWashCheck(manager, state.cfg.id, runtime);
  assert.equal(discards, 1);
  assert.equal(claims, 1);
});

test('a prewrite that fails before start does not claim the wash', async t => {
  const state = fixture(t);
  state.cfg.autoWash = { enabled: true, by: 'tokens', limit: 200_000 };
  const manager = new AgentManager([state.cfg]);
  let claims = 0;
  let starts = 0;
  manager._handoffPrewrites.set(state.cfg.id, {
    reconcile() {},
    start() { starts += 1; return false; },
  });
  const runtime = {
    cfg: state.cfg, state: 'idle', sessions: [], canArchive: () => true,
    currentSessionHasContent: () => true,
    claimAutoWash: () => { claims += 1; return { ok: true }; },
    status: () => ({ sessionId: 'session-nonzero', compactions: 0, context: { tokens: 170_000 } }),
  };
  manager.instances.set(state.cfg.id, runtime);
  manager._scheduleAutoWash(state.cfg.id, runtime);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(starts, 1);
  assert.equal(claims, 0);
});

test('real runtime can reclaim the wash after a nonzero prewrite exit', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mousecrew-real-runtime-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const cfg = normalizeAgent({
    id: 'pi-window', transport: 'local', runner: 'pi', workDir: root,
    compactKind: 'work', idleTimeoutMs: 60_000, turnIdleMs: 60_000, turnHardMs: 120_000,
    autoWash: { enabled: true, by: 'tokens', limit: 200_000 },
    pi: { command: ['pi-fixture'], provider: 'provider-a', model: 'model-a',
      sessionDir: path.join(root, 'sessions'), extensions: [], args: [] },
  });
  fs.writeFileSync(path.join(root, 'session_pi-window.json'), JSON.stringify({
    sessionId: 'session-a', localSessionId: 'local-a', sessionMessages: 1,
    sessions: [{ localSessionId: 'local-a', sessionId: 'session-a', title: 'A',
      startedAt: '2026-01-01T00:00:00.000Z', lastActiveAt: '2026-01-01T00:00:00.000Z',
      runner: 'pi', sessionMessages: 1 }],
  }));
  fs.mkdirSync(cfg.pi.sessionDir, { recursive: true });
  fs.writeFileSync(path.join(cfg.pi.sessionDir, 'session-a.jsonl'), '{"type":"session","id":"session-a","version":3}\n');
  let proc;
  const manager = new AgentManager([cfg], {
    dataDir: root, spawn: () => (proc = fakeProcess()),
    packageDirectoryForCommand: () => root,
  });
  const diagnostics = [];
  manager.on('log', event => diagnostics.push(event.message));
  const runtime = manager.runtime(cfg.id);
  runtime.ensureLocalSession();
  runtime.switchSession('local-a');
  const sourceFile = path.join(root, 'source.jsonl');
  fs.writeFileSync(sourceFile, `${JSON.stringify({ type: 'session', id: 'session-a', version: 3 })}\n${JSON.stringify({ type: 'message', id: 'm1', parentId: null, timestamp: '2026-01-01T00:00:01.000Z', message: { role: 'user', content: 'hello' } })}\n`);
  runtime.currentSessionFile = () => sourceFile;
  manager.instances.set(cfg.id, runtime);
  const prewrite = manager._handoffPrewrites.get(cfg.id);
  assert.equal(prewrite.start(runtime), true, diagnostics.join(' | '));
  proc.say({ type: 'response', command: 'get_state', success: true,
    data: { sessionId: 'session-a', sessionFile: path.join(root, 'sessions', 'session-a.jsonl') } });
  await new Promise(resolve => setImmediate(resolve));
  proc.say({ type: 'agent_start' });
  proc.emit('close', 7);
  await new Promise(resolve => setImmediate(resolve));
  const token = runtime.beginSessionChange();
  assert.ok(token);
  assert.equal(runtime.claimAutoWash(token).ok, true);
});

test('AgentManager invalidates prewrite on the session and session reset listeners', t => {
  const state = fixture(t);
  state.cfg.autoWash = { enabled: true, by: 'tokens', limit: 200_000 };
  const manager = new AgentManager([state.cfg]);
  const runtime = manager.runtime(state.cfg.id);
  let discards = 0;
  manager._handoffPrewrites.set(state.cfg.id, { reconcile() {}, invalidateSession() { discards += 1; } });
  runtime.emit('session');
  runtime.emit('session:reset');
  assert.equal(discards, 2);
});

test('successful commit is not removed by a later session event, and config toggles keep attempts', t => {
  const state = fixture(t);
  state.cfg.autoWash = { enabled: true, by: 'tokens', limit: 200_000 };
  const manager = new AgentManager([state.cfg]);
  const prewrite = manager._handoffPrewrites.get(state.cfg.id);
  const record = { finalPaths: new Set(['/tmp/formal-handoff.md']), settled: true, access: null,
    root: path.join(state.root, 'root'), proc: null };
  prewrite.record = record;
  assert.equal(prewrite.invalidateSession(), false);
  assert.equal(prewrite.record, record);
  assert.equal(prewrite.used(record), true);
  assert.equal(prewrite.record, null);
  prewrite.record = record;
  manager._syncHandoffPrewrite({ ...state.cfg, autoWash: { enabled: false, by: 'tokens' } });
  manager._syncHandoffPrewrite(state.cfg);
  assert.equal(manager._handoffAttempts.get(state.cfg.id).has('session-a'), false);
  manager._handoffAttempts.get(state.cfg.id).add('session-a');
  manager._syncHandoffPrewrite({ ...state.cfg, autoWash: { enabled: false, by: 'tokens' } });
  manager._syncHandoffPrewrite(state.cfg);
  assert.equal(manager._handoffAttempts.get(state.cfg.id).has('session-a'), true);
});

test('discard after commit removes the unconsumed formal handoff', t => {
  const state = fixture(t);
  state.cfg.autoWash = { enabled: true, by: 'tokens', limit: 200_000 };
  const manager = new AgentManager([state.cfg]);
  const prewrite = manager._handoffPrewrites.get(state.cfg.id);
  const finalPath = path.join(state.root, 'work', '.mousecrew', 'handoff', state.cfg.id, 'failed.md');
  fs.mkdirSync(path.dirname(finalPath), { recursive: true });
  fs.writeFileSync(finalPath, 'unconsumed');
  const record = { finalPaths: new Set([finalPath]), settled: true, access: null,
    root: path.join(state.root, 'root'), proc: null };
  prewrite.record = record;
  assert.equal(prewrite.discard('switch failed'), true);
  assert.equal(fs.existsSync(finalPath), false);
  assert.equal(prewrite.record, null);
});

test('removing a window clears its manager attempt table', t => {
  const state = fixture(t);
  state.cfg.autoWash = { enabled: true, by: 'tokens', limit: 200_000 };
  const manager = new AgentManager([state.cfg]);
  manager._handoffAttempts.get(state.cfg.id).add('session-a');
  const runtime = manager.runtime(state.cfg.id);
  runtime.canArchive = () => true;
  assert.equal(manager.remove(state.cfg.id), true);
  assert.equal(manager._handoffAttempts.has(state.cfg.id), false);
});

test('unclaimed thread lines from this session’s compact blocks reach the fork prompt', async t => {
  const state = fixture(t, {
    permissions: 'ask',
    now: Date.parse('2026-10-01T01:00:59.000Z'),
    openThreadRows: async () => [
      { name: '记忆库整理', owner: 'worker', goal: '把换窗交接改成 App 存盘', status: 'doing' },
    ],
  });
  const compactDir = path.join(state.cfg.workDir, '.mousecrew', 'compact', state.cfg.id);
  fs.mkdirSync(compactDir, { recursive: true });
  const withPending = path.join(compactDir, 'pending.md');
  const noPending = path.join(compactDir, 'clean.md');
  fs.writeFileSync(withPending, [
    '## 标题', '甲', '', '## 手上的事·详情', 'd1', '',
    '## 归线',
    '记忆库整理｜把会话索引落到了线上 （待认领）',
    '新：还没影的事｜顺了个头 （待认领）',
    '记忆库整理｜已归上行的一行',
  ].join('\n'));
  fs.writeFileSync(noPending, '## 手上的事·详情\n没有归线节\n');
  fs.utimesSync(withPending, new Date('2026-10-01T01:00:20.000Z'), new Date('2026-10-01T01:00:20.000Z'));
  fs.utimesSync(noPending, new Date('2026-10-01T01:00:30.000Z'), new Date('2026-10-01T01:00:30.000Z'));

  assert.equal(state.subject.start(state.runtime), true);
  const proc = state.processes[0];
  reportForkSession(state.subject.record, proc);
  await new Promise(resolve => setImmediate(resolve));
  await new Promise(resolve => setImmediate(resolve));
  const prompt = proc.writes[1].message;
  assert.match(prompt, /## 压缩块里待认领的归线/);
  assert.match(prompt, /记忆库整理｜把会话索引落到了线上 （待认领）/);
  assert.match(prompt, /新：还没影的事｜顺了个头 （待认领）/);
  assert.equal(prompt.includes('已归上行的一行'), false, 'matched lines do not travel');
  await state.subject.destroy?.();
  t.after(() => state.subject.destroy?.());
});

test('a session with no unclaimed lines keeps the fork prompt byte-identical', async t => {
  const state = fixture(t, {
    permissions: 'ask',
    now: Date.parse('2026-10-01T01:00:59.000Z'),
    openThreadRows: async () => [
      { name: '记忆库整理', owner: 'worker', goal: 'g', status: 'doing' },
    ],
  });
  const compactDir = path.join(state.cfg.workDir, '.mousecrew', 'compact', state.cfg.id);
  fs.mkdirSync(compactDir, { recursive: true });
  const clean = path.join(compactDir, 'clean.md');
  fs.writeFileSync(clean, '## 手上的事·详情\n没有归线节\n');
  fs.utimesSync(clean, new Date('2026-10-01T01:00:30.000Z'), new Date('2026-10-01T01:00:30.000Z'));

  assert.equal(state.subject.start(state.runtime), true);
  const proc = state.processes[0];
  reportForkSession(state.subject.record, proc);
  await new Promise(resolve => setImmediate(resolve));
  await new Promise(resolve => setImmediate(resolve));
  const prompt = proc.writes[1].message;
  assert.equal(prompt.includes('压缩块里待认领的归线'), false,
    'no pending lines means no pasted section at all');
});

// 记忆库关着的纯陪伴窗口，预写只问开场那份、只落 handoff.md，条目那份从不问。
test('记忆库关着：Pi 预写只问开场、只出 handoff.md，条目那份不问', async t => {
  const state = fixture(t);
  state.cfg.compactKind = 'companion';
  state.cfg.memory = { library: false, recall: true };
  assert.equal(state.subject.start(state.runtime), true);
  const { record } = state.subject;
  const proc = record.proc;
  reportForkSession(record, proc);
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(record.products.map(product => product.name), ['companion']);
  const prompts = () => proc.writes.filter(row => row.type === 'prompt');
  assert.equal(prompts().length, 1);
  assert.equal(prompts()[0].message.includes('mousecrew-memory-entries'), false);
  proc.say({ type: 'agent_start' });
  proc.say({ type: 'message_end', message: {
    role: 'assistant', stopReason: 'stop', content: [{ type: 'text', text: 'OPENING-ONLY' }],
  } });
  proc.say({ type: 'agent_settled' });
  setImmediate(() => proc.emit('close', 0));
  const ready = await state.subject.take(state.runtime, 10_000);
  assert.deepEqual([...ready.results.keys()], ['companion']);
  const { handoffPath } = ready.results.get('companion');
  assert.equal(path.basename(handoffPath), 'handoff.md');
  assert.match(fs.readFileSync(handoffPath, 'utf8'), /OPENING-ONLY/);
  assert.equal(proc.writes.filter(row => row.type === 'prompt').length, 1, '没有第二问');
});
