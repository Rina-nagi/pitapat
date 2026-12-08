const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { AgentRuntime } = require('../src/lib/agent-runtime');
const ClaudeExecutable = require('../src/lib/ClaudeExecutable');
const ClaudeLogin = require('../src/lib/ClaudeLogin');
const { normalizeAgent } = require('../src/config');
const { createFakeClaude, recordedArgv } = require('./fake-claude-exe');

const WORD = 'W6B-CLAUDE-WINDOW-PROOF';
const URL = 'https://example.test/oauth/authorize?code=W6B-CODE';
const CODE = 'W6B-AUTHORIZATION-CODE';

const source = `
const argv = process.argv.slice(2);
function line(value) { process.stdout.write(JSON.stringify(value) + '\\n'); }
function readLines(handle) {
  process.stdin.setEncoding('utf8');
  let buffered = '';
  let first = true;
  process.stdin.on('data', (chunk) => {
    if (first) {
      first = false;
      record('first-bytes', Buffer.from(chunk).subarray(0, 3).toString('hex'));
    }
    buffered += chunk;
    if (buffered.startsWith('\\uFEFF')) buffered = buffered.slice(1);
    let index;
    while ((index = buffered.indexOf('\\n')) >= 0) {
      handle(buffered.slice(0, index));
      buffered = buffered.slice(index + 1);
    }
  });
  process.stdin.resume();
}
process.stdin.on('end', () => process.exit(0));
if (argv[0] === 'auth' && argv[1] === 'status') {
  line({ loggedIn: false });
  process.exit(0);
}
if (argv[0] === 'auth' && argv[1] === 'login') {
  process.stdout.write('Open the URL below in a browser\\n${URL}\\n');
  process.stdout.write('Paste code here\\n');
  readLines((value) => {
    record('code', value);
    process.stdin.pause();
    process.exit(0);
  });
} else {
  readLines((value) => {
    const payload = JSON.parse(value);
    record('stdin', payload);
    if (payload.type === 'user') {
      line({ type: 'assistant', message: { content: [{ type: 'text', text: '${WORD}' }] } });
      line({ type: 'result', subtype: 'success', is_error: false, terminal_reason: 'completed', result: '${WORD}' });
    }
  });
}
`;

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mousecrew-claude-window-'));
  const fake = path.join(root, 'fake');
  const home = path.join(root, 'home');
  const work = path.join(root, 'work');
  const data = path.join(root, 'data');
  for (const directory of [fake, home, work, data]) fs.mkdirSync(directory, { recursive: true });
  const created = createFakeClaude(fake, { name: 'claude', source });
  return { root, fake, fakeCommand: created.command, compiler: created.compiler, home, work, data };
}

function removeRoot(t, root) {
  t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
}

function pathEntries(env) {
  return Object.entries(env).filter(([name]) => name.toUpperCase() === 'PATH');
}

test('a logged-in claude drives a window whose arguments survive the real spawn byte for byte', async (t) => {
  const { root, fake, fakeCommand, compiler, home, work, data } = fixture(t);
  const environment = { PATH: `${fake}${path.delimiter}${process.env.PATH || ''}` };
  const locator = new ClaudeExecutable({ env: environment, homeDir: home, cwd: work });
  const login = new ClaudeLogin({ locator });
  t.after(() => login.destroy());
  const seen = { urls: [], prompts: [] };
  const interaction = {
    signal: new AbortController().signal,
    notify: (event) => seen.urls.push(event),
    prompt: (request) => { seen.prompts.push(request); return Promise.resolve(CODE); },
  };
  const result = await login.login(interaction, null);

  assert.deepEqual(result, { runner: 'claude', cliCommand: fakeCommand }, `fake built by ${compiler}`);
  assert.equal(seen.urls.length, 1, 'the authorization URL reached the interaction');
  assert.equal(seen.urls[0].type, 'auth_url');
  assert.equal(seen.urls[0].url, URL);
  assert.equal(seen.prompts.length, 1, 'the paste-code question was asked once');
  assert.deepEqual(seen.prompts[0].type, 'manual_code');
  const codes = fs.readFileSync(path.join(fake, 'claude.code.jsonl'), 'utf8').split('\n').filter(Boolean).map((line) => JSON.parse(line));
  assert.deepEqual(codes, [CODE], 'the fake claude read exactly the answer we typed');
  const loginArgv = recordedArgv(fake, 'claude');
  assert.deepEqual(loginArgv.at(0), ['auth', 'status', '--json']);
  assert.deepEqual(loginArgv.at(1), ['auth', 'login']);

  const cfg = normalizeAgent({
    id: 'claude-window', transport: 'local', runner: 'claude', workDir: work,
    permissions: 'never', localMcp: false, cliCommand: fakeCommand,
    claudeHome: path.join(home, '.claude'),
  });
  const spawned = [];
  const runtime = new AgentRuntime(cfg, {
    dataDir: data,
    spawn: (command, args, options) => {
      spawned.push({ command, args, options });
      return spawn(command, args, options);
    },
  });
  t.after(async () => {
    const child = runtime.proc;
    runtime.destroy();
    if (child) await new Promise((resolve) => {
      if (child.exitCode !== null || child.signalCode) resolve();
      else child.once('close', resolve);
    });
  });

  const reply = await runtime.send('hello there', { source: 'dm' });
  assert.equal(reply.text, WORD, 'the window talked back through the fake claude');
  assert.equal(spawned.length, 1);
  const spawnArgs = recordedArgv(fake, 'claude').at(-1);
  assert.deepEqual(spawnArgs, spawned[0].args, 'the arguments the executable received equal the ones handed to spawn');
  assert.equal(spawned[0].command, fakeCommand);

  const entries = pathEntries(spawned[0].options.env);
  assert.equal(entries.length, 1, 'the child environment carries PATH once, whatever its case');
  const recallBin = path.join(__dirname, '..', 'bin');
  assert.equal(entries[0][1].split(path.delimiter)[0], recallBin, 'the recall bin directory leads the child PATH');
  assert.ok(entries[0][1].endsWith(process.env.PATH), 'the host PATH follows it');
  const recorded = fs.readFileSync(path.join(fake, 'claude.env.jsonl'), 'utf8').split('\n').filter(Boolean).map((line) => JSON.parse(line));
  assert.equal(recorded.at(-1).PATH, entries[0][1], 'the executable saw the same PATH the runtime handed it');
  t.diagnostic(`window command line characters: ${fakeCommand.length + 1 + spawned[0].args.reduce((total, arg) => total + arg.length + 1, 0)}`);
  t.diagnostic(`fake compiler: ${compiler}; environment entries: ${Object.keys(spawned[0].options.env).length}`);
  removeRoot(t, root);
});

test('a claude window opened without cliCommand starts the bare claude found on PATH', async (t) => {
  const { root, fake, work, data } = fixture(t);
  const cfg = normalizeAgent({
    id: 'claude-brain-window', transport: 'local', runner: 'claude', workDir: work,
    permissions: 'never', localMcp: false, claudeHome: path.join(fake, 'claude-home'),
  });
  cfg.env = { PATH: `${fake}${path.delimiter}${process.env.PATH || ''}` };
  const spawned = [];
  const runtime = new AgentRuntime(cfg, {
    dataDir: path.join(data, 'brain'),
    spawn: (command, args, options) => {
      spawned.push({ command, args, options });
      return spawn(command, args, options);
    },
  });
  t.after(async () => {
    const child = runtime.proc;
    runtime.destroy();
    if (child) await new Promise((resolve) => {
      if (child.exitCode !== null || child.signalCode) resolve();
      else child.once('close', resolve);
    });
  });

  const reply = await runtime.send('hello from a brain window', { source: 'dm' });
  assert.equal(reply.text, WORD);
  assert.equal(spawned[0].command, 'claude', 'the window started the bare command name');
  assert.deepEqual(recordedArgv(fake, 'claude').at(-1), spawned[0].args);
  removeRoot(t, root);
});