'use strict';

const test = require('node:test');
const assert = require('node:assert');
const { EventEmitter } = require('node:events');

const AntigravityLogin = require('../src/lib/AntigravityLogin');
const KiroLogin = require('../src/lib/KiroLogin');

const { ACP_PROVIDERS } = require('../kit/acp-providers.mjs');
const acpTerminalCommand = require('../src/lib/acp-terminal-command');
const DESC = { id: 'antigravity', ...ACP_PROVIDERS.antigravity };
const COMMAND = '/fake/agy';
const MODELS_ARGS = ['models'];
const INSTALL_URL = 'https://antigravity.google/docs/getting-started';

function makeLogin({ locate = async () => COMMAND, run, ...deadlines } = {}) {
  const calls = [];
  const runImpl = async (command, args, options) => {
    calls.push({ command, args, options });
    if (!run) return { stdout: '', stderr: '' };
    return run(command, args, options);
  };
  const instance = new AntigravityLogin({
    locator: { locate, destroy() {} }, runCommand: runImpl, description: DESC, ...deadlines,
  });
  return { instance, calls };
}

function fakeChild() {
  const child = new EventEmitter();
  child.signals = [];
  child.kill = (signal) => { child.signals.push(signal); return true; };
  return child;
}

test('Antigravity reports installed and logged in, and lists models in order', async () => {
  const models = 'gemini-4-hydrogen-high\tGemini 4 High\ngemini-4-hydrogen-medium\tGemini 4 Medium\n';
  const { instance, calls } = makeLogin({ run: async () => ({ stdout: models, stderr: 'Fetching available models...\n' }) });
  assert.deepEqual(await instance.provider(), {
    id: 'antigravity', name: 'Antigravity', authTypes: ['oauth'],
    installed: true, loggedIn: true, credential: 'antigravity', command: COMMAND,
    terminalLoginCommand: acpTerminalCommand(COMMAND, DESC),
  });
  assert.deepEqual(calls.at(-1).args, MODELS_ARGS);
  assert.equal(calls.at(-1).command, COMMAND);
  assert.deepEqual(await instance.listModels(), [
    { id: 'gemini-4-hydrogen-high', name: 'Gemini 4 High', thinkingLevels: [], contextWindow: null },
    { id: 'gemini-4-hydrogen-medium', name: 'Gemini 4 Medium', thinkingLevels: [], contextWindow: null },
  ]);
  instance.destroy();
});

test('Antigravity treats an unreadable models answer as logged out, and refuses to list models', async () => {
  const failing = async () => {
    throw Object.assign(new Error('exit 1'), { code: 1, stdout: '', stderr: 'Error: Please sign in to view available models' });
  };
  const { instance } = makeLogin({ run: failing });
  const provider = await instance.provider();
  assert.equal(provider.installed, true);
  assert.equal(provider.loggedIn, false);
  await assert.rejects(instance.listModels(), (error) => error.code === 'acp_models_unavailable');
  instance.destroy();
});

test('Antigravity without a locatable executable reports the install link and no models', async () => {
  const { instance, calls } = makeLogin({ locate: async () => null });
  assert.deepEqual(await instance.provider(), {
    id: 'antigravity', name: 'Antigravity', authTypes: ['oauth'],
    installed: false, loggedIn: false, credential: 'antigravity', installUrl: INSTALL_URL,
  });
  assert.equal(calls.length, 0);
  await assert.rejects(instance.listModels(), (error) => error.code === 'acp_not_installed'
    && error.installUrl === INSTALL_URL);
  assert.throws(() => instance.windowStartup(), (error) => error.code === 'acp_not_installed');
  instance.destroy();
});

test('Antigravity refuses to report models it cannot read', async () => {
  for (const stdout of ['no-tab-line\n', '   \tName\n', '\n\n']) {
    const { instance } = makeLogin({ run: async () => ({ stdout, stderr: '' }) });
    await assert.rejects(instance.listModels(), (error) => error.code === 'acp_models_unavailable',
      JSON.stringify(stdout));
    instance.destroy();
  }
});

test('Antigravity passes description env on top of process.env, and keeps the Kiro deadlines', async () => {
  const { instance, calls } = makeLogin({ run: async () => ({ stdout: 'a\tA\n', stderr: '' }) });
  await instance.provider();
  const providerCall = calls.at(-1);
  assert.equal(providerCall.options.timeout, 10_000);
  assert.equal(providerCall.options.env.AGY_CLI_DISABLE_AUTO_UPDATE, 'true');
  assert.equal(providerCall.options.env.PATH, process.env.PATH);
  await instance.listModels();
  assert.equal(calls.at(-1).options.timeout, 20_000);
  instance.destroy();
});

test('Antigravity reports logged out when the models check times out', async () => {
  const { instance } = makeLogin({ run: async () => { throw Object.assign(new Error('timed out'), { code: 'ETIMEDOUT' }); } });
  const provider = await instance.provider();
  assert.equal(provider.loggedIn, false);
  instance.destroy();
});

test('Antigravity hands login_cancelled to a call that is running when destroyed', async () => {
  const run = (command, args, options) => new Promise((resolve, reject) => {
    options.signal.addEventListener('abort', () => {
      reject(Object.assign(new Error('aborted'), { code: 'ABORT_ERR', name: 'AbortError' }));
    }, { once: true });
  });
  const { instance } = makeLogin({ run });
  const pending = instance.listModels();
  await new Promise((resolve) => setTimeout(resolve, 10));
  instance.destroy();
  await assert.rejects(pending, (error) => error.code === 'login_cancelled');
});

test('Kiro and Antigravity raise the same acp error shape; Kiro messages are byte-identical', async () => {
  const ant = makeLogin({ locate: async () => null }).instance;
  await assert.rejects(ant.listModels(), (error) => {
    assert.equal(error.code, 'acp_not_installed');
    assert.equal(error.provider, 'antigravity');
    assert.equal(error.command, 'agy');
    assert.equal(error.name, 'Antigravity');
    return true;
  });
  ant.destroy();

  const kiro = new KiroLogin({
    locator: { locate: async () => null, destroy() {} },
    execFileImpl: () => { throw new Error('execFile should not run when Kiro is not installed'); },
  });
  await assert.rejects(kiro.listModels(), (error) => {
    assert.equal(error.code, 'acp_not_installed');
    assert.equal(error.provider, 'kiro');
    assert.equal(error.command, 'kiro-cli');
    assert.equal(error.name, 'Kiro');
    assert.equal(error.message, 'Kiro CLI is not installed.');
    return true;
  });
  kiro.destroy();

  const ant2 = makeLogin({ run: async () => { throw Object.assign(new Error('exit 1'), { code: 1 }); } }).instance;
  await assert.rejects(ant2.listModels(), (error) => {
    assert.equal(error.code, 'acp_models_unavailable');
    assert.equal(error.provider, 'antigravity');
    assert.equal(error.command, 'agy');
    assert.equal(error.name, 'Antigravity');
    return true;
  });
  ant2.destroy();

  const child = fakeChild();
  const kiro2 = new KiroLogin({
    locator: { locate: async () => '/fake/kiro-cli', destroy() {} },
    execFileImpl: (command, args, options, callback) => {
      setImmediate(() => callback(Object.assign(new Error('exit 3'), { code: 3 }), ''));
      return child;
    },
  });
  await assert.rejects(kiro2.listModels(), (error) => {
    assert.equal(error.code, 'acp_models_unavailable');
    assert.equal(error.provider, 'kiro');
    assert.equal(error.command, 'kiro-cli');
    assert.equal(error.name, 'Kiro');
    assert.equal(error.message, 'Kiro models are unavailable.');
    return true;
  });
  kiro2.destroy();
});
