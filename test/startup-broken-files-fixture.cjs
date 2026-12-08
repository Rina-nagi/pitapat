'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const crypto = require('node:crypto');
const { spawn } = require('node:child_process');
require('./clean-caller-env');

const ROOT = path.join(__dirname, '..');
const SERVER_ENTRY = path.join(ROOT, 'src', 'server.js');
const { open } = require('../src/db');
const { dailyBackupName } = require('../src/lib/db-backup');
const parseStartFailure = require('../desktop/main/startFailure');
const { failureFile } = require('../src/lib/start-failure');
const { cleanEnv, temporaryRoot, collect, waitFor, startServer, runToExit, writeConfig } = require('./server-cli-fixture.cjs');

const sha = (file) => crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');

function dataDirOf(base) {
  return path.join(base, 'data');
}

function makeDatabase(dbPath, { free = false } = {}) {
  fs.mkdirSync(path.dirname(dbPath), { recursive: true });
  const store = open(dbPath);
  store.db.exec('CREATE TABLE filler (b BLOB)');
  const insert = store.db.prepare('INSERT INTO filler VALUES (?)');
  for (let i = 0; i < 400; i += 1) insert.run(Buffer.alloc(4000, i % 251));
  if (free) store.db.exec('DELETE FROM filler');
  store.db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
  store.close();
}

function damageMiddlePages(dbPath) {
  const fd = fs.openSync(dbPath, 'r+');
  fs.writeSync(fd, Buffer.alloc(4096 * 4, 0x41), 0, 4096 * 4, 4096 * 2);
  fs.closeSync(fd);
}

// The App path (desktop/main/ServerProcess.js) starts src/server.js directly with
// MOUSECREW_CONFIG / MOUSECREW_AGENTS, instead of the CLI's `run` verb.
async function runAppToExit(home, configFile, agentsFile) {
  const child = spawn(process.execPath, [SERVER_ENTRY], {
    cwd: path.dirname(configFile),
    env: cleanEnv(home, { MOUSECREW_CONFIG: configFile, MOUSECREW_AGENTS: agentsFile }),
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const observed = collect(child);
  const timer = setTimeout(() => child.kill('SIGKILL'), 15000);
  return observed.closed.finally(() => clearTimeout(timer));
}

function appConfig(base) {
  const dataDir = dataDirOf(base);
  fs.mkdirSync(dataDir, { recursive: true });
  const agentsFile = path.join(base, 'agents.json');
  fs.writeFileSync(agentsFile, `${JSON.stringify({
    agents: [{ id: 'worker', transport: 'local', workDir: path.join(base, 'agent') }],
  }, null, 2)}\n`);
  writeConfig(base, { host: '127.0.0.1', port: 0, tokenFile: path.join(base, 'auth.json') });
  return { dataDir, agentsFile, configFile: path.join(base, 'config.json') };
}

// Windows has no SIGTERM: the child dies of the signal instead of returning 0.
function assertStopped(result) {
  assert.ok(result.code === 0 || result.signal !== null, `stopped cleanly (code ${result.code}, signal ${result.signal})`);
}

const OUTLASTS_FIXTURE_WALLS = { timeout: 90_000 };

async function deadPort() {
  const server = http.createServer();
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  await new Promise((resolve) => server.close(resolve));
  return port;
}

const HALF_JSON = '{"pending": [{"id": "p1", "content": "半截';

async function bridgeToDeadPort(dataDir) {
  const dead = await deadPort();
  const tokenFile = path.join(dataDir, 'home-token');
  fs.writeFileSync(tokenFile, 'fixture-home-token');
  fs.writeFileSync(path.join(dataDir, 'home-bridge.json'), `${JSON.stringify({
    privateUrl: `http://127.0.0.1:${dead}`,
    publicUrl: `http://127.0.0.1:${dead}`,
    tokenFile,
  }, null, 2)}\n`);
}

function logOf(dataDir) {
  return fs.readFileSync(path.join(dataDir, 'server-log.jsonl'), 'utf8');
}

module.exports = {
  ROOT, SERVER_ENTRY, sha, dataDirOf, makeDatabase, damageMiddlePages, runAppToExit, appConfig, assertStopped,
  OUTLASTS_FIXTURE_WALLS, deadPort, bridgeToDeadPort, logOf, HALF_JSON,
  temporaryRoot, waitFor, startServer, runToExit, writeConfig, failureFile, parseStartFailure, dailyBackupName,
};
