// provider-balance.test.js — one pi probe answers "how much is left" for every
// configured provider: capabilities decide who gets a balance query, answers
// stay cached until their expiresAt, concurrent callers share the one probe,
// and keys / stderr text never leave the pi process. The child process is
// fake; everything between spawn and the shaped result is the real service.

const test = require('node:test');
const assert = require('node:assert');
const { createFakeProcess, piRpc } = require('./fixtures/pi-fixture');
const { ProviderBalance, usageExtensionBeside } = require('../src/lib/provider-balance');

const APP_LAUNCH = {
  executable: '/fake/electron',
  cli: '/fake/cli.js',
  authDir: '/fake/agent',
  appContext: true,
};

function cap(providerId, measurements = []) {
  return { status: 'ready', providerId, supported: true, measurements, supportsRefresh: true };
}
function found(providerId, value = '3.19') {
  return {
    status: 'ready', providerId, source: 'refresh', expiresAt: Date.now() + 300_000,
    report: {
      providerId, providerName: providerId, capturedAt: Date.now(), source: 'deepseek-balance',
      semantics: { kind: 'api-key', label: `${providerId} API balance` },
      buckets: [],
      metrics: [{ id: 'total', label: 'Total balance', value, unit: 'currency', currency: 'CNY' }],
    },
  };
}
function denied(providerId, reason = 'auth-unavailable') {
  return { status: 'unavailable', providerId, reason, message: 'SHOULD-NOT-LEAK:sk-test' };
}

function fakeProcess() {
  const proc = createFakeProcess({ input: 'json' });
  proc.notify = payload => proc.say(piRpc.extensionUiRequest({
    method: 'notify', message: `mousecrew-balance:${JSON.stringify(payload)}`,
  }));
  proc.stray = (line) => proc.stdout.write(`${line}\n`);
  return proc;
}

// answers: Map(providerId → caps result); queries: Map(providerId → query result).
function makeService(t, { providers, answers = {}, queries = {}, onQuery, onCapabilities, launch = APP_LAUNCH, over = {} } = {}) {
  const spawns = [];
  const capsAsked = [];
  const spawnImpl = () => {
    const proc = fakeProcess();
    spawns.push(proc);
    proc.on('stdin-message', (message) => {
      if (message.type === 'get_state') {
        proc.say({ type: 'response', command: 'get_state', success: true, id: message.id, data: {} });
        return;
      }
      if (message.type !== 'prompt') return;
      const ids = message.message.replace(/^\/mousecrew-balance-\S+\s*/, '').split(' ').filter(Boolean);
      if (message.message.startsWith('/mousecrew-balance-capabilities')) {
        capsAsked.push(...ids);
        if (onCapabilities && onCapabilities(ids, proc) === false) return;
        proc.notify({ kind: 'capabilities', results: ids.map(id => answers[id] ?? cap(id)) });
      } else {
        if (onQuery && onQuery(ids, proc) === false) return;
        proc.notify({ kind: 'query', results: ids.map((id) => {
          const result = queries[id];
          return (typeof result === 'function' ? result() : result) ?? found(id);
        }) });
      }
    });
    return proc;
  };
  const service = new ProviderBalance({
    packageSource: { locate: () => launch },
    listProviders: async () => ({ providers: providers || [] }),
    usageExtension: () => '/fake/node_modules/@narumitw/pi-usage/dist/index.ts',
    spawnImpl,
    ...over,
  });
  return { service, spawns, capsAsked };
}

const login = (id, name, credential = 'key') => ({ id, name: name || id, loggedIn: true, credential });

test('who gets queried: only configured providers advertising balance', async () => {
  const queried = [];
  const { service, spawns } = makeService(null, {
    providers: [login('deepseek', 'DeepSeek'), login('anthropic', 'Anthropic'), { id: 'moonshotai', name: 'Moonshot', loggedIn: false }],
    answers: { deepseek: cap('deepseek', ['balance']), anthropic: cap('anthropic', ['quota']) },
    queries: { deepseek: found('deepseek') },
    onQuery: ids => queried.push(...ids),
  });
  const answer = await service.balances();
  assert.strictEqual(spawns.length, 1);
  assert.deepStrictEqual(queried, ['deepseek'], 'quota-only provider must not get a balance query');
  const rows = Object.fromEntries(answer.providers.map(row => [row.providerId, row]));
  assert.strictEqual(rows.deepseek.status, 'found');
  assert.strictEqual(rows.deepseek.metrics[0].value, '3.19');
  assert.strictEqual(rows.deepseek.metrics[0].currency, 'CNY');
  assert.ok(Number.isFinite(rows.deepseek.capturedAt) && Number.isFinite(rows.deepseek.expiresAt));
  assert.strictEqual(rows.anthropic.status, 'unsupported');
  assert.strictEqual(rows.moonshotai.status, 'not-configured');
});

test('billing gates the probe: subscriptions never reach pi-usage', async () => {
  const queried = [];
  const { service, spawns, capsAsked } = makeService(null, {
    providers: [
      login('kimi-coding', 'Kimi Coding'),               // subscription-backed even on an API key
      login('openai-codex', 'Codex (legacy)', 'oauth'),  // oauth subscription mark
      login('openai', 'OpenAI', 'oauth'),                // ChatGPT account login — subscription
      login('deepseek', 'DeepSeek'),                     // metered, gets probed
    ],
    answers: { deepseek: cap('deepseek', ['balance']) },
    queries: { deepseek: found('deepseek') },
    onQuery: ids => queried.push(...ids),
  });
  const answer = await service.balances();
  assert.strictEqual(spawns.length, 1);
  assert.deepStrictEqual(capsAsked, ['deepseek'], 'subscriptions never reach the capabilities exchange');
  assert.deepStrictEqual(queried, ['deepseek']);
  const rows = Object.fromEntries(answer.providers.map(row => [row.providerId, row]));
  assert.strictEqual(rows['kimi-coding'].status, 'subscription');
  assert.strictEqual(rows['openai-codex'].status, 'subscription');
  assert.strictEqual(rows.openai.status, 'subscription');
  assert.deepStrictEqual(Object.keys(rows['kimi-coding']).sort(), ['name', 'providerId', 'status'],
    'a subscription row must not masquerade as unsupported or unavailable');
  assert.strictEqual(rows.deepseek.status, 'found');
});

test('an unreadable credential follows classifyPiBilling instead of a local guess', async () => {
  // vendor-x is in none of the subscription sets, so the merged classifier
  // calls it metered even with a null credential — it is probed like any
  // other metered provider (pi-usage does not know it → unsupported)
  const queried = [];
  const { service, capsAsked } = makeService(null, {
    providers: [login('vendor-x', 'Vendor X', null), login('deepseek', 'DeepSeek')],
    answers: { deepseek: cap('deepseek', ['balance']) },
    queries: { deepseek: found('deepseek') },
    onQuery: ids => queried.push(...ids),
  });
  let answer = await service.balances();
  assert.deepStrictEqual([...capsAsked].sort(), ['deepseek', 'vendor-x'],
    'a null credential is handed to classifyPiBilling untouched — its metered verdict stands');
  const first = Object.fromEntries(answer.providers.map(row => [row.providerId, row]));
  assert.strictEqual(first['vendor-x'].status, 'unsupported');
  assert.strictEqual(first.deepseek.status, 'found');
  assert.deepStrictEqual(queried, ['deepseek']);
  // openai judges differently by login method; with the credential unreadable
  // the classifier answers unknown → left unqueried, never guessed
  const { service: unknownService, capsAsked: noneAsked, spawns } = makeService(null, {
    providers: [login('openai', 'OpenAI', null)],
  });
  answer = await unknownService.balances();
  assert.strictEqual(spawns.length, 0);
  assert.deepStrictEqual(noneAsked, []);
  assert.strictEqual(answer.providers[0].status, 'unavailable');
  assert.strictEqual(answer.providers[0].reason, 'billing-unknown');
});

test('an unavailable answer maps to the unavailable row with only its reason code', async () => {
  const { service } = makeService(null, {
    providers: [login('deepseek'), login('openrouter')],
    answers: { deepseek: cap('deepseek', ['balance']), openrouter: cap('openrouter', ['balance']) },
    queries: { deepseek: denied('deepseek', 'query-failed'), openrouter: denied('openrouter', 'auth-unavailable') },
  });
  const answer = await service.balances();
  const rows = Object.fromEntries(answer.providers.map(row => [row.providerId, row]));
  assert.strictEqual(rows.deepseek.status, 'unavailable');
  assert.strictEqual(rows.deepseek.reason, 'query-failed');
  assert.strictEqual(rows.openrouter.reason, 'auth-unavailable');
  assert.deepStrictEqual(Object.keys(rows.deepseek).sort(), ['name', 'providerId', 'reason', 'status']);
});

test('found rows keep every reported metric verbatim, one entry each', async () => {
  const multi = found('deepseek');
  multi.report.metrics = [
    { id: 'cny-total', label: 'Total balance', value: '3.19', unit: 'currency', currency: 'CNY' },
    { id: 'cny-granted', label: 'Granted balance', value: '0.00', unit: 'currency', currency: 'CNY' },
    { id: 'usd-total', label: 'Total balance', value: '1.50', unit: 'currency', currency: 'USD' },
  ];
  const { service } = makeService(null, {
    providers: [login('deepseek')],
    answers: { deepseek: cap('deepseek', ['balance']) },
    queries: { deepseek: multi },
  });
  const answer = await service.balances();
  const row = answer.providers[0];
  assert.strictEqual(row.metrics.length, 3);
  assert.strictEqual(row.metrics[2].currency, 'USD');
  assert.strictEqual(row.semanticsLabel, 'deepseek API balance');
});

test('cached rows serve until expiresAt: N calls within freshness spawn pi once', async () => {
  let fresh = Date.now();
  const expiresAt = fresh + 60_000;
  const queried = [];
  const spawnImpl = () => {
    const proc = fakeProcess();
    proc.on('stdin-message', (message) => {
      if (message.type === 'get_state') {
        proc.say({ type: 'response', command: 'get_state', success: true, data: {} });
        return;
      }
      if (message.type !== 'prompt') return;
      if (message.message.startsWith('/mousecrew-balance-capabilities')) {
        proc.notify({ kind: 'capabilities', results: [cap('deepseek', ['balance'])] });
      } else {
        queried.push('deepseek');
        const result = found('deepseek');
        result.expiresAt = expiresAt;
        proc.notify({ kind: 'query', results: [result] });
      }
    });
    return proc;
  };
  const service = new ProviderBalance({
    packageSource: { locate: () => APP_LAUNCH },
    listProviders: async () => ({ providers: [login('deepseek')] }),
    usageExtension: () => '/fake/pi-usage/dist/index.ts',
    spawnImpl,
    now: () => fresh,
  });
  let spawns = 0;
  const counted = service.spawn;
  service.spawn = (...args) => { spawns++; return counted(...args); };
  for (let i = 0; i < 5; i++) await service.balances();
  assert.strictEqual(spawns, 1, 'fresh cached row must not re-probe');
  fresh = expiresAt + 1;
  await service.balances();
  assert.strictEqual(spawns, 2, 'an expired row re-probes');
});

test('fresh probes every metered provider even while every cached row is fresh', async () => {
  const queried = [];
  let capturedAt = 0;
  const result = (id) => () => {
    const answer = found(id);
    answer.report.capturedAt = ++capturedAt;
    return answer;
  };
  const { service, spawns } = makeService(null, {
    providers: [login('deepseek'), login('openrouter')],
    answers: { deepseek: cap('deepseek', ['balance']), openrouter: cap('openrouter', ['balance']) },
    queries: { deepseek: result('deepseek'), openrouter: result('openrouter') },
    onQuery: ids => queried.push([...ids]),
  });
  const cached = await service.balances();
  const refreshed = await service.balances({ fresh: true });
  assert.strictEqual(spawns.length, 2);
  assert.deepStrictEqual(queried, [
    ['deepseek', 'openrouter'],
    ['deepseek', 'openrouter'],
  ], 'fresh bypasses every metered cache entry, not only expired ones');
  assert.ok(refreshed.providers[0].capturedAt > cached.providers[0].capturedAt);
});

test('fresh waits for a probe that already existed, then starts one new probe', async () => {
  let firstProc;
  let releaseFirstStarted;
  const firstStarted = new Promise(resolve => { releaseFirstStarted = resolve; });
  let queryCount = 0;
  const { service, spawns } = makeService(null, {
    providers: [login('deepseek')],
    answers: { deepseek: cap('deepseek', ['balance']) },
    queries: { deepseek: () => {
      const answer = found('deepseek');
      answer.report.capturedAt = 2;
      return answer;
    } },
    onQuery: (ids, proc) => {
      queryCount++;
      if (queryCount !== 1) return undefined;
      firstProc = proc;
      releaseFirstStarted();
      return false;
    },
  });
  const first = service.balances();
  await firstStarted;
  const refresh = service.balances({ fresh: true });
  await new Promise(resolve => setImmediate(resolve));
  assert.strictEqual(spawns.length, 1, 'fresh must not overlap the older probe');
  const old = found('deepseek');
  old.report.capturedAt = 1;
  firstProc.notify({ kind: 'query', results: [old] });
  await first;
  const answer = await refresh;
  assert.strictEqual(spawns.length, 2, 'the older result does not satisfy a later fresh request');
  assert.strictEqual(answer.providers[0].capturedAt, 2);
});

test('a fresh call shares a fresh probe that starts after the call began', async () => {
  let proc;
  let releaseStarted;
  const started = new Promise(resolve => { releaseStarted = resolve; });
  const { service, spawns } = makeService(null, {
    providers: [login('deepseek')],
    answers: { deepseek: cap('deepseek', ['balance']) },
    onQuery: (ids, child) => {
      proc = child;
      releaseStarted();
      return false;
    },
  });
  const first = service.balances({ fresh: true });
  const second = service.balances({ fresh: true });
  await started;
  await new Promise(resolve => setImmediate(resolve));
  assert.strictEqual(spawns.length, 1);
  proc.notify({ kind: 'query', results: [found('deepseek')] });
  const answers = await Promise.all([first, second]);
  assert.strictEqual(spawns.length, 1, 'the later fresh probe satisfies both callers');
  assert.ok(answers.every(answer => answer.providers[0].status === 'found'));
});

test('three simultaneous fresh callers start one probe', async () => {
  const { service, spawns } = makeService(null, {
    providers: [login('deepseek')],
    answers: { deepseek: cap('deepseek', ['balance']) },
  });
  const answers = await Promise.all([
    service.balances({ fresh: true }),
    service.balances({ fresh: true }),
    service.balances({ fresh: true }),
  ]);
  assert.strictEqual(spawns.length, 1);
  assert.ok(answers.every(answer => answer.providers[0].status === 'found'));
});

test('ordinary reads return a fresh cached row without waiting for an in-flight fresh probe', async () => {
  let secondProc;
  let releaseSecondStarted;
  const secondStarted = new Promise(resolve => { releaseSecondStarted = resolve; });
  let queryCount = 0;
  const { service, spawns } = makeService(null, {
    providers: [login('deepseek')],
    answers: { deepseek: cap('deepseek', ['balance']) },
    queries: { deepseek: () => {
      const answer = found('deepseek');
      answer.report.capturedAt = 1;
      return answer;
    } },
    onQuery: (ids, proc) => {
      queryCount++;
      if (queryCount !== 2) return undefined;
      secondProc = proc;
      releaseSecondStarted();
      return false;
    },
  });
  const cached = await service.balances();
  const refresh = service.balances({ fresh: true });
  await secondStarted;
  const ordinary = await Promise.race([
    service.balances(),
    new Promise(resolve => setImmediate(() => resolve(null))),
  ]);
  assert.ok(ordinary, 'ordinary cache read must resolve while fresh is still pending');
  assert.strictEqual(ordinary.providers[0].capturedAt, cached.providers[0].capturedAt);
  assert.strictEqual(spawns.length, 2);
  const newer = found('deepseek');
  newer.report.capturedAt = 2;
  secondProc.notify({ kind: 'query', results: [newer] });
  assert.strictEqual((await refresh).providers[0].capturedAt, 2);
});

test('fresh never probes subscription, unconfigured, or unknown-billing providers', async () => {
  const { service, spawns, capsAsked } = makeService(null, {
    providers: [
      login('kimi-coding', 'Kimi'),
      { id: 'deepseek', name: 'DeepSeek', loggedIn: false },
      login('openai', 'OpenAI', null),
    ],
  });
  const answer = await service.balances({ fresh: true });
  assert.strictEqual(spawns.length, 0);
  assert.deepStrictEqual(capsAsked, []);
  assert.deepStrictEqual(answer.providers.map(row => row.status), [
    'subscription',
    'not-configured',
    'unavailable',
  ]);
});

test('a failed fresh probe replaces an older found row with the short-lived failure', async () => {
  const results = [found('deepseek'), denied('deepseek', 'query-failed')];
  results[0].report.capturedAt = 1;
  const { service, spawns } = makeService(null, {
    providers: [login('deepseek')],
    answers: { deepseek: cap('deepseek', ['balance']) },
    queries: { deepseek: () => results.shift() },
  });
  assert.strictEqual((await service.balances()).providers[0].status, 'found');
  const refreshed = await service.balances({ fresh: true });
  assert.strictEqual(spawns.length, 2);
  assert.deepStrictEqual(refreshed.providers[0], {
    providerId: 'deepseek',
    name: 'deepseek',
    status: 'unavailable',
    reason: 'query-failed',
  });
});

test('three concurrent callers share one probe', async () => {
  const { service, spawns } = makeService(null, {
    providers: [login('deepseek'), login('openrouter')],
    answers: { deepseek: cap('deepseek', ['balance']), openrouter: cap('openrouter', []) },
    queries: { deepseek: found('deepseek') },
  });
  const [a, b, c] = await Promise.all([service.balances(), service.balances(), service.balances()]);
  assert.strictEqual(spawns.length, 1, 'concurrent calls must share the one probe');
  for (const answer of [a, b, c]) {
    assert.strictEqual(answer.providers.find(row => row.providerId === 'deepseek').status, 'found');
  }
});

test('the fake key rides stderr and a stray report field and never reaches the answer or the log', async () => {
  const KEY = 'key-343-fake-only-this-test';
  const logs = [];
  const { service, spawns } = makeService(null, {
    providers: [login('deepseek')],
    answers: { deepseek: cap('deepseek', ['balance']) },
    queries: { deepseek: { ...denied('deepseek', 'auth-unavailable'), report: { metrics: [], leaked: KEY }, notes: [KEY] } },
    over: { logbook: { append: (row) => logs.push(row) } },
  });
  const original = service.spawn;
  service.spawn = (...args) => {
    const proc = original(...args);
    proc.stderr.write(`deepseek error: rejected ${KEY}\n`);
    return proc;
  };
  const answer = await service.balances();
  assert.strictEqual(spawns.length, 1);
  const seen = [JSON.stringify(answer), JSON.stringify(logs)].join('\n');
  assert.ok(!seen.includes(KEY), 'answer and logs must not carry the key');
  assert.ok(!seen.includes('deepseek error'), 'stderr text never crosses the boundary');
});

test('pi missing or pi-usage uninstalled still answers 200-shaped rows, all unavailable', async () => {
  for (const launch of [null, APP_LAUNCH]) {
    const { service, spawns } = makeService(null, {
      providers: [login('deepseek'), login('anthropic')],
      launch,
      over: launch === null ? {} : { usageExtension: () => null },
    });
    const answer = await service.balances();
    assert.strictEqual(spawns.length, 0);
    for (const row of answer.providers) assert.strictEqual(row.status, 'unavailable');
  }
});

test('pi-usage not beside the pi that launches marks providers unavailable without spawning', async () => {
  // the pi that launches lives at /nonexistent — nothing to resolve beside it
  assert.strictEqual(usageExtensionBeside({ entry: '/nonexistent/pi/dist/index.js' }), null);
  const spawns = [];
  const service = new ProviderBalance({
    packageSource: { locate: () => ({ entry: '/nonexistent/pi/dist/index.js', command: '/nonexistent/pi', appContext: false }) },
    listProviders: async () => ({ providers: [login('deepseek')] }),
    spawnImpl: (...args) => { spawns.push(args); return fakeProcess(); },
  });
  const answer = await service.balances();
  assert.strictEqual(spawns.length, 0, 'a pi without pi-usage beside it must not be spawned at all');
  assert.strictEqual(answer.providers[0].status, 'unavailable');
  assert.strictEqual(answer.providers[0].reason, 'pi-usage-unavailable');
});

test('a dead probe marks every configured provider unavailable, not crashed', async () => {
  const spawnImpl = () => {
    const proc = fakeProcess();
    proc.on('stdin-message', () => proc.emit('close', 2, null));
    return proc;
  };
  const service = new ProviderBalance({
    packageSource: { locate: () => APP_LAUNCH },
    listProviders: async () => ({ providers: [login('deepseek'), login('openrouter')] }),
    usageExtension: () => '/fake/pi-usage/dist/index.ts',
    spawnImpl,
  });
  const answer = await service.balances();
  for (const row of answer.providers) assert.strictEqual(row.status, 'unavailable');
});

test('a hung probe hits the deadline, gets killed, and rows answer unavailable', async () => {
  const proc = fakeProcess();
  const service = new ProviderBalance({
    packageSource: { locate: () => APP_LAUNCH },
    listProviders: async () => ({ providers: [login('deepseek')] }),
    usageExtension: () => '/fake/pi-usage/dist/index.ts',
    spawnImpl: () => proc,
    deadlineMs: 30,
  });
  const answer = await service.balances();
  assert.strictEqual(answer.providers[0].status, 'unavailable');
  assert.strictEqual(answer.providers[0].reason, 'timeout');
  assert.ok(proc.killed, 'the hung process must be reaped');
});

test('a no-service offer answers unavailable, not unsupported — the adapter shape carries providerId', async () => {
  const queried = [];
  const { service, spawns } = makeService(null, {
    providers: [login('deepseek')],
    // kit/pi/balanceProbe.js returns {providerId, status:'no-service'} when
    // no usage service offers on the channel — this exact shape must not
    // pass for a confirmed unsupported
    answers: { deepseek: { providerId: 'deepseek', status: 'no-service' } },
    queries: { deepseek: found('deepseek') },
    onQuery: ids => queried.push(...ids),
  });
  const answer = await service.balances();
  assert.strictEqual(answer.providers[0].status, 'unavailable');
  assert.strictEqual(answer.providers[0].reason, 'service-missing');
  assert.strictEqual(spawns.length, 1);
  assert.deepStrictEqual(queried, [], 'a transient capabilities failure never issues a query');
});

test('capabilities answers split into definitive unsupported and transient unavailable', async () => {
  const { service } = makeService(null, {
    providers: [login('openrouter'), login('deepseek'), login('minimax'), login('zai')],
    answers: {
      // the service answered: this provider exists but has no balance
      openrouter: cap('openrouter', []),
      // no usage service offered — adapter reports no-service
      deepseek: { providerId: 'deepseek', status: 'no-service' },
      // capabilities itself reported unavailable
      minimax: { providerId: 'minimax', status: 'unavailable', reason: 'timeout' },
      // malformed result
      zai: { providerId: 'zai', status: 'weird-upstream-state' },
    },
  });
  const answer = await service.balances();
  const rows = Object.fromEntries(answer.providers.map(row => [row.providerId, row]));
  assert.strictEqual(rows.openrouter.status, 'unsupported', 'a ready answer without balance is definitive');
  assert.strictEqual(rows.deepseek.status, 'unavailable');
  assert.strictEqual(rows.deepseek.reason, 'service-missing');
  assert.strictEqual(rows.minimax.status, 'unavailable');
  assert.strictEqual(rows.minimax.reason, 'timeout');
  assert.strictEqual(rows.zai.status, 'unavailable');
});

test('one provider expiring re-probes only itself, never a still-fresh one', async () => {
  const start = Date.now();
  let now = start;
  const freshExpiry = start + 300_000;
  const shortExpiry = start + 60_000;
  const queried = [];
  const { service, spawns } = makeService(null, {
    providers: [login('deepseek'), login('openrouter')],
    answers: { deepseek: cap('deepseek', ['balance']), openrouter: cap('openrouter', ['balance']) },
    queries: {
      deepseek: { ...found('deepseek'), expiresAt: freshExpiry },
      openrouter: { status: 'unavailable', providerId: 'openrouter', reason: 'query-failed' },
    },
    onQuery: ids => queried.push([...ids]),
    over: { now: () => now },
  });
  await service.balances();
  assert.strictEqual(spawns.length, 1);
  assert.deepStrictEqual(queried, [['deepseek', 'openrouter']]);
  // openrouter's short-lived failure expires while deepseek still has four
  // minutes of freshness left — the re-probe must name only openrouter
  now = start + 61_000;
  const answer = await service.balances();
  assert.strictEqual(spawns.length, 2);
  assert.deepStrictEqual(queried, [['deepseek', 'openrouter'], ['openrouter']],
    'a still-fresh provider must not be re-queried');
  const rows = Object.fromEntries(answer.providers.map(row => [row.providerId, row]));
  assert.strictEqual(rows.deepseek.status, 'found');
  assert.strictEqual(rows.openrouter.status, 'unavailable');
});

test('standalone launch uses the pi command and keeps the backend\'s agent dir', async t => {
  const inherited = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = '/backend/pi-agent-dir';
  t.after(() => {
    if (inherited === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = inherited;
  });
  const spawnArgs = [];
  const { service } = makeService(null, {
    providers: [login('deepseek')],
    launch: { entry: '/pkg/dist/index.js', command: '/usr/local/bin/pi', version: '1.4.0', appContext: false },
  });
  const original = service.spawn;
  service.spawn = (command, args, options) => { spawnArgs.push({ command, args, env: options.env }); return original(command, args, options); };
  await service.balances();
  assert.strictEqual(spawnArgs[0].command, '/usr/local/bin/pi');
  // whatever PI_CODING_AGENT_DIR the backend itself runs under is the same
  // login dir PiLogin.listProviders() reads — the probe must see the same one
  assert.strictEqual(spawnArgs[0].env.PI_CODING_AGENT_DIR, process.env.PI_CODING_AGENT_DIR);
  // ELECTRON_RUN_AS_NODE leaking from an Electron-hosted backend would
  // silently downgrade the standalone pi binary into bare node
  assert.ok(!('ELECTRON_RUN_AS_NODE' in spawnArgs[0].env));
});
