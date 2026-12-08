const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { setTimeout: delay } = require('node:timers/promises');
const { KiroQuota, getKiroQuota } = require('../src/lib/kiro-quota');
const { normalizeAgent } = require('../src/config');
const { createWindowsCommand, assertWindowsCommandExited, createWindowsProcessTracker, normalCommandTimeoutMs } = require('./windows-fake-command');

const V3 = path.join(__dirname, 'fixtures/fake-kiro-v3.js');

function usage({ used = 10, limit = 50, reset = '2026-12-01', hasLimit = true } = {}) {
  return JSON.stringify({
    success: true,
    data: {
      usageBreakdowns: [
        { resourceType: 'AGENTIC_REQUEST', used: 3, limit: 100, hasLimit: true },
        { resourceType: 'CREDIT', used, limit, hasLimit, bonusCredits: { credits: 10 }, addOnCredits: { credits: 0 } },
      ],
      billingCycleReset: reset,
    },
  });
}

function fixture(t, env = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'kiro-quota-'));
  const log = path.join(root, 'log.jsonl');
  let executable;
  if (process.platform === 'win32') {
    executable = createWindowsCommand(root, 'kiro-cli', `require(${JSON.stringify(V3)});\n`);
  } else {
    executable = path.join(root, 'kiro-cli');
    fs.writeFileSync(executable, `#!${process.execPath}\nrequire(${JSON.stringify(V3)});\n`, { mode: 0o755 });
  }
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const rows = () => (fs.existsSync(log) ? fs.readFileSync(log, 'utf8').trim().split('\n').filter(Boolean).map(JSON.parse) : []);
  const messages = () => rows().filter(row => row.message && row.message.method).map(row => row.message);
  const spawnEnv = { ...process.env, KIRO_QUOTA_LOG: log, ...env };
  return { executable, log, rows, messages, env: spawnEnv };
}

function quotaFor(executable, options = {}) {
  return new KiroQuota({
    locator: { locate: options.locate || (async () => executable) },
    timeoutMs: options.timeoutMs || normalCommandTimeoutMs(2_000),
    killGraceMs: 100,
    ...options,
  });
}

async function waitForPid(log, timeoutMs = 5_000) {
  const deadline = Date.now() + timeoutMs;
  while (true) {
    const first = fs.existsSync(log) ? fs.readFileSync(log, 'utf8').split('\n')[0] : '';
    if (first) {
      const row = JSON.parse(first);
      if (/^\d+$/.test(String(row.pid))) return row.pid;
    }
    if (Date.now() >= deadline) throw new Error('fixture did not publish its PID');
    await delay(20);
  }
}

function alive(pid) {
  try { process.kill(pid, 0); return true; } catch (error) {
    if (error.code === 'ESRCH') return false;
    throw error;
  }
}

test('Kiro quota asks v3 for the monthly credit window and converts it to a reset window', async t => {
  const { executable, env, messages, rows } = fixture(t, { KIRO_QUOTA_USAGE: usage({ used: 0.03, limit: 50 }) });
  const quota = quotaFor(executable);
  const answer = await quota.get({ env });
  assert.equal(answer.provider, 'kiro');
  assert.equal(answer.windows.length, 1);
  assert.equal(answer.windows[0].minutes, 43200);
  assert.equal(answer.windows[0].resetsAt, '2026-12-01T00:00:00.000Z');
  assert.equal(answer.windows[0].usedPercent, 0.06);

  assert.deepEqual(rows()[0].args, ['acp', '--agent-engine', 'v3']);
  const sent = messages();
  assert.deepEqual(sent[0].params.clientCapabilities, { fs: { readTextFile: false, writeTextFile: false }, terminal: false });
  assert.equal(sent[1].method, 'session/new');
  assert.deepEqual(sent[1].params.mcpServers, []);
  const sessionDirectory = sent[1].params.cwd;
  assert.match(path.basename(sessionDirectory), /^mousecrew-kiro-quota-/);
  assert.notEqual(path.basename(rows()[0].cwd), path.basename(sessionDirectory),
    'the engine does not run inside the directory that is removed afterwards');
  assert.ok(fs.existsSync(sessionDirectory) === false, 'the throwaway session directory is removed');
  assert.equal(sent[2].method, '_kiro/account/getUsage');
  assert.deepEqual(sent[2].params, { sessionId: 's-1' });
  assert.equal(sent[3].method, 'session/delete');
  // The notification is ignored and the client-facing request is declined, without
  // stopping the handshake.
  const declined = rows().map(row => row.message).find(message => message && message.id === 99);
  assert.equal(declined.error.code, -32601);
});

test('over the limit reads as 100 and an unknown reset date is no reading at all', async t => {
  const over = fixture(t, { KIRO_QUOTA_USAGE: usage({ used: 51, limit: 50 }) });
  assert.equal((await quotaFor(over.executable).get({ env: over.env })).windows[0].usedPercent, 100);

  const beyond = fixture(t, { KIRO_QUOTA_USAGE: usage({ reset: '2027-01-01' }) });
  assert.equal((await quotaFor(beyond.executable).get({ env: beyond.env })).windows[0].minutes, 44640);

  for (const body of [
    JSON.stringify({ success: false }),
    JSON.stringify({ success: true, data: { usageBreakdowns: [{ resourceType: 'CREDIT', used: 1, limit: 50, hasLimit: false }], billingCycleReset: '2026-12-01' } }),
    JSON.stringify({ success: true, data: { usageBreakdowns: [{ resourceType: 'CREDIT', used: 1, limit: 0 }], billingCycleReset: '2026-12-01' } }),
    JSON.stringify({ success: true, data: { usageBreakdowns: [{ resourceType: 'CREDIT', used: 1, limit: 50 }], billingCycleReset: 'not a date' } }),
  ]) {
    const broken = fixture(t, { KIRO_QUOTA_USAGE: body });
    await assert.rejects(quotaFor(broken.executable).get({ env: broken.env }),
      error => error.code === 'kiro_response_invalid', body);
  }
});

test('a second question inside the interval starts no process, and a failed question still counts', async t => {
  let time = Date.parse('2026-11-11T00:00:00Z');
  const { executable, env, rows } = fixture(t, { KIRO_QUOTA_USAGE: usage() });
  const quota = quotaFor(executable, { now: () => time });
  await quota.get({ env });
  const starts = rows().filter(row => row.pid).length;
  await quota.get({ env });
  assert.equal(rows().filter(row => row.pid).length, starts, 'within half an hour the cached reading is reused');

  time += 1_800_001;
  await quota.get({ env });
  assert.equal(rows().filter(row => row.pid).length, starts + 1, 'after the interval it asks again');
});

test('an unreadable answer is an error, counts as an attempt, and the next question in the interval does not ask', async t => {
  let time = Date.parse('2026-11-11T00:00:00Z');
  const { executable, env, rows } = fixture(t, { KIRO_QUOTA_USAGE: '{}' });
  const quota = quotaFor(executable, { now: () => time });
  await assert.rejects(quota.get({ env }), error => error.code === 'kiro_response_invalid');
  const starts = rows().filter(row => row.pid).length;
  time += 1_000;
  assert.equal(await quota.get({ env }), null, 'inside the interval there is nothing to retry');
  assert.equal(rows().filter(row => row.pid).length, starts);
});

test('a hung engine is killed at the timeout and the question fails as a timeout', async t => {
  const { executable, env, log } = fixture(t, { KIRO_QUOTA_USAGE: 'hang' });
  const quota = quotaFor(executable, { timeoutMs: 150, killGraceMs: 150 });
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const pending = assert.rejects(quota.get({ env }), error => error.code === 'kiro_timeout');
  const pid = await waitForPid(log);
  t.mock.timers.tick(quota.timeoutMs);
  t.mock.timers.tick(quota.killGraceMs);
  await pending;
  t.mock.timers.reset();
  await delay(400);
  assert.equal(alive(pid), false);
  await assertWindowsCommandExited(executable, pid);
});

test('a missing foo-cli, a logged-out account and a failed delete each report what happened', async t => {
  const missing = new KiroQuota({ locator: { locate: async () => null } });
  await assert.rejects(missing.get({ env: process.env }), error => error.code === 'kiro_not_installed');
  assert.equal(await missing.get({ env: process.env }), null, 'a missing executable is not retried every call');

  const loggedOut = fixture(t, { KIRO_QUOTA_SESSION_ERROR: '-32000', KIRO_QUOTA_USAGE: usage() });
  await assert.rejects(quotaFor(loggedOut.executable).get({ env: loggedOut.env }),
    error => error.code === 'kiro_not_logged_in');

  const deleteFails = fixture(t, { KIRO_QUOTA_DELETE_ERROR: '1', KIRO_QUOTA_USAGE: usage() });
  const said = [];
  const quota = quotaFor(deleteFails.executable, { logbook: { append: row => said.push(row) } });
  const answer = await quota.get({ env: deleteFails.env });
  assert.equal(answer.provider, 'kiro', 'the reading is kept when only the tidying failed');
  assert.equal(said.length, 1);
  assert.match(said[0].text, /-32001/);
});

test('a session directory that cannot be removed is reported and the reading is kept', async t => {
  const { executable, env } = fixture(t, { KIRO_QUOTA_USAGE: usage() });
  const rmSync = fs.rmSync;
  const kept = [];
  t.mock.method(fs, 'rmSync', (target, options) => {
    if (!path.basename(String(target)).startsWith('mousecrew-kiro-quota-')) return rmSync(target, options);
    kept.push(String(target));
    throw Object.assign(new Error('resource busy or locked'), { code: 'EBUSY' });
  });
  t.after(() => { for (const directory of kept) rmSync(directory, { recursive: true, force: true }); });
  const said = [];
  const answer = await quotaFor(executable, { logbook: { append: row => said.push(row) } }).get({ env });
  assert.equal(kept.length, 1);
  assert.equal(said.length, 1, 'the leftover directory is reported, not swallowed');
  assert.equal(said[0].level, 'warn');
  assert.match(said[0].text, /EBUSY/);
  assert.ok(said[0].text.includes(kept[0]), 'the report names the directory that was left behind');
  assert.equal(answer.provider, 'kiro', 'the reading is kept when only the tidying failed');
});

test('only an acp window of the matching command is asked through getKiroQuota', async t => {
  const { executable, env, rows } = fixture(t, { KIRO_QUOTA_USAGE: usage() });
  const asked = [];
  const source = { get: options => { asked.push(options); return quotaFor(executable).get({ env }); } };
  const cfg = normalizeAgent({
    id: 'kiro', transport: 'local', runner: 'acp', workDir: '/tmp/kiro', acp: { command: executable },
  });
  const answer = await getKiroQuota(cfg, source);
  assert.equal(answer.provider, 'kiro');
  assert.equal(asked.length, 1);
  assert.equal(asked[0].command, executable);
  assert.ok(rows().filter(row => row.pid).length);
  assert.equal(getKiroQuota({ ...cfg, runner: 'claude' }, source), null);
});
test('生产装配：真 manager + 真 acp runner + 真存放 + 真点数账，只有 kiro-cli 是假的', async t => {
  const { AgentManager } = require('../src/lib/agent-manager');
  const QuotaStore = require('../src/lib/QuotaStore');
  const { createKiroCreditLedger } = require('../src/lib/kiro-credit-ledger');
  const { ScopedTokenRegistry } = require('../src/lib/require-token');

  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'kiro-assembly-'));
  const home = path.join(root, 'home'), work = path.join(root, 'work'), data = path.join(root, 'data');
  for (const directory of [home, work, data]) fs.mkdirSync(directory, { recursive: true });
  const asked = path.join(root, 'asked.jsonl'), wire = path.join(root, 'wire.jsonl');
  const source = `#!${process.execPath}
const args = process.argv.slice(2);
const v3 = args[args.indexOf('--agent-engine') + 1] === 'v3';
require(v3 ? ${JSON.stringify(V3)} : ${JSON.stringify(path.join(__dirname, 'fixtures/fake-acp-agent.js'))});
`;
  let command;
  if (process.platform === 'win32') {
    command = createWindowsCommand(root, 'kiro-cli', source);
  } else {
    command = path.join(root, 'kiro-cli');
    fs.writeFileSync(command, source, { mode: 0o755 });
  }
  const cleanup = createWindowsProcessTracker(t, command);
  fs.writeFileSync(path.join(work, 'SYSTEM.md'), 'Only the assembly fixture.\n');
  const usageBody = usage({ used: 12, limit: 50 });
  fs.writeFileSync(path.join(home, 'fixture-session.json'), '{"sessionId":"","last":""}');

  const agents = [{
    id: 'kiro', displayName: 'Kiro 装配', runner: 'acp', transport: 'local', workDir: work,
    acp: { provider: 'kiro', command,
      env: { HOME: home, ACP_FIXTURE_LOG: wire, KIRO_QUOTA_LOG: asked, KIRO_QUOTA_USAGE: usageBody } },
    idleTimeoutMs: 60_000, turnIdleMs: 60_000, turnHardMs: 120_000,
  }].map(row => require('../src/config').normalizeAgent(row));
  agents[0].crewMcp = { url: 'http://127.0.0.1:1/crew' };

  const quotaStore = new QuotaStore(data);
  const kiroQuota = new KiroQuota({ locator: { locate: async () => command }, timeoutMs: normalCommandTimeoutMs(5_000), killGraceMs: 200,
    spawnImpl: (...args) => cleanup.track(spawn(...args), 'product quota spawn') });
  const manager = new AgentManager(agents, { dataDir: data, quotaStore, acpQuotas: { kiro: kiroQuota },
    spawn: (...args) => cleanup.track(spawn(...args), 'product ACP spawn'),
    scopedTokens: new ScopedTokenRegistry(), logbook: { append() {} } });
  const ledger = createKiroCreditLedger({ directory: data });
  manager.on('done', ({ agent }) => { ledger.take(agent, manager.instances.get(agent)?.runner); });
  const rt = manager.runtime('kiro');
  t.after(async () => {
    await cleanup.wait(() => rt.destroy());
    fs.rmSync(root, { recursive: true, force: true });
  });

  const quotaLanded = new Promise(resolve => rt.once('quota', resolve));
  const first = await rt.send('one');
  assert.equal(first.text, 'one');
  await quotaLanded;
  const credits = JSON.parse(fs.readFileSync(path.join(data, 'kiro-credits.json'), 'utf8'));
  assert.deepEqual(credits.days.at(-1).windows.kiro, { credits: 3, turns: 1 },
    'the two credit items land once; the token item is not a credit');

  const status = manager.status().kiro;
  assert.equal(status.quota.provider, 'kiro');
  assert.equal(status.quota.billing, 'subscription');
  assert.equal(status.quota.windows.length, 1);
  assert.equal(status.quota.windows[0].usedPercent, 24, 'used 12 of 50');
  assert.equal(status.quota.windows[0].minutes, 43200);

  const v3Starts = () => (fs.existsSync(asked) ? fs.readFileSync(asked, 'utf8').trim().split('\n')
    .filter(Boolean).map(JSON.parse).filter(row => row.pid).length : 0);
  assert.equal(v3Starts(), 1);

  const second = await rt.send('two');
  assert.equal(second.text, 'two');
  await new Promise(resolve => setTimeout(resolve, 600));
  assert.equal(v3Starts(), 1, 'inside the interval the second turn asks nothing new');
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(data, 'kiro-credits.json'), 'utf8'))
    .days.at(-1).windows.kiro, { credits: 6, turns: 2 });

  for (let i = 0; i < 10; i++) manager.status().kiro;
  assert.equal(v3Starts(), 1, 'reading the status asks nothing');
});
