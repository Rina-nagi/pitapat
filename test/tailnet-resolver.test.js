const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { shellQuote } = require('./shell-quote');
const TailnetResolver = require('../kit/core/tailnet/TailnetResolver');
const addressLookup = require('../kit/core/tailnet/addressLookup');

const NAME = 'mousecrew-main.tail1234.ts.net';

const running = JSON.stringify({ BackendState: 'Running', Self: { DNSName: 'this-one.tail1234.ts.net.', Online: true },
  Peer: { p: { DNSName: `${NAME}.`, Online: true, TailscaleIPs: ['203.0.113.5'] } } });

// 假命令用注入的 execFile：Windows 上跑不了 /bin/sh 脚本，而 resolver 走的正是这一层。
function fixture(t, ...outputs) {
  const calls = [];
  let served = 0;
  const execFile = (commandPath, args, _options, callback) => {
    calls.push(args.join(' '));
    const output = outputs[Math.min(served++, outputs.length - 1)];
    process.nextTick(() => {
      if (output instanceof Error) callback(Object.assign(new Error('command failed'), { stdout: '', stderr: '' }));
      else callback(null, output, '');
    });
  };
  let clock = 0;
  const resolver = new TailnetResolver({ commandPath: process.execPath, execFile, env: {}, now: () => clock });
  return { resolver, execFile,
    count: () => calls.slice(),
    advance: ms => { clock += ms; } };
}

test('one answer is reused, and the only command ever run is status --json', async t => {
  const h = fixture(t, running);
  assert.deepEqual(await h.resolver.resolve(NAME), { address: '203.0.113.5', family: 4 });
  assert.deepEqual(await h.resolver.resolve(`${NAME}.`), { address: '203.0.113.5', family: 4 });
  assert.deepEqual(await h.resolver.resolve('MOUSECREW-MAIN.tail1234.ts.net'), { address: '203.0.113.5', family: 4 });
  assert.deepEqual(h.count(), ['status --json']);
  h.advance(59_999);
  await h.resolver.resolve(NAME);
  assert.equal(h.count().length, 1);
});

test('a good answer expires after a while; a failure is only held briefly', async t => {
  const h = fixture(t, running);
  await h.resolver.resolve(NAME);
  h.advance(60_000);
  await h.resolver.resolve(NAME);
  assert.equal(h.count().length, 2);
  const failing = fixture(t, new Error('not json'));
  assert.deepEqual(await failing.resolver.resolve(NAME), { code: 'tailnet_error' });
  await failing.resolver.resolve(NAME);
  assert.equal(failing.count().length, 1);
  failing.advance(5_000);
  await failing.resolver.resolve(NAME);
  assert.equal(failing.count().length, 2);
});

test('forget drops the cached address so the next request asks again', async t => {
  const h = fixture(t, running);
  await h.resolver.resolve(NAME);
  h.resolver.forget(`${NAME}.`);
  await h.resolver.resolve(NAME);
  assert.equal(h.count().length, 2);
});

test('a name that is not a tailnet name never runs the command', async t => {
  const h = fixture(t, running);
  assert.deepEqual(await h.resolver.resolve('mousecrew-main.example.com'), { address: null });
  assert.deepEqual(await h.resolver.resolve('127.0.0.1'), { address: null });
  assert.deepEqual(h.count(), []);
});

test('a failing command answers tailnet_error, a missing executable answers tailnet_not_installed', async t => {
  const failing = fixture(t, new Error('exit 9'));
  assert.deepEqual(await failing.resolver.resolve(NAME), { code: 'tailnet_error' });
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'tailnet-missing-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const calls = [];
  const missing = new TailnetResolver({ commandPath: path.join(root, 'not-installed'), env: {},
    execFile: (...args) => { calls.push(args[1]); } });
  assert.deepEqual(await missing.resolve(NAME), { code: 'tailnet_not_installed' });
  assert.deepEqual(calls, []);
});

test('a restarted process remembers nothing and asks the command again', async t => {
  const h = fixture(t, running);
  await h.resolver.resolve(NAME);
  const restarted = new TailnetResolver({ commandPath: process.execPath, execFile: h.execFile, env: {}, now: () => 0 });
  assert.deepEqual(await restarted.resolve(NAME), { address: '203.0.113.5', family: 4 });
  assert.equal(h.count().length, 2);
});

test('the lookup answers its one address in both callback shapes and never asks the system', async () => {
  const plain = await new Promise(resolve => addressLookup('203.0.113.5', 4)(NAME, {}, (error, address, family) => resolve({ error, address, family })));
  assert.deepEqual(plain, { error: null, address: '203.0.113.5', family: 4 });
  const listed = await new Promise(resolve => addressLookup('fd7a::5', 6)(NAME, { all: true }, (error, address) => resolve({ error, address })));
  assert.deepEqual(listed, { error: null, address: [{ address: 'fd7a::5', family: 6 }] });
});
test('the real command file is found and executed where shell scripts run',
  { skip: process.platform === 'win32' ? 'fake command is a /bin/sh script' : false }, async t => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'tailnet-command-'));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    const commandPath = path.join(root, 'tailscale');
    const calls = path.join(root, 'calls');
    fs.writeFileSync(commandPath, `#!/bin/sh\nprintf '%s\\n' "$*" > ${shellQuote(calls)}\nprintf '%s\\n' ${shellQuote(running)}\n`, { mode: 0o700 });
    const resolver = new TailnetResolver({ commandPath, env: {}, now: () => 0 });
    assert.deepEqual(await resolver.resolve(NAME), { address: '203.0.113.5', family: 4 });
    assert.equal(fs.readFileSync(calls, 'utf8').trim(), 'status --json');
  });
