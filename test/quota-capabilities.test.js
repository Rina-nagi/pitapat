'use strict';

require('./clean-caller-env');
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { EventEmitter } = require('node:events');
const runners = require('../src/lib/runners');
const createQuotaHold = require('../src/lib/quota-hold');
const { normalizeAgent, validateAgents } = require('../src/config');
const { AgentManager } = require('../src/lib/agent-manager');
const QuotaStore = require('../src/lib/QuotaStore');

test('a never-started Claude window reports subscription quota through manager.status', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'quota-capabilities-'));
  const raw = { id: 'cold-claude', transport: 'local', runner: 'claude', workDir: root };
  assert.deepEqual(validateAgents([raw]).errors, []);
  const manager = new AgentManager([normalizeAgent(raw)], {
    dataDir: root, quotaStore: new QuotaStore(root),
    spawn: () => assert.fail('reading cold quota must not start the brain'),
  });
  t.after(() => { manager.destroyAll(); fs.rmSync(root, { recursive: true, force: true }); });
  const status = manager.status()['cold-claude'];
  assert.equal(status.quota.billing, 'subscription');
  assert.equal(status.quota.provider, 'claude');
  assert.equal(status.state, 'unspawned');
  assert.equal(manager.instances.size, 0);
});

test('a fourth brain without quota identity stays unknown through the store and the flow gate', async t => {
  class FourthBrain {
    static quotaProfile() { return { identity: null, billing: 'unknown' }; }
  }
  const capabilitiesFor = runners.capabilitiesFor;
  const quotaProfileFor = runners.quotaProfileFor;
  const fourth = { ...capabilitiesFor('exec'), liveQuota: true };
  t.mock.method(runners, 'capabilitiesFor', name => name === 'fourth' ? fourth : capabilitiesFor(name));
  const profile = t.mock.method(runners, 'quotaProfileFor', (cfg, billing) => (
    cfg.runner === 'fourth' ? FourthBrain.quotaProfile(cfg, billing) : quotaProfileFor(cfg, billing)
  ));
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'quota-fourth-'));
  const cfg = { id: 'fourth', runner: 'fourth', transport: 'local' };
  const store = new QuotaStore(root);
  const logs = [], reports = [];
  let reads = 0, holds = 0, runtimeCalls = 0;
  const runtime = { runner: { billing: 'unknown' }, humanReviewHeld: () => false,
    holdForHumanReview: () => { holds++; return true; } };
  const manager = Object.assign(new EventEmitter(), {
    deps: { quotaStore: store }, get: () => cfg,
    runtime: () => { runtimeCalls++; return runtime; },
    refreshQuotas: async () => { reads++; },
  });
  manager.on('log', row => logs.push(row));
  const subject = createQuotaHold({ manager, report: (...args) => reports.push(args) });
  t.after(() => { subject.stop(); fs.rmSync(root, { recursive: true, force: true }); });
  const quota = store.forWindow(runners.quotaProfileFor(cfg, runtime.runner.billing));
  assert.equal(quota.provider, null);
  assert.equal(quota.billing, 'unknown');
  for (const kind of ['retry', 'error']) manager.emit('flow', { agent: cfg.id, kind, turn: true });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(profile.mock.callCount(), 3);
  assert.equal(runtimeCalls, 2);
  assert.equal(reads, 0);
  assert.equal(holds, 0);
  assert.deepEqual(logs, []);
  assert.deepEqual(reports, []);
});

test('legal non-local unknown runner names bypass quota answers and local capabilities', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'quota-nonlocal-'));
  const raw = ['remote', 'terminal'].map(transport => ({
    id: transport, transport, runner: 'outside-brain', workDir: path.join(root, transport),
    ...(transport === 'terminal' ? { terminal: { adapter: 'fake' } } : {}),
  }));
  assert.deepEqual(validateAgents(raw).errors, []);
  const profile = t.mock.method(runners, 'quotaProfileFor');
  const capabilities = t.mock.method(runners, 'capabilitiesFor');
  const manager = new AgentManager(raw.map(cfg => normalizeAgent(cfg)), {
    dataDir: root, quotaStore: new QuotaStore(root),
    spawn: () => assert.fail('non-local quota must not start a local brain'),
  });
  const logs = [], reports = [];
  manager.on('log', row => logs.push(row));
  const subject = createQuotaHold({ manager, report: (...args) => reports.push(args) });
  t.after(() => { subject.stop(); manager.destroyAll(); fs.rmSync(root, { recursive: true, force: true }); });
  const status = manager.status();
  assert.equal(status.remote.state, 'offline');
  assert.equal(status.terminal.state, 'unknown');
  for (const cfg of raw) {
    assert.equal(Object.hasOwn(status[cfg.id], 'quota'), false);
    for (const kind of ['retry', 'error']) manager.emit('flow', { agent: cfg.id, kind, turn: true });
  }
  await manager.refreshQuotas();
  assert.equal(profile.mock.callCount(), 0);
  assert.equal(capabilities.mock.callCount(), 0);
  assert.equal(manager.instances.size, 0);
  assert.deepEqual(logs, []);
  assert.deepEqual(reports, []);
});

for (const runner of ['claude', 'exec', 'pi']) {
  test(`${runner} non-queryable or metered windows never query or hold on a flow failure`, async t => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'quota-ineligible-'));
    const raw = { id: runner, transport: 'local', runner, workDir: root,
      ...(runner === 'exec' ? { exec: { command: process.execPath, args: [] } } : {}),
      ...(runner === 'pi' ? { pi: { provider: 'openai', model: 'fixture-model',
        command: ['fixture-pi'], extensions: [], args: [] } } : {}),
    };
    assert.deepEqual(validateAgents([raw]).errors, []);
    const manager = new AgentManager([normalizeAgent(raw)], {
      dataDir: root, quotaStore: new QuotaStore(root),
      spawn: () => assert.fail('quota eligibility must not start the brain'),
    });
    const runtime = manager.runtime(raw.id);
    if (runner === 'pi') runtime.runner.billing = 'metered';
    const refresh = t.mock.method(manager, 'refreshQuotas', async () => {});
    const logs = [], reports = [];
    manager.on('log', row => logs.push(row));
    const subject = createQuotaHold({ manager, report: (...args) => reports.push(args) });
    t.after(() => { subject.stop(); manager.destroyAll(); fs.rmSync(root, { recursive: true, force: true }); });
    for (const kind of ['retry', 'error']) manager.emit('flow', { agent: raw.id, kind, turn: true });
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(refresh.mock.callCount(), 0);
    assert.equal(runtime.humanReviewHeld(), false);
    assert.deepEqual(logs, []);
    assert.deepEqual(reports, []);
  });
}

test('an exec window has no quota identity and unknown billing, cold and with a runtime', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'quota-exec-'));
  const raw = { id: 'exec', transport: 'local', runner: 'exec', workDir: root,
    exec: { command: process.execPath, args: [] } };
  assert.deepEqual(validateAgents([raw]).errors, []);
  const manager = new AgentManager([normalizeAgent(raw)], {
    dataDir: root, quotaStore: new QuotaStore(root),
    spawn: () => assert.fail('reading quota must not start the brain'),
  });
  t.after(() => { manager.destroyAll(); fs.rmSync(root, { recursive: true, force: true }); });
  const cold = manager.status().exec.quota;
  assert.equal(cold.provider, null);
  assert.equal(cold.billing, 'unknown');
  manager.runtime('exec');
  const warm = manager.status().exec.quota;
  assert.equal(warm.provider, null);
  assert.equal(warm.billing, 'unknown');
});

test('a running Pi window refreshes by the billing its own probe detected', async t => {
  // openai 这家光看 provider 推不出订阅；探测答了 subscription 才归 Codex 额度
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'quota-detected-'));
  const raw = { id: 'openai', transport: 'local', runner: 'pi', workDir: root,
    pi: { provider: 'openai', model: 'fixture-model', command: ['fixture-pi'], extensions: [], args: [] } };
  assert.deepEqual(validateAgents([raw]).errors, []);
  let codexReads = 0;
  const manager = new AgentManager([normalizeAgent(raw)], {
    dataDir: root, quotaStore: new QuotaStore(root),
    codexQuota: { get: () => { codexReads++; return null; } },
    spawn: () => assert.fail('refreshing quota must not start the brain'),
  });
  t.after(() => { manager.destroyAll(); fs.rmSync(root, { recursive: true, force: true }); });
  await manager.refreshQuotas();
  assert.equal(codexReads, 0, '没起过、没探测：按 provider 推不出订阅，不读');
  manager.runtime('openai').runner.billing = 'subscription';
  await manager.refreshQuotas();
  assert.equal(codexReads, 1);
});
