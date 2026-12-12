'use strict';

require('./clean-caller-env');
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const QuotaStore = require('../src/lib/QuotaStore');
const { normalizeAgent, validateAgents } = require('../src/config');
const { AgentManager } = require('../src/lib/agent-manager');
const { createWorkspaceBrain } = require('../src/lib/workspace-brain');
const { createWindowOpening } = require('../src/lib/window-opening');
const { createQuotaSwapStore } = require('../src/lib/quota-swap-store');
const { createQuotaSwapOpening } = require('../src/lib/quota-swap-opening');
const { windowBrain } = require('../src/lib/order-brain');
const { mouseConfigError } = require('../src/lib/window-entry');
const createQuotaHold = require('../src/lib/quota-hold');
const { makeRuntime, cleanup } = require('./fixtures/runtime-contract-harness');
const assertPrivateFile = require('./assert-private-file');

const BACKUP = { runner: 'pi', provider: 'kimi-coding', model: 'backup-k2' };
const flush = async () => { for (let i = 0; i < 8; i++) await new Promise(resolve => setImmediate(resolve)); };

function directory(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'quota-swap-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function swap(store, cfg) {
  return { workspace: cfg.workspace, provider: 'claude', resetsAt: new Date(Date.now() + 600_000).toISOString(),
    fallback: { brain: BACKUP, at: 95 }, returned: [], returnNotified: false, backupNotified: false,
    windows: { [cfg.id]: { state: 'switching', from: windowBrain(cfg),
      to: { runner: 'pi', provider: BACKUP.provider, model: BACKUP.model },
      restoreBody: store.capture(cfg), failureNotified: false, reason: null } } };
}

test('the one record file survives a new owner, has a private mode, filters bad rows, and disappears when empty', t => {
  const dir = directory(t), logs = [];
  const create = () => createQuotaSwapStore({ directory: dir, say: (...args) => logs.push(args) });
  const store = create();
  const cfg = normalizeAgent({ id: 'win', displayName: '持久窗口', workspace: 'ws', runner: 'claude' });
  const record = swap(store, cfg);
  store.update(data => data.swaps.push(record));
  assertPrivateFile(store.file, () => assert.equal(fs.statSync(store.file).mode & 0o777, 0o600));
  assert.deepEqual(create().read().swaps, [record]);
  assert.deepEqual(store.seat('win'), { provider: 'claude', from: record.windows.win.from,
    to: record.windows.win.to, resetsAt: record.resetsAt, state: 'switching' });
  assert.equal(store.seat('other'), null);
  const bad = JSON.parse(fs.readFileSync(store.file, 'utf8'));
  bad.swaps.push({ invalid: true }); bad.swaps[0].windows.bad = { state: 'away' };
  fs.writeFileSync(store.file, JSON.stringify(bad));
  assert.deepEqual(create().read().swaps, [record]);
  assert.ok(logs.some(row => row[1].includes('无效')));
  bad.swaps[0].windows = { bad: { state: 'away' } };
  fs.writeFileSync(store.file, JSON.stringify(bad));
  assert.deepEqual(create().read().swaps, [], 'a record with no valid windows is ignored rather than breaking the first tick');
  store.update(data => { data.swaps = []; });
  assert.equal(fs.existsSync(store.file), false);
  fs.writeFileSync(store.file, '{broken');
  assert.deepEqual(create().read(), { version: 1, swaps: [], notices: [] });
});

function openingRig(t, { main = true, stored = false, parentOnBackup = false } = {}) {
  const dir = directory(t), logs = [];
  const space = { id: 'ws', displayName: '开窗测试鼠', workDir: dir,
    ...(stored ? { brain: { runner: 'claude', provider: 'claude', model: 'opus', permissions: 'ask', effort: 'high' } } : {}) };
  const original = { id: 'original', displayName: '原主窗', workspace: 'ws', runner: 'claude',
    transport: 'local', permissions: 'ask', effort: 'high', contextLimit: 123456, model: 'opus' };
  const rows = main ? [{ ...original }] : [];
  const registry = new Map();
  const manager = {
    add(row) { registry.set(row.id, normalizeAgent(row, [space])); return true; },
    get: id => registry.get(id), list: () => [...registry.values()],
  };
  rows.forEach(row => manager.add(row));
  const rosterStore = {
    roster: rows, workspaces: [space],
    commitRoster(next, _spaces, update) { update(next); rows.splice(0, rows.length, ...next); },
  };
  const brain = createWorkspaceBrain({ rosterStore, validateConfig: mouseConfigError,
    claudeAccountsDir: path.join(dir, 'accounts'), login: {
      piWindowStartup() { return null; }, async listProviders() { return { providers: [{ id: 'kimi-coding', loggedIn: true }] }; },
      async listModels() { return [{ id: BACKUP.model }]; },
    } });
  const store = createQuotaSwapStore({ directory: dir, say: (...args) => logs.push(args) });
  const record = swap(store, normalizeAgent(original, [space]));
  store.update(data => data.swaps.push(record));
  if (parentOnBackup) {
    rows[0] = { ...original, runner: 'pi', pi: { provider: BACKUP.provider, model: BACKUP.model } };
    delete rows[0].model;
    manager.add(rows[0]);
    store.update(data => { data.swaps[0].windows.original.state = 'away'; });
  }
  const quotaStore = new QuotaStore(dir);
  const quotaOpening = createQuotaSwapOpening({ store, manager, quotaStore, workspaceBrain: brain,
    validateConfig: mouseConfigError, say: (...args) => logs.push(args) });
  const sides = {
    threads: {
      async getThread(name) { return { name, kind: 'main', status: 'building', project: 'proj' }; },
      async branchFor(mouse, name) { return { name: `${name}-branch` }; },
    },
    async open({ entry }) { rows.push(entry); manager.add(entry); return { ok: true, status: 201, id: entry.id }; },
  };
  const opening = createWindowOpening({ manager, rosterStore, sides, workspaceBrain: brain, quotaOpening,
    validateConfig: mouseConfigError });
  return { opening, quotaOpening, manager, store, logs, original, space, rosterStore };
}

test('a normalized default-account template still finds the default account\'s swap', t => {
  const r = openingRig(t);
  const template = normalizeAgent(r.original, [r.space]);
  assert.equal(template.claudeHomeExplicit, false, 'the template is the normalized default account');
  const selected = r.quotaOpening.select(r.space, { template, brainSelected: false, available: true });
  assert.equal(selected.body.runner, 'pi', 'the default account\'s swap is found and the backup is used');
  assert.equal(selected.quotaOrigin.provider, 'claude');
  assert.equal('account' in selected.quotaOrigin, false);
});

for (const mode of ['inherited P', 'stored P', 'parent already B']) {
  test(`a new side uses B and is recorded from ${mode}, keeping the original permissions and effort`, async t => {
    const r = openingRig(t, { stored: mode === 'stored P', parentOnBackup: mode === 'parent already B' });
    const result = await r.opening.openSide({ workspace: 'ws', thread: mode, project: 'proj' });
    assert.equal(result.status, 201, JSON.stringify(result));
    const cfg = r.manager.get(result.id);
    assert.equal(cfg.runner, 'pi');
    assert.equal(cfg.pi.provider, BACKUP.provider);
    assert.equal(cfg.permissions, 'ask');
    assert.equal(cfg.effort, 'high');
    const row = r.store.read().swaps[0].windows[result.id];
    assert.equal(row.state, 'away');
    assert.equal(row.restoreBody.runner, 'claude');
    assert.equal(row.restoreBody.model, 'opus');
    assert.deepEqual(row.to, windowBrain(cfg));
  });
}

test('a new main uses B and is recorded; a main without a chosen brain still returns 409', async t => {
  const r = openingRig(t, { main: false, stored: true });
  const result = await r.opening.openMain({ workspaceId: 'ws', displayName: '新主窗' });
  assert.equal(result.status, 201, JSON.stringify(result));
  assert.equal(r.manager.get(result.id).runner, 'pi');
  assert.equal(r.store.read().swaps[0].windows[result.id].restoreBody.runner, 'claude');
  const empty = openingRig(t, { main: false });
  const missing = await empty.opening.openMain({ workspaceId: 'ws' });
  assert.equal(missing.status, 409);
  assert.equal(missing.code, 'window_config_missing');
});

test('an explicit body is neither replaced nor recorded', async t => {
  const r = openingRig(t);
  const result = await r.opening.openSide({ workspace: 'ws', thread: 'explicit', project: 'proj',
    body: { runner: 'claude', model: 'chosen-by-user', permissions: 'ask' } });
  assert.equal(result.status, 201);
  assert.equal(r.manager.get(result.id).model, 'chosen-by-user');
  assert.equal(r.store.read().swaps[0].windows[result.id], undefined);
});

test('opening succeeds even if recording throws, leaving a diagnostic instead of undoing the born window', async t => {
  const r = openingRig(t);
  r.store.update = () => { throw new Error('fixture-write-failure'); };
  const result = await r.opening.openSide({ workspace: 'ws', thread: 'write-failure', project: 'proj' });
  assert.equal(result.status, 201);
  assert.equal(r.manager.get(result.id).runner, 'pi');
  assert.equal(r.store.read().swaps[0].windows[result.id], undefined);
  assert.ok(r.logs.some(row => row[1].includes(result.id) && row[1].includes('不会自动换回')));
});

function policyRig(t, extra = []) {
  const { EventEmitter } = require('node:events');
  const { createMouseReplacement } = require('../src/lib/mouse-replacement');
  const { createQuotaSwap } = require('../src/lib/quota-swap');
  const dir = directory(t);
  let time = Date.parse('2026-11-11T00:00:00Z'), refreshes = 0;
  const providerRefreshes = [];
  const space = { id: 'ws', displayName: '额度专用 @ 工作区', workDir: dir,
    brain: { runner: 'claude', provider: 'claude', model: 'opus' }, fallback: { brain: BACKUP, at: 40 } };
  const spaces = [space, { ...structuredClone(space), id: 'other', displayName: '别的工作区', workDir: path.join(dir, 'other') }];
  const rows = [{ id: 'main', displayName: '额度主窗 @ 一号', workspace: 'ws', transport: 'local',
    runner: 'claude', model: 'opus', permissions: 'ask', effort: 'high', contextLimit: 123456 },
    { id: 'side', displayName: '额度副窗', workspace: 'ws', transport: 'local', runner: 'claude',
      model: 'sonnet', permissions: 'ask', side: { parentThread: 'line', branch: 'branch', collected: false } }, ...extra];
  assert.deepEqual(validateAgents(rows, spaces).errors, [], 'policy rig must be a legal roster');
  const configs = new Map(rows.map(row => [row.id, normalizeAgent(row, spaces)]));
  const manager = Object.assign(new EventEmitter(), {
    instances: new Map(), get: id => configs.get(id), list: () => [...configs.values()],
    async refreshQuotas() { refreshes++; },
    async refreshProviderQuota(provider) { providerRefreshes.push(provider); },
  });
  const rosterStore = { roster: rows, workspaces: spaces };
  const logs = [], dms = [], calls = [], holds = [], refusals = new Map();
  const store = createQuotaSwapStore({ directory: dir, say: (...args) => logs.push(args) });
  const quotaStore = new QuotaStore(dir, { now: () => time });
  const login = {
    loggedIn: true, defaultLoggedIn: true, accounts: [{ id: 'account-x', loggedIn: true }],
    piWindowStartup() { return null; }, acpWindowStartup() { return { command: '/fake/kiro-cli' }; },
    async listProviders() { return { providers: [{ id: 'kimi-coding', loggedIn: this.loggedIn }, { id: 'kiro', loggedIn: this.loggedIn },
      { id: 'claude', loggedIn: this.defaultLoggedIn, accounts: this.accounts }] }; },
    async listModels() { return [{ id: BACKUP.model }]; },
  };
  const accounts = path.join(dir, 'accounts');
  fs.mkdirSync(accounts);
  const configCheck = body => mouseConfigError(body, { claudeAccountsDir: accounts });
  const brain = createWorkspaceBrain({ rosterStore, claudeAccountsDir: accounts,
    validateConfig: configCheck, login });
  const replacement = createMouseReplacement({ manager, rosterStore, config: {}, mouseConfigError: configCheck });
  const describeTarget = (id, body) => {
    const prepared = replacement.prepare(id, body);
    const result = prepared.ok ? replacement.validate(prepared) : prepared;
    return result.ok ? { ok: true, to: windowBrain(result.config) } : result;
  };
  const brainSwitch = {
    queue(id, body, options) {
      calls.push({ id, body, options });
      return refusals.has(id) ? { ok: false, reason: refusals.get(id) } : { ok: true, queued: true, memoryOnly: true };
    },
    cancel(id) { manager.emit('brain-switch:done', { agent: id, by: 'quota', ok: false, reason: 'cancelled' }); return { ok: true, cancelled: true }; },
  };
  const fallback = { read: id => spaces.find(row => row.id === id)?.fallback || null };
  let interval = null;
  const clock = { setInterval(fn) { interval = fn; return { unref() {} }; }, clearInterval() { interval = null; } };
  const create = () => createQuotaSwap({ manager, rosterStore, quotaStore, store, fallback, workspaceBrain: brain,
    brainSwitch, describeTarget, holdAtLine: (cfg, quota, windows, at) => holds.push({ id: cfg.id, quota, windows, at }),
    postDm: (id, text) => dms.push({ id, text }), say: (...args) => logs.push(args) },
  { now: () => time, clock, intervalMs: 10 });
  let subject = create();
  t.after(() => subject.stop());
  const sample = (provider, percent = 50, resetsAt = time + 1000, observedAt = time, minutes = 10080, account = null) => {
    quotaStore.record({ provider, ...(account ? { account } : {}), observedAt: new Date(observedAt).toISOString(),
      windows: [{ minutes, usedPercent: percent, resetsAt: new Date(resetsAt).toISOString() }] });
  };
  sample('claude');
  function complete(id, result = {}) {
    const request = calls.findLast(row => row.id === id);
    const from = windowBrain(configs.get(id));
    let to = describeTarget(id, request.body).to;
    if (result.ok !== false) {
      const validated = replacement.validate(replacement.prepare(id, request.body));
      assert.equal(validated.ok, true, JSON.stringify(validated));
      rows.splice(0, rows.length, ...validated.nextRoster);
      configs.set(id, validated.config);
      to = windowBrain(validated.config);
    }
    manager.emit('brain-switch:done', { agent: id, by: 'quota', ok: true, carried: 'mechanical', from, to, ...result });
  }
  return { manager, rows, configs, spaces, store, quotaStore, calls, refusals, dms, holds, logs, login, sample, complete,
    brain, rosterStore, describeTarget, brainSwitch, accounts,
    now: () => time, advance: value => { time += value; }, refreshes: () => refreshes, providerRefreshes: () => providerRefreshes,
    get subject() { return subject; },
    async event(provider = 'claude', account = null) {
      manager.emit('quota', { provider, ...(account ? { account } : {}) }); await subject.settled();
    },
    async restart() { subject.stop(); subject = create(); subject.start(); await subject.settled(); },
    async tick() { await subject.tick(); }, interval: () => interval };
}

test('quota backup carries Claude max into an empty-effort ACP model, which warns and still chats', async t => {
  const acp = require('./fixtures/acp-effort-rig.cjs').rig(t, 'kiro', {
    catalogModels: [{ model_id: 'model-empty' }], effortModels: { 'model-empty': [] },
  });
  const r = policyRig(t);
  r.rows[0].effort = 'max'; r.configs.get('main').effort = 'max';
  r.spaces[0].fallback.brain = { runner: 'acp', provider: 'kiro', model: 'model-empty' };
  r.login.acpWindowStartup = () => acp.login.acpWindowStartup('kiro');
  r.login.listModels = () => acp.login.listModels('kiro');
  await acp.login.listModels('kiro');
  await r.event();
  assert.equal(r.calls.find(row => row.id === 'main').body.effort, 'max');
  r.complete('main');
  const cfg = r.configs.get('main');
  acp.manager.add(cfg);
  const runtime = acp.manager.runtime('main'), flows = [];
  runtime.on('flow', row => flows.push(row)); runtime.start();
  await acp.until(() => runtime.state, value => value === 'idle');
  assert.equal(runtime.runner.spawnArgs.args.includes('--effort'), false);
  assert.equal(flows.filter(row => row.text === 'model-empty 不认推理档位 max，按 Kiro 默认的跑').length, 1);
  assert.equal((await runtime.send('quota backup is ready')).text, 'quota backup is ready');
});

test('a weekly event switches both local windows, persists once and tells the chosen workspace once', async t => {
  const r = policyRig(t, [
    { id: 'remote', displayName: '远端', workspace: 'ws', transport: 'remote', runner: 'outside' },
    { id: 'terminal', displayName: '终端', workspace: 'ws', transport: 'terminal', runner: 'outside', terminal: { adapter: 'tmux' } },
    { id: 'api', displayName: '按量', workspace: 'ws', transport: 'local', runner: 'pi',
      pi: { provider: 'openai', model: 'gpt', extensions: [], args: [] } },
    { id: 'other', displayName: '别鼠主窗', workspace: 'other', transport: 'local', runner: 'claude' },
  ]);
  r.manager.instances.set('api', { runner: { billing: 'metered' } });
  await r.event();
  assert.deepEqual(r.calls.map(row => row.id), ['main', 'side', 'other']);
  assert.equal(r.store.read().swaps.length, 2);
  assert.equal(r.dms.length, 2);
  assert.equal(r.dms[0].id, 'main');
  assert.match(r.dms[0].text, /^【壳子报的，不是 额度主窗 ＠ 一号 自己说的】/);
  assert.match(r.dms[0].text, /额度专用 ＠ 工作区/);
  assert.match(r.dms[0].text, /50%/);
  assert.match(r.dms[0].text, /额度副窗/);
  assert.match(r.dms[0].text, /2026.*11.*11/);
  assert.equal(r.dms[0].text.includes('@'), false);
  await r.event();
  assert.equal(r.calls.length, 3);
  assert.equal(r.dms.length, 2);
});

for (const mode of ['below', 'past', 'no fallback']) {
  test(`${mode} does not route or notify`, async t => {
    const r = policyRig(t);
    if (mode === 'no fallback') delete r.spaces[0].fallback;
    r.sample('claude', mode === 'below' ? 39 : 50, r.now() + (mode === 'past' ? -1 : 1000), r.now() + 1);
    await r.event();
    assert.equal(r.calls.length, 0);
    assert.equal(r.dms.length, 0);
    assert.equal(r.store.read().swaps.length, 0);
  });
}

function claudeReading(r, windows, observedAt = r.now() + 1) {
  r.quotaStore.record({ provider: 'claude', observedAt: new Date(observedAt).toISOString(),
    windows: windows.map(([minutes, usedPercent, resetIn]) => ({ minutes, usedPercent,
      resetsAt: new Date(r.now() + resetIn).toISOString() })) });
}

test('Claude five hours over the line alone switches, and returns at its reset while seven days stays under', async t => {
  const r = policyRig(t);
  claudeReading(r, [[300, 96, 1000], [10080, 30, 86_400_000]]);
  await r.event();
  assert.deepEqual(r.calls.map(row => row.id), ['main', 'side']);
  assert.equal(r.store.read().swaps[0].resetsAt, new Date(r.now() + 1000).toISOString());
  assert.match(r.dms[0].text, /claude 5 小时额度用了 96%，改用/);
  r.complete('main'); r.complete('side');
  r.advance(1001); await r.tick();
  assert.deepEqual(r.calls.slice(2).map(row => [row.id, row.body.runner]), [['main', 'claude'], ['side', 'claude']]);
});

test('Claude seven days over the line alone waits for its own reset, not the five-hour one in between', async t => {
  const r = policyRig(t);
  claudeReading(r, [[300, 20, 1000], [10080, 96, 5000]]);
  await r.event();
  assert.equal(r.store.read().swaps[0].resetsAt, new Date(r.now() + 5000).toISOString());
  r.complete('main'); r.complete('side');
  r.advance(1001); await r.tick();
  assert.equal(r.calls.length, 2, 'the five-hour reset passing does not bring anything back');
  r.advance(4000); await r.tick();
  assert.equal(r.calls.length, 4);
});

for (const later of [300, 10080]) {
  test(`both Claude windows over the line wait for the later reset (${later} minutes resets last)`, async t => {
    const r = policyRig(t);
    claudeReading(r, [[300, 97, later === 300 ? 5000 : 1000], [10080, 96, later === 300 ? 1000 : 5000]]);
    await r.event();
    assert.equal(r.store.read().swaps[0].resetsAt, new Date(r.now() + 5000).toISOString());
    assert.match(r.dms[0].text, /claude 5 小时额度用了 97%、7 天额度用了 96%，改用/);
    r.complete('main'); r.complete('side');
    r.advance(1001); await r.tick();
    assert.equal(r.calls.length, 2, 'the earlier reset alone does not bring anything back');
    r.advance(4000); await r.tick();
    assert.equal(r.calls.length, 4);
  });
}

test('at T a reading with another Claude window still over the line keeps waiting for that window', async t => {
  const r = policyRig(t);
  claudeReading(r, [[300, 96, 1000], [10080, 30, 86_400_000]]);
  await r.event(); r.complete('main'); r.complete('side');
  claudeReading(r, [[300, 96, 1000], [10080, 96, 86_400_000]], r.now() + 500);
  r.advance(1001); await r.tick();
  assert.equal(r.calls.length, 2);
  assert.equal(r.store.read().swaps[0].resetsAt, new Date(r.now() - 1001 + 86_400_000).toISOString());
});

async function dueDuringRefresh(t) {
  const r = policyRig(t, [{ id: 'other', displayName: '另一工作区窗口', workspace: 'other',
    transport: 'local', runner: 'claude', model: 'opus' }]);
  const start = r.now();
  r.spaces[1].fallback.at = 70;
  claudeReading(r, [[300, 80, 1000], [10080, 60, 5000]]);
  await r.event();
  for (const id of ['main', 'side', 'other']) r.complete(id);
  assert.deepEqual(r.store.read().swaps.map(row => [row.workspace, Date.parse(row.resetsAt) - start]), [['ws', 5000], ['other', 1000]]);
  r.advance(1001);
  claudeReading(r, [[300, 60, 18_000_000], [10080, 60, 3999]]);
  r.manager.refreshQuotas = async () => { await new Promise(setImmediate); r.advance(4000); };
  const extended = () => assert.equal(Date.parse(r.store.read().swaps.find(row => row.workspace === 'ws').resetsAt),
    start + 1001 + 18_000_000, 'ws waits for its five-hour window, still over its own line');
  return { r, extended };
}

for (const entry of ['tick', 'restart']) {
  test(`a swap that comes due while the refresh is out is rechecked before it returns (${entry})`, async t => {
    const { r, extended } = await dueDuringRefresh(t);
    if (entry === 'tick') await r.tick(); else await r.restart();
    assert.deepEqual(r.calls.slice(3).map(row => row.id), ['other'], 'only the workspace whose line is clear returns');
    extended();
  });
}

test('a side taken back out while the refresh is out is rechecked before it returns', async t => {
  const { r, extended } = await dueDuringRefresh(t);
  const side = r.rows.find(row => row.id === 'side');
  side.side.collected = true; r.configs.set('side', normalizeAgent(side, r.spaces));
  r.manager.emit('side:collect', { agent: 'side', phase: 'end' });
  side.side.collected = false; r.configs.set('side', normalizeAgent(side, r.spaces));
  r.manager.emit('roster:local', {}); await flush(); await r.subject.settled();
  assert.equal(r.calls.length, 3, 'the resumed side stays on the backup');
  assert.equal(r.store.read().swaps.find(row => row.workspace === 'ws').windows.side.state, 'away');
  extended();
});

for (const phase of ['switching', 'returning']) {
  test(`a restart past T rechecks a ${phase} window and keeps it with the backup while the account is over again`, async t => {
    const r = policyRig(t);
    claudeReading(r, [[300, 96, 1000], [10080, 30, 86_400_000]]);
    await r.event();
    if (phase === 'returning') { r.complete('main'); r.complete('side'); }
    r.advance(1001);
    if (phase === 'returning') { await r.tick(); assert.equal(r.calls.length, 4); }
    claudeReading(r, [[300, 96, 18_000_000], [10080, 31, 86_400_000]]);
    const calls = r.calls.length;
    await r.restart();
    assert.deepEqual(r.calls.slice(calls).map(row => [row.id, row.body.runner]),
      phase === 'switching' ? [['main', 'pi'], ['side', 'pi']] : []);
    assert.equal(r.store.read().swaps[0].resetsAt, new Date(r.now() + 18_000_000).toISOString());
    if (phase === 'returning') {
      assert.deepEqual(Object.values(r.store.read().swaps[0].windows).map(row => row.state), ['away', 'away']);
    }
  });
}

test('after coming back, five hours over the line again switches again', async t => {
  const r = policyRig(t);
  claudeReading(r, [[300, 96, 1000], [10080, 30, 86_400_000]]);
  await r.event(); r.complete('main'); r.complete('side');
  r.advance(1001); await r.tick(); r.complete('main'); r.complete('side');
  assert.equal(r.store.read().swaps.length, 0);
  claudeReading(r, [[300, 95, 18_000_000], [10080, 31, 86_400_000]]);
  await r.event();
  assert.deepEqual(r.calls.slice(4).map(row => [row.id, row.body.runner]), [['main', 'pi'], ['side', 'pi']]);
  assert.equal(r.store.read().swaps[0].resetsAt, new Date(r.now() + 18_000_000).toISOString());
});

test('the backup can be the workspace default: hold its three windows and route only the other account', async t => {
  const r = policyRig(t, [
    { id: 'third', displayName: '第三窗', workspace: 'ws', transport: 'local', runner: 'claude', model: 'haiku' },
    { id: 'named', displayName: '另登号', workspace: 'ws', transport: 'local', runner: 'claude', model: 'opus' },
  ]);
  const named = r.rows.find(row => row.id === 'named');
  named.claudeHome = path.join(r.accounts, 'account-x'); fs.mkdirSync(named.claudeHome);
  r.configs.set(named.id, normalizeAgent(named, r.spaces));
  r.spaces[0].fallback = { brain: r.spaces[0].brain, at: 95 };
  const short = r.now() + 1000, long = r.now() + 2000;
  claudeReading(r, [[300, 96, 1000], [10080, 95, 2000]]);
  await r.event();
  assert.deepEqual(r.holds.map(hold => hold.id), ['main', 'side', 'third']);
  assert.deepEqual(r.holds[0].windows.map(window => window.resetsAt), [short, long].map(ms => new Date(ms).toISOString()));
  assert.deepEqual(r.calls, []);
  assert.deepEqual(r.providerRefreshes(), [], 'an already-matching account does not wait for the login or refresh lane');
  r.sample('claude', 12, long, r.now() + 2);
  r.sample('claude', 96, long, r.now() + 2, 10080, 'account-x');
  await r.event('claude', 'account-x');
  assert.deepEqual(r.calls.map(call => call.id), ['named']);
});

for (const named of [false, true]) {
  test(`Claude ${named ? 'named' : 'default'} backup login is checked for that account, not the provider as a whole`, async t => {
    const r = policyRig(t);
    const home = path.join(r.accounts, 'account-x'); fs.mkdirSync(home);
    const source = r.rows[0];
    if (!named) { source.claudeHome = home; r.configs.set(source.id, normalizeAgent(source, r.spaces)); }
    r.spaces[0].fallback = { brain: { ...r.spaces[0].brain, ...(named ? { account: 'account-x' } : {}) }, at: 95 };
    r.login.defaultLoggedIn = named;
    r.login.accounts[0].loggedIn = !named;
    r.sample('claude', 95, r.now() + 1000, r.now() + 1, 300, named ? null : 'account-x');
    await r.event('claude', named ? null : 'account-x');
    assert.deepEqual(r.holds.map(hold => hold.id), named ? ['main', 'side'] : ['main']);
    assert.deepEqual(r.calls, []);
    assert.match(r.dms[0].text, /没登录.*停到.*重置/);
  });
}

test('a Claude backup whose five hours is over the line blocks the switch', async t => {
  const r = policyRig(t);
  r.rows[0].runner = 'pi'; r.rows[0].pi = { provider: 'openai-codex', model: 'original', extensions: [], args: [] };
  delete r.rows[0].model;
  r.configs.set('main', normalizeAgent(r.rows[0], r.spaces));
  r.spaces[0].fallback = { brain: { runner: 'claude', provider: 'claude', model: 'sonnet' }, at: 40 };
  r.sample('codex');
  claudeReading(r, [[300, 96, 1000], [10080, 10, 86_400_000]]);
  await r.event('codex');
  assert.equal(r.calls.length, 0);
  assert.equal(r.store.read().swaps.length, 0);
  assert.match(r.dms[0].text, /codex 7 天额度用了 50%，备用模型那家也到线了.*停到.*重置/);
  assert.deepEqual(r.holds.map(hold => hold.id), ['main']);
});

test('a Claude backup in use is told once when its five hours goes over the line, not while it is under', async t => {
  const r = policyRig(t);
  r.rows[0].runner = 'pi'; r.rows[0].pi = { provider: 'openai-codex', model: 'original', extensions: [], args: [] };
  delete r.rows[0].model;
  r.configs.set('main', normalizeAgent(r.rows[0], r.spaces));
  r.spaces[0].fallback = { brain: { runner: 'claude', provider: 'claude', model: 'sonnet' }, at: 40 };
  r.sample('codex'); claudeReading(r, [[300, 0, 1000], [10080, 0, 86_400_000]]);
  await r.event('codex'); r.complete('main');
  claudeReading(r, [[300, 20, 1000], [10080, 10, 86_400_000]], r.now() + 2);
  await r.event('claude');
  assert.equal(r.dms.filter(row => row.text.includes('不再换第三个')).length, 0);
  claudeReading(r, [[300, 96, 1000], [10080, 10, 86_400_000]], r.now() + 3);
  await r.event('claude'); await r.event('claude');
  assert.equal(r.dms.filter(row => row.text.includes('不再换第三个')).length, 1);
  assert.deepEqual([...new Set(r.holds.map(hold => hold.id))], ['main', 'side'], 'the away window and windows already on this account both stop');
  assert.equal(r.calls.length, 1, 'nothing else is moved');
});

for (const mode of ['backup exhausted', 'backup logged out']) {
  test(`${mode} refuses without a swap and tells only once even after restart`, async t => {
    const r = policyRig(t);
    if (mode === 'backup exhausted') r.sample('kimi', 100);
    else r.login.loggedIn = false;
    await r.event();
    assert.equal(r.calls.length, 0);
    assert.equal(r.store.read().swaps.length, 0);
    assert.deepEqual(r.holds.map(hold => hold.id), ['main', 'side']);
    assert.equal(r.dms.length, 1);
    await r.restart(); await r.event();
    assert.equal(r.dms.length, 1);
    assert.equal(r.store.read().notices.length, 1);
    r.advance(1001); await r.tick();
    assert.equal(r.store.read().notices.length, 0);
  });
}

test('sync cybersecurity refusal is failed, never retried outgoing, and cleaned at T', async t => {
  const r = policyRig(t);
  r.refusals.set('side', 'cybersecurity_hold');
  await r.event();
  assert.equal(r.store.read().swaps[0].windows.side.state, 'failed');
  assert.match(r.dms[0].text, /网安/);
  await r.event(); await r.tick();
  assert.equal(r.calls.filter(row => row.id === 'side').length, 1);
  r.advance(1001); await r.tick();
  assert.equal(r.store.read().swaps.length, 0);
  assert.equal(r.dms.some(row => row.text.includes('换回来了')), false);
});

test('done success is determined by ok, including mechanical/none; return restores fields and expired reads cannot route again', async t => {
  const r = policyRig(t);
  const original = structuredClone(r.configs.get('main'));
  await r.event();
  r.complete('main', { carried: 'none', reason: 'adopt_failed' });
  r.complete('side');
  assert.equal(r.store.read().swaps[0].windows.main.state, 'away');
  r.advance(1001); await r.tick();
  assert.equal(r.refreshes(), 1);
  assert.equal(r.calls.length, 4);
  r.complete('main'); r.complete('side');
  const restored = r.configs.get('main');
  for (const field of ['runner', 'model', 'effort', 'contextLimit', 'permissions', 'claudeHome', 'claudeHomeExplicit']) {
    assert.deepEqual(restored[field], original[field], field);
  }
  assert.equal(r.store.read().swaps.length, 0);
  assert.equal(fs.existsSync(r.store.file), false);
  assert.equal(r.dms.filter(row => row.text.includes('换回来了')).length, 1);
  await r.event();
  assert.equal(r.calls.length, 4);
});

for (const reason of ['superseded', 'removed']) {
  test(`${reason} deletes the recorded window rather than claiming it switched`, async t => {
    const r = policyRig(t); await r.event();
    r.complete('main', { ok: false, reason });
    assert.equal(r.store.read().swaps[0].windows.main, undefined);
    r.advance(1001); await r.tick();
    assert.equal(r.calls.filter(row => row.id === 'main').length, 1);
  });
}

test('a failed outgoing done reports once, remains on P, and does not become collected', async t => {
  const r = policyRig(t); await r.event();
  r.complete('main', { ok: false, reason: 'forge_failed', carried: 'none' });
  r.complete('main', { ok: false, reason: 'forge_failed', carried: 'none' });
  assert.equal(r.store.read().swaps[0].windows.main.state, 'failed');
  assert.equal(r.dms.length, 2);
  assert.match(r.dms[1].text, /交接：没带上交接/);
  r.manager.emit('side:collect', { agent: 'main', phase: 'end' });
  assert.equal(r.store.read().swaps[0].windows.main.state, 'failed');
  r.advance(1001); await r.tick();
  assert.equal(r.store.read().swaps.length, 0);
});

test('manual success removes an away window even when she picks B again; no fake returned report', async t => {
  const r = policyRig(t); await r.event(); r.complete('main'); r.complete('side');
  for (const id of ['main', 'side']) r.manager.emit('brain-switch:done', { agent: id, by: 'manual', ok: true,
    to: windowBrain(r.configs.get(id)) });
  assert.equal(r.store.read().swaps.length, 0);
  r.advance(1001); await r.tick();
  assert.equal(r.calls.length, 2);
  assert.equal(r.dms.some(row => row.text.includes('换回来了')), false);
});

test('returning cybersecurity refusal retries each tick, reports once, and succeeds after E1 permits it', async t => {
  const r = policyRig(t); await r.event(); r.complete('main'); r.complete('side');
  r.refusals.set('main', 'cybersecurity_hold'); r.advance(1001); await r.tick();
  r.complete('side');
  assert.equal(r.store.read().swaps[0].windows.main.state, 'returning');
  const count = r.dms.length;
  await r.tick(); await r.tick();
  assert.equal(r.dms.length, count);
  assert.equal(r.calls.filter(row => row.id === 'main').length, 4);
  r.refusals.delete('main'); await r.tick(); r.complete('main');
  assert.equal(r.store.read().swaps.length, 0);
  assert.equal(r.dms.filter(row => row.text.includes('换回来了')).length, 1);
});

for (const mode of ['still P', 'already B', 'already returned', 'third brain']) {
  test(`restart reconciles ${mode} using current facts before queue`, async t => {
    const r = policyRig(t); await r.event();
    const initialCalls = r.calls.length;
    if (mode === 'already B') {
      r.complete('main');
      r.store.update(data => { data.swaps[0].windows.main.state = 'switching'; });
    } else if (mode === 'already returned') {
      r.store.update(data => {
        data.swaps[0].windows.main.state = 'returning'; delete data.swaps[0].windows.side;
      });
    } else if (mode === 'third brain') {
      r.configs.set('main', normalizeAgent({ ...r.rows[0], runner: 'pi',
        pi: { provider: 'openai-codex', model: 'manual-third' } }, r.spaces));
    }
    await r.restart();
    const window = r.store.read().swaps[0]?.windows.main;
    if (mode === 'still P') assert.equal(r.calls.length, initialCalls + 2);
    else if (mode === 'already B') {
      assert.equal(window.state, 'away');
      assert.equal(r.calls.filter(row => row.id === 'main').length, 1);
      r.advance(1001); await r.tick();
      assert.equal(r.calls.filter(row => row.id === 'main').length, 2);
    } else if (mode === 'already returned') {
      assert.equal(window, undefined);
      assert.equal(r.calls.length, initialCalls);
      assert.equal(r.dms.filter(row => row.text.includes('换回来了')).length, 1);
    } else assert.equal(window, undefined);
  });
}

for (const running of [false, true]) {
  test(`T cancels queued outgoing work${running ? ' but waits for running work and returns it next tick' : ' without claiming a return'}`, async t => {
    const r = policyRig(t); await r.event();
    if (running) r.brainSwitch.cancel = () => ({ ok: false, reason: 'running', cancelled: false });
    r.advance(1001); await r.tick();
    if (running) {
      assert.equal(r.store.read().swaps[0].windows.main.state, 'switching');
      r.complete('main'); r.complete('side');
      assert.equal(r.calls.length, 2);
      await r.tick(); assert.equal(r.calls.length, 4);
      r.complete('main'); r.complete('side');
    }
    assert.equal(r.store.read().swaps.length, 0);
    assert.equal(r.dms.filter(row => row.text.includes('换回来了')).length, running ? 1 : 0);
  });
}

test('T does not overwrite a current third brain even without a manual done receipt', async t => {
  const r = policyRig(t); await r.event(); r.complete('main'); r.complete('side');
  r.configs.set('main', normalizeAgent({ ...r.rows[0], runner: 'claude', model: 'her-third-choice' }, r.spaces));
  r.advance(1001); await r.tick();
  assert.equal(r.calls.filter(row => row.id === 'main').length, 1);
  assert.equal(r.store.read().swaps[0].windows.main, undefined);
  assert.equal(r.configs.get('main').model, 'her-third-choice');
});

test('clearing future fallback does not change the recorded return target or deadline', async t => {
  const r = policyRig(t); await r.event(); r.complete('main'); r.complete('side');
  const before = structuredClone(r.store.read().swaps[0]);
  delete r.spaces[0].fallback;
  await r.event();
  assert.deepEqual(r.store.read().swaps[0], before);
  r.advance(1001); await r.tick();
  assert.equal(r.calls.length, 4);
  r.complete('main'); r.complete('side');
  assert.equal(r.store.read().swaps.length, 0);
});

test('a same_brain rejection after reconciliation remains an ordinary outgoing failure', async t => {
  const r = policyRig(t); await r.event();
  r.refusals.set('main', 'same_brain'); await r.restart();
  assert.equal(r.store.read().swaps[0].windows.main.state, 'failed');
  assert.equal(r.configs.get('main').runner, 'claude');
});

test('an asynchronous return failure stays pending, retries next tick and only reports once', async t => {
  const r = policyRig(t); await r.event(); r.complete('main'); r.complete('side');
  r.advance(1001); await r.tick();
  r.complete('main', { ok: false, reason: 'switch_failed' }); r.complete('side');
  const count = r.dms.length;
  assert.equal(r.store.read().swaps[0].windows.main.state, 'returning');
  await r.tick(); r.complete('main', { ok: false, reason: 'switch_failed' });
  assert.equal(r.dms.length, count);
  await r.tick(); r.complete('main');
  assert.equal(r.store.read().swaps.length, 0);
});

for (const mode of ['fresh above', 'earlier above', 'fresh below', 'refresh failed']) {
  test(`at T, ${mode} ${mode.endsWith('above') ? 'extends T' : 'trusts T'}`, async t => {
    const r = policyRig(t); await r.event(); r.complete('main'); r.complete('side');
    const oldT = r.store.read().swaps[0].resetsAt;
    r.advance(1001);
    r.manager.refreshQuotas = async () => {
      if (mode === 'refresh failed') throw new Error('fixture refresh failed');
      r.sample('claude', mode === 'fresh below' ? 39 : 50, r.now() + 10000,
        mode === 'earlier above' ? Date.parse(oldT) - 1 : r.now());
    };
    await r.tick();
    if (mode.endsWith('above')) {
      assert.equal(r.calls.length, 2);
      assert.equal(r.store.read().swaps[0].resetsAt, new Date(r.now() + 10000).toISOString());
    } else {
      assert.equal(r.calls.length, 4);
      assert.equal(r.store.read().swaps[0].resetsAt, oldT);
    }
  });
}

for (const kind of ['default Claude', 'named Claude', 'Pi', 'explicit default Claude']) {
  test(`${kind} returns through the original prepare/validate with the original brain fields`, async t => {
    const { defaultClaudeHome } = require('../src/config');
    const { quotaProfileFor } = require('../src/lib/runners');
    const r = policyRig(t);
    const row = r.rows[0];
    if (kind === 'named Claude') {
      row.claudeHome = path.join(r.accounts, 'secondary'); fs.mkdirSync(row.claudeHome);
    } else if (kind === 'explicit default Claude') row.claudeHome = defaultClaudeHome();
    else if (kind === 'Pi') {
      row.runner = 'pi'; row.pi = { provider: 'openai-codex', model: 'original-codex', extensions: [], args: [] };
      delete row.model;
      r.sample('codex');
    }
    r.configs.set('main', normalizeAgent(row, r.spaces));
    const account = kind === 'Pi' ? null : quotaProfileFor(r.configs.get('main')).account || null;
    if (account) r.sample('claude', 50, r.now() + 1000, r.now(), 10080, account);
    const before = structuredClone(r.configs.get('main'));
    const switched = kind === 'default Claude' ? ['main', 'side'] : ['main'];
    await r.event(kind === 'Pi' ? 'codex' : 'claude', account);
    for (const id of switched) r.complete(id);
    r.advance(1001); await r.tick();
    for (const id of switched) r.complete(id);
    const restored = r.configs.get('main');
    for (const field of ['runner', 'model', 'effort', 'permissions', 'contextLimit', 'claudeHome']) {
      assert.deepEqual(restored[field], before[field], field);
    }
    assert.equal(restored.claudeHomeExplicit, kind === 'explicit default Claude' ? false : before.claudeHomeExplicit);
    if (kind === 'Pi') {
      assert.equal(restored.pi.provider, before.pi.provider);
      assert.equal(restored.pi.model, before.pi.model);
    }
  });
}

test('unrestorable non-account Claude is never queued outgoing and is named in the aggregate report', async t => {
  const r = policyRig(t);
  const original = r.rows[0];
  original.claudeHome = path.join(r.spaces[0].workDir, 'not-an-account');
  fs.mkdirSync(original.claudeHome);
  assert.deepEqual(validateAgents(r.rows, r.spaces).errors, []);
  r.configs.set('main', normalizeAgent(original, r.spaces));
  r.sample('claude', 50, r.now() + 1000, r.now(), 10080, 'not-an-account');
  await r.event('claude', 'not-an-account');
  assert.deepEqual(r.calls.map(row => row.id), [], 'an unrecoverable window is never queued');
  assert.equal(r.store.read().swaps[0].windows.main.reason, 'unrestorable');
  assert.equal(r.store.read().swaps[0].windows.main.state, 'failed');
  assert.match(r.dms[0].text, /这只换过去就换不回原样，没换/);
  assert.equal(r.dms[0].text.includes(original.claudeHome), false);
});

test('a confirmed Claude default login permits the outgoing switch; an E1 failure stays failed and tells once', async t => {
  const r = policyRig(t);
  r.rows[0].runner = 'pi'; r.rows[0].pi = { provider: 'openai-codex', model: 'original', extensions: [], args: [] };
  delete r.rows[0].model;
  r.configs.set('main', normalizeAgent(r.rows[0], r.spaces));
  r.spaces[0].fallback = { brain: { runner: 'claude', provider: 'claude', model: 'sonnet' }, at: 40 };
  r.login.loggedIn = false;
  r.sample('codex'); r.sample('claude', 0, r.now() + 1000, r.now() + 1);
  await r.event('codex');
  assert.deepEqual(r.calls.map(row => row.id), ['main']);
  r.complete('main', { ok: false, reason: 'forge_failed' });
  r.complete('main', { ok: false, reason: 'forge_failed' });
  assert.equal(r.store.read().swaps[0].windows.main.state, 'failed');
  assert.deepEqual(r.holds.map(hold => hold.id), ['main'], 'outgoing failure on the original account holds once');
  assert.equal(r.dms.length, 2);
});

test('an exhausted backup is told once without routing a third brain', async t => {
  const r = policyRig(t); await r.event(); r.complete('main'); r.complete('side');
  r.sample('kimi', 99); await r.event('kimi'); await r.event('kimi');
  assert.equal(r.calls.length, 2);
  assert.equal(r.store.read().swaps.length, 1);
  assert.equal(r.dms.filter(row => row.text.includes('不再换第三个')).length, 1);
});

test('one actual return and one manual removal still produce exactly one returned report', async t => {
  const r = policyRig(t); await r.event(); r.complete('main'); r.complete('side');
  r.advance(1001); await r.tick(); r.complete('main');
  r.manager.emit('brain-switch:done', { agent: 'side', by: 'manual', ok: true });
  assert.equal(r.store.read().swaps.length, 0);
  assert.equal(r.dms.filter(row => row.text.includes('换回来了')).length, 1);
});

for (const expired of [false, true]) {
  test(`a real side-resume commit is observed after roster commit, ${expired ? 'after T returns' : 'before T waits'}`, async t => {
    const { createSideResume } = require('../src/lib/side-resume');
    const r = policyRig(t); await r.event(); r.complete('main'); r.complete('side');
    const side = r.rows.find(row => row.id === 'side'); side.side.collected = true;
    r.configs.set('side', normalizeAgent(side, r.spaces));
    r.manager.emit('side:collect', { agent: 'side', phase: 'end' });
    assert.equal(r.store.read().swaps[0].windows.side.state, 'collected');
    if (expired) {
      r.advance(1001); await r.tick(); r.complete('main');
      assert.match(r.dms.find(row => row.text.includes('换回来了')).text, /额度副窗.*等接回时再换/);
      assert.equal(r.store.read().swaps[0].windows.side.state, 'collected');
    }
    let inCommit = false;
    r.manager.rename = (id, cfg) => {
      r.configs.set(id, normalizeAgent(cfg, r.spaces));
      r.manager.emit('roster:local', {});
      return true;
    };
    r.rosterStore.commitRoster = (next, spaces, update) => {
      inCommit = true; update(next); r.rows.splice(0, r.rows.length, ...next); inCommit = false;
    };
    const originalQueue = r.brainSwitch.queue;
    r.brainSwitch.queue = (...args) => {
      assert.equal(inCommit, false, 'quota queue must not run inside commitRoster callback');
      assert.equal(r.rows.find(row => row.id === 'side').side.collected, false);
      return originalQueue(...args);
    };
    const resume = createSideResume({ manager: r.manager, rosterStore: r.rosterStore,
      threads: { async getThread() { return null; }, async writeHolder() {} },
      sideCfgOf: id => r.configs.get(id), collecting: new Set(),
      commitSide(id, mutate) {
        const next = r.rows.map(row => row.id === id ? mutate({ ...row }) : row);
        r.rosterStore.commitRoster(next, r.spaces, agents => r.manager.rename(id, agents.find(row => row.id === id)));
      },
      async briefingContext() { return { orders: [] }; }, sendFirst() {}, isIdleNow: () => false,
      armIdle() {}, say() {},
    });
    const result = await resume.resume({ id: 'side', orderRefs: [] });
    assert.equal(result.ok, true);
    await flush(); await r.subject.settled();
    assert.equal(r.calls.filter(row => row.id === 'side').length, expired ? 2 : 1);
    if (expired) { r.complete('side'); assert.equal(r.store.read().swaps.length, 0); }
    else assert.equal(r.store.read().swaps[0].windows.side.state, 'away');
  });
}

test('stopping during login read leaves no late record, queue, DM or log', async t => {
  const r = policyRig(t);
  let release;
  const wait = new Promise(resolve => { release = resolve; });
  r.login.listProviders = async () => { await wait; return { providers: [{ id: 'kimi-coding', loggedIn: true }] }; };
  const work = r.event(); await flush(); r.subject.stop(); release(); await work;
  assert.equal(r.calls.length, 0);
  assert.equal(r.dms.length, 0);
  assert.equal(r.logs.length, 0);
  assert.equal(r.store.read().swaps.length, 0);
});

function realSideOpening(r, briefing) {
  const { createSideWindows } = require('../src/lib/side-window');
  r.manager.add = row => { r.configs.set(row.id, normalizeAgent(row, r.spaces)); return true; };
  r.manager.rename = (id, row) => {
    r.configs.set(id, normalizeAgent(row, r.spaces)); r.manager.emit('roster:local', {}); return true;
  };
  r.manager.sendBackgroundMessage = async () => ({ text: '' });
  r.manager.runtime = () => ({ state: 'busy' });
  r.rosterStore.commitRoster = (next, spaces, update) => {
    update(next); r.rows.splice(0, r.rows.length, ...next);
  };
  const sides = createSideWindows({ manager: r.manager, rosterStore: r.rosterStore,
    store: { db: { prepare: () => ({ run() {} }) } },
    timers: { setTimeout: () => ({ unref() {} }), clearTimeout() {} } });
  sides.threads.getThread = async name => {
    if (name === 'birth-race-branch') await briefing();
    return { name, kind: 'main', status: 'building', project: 'proj' };
  };
  sides.threads.branchFor = async () => ({ name: 'birth-race-branch' });
  sides.threads.threadOrders = async () => [];
  const quotaOpening = createQuotaSwapOpening({ store: r.store, manager: r.manager, quotaStore: r.quotaStore,
    workspaceBrain: r.brain, validateConfig: mouseConfigError, say: (...args) => r.logs.push(args), now: r.now });
  const opening = createWindowOpening({ manager: r.manager, rosterStore: r.rosterStore, sides,
    workspaceBrain: r.brain, quotaOpening, validateConfig: mouseConfigError });
  return { opening, sides, quotaOpening };
}

test('an inherited default Claude side returns to its reference birth fields with only the approved explicit-default exception', async t => {
  const reference = openingRig(t);
  reference.store.update(data => { data.swaps = []; });
  reference.rosterStore.roster[0].side = { parentThread: 'previous', branch: 'previous-branch', collected: false };
  reference.manager.add(reference.rosterStore.roster[0]);
  const baseline = await reference.opening.openSide({ workspace: 'ws', thread: 'reference', project: 'proj' });
  assert.equal(baseline.status, 201);
  const expected = reference.manager.get(baseline.id);
  assert.equal(expected.claudeHomeExplicit, true, 'the old inherited path explicitly copies the default directory');
  const r = policyRig(t); delete r.spaces[0].brain;
  r.rows.splice(1, 1); r.configs.delete('side');
  r.rows[0].side = { parentThread: 'previous', branch: 'previous-branch', collected: false };
  r.configs.set('main', normalizeAgent(r.rows[0], r.spaces));
  assert.deepEqual(validateAgents(r.rows, r.spaces).errors, []);
  await r.event(); r.complete('main');
  const { opening } = realSideOpening(r, async () => {});
  const born = await opening.openSide({ workspace: 'ws', thread: 'birth-race', project: 'proj' });
  assert.equal(born.status, 201);
  assert.equal(r.manager.get(born.id).runner, 'pi');
  r.advance(1001); await r.tick(); r.complete('main'); r.complete(born.id);
  const restored = r.manager.get(born.id);
  for (const field of ['runner', 'model', 'effort', 'contextLimit', 'permissions']) {
    assert.deepEqual(restored[field], expected[field], field);
  }
  assert.equal(path.resolve(restored.claudeHome), path.resolve(expected.claudeHome));
  assert.equal(restored.claudeHomeExplicit, false);
});

test('a new inherited unrestorable Claude still opens by the old path without using B or registering', async t => {
  const r = openingRig(t);
  const custom = path.join(r.space.workDir, 'non-account-home'); fs.mkdirSync(custom);
  r.rosterStore.roster[0].claudeHome = custom;
  r.manager.add(r.rosterStore.roster[0]);
  const born = await r.opening.openSide({ workspace: 'ws', thread: 'unrestorable-new', project: 'proj' });
  assert.equal(born.status, 201);
  assert.equal(r.manager.get(born.id).runner, 'claude');
  assert.equal(r.manager.get(born.id).claudeHome, custom);
  assert.equal(r.store.read().swaps[0].windows[born.id], undefined);
});

test('a side born before T stays recorded while its real side briefing is still waiting', async t => {
  const r = policyRig(t); await r.event(); r.complete('main'); r.complete('side');
  let release;
  const blocked = new Promise(resolve => { release = resolve; });
  const { opening } = realSideOpening(r, () => blocked);
  const pending = opening.openSide({ workspace: 'ws', thread: 'birth-race', project: 'proj' });
  await flush();
  const born = r.manager.list().find(row => !['main', 'side'].includes(row.id));
  assert.ok(born, 'the real side.open already committed its new B window');
  const recordedBeforeReply = !!r.store.read().swaps[0].windows[born.id];
  r.advance(1001); await r.tick(); r.complete('main'); r.complete('side');
  release();
  const result = await pending;
  assert.equal(result.status, 201);
  assert.equal(recordedBeforeReply, true, 'the born window must be recorded before the asynchronous briefing can cross T');
  assert.equal(r.calls.filter(row => row.id === born.id).length, 1, 'the new window was queued to return at T');
  r.complete(born.id);
  assert.equal(r.store.read().swaps.length, 0);
});

test('a briefing exception after the birth preserves both the original error and the return record', async t => {
  const r = policyRig(t); await r.event(); r.complete('main'); r.complete('side');
  const { opening } = realSideOpening(r, async () => {});
  const error = new Error('fixture briefing after committed birth');
  t.mock.method(require('../src/lib/side-briefing'), 'openingMessage', () => { throw error; });
  await assert.rejects(opening.openSide({ workspace: 'ws', thread: 'birth-race', project: 'proj' }), got => got === error);
  const born = r.manager.list().find(row => !['main', 'side'].includes(row.id));
  assert.ok(born);
  assert.equal(r.store.read().swaps[0].windows[born.id].state, 'away');
  r.advance(1001); await r.tick();
  assert.equal(r.calls.filter(row => row.id === born.id).length, 1);
  r.complete('main'); r.complete('side'); r.complete(born.id);
  assert.equal(r.configs.get(born.id).runner, 'claude');
  assert.equal(r.store.read().swaps.length, 0);
});

test('the real side.open resume branch returns its old id without registering the unused new id', async t => {
  const { sideEntry } = require('../src/lib/window-side-entry');
  const r = policyRig(t); await r.event(); r.complete('main'); r.complete('side');
  const side = r.rows.find(row => row.id === 'side');
  side.side.branch = 'birth-race-branch'; side.side.collected = true;
  r.configs.set('side', normalizeAgent(side, r.spaces));
  r.manager.emit('side:collect', { agent: 'side', phase: 'end' });
  const { sides, quotaOpening } = realSideOpening(r, async () => {});
  const space = r.spaces[0];
  const selected = quotaOpening.select(space, { body: r.brain.toWindowConfig(space.brain),
    template: r.rows[0], brainSelected: true, explicit: false });
  const next = sideEntry({ space, parent: r.rows[0], mouse: space, template: selected.template,
    body: selected.body, parentThread: 'birth-race', branch: 'birth-race-branch',
    brainSelected: selected.brainSelected });
  const result = await quotaOpening.openSide(selected, next.id, () => sides.open({ entry: next }));
  assert.equal(result.ok, true); assert.equal(result.id, 'side'); assert.equal(result.resumed, true);
  assert.equal(r.manager.get(next.id), undefined);
  assert.equal(r.store.read().swaps[0].windows[next.id], undefined);
  assert.deepEqual(Object.keys(r.store.read().swaps[0].windows).sort(), ['main', 'side']);
});

for (const sameAccount of [false, true]) {
  test(`the real quota event with fake Node CLIs ${sameAccount ? 'holds on the same account' : 'switches and reports'}`, verifyLiveQuota(sameAccount));
}

function verifyLiveQuota(sameAccount) { return async t => {
  const { spawn } = require('node:child_process');
  const { once } = require('node:events');
  const { setTimeout: delay } = require('node:timers/promises');
  const http = require('node:http');
  const { build } = require('../src/server');
  const { currentSessionFile } = require('../src/lib/session-handoff');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'quota-swap-e1-'));
  const marker = require('node:crypto').randomUUID();
  const procs = [];
  let ctx, server;
  t.after(async () => {
    if (ctx) {
      ctx.meetings.detach(); ctx.projectDocuments.detach(); ctx.hub.detach(); ctx.dispatcher.detach();
      ctx.lifetick.stop(); ctx.threadWatcher.stop(); await ctx.manager.destroyAll(); ctx.login.destroy();
    }
    for (const proc of procs) if (proc.exitCode === null && proc.signalCode === null) {
      const closed = once(proc, 'close'); proc.kill('SIGTERM'); await closed;
    }
    if (server) { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); }
    if (ctx) { ctx.logbook.close(); await ctx.store.close(); }
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const script = path.join(dir, 'fake.cjs');
  fs.writeFileSync(script, String.raw`
const fs = require('node:fs'), path = require('node:path');
const [runner, root, id, record, reset, marker] = process.argv.slice(2);
if (runner === 'auth') { console.log(JSON.stringify({ status: 'ready', provider: 'kimi-coding', authType: 'oauth' })); process.exit(0); }
const say = row => process.stdout.write(JSON.stringify(row) + '\n');
fs.writeFileSync(path.join(root, 'ready-' + runner), String(process.pid));
if (runner === 'claude') say({ type: 'system', subtype: 'init', session_id: id });
require('node:readline').createInterface({ input: process.stdin }).on('line', line => {
  const row = JSON.parse(line);
  if (row.type === 'get_state' || row.type === 'get_session_stats') {
    say({ type: 'response', id: row.id, command: row.type, success: true,
      data: { sessionId: id, sessionFile: record, isStreaming: false, contextUsage: { tokens: 12, contextWindow: 200000 } } });
    return;
  }
  const text = row.type === 'prompt' ? row.message : row.type === 'user' ? row.message.content : null;
  if (typeof text !== 'string') return;
  const handoff = text.match(/存到[： ]+([^。\n]+\.md)/);
  if (handoff) {
    fs.mkdirSync(path.dirname(handoff[1]), { recursive: true }); fs.writeFileSync(handoff[1], marker);
    const date = new Date(Date.now() + 1000); fs.utimesSync(handoff[1], date, date);
  }
  if (text === 'TRIGGER-QUOTA') say({ type: 'rate_limit_event', rate_limit_info: {
    unifiedWindows: { seven_day: { utilization: 0.5, resetsAt: Number(reset) } } } });
  if (runner === 'claude') say({ type: 'result', result: text, session_id: id,
    usage: { input_tokens: 12, output_tokens: 1 } });
  else {
    if (row.type === 'prompt') say({ type: 'response', command: 'prompt', id: row.id, success: true, data: { disposition: 'started' } });
    say({ type: 'agent_start' });
    say({ type: 'message_end', message: { role: 'assistant', content: [{ type: 'text', text }] } });
    say({ type: 'agent_settled' });
  }
});
`);
  const token = 'quota-e1-fixture-token-abcdefghijklmnop';
  const workDir = path.join(dir, 'work'); fs.mkdirSync(workDir);
  const space = { id: 'quota-space', displayName: `独有工作区 ${marker}`, workDir,
    brain: { runner: 'claude', provider: 'claude', model: 'opus' } };
  const raw = { id: 'quota-live', displayName: `独有 @ 窗口 ${marker}`, workspace: space.id,
    transport: 'local', runner: 'claude', model: 'opus', permissions: 'ask' };
  const agentsFile = path.join(dir, 'agents.json'), tokenFile = path.join(dir, 'auth.json');
  fs.writeFileSync(agentsFile, JSON.stringify({ agents: [raw], workspaces: [space] }));
  fs.writeFileSync(tokenFile, JSON.stringify({ token }), { mode: 0o600 });
  const config = { host: '127.0.0.1', port: 0, dbPath: path.join(dir, 'db.sqlite'),
    archivePath: path.join(dir, 'archive.jsonl'), tokenFile, workspaces: [space],
    claudeAccountsDir: path.join(dir, 'accounts'), projectsDir: path.join(dir, 'projects'),
    projectDiscoveryFile: path.join(dir, 'discovery.json'), nudge: { enabled: false }, delivery: {},
    contextWatch: { enabled: false }, notify: { type: 'none' }, remoteBridge: { enabled: false } };
  ctx = build({ config, agents: [normalizeAgent(raw, [space])], roster: [raw], agentsFile }, {
    kimiQuota: { async get() { return null; } },
    pi: { async listProviders() { return { pi: { available: true }, providers: [
      { id: 'kimi-coding', loggedIn: true, credential: 'oauth' }] }; },
    async listModels() { return [{ id: BACKUP.model }]; }, async modelContextWindow() { return 200000; },
    windowStartup() { return { command: [process.execPath] }; } },
    claudeLogin: { async provider() { return { id: 'claude', loggedIn: true }; } },
  });
  const reset = Math.floor((Date.now() + 60000) / 1000);
  ctx.manager.deps.startFailureLimit = 0;
  ctx.manager.deps.spawn = (_command, args, options) => {
    const rt = ctx.manager.runtime('quota-live');
    const command = args.includes('auth') && args.includes('check') ? 'auth' : rt.cfg.runner;
    const proc = spawn(process.execPath, [script, command, dir, rt.sessionId || 'new-pi',
      currentSessionFile(fs, rt.cfg, rt) || '', String(reset), marker], options);
    procs.push(proc); return proc;
  };
  server = http.createServer(ctx.app);
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  async function call(method, route, body) {
    const response = await fetch(`http://127.0.0.1:${server.address().port}${route}`, {
      method, headers: { 'content-type': 'application/json', Authorization: `Bearer ${token}` },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    return { status: response.status, body: await response.json() };
  }
  const configured = await call('PUT', `/api/main-agent/workspaces/${space.id}/fallback`, { brain: sameAccount ? space.brain : BACKUP, at: 1 });
  assert.equal(configured.status, 200, JSON.stringify(configured.body));
  const before = await call('GET', '/api/agents/quota-live/seat');
  assert.equal(Object.hasOwn(before.body, 'quotaSwap'), false);
  const rt = ctx.manager.runtime('quota-live');
  assert.equal(rt.adoptSession('original-claude', null, 'claude'), true);
  const entry = rt.listSessions().sessions.find(row => row.sessionId === 'original-claude');
  assert.equal(rt.switchSession(entry.localSessionId, 'switch').ok, true);
  const file = currentSessionFile(fs, rt.cfg, rt);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify({ type: 'user', uuid: 'original', parentUuid: null,
    message: { role: 'user', content: `original ${marker}` } }) + '\n');
  await rt.send('READY');
  assert.ok(fs.existsSync(path.join(dir, 'ready-claude')), 'the fake process reported ready before the trigger');
  await rt.send('TRIGGER-QUOTA').catch(error => { if (!sameAccount) throw error; });
  if (sameAccount) {
    for (let i = 0; i < 100 && !rt.humanReviewHeld(); i++) await delay(20);
    assert.deepEqual(rt.status().humanReviewHold, { reason: 'quota', releaseAt: new Date(reset * 1000).toISOString() });
    assert.equal(ctx.manager.runtime('quota-live'), rt);
    assert.equal(rt.proc, null, 'the real routed hold stopped the fake foreground Claude');
    assert.equal(Object.hasOwn((await call('GET', '/api/agents/quota-live/seat')).body, 'quotaSwap'), false);
    return;
  }
  const deadline = Date.now() + 10000;
  while (!(ctx.manager.get('quota-live').runner === 'pi' && ctx.manager.status()['quota-live'].lastBrainSwitch?.ok)) {
    assert.ok(Date.now() < deadline, JSON.stringify(ctx.logbook.query().entries));
    await delay(10);
  }
  const record = JSON.parse(fs.readFileSync(path.join(dir, 'quota-swaps.json'), 'utf8'));
  assert.equal(record.swaps[0].windows['quota-live'].state, 'away');
  assert.equal(JSON.parse(fs.readFileSync(agentsFile, 'utf8')).agents[0].runner, 'pi');
  const seat = (await call('GET', '/api/agents/quota-live/seat')).body;
  assert.deepEqual(Object.keys(seat.quotaSwap).sort(), ['from', 'provider', 'resetsAt', 'state', 'to']);
  assert.equal(seat.quotaSwap.state, 'away');
  const messages = ctx.store.db.prepare('SELECT content,metadata FROM messages WHERE channel=? ORDER BY id').all('dm-quota-live');
  const notice = messages.find(row => row.content.startsWith('【壳子报的，不是'));
  assert.ok(notice, 'the real routed DM was read back from its authoritative database');
  assert.ok(notice.content.includes(space.displayName));
  assert.ok(notice.content.includes(raw.displayName.replaceAll('@', '＠')));
  assert.ok(notice.content.includes(new Date(reset * 1000).toLocaleString('zh-CN', {
    year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hour12: false })));
  assert.equal(JSON.parse(notice.metadata).caller, 'dm:post');
  await ctx.manager.runtime('quota-live').send('BACKUP-READY');
  assert.ok(fs.existsSync(path.join(dir, 'ready-pi')), 'the backup also ran the fake Node CLI');
  assert.equal((await call('POST', '/api/dm/quota-live/post', { content: `independent ${marker}` })).status, 200);
  assert.ok(ctx.store.db.prepare('SELECT content FROM messages WHERE channel=?').all('dm-quota-live')
    .some(row => row.content === `independent ${marker}`));
}; }

for (const mode of ['100', '99', 'stale']) {
  test(`Claude ${mode} uses only this family's fresh snapshot, never a refresh`, async t => {
    t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: new Date('2026-11-11T00:00:00Z') });
    const made = makeRuntime({ runner: 'claude', config: { displayName: '停窗 ＠ 专用鼠' } });
    const quotaStore = new QuotaStore(made.dir);
    quotaStore.record({ provider: 'claude', observedAt: new Date(Date.now() - (mode === 'stale' ? 120001 : 0)).toISOString(),
      windows: [{ minutes: 10080, usedPercent: mode === '99' ? 99 : 100,
        resetsAt: new Date(Date.now() + 600_000).toISOString() }] });
    const manager = new AgentManager([made.cfg], { dataDir: made.dir, quotaStore, spawn: made.spawn });
    const runtime = manager.runtime(made.cfg.id);
    let refreshed = 0;
    manager.refreshQuotas = async () => { refreshed++; throw new Error('Claude must not refresh'); };
    const reports = [], logs = [];
    manager.on('log', row => logs.push(row));
    const subject = createQuotaHold({ manager, report: (...args) => reports.push(args) });
    t.after(async () => { subject.stop(); await manager.destroyAll(); await cleanup(made); });
    manager.emit('flow', { agent: made.cfg.id, kind: 'error', turn: true });
    await flush();
    assert.equal(refreshed, 0);
    const held = mode === '100';
    assert.equal(runtime.humanReviewHeld(), held);
    assert.equal(reports.length, held ? 1 : 0);
    if (!held) assert.equal(logs.some(row => row.message.includes('额度停窗未判')), false);
    if (held) assert.match(reports[0][1], /claude 7 天额度用完/);
  });
}

async function tableRig(t, phase) {
  const r = policyRig(t); await r.event();
  if (['away', 'returning', 'collected'].includes(phase)) { r.complete('main'); r.complete('side'); }
  if (phase === 'returning') {
    r.advance(1001); await r.tick();
    const calls = r.calls.length; await r.tick();
    assert.equal(r.calls.length, calls, 'an active return waits for its done receipt at T');
  }
  if (phase === 'failed') r.complete('side', { ok: false, reason: 'cybersecurity_hold' });
  if (phase === 'collected') {
    r.configs.get('side').side.collected = true;
    r.manager.emit('side:collect', { agent: 'side', phase: 'end' });
  }
  return r;
}

test('the state table keeps repeated quota events inert in every active record phase', async t => {
  for (const phase of ['switching', 'away', 'returning']) {
    const r = await tableRig(t, phase);
    const explicit = { ...r.rows[0], id: 'explicit-P', displayName: '手选 P',
      side: { parent: 'main', parentThread: 'manual-line', branch: 'manual-branch', collected: false } };
    r.rows.push(explicit); r.configs.set(explicit.id, normalizeAgent(explicit, r.spaces));
    assert.deepEqual(validateAgents(r.rows, r.spaces).errors, []);
    r.sample('claude', 50, r.now() + 10000, r.now() + 1);
    const before = structuredClone(r.store.read()), calls = r.calls.length, messages = r.dms.length;
    await r.event();
    assert.deepEqual(r.store.read(), before, phase);
    assert.equal(r.calls.length, calls, phase);
    assert.equal(r.dms.length, messages, phase);
  }
});

test('the state table removes superseded and removed windows in every recorded phase', async t => {
  for (const phase of ['switching', 'away', 'returning', 'failed', 'collected']) {
    for (const reason of ['superseded', 'removed', 'agent:removed']) {
      if (reason === 'superseded' && !['switching', 'returning'].includes(phase)) continue;
      const r = await tableRig(t, phase);
      if (reason === 'agent:removed') {
        r.configs.delete('side'); r.manager.emit('agent:removed', { agent: 'side' });
      } else r.manager.emit('brain-switch:done', { agent: 'side', by: 'quota', ok: false, reason });
      assert.equal(r.store.read().swaps[0].windows.side, undefined, phase + ' ' + reason);
    }
  }
});

test('the state table preserves each collected in-flight phase and skips it at T', async t => {
  for (const phase of ['switching', 'away', 'returning']) {
    const r = await tableRig(t, phase);
    r.configs.get('side').side.collected = true;
    r.manager.emit('brain-switch:done', { agent: 'side', by: 'quota', ok: false, reason: 'collected' });
    assert.equal(r.store.read().swaps[0].windows.side.state, 'collected', phase);
    const calls = r.calls.filter(row => row.id === 'side').length;
    if (phase !== 'returning') r.advance(1001);
    await r.tick();
    assert.equal(r.store.read().swaps[0].windows.side.state, 'collected', phase);
    assert.equal(r.calls.filter(row => row.id === 'side').length, calls, phase);
  }
});

test('the state table distinguishes asynchronous security refusal outgoing and returning', async t => {
  for (const phase of ['switching', 'returning']) {
    const r = await tableRig(t, phase);
    r.manager.emit('brain-switch:done', { agent: 'side', by: 'quota', ok: false, reason: 'cybersecurity_hold' });
    assert.equal(r.store.read().swaps[0].windows.side.state, phase === 'switching' ? 'failed' : 'returning');
    assert.match(r.dms.at(-1).text, /网安/);
    const calls = r.calls.filter(row => row.id === 'side').length, messages = r.dms.length;
    r.refusals.set('side', 'cybersecurity_hold'); await r.tick(); await r.tick();
    assert.equal(r.calls.filter(row => row.id === 'side').length, calls + (phase === 'returning' ? 2 : 0));
    assert.equal(r.dms.length, messages);
  }
});

test('the state table postpones every phase on a fresh high reset and stays still before the new T', async t => {
  for (const phase of ['switching', 'away', 'returning', 'failed', 'collected']) {
    const r = await tableRig(t, phase);
    if (phase !== 'returning') r.advance(1001);
    const nextT = r.now() + 10000, calls = r.calls.length, messages = r.dms.length;
    let refreshes = 0;
    r.manager.refreshQuotas = async () => { refreshes++; r.sample('claude', 50, nextT, r.now()); };
    await r.tick();
    assert.equal(r.store.read().swaps[0].resetsAt, new Date(nextT).toISOString(), phase);
    assert.equal(r.store.read().swaps[0].windows.side.state, phase, phase);
    await r.tick();
    assert.equal(refreshes, 1, phase);
    assert.equal(r.calls.length, calls, phase);
    assert.equal(r.dms.length, messages, phase);
  }
});

const KIRO_BACKUP = { runner: 'acp', provider: 'kiro', model: 'kiro-auto', acp: { command: '/fake/kiro-cli' } };

test('a Kiro backup reading 96% keeps the windows where they are, and the backup is asked right before the decision', async t => {
  const r = policyRig(t);
  r.spaces[0].fallback = { brain: KIRO_BACKUP, at: 40 };
  r.manager.refreshProviderQuota = async (provider) => {
    r.providerRefreshes().push(provider);
    r.sample('kiro', 96, r.now() + 86_400_000, r.now(), 43200);
  };
  await r.event();
  assert.deepEqual(r.providerRefreshes(), ['kiro'], 'only the backup provider is asked, once');
  assert.equal(r.calls.length, 0, 'no window is sent away');
  assert.equal(r.dms.length, 1);
  assert.match(r.dms[0].text, /额度/);
  assert.equal(r.store.read().notices.length, 1);
});

test('clearing the backup while the Kiro reading is being fetched queues nothing', async t => {
  const r = policyRig(t);
  r.spaces[0].fallback = { brain: KIRO_BACKUP, at: 40 };
  r.manager.refreshProviderQuota = async (provider) => {
    r.providerRefreshes().push(provider);
    r.spaces[0].fallback = null;
    r.sample('kiro', 10, r.now() + 86_400_000, r.now(), 43200);
  };
  await r.event();
  assert.deepEqual(r.providerRefreshes(), ['kiro'], 'the reading was asked for');
  assert.deepEqual(r.calls, [], 'no window is queued once the backup is gone');
  assert.deepEqual(r.store.read().swaps, []);
});

test('a Kiro backup below the line gets the windows, and a silent backup does not block them', async t => {
  const below = policyRig(t);
  below.spaces[0].fallback = { brain: KIRO_BACKUP, at: 40 };
  below.manager.refreshProviderQuota = async () => below.sample('kiro', 10, below.now() + 86_400_000, below.now(), 43200);
  await below.event();
  assert.deepEqual(below.calls.map(row => row.id).sort(), ['main', 'side']);

  const silent = policyRig(t);
  silent.spaces[0].fallback = { brain: KIRO_BACKUP, at: 40 };
  silent.manager.refreshProviderQuota = async () => {};
  await silent.event();
  assert.deepEqual(silent.calls.map(row => row.id).sort(), ['main', 'side'], 'no reading never counts as over the line');
});

test('a Kiro window that cannot come back is held, never sent away', async t => {
  const r = policyRig(t, [
    { id: 'kiro', displayName: 'Kiro 窗', workspace: 'ws', transport: 'local', runner: 'acp',
      acp: { provider: 'kiro', model: 'kiro-auto', command: '/fake/kiro-cli' } },
  ]);
  r.spaces[0].fallback = { brain: BACKUP, at: 95 };
  r.sample('kiro', 100, r.now() + 86_400_000, r.now(), 43200);
  await r.event('kiro');
  assert.equal(r.calls.length, 0, 'nothing is queued');
  assert.equal(r.store.read().swaps.length, 0, 'no record claims a switch that cannot happen');
  assert.deepEqual(r.holds.map(hold => hold.id), ['kiro']);
  assert.equal(r.holds[0].at, 95);
});

test('a line on the default Claude account hands over only that account\'s windows and names the other one by its directory', async t => {
  const r = policyRig(t);
  const home = path.join(r.accounts, 'account-x');
  fs.mkdirSync(home);
  r.rows[1].claudeHome = home;
  r.configs.set('side', normalizeAgent(r.rows[1], r.spaces));
  r.spaces[0].fallback = { brain: { runner: 'claude', provider: 'claude', model: 'sonnet', account: 'account-x' }, at: 40 };
  r.sample('claude', 50, r.now() + 1000, r.now(), 10080);
  r.sample('claude', 5, r.now() + 1000, r.now(), 10080, 'account-x');
  await r.event('claude');
  assert.deepEqual(r.calls.map(row => row.id), ['main'], 'the window already on the other account is not sent anywhere');
  assert.equal(r.calls[0].body.claudeHome, home);
  const row = r.store.read().swaps[0];
  assert.equal('account' in row, false, 'a swap made from the default account keeps that row as it was');
  assert.equal(row.fallback.brain.account, 'account-x');
  assert.match(r.dms[0].text, /改用 claude\/claude\/sonnet\/account-x/);
  assert.equal(r.dms[0].text.includes('@'), false);
});

test('a Claude backup account that is already over the line is reported instead of switched into', async t => {
  const r = policyRig(t);
  r.spaces[0].fallback = { brain: { runner: 'claude', provider: 'claude', model: 'sonnet', account: 'account-x' }, at: 40 };
  r.sample('claude', 50, r.now() + 1000, r.now(), 10080);
  r.sample('claude', 100, r.now() + 1000, r.now(), 10080, 'account-x');
  await r.event('claude');
  assert.deepEqual(r.calls, []);
  assert.equal(r.store.read().swaps.length, 0);
  assert.equal(r.store.read().notices.length, 1);
  assert.equal(r.dms.length, 1);
  assert.match(r.dms[0].text, /备用模型那家也到线了/);
});

test('at T the return is judged by the account the windows came from, never by the backup account', async t => {
  const r = policyRig(t);
  fs.mkdirSync(path.join(r.accounts, 'account-x'));
  r.spaces[0].fallback = { brain: { runner: 'claude', provider: 'claude', model: 'sonnet', account: 'account-x' }, at: 40 };
  r.sample('claude', 50, r.now() + 1000, r.now(), 10080);
  r.sample('claude', 5, r.now() + 1000, r.now(), 10080, 'account-x');
  await r.event('claude');
  r.complete('main'); r.complete('side');
  const oldT = r.store.read().swaps[0].resetsAt;
  r.advance(1001);
  r.manager.refreshQuotas = async () => {
    r.sample('claude', 5, r.now() + 10000, r.now());
    r.sample('claude', 100, r.now() + 10000, r.now(), 10080, 'account-x');
  };
  await r.tick();
  assert.equal(r.store.read().swaps[0].resetsAt, oldT, 'the backup account being over the line never extends the return');
  assert.deepEqual(r.calls.map(row => row.id), ['main', 'side', 'main', 'side']);
  assert.equal(r.calls.slice(2).every(row => !('claudeHome' in row.body)), true, 'both come back to the default account');
});

test('a window moved to another account is not queued again by the record of the account it left', async t => {
  const r = policyRig(t);
  const home = path.join(r.accounts, 'account-x');
  fs.mkdirSync(home);
  r.sample('claude', 100, r.now() + 1000, r.now(), 10080);
  await r.event('claude');
  assert.deepEqual(r.calls.map(row => row.id), ['main', 'side'], 'both default-account windows are sent away');
  r.rows[0].claudeHome = home;
  r.configs.set('main', normalizeAgent(r.rows[0], r.spaces));
  const before = r.calls.length;
  await r.restart();
  assert.deepEqual(r.calls.slice(before).map(row => row.id), ['side'],
    'only the window still on the default account is queued again');
  assert.equal(r.store.read().swaps[0].windows.main, undefined, 'the record no longer claims a window that left the account');
});
