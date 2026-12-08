const test = require('node:test');
const assert = require('node:assert');
const { EventEmitter } = require('node:events');

const KiroLogin = require('../src/lib/KiroLogin');
const acpTerminalCommand = require('../src/lib/acp-terminal-command');
const { ACP_PROVIDERS } = require('../kit/acp-providers.mjs');

const WHOAMI = ['whoami', '--format', 'json'];
const MODELS = ['chat', '--list-models', '--format', 'json'];

function fakeChild() {
  const child = new EventEmitter();
  child.signals = [];
  child.kill = signal => { child.signals.push(signal); return true; };
  return child;
}

function responder(replies) {
  const calls = [];
  const execFileImpl = (command, args, options, callback) => {
    calls.push({ command, args, options });
    const reply = replies.length === 1 ? replies[0] : replies.shift();
    if (!reply) throw new Error(`unexpected Kiro command ${args.join(' ')}`);
    const child = fakeChild();
    if (!reply.hang) {
      setImmediate(() => {
        if (reply.error) callback(reply.error, reply.stdout || '');
        else callback(null, reply.stdout);
      });
    }
    return child;
  };
  return { execFileImpl, calls };
}

function kiro({ replies, locate = async () => '/fake/kiro-cli', ...deadlines } = {}) {
  const { execFileImpl, calls } = responder(replies || []);
  const instance = new KiroLogin({
    locator: { locate, destroy() {} },
    execFileImpl,
    ...deadlines,
  });
  return { instance, calls };
}

test('Kiro provider reports installed and logged in without leaking an email', async () => {
  const { instance, calls } = kiro({
    replies: [{ stdout: JSON.stringify({ accountType: 'free', email: 'via@example.com', provider: 'BuilderId' }) }],
  });
  assert.deepEqual(await instance.provider(), {
    id: 'kiro', name: 'Kiro', authTypes: ['oauth'], installed: true, loggedIn: true, credential: 'kiro', command: '/fake/kiro-cli',
    terminalLoginCommand: acpTerminalCommand('/fake/kiro-cli', ACP_PROVIDERS.kiro),
  });
  assert.deepEqual(calls[0].args, WHOAMI);
  assert.equal(calls[0].command, '/fake/kiro-cli');
  instance.destroy();
});

test('Kiro treats every unreadable whoami answer as logged out', async () => {
  for (const reply of [
    { stdout: JSON.stringify({ accountType: 'free', email: 'via@example.com' }) },
    { stdout: JSON.stringify({ provider: '   ' }) },
    { stdout: JSON.stringify(['BuilderId']) },
    { stdout: 'Not logged in. Set the KIRO_API_KEY environment variable or run `kiro-cli login` first.' },
    { error: Object.assign(new Error('exit 1'), { code: 1 }) },
  ]) {
    const { instance } = kiro({ replies: [reply] });
    const provider = await instance.provider();
    assert.equal(provider.loggedIn, false, JSON.stringify(reply));
    assert.equal(provider.installed, true);
    assert.deepEqual(Object.keys(provider).includes('email'), false);
    instance.destroy();
  }
});

test('Kiro without a locatable executable reports the install link and no models', async () => {
  const { instance, calls } = kiro({ locate: async () => null });
  assert.deepEqual(await instance.provider(), {
    id: 'kiro', name: 'Kiro', authTypes: ['oauth'], installed: false, loggedIn: false, credential: 'kiro',
    installUrl: 'https://kiro.dev/docs/cli/',
  });
  assert.equal(calls.length, 0);
  await assert.rejects(instance.listModels(), error => error.code === 'acp_not_installed'
    && error.installUrl === 'https://kiro.dev/docs/cli/');
  instance.destroy();
});

test('Kiro models keep the order and the context window Kiro reported', async () => {
  const { instance, calls } = kiro({
    replies: [{
      stdout: JSON.stringify({
        default_model: 'auto',
        models: [
          { model_name: 'auto', model_id: 'auto', context_window_tokens: 1_000_000, rate_multiplier: 1, rate_unit: 'credit' },
          { model_name: 'claude-haiku-4.5', model_id: 'claude-haiku-4.5', context_window_tokens: 200_000 },
          { model_id: 'custom-id' },
        ],
      }),
    }],
  });
  assert.deepEqual(await instance.listModels(), [
    { id: 'auto', name: 'auto', thinkingLevels: [], contextWindow: 1_000_000 },
    { id: 'claude-haiku-4.5', name: 'claude-haiku-4.5', thinkingLevels: [], contextWindow: 200_000 },
    { id: 'custom-id', name: 'custom-id', thinkingLevels: [], contextWindow: null },
  ]);
  assert.deepEqual(calls[0].args, MODELS);
  instance.destroy();
});

test('Kiro refuses to report an empty catalog when the model list cannot be read', async () => {
  for (const reply of [
    { stdout: JSON.stringify({ models: 'nope' }) },
    { stdout: JSON.stringify({ models: [{ model_name: 'no id' }] }) },
    { stdout: 'kiro: command failed' },
    { error: Object.assign(new Error('exit 3'), { code: 3 }) },
  ]) {
    const { instance } = kiro({ replies: [reply] });
    await assert.rejects(instance.listModels(), error => error.code === 'acp_models_unavailable',
      JSON.stringify(reply));
    instance.destroy();
  }
});

test('Kiro stops a command that overruns its deadline, and closed Kiro stops the running child', async t => {
  // 等的是产品里 unref 的超时：Node 22 见事件循环空了就把这条取消（Node 25 不会），这里自己占一个 ref 的计时器
  const keepAlive = setInterval(() => {}, 50);
  t.after(() => clearInterval(keepAlive));
  const { instance } = kiro({ replies: [{ hang: true }, { hang: true }], statusTimeoutMs: 40, modelsTimeoutMs: 40 });
  const provider = instance.provider();
  await new Promise(resolve => setTimeout(resolve, 20));
  const first = instance.children.values().next().value;
  assert.deepEqual(await provider, {
    id: 'kiro', name: 'Kiro', authTypes: ['oauth'], installed: true, loggedIn: false, credential: 'kiro', command: '/fake/kiro-cli',
    terminalLoginCommand: acpTerminalCommand('/fake/kiro-cli', ACP_PROVIDERS.kiro),
  });
  assert.deepEqual(first.signals, ['SIGTERM']);
  await new Promise(resolve => setTimeout(resolve, 600));
  assert.deepEqual(first.signals, ['SIGTERM', 'SIGKILL']);

  const pending = instance.listModels();
  await new Promise(resolve => setTimeout(resolve, 5));
  const second = [...instance.children].pop();
  instance.destroy();
  await assert.rejects(pending, error => error.code === 'login_cancelled');
  assert.deepEqual(second.signals, ['SIGTERM', 'SIGKILL']);
  for (const child of [...instance.children]) child.emit('close');
  assert.equal(instance.children.size, 0);
});