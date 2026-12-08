'use strict';

require('./clean-caller-env');
const test = require('node:test');
const assert = require('node:assert/strict');
const runners = require('../src/lib/runners');

test('a fourth resumable brain with no prewrite, compactions or fixed window never enters those wash paths', async t => {
  const capabilitiesFor = runners.capabilitiesFor;
  const washProfileFor = runners.washProfileFor;
  const fourth = { ...capabilitiesFor('exec'), resume: true };
  t.mock.method(runners, 'capabilitiesFor', name => name === 'fourth' ? fourth : capabilitiesFor(name));
  t.mock.method(runners, 'washProfileFor', cfg => cfg.runner === 'fourth'
    ? washProfileFor({ runner: 'exec' }) : washProfileFor(cfg));
  const { AgentManager } = require('../src/lib/agent-manager');
  const { washRule, prewriteThresholdReached, thresholdReached } = require('../src/lib/auto-wash');
  const washSession = require('../src/lib/session-wash');
  const { SessionChangeLock } = require('../src/lib/session-change-lock');
  const cfg = { id: 'fourth', transport: 'local', runner: 'fourth', compactKind: 'work',
    autoWash: { enabled: true, by: 'compactions', limit: 1 } };
  const manager = new AgentManager([cfg]);
  t.after(() => manager.destroyAll());
  assert.equal(manager._handoffPrewrites.size, 0);
  assert.equal(manager.retryHandoffPrewrite(cfg.id, {}), false);
  assert.deepEqual(washRule(cfg), { modes: [], fixedLimit: null, hintTokens: null, hintOnlyWhenOff: false });
  assert.equal(runners.configuredContextWindow('fourth', 1000000), null);
  assert.equal(runners.supportsSession('fourth', 'resume'), true);
  const status = { compactions: 100, context: { tokens: 1000000, window: 1000000 } };
  assert.equal(thresholdReached(cfg, status), false);
  assert.equal(prewriteThresholdReached(cfg, status, 16384), false);
  const lock = new SessionChangeLock({ runner: 'fourth', ledger: { currentEntry: () => ({}) } });
  assert.equal(lock.piWashStop, null);
  assert.equal(lock.armWashStop({ state: 'busy', activeTurn: true, sessionId: 'source' }), false);
  const fs = require('node:fs');
  const path = require('node:path');
  const root = fs.mkdtempSync(path.join(require('node:os').tmpdir(), 'fourth-wash-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  cfg.workDir = root;
  let newSessions = 0;
  let released = 0;
  let writes = 0;
  const runtime = { beginSessionChange: () => 'token', currentSessionHasContent: () => true,
    startupBlocked: () => false, sessionId: null, localSessionId: 'fourth-local',
    newSession: (token, opening, reason) => {
      assert.equal(token, 'token'); assert.equal(reason, 'wash');
      assert.match(fs.readFileSync(opening, 'utf8'), /FOURTH-HANDOFF/);
      newSessions++; return { previous: 'source' };
    },
    endSessionChange: token => { assert.equal(token, 'token'); released++; } };
  manager.runtime = () => runtime;
  manager.sendBackgroundMessage = async (_id, text) => {
    writes++;
    const file = text.match(/存到 ([^。]+)。/)[1];
    fs.writeFileSync(file, 'FOURTH-HANDOFF');
    const time = new Date(Date.now() + 1000);
    fs.utimesSync(file, time, time);
  };
  assert.deepEqual(await washSession(manager, cfg.id, { onProgress() {} }), {
    status: 'done', washed: true, sessionId: null, localSessionId: 'fourth-local',
  });
  assert.equal(writes, 1);
  assert.equal(newSessions, 1);
  assert.equal(released, 1);
});

test('every prewrite capability has exactly one registered implementation and no unknown names', () => {
  const { HANDOFF_PREWRITES, handoffPrewriteFor } = require('../src/lib/handoff-prewrites');
  const acpProviders = require('../src/lib/acp-providers');
  const prewrites = name => name === 'acp'
    ? Object.keys(acpProviders).some(provider => runners.capabilitiesFor(name, provider).handoffPrewrite)
    : runners.capabilitiesFor(name).handoffPrewrite;
  const expected = runners.runnerNames().filter(prewrites);
  assert.ok(expected.includes('acp'), 'an ACP family that declares prewrite puts acp in the registry');
  assert.deepEqual(Object.keys(HANDOFF_PREWRITES).sort(), expected.sort());
  for (const name of expected) assert.equal(handoffPrewriteFor(name), HANDOFF_PREWRITES[name]);
  assert.throws(() => handoffPrewriteFor('unregistered'), /No handoff prewrite registered/);
  assert.equal(runners.capabilitiesFor('acp').handoffPrewrite, false, 'no family named, no prewrite');
  for (const [provider, { description, runtime }] of Object.entries(acpProviders)) {
    const declared = description.capabilities.handoffPrewrite === true;
    assert.equal(runners.capabilitiesFor('acp', provider).handoffPrewrite, declared, provider);
    assert.equal(!!runtime.sessionCopy, declared, `${provider}: a session copy exactly when prewrite is declared`);
    if (declared) {
      for (const part of ['dataRoot', 'copySession', 'removeCopy', 'writeTarget']) {
        assert.equal(typeof runtime.sessionCopy[part], 'function', `${provider}.sessionCopy.${part}`);
      }
    }
  }
});

test('non-local runner names pass the config and manager boundary without entering local prewrites', t => {
  const { validateAgents, normalizeAgent } = require('../src/config');
  const { AgentManager } = require('../src/lib/agent-manager');
  for (const transport of ['remote', 'terminal']) {
    const raw = { id: 'external', transport, runner: 'remote-only-brain', workDir: process.cwd(),
      ...(transport === 'terminal' ? { terminal: { adapter: 'fake' } } : {}) };
    assert.deepEqual(validateAgents([raw]).errors, []);
    const cfg = normalizeAgent(raw);
    assert.equal(cfg.runner, 'remote-only-brain');
    const manager = new AgentManager([cfg]);
    t.after(() => manager.destroyAll());
    assert.equal(manager.status()[cfg.id].state, transport === 'remote' ? 'offline' : 'unknown');
    assert.equal(manager._handoffPrewrites.size, 0);
    assert.equal(manager.retryHandoffPrewrite(cfg.id, {}), false);
  }
  const local = { id: 'local', transport: 'local', runner: 'remote-only-brain', workDir: process.cwd() };
  assert.ok(validateAgents([local]).errors.some(message => /runner "remote-only-brain" must be one of/.test(message)));
  assert.throws(() => new AgentManager([normalizeAgent(local)]), /Unknown runner "remote-only-brain"/);
});

test('disabling prewrite or leaving local transport destroys the existing prewrite', t => {
  const { validateAgents, normalizeAgent } = require('../src/config');
  const { AgentManager } = require('../src/lib/agent-manager');
  const local = { id: 'moving', transport: 'local', runner: 'claude', workDir: process.cwd(),
    autoWash: { enabled: true, by: 'tokens', limit: 150000 } };
  for (const change of [
    { transport: 'remote', runner: 'remote-only-brain' },
    { transport: 'terminal', runner: 'remote-only-brain', terminal: { adapter: 'fake' } },
    { autoWash: { enabled: false, by: 'tokens', limit: 150000 } },
  ]) {
    const manager = new AgentManager([normalizeAgent(local)]);
    t.after(() => manager.destroyAll());
    const prewrite = manager._handoffPrewrites.get(local.id);
    assert.ok(prewrite);
    const destroy = t.mock.method(prewrite, 'destroy');
    const updated = { ...local, ...change };
    assert.deepEqual(validateAgents([updated]).errors, []);
    assert.deepEqual(manager.updateConfig(local.id, normalizeAgent(updated), true), { queued: false });
    assert.equal(destroy.mock.calls.length, 1);
    assert.equal(manager._handoffPrewrites.has(local.id), false);
  }
});
