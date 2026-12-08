'use strict';

// Isolated generic-build live probe for the main-agent side-window flow. Not part of npm test.
// The caller supplies a clean root and an outer env -i with a fake claude first on PATH.

const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');

const root = process.env.MAIN_SIDE_ROOT;
const tree = process.env.MAIN_SIDE_TREE;
if (!root || !tree) throw new Error('MAIN_SIDE_ROOT and MAIN_SIDE_TREE are required');

const { build } = require(path.join(tree, 'src/server'));
const { normalizeAgent } = require(path.join(tree, 'src/config'));
const token = 'main-side-live-token';
const dataDir = path.join(root, 'data');
const workDir = path.join(root, 'workspace');
const agentsFile = path.join(root, 'agents.json');
const tokenFile = path.join(dataDir, 'auth.json');
const fakeRunner = path.join(root, 'fake-runner.js');

for (const directory of [dataDir, workDir]) fs.mkdirSync(directory, { recursive: true });
fs.writeFileSync(tokenFile, JSON.stringify({ token }), { mode: 0o600 });
fs.writeFileSync(fakeRunner, "process.stdin.resume(); process.stdin.on('end', () => process.stdout.write('ready'));\n");
const workspaces = [{ id: 'ws', displayName: '现场工作区', workDir, sideLimit: 1 }];
const raw = [{
  id: 'main', displayName: '主窗', workspace: 'ws', transport: 'local', runner: 'exec',
  workDir, exec: { command: process.execPath, args: [fakeRunner] },
}];
fs.writeFileSync(agentsFile, JSON.stringify({ workspaces, agents: raw }, null, 2));

const config = {
  host: '127.0.0.1', port: 0,
  dbPath: path.join(dataDir, 'live.db'), archivePath: path.join(dataDir, 'archive.jsonl'),
  projectsDir: path.join(root, 'projects'),
  projectDiscoveryFile: path.join(dataDir, 'project-discovery.json'), tokenFile,
  projects: [{ id: 'live', name: '现场', prefix: 'LIVE' }],
  nudge: { enabled: false }, delivery: {}, contextWatch: { enabled: false },
  notify: { type: 'none' }, remoteBridge: { enabled: false }, workspaces,
};
const agents = raw.map((agent) => normalizeAgent(agent, workspaces));
const ctx = build({ config, agents, roster: raw, agentsFile });
const server = http.createServer(ctx.app);
const steps = {};

async function call(method, route, body) {
  const response = await fetch(`http://127.0.0.1:${server.address().port}${route}`, {
    method,
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return { status: response.status, body: await response.json() };
}

function show(name, value) {
  steps[name] = value;
  process.stdout.write(`\n=== ${name} ===\n${JSON.stringify(value, null, 2)}\n`);
}

async function waitFor(check, label) {
  const until = Date.now() + 5000;
  while (Date.now() < until) {
    const value = await check();
    if (value) return value;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error(`timed out waiting for ${label}`);
}

async function close() {
  ctx.meetings.detach();
  ctx.projectDocuments.detach();
  ctx.hub.detach();
  ctx.dispatcher.detach();
  ctx.lifetick.stop();
  ctx.manager.destroyAll();
  ctx.logbook.close();
  if (server.closeAllConnections) server.closeAllConnections();
  await new Promise((resolve) => server.close(resolve));
  ctx.store.close();
}

async function main() {
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  show('environment', {
    homeBridgeFile: fs.existsSync(path.join(dataDir, 'home-bridge.json')),
    fakeRunner,
    claudeOnPath: process.env.PATH?.split(path.delimiter)[0] || null,
  });
  show('create thread one', await call('POST', '/api/threads', {
    name: '现场灵感一', owner: 'main', project: 'live', kind: 'main',
  }));
  show('read missing setting', await call('GET', '/api/main-agent'));
  show('open without setting', await call('POST', '/api/main-agent/side-window', { thread: '现场灵感一' }));
  show('write setting', await call('PUT', '/api/main-agent', { workspace: 'ws' }));
  show('read resolved setting', await call('GET', '/api/main-agent'));
  show('open first', await call('POST', '/api/main-agent/side-window', { thread: '现场灵感一' }));
  const firstId = steps['open first'].body.id;
  show('branch one on disk', ctx.store.db.prepare(
    "SELECT name,kind,parent,owner FROM threads WHERE kind='branch' AND parent='现场灵感一'",
  ).all());
  show('open first again', await call('POST', '/api/main-agent/side-window', { thread: '现场灵感一' }));
  show('create thread two', await call('POST', '/api/threads', {
    name: '现场灵感二', owner: 'main', project: 'live', kind: 'main',
  }));
  show('open second while full', await call('POST', '/api/main-agent/side-window', { thread: '现场灵感二' }));
  show('queue while full', await call('GET', '/api/side-windows'));
  await waitFor(() => {
    const runtime = ctx.manager.runtime(firstId);
    return runtime && ['idle', 'stopped'].includes(runtime.state) && !runtime.proc
      && !runtime.currentJob && !(runtime.backgroundTaskCount() > 0)
      && !runtime._backgroundWakePending && !runtime._backgroundTurn;
  }, 'first side runner to become idle');
  show('collect first', await call('POST', `/api/side-windows/${firstId}/collect`));
  const after = await waitFor(async () => {
    const listed = await call('GET', '/api/side-windows');
    return listed.body.queued.length === 0
      && listed.body.sides.some((side) => side.side.parentThread === '现场灵感二'
        && side.side.collected === false) ? listed : null;
  }, 'second queued side to open');
  show('after collect', after);

  const ok = steps.environment.homeBridgeFile === false
    && steps['read missing setting'].body.problem === 'missing'
    && steps['open without setting'].status === 409
    && steps['read resolved setting'].body.window === 'main'
    && steps['open first'].status === 201
    && steps['branch one on disk'].length === 1
    && steps['open first again'].body.id === firstId
    && steps['open second while full'].status === 202
    && steps['queue while full'].body.queued.some((row) => row.thread === '现场灵感二' && row.count === 0)
    && steps['collect first'].status === 200
    && JSON.stringify(steps['collect first'].body) === JSON.stringify({ ok: true })
    && steps['after collect'].body.queued.length === 0;
  const summary = path.join(root, 'summary.json');
  fs.writeFileSync(summary, JSON.stringify({ ok, steps }, null, 2));
  process.stdout.write(`\nSUMMARY ${summary}\n${ok ? 'LIVE-OK' : 'LIVE-FAIL'}\n`);
  if (!ok) process.exitCode = 1;
}

main().catch((error) => {
  console.error('LIVE-FAIL', error);
  process.exitCode = 1;
}).finally(close);
