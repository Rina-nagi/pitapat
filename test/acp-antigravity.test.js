'use strict';

require('./clean-caller-env');
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { once } = require('node:events');
const { spawn, execFileSync } = require('node:child_process');
const { makeRuntime, messages, fakeProcess, cleanup } = require('./fixtures/runtime-contract-harness');
const { createWindowsCommand, createWindowsProcessTracker } = require('./windows-fake-command');
const { capabilitiesFor } = require('../src/lib/runner-capabilities');
const AcpRunner = require('../src/lib/runners/acp');
const QuotaStore = require('../src/lib/QuotaStore');
const { createAcpCreditLedgers } = require('../src/lib/acp-providers');
const { ScopedTokenRegistry } = require('../src/lib/require-token');
const flush = () => new Promise(resolve => setImmediate(resolve));

function rig(t, { resume = false, provider = 'antigravity', permissions = 'ask' } = {}) {
  if (provider === 'kiro') t.mock.method(require('node:child_process'), 'execFile', (_command, _args, _options, callback) => {
    const proc = fakeProcess(); setImmediate(() => callback(null, '{"models":[]}')); return proc;
  });
  const r = makeRuntime({ runner: 'acp', config: { permissions,
    acp: { provider, model: 'fixture-model', env: { AGY_CLI_DISABLE_AUTO_UPDATE: 'false' } },
    homeIdentity: { id: 'fixture-home', aliases: [] } },
  deps: { acpQuotas: { kiro: { get: async () => null } }, scopedTokens: new ScopedTokenRegistry() } });
  r.cfg.acp.env.HOME = r.dir;
  r.cfg.crewMcp = { url: 'http://127.0.0.1:1/mcp/crew' };
  fs.writeFileSync(path.join(r.dir, 'SYSTEM.md'), 'PERSONA_BRAMBLE');
  fs.writeFileSync(path.join(r.dir, 'AGENTS.md'), 'AGENTS_ASSEMBLED');
  const flows = [], done = [], raw = [], signals = [];
  r.rt.on('flow', row => { flows.push(row); if (row.kind === 'raw') raw.push(row); });
  r.rt.on('done', row => done.push(row));
  r.rt.on('context', row => signals.push(row));
  t.after(async () => {
    const stopped = cleanup(r);
    for (const proc of r.procs) proc.emit('close', 0);
    await stopped;
  });
  if (resume) {
    r.rt.adoptSession('old-session', 'fixture old', 'acp');
    const entry = r.rt.listSessions().sessions.find(row => row.sessionId === 'old-session');
    assert.equal(r.rt.switchSession(entry.localSessionId).ok, true);
  }
  r.rt.start();
  const proc = r.procs.at(-1);
  const requests = method => messages(proc).filter(row => row.method === method);
  const reply = (method, result, error = null) => {
    const request = requests(method).at(-1); assert.ok(request, method);
    proc.say({ jsonrpc: '2.0', id: request.id, ...(error ? { error } : { result }) });
  };
  const update = value => proc.say({ method: 'session/update', params: { sessionId: 'new-session', update: value } });
  const ready = () => {
    reply('initialize', {});
    reply(resume ? 'session/load' : 'session/new', { sessionId: 'new-session' });
    if (provider === 'antigravity') reply('session/set_model', {});
  };
  const send = text => { const pending = r.rt.send(text); pending.catch(() => {}); return pending; };
  return { ...r, proc, requests, reply, update, ready, send, flows, raw, done, signals };
}

function permission(r, name, extra = {}) {
  const event = { jsonrpc: '2.0', method: 'session/request_permission', id: 'jetski-acp-front:2', params: {
    toolCall: { ...(name === undefined ? {} : { name }), rawInput: {}, ...extra },
    options: [{ kind: 'allow_once', optionId: 'yes' }, { kind: 'reject_once', optionId: 'no' }],
  } };
  r.proc.say(event);
  return event;
}

for (const permissions of ['ask', 'never']) test(`Kiro buildSpawnArgs 和改前主干逐字一样 / ${permissions}`, t => {
  const { normalizeAgent } = require('../src/config');
  const cfg = normalizeAgent({ id: 'spawn-contract', runner: 'acp', transport: 'local', workDir: process.env.HOME,
    permissions, acp: { provider: 'kiro', model: 'fixture-model', env: { FIXTURE: 'inside' } } });
  const runner = new AcpRunner(cfg, { createMcpConfig: () => ({ acp: () => [] }), childEnvironment: env => ({ ...env }) });
  const launch = runner.buildSpawnArgs(null, false, {}, { RECALL_MARK: 'fixture' });
  t.after(launch.cleanup);
  assert.equal(launch.command, 'kiro-cli');
  assert.deepEqual(launch.args, ['acp', '--agent-engine', 'v2', '--model', 'fixture-model',
    ...(permissions === 'never' ? ['-a'] : []), '--agent', 'mousecrew-73007000610077006e002d0063006f006e0074007200610063007400']);
  assert.deepEqual(launch.env, { FIXTURE: 'inside', RECALL_MARK: 'fixture' });
});

test('反重力启动和预览：命令、固定参数、never参数、环境不能被窗口盖；无agent文件和hook', async t => {
  const r = rig(t);
  assert.equal(r.rt.runner.spawnArgs.command, 'agy');
  assert.deepEqual(r.rt.runner.spawnArgs.args, ['acp', '--process-per-session']);
  assert.equal(r.rt.runner.spawnArgs.env.AGY_CLI_DISABLE_AUTO_UPDATE, 'true');
  assert.equal(r.rt.runner.agent, undefined);
  assert.equal(r.rt.runner.workspaceHooks, undefined);
  assert.equal(fs.existsSync(path.join(r.dir, '.kiro')), false);
  const never = rig(t, { permissions: 'never' });
  const launch = never.rt.runner.spawnArgs;
  assert.deepEqual(launch.args, ['acp', '--process-per-session', '--dangerously-skip-permissions']);
  const { launchPreview } = await import('../kit/launch-options.mjs');
  assert.equal(launchPreview({ provider: 'antigravity', selectedModel: 'fixture-model', permissions: 'never' }),
    'agy acp --process-per-session --dangerously-skip-permissions');
  const brands = require('../src/lib/runners').workspaceHookBrands();
  assert.ok(brands.some(row => row.key === 'kiro'));
  assert.equal(brands.some(row => row.key === 'antigravity'), false);
});

for (const safe of [true, false]) test(`反重力生死表 批准 App ${safe ? '安全' : '非安全'}工具`, async t => {
  const r = rig(t); r.ready(); const work = r.send('hold');
  permission(r, `mcp_mousecrew_crew_${safe ? 'order_create' : 'unsafe_fixture'}`);
  if (safe) {
    assert.equal(r.rt.pendingApprovals.size, 0);
    assert.deepEqual(messages(r.proc).at(-1), { jsonrpc: '2.0', id: 'jetski-acp-front:2', result: { outcome: { outcome: 'selected', optionId: 'yes' } } });
  } else {
    const card = r.rt.pendingApprovals.get('jetski-acp-front:2');
    assert.equal(card.tool, 'unsafe_fixture'); assert.equal(card.server, 'mousecrew_crew'); assert.equal(card.source, 'mcp');
    assert.equal(r.rt.answerApproval('jetski-acp-front:2', 'allow').ok, true);
    assert.equal(messages(r.proc).at(-1).id, 'jetski-acp-front:2');
  }
  r.reply('session/prompt', { stopReason: 'end_turn' }); await work;
});

test('反重力生死表 批准：重叠服务名取最长前缀', t => {
  const r = rig(t); r.ready(); r.send('hold');
  r.rt.runner.servers = [{ name: 'alpha' }, { name: 'alpha_beta' }];
  permission(r, 'mcp_alpha_beta_write');
  const card = r.rt.pendingApprovals.get('jetski-acp-front:2');
  assert.equal(card.server, 'alpha_beta'); assert.equal(card.tool, 'write');
});

for (const name of ['mcp_not_in_this_window_x', 'builtin_write']) test(`反重力生死表 批准：${name} 是内建工具，弹卡`, t => {
  const r = rig(t); r.ready(); r.send('hold'); permission(r, name);
  const card = r.rt.pendingApprovals.get('jetski-acp-front:2');
  assert.equal(card.source, 'builtin'); assert.equal(card.server, undefined); assert.equal(card.tool, name);
});

for (const provider of ['antigravity', 'kiro']) test(`生死表 内建create写洗澡目录 / ${provider} 和原来边界一样`, t => {
  const r = rig(t, { provider }); r.ready(); r.send('hold');
  const directories = require('../kit/core/wash-dirs/washDirectories')(r.cfg.workDir, r.cfg.id);
  permission(r, undefined, { title: 'Write handoff', rawInput: { command: 'create', path: path.join(directories.handoff, 'fixture.md') } });
  assert.equal(r.rt.pendingApprovals.size, provider === 'kiro' ? 0 : 1);
});

test('反重力生死表 批准看不了：没有name/title也不放行，名称来自描述', t => {
  const r = rig(t); r.ready(); r.send('hold'); permission(r);
  const card = r.rt.pendingApprovals.get('jetski-acp-front:2');
  assert.ok(card, '没有 name/title 仍必须弹卡');
  assert.equal(card.tool, 'Antigravity'); assert.equal(card.source, 'builtin');
});

for (const resume of [false, true]) test(`反重力生死表 ${resume ? '接旧的' : '新开'}：append、回放、set_model都在第一句前`, async t => {
  const r = rig(t, { resume }); const work = r.send('first');
  r.reply('initialize', {});
  const request = r.requests(resume ? 'session/load' : 'session/new')[0];
  assert.ok(request.params._meta?.antigravity?.systemPrompt?.append, 'load/new 要带人格 append');
  assert.match(request.params._meta.antigravity.systemPrompt.append, /PERSONA_BRAMBLE/);
  assert.match(request.params._meta.antigravity.systemPrompt.append, /AGENTS_ASSEMBLED/);
  r.update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'OLD-REPLAY' } });
  r.update({ sessionUpdate: 'usage_update', used: 123, size: 999 });
  assert.equal(r.rt.contextTokens, null, 'load/new回包前的旧通知不能混入新会话');
  assert.equal(r.requests('session/prompt').length, 0);
  r.reply(resume ? 'session/load' : 'session/new', { sessionId: 'new-session' });
  assert.equal(r.requests('session/prompt').length, 0);
  assert.deepEqual(r.requests('session/set_model')[0].params, { sessionId: resume ? 'old-session' : 'new-session', modelId: 'fixture-model' });
  r.reply('session/set_model', {});
  assert.equal(r.requests('session/prompt').length, 1);
  r.update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'new-word' } });
  r.reply('session/prompt', { stopReason: 'end_turn' });
  assert.equal((await work).text, 'new-word');
  assert.equal(r.rt.listSessions().current, resume ? 'old-session' : 'new-session');
});

test('反重力会话提示不借别家同名型号的图片提醒，错误原因用本家名字', async t => {
  const r = rig(t);
  r.cfg.acp.model = 'amazon-ergo';
  const work = r.send('first');
  r.reply('initialize', {});
  const prompt = r.requests('session/new')[0].params._meta.antigravity.systemPrompt.append;
  assert.equal(prompt.includes('你看不了图片，别去读图片文件。'), false);
  r.reply('session/new', { sessionId: 'new-session' });
  r.reply('session/set_model', {});
  r.reply('session/prompt', null, { message: 'Internal error', data: 'fixture reason' });
  await assert.rejects(work, { message: 'Internal error（Antigravity 报的原因：fixture reason）' });
});

test('反重力生死表 load失败回新开：append与set_model都不漏，名称读本家', async t => {
  const r = rig(t, { resume: true }); const work = r.send('first');
  r.reply('initialize', {}); r.reply('session/load', null, { code: -1, message: 'gone-fixture' });
  assert.match(r.requests('session/new')[0].params._meta.antigravity.systemPrompt.append, /PERSONA_BRAMBLE/);
  assert.ok(r.flows.some(row => row.text === '旧会话接不上了（Antigravity 的原话：gone-fixture（错误码 -1））'));
  r.reply('session/new', { sessionId: 'replacement' }); r.reply('session/set_model', {});
  assert.equal(r.requests('session/prompt').length, 1);
  r.reply('session/prompt', { stopReason: 'end_turn' }); await work;
});

test('反重力生死表 set_model失败：说原因，按默认继续', async t => {
  const r = rig(t); const work = r.send('first'); r.reply('initialize', {});
  r.reply('session/new', { sessionId: 'new-session' });
  r.reply('session/set_model', null, { code: -1, message: 'model-fixture-error' });
  assert.ok(r.flows.some(row => /型号没切成.*model-fixture-error/.test(row.text)));
  assert.equal(r.requests('session/prompt').length, 1);
  r.reply('session/prompt', { stopReason: 'end_turn' }); await work;
});

for (const count of [1, 2]) test(`反重力生死表 插话${count}句：先回的end_turn不结轮，最后一次才结`, async t => {
  const r = rig(t); r.ready(); const work = r.send('hold');
  const joined = [];
  for (let i = 0; i < count; i++) joined.push(r.rt.interject(`steer-${i}`, { source: 'dm', caller: 'dm' }));
  assert.equal(r.requests('session/prompt').length, count + 1);
  await flush();
  for (const result of await Promise.all(joined)) assert.equal(result.delivered, true);
  for (const request of r.requests('session/prompt').slice(0, -1)) {
    r.proc.say({ id: request.id, result: { stopReason: 'end_turn' } });
    assert.equal(r.done.length, 0, '先回end_turn不能结本轮'); assert.equal(r.rt.state, 'busy');
  }
  r.reply('session/prompt', { stopReason: 'end_turn', usage: { inputTokens: 42 } }); await work;
  assert.equal(r.done.length, 1); assert.equal(r.rt.state, 'idle');
});

test('反重力生死表 最后回包后来的话是新一轮', async t => {
  const r = rig(t); r.ready(); const first = r.send('one'); r.reply('session/prompt', { stopReason: 'end_turn' }); await first;
  assert.equal(r.rt.interject('not-interjectable', { source: 'dm', caller: 'dm' }), null);
  const second = r.send('two'); assert.equal(r.requests('session/prompt').length, 2);
  r.reply('session/prompt', { stopReason: 'end_turn' }); await second; assert.equal(r.done.length, 2);
});

test('反重力生死表 插话后停止：cancel、迟回包不二次结轮', async t => {
  const r = rig(t); r.ready(); const work = r.send('hold');
  const joined = r.rt.interject('steer', { source: 'dm', caller: 'dm' }); await flush(); await joined;
  const prompts = r.requests('session/prompt'); assert.equal(r.rt.abort().ok, true);
  assert.equal(r.requests('session/cancel').length, 1);
  r.reply('session/prompt', { stopReason: 'cancelled' }); assert.equal((await work).interrupted, true);
  for (const request of prompts) r.proc.say({ id: request.id, result: { stopReason: 'end_turn' } });
  assert.equal(r.done.length, 1); assert.equal(r.rt.state, 'idle');
});

test('反重力叠格 load回放时来的话等set_model，不当插话也不混进回放', async t => {
  const r = rig(t, { resume: true }); r.reply('initialize', {});
  r.update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'OLD-REPLAY' } });
  assert.equal(r.rt.interject('early', { source: 'dm', caller: 'dm' }), null);
  const work = r.send('queued'); assert.equal(r.requests('session/prompt').length, 0);
  r.reply('session/load', {}); assert.equal(r.requests('session/prompt').length, 0);
  r.reply('session/set_model', {});
  assert.deepEqual(r.requests('session/prompt')[0].params.prompt, [{ type: 'text', text: 'queued' }]);
  r.reply('session/prompt', { stopReason: 'end_turn' }); assert.equal((await work).text, '');
});

test('上下文只吃usage_update并从SessionLedger读回；静音只在反重力，不冒记点数', async t => {
  const r = rig(t); r.ready(); const work = r.send('hold');
  r.proc.say({ method: '_kiro.dev/metadata', params: { contextUsagePercentage: 90, meteringUsage: [{ value: 99, unit: 'credit' }] } });
  assert.equal(r.rt.runner.takeCredits(), null);
  await r.rt._sessionLedger.flush();
  const before = JSON.parse(fs.readFileSync(r.rt.sessionFile, 'utf8'));
  r.update({ sessionUpdate: 'usage_update', used: 27019, size: 1048576 });
  r.update({ sessionUpdate: 'usage_update', used: 38123, size: 1048576 });
  assert.equal(r.rt.contextTokens, 38123); assert.equal(r.rt.contextWindow, 1048576);
  await r.rt._sessionLedger.flush();
  assert.deepEqual(JSON.parse(fs.readFileSync(r.rt.sessionFile, 'utf8')), before);
  for (const sessionUpdate of ['available_commands_update', 'session_info_update', 'config_option_update']) r.update({ sessionUpdate });
  assert.equal(r.raw.some(row => /available_commands_update|session_info_update|config_option_update/.test(row.text)), false);
  r.reply('session/prompt', { stopReason: 'end_turn' }); await work;
  await r.rt._sessionLedger.flush();
  const saved = JSON.parse(fs.readFileSync(r.rt.sessionFile, 'utf8'));
  assert.equal(saved.contextTokens, 38123); assert.equal(saved.contextWindow, 1048576);
});

test('Kiro同名标准通知仍走原raw支路，图片和插话仍关着', t => {
  const r = rig(t, { provider: 'kiro' }); r.ready(); r.send('hold');
  for (const sessionUpdate of ['available_commands_update', 'session_info_update', 'config_option_update']) r.update({ sessionUpdate });
  assert.equal(r.raw.filter(row => /available_commands_update|session_info_update|config_option_update/.test(row.text)).length, 3);
  assert.equal(capabilitiesFor('acp', 'kiro').directImages, false);
  assert.equal(r.rt.interject('no', { source: 'dm', caller: 'dm' }), null);
});

test('真Runtime与真McpConfig、只CLI和家是假：人格/聊/审批/图片/插话/停/load；不查额度也不记点', async t => {
  const { AgentManager } = require('../src/lib/agent-manager');
  const { normalizeAgent } = require('../src/config');
  const DmAttachments = require('../src/lib/dm-attachments');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'acp-real-fake-family-'));
  const fixture = path.join(__dirname, 'fixtures/fake-antigravity-acp.js'), wire = path.join(root, 'wire.jsonl');
  let command;
  if (process.platform === 'win32') command = createWindowsCommand(root, 'agy', `require(${JSON.stringify(fixture)});`);
  else { command = path.join(root, 'agy'); fs.copyFileSync(fixture, command); fs.chmodSync(command, 0o700); }
  const tracking = createWindowsProcessTracker(t, command), children = [];
  const image = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aAo0AAAAASUVORK5CYII=';
  fs.writeFileSync(path.join(root, 'SYSTEM.md'), 'PERSONA_BRAMBLE');
  const cfg = normalizeAgent({ id: 'real-fake-family', runner: 'acp', transport: 'local', workDir: root,
    acp: { provider: 'antigravity', model: 'fixture-model', command,
      env: { HOME: root, ACP_FIXTURE_LOG: wire, AGY_CLI_DISABLE_AUTO_UPDATE: 'false', IMAGE_FIXTURE: image } } });
  cfg.crewMcp = { url: 'http://127.0.0.1:1/crew' };
  let queries = 0;
  const quotaStore = new QuotaStore(root);
  const manager = new AgentManager([cfg], { dataDir: root, quotaStore, scopedTokens: new ScopedTokenRegistry(),
    acpQuotas: { kiro: { get: async () => { queries++; return null; } } }, spawn: (...args) => {
      const proc = spawn(...args); children.push(proc); return tracking.track(proc, 'fake family process');
    } });
  t.after(async () => {
    const closed = children.filter(proc => proc.exitCode === null && proc.signalCode === null).map(proc => once(proc, 'close'));
    await tracking.wait(() => manager.destroyAll()); await Promise.all(closed);
    fs.rmSync(root, { recursive: true, force: true });
  });
  const takeCredits = createAcpCreditLedgers(manager); manager.on('done', ({ agent }) => takeCredits(agent));
  const rt = manager.runtime(cfg.id), done = []; rt.on('done', row => done.push(row));
  assert.equal((await rt.send('who')).text, 'PERSONA_BRAMBLE');
  assert.equal((await rt.send('WORD-FOR-LOAD')).text, 'WORD-FOR-LOAD');
  const saved = new DmAttachments(root, cfg.id).save([{ name: 'dot.png', type: 'image/png', data: image }]);
  assert.equal((await rt.send('image', { attachments: saved.images })).text, 'red');
  const card = once(rt, 'approval'), writing = rt.send('ask'); const [approval] = await card;
  assert.equal(approval.requestId, 'jetski-acp-front:2'); assert.equal(approval.tool, 'builtin_write');
  assert.equal(rt.answerApproval(approval.requestId, 'allow').ok, true);
  assert.equal((await writing).text, 'written'); assert.equal(fs.readFileSync(path.join(root, 'approved.txt'), 'utf8'), 'approved');
  const delta = once(rt, 'delta'), holding = rt.send('hold'); await delta;
  const before = done.length, joinedDelta = once(rt, 'delta');
  assert.equal((await rt.interject('steer-one', { caller: 'dm' })).delivered, true); await joinedDelta;
  assert.equal(done.length, before); assert.equal(rt.state, 'busy');
  rt.runner.send({ method: 'fixture/finish' }); await holding; assert.equal(done.length, before + 1);
  const stoppingDelta = once(rt, 'delta'), stopping = rt.send('hold'); await stoppingDelta;
  assert.equal(rt.abort().ok, true); assert.equal((await stopping).interrupted, true);
  const sessionId = rt.sessionId, closed = once(children.at(-1), 'close'); rt.stop(); await closed;
  assert.equal((await rt.send('remember')).text, 'WORD-FOR-LOAD'); assert.equal(rt.sessionId, sessionId);
  assert.equal(rt.contextTokens, 27019); assert.equal(rt.contextWindow, 1048576);
  await rt._sessionLedger.flush();
  const readback = JSON.parse(fs.readFileSync(rt.sessionFile, 'utf8')); assert.equal(readback.contextTokens, 27019);
  await manager.refreshQuotas(); await manager.refreshProviderQuota('antigravity');
  assert.equal(queries, 0); assert.equal(fs.existsSync(path.join(root, 'kiro-credits.json')), false);
  const { now, ...quota } = manager.status()[cfg.id].quota;
  assert.ok(Number.isFinite(Date.parse(now)));
  assert.deepEqual(quota, { provider: null, billing: 'unknown', windows: [], observedAt: null, unreported: true });
  const rows = fs.readFileSync(wire, 'utf8').trim().split('\n').map(JSON.parse);
  assert.ok(rows.filter(row => row.start).every(row => row.noUpdate === 'true'));
  const incoming = rows.filter(row => row.direction === 'in').map(row => row.value);
  for (const row of incoming.filter(row => ['session/new', 'session/load'].includes(row.method))) {
    assert.match(row.params._meta.antigravity.systemPrompt.append, /PERSONA_BRAMBLE/);
  }
  assert.equal(incoming.filter(row => row.method === 'session/set_model').length, 2);
  assert.equal(incoming.find(row => row.method === 'session/load').params.sessionId, sessionId);
});

test('默认自动换模型：同一份Kiro满额会暂停Kiro，不能暂停或换走不报额度的反重力', async t => {
  const { AgentManager } = require('../src/lib/agent-manager');
  const { normalizeAgent } = require('../src/config');
  const { createQuotaSwap } = require('../src/lib/quota-swap');
  const { createQuotaSwapStore } = require('../src/lib/quota-swap-store');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'acp-unreported-swap-'));
  const cfgs = ['kiro', 'antigravity'].map(provider => normalizeAgent({ id: provider, runner: 'acp', transport: 'local', workspace: 'space', workDir: root, acp: { provider } }));
  const manager = new AgentManager(cfgs, { dataDir: root });
  const quotaStore = new QuotaStore(root), store = createQuotaSwapStore({ directory: root, say: () => {} }), held = [];
  const quota = quotaStore.record({ provider: 'kiro', billing: 'subscription', observedAt: new Date().toISOString(),
    windows: [{ minutes: 43200, usedPercent: 100, resetsAt: new Date(Date.now() + 3600000).toISOString() }] });
  assert.ok(quota);
  const service = createQuotaSwap({ manager, quotaStore, store, rosterStore: { workspaces: [{ id: 'space' }] },
    fallback: { read: () => ({ at: 80 }) }, holdAtLine: cfg => held.push(cfg.id),
    brainSwitch: { queue: () => assert.fail('不报额度的不能被自动换走') },
    workspaceBrain: {}, say: () => {} });
  t.after(async () => { service.stop(); await manager.destroyAll(); fs.rmSync(root, { recursive: true, force: true }); });
  manager.emit('quota', quota); await service.settled(); await service.tick();
  assert.deepEqual(held, ['kiro'], '同批Kiro正对照确实触发暂停，反重力不触发');
  assert.deepEqual(store.read().swaps, []);
  assert.equal(manager.get('antigravity').acp.provider, 'antigravity');
});

test('第三家经真实AcpRunner入口：启动、错误、审批、窗口label不依赖两家名字', () => {
  const output = execFileSync(process.execPath, [path.join(__dirname, 'fixtures/acp-runtime-fake-assembly.cjs')], { encoding: 'utf8' });
  assert.match(output, /OK/);
});
