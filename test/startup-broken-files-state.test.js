'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const {
  temporaryRoot, appConfig, bridgeToDeadPort, HALF_JSON, sha, startServer, assertStopped, logOf, runToExit,
  runAppToExit, failureFile, OUTLASTS_FIXTURE_WALLS,
} = require('./startup-broken-files-fixture.cjs');

test('a half-written session ledger from the last run still starts, and the window archives it the first time it is used', OUTLASTS_FIXTURE_WALLS, async (t) => {
  const { root, home } = temporaryRoot(t);
  const base = path.join(root, 'broken-session');
  const { dataDir } = appConfig(base);
  const file = path.join(dataDir, 'session_worker.json');
  fs.writeFileSync(file, HALF_JSON);

  const server = await startServer(t, home, base);
  const { token } = JSON.parse(fs.readFileSync(server.runtime.tokenFile, 'utf8'));
  const todo = await fetch(`http://127.0.0.1:${server.runtime.port}/api/agent/worker/todo`, {
    headers: { authorization: `Bearer ${token}` },
  });
  assert.equal(todo.status, 200, await todo.text());
  const kept = fs.readdirSync(dataDir).filter((name) => /^session_worker\.json\.corrupt-\d+(?:-\d+)?$/.test(name));
  assert.equal(kept.length, 1, fs.readdirSync(dataDir).join(', '));
  assert.equal(fs.readFileSync(path.join(dataDir, kept[0]), 'utf8'), HALF_JSON);
  assert.match(logOf(dataDir), /session ledger invalid-json: archived session_worker\.json\.corrupt-/);
  assertStopped(await server.stop());
});

test('a half-written wake state from the last run still starts with wake switched off, and the file is left as it was', OUTLASTS_FIXTURE_WALLS, async (t) => {
  const { root, home } = temporaryRoot(t);
  const base = path.join(root, 'broken-wake');
  const { dataDir } = appConfig(base);
  await bridgeToDeadPort(dataDir);
  fs.writeFileSync(path.join(dataDir, 'home-wake.json'), `${JSON.stringify({ dir: './wake-inbox', ids: ['worker'] })}\n`);
  const file = path.join(dataDir, 'home-wake-state.json');
  fs.writeFileSync(file, HALF_JSON);
  const before = sha(file);

  const server = await startServer(t, home, base);
  const health = await fetch(`http://127.0.0.1:${server.runtime.port}/healthz`);
  assert.equal(health.status, 200);
  assert.equal(sha(file), before, 'the unreadable state stays on disk untouched');
  assert.equal(logOf(dataDir).split('\n').filter((line) => line.includes('拍醒未启用：home-wake-state.json 无法读取')).length, 1);
  assertStopped(await server.stop());
});

test('a half-written heartbeat state from the last run refuses both start paths today, and the file is left as it was', OUTLASTS_FIXTURE_WALLS, async (t) => {
  const { root, home } = temporaryRoot(t);
  const base = path.join(root, 'broken-heartbeat');
  const { dataDir, agentsFile, configFile } = appConfig(base);
  await bridgeToDeadPort(dataDir);
  fs.writeFileSync(path.join(dataDir, 'home-heartbeat.txt'), 'hello {id}\n');
  fs.writeFileSync(path.join(dataDir, 'home-heartbeat.json'), `${JSON.stringify({ schedule: { worker: [10] }, template: './home-heartbeat.txt' })}\n`);
  const file = path.join(dataDir, 'home-heartbeat-state.json');
  fs.writeFileSync(file, HALF_JSON);
  const before = sha(file);

  const standalone = await runToExit(home, ['run', '--data-dir', base]);
  assert.equal(standalone.code, 1, standalone.stderr);
  const record = JSON.parse(fs.readFileSync(failureFile(base), 'utf8'));
  assert.equal(record.code, 'home_heartbeat_state_unreadable', JSON.stringify(record));
  assert.equal(sha(file), before);

  const app = await runAppToExit(home, configFile, agentsFile);
  assert.equal(app.code, 1, app.stderr);
  assert.match(app.stderr, /home_heartbeat_state_unreadable/);
  assert.equal(sha(file), before);
});

test('a half-written roster from the last run refuses both start paths today, and the roster is left as it was', OUTLASTS_FIXTURE_WALLS, async (t) => {
  const { root, home } = temporaryRoot(t);
  const base = path.join(root, 'broken-roster');
  const { agentsFile, configFile } = appConfig(base);
  fs.writeFileSync(agentsFile, '{"agents": [{"id": "worker", "transport": "lo');
  const before = sha(agentsFile);

  const standalone = await runToExit(home, ['run', '--data-dir', base]);
  assert.equal(standalone.code, 1, standalone.stderr);
  const record = JSON.parse(fs.readFileSync(failureFile(base), 'utf8'));
  assert.match(record.message, /JSON/, JSON.stringify(record));
  assert.equal(sha(agentsFile), before);

  const app = await runAppToExit(home, configFile, agentsFile);
  assert.equal(app.code, 1, app.stderr);
  assert.match(app.stderr, /JSON/);
  assert.equal(sha(agentsFile), before);
});
