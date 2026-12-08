'use strict';

require('./clean-caller-env');
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const runners = require('../src/lib/runners');
const shellEnvironments = require('../src/lib/runners/shell-environments');
const claudeProjectDirectory = require('../kit/import/claudeProjectDirectory');

const NOW = '2026-01-03T00:00:00.000Z';
const ACTIVE = '2026-01-02T00:00:00.000Z';
const cfg = {
  id: 'window', transport: 'local', workDir: '/fixture/work', claudeHome: '/fixture/claude',
  env: { PATH: '/workspace/tools' },
  pi: { sessionDir: '/fixture/pi', env: { PATH: '/pi/tools' } },
};
const claudeDirectory = path.join(cfg.claudeHome, 'projects', claudeProjectDirectory(cfg.workDir));
const record = name => ({ runner: name, sessionId: `${name}-old`, lastActiveAt: ACTIVE });
const byDirectory = records => [...records].sort((left, right) => left.directory.localeCompare(right.directory));

function runtimeWithFourth(t) {
  const capabilitiesFor = runners.capabilitiesFor;
  const runnerNames = runners.runnerNames;
  const recallRecordFor = runners.recallRecordFor;
  const shellEnvironmentFor = shellEnvironments.shellEnvironmentFor;
  const fourth = { ...capabilitiesFor('exec'), sessionFile: false };
  t.mock.method(runners, 'capabilitiesFor', name => name === 'fourth' ? fourth : capabilitiesFor(name));
  t.mock.method(runners, 'runnerNames', () => [...runnerNames(), 'fourth']);
  t.mock.method(runners, 'recallRecordFor', (name, ...args) => name === 'fourth'
    ? { directory: '/fixture/fourth', files: [{ name: 'fourth-old.jsonl', activeAt: ACTIVE }] }
    : recallRecordFor(name, ...args));
  t.mock.method(shellEnvironments, 'shellEnvironmentFor', config => config.runner === 'fourth'
    ? null : shellEnvironmentFor(config));
  const file = require.resolve('../src/lib/agent-runtime');
  delete require.cache[file];
  t.after(() => { delete require.cache[file]; });
  return require(file).AgentRuntime;
}

test('every session-file brain has its recall answer on its class', () => {
  for (const name of runners.runnerNames()) {
    if (runners.capabilitiesFor(name).sessionFile) {
      assert.equal(typeof runners.runnerOf(name).recallRecord, 'function', name);
    }
  }
});

test('recall records follow session-file capability at the method boundary', async t => {
  const AgentRuntime = runtimeWithFourth(t);
  t.mock.timers.enable({ apis: ['Date'], now: Date.parse(NOW) });
  const rows = [
    ['claude', [['claude'], ['claude'], ['claude', 'pi'], ['claude', 'pi']]],
    ['pi', [['pi'], ['pi'], ['claude', 'pi'], ['claude', 'pi']]],
    ['exec', [[], [], ['claude'], ['claude']]],
    ['fourth', [[], [], ['claude'], ['claude']]],
  ];
  for (const [runner, expectedNames] of rows) {
    const other = runner === 'claude' ? 'pi' : 'claude';
    const columns = [[], [record(runner)], [record(runner), record(other)],
      [record(runner), record(other), record('fourth')]];
    for (const [column, sessions] of columns.entries()) {
      await t.test(`${runner} column ${column + 1}`, () => {
        const nextSessionId = runner === 'claude' ? 'next-session' : null;
        const environment = AgentRuntime.prototype._recallEnvironment.call({
          cfg: { ...cfg, runner }, sessions, dataDir: '/fixture/data',
        }, nextSessionId);
        const expected = expectedNames[column].map(name => name === 'pi'
          ? { directory: cfg.pi.sessionDir, active: column === 0 ? {} : { 'pi-old.jsonl': ACTIVE } }
          : { directory: claudeDirectory, files: [
            ...(nextSessionId ? [{ name: 'next-session.jsonl', activeAt: NOW }] : []),
            ...(column > 0 ? [{ name: 'claude-old.jsonl', activeAt: ACTIVE }] : []),
          ] });
        assert.deepEqual(byDirectory(JSON.parse(environment.MOUSECREW_RECALL_RECORDS)), byDirectory(expected));
      });
    }
  }
});

test('Pi recall keeps the per-window fallback directory without sessionDir', t => {
  const AgentRuntime = runtimeWithFourth(t);
  const environment = AgentRuntime.prototype._recallEnvironment.call({
    cfg: { ...cfg, runner: 'pi', pi: {} }, sessions: [], dataDir: '/fixture/data',
  }, null);
  assert.deepEqual(JSON.parse(environment.MOUSECREW_RECALL_RECORDS), [{
    directory: path.join(cfg.workDir, '.mousecrew', 'sessions', cfg.id), active: {},
  }]);
});

test('Pi recall PATH uses the existing shell environment answer', t => {
  const AgentRuntime = runtimeWithFourth(t);
  const environment = AgentRuntime.prototype._recallEnvironment.call({
    cfg: { ...cfg, runner: 'pi' }, sessions: [], dataDir: '/fixture/data',
  }, null);
  assert.equal(environment.PATH,
    `${path.resolve(__dirname, '../bin')}${path.delimiter}/pi/tools`);
});

test('Claude recall lists the next session and each ledger session once', t => {
  const AgentRuntime = runtimeWithFourth(t);
  t.mock.timers.enable({ apis: ['Date'], now: Date.parse(NOW) });
  const sessions = [record('claude'), record('claude'),
    { runner: 'claude', sessionId: 'next-session', lastActiveAt: ACTIVE }];
  const environment = AgentRuntime.prototype._recallEnvironment.call({
    cfg: { ...cfg, runner: 'claude' }, sessions, dataDir: '/fixture/data',
  }, 'next-session');
  assert.deepEqual(JSON.parse(environment.MOUSECREW_RECALL_RECORDS), [{
    directory: claudeDirectory, files: [
      { name: 'next-session.jsonl', activeAt: NOW },
      { name: 'claude-old.jsonl', activeAt: ACTIVE },
    ],
  }]);
});

test('Claude recall PATH keeps the workspace PATH without the Pi environment', t => {
  const AgentRuntime = runtimeWithFourth(t);
  const environment = AgentRuntime.prototype._recallEnvironment.call({
    cfg: { ...cfg, runner: 'claude' }, sessions: [], dataDir: '/fixture/data',
  }, null);
  assert.equal(environment.PATH,
    `${path.resolve(__dirname, '../bin')}${path.delimiter}/workspace/tools`);
});

test('Pi recall leaves sessions without an id out of the active list', t => {
  const AgentRuntime = runtimeWithFourth(t);
  const sessions = [record('pi'), { runner: 'pi', sessionId: null, lastActiveAt: NOW }];
  const environment = AgentRuntime.prototype._recallEnvironment.call({
    cfg: { ...cfg, runner: 'pi' }, sessions, dataDir: '/fixture/data',
  }, null);
  assert.deepEqual(JSON.parse(environment.MOUSECREW_RECALL_RECORDS), [{
    directory: cfg.pi.sessionDir, active: { 'pi-old.jsonl': ACTIVE },
  }]);
});
