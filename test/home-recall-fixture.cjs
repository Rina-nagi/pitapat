'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const { randomUUID } = require('node:crypto');
const { spawn } = require('node:child_process');
const { build } = require('../src/server');
const { runDailyBackup } = require('../src/lib/db-backup');
const { normalizeAgent } = require('../src/config');
const { closeWithTest } = require('./server-cli-fixture.cjs');
const { createFakeWindowsPrivateFiles } = require('./fake-windows-private-files');

const TOKEN = 'recall-test-server-token';

async function fixture(t, homeBridge, agents = []) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'home-recall-http-'));
  const tokenFile = path.join(dir, 'auth.json');
  fs.writeFileSync(tokenFile, JSON.stringify({ token: TOKEN }), { mode: 0o600 });
  const privateFiles = process.platform === 'win32' ? createFakeWindowsPrivateFiles() : null;
  const ctx = build({ config: {
    host: '127.0.0.1', port: 0, dbPath: path.join(dir, 'store.db'),
    archivePath: path.join(dir, 'archive.jsonl'), projectsDir: path.join(dir, 'projects'),
    projectDiscoveryFile: path.join(dir, 'project-discovery.json'), tokenFile,
    notify: { type: 'none' }, delivery: {}, nudge: { enabled: false },
    contextWatch: { enabled: false }, crewMcp: true, workspaces: [],
    ...(homeBridge ? { homeBridge } : {}),
  }, agents: agents.map(agent => normalizeAgent({ ...agent, workDir: dir })) }, privateFiles ? { privateFiles: privateFiles.files } : {});
  const server = http.createServer(ctx.app);
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  await closeWithTest(t, async () => {
    ctx.homeBridge?.destroy();
    ctx.login.destroy();
    ctx.projectDocuments.detach();
    ctx.meetings.detach();
    ctx.hub.detach();
    ctx.dispatcher.detach();
    ctx.threadWatcher.stop();
    ctx.lifetick.stop();
    ctx.watchdogFollowup.stop();
    ctx.manager.destroyAll();
    ctx.logbook.close();
    await ctx.store.close();
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const backup = runDailyBackup({ db: ctx.store.db, dbPath: path.join(dir, 'store.db') });
  assert.equal(ctx.conversationArchive.backfill(backup).ready, true);
  const request = (method, route, body, token = TOKEN) => fetch(base + route, {
    method, headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const issue = async () => {
    const response = await request('POST', '/api/device-keys', { name: '成员设备', issueId: randomUUID() });
    assert.equal(response.status, 200);
    return response.json();
  };
  const register = async (key, device, id, mouse) => {
    const body = { device, entries: [{ id, mouse, name: `${id}鼠`, kind: 'main', thread: null, collected: false }] };
    const response = await request('POST', '/api/group/roster', body, key);
    assert.equal(response.status, 200);
    assert.deepEqual((await response.json()).accepted, [id]);
  };
  return { dir, ctx, server, base, request, issue, register, privateFiles };
}

const LOCAL = { id: 'local-window', workspace: 'local-mouse', displayName: '本机窗', transport: 'local', runner: 'claude', localMcp: false };

function cli(args, env, node = []) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [...node, path.join(__dirname, '..', 'bin', 'mousecrew-recall.js'), ...args], { env });
    let stdout = '', stderr = '';
    child.stdout.setEncoding('utf8').on('data', chunk => { stdout += chunk; });
    child.stderr.setEncoding('utf8').on('data', chunk => { stderr += chunk; });
    child.once('error', reject);
    child.once('close', status => resolve({ status, stdout, stderr }));
  });
}

module.exports = { TOKEN, LOCAL, fixture, cli };
