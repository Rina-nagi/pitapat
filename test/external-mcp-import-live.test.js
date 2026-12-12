'use strict';
require('./clean-caller-env');

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { temporaryRoot, startServer, writeConfig } = require('./server-cli-fixture.cjs');
const { createFakeClaude } = require('./fake-claude-exe');

function fakeSource() {
  return `
const argv = process.argv.slice(2);
const index = argv.indexOf('--mcp-config');
const servers = index < 0 ? {} : JSON.parse(fs.readFileSync(argv[index + 1], 'utf8')).mcpServers;
record('args', { strict: argv.includes('--strict-mcp-config'),
  servers: Object.fromEntries(Object.entries(servers).map(([name, server]) => [name, server.url || server.command || null])) });
const line = event => process.stdout.write(JSON.stringify({ ...event, session_id: 'live-session' }) + '\\n');
require('node:readline').createInterface({ input: process.stdin }).on('line', row => {
  if (JSON.parse(row).type !== 'user') return;
  line({ type: 'system', subtype: 'init' });
  line({ type: 'result', result: 'done' });
});
`;
}

async function waitFor(read, label) {
  const end = Date.now() + 12000;
  while (Date.now() < end) {
    const value = read();
    if (value) return value;
    await new Promise(resolve => setTimeout(resolve, 25));
  }
  throw new Error(`timed out waiting for ${typeof label === 'function' ? label() : label}`);
}

test('真起后台：升级后第一次起就从 Claude Code 配置导进清单，第一扇 Claude 窗口的 --mcp-config 里就带着、指向中转口子', { timeout: 60000 }, async t => {
  const { root, home } = temporaryRoot(t);
  const work = path.join(root, 'work');
  const fake = path.join(root, 'fake');
  const data = path.join(root, 'state');
  const claudeHome = path.join(root, 'claude-home');
  for (const dir of [work, fake, data, claudeHome]) fs.mkdirSync(dir);
  fs.writeFileSync(path.join(claudeHome, '.claude.json'), JSON.stringify({
    mcpServers: { imported: { command: '/opt/imported-server', args: ['--stdio'] } },
  }));
  const cli = createFakeClaude(fake, { source: fakeSource(), ownedTree: true });
  fs.writeFileSync(path.join(data, 'agents.json'), JSON.stringify({
    workspaces: [{ id: 'desk', displayName: '桌子', workDir: work }],
    agents: [{ id: 'window', workspace: 'desk', transport: 'local', runner: 'claude', workDir: work,
      cliCommand: cli.command, claudeHome, kimiCu: false, compactKind: 'work' }],
  }));
  writeConfig(data, { host: '127.0.0.1', port: 0, tokenFile: path.join(data, 'auth.json'),
    remoteBridge: { enabled: false }, contextWatch: { enabled: false }, nudge: { enabled: false } });
  const server = await startServer(t, home, data, {
    CLAUDE_CONFIG_DIR: claudeHome,
    PATH: `${fake}${path.delimiter}${process.env.PATH}`,
  });
  const token = JSON.parse(fs.readFileSync(server.runtime.tokenFile, 'utf8')).token;
  const api = async (method, route, body) => {
    const response = await fetch(`http://127.0.0.1:${server.runtime.port}${route}`, {
      method, headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      ...(body ? { body: JSON.stringify(body) } : {}), signal: AbortSignal.timeout(15000),
    });
    assert.equal(response.status, 200, await response.clone().text());
    return response.json();
  };
  const listed = await api('GET', '/api/mcp/external');
  assert.deepEqual(listed.imported, { count: 1 });
  const [entry] = listed.entries;
  assert.deepEqual([entry.name, entry.workspaceIds, entry.command], ['imported', ['desk'], '/opt/imported-server']);

  await api('POST', '/api/agent/window/chat', { message: 'go' });
  const rows = () => {
    try { return fs.readFileSync(path.join(fake, 'claude.args.jsonl'), 'utf8').trim().split('\n').filter(Boolean).map(JSON.parse); }
    catch (error) { if (error.code === 'ENOENT' || error instanceof SyntaxError) return []; throw error; }
  };
  const [args] = await waitFor(() => rows().length && rows(), () => `fake claude argv; backend=${JSON.stringify(server.output())}`);
  assert.equal(args.strict, true, 'Claude 带 --strict-mcp-config');
  assert.equal(new URL(args.servers.imported).pathname, `/mcp/ext/${encodeURIComponent(entry.id)}`);
  assert.equal(Object.values(args.servers).includes('/opt/imported-server'), false, '本机那份命令不直接给 Claude');
  await server.stop();
});
