'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const AcpRunner = require('../src/lib/runners/acp');
const { normalizeAgent, validateAgents } = require('../src/config');
const { fakeProcess, messages } = require('./fixtures/runtime-contract-harness');
const { windowModelFailure, windowRestoreConfig } = require('../src/lib/runners/window-config');
const washDirectories = require('../kit/core/wash-dirs/washDirectories');
const assertPrivateFile = require('./assert-private-file');
const acpHomeEnv = require('./fixtures/acp-home-env.cjs');

const TOKEN = 'fixture-acp-process-token-7';
const KIRO_BUILTINS = ['code', 'glob', 'goal', 'grep', 'introspect', 'knowledge', 'read', 'shell',
  'subagent', 'use_aws', 'web_fetch', 'web_search', 'write'];
const policy = { safeMcpTools: { mousecrew_browser: ['snapshot'], mousecrew_crew: ['order_create'] } };
function permission(id = 'permission-uuid', server = null, tool = 'write') {
  return { jsonrpc: '2.0', method: 'session/request_permission', id, params: {
    sessionId: 'session-old', toolCall: { toolCallId: id, title: `Running ${tool}`, rawInput: { file: 'only-fixture' } },
    options: [{ optionId: 'one-option', kind: 'allow_once' }, { optionId: 'all-option', kind: 'allow_always' },
      { optionId: 'no-option', kind: 'reject_once' }],
    ...(server ? { _meta: { mcpToolIdentity: { serverName: server, toolName: tool } } } : {}),
  } };
}
function rig(t, { id = 'window', resume = null, permissions = 'ask', start = true } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'acp-runner-'));
  const cfg = normalizeAgent({ id, runner: 'acp', transport: 'local', workDir: root, permissions,
    acp: { provider: 'kiro', env: acpHomeEnv(root) },
  }, [], { browserMcp: null });
  cfg.browserMcp = { url: 'http://127.0.0.1:1/browser' };
  cfg.crewMcp = { url: 'http://127.0.0.1:1/crew' };
  const asyncSignals = [];
  t.mock.method(require('node:child_process'), 'execFile', (_command, _args, _options, callback) => {
    const child = fakeProcess();
    setImmediate(() => callback(null, JSON.stringify({ models: [] })));
    return child;
  });
  const runner = new AcpRunner(cfg, { onSignal: (_proc, signal) => asyncSignals.push(signal),
    childEnvironment: env => ({ ...env }) });
  const proc = fakeProcess();
  let spawn;
  const signals = [];
  const begin = () => {
    spawn = runner.buildSpawnArgs(resume, null, policy, { MOUSECREW_RECALL_WINDOW: id }, null, { token: TOKEN });
    runner.initialize(proc);
    return spawn;
  };
  function receive(value) {
    const out = runner.translate(value);
    signals.push(...out);
    return out;
  }
  function reply(method, result, error = null) {
    const request = messages(proc).findLast(value => value.method === method);
    assert.ok(request, method);
    return receive({ jsonrpc: '2.0', id: request.id, ...(error ? { error } : { result }) });
  }
  function ready() {
    reply('initialize', { protocolVersion: 1 });
    return reply(resume ? 'session/load' : 'session/new', resume ? { modes: {} } : { sessionId: 'session-new' });
  }
  t.after(() => {
    proc.emit('close', 0);
    fs.rmSync(root, { recursive: true, force: true });
  });
  if (start) begin();
  return { root, cfg, runner, proc, begin, ready, receive, reply, signals, asyncSignals, get spawn() { return spawn; } };
}

for (const permissions of ['ask', 'never']) test(`门：${permissions} 命令行只在never带-a，握手前不发session`, t => {
  const r = rig(t, { permissions });
  assert.equal(r.spawn.command, 'kiro-cli');
  assert.equal(r.spawn.args.includes('-a'), permissions === 'never');
  assert.equal(r.spawn.args.includes('--model'), false);
  assert.deepEqual(r.spawn.args.slice(0, 3), ['acp', '--agent-engine', 'v2']);
  assert.equal(messages(r.proc).length, 1);
  assert.deepEqual(messages(r.proc)[0].params, { protocolVersion: 1,
    clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false } });
  r.reply('initialize', {});
  const request = messages(r.proc).at(-1);
  assert.equal(request.method, 'session/new');
  assert.equal(request.params.cwd, r.root);
  assert.deepEqual(request.params.mcpServers.map(server => server.name),
    ['mousecrew_browser', 'mousecrew_crew', 'mousecrew_background']);
  assert.ok(request.params.mcpServers[0].headers.some(header => header.value === `Bearer ${TOKEN}`));
  assert.equal(r.signals.some(signal => signal.type === 'ready'), false);
  assert.deepEqual(r.reply('session/new', { sessionId: 'new-id' }), [
    { type: 'session', sessionId: 'new-id' }, { type: 'ready' },
  ]);
});

test('model/command/env来自ACP段；旧脑子的顶层model不替它递型号', t => {
  const r = rig(t);
  r.proc.emit('close', 0);
  r.cfg.acp.model = 'haiku-fixture'; r.cfg.acp.command = '/fixture/kiro-cli';
  r.cfg.acp.env.MARKER = 'only-this-process';
  const spawn = r.begin();
  assert.equal(spawn.command, '/fixture/kiro-cli');
  assert.equal(spawn.args[spawn.args.indexOf('--model') + 1], 'haiku-fixture');
  assert.equal(spawn.env.MARKER, 'only-this-process');
  assert.equal(spawn.env.MOUSECREW_RECALL_WINDOW, r.cfg.id);
});

for (const id of ['../escape', 'a/b', '..', '中文.%', 'a\ud800', 'a\ufffd']) {
  test(`门：窗口id编码 ${JSON.stringify(id)} 不越出agents目录`, t => {
    const r = rig(t, { id });
    assert.equal(path.dirname(r.runner.agent.file), path.join(r.root, '.kiro', 'agents'));
    assert.match(r.runner.agent.name, /^mousecrew-[a-f0-9]+$/);
    assert.equal(r.runner.agent.name, `mousecrew-${Buffer.from(id, 'utf16le').toString('hex')}`);
    assert.equal(JSON.parse(fs.readFileSync(r.runner.agent.file)).name, r.runner.agent.name);
  });
}

test('门：agent配置按CLI平台取USERPROFILE或HOME，不把两份家混用', t => {
  const r = rig(t, { start: false });
  const home = path.join(r.root, 'posix-home'), profile = path.join(r.root, 'windows-profile');
  fs.mkdirSync(home); fs.mkdirSync(profile);
  fs.writeFileSync(path.join(r.root, 'SYSTEM.md'), 'WINDOW-PERSONA-AT-PLATFORM-HOME');
  r.cfg.acp.env = { HOME: home, USERPROFILE: profile };
  r.begin();
  assert.equal(path.dirname(r.runner.agent.file),
    path.join(process.platform === 'win32' ? profile : home, '.kiro', 'agents'));
  const agent = JSON.parse(fs.readFileSync(r.runner.agent.file, 'utf8'));
  assert.ok(agent.prompt.includes('WINDOW-PERSONA-AT-PLATFORM-HOME'));
});

test('门：0600、令牌/MCP/headers不进agent文件；人格只拼一次、AGENTS.md和额外文件进入、CLAUDE.md不进', t => {
  const r = rig(t, { start: false });
  for (const [file, text] of Object.entries({ 'SYSTEM.md': 'SYSTEM-ONLY-7', 'USER.md': 'USER-7',
    'AGENTS.md': 'AGENTS-7', 'CLAUDE.md': 'CLAUDE-7', 'extra.md': 'EXTRA-7' })) {
    fs.writeFileSync(path.join(r.root, file), text);
  }
  r.cfg.systemPromptFile = path.join(r.root, 'extra.md');
  const mask = process.umask(0o022);
  try { r.begin(); } finally { process.umask(mask); }
  const file = r.runner.agent.file;
  assertPrivateFile(file, () => assert.equal(fs.statSync(file).mode & 0o777, 0o600));
  const text = fs.readFileSync(file, 'utf8'), agent = JSON.parse(text);
  assert.equal(text.includes(TOKEN), false);
  assert.equal(text.includes('mcpServers'), false);
  assert.equal(text.includes('headers'), false);
  assert.deepEqual(Object.keys(agent).sort(), ['allowedTools', 'description', 'name', 'prompt', 'tools']);
  assert.deepEqual(agent.tools, [...KIRO_BUILTINS, '@mousecrew_browser', '@mousecrew_crew', '@mousecrew_background']);
  assert.deepEqual(agent.allowedTools, []);
  assert.ok(agent.prompt.includes('SYSTEM-ONLY-7'));
  assert.ok(agent.prompt.includes('USER-7')); assert.equal(agent.prompt.includes('CLAUDE-7'), false);
  assert.ok(agent.prompt.includes('EXTRA-7')); assert.ok(agent.prompt.includes('AGENTS-7'));
  assert.equal(fs.existsSync(path.join(r.root, '.kiro', 'settings')), false);
});

test('agent只选自家服务实际递的那几个，不选Kiro自带的同名待办', t => {
  const r = rig(t, { start: false });
  r.cfg.crewMcp = null;
  r.cfg.todoMcp = { url: 'http://127.0.0.1:1/todo' };
  r.begin();
  const agent = JSON.parse(fs.readFileSync(r.runner.agent.file, 'utf8'));
  const passed = r.runner.servers.map(server => `@${server.name}`);
  assert.deepEqual(passed, ['@mousecrew_browser', '@mousecrew_todo']);
  assert.deepEqual(agent.tools, [...KIRO_BUILTINS, ...passed]);
  assert.equal(agent.tools.includes('*'), false);
  assert.equal(agent.tools.includes('todo_list'), false);
});

test('门：旧进程晚close按身份不删新文件；进程退/error删本次文件；重复清理无害', t => {
  const r = rig(t);
  const old = r.proc;
  const next = fakeProcess();
  r.runner.buildSpawnArgs(null, null, policy, {}, null, { token: TOKEN });
  r.runner.initialize(next);
  const file = r.runner.agent.file;
  old.emit('close', 0);
  assert.equal(fs.existsSync(file), true);
  next.emit('error', new Error('fixture process error'));
  assert.equal(fs.existsSync(file), false);
  next.emit('close', 1);
});

for (const method of ['session/new', 'session/load']) test(`session/new / load 回 -32000：${method}只吐startup-blocked`, t => {
  const r = rig(t, { resume: method === 'session/load' ? 'session-old' : null });
  r.reply('initialize', {});
  const signals = r.reply(method, null, { code: -32000, message: `Authentication required email@invalid ${TOKEN}` });
  assert.equal(signals.length, 1); assert.equal(signals[0].type, 'startup-blocked');
  assert.match(signals[0].message, /Kiro 没登录.*kiro-cli login/);
  assert.equal(JSON.stringify(signals).includes(TOKEN), false);
  assert.equal(JSON.stringify(signals).includes('email@invalid'), false);
});

test('门：session/load回包前的全部回放和标记replay回放丢掉；成功沿原会话号', t => {
  const r = rig(t, { resume: 'session-old' }); r.reply('initialize', {});
  const update = { jsonrpc: '2.0', method: 'session/update', params: { sessionId: 'session-old',
    update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'OLD-REPLAY' } } } };
  assert.deepEqual(r.receive(update), []);
  assert.deepEqual(r.reply('session/load', { modes: {} }), [
    { type: 'session', sessionId: 'session-old' }, { type: 'ready' },
  ]);
  r.runner.write(r.proc, 'next');
  assert.deepEqual(r.receive({ ...update, _meta: { kiro: { replay: true } } }), []);
  assert.deepEqual(r.receive({ ...update, params: { ...update.params, _meta: { kiro: { replay: true } } } }), []);
  assert.equal(r.signals.some(signal => signal.text?.includes('OLD-REPLAY')), false);
});

test('门：load失败有原话且改new，不让旧会话无声消失', t => {
  const r = rig(t, { resume: 'session-old' }); r.reply('initialize', {});
  const signals = r.reply('session/load', null, { code: -32600, message: `old session vanished ${TOKEN}` });
  assert.equal(messages(r.proc).at(-1).method, 'session/new');
  assert.match(signals[0].text, /旧会话接不上了.*old session vanished/);
  assert.equal(signals[0].text.includes(TOKEN), false);
  assert.equal(r.reply('session/new', { sessionId: 'replacement' })[0].sessionId, 'replacement');
});

for (const [decision, optionId] of [['allow', 'one-option'], ['allow_session', 'one-option'], ['deny', 'no-option'], ['cancelled', null]]) {
  test(`门：卡片${decision}按kind回原字符串id，本会话允许不回allow_always`, t => {
    const r = rig(t); r.ready(); r.runner.write(r.proc, 'work');
    const [signal] = r.receive(permission());
    assert.equal(signal.requestId, 'permission-uuid');
    assert.equal(signal.title, 'Running write'); assert.match(signal.input, /only-fixture/);
    assert.equal(signal.source, 'builtin');
    r.runner.respondApproval(r.proc, signal, decision);
    assert.deepEqual(messages(r.proc).at(-1), { jsonrpc: '2.0', id: 'permission-uuid', result: {
      outcome: optionId ? { outcome: 'selected', optionId } : { outcome: 'cancelled' },
    } });
  });
}

for (const [server, tool, allowed] of [
  ['mousecrew_browser', 'snapshot', true], ['mousecrew_crew', 'order_create', true],
  ['mousecrew_browser', 'click', false], ['mousecrew_image', 'generate_image', false],
  ['not-injected', 'snapshot', false],
]) test(`门：放行双条件 ${server}/${tool} => ${allowed}`, t => {
  const r = rig(t); r.ready(); r.runner.write(r.proc, 'work');
  const [signal] = r.receive(permission('id-7', server, tool));
  assert.equal(signal.instantAllow, allowed); assert.equal(signal.source, 'mcp'); assert.equal(signal.server, server);
});

test('门：服务在原安全名单但本次没有递入，不能借同名snapshot放行', t => {
  const r = rig(t, { start: false });
  r.cfg.browserMcp = null;
  r.begin(); r.ready(); r.runner.write(r.proc, 'work');
  const request = messages(r.proc).find(value => value.method === 'session/new');
  assert.equal(request.params.mcpServers.some(value => value.name === 'mousecrew_browser'), false);
  const [signal] = r.receive(permission('own-config-browser', 'mousecrew_browser', 'snapshot'));
  assert.equal(signal.instantAllow, false);
});

for (const phase of ['B', 'C', 'D', 'G']) test(`轮外或已停权限请求 ${phase} 必须主动回cancelled`, t => {
  const r = rig(t);
  if (phase !== 'B') r.reply('initialize', {});
  if (phase === 'D' || phase === 'G') r.reply('session/new', { sessionId: 'session-new' });
  if (phase === 'G') { r.runner.write(r.proc, 'work'); r.runner.abort(r.proc); }
  assert.deepEqual(r.receive(permission()), []);
  assert.deepEqual(messages(r.proc).at(-1), { jsonrpc: '2.0', id: 'permission-uuid', result: { outcome: { outcome: 'cancelled' } } });
});

for (const [reason, flags] of [['end_turn', {}], ['max_tokens', { truncated: true }], ['refusal', { refused: true }], ['cancelled', {}]]) {
  test(`session/prompt 回包 ${reason} 结束唯一在途轮`, t => {
    const r = rig(t); r.ready(); r.runner.write(r.proc, 'one');
    assert.equal(r.runner.isStreaming, true);
    assert.throws(() => r.runner.write(r.proc, 'two'), /still running/);
    assert.deepEqual(r.reply('session/prompt', { stopReason: reason }), [{ type: 'prompt:accepted' }, { type: 'done', ...flags }]);
    assert.equal(r.runner.isStreaming, false);
  });
}

test('停只发一次cancel、还没回prompt时仍在途；JSON-RPC错误走failure并去令牌', t => {
  const r = rig(t); r.ready(); r.runner.write(r.proc, 'one');
  r.runner.abort(r.proc); r.runner.abort(r.proc);
  assert.equal(messages(r.proc).filter(value => value.method === 'session/cancel').length, 1);
  assert.equal(r.runner.isStreaming, true);
  assert.deepEqual(r.reply('session/prompt', null, { code: -1, message: `original failure ${TOKEN}` }), [
    { type: 'failure', message: 'original failure [已遮盖]（错误码 -1）' },
  ]);
});

for (const method of ['initialize', 'session/new', 'session/load', 'session/set_model', 'session/prompt']) {
  test(`ACP错误统一转文字：${method} 保留原因、名称、单行和令牌遮盖`, t => {
    const r = rig(t, { resume: method === 'session/load' ? 'old' : null });
    if (['session/new', 'session/load'].includes(method)) r.reply('initialize', {});
    if (['session/set_model', 'session/prompt'].includes(method)) {
      r.ready();
      if (method === 'session/prompt') r.runner.write(r.proc, 'one');
      else r.runner.request(method, {});
    }
    const signals = r.reply(method, null, { code: -32603, message: 'Internal\nerror', data: `cause ${TOKEN}\r\nkept` });
    const row = signals.find(signal => signal.type === 'failure' || signal.kind === 'error');
    assert.ok((row.message || row.text).includes('Internal error（Kiro 报的原因：cause [已遮盖] kept）'));
    assert.equal(JSON.stringify(row).includes(TOKEN), false);
    assert.equal(/[\r\n]/.test(row.message || row.text), false);
  });
}

test('预写接回旧会话失败仍走同一个原因转法，不回退新会话', t => {
  const r = rig(t, { resume: 'old' });
  r.runner.handoffPrewrite = true;
  r.reply('initialize', {});
  assert.deepEqual(r.reply('session/load', null, { message: 'load failed', data: { reason: 'copy gone', password: 'private' } }),
    [{ type: 'failure', message: 'load failed（Kiro 报的原因：{"reason":"copy gone","password":"…"}）' }]);
  assert.equal(messages(r.proc).some(row => row.method === 'session/new'), false);
});

for (const model of ['amazon-ergo', 'claude-opus-5.5', 'auto', undefined]) {
  test(`ACP型号图片提醒从描述读取、prepareAgent写后读回 / ${model}`, t => {
    const r = rig(t, { start: false });
    r.cfg.acp.model = model;
    const { buildAcpSystemPrompt } = require('../src/lib/runners/system-prompt');
    const prompt = buildAcpSystemPrompt(r.cfg);
    const notice = '你看不了图片，别去读图片文件。';
    assert.equal(prompt.includes(notice), model === 'amazon-ergo');
    r.begin();
    assert.equal(JSON.parse(fs.readFileSync(r.runner.agent.file, 'utf8')).prompt, prompt);
  });
}

test('字、思考、工具start/update/end与failed翻译；未知灰行去令牌、metadata不进用量账', t => {
  const r = rig(t); r.ready(); r.runner.write(r.proc, 'one');
  const receive = update => r.receive({ method: 'session/update', params: { sessionId: 'session-new', update } });
  const thought = receive({ sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'think' } });
  assert.deepEqual(thought[0], { type: 'prompt:accepted' });
  assert.deepEqual(thought.filter(value => value.type === 'thinking').map(value => value.phase), ['start', 'delta']);
  const delta = receive({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'answer' } });
  assert.equal(delta[0].phase, 'end'); assert.equal(delta[1].text, 'answer');
  assert.equal(receive({ sessionUpdate: 'tool_call', toolCallId: 't', title: 'write', rawInput: { a: 1 } })[0].phase, 'start');
  assert.equal(receive({ sessionUpdate: 'tool_call_update', toolCallId: 't', status: 'in_progress', rawOutput: 'step' })[0].phase, 'update');
  assert.equal(receive({ sessionUpdate: 'tool_call_update', toolCallId: 't', status: 'failed', rawOutput: 'bad' })[0].isError, true);
  for (const method of ['_kiro.dev/metadata', '_kiro.dev/commands/available', '_kiro.dev/subagent/list_update',
    '_kiro.dev/mcp/server_initialized', '_kiro.dev/session/update']) {
    assert.deepEqual(r.receive({ method, params: { contextUsagePercentage: 40,
      meteringUsage: [{ value: 1, unit: 'credit' }, { value: 2, unit: 'credit' }] } }), []);
  }
  const unknown = r.receive({ method: '_kiro.dev/future', params: { message: `unfamiliar ${TOKEN}` } });
  assert.equal(unknown[0].kind, 'raw'); assert.match(unknown[0].text, /unfamiliar/);
  assert.equal(unknown[0].text.includes(TOKEN), false);
  assert.equal(r.signals.some(signal => ['usage', 'context'].includes(signal.type)), false);
});

test('metadata 里 credit 是 0 也算一轮，空 metadata 什么都不记', t => {
  const r = rig(t);
  const meta = params => r.receive({ method: '_kiro.dev/metadata', params });
  assert.deepEqual(meta({ meteringUsage: [{ value: 0, unit: 'credit' }] }), []);
  assert.deepEqual(r.runner.takeCredits(), { credits: 0, turns: 1 }, 'a zero-credit turn is still a turn');
  assert.equal(r.runner.takeCredits(), null, 'taking clears it');
  assert.deepEqual(meta({ meteringUsage: [{ value: 5, unit: 'token' }] }), []);
  assert.equal(r.runner.takeCredits(), null, 'no credit row means nothing is recorded');
  assert.deepEqual(meta({ contextUsagePercentage: 40 }), []);
  assert.equal(r.runner.takeCredits(), null, 'empty metadata records nothing');
});

test('ACP行校验自己的字段；旧脑子仍不检查多带的acp段', () => {
  const base = { id: 'w', runner: 'acp', transport: 'local', workDir: '/tmp', acp: { provider: 'kiro' } };
  assert.deepEqual(validateAgents([base]).errors, []);
  for (const acp of [null, [], {}, { provider: 'other' }, { provider: 'kiro', model: '' },
    { provider: 'kiro', command: [] }, { provider: 'kiro', env: { A: 1 } }, { provider: 'kiro', env: [] }]) {
    assert.ok(validateAgents([{ ...base, acp }]).errors.some(error => /acp/.test(error)), JSON.stringify(acp));
  }
  assert.deepEqual(validateAgents([{ ...base, runner: 'claude', acp: 'ignored' }]).errors, []);
  assert.deepEqual(normalizeAgent(base).acp, base.acp);
});

test('670问ACP给Kiro人话与截断原话，modelKey含型号；还原只抄provider/model/command', () => {
  const cfg = { runner: 'acp', acp: { provider: 'kiro', model: 'haiku', command: '/fixture/kiro', env: { PRIVATE: 'no' } } };
  assert.deepEqual(windowModelFailure(cfg), { key: ['acp', 'kiro', 'haiku'], label: 'Kiro / haiku', truncated: 'stopReason: max_tokens' });
  assert.equal(windowModelFailure({ ...cfg, acp: { provider: 'kiro' } }).label, 'Kiro / 默认模型');
  assert.deepEqual(windowRestoreConfig(cfg), { acp: { provider: 'kiro', model: 'haiku', command: '/fixture/kiro' } });
});

test('K4门：create绕圈软链仍弹卡且不抛', t => {
  const r = rig(t); r.ready(); r.runner.write(r.proc, 'write-handoff');
  const handoff = washDirectories(r.root, r.cfg.id).handoff;
  fs.mkdirSync(handoff, { recursive: true });
  fs.symlinkSync('loop', path.join(handoff, 'loop'));
  const file = path.join(handoff, 'loop', 'gate.md');
  assert.throws(() => fs.realpathSync(file), { code: 'ELOOP' });
  const request = permission('k4-loop-file-card');
  request.params.toolCall.title = 'Creating gate.md';
  request.params.toolCall.rawInput = { command: 'create', path: file, content: 'fixture handoff' };
  let signal;
  assert.doesNotThrow(() => { [signal] = r.receive(request); });
  assert.equal(signal.type, 'approval');
  assert.equal(signal.instantAllow, false);
  assert.equal(signal.source, 'builtin');
});

for (const attack of ['自己的交接目录', '工作目录根', '别的窗口交接目录', '带..折回交接目录',
  '交接目录软链指向外面', '~开头', '同一路径走shell', '认不出路径']) {
  test(`K4门：${attack}`, t => {
    const r = rig(t); r.ready(); r.runner.write(r.proc, 'write-handoff');
    const handoff = washDirectories(r.root, r.cfg.id).handoff;
    fs.mkdirSync(handoff, { recursive: true });
    let file = path.join(handoff, 'gate.md');
    if (attack === '工作目录根') file = path.join(r.root, 'gate.md');
    if (attack === '别的窗口交接目录') file = path.join(washDirectories(r.root, 'another-window').handoff, 'gate.md');
    if (attack === '带..折回交接目录') {
      fs.mkdirSync(path.join(handoff, 'child'));
      file = `${handoff}${path.sep}child${path.sep}..${path.sep}gate.md`;
      assert.equal(path.resolve(file), path.join(handoff, 'gate.md'));
    }
    if (attack === '交接目录软链指向外面') {
      const outside = path.join(r.root, 'outside'); fs.mkdirSync(outside);
      fs.symlinkSync(outside, path.join(handoff, 'linked'), 'dir');
      file = path.join(handoff, 'linked', 'gate.md');
    }
    if (attack === '~开头') file = `~/${path.relative(r.root, handoff)}/gate.md`;
    const request = permission('k4-raw-file-card');
    request.params.toolCall.title = attack === '同一路径走shell' ? 'Running shell' : 'Creating gate.md';
    request.params.toolCall.rawInput = { command: attack === '同一路径走shell' ? 'shell' : 'create',
      ...(attack === '认不出路径' ? {} : { path: file }), content: 'fixture handoff',
      __tool_use_purpose: 'Write fixture handoff' };
    request.params._meta = { trustOptions: [{ label: 'Specific paths', display: 'gate.md',
      setting_key: 'runtime_write_paths', patterns: [file] }] };
    const [signal] = r.receive(request);
    assert.equal(signal.type, 'approval');
    assert.equal(signal.instantAllow, attack === '自己的交接目录');
    assert.equal(signal.source, 'builtin');
    if (attack === '自己的交接目录') {
      r.runner.respondApproval(r.proc, signal, 'allow');
      assert.deepEqual(messages(r.proc).at(-1).result, { outcome: { outcome: 'selected', optionId: 'one-option' } });
    }
  });
}
