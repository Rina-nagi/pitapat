const test = require('node:test');
const assert = require('node:assert');
const { KimiQuota } = require('../src/lib/kimi-quota');
const PiRunner = require('../src/lib/runners/pi');
const { normalizeAgent } = require('../src/config');

function quotaRunner(command, env) {
  return new PiRunner(normalizeAgent({
    id: 'quota-test', transport: 'local', runner: 'pi', workDir: '/tmp/quota-test',
    pi: {
      command, env,
      provider: 'kimi-coding', model: 'k3', sessionDir: '/tmp/pi-sessions',
      extensions: [], args: [],
    },
  }));
}

test('Kimi usage becomes quota and is queried at most once per minute', async () => {
  const sentinel = 'test-secret-value';
  let now = 1000;
  let runs = 0;
  let requests = 0;
  const quota = new KimiQuota({
    now: () => now,
    run: (_command, _args, _options, callback) => {
      runs++;
      callback(null, JSON.stringify({ status: 'ready', credentials: sentinel }));
    },
    request: async (_url, options) => {
      requests++;
      assert.equal(options.headers.Authorization, `Bearer ${sentinel}`);
      return {
        ok: true,
        json: async () => ({
          usages: {
            limit_5h: { used_ratio: 0.02, reset_time: '2026-09-24T09:30:00Z' },
            limit_7d: { used_ratio: 0.1186, reset_time: '2026-09-29T09:30:00Z' },
          },
        }),
      };
    },
  });

  const first = await quota.get('pi-custom');
  const cached = await quota.get('pi-custom');
  assert.deepEqual(first, {
    type: 'quota', provider: 'kimi', observedAt: new Date(1000).toISOString(), windows: [
      { minutes: 300, usedPercent: 2, resetsAt: '2026-09-24T09:30:00.000Z' },
      { minutes: 10_080, usedPercent: 11.86, resetsAt: '2026-09-29T09:30:00.000Z' },
    ],
  });
  assert.deepEqual(cached, first);
  assert.equal(runs, 1);
  assert.equal(requests, 1);
  assert.equal(JSON.stringify(first).includes(sentinel), false);

  now += 60_000;
  await quota.get('pi-custom');
  assert.equal(runs, 2);
  assert.equal(requests, 2);
});

test('Kimi credential failures disclose only the child exit code', async () => {
  const sentinel = 'credential-that-must-not-leak';
  const quota = new KimiQuota({
    run: (_command, _args, _options, callback) => {
      const error = new Error(sentinel);
      error.code = 7;
      callback(error, JSON.stringify({ credentials: sentinel }));
    },
  });
  const error = await quota.get('pi').catch((caught) => caught);
  assert.equal(error.message, 'credential unavailable (exit 7)');
  assert.equal(error.message.includes(sentinel), false);
});

test('Kimi credentials use the runner command prefix and environment overrides', async () => {
  const calls = [];
  const quota = new KimiQuota({
    run: (command, args, options, callback) => {
      calls.push({ command, args, options });
      callback(null, JSON.stringify({ status: 'ready', credentials: 'test-secret' }));
    },
    request: async () => ({ ok: true, json: async () => ({ usages: {} }) }),
  });
  await quota.get('/opt/electron', ['/opt/pi/dist/bundle/cli.js'], {
    ELECTRON_RUN_AS_NODE: '1',
  });
  assert.equal(calls[0].command, '/opt/electron');
  assert.deepEqual(calls[0].args, [
    '/opt/pi/dist/bundle/cli.js',
    'auth', 'check', '--provider', 'kimi-coding', '--credentials', '--json',
  ]);
  assert.equal(calls[0].options.env.ELECTRON_RUN_AS_NODE, '1');
  assert.equal(calls[0].options.env.PATH, process.env.PATH);
});

test('Kimi quota caches command, prefix, and environment sources independently', async () => {
  let runs = 0;
  const quota = new KimiQuota({
    now: () => 1000,
    run: (command, args, options, callback) => {
      runs++;
      const source = `${command}|${args[0] || ''}|${options.env && options.env.PI_HOME || ''}`;
      callback(null, JSON.stringify({ status: 'ready', credentials: source }));
    },
    request: async (_url, options) => {
      const source = options.headers.Authorization.split(' ')[1];
      const used = new Map([
        ['pi-a|cli-a|home-a', 0.1],
        ['pi-b|cli-a|home-a', 0.2],
        ['pi-a|cli-b|home-a', 0.3],
        ['pi-a|cli-a|home-b', 0.9],
      ]).get(source);
      return {
        ok: true,
        json: async () => ({
          usages: { limit_5h: { used_ratio: used, reset_time: '2026-09-24T09:30:00Z' } },
        }),
      };
    },
  });
  const read = (command, prefixArgs, env) => quotaRunner([command, ...prefixArgs], env).getQuota({ kimi: quota })
    .then((value) => value.windows[0].usedPercent);

  assert.equal(await read('pi-a', ['cli-a'], { PI_HOME: 'home-a', EXTRA: 'same' }), 10);
  assert.equal(await read('pi-b', ['cli-a'], { EXTRA: 'same', PI_HOME: 'home-a' }), 20);
  assert.equal(await read('pi-a', ['cli-b'], { PI_HOME: 'home-a', EXTRA: 'same' }), 30);
  assert.equal(await read('pi-a', ['cli-a'], { PI_HOME: 'home-b', EXTRA: 'same' }), 90);
  assert.equal(await read('pi-a', ['cli-a'], { EXTRA: 'same', PI_HOME: 'home-a' }), 10);
  assert.equal(runs, 4);
});

test('Kimi quota merges concurrent work only for the same command source', async () => {
  const callbacks = new Map();
  let runs = 0;
  const quota = new KimiQuota({
    run: (command, args, options, callback) => {
      runs++;
      callbacks.set(`${command}|${args[0]}|${options.env.PI_HOME}`, callback);
    },
    request: async (_url, options) => ({
      ok: true,
      json: async () => ({
        usages: {
          limit_5h: {
            used_ratio: new Map([
              ['credential-a', 0.1],
              ['credential-command', 0.2],
              ['credential-prefix', 0.3],
              ['credential-env', 0.9],
            ]).get(options.headers.Authorization.split(' ')[1]),
            reset_time: '2026-09-24T09:30:00Z',
          },
        },
      }),
    }),
  });

  const runnerA = quotaRunner(['pi-a', 'cli'], { PI_HOME: 'home-a' });
  const commandB = quotaRunner(['pi-b', 'cli'], { PI_HOME: 'home-a' });
  const prefixB = quotaRunner(['pi-a', 'other-cli'], { PI_HOME: 'home-a' });
  const envB = quotaRunner(['pi-a', 'cli'], { PI_HOME: 'home-b' });
  const firstA = runnerA.getQuota({ kimi: quota });
  const secondA = runnerA.getQuota({ kimi: quota });
  const commandPromise = commandB.getQuota({ kimi: quota });
  const prefixPromise = prefixB.getQuota({ kimi: quota });
  const envPromise = envB.getQuota({ kimi: quota });
  assert.equal(firstA, secondA);
  assert.equal(new Set([firstA, commandPromise, prefixPromise, envPromise]).size, 4);
  assert.equal(runs, 4);

  callbacks.get('pi-a|cli|home-a')(
    null, JSON.stringify({ status: 'ready', credentials: 'credential-a' }),
  );
  callbacks.get('pi-b|cli|home-a')(
    null, JSON.stringify({ status: 'ready', credentials: 'credential-command' }),
  );
  callbacks.get('pi-a|other-cli|home-a')(
    null, JSON.stringify({ status: 'ready', credentials: 'credential-prefix' }),
  );
  callbacks.get('pi-a|cli|home-b')(
    null, JSON.stringify({ status: 'ready', credentials: 'credential-env' }),
  );
  const [a, sameA, command, prefix, env] = await Promise.all([
    firstA, secondA, commandPromise, prefixPromise, envPromise,
  ]);
  assert.equal(a.windows[0].usedPercent, 10);
  assert.equal(sameA.windows[0].usedPercent, 10);
  assert.equal(command.windows[0].usedPercent, 20);
  assert.equal(prefix.windows[0].usedPercent, 30);
  assert.equal(env.windows[0].usedPercent, 90);
});

test('Kimi quota rejects unknown usage fields but preserves real zero usage', async () => {
  const reset = '2026-09-24T09:30:00Z';
  const sentinel = ['test', 'secret'].join('-');
  const load = async (usage) => new KimiQuota({
    now: () => 1000,
    run: (_command, _args, _options, callback) => {
      callback(null, JSON.stringify({ status: 'ready', credentials: sentinel }));
    },
    request: async () => ({
      ok: true,
      json: async () => ({ usages: { limit_5h: usage } }),
    }),
  }).get('pi');

  for (const used_ratio of [undefined, null, '']) {
    assert.equal(await load({ used_ratio, reset_time: reset }), null);
  }
  for (const reset_time of [undefined, null, '']) {
    assert.equal(await load({ used_ratio: 0, reset_time }), null);
  }
  assert.deepEqual(await load({ used_ratio: 0, reset_time: reset }), {
    type: 'quota', provider: 'kimi', observedAt: new Date(1000).toISOString(), windows: [{
      minutes: 300,
      usedPercent: 0,
      resetsAt: '2026-09-24T09:30:00.000Z',
    }],
  });
});
