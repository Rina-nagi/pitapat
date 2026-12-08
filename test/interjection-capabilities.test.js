'use strict';

require('./clean-caller-env');
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { EventEmitter } = require('node:events');
const { PassThrough } = require('node:stream');
const capabilities = require('../src/lib/runner-capabilities');

test('a persistent fourth brain with no interjection delivers a busy group batch through the ordinary background path', async t => {
  const capabilitiesFor = capabilities.capabilitiesFor;
  const fourth = { ...capabilitiesFor('exec'), persistent: true };
  t.mock.method(capabilities, 'capabilitiesFor', name => name === 'fourth' ? fourth : capabilitiesFor(name));
  const HomeDelivery = require('../src/lib/HomeDelivery');
  const HomeGroupSettings = require('../src/lib/HomeGroupSettings');
  const HomeQueue = require('../src/lib/HomeQueue');
  const GroupInterjection = require('../src/lib/group-interjection');
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'interjection-capabilities-'));
  const cfg = { id: 'fourth', transport: 'local', runner: 'fourth',
    homeIdentity: { id: 'fourth-home', aliases: [] }, workspaceIdentity: { id: 'fourth-seat', aliases: [] } };
  let background = 0;
  let runtimeCalls = 0;
  let resolveDelivery;
  const delivered = new Promise(resolve => { resolveDelivery = resolve; });
  const manager = Object.assign(new EventEmitter(), {
    get: () => cfg,
    status: () => ({ fourth: { state: 'busy', runner: 'fourth', processAlive: true, queueLength: 0 } }),
    runtime: () => { runtimeCalls++; return null; },
    sendBackgroundMessage: (_id, _message, options) => {
      background++;
      options.onStart();
      resolveDelivery();
      return Promise.resolve({ text: '' });
    },
  });
  const settings = new HomeGroupSettings(directory);
  settings.update('home', { senders: ['human'], fallbackMinutes: 1 });
  const delivery = new HomeDelivery({ manager, directory, groupSettings: settings,
    connected: () => true, get: async () => ({}), post: async () => ({}),
    download: async () => Buffer.from(''), say() {} });
  const group = new GroupInterjection({ manager, settings, say() {} });
  t.after(() => { group.destroy(); delivery.destroy(); fs.rmSync(directory, { recursive: true, force: true }); });
  delivery.start();
  delivery.receive({ kind: 'group', windowTargets: ['fourth'], mouseTargets: [],
    message: { sender: 'human', content: 'ordinary group message', room: 'group-dev', attachments: [] } });
  const later = Date.now() + 11 * 60_000;
  t.mock.method(Date, 'now', () => later);
  delivery.tick();
  await delivered;
  assert.equal(background, 1);
  assert.equal(runtimeCalls, 0);
  assert.deepEqual(new HomeQueue(directory).pending('fourth'), []);
  const record = group.track({ windowId: 'fourth', sender: 'human', message: 'app group', immediateInterjection: true });
  group.queued(record);
  assert.equal(record.finished, true);
  assert.equal(group.records.size, 0);
  assert.equal(runtimeCalls, 0);
});

test('legal non-local runner names never enter local capability lookups in delivery, group or risk handling', () => {
  const { validateAgents, normalizeAgent } = require('../src/config');
  const { AgentManager } = require('../src/lib/agent-manager');
  const HomeDelivery = require('../src/lib/HomeDelivery');
  const HomeDeliveryDecision = require('../src/lib/home-delivery-decision');
  const GroupInterjection = require('../src/lib/group-interjection');
  const createRiskHold = require('../src/lib/cybersecurity-risk-hold');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'nonlocal-interjection-'));
  try {
    for (const transport of ['remote', 'terminal']) {
      const directory = path.join(root, transport);
      const raw = { id: transport, transport, runner: 'outside-brain', workDir: root,
        ...(transport === 'terminal' ? { terminal: { adapter: 'fake' } } : {}) };
      assert.deepEqual(validateAgents([raw]).errors, []);
      const manager = new AgentManager([normalizeAgent(raw)], { dataDir: directory });
      const delivery = new HomeDelivery({ manager, directory, connected: () => true,
        get: async () => ({}), post: async () => ({}), download: async () => Buffer.from(''), say() {} });
      const group = new GroupInterjection({ manager, settings: null, say() {} });
      let reports = 0;
      const risk = createRiskHold({ manager, report: () => { reports++; } });
      try {
        assert.equal(Object.hasOwn(manager.status()[transport], 'runner'), false);
        const decision = new HomeDeliveryDecision({ manager, notice() {}, clearNotice() {} });
        assert.deepEqual(decision.decide({ windowId: transport, target: 'none', kind: 'group' },
          manager.status()[transport]), { ready: false, mode: null });
        delivery.start();
        delivery.receive({ kind: 'group', windowTargets: [transport], mouseTargets: [],
          message: { sender: 'human', content: 'keep pending', room: 'group-dev', attachments: [] } });
        assert.doesNotThrow(() => delivery.tick());
        assert.equal(delivery.queue.pending(transport).length, 0);
        const record = group.track({ windowId: transport, sender: 'human', message: 'app group', immediateInterjection: true });
        assert.doesNotThrow(() => group.queued(record));
        assert.equal(record.finished, true);
        assert.doesNotThrow(() => manager.emit('log', { agent: transport, kind: 'turn-end', outcome: 'failed',
          message: 'flagged for possible cybersecurity risk' }));
        assert.equal(reports, 0);
        assert.equal(manager.instances.size, 0);
      } finally {
        risk.stop(); group.destroy(); delivery.destroy(); manager.destroyAll();
      }
    }
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('the shell environment implementation registry covers exactly the registered runner names', () => {
  const file = require.resolve('../src/lib/runners/shell-environments');
  const { shellEnvironmentFor } = require(file);
  const names = [...fs.readFileSync(file, 'utf8').matchAll(/^ {2}([a-z]+): /gm)].map(match => match[1]);
  assert.deepEqual(names.sort(), capabilities.runnerNames().sort());
  const environment = { FAKE_BRAIN_MARKER: 'fixture-only' };
  for (const runner of capabilities.runnerNames()) {
    assert.equal(shellEnvironmentFor({ runner, pi: { env: environment } }), runner === 'pi' ? environment : null);
    assert.equal(shellEnvironmentFor({ runner }), null);
  }
});

test('a Claude shell does not inherit the Pi-only environment from a legal normalized window', async t => {
  const { validateAgents, normalizeAgent } = require('../src/config');
  const { AgentRuntime } = require('../src/lib/agent-runtime');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'shell-environment-capabilities-'));
  const raw = { id: 'claude-shell', transport: 'local', runner: 'claude', workDir: root,
    pi: { env: { FAKE_BRAIN_MARKER: 'fixture-only' } } };
  assert.deepEqual(validateAgents([raw]).errors, []);
  let options;
  const proc = new EventEmitter();
  proc.stdout = new PassThrough(); proc.stderr = new PassThrough();
  proc.kill = () => proc.emit('close', null, 'SIGTERM');
  const runtime = new AgentRuntime(normalizeAgent(raw), { dataDir: root,
    shellSpawn: (_command, _args, value) => { options = value; return proc; } });
  t.after(() => { runtime.destroy(); fs.rmSync(root, { recursive: true, force: true }); });
  const done = new Promise(resolve => runtime.once('shell:done', resolve));
  runtime.startShell('printf fixture');
  assert.equal(options.env.FAKE_BRAIN_MARKER, undefined);
  proc.emit('close', 0);
  await done;
});
