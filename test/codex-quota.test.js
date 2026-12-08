const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { CodexQuota, getCodexQuota } = require('../src/lib/codex-quota');
const PiRunner = require('../src/lib/runners/pi');
const { normalizeAgent } = require('../src/config');
const { readPid } = require('./read-pid');
const { createWindowsCommand, assertWindowsCommandExited, normalCommandTimeoutMs } = require('./windows-fake-command');

const killGraceMs = 1000;

function fixture(t, source) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-quota-'));
  let executable;
  if (process.platform === 'win32') {
    executable = createWindowsCommand(root, 'codex', source.replaceAll('process.pid', 'process.ppid'));
  } else {
    executable = path.join(root, 'codex');
    fs.writeFileSync(executable, `#!${process.execPath}\n${source}\n`, { mode: 0o755 });
  }
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return { root, executable };
}

function runner(provider, billing) {
  const value = new PiRunner(normalizeAgent({
    id: `codex-${provider}-${billing}`, transport: 'local', runner: 'pi', workDir: '/tmp/codex-quota',
    pi: { command: ['fixture-pi'], provider, model: 'model', sessionDir: '/tmp/pi-sessions' },
  }));
  value.billing = billing;
  return value;
}

function alive(pid) {
  try { process.kill(pid, 0); return true; } catch (error) {
    if (error.code === 'ESRCH') return false;
    throw error;
  }
}

test('Codex app-server sends only the three allowed messages, converts seconds, closes, caches, and merges concurrency', async t => {
  const log = path.join(os.tmpdir(), `codex-quota-log-${process.pid}-${Date.now()}`);
  t.after(() => fs.rmSync(log, { force: true }));
  const { executable } = fixture(t, `
const fs = require('node:fs');
const log = ${JSON.stringify(log)};
fs.appendFileSync(log, JSON.stringify({ args: process.argv.slice(2), pid: process.pid }) + '\\n');
let buffer = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', chunk => {
  buffer += chunk;
  let newline;
  while ((newline = buffer.indexOf('\\n')) !== -1) {
    const line = buffer.slice(0, newline); buffer = buffer.slice(newline + 1);
    const message = JSON.parse(line);
    fs.appendFileSync(log, JSON.stringify({ message }) + '\\n');
    if (message.id === 1) process.stdout.write(JSON.stringify({ id: 1, result: { userAgent: 'fake' } }) + '\\n');
    if (message.id === 2) setTimeout(() => process.stdout.write(JSON.stringify({ id: 2, result: {
      accountId: 'must-not-escape', rateLimits: {
        planType: 'pro', primary: { windowDurationMins: 10080, usedPercent: 7.5, resetsAt: 1793606468 },
        secondary: { windowDurationMins: 300, usedPercent: 101, resetsAt: 1793011268 }
      }
    } }) + '\\n'), 20);
  }
});
setInterval(() => {}, 1000);
`);
  let now = 1_000;
  let spawns = 0;
  const quota = new CodexQuota({
    locator: { locate: async () => executable }, now: () => now,
    spawnImpl: (...args) => { spawns++; return spawn(...args); },
    timeoutMs: normalCommandTimeoutMs(5000), killGraceMs,
  });
  const first = quota.get();
  const concurrent = quota.get();
  const answer = await first;
  assert.deepEqual(answer, {
    type: 'quota', provider: 'codex', observedAt: new Date(1000).toISOString(),
    windows: [{ minutes: 10080, usedPercent: 7.5, resetsAt: '2026-11-02T08:01:08.000Z' }],
  });
  assert.deepEqual(await concurrent, answer);
  assert.equal(JSON.stringify(answer).includes('must-not-escape'), false);
  const rows = fs.readFileSync(log, 'utf8').trim().split('\n').map(JSON.parse);
  assert.deepEqual(rows[0].args, ['-s', 'read-only', '-a', 'never', 'app-server']);
  assert.deepEqual(rows.slice(1).map(row => row.message), [
    { id: 1, method: 'initialize', params: { clientInfo: { name: 'mousecrew', title: 'mousecrew', version: '1.0.0' } } },
    { method: 'initialized' },
    { id: 2, method: 'account/rateLimits/read', params: null },
  ]);
  assert.equal(alive(rows[0].pid), false, 'successful reply closes app-server before get resolves');
  await assertWindowsCommandExited(executable, rows[0].pid);
  assert.deepEqual(await quota.get(), answer);
  assert.equal(spawns, 1);
  now += 60_000;
  await quota.get();
  assert.equal(spawns, 2);
});

test('Codex reset cards normalize only available cards, sort expiry and cap at the reported count', async t => {
  const { root, executable } = fixture(t, `
const fs = require('node:fs'), path = require('node:path');
require('node:readline').createInterface({ input: process.stdin }).on('line', line => {
  const m = JSON.parse(line);
  if (m.id === 1) process.stdout.write(JSON.stringify({ id: 1, result: {} }) + '\\n');
  if (m.id === 2) process.stdout.write(JSON.stringify({ id: 2, result: {
    rateLimits: { primary: { windowDurationMins: 300, usedPercent: 0, resetsAt: 1796083200 } },
    rateLimitResetCredits: JSON.parse(fs.readFileSync(path.join(path.dirname(process.argv[1]), 'cards.json')))
  } }) + '\\n');
});
setInterval(() => {}, 1000);
`);
  let now = 1000;
  const source = new CodexQuota({ locator: { locate: async () => executable }, intervalMs: 0,
    now: () => now++, killGraceMs });
  const read = async value => {
    fs.writeFileSync(path.join(root, 'cards.json'), JSON.stringify(value));
    return (await source.get()).resetCredits;
  };
  const available = (id, expiresAt, title) => ({ id, expiresAt, title, status: 'available',
    description: 'must-not-escape', grantedAt: 0, resetType: 'codexRateLimits' });
  const credits = [available('forever', null, ' '), available('late', 200, ' Later '),
    { ...available('redeemed', 1, 'Used'), status: 'redeemed' }, available('early', 100, ' Full reset ')];
  const normalized = await read({ availableCount: 3, credits });
  assert.deepEqual(normalized.cards, [
    { id: 'early', expiresAt: '1970-01-01T00:01:40.000Z', title: 'Full reset' },
    { id: 'late', expiresAt: '1970-01-01T00:03:20.000Z', title: 'Later' },
    { id: 'forever', expiresAt: null, title: null },
  ]);
  assert.equal(normalized.availableCount, 3);
  assert.ok(Number.isFinite(Date.parse(normalized.observedAt)));
  assert.deepEqual((await read({ availableCount: 1, credits })).cards, normalized.cards.slice(0, 1));
  assert.deepEqual((await read({ availableCount: 2, credits: null })).cards, []);
  assert.equal((await read({ availableCount: -1, credits })).availableCount, 0);
  assert.deepEqual((await read({ availableCount: 0, credits })).cards, []);
  assert.equal(await read(null), undefined);
});

test('Codex quota asks both ChatGPT subscription providers but not metered or unknown openai windows', async () => {
  let calls = 0;
  const source = { get: async () => { calls++; return { type: 'quota', provider: 'codex', windows: [] }; } };
  assert.ok(await runner('openai', 'subscription').getQuota({ codex: source }));
  assert.equal(await runner('openai', 'metered').getQuota({ codex: source }), null);
  assert.equal(await runner('openai', 'unknown').getQuota({ codex: source }), null);
  assert.ok(await runner('openai-codex', 'subscription').getQuota({ codex: source }));
  assert.ok(await runner('openai-codex', 'unknown').getQuota({ codex: source }));
  assert.equal(await runner('openai-codex', 'metered').getQuota({ codex: source }), null);
  assert.equal(getCodexQuota({ provider: 'openai' }, 'subscription', source) instanceof Promise, true);
  assert.equal(calls, 4);
});

test('Codex timeout sends TERM then KILL and leaves no process', async t => {
  const pidFile = path.join(os.tmpdir(), `codex-quota-pid-${process.pid}-${Date.now()}`);
  t.after(() => fs.rmSync(pidFile, { force: true }));
  const { executable } = fixture(t, `
const fs = require('node:fs');
process.on('SIGTERM', () => {});
fs.writeFileSync(${JSON.stringify(pidFile)}, String(process.pid) + '\\n');
let buffer = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', chunk => {
  buffer += chunk;
  if (buffer.includes('\\n')) {
    const first = JSON.parse(buffer.slice(0, buffer.indexOf('\\n')));
    if (first.id === 1) process.stdout.write(JSON.stringify({ id: 1, result: {} }) + '\\n');
  }
});
setInterval(() => {}, 1000);
`);
  let child;
  const quota = new CodexQuota({
    locator: { locate: async () => executable },
    spawnImpl: (...args) => { child = spawn(...args); return child; },
    timeoutMs: 5000, killGraceMs,
  });
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const timedOut = assert.rejects(quota.get(), error => error.code === 'codex_timeout'
    && error.message === 'Codex quota request timed out');
  const pid = await readPid(pidFile, 'timed-out fake codex pid never became readable');
  assert.ok(Number.isInteger(pid) && pid > 0);
  assert.equal(pid, child.pid);
  t.mock.timers.tick(quota.timeoutMs);
  t.mock.timers.tick(quota.killGraceMs);
  await timedOut;
  t.mock.timers.reset();
  await new Promise(resolve => setTimeout(resolve, 50));
  assert.equal(alive(pid), false);
  await assertWindowsCommandExited(executable, pid);
});

test('Codex stdin failure rejects normally and collects the child', async t => {
  if (process.platform === 'win32') {
    const { createClosedStdinCommand } = require('./fake-claude-exe');
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-quota-'));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    const pidFile = path.join(root, 'pid');
    const executable = createClosedStdinCommand(root, pidFile);
    let child, reply = '', repliedWhileAlive = false;
    const quota = new CodexQuota({
      locator: { locate: async () => executable }, timeoutMs: normalCommandTimeoutMs(5000), killGraceMs,
      spawnImpl: (...args) => {
        child = spawn(...args);
        child.stdout.on('data', chunk => {
          reply += chunk;
          if (reply.includes('\n')) repliedWhileAlive = alive(child.pid);
        });
        return child;
      },
    });
    await assert.rejects(quota.get(), error => error.code === 'codex_response_invalid'
      && error.message === 'Codex quota response is invalid');
    assert.equal(repliedWhileAlive, true);
    const pid = await readPid(pidFile, 'fake codex pid never became readable');
    assert.equal(pid, child.pid);
    await new Promise(resolve => setTimeout(resolve, 50));
    assert.equal(alive(pid), false);
    return;
  }
  const pidFile = path.join(os.tmpdir(), `codex-quota-pipe-pid-${process.pid}-${Date.now()}`);
  t.after(() => fs.rmSync(pidFile, { force: true }));
  const { executable } = fixture(t, `
const fs = require('node:fs');
fs.writeFileSync(${JSON.stringify(pidFile)}, String(process.pid) + '\\n');
process.stdin.once('data', () => {
  fs.closeSync(0);
  ${process.platform === 'win32' ? `process.stdin.once('close', () => {
    process.stdout.write(JSON.stringify({ id: 1, result: {} }) + '\\n');
  });
  process.stdin.destroy();` : `process.stdout.write(JSON.stringify({ id: 1, result: {} }) + '\\n');`}
});
setInterval(() => {}, 1000);
`);
  const quota = new CodexQuota({
    locator: { locate: async () => executable }, timeoutMs: normalCommandTimeoutMs(5000), killGraceMs,
  });
  await assert.rejects(quota.get(), error => error.code === 'codex_response_invalid'
    && error.message === 'Codex quota response is invalid');
  const pid = await readPid(pidFile, 'fake codex pid never became readable');
  await new Promise(resolve => setTimeout(resolve, 50));
  assert.equal(alive(pid), false);
  await assertWindowsCommandExited(executable, pid);
});

test('Codex failures are classified without response text, and missing executable logs only once', async t => {
  let now = 0;
  let locates = 0;
  const missing = new CodexQuota({
    locator: { locate: async () => { locates++; return null; } }, now: () => now,
  });
  await assert.rejects(missing.get(), error => error.code === 'codex_not_installed'
    && error.message === 'Codex is not installed');
  now += 60_000;
  assert.equal(await missing.get(), null);
  assert.equal(locates, 2, 'it retries installation discovery without repeating the log-worthy error');

  const secret = 'response-secret-that-must-not-leak';
  const unavailable = fixture(t, `
let buffer = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', chunk => {
  buffer += chunk;
  let newline;
  while ((newline = buffer.indexOf('\\n')) !== -1) {
    const message = JSON.parse(buffer.slice(0, newline)); buffer = buffer.slice(newline + 1);
    if (message.id === 1) process.stdout.write(JSON.stringify({ id: 1, result: {} }) + '\\n');
    if (message.id === 2) process.stdout.write(JSON.stringify({ id: 2, error: { code: 401, message: ${JSON.stringify(secret)} } }) + '\\n');
  }
});
setInterval(() => {}, 1000);
`);
  const login = new CodexQuota({ locator: { locate: async () => unavailable.executable }, timeoutMs: normalCommandTimeoutMs(5000), killGraceMs });
  const loginError = await login.get().catch(error => error);
  assert.equal(loginError.code, 'codex_not_logged_in');
  assert.equal(loginError.message, 'Codex account is not logged in');
  assert.equal(loginError.message.includes(secret), false);

  const invalid = fixture(t, `
let buffer = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', chunk => {
  buffer += chunk;
  let newline;
  while ((newline = buffer.indexOf('\\n')) !== -1) {
    const message = JSON.parse(buffer.slice(0, newline)); buffer = buffer.slice(newline + 1);
    if (message.id === 1) process.stdout.write(JSON.stringify({ id: 1, result: {} }) + '\\n');
    if (message.id === 2) process.stdout.write(JSON.stringify({ id: 2, result: { rateLimits: { primary: { windowDurationMins: 300, usedPercent: -1, resetsAt: 1 } } } }) + '\\n');
  }
});
setInterval(() => {}, 1000);
`);
  const shape = new CodexQuota({ locator: { locate: async () => invalid.executable }, timeoutMs: normalCommandTimeoutMs(5000), killGraceMs });
  await assert.rejects(shape.get(), error => error.code === 'codex_response_invalid'
    && error.message === 'Codex quota response is invalid');
});
