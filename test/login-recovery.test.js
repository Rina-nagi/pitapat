'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const createFakePiAuth = require('./fixtures/pi-auth-recovery-fake.cjs');
const { APP_PI_ENV } = require('../src/lib/PiPackage');
const {
  descriptorFor, forceRefreshLogin, handlerFor, loginDirectory, matches,
} = require('../src/lib/pi-login-recovery');

function window(directory) {
  return {
    runner: 'pi',
    pi: {
      provider: 'openai-codex',
      command: ['fake-pi'],
      env: { PI_CODING_AGENT_DIR: directory },
    },
  };
}

test('only the provider with a recovery description matches and refreshes', () => {
  const runCommand = async () => ({ stdout: '', stderr: '' });
  const readCredential = async () => null;
  assert.equal(descriptorFor('openai-codex').matches(
    'Your authentication token has expired. Please try refreshing it.',
  ), true);
  assert.equal(descriptorFor('openai-codex').matches('fetch failed'), false);
  assert.equal(descriptorFor('kimi-coding'), null);
  assert.equal(matches({ runner: 'pi', pi: { provider: 'openai-codex' }},
    'Your authentication token has expired. Please try refreshing it.'), true);
  assert.equal(handlerFor({ runner: 'pi', pi: { provider: 'kimi-coding' } },
    runCommand, readCredential), null);
});

test('stored OAuth expiry drives a real refresh and the probe cannot refresh first', async () => {
  const fake = createFakePiAuth({ storedOffsetMs: 700 });
  const result = await forceRefreshLogin({
    cfg: window('/tmp/pi-login-a'),
    provider: 'openai-codex',
    runCommand: fake.runCommand,
    readCredential: fake.readCredential,
  });
  assert.equal(result.ok, true);
  assert.equal(fake.refreshed, true);
  assert.equal(fake.forceCount, 1);
  assert.equal(fake.readCount, 2);
  assert.equal(fake.calls.some(args => args.includes('5m')), false);
});

test('one login refreshes once for concurrent callers and different login dirs refresh separately', async () => {
  const fake = createFakePiAuth();
  const readCredential = async (...args) => {
    await new Promise(resolve => setImmediate(resolve));
    return fake.readCredential(...args);
  };
  const same = window('/tmp/pi-login-a');
  const other = window('/tmp/pi-login-b');
  const calls = [
    forceRefreshLogin({
      cfg: same, provider: 'openai-codex', runCommand: fake.runCommand, readCredential,
    }),
    forceRefreshLogin({
      cfg: same, provider: 'openai-codex', runCommand: fake.runCommand, readCredential,
    }),
    forceRefreshLogin({
      cfg: same, provider: 'openai-codex', runCommand: fake.runCommand, readCredential,
    }),
    forceRefreshLogin({
      cfg: other, provider: 'openai-codex', runCommand: fake.runCommand, readCredential,
    }),
  ];
  const results = await Promise.all(calls);
  assert.deepEqual(results.map(result => result.ok), [true, true, true, true]);
  assert.equal(fake.forceCount, 2, 'three callers on one login share one refresh; the other login has its own');
});

test('inherited and explicit PI_CODING_AGENT_DIR identify the same login bucket', () => {
  const saved = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = '/tmp/pi-login-same';
  try {
    const inherited = {
      runner: 'pi',
      pi: { provider: 'openai-codex', command: ['pi'], env: {} },
    };
    const explicit = {
      runner: 'pi',
      pi: {
        provider: 'openai-codex',
        command: ['pi'],
        env: { PI_CODING_AGENT_DIR: '/tmp/pi-login-same' },
      },
    };
    assert.equal(loginDirectory(inherited), loginDirectory(explicit));
  } finally {
    if (saved === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = saved;
  }
});
test('relogin guidance follows the login directory the window actually uses', () => {
  const descriptor = descriptorFor('openai-codex');
  const saved = process.env[APP_PI_ENV.authDir];
  process.env[APP_PI_ENV.authDir] = '/tmp/pi-app-auth';
  try {
    const app = window('/tmp/pi-app-auth');
    const system = window('/tmp/pi-system-auth');
    system.pi.command = ['/custom/bin/pi', '--profile', 'work'];
    assert.match(descriptor.reloginMessage(app), /模型登录/);
    const message = descriptor.reloginMessage(system);
    assert.doesNotMatch(message, /模型登录/);
    assert.ok(message.includes(`登录目录：${path.resolve('/tmp/pi-system-auth')}；`), message);
    assert.match(message, /\/custom\/bin\/pi --profile work/);
  } finally {
    if (saved === undefined) delete process.env[APP_PI_ENV.authDir];
    else process.env[APP_PI_ENV.authDir] = saved;
  }
});

test('refresh runs in the window cwd with its merged environment and login directory', async () => {
  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-login-cwd-'));
  try {
    const cfg = {
      runner: 'pi',
      workDir,
      env: { PATH: '/workspace/bin', PI_CODING_AGENT_DIR: '~/pi-agent' },
      pi: {
        provider: 'openai-codex',
        command: ['pi'],
        env: { HOME: '/tmp/window-home' },
      },
    };
    assert.equal(loginDirectory(cfg), path.resolve(workDir, '/tmp/window-home', 'pi-agent'));
    let invocation;
    await forceRefreshLogin({
      cfg,
      provider: 'openai-codex',
      runCommand: async (command, args, options) => {
        invocation = { command, args, options };
        throw new Error('stop after inspecting the command');
      },
      readCredential: async () => ({ expires: Date.now() + 60_000 }),
    });
    assert.equal(invocation.command, 'pi');
    assert.equal(invocation.options.cwd, workDir);
    assert.equal(invocation.options.env.PATH, '/workspace/bin');
    assert.equal(invocation.options.env.HOME, '/tmp/window-home');
    assert.equal(invocation.options.env.PI_CODING_AGENT_DIR, '~/pi-agent');
    const relative = {
      ...cfg,
      env: { ...cfg.env, PI_CODING_AGENT_DIR: 'relative-agent' },
    };
    assert.equal(loginDirectory(relative), path.resolve(workDir, 'relative-agent'));
  } finally {
    fs.rmSync(workDir, { recursive: true, force: true });
  }
});
test('the default credential reader uses the window command and login directory', async () => {
  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-login-reader-'));
  const home = path.join(workDir, 'home');
  const login = path.join(home, 'pi-agent');
  const packageDir = path.join(workDir, 'pi-package');
  try {
    fs.mkdirSync(path.join(packageDir, 'dist', 'bundle'), { recursive: true });
    fs.mkdirSync(login, { recursive: true });
    fs.writeFileSync(path.join(packageDir, 'package.json'), JSON.stringify({
      name: '@earendil-works/pi-coding-agent', version: '9.9.9',
    }));
    fs.writeFileSync(path.join(packageDir, 'dist', 'index.js'), `
      const fs = require('node:fs');
      exports.readStoredCredential = (_provider, authPath) => ({
        type: 'oauth',
        ...JSON.parse(fs.readFileSync(authPath, 'utf8')),
      });
    `);
    const cli = path.join(packageDir, 'dist', 'bundle', 'cli.js');
    fs.writeFileSync(cli, '#!/usr/bin/env node\n', { mode: 0o755 });
    const binDir = path.join(workDir, 'bin');
    fs.mkdirSync(binDir);
    fs.symlinkSync(cli, path.join(binDir, 'pi'));
    const authPath = path.join(login, 'auth.json');
    fs.writeFileSync(authPath, JSON.stringify({ access: 'old', refresh: 'old', expires: Date.now() + 60_000 }));
    const cfg = {
      runner: 'pi',
      workDir,
      env: { PATH: binDir },
      pi: {
        provider: 'openai-codex',
        command: ['pi'],
        env: { HOME: home, PI_CODING_AGENT_DIR: '~/pi-agent' },
      },
    };
    let invocation;
    const result = await forceRefreshLogin({
      cfg,
      provider: 'openai-codex',
      runCommand: async (command, args, options) => {
        invocation = { command, args, options };
        fs.writeFileSync(authPath, JSON.stringify({
          access: 'new', refresh: 'new', expires: Date.now() + 120_000,
        }));
        return { stdout: '', stderr: '' };
      },
    });
    assert.equal(result.ok, true);
    assert.equal(invocation.command, 'pi');
    assert.equal(invocation.options.cwd, workDir);
    assert.equal(invocation.options.env.PATH, binDir);
  } finally {
    fs.rmSync(workDir, { recursive: true, force: true });
  }
});
test('the same relative login directory in two workdirs refreshes separately', async () => {
  const fake = createFakePiAuth();
  const cfgFor = workDir => ({
    runner: 'pi',
    workDir,
    env: {},
    pi: { provider: 'openai-codex', command: ['fake-pi'], env: { PI_CODING_AGENT_DIR: 'relative-agent' } },
  });
  const results = await Promise.all([
    forceRefreshLogin({
      cfg: cfgFor('/tmp/pi-work-a'), provider: 'openai-codex',
      runCommand: fake.runCommand, readCredential: fake.readCredential,
    }),
    forceRefreshLogin({
      cfg: cfgFor('/tmp/pi-work-b'), provider: 'openai-codex',
      runCommand: fake.runCommand, readCredential: fake.readCredential,
    }),
  ]);
  assert.deepEqual(results.map(result => result.ok), [true, true]);
  assert.equal(fake.forceCount, 2);
});