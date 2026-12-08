const test = require('node:test');
const cleanupDirs = [];
test.after(() => {
  for (const dir of cleanupDirs) fs.rmSync(dir, { recursive: true, force: true });
});
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { once } = require('node:events');
const { start } = require('../src/server');
const { normalizeAgent } = require('../src/config');
const { KimiQuota } = require('../src/lib/kimi-quota');
const QuotaStore = require('../src/lib/QuotaStore');
const ClaudeRunner = require('../src/lib/runners/claude');
const { quotaProfileFor } = require('../src/lib/runners');
const assertPrivateFile = require('./assert-private-file');

const observedAt = '2026-01-02T03:00:00.000Z';
const windows = [{ minutes: 300, usedPercent: 17, resetsAt: '2026-01-02T08:00:00.000Z' }];
function directory(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'quota-snapshots-'));
  cleanupDirs.push(root);
  return root;
}
async function boot(root, source, codexSource = { get: async () => null }) {
  const token = 'fixture-quota-token', tokenFile = path.join(root, 'auth.json');
  fs.writeFileSync(tokenFile, JSON.stringify({ token }), { mode: 0o600 });
  const agents = [ ['one', 'pi', 'openai-codex'], ['two', 'pi', 'openai-codex'], ['three', 'claude'],
    ['four', 'pi', 'kimi-coding'], ['five', 'pi', 'kimi-coding'], ['six', 'pi', 'example-api'], ['seven', 'pi'],
    ['eight', 'pi', 'openai'], ['nine', 'pi', 'anthropic'], ['ten', 'pi', 'deepseek'] ]
    .map(([id, runner, provider]) => normalizeAgent({ id, displayName: id, transport: 'local', runner,
      workDir: path.join(root, id), pi: { provider, command: ['fixture-pi'], sessionDir: path.join(root, 'sessions') } }));
  const before = Object.fromEntries(['SIGINT', 'SIGTERM'].map(signal => [signal, new Set(process.listeners(signal))]));
  const ctx = start({ loaded: { config: { host: '127.0.0.1', port: 0, dbPath: path.join(root, 'test.db'),
    archivePath: path.join(root, 'archive.jsonl'), projectsDir: path.join(root, 'projects'),
    projectDiscoveryFile: path.join(root, 'project-discovery.json'), tokenFile,
    nudge: { enabled: false }, contextWatch: { enabled: false }, notify: { type: 'none' }, delivery: {}, workspaces: [] }, agents }, kimiQuota: source, codexQuota: codexSource });
  await once(ctx.server, 'listening');
  const added = Object.fromEntries(Object.entries(before).map(([signal, prior]) => [signal, process.listeners(signal).filter(fn => !prior.has(fn))]));
  const get = async route => {
    const res = await fetch(`http://127.0.0.1:${ctx.server.address().port}${route}`, { headers: { Authorization: `Bearer ${token}` } });
    assert.equal(res.status, 200); return res.json();
  };
  return { ctx, get, async close() {
    for (const [signal, handlers] of Object.entries(added)) for (const fn of handlers) process.off(signal, fn);
    ctx.login.destroy(); ctx.nudger.stop(); ctx.telegram.destroy(); ctx.lifetick.stop(); ctx.manager.destroyAll();
    ctx.meetings.detach(); ctx.projectDocuments.detach(); ctx.hub.detach(); ctx.dispatcher.detach();
    ctx.server.closeAllConnections(); await new Promise(resolve => ctx.server.close(resolve));
    ctx.logbook.close(); await ctx.store.close();
  } };
}

test('billing survives no runtime, readTodo-created runtime and probe while quota samples persist', async t => {
  const root = directory(t), source = { get: async () => null };
  let h = await boot(root, source); t.after(() => h.close());
  let status = await h.get('/api/agents/status');
  assert.equal(status.one.quota.provider, 'codex'); assert.equal(status.one.quota.observedAt, null);
  assert.equal(status.three.quota.provider, 'claude'); assert.equal(status.four.quota.provider, 'kimi');
  assert.equal(status.one.quota.billing, 'subscription'); assert.equal(status.four.quota.billing, 'subscription');
  assert.equal(status.six.quota.billing, 'metered'); assert.equal(status.seven.quota.billing, 'unknown');
  assert.equal(status.eight.quota.billing, 'unknown'); assert.equal(status.nine.quota.billing, 'metered');
  assert.equal(status.ten.quota.billing, 'metered');
  for (const id of ['one', 'four', 'eight', 'nine', 'ten']) {
    await h.get(`/api/agent/${id}/todo`);
    assert.equal(h.ctx.manager.runtime(id).runner.billing, 'unknown');
  }
  status = await h.get('/api/agents/status');
  assert.equal(status.one.quota.billing, 'subscription'); assert.equal(status.four.quota.billing, 'subscription');
  assert.equal(status.eight.quota.billing, 'unknown'); assert.equal(status.nine.quota.billing, 'metered');
  assert.equal(status.ten.quota.billing, 'metered');
  for (const id of ['one', 'four', 'eight', 'nine', 'ten']) {
    assert.equal(status[id].processAlive, false);
    assert.equal(status[id].process.reason, 'never-started');
  }
  const meteredRuntime = h.ctx.manager.runtime('six');
  meteredRuntime.runner.billing = 'metered';
  assert.equal((await h.get('/api/agents/six/status')).quota.billing, 'metered');
  const subscriptionRuntime = h.ctx.manager.runtime('eight');
  subscriptionRuntime.runner.billing = 'subscription';
  assert.equal((await h.get('/api/agents/eight/status')).quota.billing, 'subscription');
  for (const [id, provider] of [['one', 'codex'], ['three', 'claude'], ['four', 'kimi']]) {
    h.ctx.manager.runtime(id)._handleSignal({ type: 'quota', provider, windows, observedAt });
  }
  h.ctx.manager.runtime('one')._handleSignal({ type: 'quota', provider: 'codex', windows: [{ ...windows[0], usedPercent: 99 }], observedAt: '2026-01-01T00:00:00Z' });
  status = await h.get('/api/agents/status');
  assert.deepEqual(status.one.quota.windows, windows); assert.deepEqual(status.two.quota.windows, windows);
  assert.equal(status.two.quota.observedAt, observedAt); assert.equal(h.ctx.manager.instances.has('two'), false);
  assert.equal(status.eight.quota.provider, 'codex'); assert.deepEqual(status.eight.quota.windows, windows);
  await h.close(); h = await boot(root, source);
  status = await h.get('/api/agents/status');
  for (const id of ['one', 'two', 'three', 'four', 'five']) {
    assert.deepEqual(status[id].quota.windows, windows); assert.equal(status[id].quota.observedAt, observedAt);
    assert.ok(Number.isFinite(Date.parse(status[id].quota.now)));
  }
  const single = await h.get('/api/agents/two/status');
  assert.deepEqual(single.quota.windows, windows); assert.equal(single.quota.observedAt, observedAt);
  h.ctx.manager.runtime('two');
  assert.deepEqual((await h.get('/api/agents/two/status')).quota.windows, windows);
  const disk = JSON.parse(fs.readFileSync(path.join(root, 'quota-snapshots.json')));
  assert.equal(disk.samples.length, 3);
  assertPrivateFile(path.join(root, 'quota-snapshots.json'), () => assert.equal(fs.statSync(path.join(root, 'quota-snapshots.json')).mode & 0o777, 0o600));
});

test('real startup refreshes Kimi without a model process, shares sixty-second cache and retains old time on failure', async t => {
  const root = directory(t); let now = Date.parse(observedAt), requests = 0, codexRequests = 0, fail = false;
  const source = new KimiQuota({ now: () => now,
    run: (_command, _args, _options, cb) => cb(null, JSON.stringify({ status: 'ready', credentials: 'fixture-only' })),
    request: async () => { requests++; if (fail) throw new Error('fixture failure'); return { ok: true, json: async () => ({ usages: { limit_5h: { used_ratio: .17, reset_time: windows[0].resetsAt } } }) }; },
  });
  const codexSource = { get: async () => {
    codexRequests++;
    return { type: 'quota', provider: 'codex', windows };
  } };
  const h = await boot(root, source, codexSource); t.after(() => h.close());
  assert.equal(requests, 1); assert.equal(codexRequests, 1, 'legacy subscription windows trigger a shared startup read without starting a model');
  const startup = await h.get('/api/agents/status');
  for (const id of ['one', 'two', 'three', 'four', 'five', 'six', 'seven', 'eight', 'nine', 'ten']) {
    assert.equal(startup[id].state, 'unspawned', `${id} must stay unspawned after quota refresh`);
    assert.equal(h.ctx.manager.instances.has(id), false);
  }
  await h.ctx.manager.refreshQuotas();
  assert.equal(requests, 1);
  let status = await h.get('/api/agents/status');
  assert.equal(status.four.quota.observedAt, observedAt); assert.equal(status.five.quota.observedAt, observedAt);
  assert.equal(status.four.processAlive, false); assert.equal(status.five.processAlive, false);
  now += 59_999; await h.ctx.manager.refreshQuotas();
  assert.equal(requests, 1); assert.equal((await h.get('/api/agents/four/status')).quota.observedAt, observedAt);
  fail = true; now++;
  await h.ctx.manager.refreshQuotas();
  assert.equal(requests, 2);
  status = await h.get('/api/agents/status'); assert.equal(status.four.quota.observedAt, observedAt);
  assert.deepEqual(status.four.quota.windows, windows);
  assert.match(fs.readFileSync(path.join(root, 'server-log.jsonl'), 'utf8'), /quota request unavailable/);
  for (const id of ['four', 'five']) {
    assert.equal(status[id].state, 'unspawned');
    assert.equal(h.ctx.manager.instances.has(id), false);
  }
  h.ctx.manager.runtime('eight').runner.billing = 'subscription';
  const beforeCodex = codexRequests;
  await h.ctx.manager.refreshQuotas();
  assert.equal(codexRequests, beforeCodex + 1, 'both providers share one refresh call');
  status = await h.get('/api/agents/status');
  assert.equal(status.eight.quota.provider, 'codex');
  assert.deepEqual(status.eight.quota.windows, windows);
  assert.equal(status.one.quota.provider, 'codex', 'legacy windows share the refreshed account snapshot');
});

test('Codex cards survive stream events and failed reads, publish card-only changes, and never persist', async t => {
  const root = directory(t);
  let current = { type: 'quota', provider: 'codex', windows, observedAt,
    resetCredits: { availableCount: 2, cards: [{ id: 'fixture-a', expiresAt: null, title: 'Full reset' }], observedAt } };
  const source = { get: async () => { if (!current) throw new Error('fixture-read-failed'); return current; } };
  const h = await boot(root, { get: async () => null }, source); t.after(() => h.close());
  let status = await h.get('/api/agents/status');
  assert.deepEqual(status.one.quota.resetCredits, current.resetCredits);
  assert.deepEqual(status.two.quota.resetCredits, current.resetCredits, 'unstarted windows get the same cards');
  assert.equal(status.eight.quota.resetCredits, undefined, 'unknown new-provider billing has no cards');
  h.ctx.manager.runtime('eight').runner.billing = 'subscription';
  assert.deepEqual((await h.get('/api/agents/eight/status')).quota.resetCredits, current.resetCredits);
  const events = [];
  h.ctx.manager.on('quota', event => events.push(event));
  current = { ...current, observedAt: '2026-01-02T04:00:00.000Z',
    resetCredits: { availableCount: 1, cards: [], observedAt: '2026-01-02T04:00:00.000Z' } };
  await h.ctx.manager.refreshQuotas();
  assert.equal(events.length, 1);
  assert.deepEqual(events[0].resetCredits, current.resetCredits);
  assert.equal(events[0].observedAt, observedAt, 'card-only changes keep the quota-window timestamp');
  h.ctx.manager.runtime('one')._handleSignal({ type: 'quota', provider: 'codex', windows,
    observedAt: '2026-01-02T05:00:00.000Z' });
  assert.deepEqual(events.at(-1).resetCredits, current.resetCredits, 'pi stream quota events retain the cards');
  const retained = current.resetCredits;
  current = null;
  await h.ctx.manager.refreshQuotas();
  status = await h.get('/api/agents/status');
  assert.deepEqual(status.two.quota.resetCredits, retained, 'read failure retains the old cards and their time');
  const disk = fs.readFileSync(path.join(root, 'quota-snapshots.json'), 'utf8');
  assert.equal(disk.includes('resetCredits'), false);
  assert.equal(disk.includes('fixture-a'), false);
  const restarted = new QuotaStore(root);
  assert.equal(restarted.forWindow(quotaProfileFor({ runner: 'pi', pi: { provider: 'openai-codex' } })).resetCredits, undefined);
  assert.deepEqual(restarted.forWindow(quotaProfileFor({ runner: 'pi', pi: { provider: 'openai-codex' } })).windows, windows);
});

test('quota file validates records, strips unknown fields and preserves last persisted value on failed writes', t => {
  const root = directory(t), lines = [], logbook = { append: row => lines.push(row) };
  fs.writeFileSync(path.join(root, 'quota-snapshots.json'), '{broken');
  const store = new QuotaStore(root, { logbook, now: () => Date.parse(observedAt) });
  const cfg = { runner: 'pi', pi: { provider: 'openai-codex' } };
  assert.equal(store.forWindow(quotaProfileFor(cfg)).observedAt, null); assert.equal(lines.length, 1);
  assert.equal(store.forWindow(quotaProfileFor({ runner: 'pi', pi: { provider: 'openai' } })).billing, 'unknown');
  assert.equal(store.forWindow(quotaProfileFor({ runner: 'pi', pi: { provider: 'openai-codex' } }, 'unknown')).billing, 'subscription');
  assert.equal(store.forWindow(quotaProfileFor({ runner: 'pi', pi: { provider: 'kimi-coding' } }, 'unknown')).billing, 'subscription');
  assert.equal(store.forWindow(quotaProfileFor({ runner: 'pi', pi: { provider: 'anthropic' } }, 'unknown')).billing, 'metered');
  assert.equal(store.forWindow(quotaProfileFor({ runner: 'pi', pi: { provider: 'deepseek' } })).billing, 'metered');
  assert.equal(store.forWindow(quotaProfileFor({ runner: 'pi', pi: { provider: 'openai' } }, 'unknown')).billing, 'unknown');
  assert.equal(store.forWindow(quotaProfileFor({ runner: 'pi', pi: { provider: 'openai' } }, 'subscription')).billing, 'subscription');
  assert.equal(store.forWindow(quotaProfileFor({ runner: 'pi', pi: { provider: 'openai' } }, 'subscription')).provider, 'codex');
  assert.equal(store.forWindow(quotaProfileFor({ runner: 'pi', pi: { provider: 'openai' } }, 'metered')).billing, 'metered');
  assert.equal(store.forWindow(quotaProfileFor({ runner: 'pi', pi: { provider: 'openai' } }, 'metered')).provider, null);
  store.record({ provider: 'codex', windows, credential: 'must-not-persist' });
  assert.deepEqual(store.forWindow(quotaProfileFor({ runner: 'pi', pi: { provider: 'openai' } }, 'subscription')).windows, windows);
  assert.equal(fs.readFileSync(store.file, 'utf8').includes('must-not-persist'), false);
  store.record({ provider: 'codex', windows: [{ ...windows[0], usedPercent: 101 }], observedAt });
  assert.deepEqual(store.forWindow(quotaProfileFor(cfg)).windows, windows);
  const file = store.file;
  store.file = path.join(root, 'not-a-file'); fs.mkdirSync(store.file);
  store.record({ provider: 'codex', windows: [{ ...windows[0], usedPercent: 20 }], observedAt: '2026-01-02T04:00:00Z' });
  assert.deepEqual(store.forWindow(quotaProfileFor(cfg)).windows, windows);
  assert.deepEqual(JSON.parse(fs.readFileSync(file)).samples[0].windows, windows);
  assert.ok(lines.some(row => row.text.includes('save failed')));
});

test('Codex repeated reads advance unchanged window and card observation times in memory and on disk', t => {
  const root = directory(t), store = new QuotaStore(root);
  const cfg = { runner: 'pi', pi: { provider: 'openai-codex' } };
  const resetCredits = { availableCount: 1,
    cards: [{ id: 'fixture-repeat', expiresAt: null, title: 'Full reset' }], observedAt };
  store.record({ provider: 'codex', windows, observedAt, resetCredits });
  const nextAt = '2026-01-02T04:00:00.000Z';
  const result = store.record({ provider: 'codex', windows, observedAt: nextAt,
    resetCredits: { ...resetCredits, cards: resetCredits.cards.map(card => ({ ...card })), observedAt: nextAt } });
  assert.equal(result.observedAt, nextAt);
  assert.equal(result.resetCredits.observedAt, nextAt);
  assert.equal(store.forWindow(quotaProfileFor(cfg)).observedAt, nextAt);
  const disk = JSON.parse(fs.readFileSync(store.file, 'utf8'));
  assert.equal(disk.samples.find(entry => entry.provider === 'codex').observedAt, nextAt);
  assert.equal(JSON.stringify(disk).includes('resetCredits'), false);
  assert.equal(new QuotaStore(root).forWindow(quotaProfileFor(cfg)).observedAt, nextAt);
});

test('a Fable window rides along until its own reset with its own read time, survives a restart, and old files still read', t => {
  const unified = fable => ({ five_hour: { utilization: 0.53, resetsAt: 1795962000, status: 'allowed' },
    seven_day: { utilization: 0.07, resetsAt: 1796342400, status: 'allowed' },
    ...(fable === undefined ? {} : { seven_day_overage_included: { utilization: fable, resetsAt: 1796342400, status: 'allowed' } }) });
  const event = fable => ({ type: 'rate_limit_event', rate_limit_info: { status: 'allowed', resetsAt: 1795962000,
    rateLimitType: 'five_hour', overageStatus: 'rejected', overageDisabledReason: 'org_level_disabled', isUsingOverage: false,
    unifiedWindows: unified(fable) } });
  const root = directory(t), work = path.join(root, 'work');
  fs.mkdirSync(work);
  const claude = new ClaudeRunner({ id: 'fable', runner: 'claude', contextLimit: 200_000, compactKind: 'work', workDir: work,
    claudeHome: path.join(root, 'missing-claude-home'), localMcp: true, kimiCu: false });
  let clock = Date.parse('2026-11-29T12:32:00.000Z');
  const store = new QuotaStore(root, { now: () => clock });
  const record = fable => store.record({ ...claude.translate(event(fable)).find(signal => signal.type === 'quota'),
    observedAt: new Date(clock).toISOString() });
  const profile = { identity: 'claude', billing: 'subscription' };
  const fableRows = target => target.forWindow(profile).windows.filter(row => row.model);
  const weeklyReset = new Date(1796342400 * 1000).toISOString();

  const firstRead = new Date(clock).toISOString();
  record(0.4);
  assert.deepEqual(fableRows(store), [{ minutes: 10_080, usedPercent: 40, resetsAt: weeklyReset, model: 'fable', observedAt: firstRead }]);
  assert.ok(store.forWindow(profile).windows.filter(row => !row.model).every(row => !Object.hasOwn(row, 'observedAt')),
    'five-hour and seven-day rows keep their shape');

  clock += 3_600_000;
  record(undefined);
  assert.equal(store.forWindow(profile).observedAt, new Date(clock).toISOString());
  assert.deepEqual(fableRows(store), [{ minutes: 10_080, usedPercent: 40, resetsAt: weeklyReset, model: 'fable', observedAt: firstRead }],
    'a turn without the Fable window keeps the last one and its own read time');
  assert.deepEqual(new QuotaStore(root, { now: () => clock }).forWindow(profile).windows, store.forWindow(profile).windows,
    'a restart reads the kept Fable row back');

  clock += 3_600_000;
  record(0.9);
  assert.deepEqual(fableRows(store), [{ minutes: 10_080, usedPercent: 90, resetsAt: weeklyReset, model: 'fable',
    observedAt: new Date(clock).toISOString() }], 'a newer Fable window replaces the old one');

  clock = Date.parse(weeklyReset) + 1000;
  record(undefined);
  assert.deepEqual(fableRows(store), [], 'a Fable row past its own reset is dropped on the next write');
  assert.equal(JSON.parse(fs.readFileSync(store.file, 'utf8')).samples[0].windows.some(row => row.model), false);

  const legacy = directory(t), oldRows = [{ minutes: 10_080, usedPercent: 12, resetsAt: weeklyReset }];
  fs.writeFileSync(path.join(legacy, 'quota-snapshots.json'), JSON.stringify({ version: 1,
    samples: [{ provider: 'claude', observedAt: firstRead, windows: oldRows }] }));
  assert.deepEqual(new QuotaStore(legacy).forWindow(profile).windows, oldRows, 'a file from before the Fable row still reads');

  const broken = directory(t), lines = [];
  fs.writeFileSync(path.join(broken, 'quota-snapshots.json'), JSON.stringify({ version: 1, samples: [{ provider: 'claude',
    observedAt: firstRead, windows: [...oldRows, { ...oldRows[0], model: '', observedAt: firstRead }] }] }));
  assert.equal(new QuotaStore(broken, { logbook: { append: row => lines.push(row) } }).forWindow(profile).observedAt, null,
    'an empty model rejects the whole sample, same as any other bad row');
  assert.ok(lines.some(row => row.text.includes('invalid quota snapshot ignored')));
});

const pastReset = (() => {
  const reset = '2026-12-04T00:00:00.000Z', earlier = '2026-12-03T20:00:00.000Z';
  return { reset, later: '2026-12-04T05:00:00.000Z',
    shared: [{ minutes: 300, usedPercent: 50, resetsAt: earlier }, { minutes: 10_080, usedPercent: 30, resetsAt: reset }],
    fable: { minutes: 10_080, usedPercent: 60, resetsAt: reset, model: 'fable' },
    onDisk: (root, account) => JSON.parse(fs.readFileSync(path.join(root, 'quota-snapshots.json'), 'utf8'))
      .samples.find(entry => entry.account === account) };
})();

test('another account writing after a Fable reset drops that expired Fable row from the file and from memory', t => {
  const { reset, later, shared, fable, onDisk } = pastReset;
  let clock = Date.parse('2026-12-03T12:00:00.000Z');
  const tick = () => new Date(clock += 1000).toISOString();
  const accountA = { identity: 'claude', billing: 'subscription', account: 'a' };
  const root = directory(t), store = new QuotaStore(root, { now: () => clock });
  store.record({ provider: 'claude', account: 'a', observedAt: tick(), windows: [...shared, fable] });
  assert.equal(onDisk(root, 'a').windows.some(row => row.model), true);
  clock = Date.parse(reset) + 1000;
  store.record({ provider: 'claude', account: 'b', observedAt: tick(),
    windows: [{ minutes: 300, usedPercent: 5, resetsAt: later }, { minutes: 10_080, usedPercent: 1, resetsAt: later }] });
  assert.deepEqual(onDisk(root, 'a').windows, shared, 'another account writing drops the expired Fable row and leaves the shared rows alone');
  assert.deepEqual(new QuotaStore(root, { now: () => clock }).forWindow(accountA).windows, shared, 'a restart does not read it back');
  assert.deepEqual(store.forWindow(accountA).windows, shared, 'memory matches the file');
});

test('an event that itself carries a Fable window past its reset does not write that row', t => {
  const { reset, shared, fable, onDisk } = pastReset;
  const clock = Date.parse(reset) + 1000;
  const root = directory(t), store = new QuotaStore(root, { now: () => clock });
  const kept = store.record({ provider: 'claude', account: 'a', observedAt: new Date(clock).toISOString(), windows: [...shared, fable] });
  assert.equal(onDisk(root, 'a').windows.some(row => row.model), false, 'an event carrying an expired Fable window does not write it');
  assert.deepEqual(kept.windows, shared);
});
