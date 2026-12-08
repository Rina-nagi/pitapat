// A1: the window process's stderr must not carry its own token out. These cells
// exist because the harness had no such protection: a token in a diagnostic line
// went into the flow, the turn record, and the logbook verbatim, and a token split
// across two pipe chunks was whole in neither.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { EventEmitter } = require('node:events');
const { PassThrough } = require('node:stream');
const { spawn } = require('node:child_process');
const { AgentRuntime } = require('../src/lib/agent-runtime');
const { ScopedTokenRegistry } = require('../src/lib/require-token');
const { normalizeAgent } = require('../src/config');
const { redactSecrets } = require('../src/lib/start-failure');
const StderrRedactor = require('../src/lib/StderrRedactor');

const TOKEN_CHARS = 8;

function windowToken(registry = new ScopedTokenRegistry(), name = 'probe') {
  const token = registry.create(name, { active: false });
  assert.equal(token.length, 43, 'a window token is 43 base64url characters');
  return token;
}

function mainToken() {
  return crypto.randomBytes(32).toString('hex');
}

function assertNoRun(text, secret) {
  for (let start = 0; start + TOKEN_CHARS <= secret.length; start += 1) {
    const run = secret.slice(start, start + TOKEN_CHARS);
    assert.equal(text.includes(run), false, `stderr carried ${JSON.stringify(run)} of a live secret`);
  }
}

function fakeProcess() {
  const proc = new EventEmitter();
  proc.stdout = new PassThrough();
  proc.stderr = new PassThrough();
  proc.stdin = new PassThrough();
  proc.stdin.writable = true;
  proc.kill = () => proc.emit('close', 143);
  return proc;
}

function makeRuntime(t, { scopedTokens, spawn: spawnImpl } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mousecrew-redact-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const cfg = normalizeAgent({
    id: 'probe', transport: 'local', runner: 'claude', workDir: dir,
    idleTimeoutMs: 60_000, turnIdleMs: 60_000, turnHardMs: 120_000,
  });
  const procs = [];
  const spawns = [];
  const rt = new AgentRuntime(cfg, {
    dataDir: dir,
    codexQuota: { get: async () => null },
    ...(scopedTokens ? { scopedTokens } : {}),
    spawn: spawnImpl || ((command, args, options) => {
      const proc = fakeProcess();
      procs.push(proc);
      spawns.push({ command, args, options });
      return proc;
    }),
  });
  t.after(() => rt.destroy());
  return { rt, procs, spawns };
}

test('redactSecrets recognises the window token itself and leaves ordinary diagnostics alone', () => {
  const registry = new ScopedTokenRegistry();
  const shapes = [
    token => `Error: boom MOUSECREW_TOKEN=${token} at connect`,
    token => `failure {"token":"${token}"}`,
    token => `token ${token} rejected`,
    token => `GET /api/probe/${token}/status`,
    token => `${token}`,
  ];
  for (let index = 0; index < 1_000; index += 1) {
    const token = windowToken(registry, `probe-${index}`);
    for (const shape of shapes) {
      const redacted = redactSecrets(shape(token));
      assertNoRun(redacted, token);
      assert.ok(redacted.includes('***'), 'the token is replaced, not dropped');
    }
  }

  for (const diagnostic of [
    'the-quick-brown-fox-jumps-over-the-lazy-dog',
    'the_quick_brown_fox_jumps_over_the_lazy_dog_42x',
    '123e4567-e89b-12d3-a456-426614174000',
    path.join(os.homedir(), 'chef', 'scripts', 'core', 'cooking.gd:114'),
    '起进程报错（ENOENT），路径在 /tmp/x 下面',
  ]) {
    assert.equal(redactSecrets(diagnostic), diagnostic);
  }
});

test('a token stays whole when the pipe cuts it anywhere', () => {
  const registry = new ScopedTokenRegistry();
  const window = windowToken(registry);
  const main = mainToken();

  for (const secret of [window, main]) {
    const limit = secret.length - 1;
    for (let cut = 1; cut <= limit; cut += 1) {
      const redactor = new StderrRedactor();
      let text = redactor.push(Buffer.from(`MOUSECREW_TOKEN=${secret.slice(0, cut)}`));
      text += redactor.push(Buffer.from(`${secret.slice(cut)} after\n`));
      text += redactor.end();
      assertNoRun(text, secret);
      assert.ok(text.includes('***'));
    }
  }

  const single = new StderrRedactor();
  const oneChunk = single.push(Buffer.from(`MOUSECREW_TOKEN=${window} after\n`)) + single.end();
  assertNoRun(oneChunk, window);
  assert.equal(oneChunk, 'MOUSECREW_TOKEN=*** after\n');
});

test('a held tail is released on end, and UTF-8 split across chunks still decodes', () => {
  const registry = new ScopedTokenRegistry();
  const token = windowToken(registry);
  const redactor = new StderrRedactor();
  const raw = Buffer.from('Error: 中🙂');
  const split = 9;
  let text = redactor.push(raw.subarray(0, split));
  text += redactor.push(raw.subarray(split));
  assert.equal(text + redactor.pending, raw.toString());

  const held = new StderrRedactor();
  assert.equal(held.push(Buffer.from(`MOUSECREW_TOKEN=${token}`)), 'MOUSECREW_TOKEN=');
  assert.equal(held.push(Buffer.from('')), '');
  const tail = held.end();
  assertNoRun(tail, token);
  assert.equal(tail, '***');
});

test('through the window process: every chunk split lands in the flow and the logbook redacted', async t => {
  const registry = new ScopedTokenRegistry();
  const { rt, procs, spawns } = makeRuntime(t, { scopedTokens: registry });
  const flows = [];
  const logs = [];
  rt.on('flow', event => flows.push(event));
  rt.on('log', event => logs.push(event));
  rt.start();
  const token = spawns[0].options.env.MOUSECREW_TOKEN;
  assert.equal(typeof token, 'string');
  const main = mainToken();
  const write = procs[0].stderr.write.bind(procs[0].stderr);

  for (const secret of [token, main]) {
    for (let cut = 1; cut < secret.length; cut += 1) {
      write(Buffer.from(`MOUSECREW_TOKEN=${secret.slice(0, cut)}`));
      write(Buffer.from(`${secret.slice(cut)} tail\n`));
    }
  }
  const flowed = flows.filter(event => event.kind === 'process')
    .map(event => event.text.slice('stderr · '.length)).join('');
  assertNoRun(flowed, token);
  assertNoRun(flowed, main);
  assertNoRun(logs.map(event => event.message).join('\n'), token);
  assertNoRun(logs.map(event => event.message).join('\n'), main);
  assert.ok(flowed.includes('MOUSECREW_TOKEN=*** tail'));
});

test('a real child process writing a token across the 64 KiB pipe cut leaves no run in either exit', async t => {
  const registry = new ScopedTokenRegistry();
  const script = "process.stderr.write('x'.repeat(65516) + 'MOUSECREW_TOKEN=' + process.env.MOUSECREW_TOKEN + '\\n')";
  let child = null;
  let token = null;
  const { rt } = makeRuntime(t, {
    scopedTokens: registry,
    spawn: (command, args, options) => {
      token = options.env.MOUSECREW_TOKEN;
      child = spawn(process.execPath, ['-e', script], options);
      return child;
    },
  });
  const flows = [];
  const logs = [];
  rt.on('flow', event => flows.push(event));
  rt.on('log', event => logs.push(event));
  rt.start();
  assert.equal(typeof token, 'string', 'the child received its own window token');
  await new Promise((resolve, reject) => {
    child.on('close', resolve);
    child.on('error', reject);
  });
  await new Promise(resolve => setImmediate(resolve));
  const flowed = flows.filter(event => event.kind === 'process')
    .map(event => event.text.slice('stderr · '.length)).join('');
  // Either the pipe cut the write and the tail chunk shows up redacted, or it
  // arrived whole and got clipped. Where the cut lands is never asserted.
  assert.ok(flowed.includes('***') || /… \[stderr truncated: \d+ characters omitted\]$/.test(flowed),
    'the write reached the flow through one of the two shapes');
  assertNoRun(flowed, token);
  const logged = logs.filter(event => event.kind === 'stderr').map(event => event.message).join('\n');
  assert.ok(logged.length > 0, 'stderr reached the logbook');
  assertNoRun(logged, token);
});

test('redaction happens before the 8192 character clip', async t => {
  const registry = new ScopedTokenRegistry();
  const { rt, procs, spawns } = makeRuntime(t, { scopedTokens: registry });
  const flows = [];
  rt.on('flow', event => flows.push(event));
  rt.start();
  const token = spawns[0].options.env.MOUSECREW_TOKEN;
  const line = `${'x'.repeat(8170)}MOUSECREW_TOKEN=${token} done\n`;
  procs[0].stderr.write(Buffer.from(line));
  const flowed = flows.find(event => event.kind === 'process').text.slice('stderr · '.length);
  assert.match(flowed, /… \[stderr truncated: 3 characters omitted\]$/);
  assertNoRun(flowed, token);
  assert.ok(flowed.includes('MOUSECREW_TOKEN=***'));
});

test('a held tail reaches the flow and the logbook when the process ends without a newline', async t => {
  const registry = new ScopedTokenRegistry();
  const { rt, procs } = makeRuntime(t, { scopedTokens: registry });
  const flows = [];
  const logs = [];
  rt.on('flow', event => flows.push(event));
  rt.on('log', event => logs.push(event));
  rt.start();
  const tail = 'no newline at the end tail123';
  procs[0].stderr.write(Buffer.from(tail));
  await new Promise(resolve => setImmediate(resolve));
  procs[0].emit('close', 0);
  await new Promise(resolve => setImmediate(resolve));
  const flowed = flows.filter(event => event.kind === 'process')
    .map(event => event.text.slice('stderr · '.length)).join('');
  assert.ok(flowed.includes(tail), 'the held tail reached the flow');
  const logged = logs.filter(event => event.kind === 'stderr').map(event => event.message).join('');
  assert.ok(logged.includes('no newline at the end') && logged.includes('tail123'),
    'both halves reached the logbook');
});

test('a held token reaches the flow and the logbook when the process ends without a newline', async t => {
  const registry = new ScopedTokenRegistry();
  const { rt, procs, spawns } = makeRuntime(t, { scopedTokens: registry });
  const flows = [];
  const logs = [];
  rt.on('flow', event => flows.push(event));
  rt.on('log', event => logs.push(event));
  rt.start();
  const token = spawns[0].options.env.MOUSECREW_TOKEN;
  procs[0].stderr.write(Buffer.from(`MOUSECREW_TOKEN=${token}`));
  await new Promise(resolve => setImmediate(resolve));
  procs[0].emit('close', 0);
  await new Promise(resolve => setImmediate(resolve));
  const flowed = flows.filter(event => event.kind === 'process')
    .map(event => event.text.slice('stderr · '.length)).join('');
  const logged = logs.filter(event => event.kind === 'stderr').map(event => event.message).join('');
  assert.ok(flowed.includes('MOUSECREW_TOKEN=***'), 'the held token reached the flow redacted');
  assert.ok(logged.includes('***'), 'the held token reached the logbook redacted');
  assertNoRun(flowed, token);
  assertNoRun(logged, token);
});
