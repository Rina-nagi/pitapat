'use strict';

async function main() {
  const fs = require('node:fs');
  const http = require('node:http');
  const path = require('node:path');

  const root = process.env.SIDE_LIMIT_ROOT;
  const tree = process.env.SIDE_LIMIT_TREE;
  if (!root || !tree) throw new Error('SIDE_LIMIT_ROOT and SIDE_LIMIT_TREE are required');
  const { build } = require(path.join(tree, 'src/server'));
  const { normalizeAgent } = require(path.join(tree, 'src/config'));
  const token = 'side-limit-generic-live';
  const dataDir = path.join(root, 'data');
  const workspaceDir = path.join(root, 'workspace');
  const lockedDir = path.join(root, 'locked');
  const agentsFile = path.join(root, 'agents.json');
  const tokenFile = path.join(dataDir, 'auth.json');
  fs.mkdirSync(dataDir, { recursive: true });
  fs.mkdirSync(workspaceDir, { recursive: true });
  fs.mkdirSync(lockedDir, { recursive: true });
  fs.writeFileSync(tokenFile, JSON.stringify({ token }), { mode: 0o600 });
  fs.writeFileSync(agentsFile, JSON.stringify({
    workspaces: [
      { id: 'ws', displayName: 'Generic', workDir: workspaceDir },
      { id: 'locked', displayName: 'Locked', workDir: lockedDir,
        mouse: { displayName: 'Watcher', runner: 'pi',
          pi: { provider: 'anthropic', model: 'fake', extensions: [], args: [] } } },
    ],
    agents: [{ id: 'main', displayName: 'Main', workspace: 'ws', transport: 'terminal',
      terminal: { adapter: 'none' }, workDir: workspaceDir }],
  }, null, 2));

  function createContext() {
    const document = JSON.parse(fs.readFileSync(agentsFile, 'utf8'));
    const config = {
      host: '127.0.0.1', port: 0,
      dbPath: path.join(dataDir, 'live.db'), archivePath: path.join(dataDir, 'archive.jsonl'),
      projectsDir: path.join(root, 'projects'),
      projectDiscoveryFile: path.join(root, 'project-discovery.json'), tokenFile,
      nudge: { enabled: false }, delivery: {}, contextWatch: { enabled: false },
      notify: { type: 'none' }, remoteBridge: { enabled: false },
      workspaces: document.workspaces,
    };
    const agents = document.agents.map((agent) => normalizeAgent(agent, document.workspaces));
    return build({ config, agents, roster: document.agents, agentsFile });
  }

  async function start() {
    const ctx = createContext();
    const server = http.createServer(ctx.app);
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    return { ctx, server, base: `http://127.0.0.1:${server.address().port}` };
  }

  async function stop(instance) {
    instance.ctx.meetings.detach();
    instance.ctx.projectDocuments.detach();
    instance.ctx.hub.detach();
    instance.ctx.dispatcher.detach();
    instance.ctx.lifetick.stop();
    instance.ctx.manager.destroyAll();
    instance.ctx.logbook.close();
    if (instance.server.closeAllConnections) instance.server.closeAllConnections();
    await new Promise((resolve) => instance.server.close(resolve));
    instance.ctx.store.close();
  }

  async function call(base, method, route, body) {
    const response = await fetch(base + route, {
      method,
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    return { status: response.status, body: await response.json() };
  }

  console.log('HOME_BRIDGE_FILE', fs.existsSync(path.join(dataDir, 'home-bridge.json')));
  const first = await start();
  console.log('PUT_OK', JSON.stringify(await call(first.base, 'PUT', '/api/workspaces/ws/side-limit', { limit: 5 })));
  console.log('GET_AFTER_PUT', JSON.stringify(await call(first.base, 'GET', '/api/side-windows')));
  console.log('PUT_LOCKED', JSON.stringify(await call(first.base, 'PUT', '/api/workspaces/locked/side-limit', { limit: 1 })));
  console.log('PUT_NEGATIVE', JSON.stringify(await call(first.base, 'PUT', '/api/workspaces/ws/side-limit', { limit: -1 })));
  console.log('DISK_LIMIT', JSON.parse(fs.readFileSync(agentsFile, 'utf8')).workspaces[0].sideLimit);
  await stop(first);

  const second = await start();
  console.log('GET_AFTER_RESTART', JSON.stringify(await call(second.base, 'GET', '/api/side-windows')));
  await stop(second);
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
