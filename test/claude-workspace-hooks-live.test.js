'use strict';
require('./clean-caller-env');


const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { temporaryRoot, startServer, writeConfig } = require('./server-cli-fixture.cjs');
const { createFakeClaude } = require('./fake-claude-exe');

async function waitFor(read, label) {
  const end = Date.now() + 12000;
  while (Date.now() < end) {
    const value = await read();
    if (value) return value;
    await new Promise(resolve => setTimeout(resolve, 25));
  }
  throw new Error(`timed out waiting for ${typeof label === 'function' ? label() : label}`);
}

function fakeSource() {
  return `
const { shellSync } = require(${JSON.stringify(require.resolve('./agent-shell'))});
const argv = process.argv.slice(2);
const settings = JSON.parse(argv[argv.indexOf('--settings') + 1]);
record('args', { includeHookEvents: argv.includes('--include-hook-events') });
const line = event => process.stdout.write(JSON.stringify({ ...event, session_id: 'live-session' }) + '\\n');
async function handle(message) {
  if (message.type !== 'user') return;
  line({ type: 'system', subtype: 'init' });
  const entries = settings.hooks?.PreToolUse || [];
  for (const [index, entry] of entries.entries()) {
    const hook = (entry.hooks || [])[0];
    if (!hook || !hook.command) continue;
    if (hook.command.includes('handoffPrewriteGuard.js')) continue;
    if (!hook.command.includes('ws-pre-live')) continue;
    const id = 'live-hook-' + index;
    line({ type: 'system', subtype: 'hook_started', hook_id: id, hook_name: 'PreToolUse:Bash', hook_event: 'PreToolUse', uuid: 'live-started-' + index });
    const input = { session_id: 'live-session', cwd: process.cwd(), hook_event_name: 'PreToolUse',
      tool_name: 'Bash', tool_input: { command: 'echo probe' }, tool_use_id: 'tool-live' };
    const result = shellSync(hook.command, { input: JSON.stringify(input), encoding: 'utf8', timeout: 5000 });
    line({ type: 'system', subtype: 'hook_response', hook_id: id, hook_name: 'PreToolUse:Bash', hook_event: 'PreToolUse',
      output: result.stderr || result.stdout || '', stdout: result.stdout || '', stderr: result.stderr || '',
      exit_code: result.status ?? 1, outcome: result.status === 0 ? 'success' : 'error', uuid: 'live-response-' + index });
  }
  line({ type: 'result', result: 'done' });
}
require('node:readline').createInterface({ input: process.stdin }).on('line', row => {
  handle(JSON.parse(row)).catch(error => { process.stderr.write(error.message); process.exitCode = 1; });
});
`;
}

function rawFeed(port, token) {
  const net = require('node:net');
  const socket = net.connect(port, '127.0.0.1');
  const frames = [];
  let buffered = '';
  socket.on('error', () => {});
  socket.on('data', chunk => {
    buffered += chunk.toString('latin1');
    for (;;) {
      const boundary = buffered.indexOf('\n\n');
      if (boundary === -1) return;
      const raw = buffered.slice(0, boundary + 2);
      buffered = buffered.slice(boundary + 2);
      const dataLine = raw.split('\n').find(row => row.startsWith('data: '));
      if (dataLine) {
        try { frames.push(JSON.parse(dataLine.slice(6))); } catch { /* keepalives */ }
      }
    }
  });
  socket.write(`GET /api/agents/events HTTP/1.1\r\nHost: 127.0.0.1\r\nAuthorization: Bearer ${token}\r\n\r\n`);
  return { socket, frames };
}

test('a real backend mounts the workspace hook, Claude runs it, and the failure is journaled and drawn', { timeout: 60000 }, async t => {
  const { root, home } = temporaryRoot(t);
  const work = path.join(root, 'work');
  const fake = path.join(root, 'fake');
  const data = path.join(root, 'state');
  for (const dir of [work, fake, data]) fs.mkdirSync(dir);
  fs.mkdirSync(path.join(work, '.agents'));
  fs.writeFileSync(path.join(work, '.agents', 'hooks.json'), JSON.stringify({
    hooks: { PreToolUse: [{ matcher: '*', hooks: [{ type: 'command', command: 'echo ws-pre-live >&2; exit 1' }] }] },
  }));
  const cli = createFakeClaude(fake, { source: fakeSource(), ownedTree: true });
  fs.writeFileSync(path.join(data, 'agents.json'), JSON.stringify({ agents: [{ id: 'window', transport: 'local', runner: 'claude',
    workDir: work, cliCommand: cli.command, claudeHome: path.join(root, 'claude-home'),
    localMcp: false, kimiCu: false, compactKind: 'work' }] }));
  writeConfig(data, { host: '127.0.0.1', port: 0, tokenFile: path.join(data, 'auth.json'),
    remoteBridge: { enabled: false }, contextWatch: { enabled: false }, nudge: { enabled: false } });
  const server = await startServer(t, home, data, {
    CLAUDE_CONFIG_DIR: path.join(root, 'claude-home'),
    PATH: `${fake}${path.delimiter}${process.env.PATH}`,
  });
  const token = JSON.parse(fs.readFileSync(server.runtime.tokenFile, 'utf8')).token;
  const feed = rawFeed(server.runtime.port, token);
  t.after(() => feed.socket.destroy());
  const api = async (method, route, body) => {
    const response = await fetch(`http://127.0.0.1:${server.runtime.port}${route}`, {
      method, headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      ...(body ? { body: JSON.stringify(body) } : {}), signal: AbortSignal.timeout(15000),
    });
    assert.equal(response.status, 200, await response.clone().text());
    return response.json();
  };
  const rows = kind => {
    const file = path.join(fake, `claude.${kind}.jsonl`);
    try { return fs.readFileSync(file, 'utf8').trim().split('\n').filter(Boolean).map(row => JSON.parse(row)); }
    catch (error) { if (error.code === 'ENOENT' || error instanceof SyntaxError) return []; throw error; }
  };
  const journalRows = () => {
    const file = path.join(work, '.mousecrew', 'hooks', 'window.log.jsonl');
    try { return fs.readFileSync(file, 'utf8').trim().split('\n').filter(Boolean).map(line => JSON.parse(line)); }
    catch (error) { if (error.code === 'ENOENT') return []; throw error; }
  };
  await api('POST', '/api/agent/window/chat', { message: 'go' });
  const journal = await waitFor(() => journalRows().length && journalRows(),
    () => `workspace hook journal row; args=${JSON.stringify(rows('args'))}; backend=${JSON.stringify(server.output())}`);
  assert.equal(journal.length, 1);
  assert.equal(journal[0].event, 'PreToolUse');
  assert.equal(journal[0].command, 'PreToolUse:Bash');
  assert.equal(journal[0].kind, 'failure');
  assert.match(journal[0].detail, /^Claude 没说是哪一条：error，退 1：ws-pre-live/);
  assert.equal(fs.existsSync(path.join(work, '.mousecrew', 'hooks', 'window.json')), false, '快照起完就删');
  await waitFor(() => rows('args').length && rows('args'), 'fake claude argv record');
  assert.equal(rows('args')[0].includeHookEvents, true, '带了 --include-hook-events');
  const gray = await waitFor(() => feed.frames.find(frame => frame.type === 'flow' && frame.kind === 'raw'
      && typeof frame.text === 'string' && frame.text.includes('hook_response')),
    () => `gray row on the live feed; frames=${JSON.stringify(feed.frames.map(frame => [frame.type, frame.kind]))}`);
  assert.match(gray.text, /exit_code=1 outcome=error/);
  t.diagnostic(`journal row: ${JSON.stringify(journal[0])}`);
  t.diagnostic(`gray row: ${gray.text}`);
  await server.stop();
});
