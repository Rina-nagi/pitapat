'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { start } = require('../../src/server');

const root = process.argv[2];
const agents = JSON.parse(fs.readFileSync(path.join(root, 'server-agents.json'), 'utf8'));
const data = path.join(root, 'server-data');
fs.mkdirSync(data, { recursive: true });
const tokenFile = path.join(data, 'auth.json');
fs.writeFileSync(tokenFile, JSON.stringify({ token: 'background-server-fixture-token' }), { mode: 0o600 });
const ctx = start({ loaded: { agents, roster: agents, config: {
  host: '127.0.0.1', port: 0, tokenFile, dbPath: path.join(data, 'test.db'),
  archivePath: path.join(data, 'archive.jsonl'), projectsDir: path.join(data, 'projects'),
  projectDiscoveryFile: path.join(data, 'project-discovery.json'), claudeAccountsDir: path.join(data, 'accounts'),
  crewMcp: true, nudge: { enabled: false }, delivery: {}, contextWatch: { enabled: false },
  notify: { type: 'none' }, remoteBridge: { enabled: false }, workspaces: [],
} } });
ctx.manager.deps.acpQuotas = { kiro: { get: async () => null } };
ctx.server.once('listening', () => {
  for (const cfg of ctx.manager.list()) cfg.crewMcp = { url: `http://127.0.0.1:${ctx.server.address().port}/mcp/crew` };
  process.send({ kind: 'ready' });
});
process.on('message', async message => {
  if (message.operation === 'shutdown') return ctx.shutdown();
  try {
    const runtime = ctx.manager.runtime(agents[0].id);
    if (message.operation === 'send') {
      await runtime.send(message.text, { source: 'human', caller: 'dm' });
    }
    process.send({ id: message.id, snapshot: runtime.readBackgroundTasks() });
  } catch (error) { process.send({ id: message.id, error: error.message }); }
});
