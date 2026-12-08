const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const { setTimeout: delay } = require('node:timers/promises');
const { spawnSync } = require('node:child_process');
const express = require('express');
const { CodexQuota } = require('../src/lib/codex-quota');
const QuotaStore = require('../src/lib/QuotaStore');
const { quotaProfileFor } = require('../src/lib/runners');
const { createQuotaRouter } = require('../src/routes/quota');
const { createRequireToken, ScopedTokenRegistry } = require('../src/lib/require-token');
const { createWindowsCommand, assertWindowsCommandExited, normalCommandTimeoutMs } = require('./windows-fake-command');

const windows = [{ minutes: 300, usedPercent: 0, resetsAt: '2026-12-01T00:00:00.000Z' }];
const params = { creditId: 'fake-credit-1', idempotencyKey: 'fixture-uuid-1234' };

async function harness(t, options = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'reset-credit-'));
  const control = path.join(root, 'control.json');
  const log = path.join(root, 'requests.jsonl');
  const sourceScript = `#!${process.execPath}
const fs = require('node:fs');
const readline = require('node:readline');
const control = ${JSON.stringify(control)}, log = ${JSON.stringify(log)};
fs.appendFileSync(log, JSON.stringify({ pid: ${process.platform === 'win32' ? 'process.ppid' : 'process.pid'}, args: process.argv.slice(2) }) + '\\n');
process.on('SIGTERM', () => { if (JSON.parse(fs.readFileSync(control)).mode !== 'timeout') process.exit(0); });
readline.createInterface({ input: process.stdin }).on('line', line => {
  const message = JSON.parse(line), spec = JSON.parse(fs.readFileSync(control));
  fs.appendFileSync(log, JSON.stringify({ message }) + '\\n');
  const reply = value => process.stdout.write(JSON.stringify({ id: message.id, ...value }) + '\\n');
  if (message.method === 'initialize') return reply({ result: {} });
  if (message.method === 'account/rateLimitResetCredit/consume') {
    if (spec.mode === 'timeout') return;
    if (spec.mode === 'exit') return process.exit(1);
    if (spec.mode === 'malformed') return process.stdout.write('not json\\n');
    if (spec.mode === 'rejected') return reply({ error: { message: 'private-error-' + message.params.creditId } });
    return setTimeout(() => reply({ result: { outcome: spec.outcome || 'reset' } }), spec.consumeDelay || 0);
  }
  if (message.method === 'account/rateLimits/read') {
    if (spec.mode === 'reread-error') return reply({ error: { message: 'private-read-error' } });
    if (spec.mode === 'reread-exit') return process.exit(1);
    if (spec.mode === 'reread-malformed') return process.stdout.write('not json\\n');
    if (spec.mode === 'reread-timeout') return;
    return setTimeout(() => reply({ result: {
      rateLimits: { primary: { windowDurationMins: 300, usedPercent: 0, resetsAt: 1796083200 } },
      rateLimitResetCredits: { availableCount: spec.count ?? 1,
        credits: [{ id: 'fake-credit-remaining', status: 'available', expiresAt: 1796083200, title: ' Full reset ' }] }
    } }), spec.readDelay || 0);
  }
});
setInterval(() => {}, 1000);
`;
  let executable;
  if (process.platform === 'win32') {
    executable = createWindowsCommand(root, 'codex', sourceScript);
  } else {
    executable = path.join(root, 'codex');
    fs.writeFileSync(executable, sourceScript, { mode: 0o755 });
  }
  fs.writeFileSync(control, JSON.stringify(options.spec || {}));
  const source = new CodexQuota({ locator: options.locator || { locate: async () => executable },
    consumeTimeoutMs: options.timeoutMs || normalCommandTimeoutMs(5000), killGraceMs: 1000 });
  const store = new QuotaStore(root);
  const events = [], logs = [];
  const scopedTokens = new ScopedTokenRegistry();
  const scoped = scopedTokens.create('fixture');
  const gate = createRequireToken({ loadToken: () => 'main-fixture', scopedTokens,
    phoneKeys: { authenticate: token => token === 'phone-fixture' ? { id: 'fixture-phone' } : null, trackConnection() {} } });
  const app = express();
  app.use(express.json());
  app.use((error, req, res, next) => {
    if (error.type === 'entity.parse.failed') return res.status(400).json({ error: 'invalid JSON' });
    next(error);
  });
  app.use(createQuotaRouter({ requireToken: (req, res, next) => { if (gate(req, res)) next(); },
    quotaStore: store, codexQuota: source, manager: {
      status: () => ({ legacy: { transport: 'local', quota: { provider: 'codex', billing: 'subscription' } },
        modern: { transport: 'local', quota: { provider: 'codex', billing: 'subscription' } },
        claude: { transport: 'local', quota: { provider: 'claude', billing: 'subscription' } },
        metered: { transport: 'local', quota: { provider: null, billing: 'metered' } } }),
      emit: (type, event) => { assert.equal(type, 'quota'); events.push(event); },
    }, logbook: { append: row => logs.push(row) } }));
  const server = http.createServer(app);
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(async () => {
    server.closeAllConnections(); await new Promise(resolve => server.close(resolve));
    fs.rmSync(root, { recursive: true, force: true });
  });
  const post = (body = params, token = 'main-fixture', route = '/api/quota/codex/reset-credit', rawBody) => new Promise((resolve, reject) => {
    const request = http.request(`http://127.0.0.1:${server.address().port}${route}`, {
      method: 'POST', headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) },
    }, async response => {
      response.setEncoding('utf8');
      try {
        let text = '';
        for await (const chunk of response) text += chunk;
        resolve({ status: response.statusCode, body: JSON.parse(text) });
      } catch (error) { reject(error); }
    });
    request.on('error', reject);
    request.end(rawBody === undefined ? JSON.stringify(body) : rawBody);
  });
  const rows = () => fs.existsSync(log) ? fs.readFileSync(log, 'utf8').split('\n').slice(0, -1).map(JSON.parse) : [];
  const wait = async (method, offset) => {
    const deadline = Date.now() + normalCommandTimeoutMs(5000);
    while (!rows().slice(offset).some(row => row.message?.method === method)) {
      if (Date.now() > deadline) throw new Error(`fake codex did not reach ${method}`);
      await delay(10);
    }
  };
  return { root, executable, source, store, events, logs, scoped, post, rows, wait,
    configure: spec => fs.writeFileSync(control, JSON.stringify(spec)) };
}

test('reset outcomes preserve exact params, reread in the same fake codex and publish cards', async t => {
  const h = await harness(t);
  for (const outcome of ['reset', 'nothingToReset', 'noCredit', 'alreadyRedeemed']) {
    h.configure({ outcome });
    const answer = await h.post();
    assert.equal(answer.status, 200);
    assert.equal(answer.body.outcome, outcome);
    assert.equal(answer.body.quota.resetCredits.availableCount, 1);
    assert.equal(answer.body.quota.billing, 'subscription');
    assert.deepEqual(answer.body.quota.windows, windows);
    assert.deepEqual(h.events.slice(-2), [{ agent: 'legacy', ...answer.body.quota }, { agent: 'modern', ...answer.body.quota }]);
    assert.equal(h.store.forWindow(quotaProfileFor({ runner: 'pi', pi: { provider: 'openai-codex' } })).resetCredits.cards[0].id, 'fake-credit-remaining');
  }
  const rows = h.rows();
  assert.equal(rows.filter(row => row.pid).length, 4);
  for (const row of rows.filter(row => row.pid)) {
    assert.deepEqual(row.args, ['-s', 'read-only', '-a', 'never', 'app-server']);
    assert.throws(() => process.kill(row.pid, 0), { code: 'ESRCH' });
    await assertWindowsCommandExited(h.executable, row.pid);
  }
  const messages = rows.filter(row => row.message).map(row => row.message);
  assert.deepEqual(messages.filter(message => message.method.endsWith('/consume')).map(message => message.params), Array(4).fill(params));
  for (let i = 0; i < messages.length; i += 4) {
    assert.deepEqual(messages.slice(i, i + 4).map(message => message.method),
      ['initialize', 'initialized', 'account/rateLimitResetCredit/consume', 'account/rateLimits/read']);
  }
  assert.equal(fs.readFileSync(h.store.file, 'utf8').includes('resetCredits'), false);
});

test('reset request validation and token gates never launch a codex process', async t => {
  const h = await harness(t);
  for (const body of [null, 42, 'x']) {
    assert.deepEqual(await h.post(body), { status: 400, body: { error: 'invalid JSON' } });
  }
  assert.deepEqual(await h.post(params, 'main-fixture', '/api/quota/codex/reset-credit', '{broken'),
    { status: 400, body: { error: 'invalid JSON' } });
  for (const body of [[], {}, { ...params, creditId: '' }, { ...params, creditId: 'x'.repeat(201) },
    { ...params, creditId: 1 }, { ...params, idempotencyKey: 'short' },
    { ...params, idempotencyKey: 'x'.repeat(101) }, { ...params, idempotencyKey: 'bad_key_123' },
    { ...params, idempotencyKey: 'bad key 123' }]) {
    assert.deepEqual(await h.post(body), { status: 400, body: { error: 'Invalid reset request', code: 'invalid_request' } });
  }
  assert.equal((await h.post(params, null)).status, 401);
  assert.equal((await h.post(params, h.scoped)).status, 403);
  assert.equal((await h.post(params, 'phone-fixture')).status, 403);
  assert.equal((await h.post(params, 'phone-fixture', '/API/Quota/codex/reset-credit/')).status, 403);
  assert.equal(h.rows().length, 0);
});

test('reset single-flight begins before locating and releases on missing executable', async t => {
  let resolveLocate;
  const h = await harness(t, { locator: { locate: () => new Promise(resolve => { resolveLocate = resolve; }) } });
  const first = h.post();
  while (!resolveLocate) await new Promise(resolve => setImmediate(resolve));
  const second = await h.post();
  assert.equal(second.status, 409); assert.equal(second.body.code, 'reset_in_progress');
  assert.equal(h.rows().length, 0);
  assert.equal((await h.post({})).status, 400);
  assert.equal((await h.post(params, 'phone-fixture')).status, 403);
  assert.equal((await h.post(params, h.scoped)).status, 403);
  assert.equal((await h.post(params, null)).status, 401);
  resolveLocate(null);
  assert.equal((await first).body.code, 'codex_not_installed');
  h.source.locator = { locate: async () => null };
  assert.equal((await h.post()).status, 503);
});

test('reset timeout while locating launches nothing and releases the gate', async t => {
  const h = await harness(t, { timeoutMs: 50, locator: { locate: () => new Promise(() => {}) } });
  assert.equal((await h.post()).body.code, 'codex_timeout');
  assert.equal(h.rows().length, 0);
  h.source.locator = { locate: async () => null };
  assert.equal((await h.post()).status, 503);
});

for (const [phase, spec, method] of [
  ['outcome', { consumeDelay: 200 }, 'account/rateLimitResetCredit/consume'],
  ['reread', { readDelay: 200 }, 'account/rateLimits/read'],
]) {
  test(`reset single-flight blocks a second process during ${phase} and admits the next request`, async t => {
    const h = await harness(t, { spec });
    const first = h.post(); await h.wait(method, 0);
    assert.equal((await h.post()).body.code, 'reset_in_progress');
    assert.equal(h.rows().filter(row => row.pid).length, 1);
    assert.equal((await h.post({})).status, 400);
    assert.equal((await h.post(params, 'phone-fixture')).status, 403);
    assert.equal((await h.post(params, h.scoped)).status, 403);
    assert.equal((await h.post(params, null)).status, 401);
    assert.equal((await first).status, 200);
    h.configure({});
    assert.equal((await h.post()).status, 200);
    assert.equal(h.rows().filter(row => row.pid).length, 2);
  });
}

test('reset errors are classified, sanitized, collect processes and release the gate', async t => {
  const h = await harness(t);
  for (const [mode, status, code] of [
    ['rejected', 502, 'codex_rejected'], ['malformed', 502, 'codex_response_invalid'],
    ['exit', 502, 'codex_response_invalid'], ['timeout', 504, 'codex_timeout'],
  ]) {
    h.configure({ mode });
    const timedOut = mode === 'timeout';
    if (timedOut) t.mock.timers.enable({ apis: ['setTimeout'] });
    const offset = h.rows().length;
    const pending = h.post();
    if (timedOut) {
      await h.wait('account/rateLimitResetCredit/consume', offset);
      t.mock.timers.tick(h.source.consumeTimeoutMs);
      t.mock.timers.tick(h.source.killGraceMs);
    }
    const answer = await pending;
    if (timedOut) t.mock.timers.reset();
    assert.equal(answer.status, status); assert.equal(answer.body.code, code);
    assert.equal(JSON.stringify(answer).includes(params.creditId), false);
    assert.equal(JSON.stringify(h.logs).includes('private-error'), false);
    const pid = h.rows().filter(row => row.pid).at(-1).pid;
    assert.throws(() => process.kill(pid, 0), { code: 'ESRCH' });
    await assertWindowsCommandExited(h.executable, pid);
  }
  h.configure({ outcome: 'unrecognized' });
  const invalid = await h.post();
  assert.equal(invalid.status, 502); assert.equal(invalid.body.code, 'codex_response_invalid');
  h.configure({}); assert.equal((await h.post()).status, 200);
});

test('reset outcome survives a failed or timed-out reread with null quota', async t => {
  const h = await harness(t);
  for (const mode of ['reread-error', 'reread-timeout', 'reread-exit', 'reread-malformed']) {
    h.configure({ mode });
    const timedOut = mode === 'reread-timeout';
    if (timedOut) t.mock.timers.enable({ apis: ['setTimeout'] });
    const offset = h.rows().length;
    const pending = h.post();
    if (timedOut) {
      await h.wait('account/rateLimits/read', offset);
      t.mock.timers.tick(h.source.consumeTimeoutMs);
      t.mock.timers.tick(h.source.killGraceMs);
    }
    const answer = await pending;
    if (timedOut) t.mock.timers.reset();
    assert.deepEqual(answer, { status: 200, body: { outcome: 'reset', quota: null } });
    assert.equal(h.events.length, 0);
    const pid = h.rows().filter(row => row.pid).at(-1).pid;
    assert.throws(() => process.kill(pid, 0), { code: 'ESRCH' });
    await assertWindowsCommandExited(h.executable, pid);
  }
});

test('a pre-reset read cannot restore cards from before the reset, including sixty-second cache', async t => {
  const h = await harness(t, { spec: { count: 2, readDelay: 300 } });
  const old = h.source.get();
  await h.wait('account/rateLimits/read', 0);
  h.configure({ count: 1 });
  const answer = await h.post();
  assert.equal(answer.body.quota.resetCredits.availableCount, 1);
  h.store.record(await old);
  assert.equal(h.store.forWindow(quotaProfileFor({ runner: 'pi', pi: { provider: 'openai-codex' } })).resetCredits.availableCount, 1);
  assert.equal((await h.source.get()).resetCredits.availableCount, 1);
  assert.equal(h.rows().filter(row => row.pid).length, 2);
});

test('default Codex consume isolation throws before launch and makes the child exit 1', () => {
  const script = `const { codexQuota } = require('./src/lib/codex-quota');
    codexQuota.locator = { locate: async () => null };
    (async () => { try { await codexQuota.consumeResetCredit(${JSON.stringify(params)}); }
      catch (error) { console.log(error.message); } })();`;
  const child = spawnSync(process.execPath, ['--require', './test/clean-caller-env.js', '-e', script], {
    cwd: path.resolve(__dirname, '..'), encoding: 'utf8', env: { ...process.env, HOME: os.tmpdir() },
  });
  assert.equal(child.status, 1);
  assert.match(child.stdout, /Test isolation: default Codex quota source used/);
  assert.match(child.stderr, /1 attempts blocked before credentials, process launch, or HTTP/);
});
