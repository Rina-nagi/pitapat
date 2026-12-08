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
const projectDirectory = require(${JSON.stringify(require.resolve('../kit/import/claudeProjectDirectory'))});
const argv = process.argv.slice(2);
const settings = JSON.parse(argv[argv.indexOf('--settings') + 1]);
const fork = argv.includes('--fork-session');
const sessionFlag = argv.includes('--session-id') ? '--session-id' : '--resume';
const session = argv[argv.indexOf(sessionFlag) + 1];
const command = settings.hooks?.PostToolUse?.[0]?.hooks?.[0]?.command;
const marker = path.join(process.cwd(), '.mousecrew', 'wash-reminder', 'window', 'reminder.json');
const line = event => process.stdout.write(JSON.stringify({ ...event, session_id: session }) + '\\n');
const tool = (stage, agent_id) => {
  const input = { cwd: process.cwd(), session_id: session, transcript_path: 'unused',
    tool_name: 'Read', tool_input: { file_path: 'fixture.md' }, tool_response: 'ok',
    tool_use_id: stage, hook_event_name: 'PostToolUse', permission_mode: 'default',
    prompt_id: 'prompt', duration_ms: 1, effort: 'high', ...(agent_id ? { agent_id } : {}) };
  const result = shellSync(command, { input: JSON.stringify(input), encoding: 'utf8', timeout: 5000 });
  record('proof', { stage, session, stdout: result.stdout, stderr: result.stderr, status: result.status });
};
const until = async read => {
  const end = Date.now() + 10000;
  while (Date.now() < end) {
    if (read()) return;
    await new Promise(resolve => setTimeout(resolve, 20));
  }
  throw new Error('fake Claude timed out waiting for App state');
};
const usage = tokens => {
  line({ type: 'stream_event', event: { type: 'message_start',
    message: { model: 'sonnet[1m]', usage: { input_tokens: tokens, output_tokens: 0 } } } });
  line({ type: 'stream_event', event: { type: 'message_stop' } });
  line({ type: 'assistant', parent_tool_use_id: null, uuid: 'assistant-boundary', message: {
    id: 'boundary', model: 'sonnet[1m]', usage: { input_tokens: tokens, output_tokens: 0 },
    content: [{ type: 'text', text: 'working' }] } });
};
async function handle(message) {
  if (message.type !== 'user') return;
  const content = message.message.content;
  const text = typeof content === 'string' ? content : content.filter(item => item.type === 'text').map(item => item.text).join('\\n');
  line({ type: 'system', subtype: 'init' });
  if (fork || text.includes('要换新会话了。')) {
    record('fork', { fork, hasReminder: !!command });
    const target = text.match(/存到 ([^。]+)。/)[1];
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, '# 测试交接\\n\\n## 正在做\\n继续测试\\n\\n## 不属于哪件事的话\\n无\\n\\n## 手上还有\\n无\\n');
    line({ type: 'result', result: 'handoff written' });
    return;
  }
  if (!text.includes('start-check')) {
    tool('fresh');
    line({ type: 'result', result: 'fresh done' });
    return;
  }
  const transcript = path.join(process.env.CLAUDE_CONFIG_DIR, 'projects', projectDirectory(process.cwd()), session + '.jsonl');
  fs.mkdirSync(path.dirname(transcript), { recursive: true });
  fs.writeFileSync(transcript, [
    { type: 'user', uuid: 'user-start', parentUuid: null, message: { role: 'user', content: 'work' } },
    { type: 'assistant', uuid: 'assistant-boundary', parentUuid: 'user-start',
      message: { id: 'boundary', role: 'assistant', content: [{ type: 'text', text: 'working' }] } },
  ].map(row => JSON.stringify(row)).join('\\n') + '\\n');
  usage(100);
  tool('before');
  usage(2000);
  await until(() => { try { return JSON.parse(fs.readFileSync(marker, 'utf8')).session === session; } catch { return false; } });
  tool('after');
  tool('subagent', 'agent-1');
  await until(() => fs.existsSync(path.join(here, 'finish')));
  line({ type: 'result', result: 'done' });
}
require('node:readline').createInterface({ input: process.stdin }).on('line', row => {
  handle(JSON.parse(row)).catch(error => { process.stderr.write(error.message); process.exitCode = 1; });
});
`;
}

test('a real isolated backend launches the hook, reminds only the over-line main turn, and washes to a clean session', { timeout: 60000 }, async t => {
  const { root, home } = temporaryRoot(t);
  const work = path.join(root, 'work');
  const fake = path.join(root, 'fake');
  const data = path.join(root, 'state');
  for (const dir of [work, fake, data]) fs.mkdirSync(dir);
  const cli = createFakeClaude(fake, { source: fakeSource(), ownedTree: true });
  const agents = path.join(data, 'agents.json');
  fs.writeFileSync(agents, JSON.stringify({ agents: [{ id: 'window', transport: 'local', runner: 'claude',
    workDir: work, cliCommand: cli.command, claudeHome: path.join(root, 'claude-home'),
    model: 'sonnet[1m]', localMcp: false, kimiCu: false, compactKind: 'work',
    autoWash: { enabled: true, by: 'tokens', limit: 1000 } }] }));
  writeConfig(data, { host: '127.0.0.1', port: 0, tokenFile: path.join(data, 'auth.json'),
    remoteBridge: { enabled: false }, contextWatch: { enabled: false }, nudge: { enabled: false } });
  const server = await startServer(t, home, data, {
    CLAUDE_CONFIG_DIR: path.join(root, 'claude-home'),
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
  const rows = kind => {
    const file = path.join(fake, `claude.${kind}.jsonl`);
    try { return fs.readFileSync(file, 'utf8').trim().split('\n').filter(Boolean).map(row => JSON.parse(row)); }
    catch (error) { if (error.code === 'ENOENT' || error instanceof SyntaxError) return []; throw error; }
  };
  await api('POST', '/api/agent/window/chat', { message: 'start-check' });
  const observed = await waitFor(() => rows('proof').length >= 3 && rows('proof'),
    () => `three tool hook receipts; proof=${JSON.stringify(rows('proof'))}; backend=${JSON.stringify(server.output())}`);
  const [before, after, subagent] = observed;
  assert.deepEqual([before.stage, after.stage, subagent.stage], ['before', 'after', 'subagent']);
  for (const receipt of observed) { assert.equal(receipt.status, 0); assert.equal(receipt.stderr, ''); }
  const context = JSON.parse(after.stdout);
  assert.deepEqual(Object.keys(context), ['hookSpecificOutput']);
  assert.equal(context.hookSpecificOutput.hookEventName, 'PostToolUse');
  assert.match(context.hookSpecificOutput.additionalContext, /^【App 的提醒，不是她说的话，也不是出错】这扇窗过了换窗线：/);
  assert.equal(before.stdout, '');
  assert.equal(subagent.stdout, '');
  fs.writeFileSync(path.join(fake, 'finish'), 'finish');
  await waitFor(async () => {
    const status = await api('GET', '/api/agents/status');
    const current = status.window;
    return current?.sessionId && current.sessionId !== after.session && current.context.tokens === null;
  }, 'the automatic wash to replace the session without old usage');
  const forks = rows('fork');
  assert.ok(forks.some(row => row.fork), 'the real handoff-prewrite fork was launched');
  assert.equal(forks.some(row => row.hasReminder), false);
  const fresh = await waitFor(() => rows('proof').find(row => row.stage === 'fresh'), 'the fresh-session first tool');
  assert.notEqual(fresh.session, after.session);
  assert.equal(fresh.stdout, '');
  assert.equal(fresh.status, 0);
  for (const receipt of [...observed, fresh]) t.diagnostic(`hook receipt ${JSON.stringify(receipt)}`);
  t.diagnostic(`prewrite fork reminder: ${JSON.stringify(forks)}`);
  await server.stop();
});
