require('./clean-caller-env');
const test = require('node:test');
const assert = require('node:assert');
const { EventEmitter } = require('node:events');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const express = require('express');

const LoginService = require('../src/lib/LoginService');
const PiLogin = require('../src/lib/PiLogin');
const ClaudeLogin = require('../src/lib/ClaudeLogin');
const ClaudeExecutable = require('../src/lib/ClaudeExecutable');
const ClaudeLoginExpiry = require('../src/lib/claude-login-expiry');
const literalPiSecret = require('../src/lib/login-key');
const { APP_PI_ENV, PiPackage, packageDirectoryForCommand } = require('../src/lib/PiPackage');
const { createLoginRouter } = require('../src/routes/login');
const assertPrivateFile = require('./assert-private-file');

const TOKEN = 'backend-login-test-token';

function waitFor(predicate, timeoutMs = 2_000) {
  const deadline = Date.now() + timeoutMs;
  return new Promise((resolve, reject) => {
    const poll = () => {
      if (predicate()) return resolve(predicate());
      if (Date.now() >= deadline) return reject(new Error('condition was not reached'));
      return setTimeout(poll, 5);
    };
    poll();
  });
}

function fakeChild() {
  const child = new EventEmitter();
  child.stdout = new EventEmitter();
  child.stderr = new EventEmitter();
  child.stdin = { write() {} };
  child.signals = [];
  child.kill = signal => { child.signals.push(signal); return true; };
  return child;
}

function response(body, status = 200) {
  return new Response(JSON.stringify(body), {
    status, headers: { 'Content-Type': 'application/json' },
  });
}

function loginArgs(provider = 'example') {
  return { workspaceId: 'desk', displayName: 'Mouse', provider, authType: 'api_key' };
}

function makeService(overrides = {}) {
  const events = [];
  const answers = [];
  const pi = overrides.pi || {
    async listProviders() {
      return {
        pi: { available: true, version: '0.87.0' },
        providers: [{
          id: 'example', name: 'Example', authTypes: ['api_key'], loggedIn: false,
          authSource: null,
        }],
      };
    },
    async listModels() {
      return [{ id: 'm', name: 'M', provider: 'example', reasoning: false, contextWindow: 8 }];
    },
    async login(provider, _authType, interaction) {
      if (provider === 'missing') throw Object.assign(new Error('missing'), { code: 'pi_not_found' });
      if (provider === 'failed') throw new Error('secret raw failure');
      interaction.notify({ type: 'auth_url', url: 'https://login.example/authorize' });
      const secret = await interaction.prompt({ type: 'secret', message: 'Key' });
      answers.push(secret);
      return { runner: 'pi', pi: { provider, model: 'm' } };
    },
  };
  const kiro = overrides.acp?.kiro || {
    destroyed: false,
    async provider() { return { id: 'kiro', name: 'Kiro', authTypes: ['oauth'], credential: 'kiro', installed: false, loggedIn: false }; },
    async listModels() {
      return [{ id: 'auto', name: 'auto', thinkingLevels: [], contextWindow: 1_000_000 }];
    },
    destroy() { this.destroyed = true; },
  };
  const claude = overrides.claude || {
    destroyed: false,
    async provider() {
      return { id: 'claude', name: 'Claude', authTypes: ['oauth'], installed: true, loggedIn: false };
    },
    async login() { return { runner: 'claude', cliCommand: '/fake/claude' }; },
    destroy() { this.destroyed = true; },
  };
  let nextId = 0;
  const fetchImpl = overrides.fetchImpl || (async (url, options = {}) => {
    const pathname = new URL(url).pathname;
    if (pathname === '/api/workspaces') {
      return response({ workspaces: [{ id: 'desk', displayName: 'Desk', lockedMouse: false }] });
    }
    if (pathname === '/api/workspaces/desk/windows') {
      const body = JSON.parse(options.body);
      if (body.displayName === 'Fail window') {
        return response({ error: '这个工作区已经有鼠了', code: 'locked_workspace_occupied' }, 409);
      }
      if (body.displayName === 'No JSON') return new Response('upstream failed', { status: 502 });
      if (body.displayName === 'No server') throw new Error('raw connection failure');
      return response({ id: 'window-created' }, 201);
    }
    if (pathname.endsWith('/mouse')) return response({ ok: true });
    throw new Error(`unexpected request ${pathname}`);
  });
  const service = new LoginService({
    pi, claude, acp: { kiro }, fetchImpl,
    connection: () => ({ baseUrl: 'http://127.0.0.1:1', token: TOKEN }),
    idFactory: () => `login-${++nextId}`,
    ...(overrides.claudeAccountsDir ? { claudeAccountsDir: overrides.claudeAccountsDir } : {}),
    ...(overrides.accountIdFactory ? { accountIdFactory: overrides.accountIdFactory } : {}),
    ...(overrides.completed ? { completed: overrides.completed } : {}),
    ...(overrides.windowConfig ? { windowConfig: overrides.windowConfig } : {}),
    ...(overrides.configDirForWindow ? { configDirForWindow: overrides.configDirForWindow } : {}),
  });
  service.onEvent(event => events.push(event));
  return { service, pi, claude, kiro, events, answers };
}

async function startHttp(t, service) {
  const app = express();
  app.use(express.json());
  const requireToken = (req, res, next) => {
    if (req.headers.authorization !== `Bearer ${TOKEN}`) return res.status(401).json({ error: 'unauthorized' });
    return next();
  };
  app.use(createLoginRouter({ login: service, requireToken }));
  const server = http.createServer(app);
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(async () => {
    service.destroy();
    if (server.closeAllConnections) server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
  });
  const base = `http://127.0.0.1:${server.address().port}`;
  const call = async (method, route, body, token = TOKEN) => {
    const result = await fetch(base + route, {
      method,
      headers: {
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
        ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    let json = null;
    try { json = await result.json(); } catch { /* streaming / empty */ }
    return { status: result.status, body: json };
  };
  return { base, call };
}

async function firstSseEvent(response) {
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let text = '';
  while (!text.includes('\n\n')) {
    const chunk = await reader.read();
    if (chunk.done) throw new Error('SSE ended before its first event');
    text += decoder.decode(chunk.value, { stream: true });
  }
  const line = text.split('\n').find(value => value.startsWith('data: '));
  return JSON.parse(line.slice(6));
}

test('Pi secret literalization round-trips command and environment syntax without touching text answers', async () => {
  const resolveConfigValue = (value, env = {}) => {
    if (value.startsWith('!')) throw new Error('a literal secret executed as a command');
    return value.replace(/\$\$|\$!|\$\{([A-Za-z_][A-Za-z0-9_]*)\}|\$([A-Za-z_][A-Za-z0-9_]*)/g,
      (match, braced, plain) => {
        if (match === '$$') return '$';
        if (match === '$!') return '!';
        return env[braced || plain] || '';
      });
  };
  for (const value of ['!touch /tmp/pwned', '$HOME', 'a$b', '$!x']) {
    assert.equal(resolveConfigValue(literalPiSecret(value), { HOME: '/secret', b: 'expanded' }), value);
  }

  const prompts = [];
  const runtime = {
    async refresh() {},
    getProviders: () => [{ id: 'example', name: 'Example', auth: { apiKey: true } }],
    getProvider: () => ({ id: 'example', auth: { apiKey: true } }),
    getProviderAuthStatus: () => ({ configured: false }),
    getModels: () => [{ id: 'model', name: 'Model', provider: 'example', contextWindow: 1 }],
    async completeSimple() { return { stopReason: 'stop' }; },
    async login(_provider, _authType, interaction) {
      prompts.push(await interaction.prompt({ type: 'secret', message: 'secret' }));
      prompts.push(await interaction.prompt({ type: 'text', message: 'text' }));
    },
  };
  const pi = new PiLogin({
    source: { locate: () => ({
      entry: '/fake/index.js', cli: '/fake/cli.js', executable: '/fake/electron',
      authDir: path.join(os.tmpdir(), 'fake-pi-auth'), version: '0.87.0', appContext: true,
    }) },
    importModule: async () => ({ ModelRuntime: { create: async () => runtime } }),
  });
  let index = 0;
  const values = ['!touch /tmp/pwned', '$HOME'];
  const result = await pi.login('example', 'api_key', {
    prompt: async () => values[index++], signal: new AbortController().signal,
  });
  assert.deepEqual(prompts, ['$!touch /tmp/pwned', '$HOME']);
  assert.deepEqual(result.pi, {
    provider: 'example', model: 'model',
    command: ['/fake/electron', '/fake/cli.js'],
    env: { ELECTRON_RUN_AS_NODE: '1', PI_CODING_AGENT_DIR: path.join(os.tmpdir(), 'fake-pi-auth') },
  });
});

// --- key checked before storing, and replacing a key --------------------------

function untilAborted(signal) {
  return signal.aborted ? Promise.resolve() : new Promise(resolve => signal.addEventListener('abort', resolve, { once: true }));
}

function keyCheckFixture(t, { checks = [], status, provider, answers = [], credentialType = 'api_key' } = {}) {
  const calls = { prompts: [], notifies: [], logins: [], checks: [] };
  const queue = [...checks];
  // a local answer box that replies with the status in the URL, so the spy fetch in
  // _checkKey really sees an HTTP status without touching the network
  const box = http.createServer((req, res) => {
    const code = Number(req.url.slice(1)) || 200;
    res.writeHead(code, { 'Content-Type': 'application/json' });
    res.end('{}');
  });
  const ready = new Promise(resolve => box.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => box.close(resolve)));
  const runtime = {
    async refresh() {},
    getProviders: () => [provider],
    getProvider: () => provider,
    getProviderAuthStatus: () => status,
    listCredentials: async () => status.configured && status.source === 'stored'
      ? [{ providerId: provider.id, type: credentialType }] : [],
    getModels: () => [{ id: 'model', name: 'Model', provider: provider.id, contextWindow: 1 }],
    async completeSimple(_model, _context, options) {
      calls.checks.push(options.apiKey);
      const outcome = queue.length ? queue.shift() : { type: 'pass' };
      if (outcome.type === 'pass') return { stopReason: 'stop' };
      if (outcome.type === 'http') {
        await options.fetch(`http://127.0.0.1:${box.address().port}/${outcome.status}`);
        // the refusal is in hand, but Pi hands it back only after the timer has run out
        if (outcome.afterTimeout) await untilAborted(options.signal);
        return { stopReason: 'error', errorMessage: `${outcome.status}: {"message":"provider quotes key ${options.apiKey} back"}` };
      }
      if (outcome.type === 'http-then-hang') {
        // the provider answered 200 and opened the stream, then went quiet until the timeout
        await options.fetch(`http://127.0.0.1:${box.address().port}/200`);
        await untilAborted(options.signal);
        return { stopReason: 'aborted' };
      }
      if (outcome.type === 'throw') throw new Error('fetch failed');
      // the real Pi shape: an aborted stream resolves normally with stopReason 'aborted'
      if (outcome.type === 'hang') return new Promise(resolve => options.signal.addEventListener('abort', () => resolve({ stopReason: 'aborted' })));
      throw new Error(`unknown outcome ${outcome.type}`);
    },
    async login(_provider, _authType, interaction) {
      const stored = await interaction.prompt({ type: 'secret', message: 'store' });
      calls.logins.push(stored);
    },
  };
  const pi = new PiLogin({
    source: { locate: () => ({ entry: '/fake/index.js', command: '/bin/pi', version: '0.87.0', appContext: false }) },
    importModule: async () => ({ ModelRuntime: { create: async () => runtime } }),
    keyCheckTimeoutMs: 40,
  });
  const remaining = [...answers];
  const interaction = {
    signal: new AbortController().signal,
    notify: event => calls.notifies.push(event),
    prompt: async prompt => { calls.prompts.push(prompt); return remaining.length ? remaining.shift() : 'unused'; },
  };
  return ready.then(() => ({ pi, calls, interaction }));
}

const KEY_A = 'fakekey-first-abcdefghijklmnop';
const KEY_B = 'fakekey-second-qrstuvwxyz1234';
const EXAMPLE = { id: 'example', name: 'Example', auth: { apiKey: { name: 'API key' } } };

test('api_key: the key is checked before storing; a passing key is stored literalized and never leaks into messages', async (t) => {
  const { pi, calls, interaction } = await keyCheckFixture(t, { provider: EXAMPLE, status: { configured: false }, answers: [KEY_A] });
  const result = await pi.login('example', 'api_key', interaction, undefined);
  assert.deepEqual(calls.checks, [KEY_A]);
  assert.deepEqual(calls.logins, [literalPiSecret(KEY_A)]);
  assert.equal(result.pi.provider, 'example');
  assert.ok(calls.notifies.some(event => event.type === 'progress' && event.message.includes('正在测')));
  const surface = JSON.stringify({ prompts: calls.prompts, notifies: calls.notifies });
  for (let index = 0; index + 8 <= KEY_A.length; index++) assert.ok(!surface.includes(KEY_A.slice(index, index + 8)), `leaked 8 chars at ${index}`);
});

test('api_key: 401 asks again with the reason and stores only the second, passing key', async (t) => {
  const { pi, calls, interaction } = await keyCheckFixture(t, {
    provider: EXAMPLE, status: { configured: false },
    checks: [{ type: 'http', status: 401 }, { type: 'pass' }],
    answers: [KEY_A, KEY_B],
  });
  await pi.login('example', 'api_key', interaction, undefined);
  assert.deepEqual(calls.checks, [KEY_A, KEY_B]);
  assert.deepEqual(calls.logins, [literalPiSecret(KEY_B)]);
  const second = calls.prompts[1];
  assert.equal(second.type, 'secret');
  assert.match(second.message, /这把钥匙不通：服务商不收这把钥匙（HTTP 401）。再填一次。/);
  assert.ok(!second.message.includes(KEY_A.slice(0, 10)));
});

test('api_key: 403 is a wrong key too — asked again, nothing stored', async (t) => {
  const { pi, calls, interaction } = await keyCheckFixture(t, {
    provider: EXAMPLE, status: { configured: false },
    checks: [{ type: 'http', status: 403 }, { type: 'pass' }],
    answers: [KEY_A, KEY_B],
  });
  await pi.login('example', 'api_key', interaction, undefined);
  assert.deepEqual(calls.checks, [KEY_A, KEY_B]);
  assert.deepEqual(calls.logins, [literalPiSecret(KEY_B)]);
  assert.match(calls.prompts[1].message, /这把钥匙不通：服务商不收这把钥匙（HTTP 403）。再填一次。/);
});

test('api_key: non-auth failures offer retry / store anyway / cancel, and each branch behaves', async (t) => {
  // retry then pass
  let fixture = await keyCheckFixture(t, {
    provider: EXAMPLE, status: { configured: false },
    checks: [{ type: 'http', status: 429 }, { type: 'pass' }],
    answers: [KEY_A, 'retry', KEY_B],
  });
  await fixture.pi.login('example', 'api_key', fixture.interaction, undefined);
  assert.deepEqual(fixture.calls.checks, [KEY_A, KEY_B]);
  assert.deepEqual(fixture.calls.logins, [literalPiSecret(KEY_B)]);
  const select = fixture.calls.prompts[1];
  assert.equal(select.type, 'select');
  assert.match(select.message, /被限流了（HTTP 429）/);
  assert.deepEqual(select.options.map(option => option.id), ['retry', 'store', 'cancel']);

  // store anyway
  fixture = await keyCheckFixture(t, {
    provider: EXAMPLE, status: { configured: false },
    checks: [{ type: 'throw' }],
    answers: [KEY_A, 'store'],
  });
  await fixture.pi.login('example', 'api_key', fixture.interaction, undefined);
  assert.deepEqual(fixture.calls.logins, [literalPiSecret(KEY_A)]);
  assert.match(fixture.calls.prompts[1].message, /连不上这台服务商/);

  // cancel
  fixture = await keyCheckFixture(t, {
    provider: EXAMPLE, status: { configured: false },
    checks: [{ type: 'http', status: 402 }],
    answers: [KEY_A, 'cancel'],
  });
  await assert.rejects(fixture.pi.login('example', 'api_key', fixture.interaction, undefined), error => error.code === 'login_cancelled');
  assert.deepEqual(fixture.calls.logins, []);
});

test('api_key: a slow provider is told as a timeout, not as a wrong key', async (t) => {
  const { pi, calls, interaction } = await keyCheckFixture(t, {
    provider: EXAMPLE, status: { configured: false },
    checks: [{ type: 'hang' }],
    answers: [KEY_A, 'cancel'],
  });
  await assert.rejects(pi.login('example', 'api_key', interaction, undefined), error => error.code === 'login_cancelled');
  assert.match(calls.prompts[1].message, /20 秒没回应/);
  assert.deepEqual(calls.logins, []);
});

test('api_key: a 401 already in hand stays a wrong key even when the timer runs out before Pi returns it', async (t) => {
  const { pi, calls, interaction } = await keyCheckFixture(t, {
    provider: EXAMPLE, status: { configured: false },
    checks: [{ type: 'http', status: 401, afterTimeout: true }, { type: 'pass' }],
    answers: [KEY_A, KEY_B],
  });
  await pi.login('example', 'api_key', interaction, undefined);
  assert.match(calls.prompts[1].message, /这把钥匙不通：服务商不收这把钥匙（HTTP 401）。再填一次。/);
  assert.deepEqual(calls.logins, [literalPiSecret(KEY_B)]);
});

test('api_key: a 200 that opens the stream and then goes quiet is a timeout, and cancelling stores nothing', async (t) => {
  const { pi, calls, interaction } = await keyCheckFixture(t, {
    provider: EXAMPLE, status: { configured: false },
    checks: [{ type: 'http-then-hang' }],
    answers: [KEY_A, 'cancel'],
  });
  await assert.rejects(pi.login('example', 'api_key', interaction, undefined), error => error.code === 'login_cancelled');
  assert.match(calls.prompts[1].message, /20 秒没回应/);
  assert.doesNotMatch(calls.prompts[1].message, /HTTP 200/);
  assert.deepEqual(calls.logins, []);
});

test('api_key replace: a failing new key never touches the old credential; a passing one replaces it', async (t) => {
  // new key fails and she cancels ⇒ the store call never happens, the old key stays
  let fixture = await keyCheckFixture(t, {
    provider: EXAMPLE, status: { configured: true, source: 'stored' },
    checks: [{ type: 'http', status: 429 }],
    answers: [KEY_B, 'cancel'],
  });
  await assert.rejects(fixture.pi.login('example', 'api_key', fixture.interaction, undefined, { replace: true }), error => error.code === 'login_cancelled');
  assert.deepEqual(fixture.calls.logins, []);

  // new key passes ⇒ stored through pi's own login (the old one is overwritten only now)
  fixture = await keyCheckFixture(t, {
    provider: EXAMPLE, status: { configured: true, source: 'stored' },
    checks: [{ type: 'pass' }],
    answers: [KEY_B],
  });
  await fixture.pi.login('example', 'api_key', fixture.interaction, undefined, { replace: true });
  assert.deepEqual(fixture.calls.logins, [literalPiSecret(KEY_B)]);
});

test('api_key replace over an environment key says the stored key wins from now on', async (t) => {
  const { pi, calls, interaction } = await keyCheckFixture(t, {
    provider: EXAMPLE, status: { configured: true, source: 'environment', label: 'EXAMPLE_KEY' },
    checks: [{ type: 'pass' }],
    answers: [KEY_A],
  });
  await pi.login('example', 'api_key', interaction, undefined, { replace: true });
  assert.deepEqual(calls.logins, [literalPiSecret(KEY_A)]);
  assert.ok(calls.notifies.some(event => event.type === 'info' && event.message.includes('不用环境里那把了')));
});

test('api_key: an already logged-in provider without replace skips everything, as before', async (t) => {
  const { pi, calls, interaction } = await keyCheckFixture(t, { provider: EXAMPLE, status: { configured: true, source: 'stored' } });
  await pi.login('example', 'api_key', interaction, undefined);
  assert.deepEqual(calls.checks, []);
  assert.deepEqual(calls.logins, []);
  assert.deepEqual(calls.prompts, []);
});

test('oauth: no probe, the flow runs exactly as before', async (t) => {
  const provider = { id: 'example', name: 'Example', auth: { oauth: true } };
  const { pi, calls, interaction } = await keyCheckFixture(t, { provider, status: { configured: false } });
  await pi.login('example', 'oauth', interaction, undefined);
  assert.deepEqual(calls.checks, []);
  assert.equal(calls.logins.length, 1); // pi's own login ran (its prompt answered through the wrapper)
});

test('literalized secrets round-trip through the installed Pi resolver without command execution', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mousecrew-login-key-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const pwned = path.join(root, 'pwned');
  const resolverFile = path.join(
    __dirname, '..', 'desktop', 'node_modules', '@earendil-works', 'pi-coding-agent',
    'dist', 'core', 'resolve-config-value.js',
  );
  const { resolveConfigValueUncached } = await import(pathToFileURL(resolverFile).href);
  for (const value of [`!touch ${pwned}`, '$HOME', 'a$b', '$!x']) {
    assert.equal(resolveConfigValueUncached(literalPiSecret(value), { HOME: '/expanded', b: 'expanded' }), value);
  }
  assert.equal(fs.existsSync(pwned), false);
});

test('Pi provider metadata, models, two launch sources, and unavailable package keep one owner', async () => {
  const status = new Map([
    ['stored', { configured: true, source: 'stored' }],
    ['browser', { configured: true, source: 'stored' }],
    ['environment', { configured: true, source: 'environment', label: 'EXAMPLE_KEY' }],
  ]);
  const providers = [
    { id: 'stored', name: 'Stored', auth: { apiKey: true } },
    { id: 'browser', name: 'Browser', auth: { oauth: true } },
    { id: 'empty', name: 'Empty', auth: { apiKey: true } },
    { id: 'environment', name: 'Environment', auth: { oauth: true } },
    { id: 'anthropic', name: 'Anthropic', auth: { apiKey: true } },
  ];
  const runtime = {
    async refresh() {},
    getProviders: () => providers,
    getProvider: id => providers.find(item => item.id === id),
    getProviderAuthStatus: id => status.get(id) || { configured: false },
    listCredentials: async () => [{ providerId: 'stored', type: 'api_key' }, { providerId: 'browser', type: 'oauth' }],
    getAuth: () => { throw new Error('metadata must not resolve credentials'); },
    getModels: id => [{
      id: `${id}-model`, name: 'Model', provider: id, reasoning: true, contextWindow: 10,
      baseUrl: `https://${id}.example/v1`, api: 'openai-completions',
    }],
  };
  const source = { locate: () => ({ entry: '/fake/index.js', command: '/bin/pi', version: '0.87.0', appContext: false }) };
  const pi = new PiLogin({ source, importModule: async () => ({ ModelRuntime: { create: async () => runtime } }) });
  assert.deepEqual(await pi.listProviders(), {
    pi: { available: true, version: '0.87.0' },
    providers: [
      { id: 'stored', name: 'Stored', authTypes: ['api_key'], loggedIn: true, authSource: 'stored', credential: 'key', custom: false, baseUrl: 'https://stored.example/v1', api: 'openai-completions', catalogCheckedAt: null },
      { id: 'browser', name: 'Browser', authTypes: ['oauth'], loggedIn: true, authSource: 'stored', credential: 'oauth', custom: false, baseUrl: 'https://browser.example/v1', api: 'openai-completions', catalogCheckedAt: null },
      { id: 'empty', name: 'Empty', authTypes: ['api_key'], loggedIn: false, authSource: null, credential: null, custom: false, baseUrl: 'https://empty.example/v1', api: 'openai-completions', catalogCheckedAt: null },
      { id: 'environment', name: 'Environment', authTypes: ['oauth'], loggedIn: true, authSource: 'environment', authLabel: 'EXAMPLE_KEY', credential: 'environment', custom: false, baseUrl: 'https://environment.example/v1', api: 'openai-completions', catalogCheckedAt: null },
      { id: 'anthropic', name: 'Anthropic', authTypes: ['api_key'], loggedIn: false, authSource: null, credential: null, custom: false, baseUrl: 'https://anthropic.example/v1', api: 'openai-completions', catalogCheckedAt: null },
    ],
  });
  assert.deepEqual((await pi.listModels('stored'))[0], {
    id: 'stored-model', name: 'Model', provider: 'stored', reasoning: true, input: ['text'], thinkingLevels: [], contextWindow: 10,
  });
  assert.deepEqual((await pi.login('stored', 'api_key', {}, undefined)).pi, {
    provider: 'stored', model: 'stored-model',
  });

  const unavailable = new PiLogin({ source: { locate: () => null } });
  assert.deepEqual(await unavailable.listProviders(), { pi: { available: false }, providers: [] });
  await assert.rejects(unavailable.listModels('stored'), error => error.code === 'pi_not_found');
  await assert.rejects(unavailable.login('stored', 'api_key', {}), error => error.code === 'pi_not_found');
});

test('Pi exposes ChatGPT oauth on OpenAI while keeping existing subscription oauth providers', async () => {
  const providers = [
    { id: 'openai', name: 'OpenAI', auth: { apiKey: true, oauth: true } },
    { id: 'openai-codex', name: 'OpenAI Codex', auth: { oauth: true } },
    { id: 'kimi-coding', name: 'Kimi', auth: { oauth: true } },
    { id: 'example', name: 'Example', auth: { oauth: true } },
    { id: 'anthropic', name: 'Anthropic', auth: { apiKey: true, oauth: true } },
  ];
  const runtime = {
    async refresh() {},
    getProviders: () => providers,
    getProvider: id => providers.find(provider => provider.id === id),
    getProviderAuthStatus: () => ({ configured: true, source: 'stored' }),
    listCredentials: async () => [],
    getModels: id => [{ id: `${id}-model`, provider: id, contextWindow: 1 }],
  };
  const pi = new PiLogin({
    source: { locate: () => ({ entry: '/fake/index.js' }) },
    importModule: async () => ({ ModelRuntime: { create: async () => runtime } }),
  });
  const listed = await pi.listProviders();
  assert.deepEqual(Object.fromEntries(listed.providers.map(provider => [provider.id, provider.authTypes])), {
    openai: ['api_key', 'oauth'],
    'openai-codex': ['oauth'],
    'kimi-coding': ['oauth'],
    example: ['oauth'],
    anthropic: ['api_key'],
  });
  for (const provider of ['openai', 'openai-codex', 'kimi-coding', 'example']) {
    assert.equal((await pi.login(provider, 'oauth', {})).pi.provider, provider);
  }
});

test('OpenAI oauth confirms credential-type replacement and reuses Pi device identity', async () => {
  const provider = { id: 'openai', name: 'OpenAI', auth: { apiKey: true, oauth: true } };
  const models = [
    { id: 'gpt-5', provider: 'openai', contextWindow: 1 },
    { id: 'gpt-6-astra', provider: 'openai', contextWindow: 1 },
  ];
  let credentialType = 'api_key';
  const calls = [];
  const runtime = {
    async refresh() {},
    getProvider: () => provider,
    getProviderAuthStatus: () => ({ configured: true, source: 'stored' }),
    listCredentials: async () => [{ providerId: 'openai', type: credentialType }],
    getModels: () => models,
    async login(providerId, authType, _interaction, options) {
      calls.push({ providerId, authType, agentName: options.agentName,
        deviceIds: [options.getDeviceId(), options.getDeviceId()] });
      credentialType = authType;
    },
  };
  let creates = 0;
  const pi = new PiLogin({
    source: { locate: () => ({ entry: '/fake/index.js' }) },
    importModule: async () => ({
      ModelRuntime: { create: async () => runtime },
      SettingsManager: { create: () => { creates += 1; return { getOrCreateDeviceId: () => 'pi-device-123' }; } },
    }),
  });
  const answers = ['replace'];
  const interaction = { prompt: async () => answers.shift() };
  const first = await pi.login('openai', 'oauth', interaction);
  await pi.login('openai', 'oauth', interaction, undefined, { replace: true });
  assert.equal(first.pi.model, 'gpt-6-astra');
  assert.deepEqual(calls, [
    { providerId: 'openai', authType: 'oauth', agentName: 'mousecrew', deviceIds: ['pi-device-123', 'pi-device-123'] },
    { providerId: 'openai', authType: 'oauth', agentName: 'mousecrew', deviceIds: ['pi-device-123', 'pi-device-123'] },
  ]);
  assert.equal(creates, 1);

  credentialType = 'api_key';
  await assert.rejects(pi.login('openai', 'oauth', { prompt: async () => 'cancel' }), error => error.code === 'login_cancelled');
  assert.equal(calls.length, 2, 'a rejected type switch never reaches Pi login');
});

test('OpenAI oauth callback travels through the HTTP login prompt into Pi', async t => {
  const callback = 'http://localhost:1455/auth/callback?code=fake-code&state=fake-state';
  const provider = { id: 'openai', name: 'OpenAI', auth: { apiKey: true, oauth: true } };
  let received = null;
  let loginOptions = null;
  const runtime = {
    async refresh() {},
    getProvider: () => provider,
    getProviderAuthStatus: () => ({ configured: false, source: null }),
    getModels: () => [{ id: 'gpt-6-astra', provider: 'openai', contextWindow: 1 }],
    async login(_providerId, _authType, interaction, options) {
      loginOptions = options;
      interaction.notify({ type: 'auth_url', url: 'https://auth.openai.com/oauth/authorize?fixture=1' });
      received = await interaction.prompt({ type: 'manual_code', message: 'Paste the callback URL' });
    },
  };
  const pi = new PiLogin({
    source: { locate: () => ({ entry: '/fake/index.js', authDir: '/fake/auth' }) },
    importModule: async () => ({
      ModelRuntime: { create: async () => runtime },
      SettingsManager: { create: () => ({ getOrCreateDeviceId: () => 'pi-device-route' }) },
    }),
  });
  const { service } = makeService({ pi });
  const api = await startHttp(t, service);
  const started = await api.call('POST', '/api/login', {
    workspaceId: 'desk', displayName: 'OpenAI', provider: 'openai', authType: 'oauth',
  });
  assert.equal(started.status, 202);
  await waitFor(() => service.state().active?.prompts.length === 1);
  const prompt = service.state().active.prompts[0];
  assert.equal(prompt.prompt.type, 'manual_code');
  assert.deepEqual(await api.call('POST', `/api/login/prompts/${prompt.promptId}`, { value: callback }), {
    status: 200, body: { ok: true },
  });
  await waitFor(() => service.state().last?.type === 'login_completed');
  assert.equal(received, callback);
  assert.equal(loginOptions.agentName, 'mousecrew');
  assert.equal(loginOptions.getDeviceId(), 'pi-device-route');
});

test('installed Pi contains the OpenAI and Codex defaults and new 1.4 models', async () => {
  const piPath = path.resolve(__dirname, '../desktop/node_modules/@earendil-works/pi-coding-agent/dist/index.js');
  const installed = await import(pathToFileURL(piPath).href);
  const installedRuntime = await installed.ModelRuntime.create({ modelsPath: null, refreshOnCreate: false });
  const models = installedRuntime.getModels('openai-codex');
  for (const id of ['gpt-6-astra', 'gpt-6-luna', 'gpt-6-sol', 'gpt-6.1-sol']) {
    assert.ok(models.some(model => model.id === id), `installed Pi is missing ${id}`);
  }
  assert.ok(installedRuntime.getModels('openai').some(model => model.id === 'gpt-6-astra'));
  const provider = installedRuntime.getProvider('openai-codex');
  const runtime = {
    async refresh() {},
    getProvider: () => provider,
    getProviderAuthStatus: () => ({ configured: true, source: 'stored' }),
    getModels: () => models,
  };
  const pi = new PiLogin({
    source: { locate: () => ({ entry: '/fake/index.js' }) },
    importModule: async () => ({ ModelRuntime: { create: async () => runtime } }),
  });
  assert.equal((await pi.login('openai-codex', 'oauth', {})).pi.model, 'gpt-6-astra');
});

test('Pi native-window lookup awaits the one model source and returns unknown on missing metadata', async () => {
  let release;
  const loading = new Promise(resolve => { release = resolve; });
  let imports = 0;
  const models = [
    { provider: 'deepseek', id: 'deepseek-flash', contextWindow: 1_000_000 },
    { provider: 'kimi-coding', id: 'k3', contextWindow: 1_048_576 },
    { provider: 'kimi-coding', id: 'k3-256k', contextWindow: 262_144 },
    { provider: 'openai-codex', id: 'gpt-5.5', contextWindow: 272_000 },
  ];
  const pi = new PiLogin({
    source: { locate: () => ({ entry: '/fake/index.js' }) },
    importModule: async () => {
      imports++;
      await loading;
      return { ModelRuntime: { create: async () => ({
        async refresh() {},
        getProvider: id => models.some(model => model.provider === id),
        getModels: id => models.filter(model => model.provider === id),
      }) } };
    },
  });
  let settled = false;
  const first = pi.modelContextWindow('deepseek', 'deepseek-flash').then(value => { settled = true; return value; });
  const listed = pi.listModels('deepseek');
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(settled, false, 'loading is not reported as unknown');
  release();
  assert.equal(await first, 1_000_000);
  assert.equal((await listed)[0].contextWindow, 1_000_000);
  for (const model of models) assert.equal(await pi.modelContextWindow(model.provider, model.id), model.contextWindow);
  assert.equal(await pi.modelContextWindow('missing', 'model'), null);
  assert.equal(await pi.modelContextWindow('deepseek', 'missing'), null);
  assert.equal(imports, 1);
  for (const source of [
    { locate: () => null },
    { locate: () => { throw new Error('missing package'); } },
  ]) {
    const missing = new PiLogin({ source });
    assert.equal(await missing.modelContextWindow('deepseek', 'deepseek-flash'), null);
  }
});

test('Pi package discovery resolves a PATH symlink and App fields only in App context', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mousecrew-login-pi-package-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const packageDir = path.join(root, 'lib', 'node_modules', '@earendil-works', 'pi-coding-agent');
  const binDir = path.join(root, 'bin');
  fs.mkdirSync(path.join(packageDir, 'dist', 'bundle'), { recursive: true });
  fs.mkdirSync(binDir);
  fs.writeFileSync(path.join(packageDir, 'package.json'), JSON.stringify({
    name: '@earendil-works/pi-coding-agent', version: '9.9.9',
  }));
  fs.writeFileSync(path.join(packageDir, 'dist', 'index.js'), 'export const ModelRuntime = {};\n');
  const cli = path.join(packageDir, 'dist', 'bundle', 'cli.js');
  fs.writeFileSync(cli, '#!/usr/bin/env node\n', { mode: 0o755 });
  fs.symlinkSync(cli, path.join(binDir, 'pi'));

  const rogue = {
    PATH: binDir,
    [APP_PI_ENV.entry]: '/rogue/entry',
    [APP_PI_ENV.cli]: '/rogue/cli',
    [APP_PI_ENV.executable]: '/rogue/electron',
    [APP_PI_ENV.authDir]: '/rogue/auth',
  };
  assert.deepEqual(new PiPackage({ env: rogue }).locate(), {
    entry: fs.realpathSync(path.join(packageDir, 'dist', 'index.js')),
    command: fs.realpathSync(cli),
    version: '9.9.9',
    appContext: false,
  });
  assert.equal(packageDirectoryForCommand(['pi'], binDir), fs.realpathSync(packageDir));
  assert.equal(packageDirectoryForCommand([cli], ''), fs.realpathSync(packageDir));
  assert.equal(
    packageDirectoryForCommand([path.relative(root, cli)], '', fs, root),
    fs.realpathSync(packageDir),
  );
  const app = new PiPackage({ appContext: true, env: {
    [APP_PI_ENV.entry]: path.join(packageDir, 'dist', 'index.js'),
    [APP_PI_ENV.cli]: cli,
    [APP_PI_ENV.executable]: process.execPath,
    [APP_PI_ENV.authDir]: path.join(root, 'auth'),
  } }).locate();
  assert.equal(app.appContext, true);
  assert.equal(app.cli, cli);
  assert.equal(app.authDir, path.join(root, 'auth'));
});

test('Claude lookup uses backend PATH, then an available login shell, then fixed paths without inventing zsh', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mousecrew-login-claude-path-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const bin = path.join(root, 'bin');
  fs.mkdirSync(bin);
  const direct = path.join(bin, 'claude');
  fs.writeFileSync(direct, '', { mode: 0o755 });
  let shellCalls = 0;
  const locator = new ClaudeExecutable({
    platform: 'linux',
    env: { PATH: bin }, homeDir: root,
    execFileImpl: () => { shellCalls += 1; },
    accessImpl: candidate => {
      if (!candidate.startsWith(root)) throw Object.assign(new Error('missing'), { code: 'ENOENT' });
      return fs.accessSync(candidate, fs.constants.X_OK);
    },
  });
  assert.equal(await locator.locate(), direct);
  assert.equal(shellCalls, 0);

  fs.unlinkSync(direct);
  assert.equal(await locator.locate(), null);
  assert.equal(shellCalls, 0, 'SHELL unset skips login-shell lookup');

  const shellChild = new EventEmitter();
  shellChild.signals = [];
  shellChild.kill = signal => shellChild.signals.push(signal);
  const shellLocator = new ClaudeExecutable({
    platform: 'linux',
    env: { PATH: '', SHELL: '/fake/shell' }, homeDir: root,
    accessImpl: candidate => {
      if (candidate !== '/fake/shell') throw Object.assign(new Error('missing'), { code: 'ENOENT' });
    },
    execFileImpl: () => shellChild,
  });
  const controller = new AbortController();
  const locating = shellLocator.locate(controller.signal);
  controller.abort();
  assert.deepEqual(shellChild.signals, ['SIGKILL']);
  assert.equal(await locating, null);
  shellLocator.destroy();
  shellChild.emit('close');
  assert.equal(shellLocator.children.size, 0);
});

test('Claude lookup on Windows takes only claude.exe from PATH and the user-profile fallback', async (t) => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'mousecrew-login-claude-windows-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const home = path.join(root, 'home');
  const first = path.join(root, 'first');
  const second = path.join(root, 'second');
  for (const directory of [home, path.join(home, '.local', 'bin'), first, second]) fs.mkdirSync(directory, { recursive: true });
  const write = (file) => fs.writeFileSync(file, '', { mode: 0o755 });
  const locator = ({ path: pathValue = `${first}${path.delimiter}${second}`, shell = null } = {}) => new ClaudeExecutable({
    platform: 'win32', env: { PATH: pathValue, ...(shell ? { SHELL: shell } : {}) }, homeDir: home,
    accessImpl: candidate => {
      if (candidate === '/fake/shell') return;
      return fs.accessSync(candidate, fs.constants.X_OK);
    },
    execFileImpl: () => { throw new Error('Windows must not start a login shell'); },
  });

  write(path.join(second, 'claude.exe'));
  write(path.join(first, 'claude.cmd'));
  assert.equal(await locator().locate(), path.join(second, 'claude.exe'), 'claude.cmd in the first entry is skipped');
  write(path.join(first, 'claude.ps1'));
  write(path.join(first, 'claude.bat'));
  write(path.join(first, 'claude'));
  assert.equal(await locator().locate(), path.join(second, 'claude.exe'), 'cmd, bat, ps1 and extension-less claude are skipped');

  fs.rmSync(path.join(second, 'claude.exe'));
  assert.equal(await locator().locate(), null, 'nothing on PATH and no fallback');
  assert.equal(await locator({ path: '', shell: '/fake/shell' }).locate(), null, 'SHELL is set but no shell process is started');

  write(path.join(home, '.local', 'bin', 'claude.exe'));
  assert.equal(await locator({ path: '' }).locate(), path.join(home, '.local', 'bin', 'claude.exe'));
  assert.equal(await locator({ path: `${first}${path.delimiter}${second}` }).locate(), path.join(home, '.local', 'bin', 'claude.exe'));

  fs.unlinkSync(path.join(home, '.local', 'bin', 'claude.exe'));
  write(path.join(home, '.local', 'bin', 'claude'));
  assert.equal(await locator({ path: '' }).locate(), null, 'the fallback without .exe does not count');

  const destroyed = locator({ path: second });
  destroyed.destroy();
  assert.equal(await destroyed.locate(), null);
});

test('Claude login leaves the default environment alone and isolates an alternate account', async () => {
  const statusCalls = [];
  const authCalls = [];
  const statusChild = fakeChild();
  const claude = new ClaudeLogin({
    locator: { locate: async () => '/fake/claude', destroy() {} },
    execFileImpl: (_command, args, options, callback) => {
      statusCalls.push({ args, options });
      callback(null, '{"loggedIn":true,"email":"account@example.test"}');
      return statusChild;
    },
    spawnImpl: (...args) => { authCalls.push(args); return fakeChild(); },
  });
  const signal = new AbortController().signal;
  const defaultResult = await claude.login({ signal }, null);
  assert.deepEqual(defaultResult, { runner: 'claude', cliCommand: '/fake/claude' });
  assert.equal(Object.hasOwn(statusCalls[0].options, 'env'), false);
  assert.equal(authCalls.length, 0);
  statusChild.emit('close');

  const defaultAuth = fakeChild();
  let defaultLoginOptions;
  const defaultNotLogged = new ClaudeLogin({
    locator: { locate: async () => '/fake/claude', destroy() {} },
    execFileImpl: (_command, _args, _options, callback) => {
      callback(null, '{"loggedIn":false}');
      return fakeChild();
    },
    spawnImpl: (_command, _args, options) => {
      defaultLoginOptions = options;
      process.nextTick(() => defaultAuth.emit('close', 0));
      return defaultAuth;
    },
  });
  const defaultLoginResult = await defaultNotLogged.login({ signal }, null);
  assert.deepEqual(defaultLoginResult, { runner: 'claude', cliCommand: '/fake/claude' });
  assert.equal(Object.hasOwn(defaultLoginOptions, 'env'), false);
  defaultNotLogged.destroy();

  const accountDir = '/tmp/mousecrew-account-test';
  const accountStatus = fakeChild();
  const accountAuth = fakeChild();
  let statusIndex = 0;
  const isolated = new ClaudeLogin({
    locator: { locate: async () => '/fake/claude', destroy() {} },
    execFileImpl: (_command, _args, options, callback) => {
      statusIndex++;
      callback(null, statusIndex === 1 ? '{"loggedIn":false}' : '{"loggedIn":true}');
      return accountStatus;
    },
    spawnImpl: (_command, _args, options) => {
      authCalls.push({ options });
      process.nextTick(() => accountAuth.emit('close', 0));
      return accountAuth;
    },
  });
  const accountResult = await isolated.login({ signal }, accountDir);
  assert.deepEqual(accountResult, {
    runner: 'claude', cliCommand: '/fake/claude', claudeHome: accountDir,
  });
  assert.equal(statusCalls.length, 1);
  assert.equal(authCalls.at(-1).options.env.CLAUDE_CONFIG_DIR, accountDir);
  accountStatus.emit('close');
  const reusedAccount = await isolated.login({ signal }, accountDir);
  assert.deepEqual(reusedAccount, accountResult);
  assert.equal(authCalls.length, 1);
  isolated.destroy();
  claude.destroy();
});

test('LoginService lists alternate Claude accounts and passes their home to new windows', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mousecrew-claude-accounts-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const claudeAccountsDir = path.join(root, 'claude-accounts');
  const calls = { providers: [], logins: [], windows: [] };
  const completed = [];
  const claude = {
    destroyed: false,
    async provider(configDir = null) {
      calls.providers.push(configDir);
      return {
        id: 'claude', name: 'Claude', authTypes: ['oauth'], installed: true,
        loggedIn: Boolean(configDir), email: configDir ? 'other@example.test' : 'default@example.test',
        orgName: 'Example Org', subscriptionType: 'max',
      };
    },
    async login(_interaction, configDir = null) {
      calls.logins.push(configDir);
      return {
        runner: 'claude', cliCommand: '/fake/claude',
        ...(configDir ? { claudeHome: configDir } : {}),
      };
    },
    destroy() { this.destroyed = true; },
  };
  const { service } = makeService({
    claude, claudeAccountsDir, accountIdFactory: () => 'fixed',
    completed: event => completed.push(event),
    fetchImpl: async (_url, options = {}) => {
      calls.windows.push(JSON.parse(options.body));
      return response({ id: `window-${calls.windows.length}` }, 201);
    },
  });
  const before = await service.listProviders();
  assert.deepEqual(before.providers.find(provider => provider.id === 'claude').accounts, []);

  await service.startLogin({ workspaceId: 'desk', displayName: 'Claude', provider: 'claude', authType: 'oauth' });
  await waitFor(() => service.state().last?.type === 'login_completed');
  assert.deepEqual(calls.logins, [null]);
  assert.equal(Object.hasOwn(calls.windows[0], 'claudeHome'), false);

  await service.startLogin({
    workspaceId: 'desk', displayName: 'Claude', provider: 'claude', authType: 'oauth', claudeAccountId: 'new',
  });
  await waitFor(() => service.state().active === null && service.state().last?.loginId === 'login-2');
  const accountDir = path.join(claudeAccountsDir, 'account-fixed');
  assert.deepEqual(calls.logins, [null, accountDir]);
  assert.equal(calls.windows[1].claudeHome, accountDir);
  assertPrivateFile(accountDir, () => assert.equal(fs.statSync(accountDir).mode & 0o777, 0o700));

  const listed = await service.listProviders();
  assert.deepEqual(listed.providers.find(provider => provider.id === 'claude').accounts, [{
    id: 'account-fixed', name: 'other@example.test', loggedIn: true,
    email: 'other@example.test', orgName: 'Example Org', subscriptionType: 'max',
  }]);

  await service.startLogin({
    workspaceId: 'desk', displayName: 'Claude', provider: 'claude', authType: 'oauth', claudeAccountId: 'account-fixed',
  });
  await waitFor(() => service.state().active === null && service.state().last?.loginId === 'login-3');
  assert.deepEqual(calls.logins, [null, accountDir, accountDir]);
  assert.deepEqual(completed, [
    { provider: 'claude', configDir: null },
    { provider: 'claude', configDir: accountDir },
    { provider: 'claude', configDir: accountDir },
  ]);
  service.destroy();
});

test('Claude 沿用：勾了在开窗前把默认号设置拷进号文件夹，列表带 inherited；不勾不拷', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mousecrew-inherit-login-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const defaultHome = path.join(root, 'default');
  fs.mkdirSync(path.join(defaultHome, 'agents'), { recursive: true });
  fs.writeFileSync(path.join(defaultHome, 'settings.json'), '{"theme":"dark"}\n');
  fs.writeFileSync(path.join(defaultHome, 'agents/a.md'), 'agent\n');
  const previous = process.env.CLAUDE_CONFIG_DIR;
  process.env.CLAUDE_CONFIG_DIR = defaultHome;
  t.after(() => { if (previous === undefined) delete process.env.CLAUDE_CONFIG_DIR; else process.env.CLAUDE_CONFIG_DIR = previous; });
  const claudeAccountsDir = path.join(root, 'claude-accounts');
  const calls = [];
  let accountSerial = 0;
  const { service } = makeService({
    claude: {
      async provider() { return { id: 'claude', authTypes: ['oauth'], installed: true, loggedIn: true }; },
      async login(_interaction, configDir) { return { runner: 'claude', cliCommand: '/fake/claude', ...(configDir ? { claudeHome: configDir } : {}) }; },
      destroy() {},
    },
    claudeAccountsDir, accountIdFactory: () => `fixed-${++accountSerial}`,
    fetchImpl: async (_url, options = {}) => {
      calls.push(JSON.parse(options.body));
      return response({ id: 'window-created' }, 201);
    },
  });
  await service.startLogin({ workspaceId: 'desk', displayName: 'Claude', provider: 'claude', authType: 'oauth', claudeAccountId: 'new', inheritClaudeSettings: true });
  await waitFor(() => service.state().last?.type === 'login_completed');
  const accountDir = path.join(claudeAccountsDir, 'account-fixed-1');
  assert.equal(fs.readFileSync(path.join(accountDir, 'settings.json'), 'utf8'), '{"theme":"dark"}\n');
  assert.equal(fs.readFileSync(path.join(accountDir, 'agents/a.md'), 'utf8'), 'agent\n');
  assert.ok(fs.existsSync(path.join(accountDir, '.mousecrew-inherit.json')));
  assert.equal(calls[0].claudeHome, accountDir);
  assert.equal(service.state().last.inheritWarning, undefined);

  fs.writeFileSync(path.join(accountDir, 'settings.json'), '{"theme":"light"}\n');
  fs.writeFileSync(path.join(defaultHome, 'agents/a.md'), 'agent 改\n');
  fs.writeFileSync(path.join(defaultHome, 'settings.json'), '{"theme":"dark2"}\n');
  await service.startLogin({ workspaceId: 'desk', displayName: 'Claude', provider: 'claude', authType: 'oauth', claudeAccountId: 'account-fixed-1', inheritClaudeSettings: true });
  await waitFor(() => service.state().active === null && service.state().last?.loginId === 'login-2');
  assert.equal(fs.readFileSync(path.join(accountDir, 'settings.json'), 'utf8'), '{"theme":"light"}\n');
  assert.equal(fs.readFileSync(path.join(accountDir, 'agents/a.md'), 'utf8'), 'agent 改\n');
  assert.match(service.state().last.inheritWarning, /这个号自己改过/);

  await service.startLogin({ workspaceId: 'desk', displayName: 'Claude', provider: 'claude', authType: 'oauth', claudeAccountId: 'new' });
  await waitFor(() => service.state().active === null && service.state().last?.loginId === 'login-3');
  assert.deepEqual(fs.readdirSync(path.join(claudeAccountsDir, 'account-fixed-2')), []);

  const accounts = (await service.listProviders()).providers.find(provider => provider.id === 'claude').accounts;
  assert.deepEqual(accounts.map(({ id, inherited }) => [id, inherited]), [['account-fixed-1', true], ['account-fixed-2', undefined]]);
  await assert.rejects(
    () => service.startLogin({ workspaceId: 'desk', provider: 'claude', authType: 'oauth', inheritClaudeSettings: true }),
    /requires a Claude account/,
  );
  service.destroy();
});

test('Claude login completion releases the account before a busy window replacement fails', async () => {
  const owner = new ClaudeLoginExpiry({
    provider: async () => ({ loggedIn: false }), notify: async () => {},
    clock: { setTimeout: () => ({ unref() {} }), clearTimeout() {} },
  });
  const config = {
    id: 'busy', displayName: 'Busy', runner: 'claude', transport: 'local',
    claudeHomeExplicit: false, claudeHome: '/unused/default',
  };
  const login = owner.register(config, () => {});
  login.required('Login expired');
  const { service } = makeService({
    completed: ({ configDir }) => owner.complete(configDir),
    fetchImpl: async () => response({ error: 'agent busy', code: 'agent_busy' }, 409),
  });
  await service.startLogin({
    workspaceId: 'desk', windowId: 'busy', provider: 'claude', authType: 'oauth',
  });
  await waitFor(() => service.state().last?.type === 'login_error');
  assert.equal(service.state().last.code, 'window_failed');
  assert.equal(service.state().last.window.code, 'agent_busy');
  assert.equal(login.locked(), false, 'successful credentials release the account before replace');
  service.destroy();
});

test('relogin HTTP uses the selected Claude account without creating or replacing a window', async (t) => {
  const account = path.join(os.tmpdir(), 'mousecrew-relogin-account');
  const other = path.join(os.tmpdir(), 'mousecrew-relogin-other');
  const configs = new Map([
    ['a', { id: 'a', displayName: 'A', runner: 'claude', transport: 'local', claudeHomeExplicit: true, claudeHome: account }],
    ['b', { id: 'b', displayName: 'B', runner: 'claude', transport: 'local', claudeHomeExplicit: true, claudeHome: path.join(account, '.') }],
    ['other', { id: 'other', displayName: 'Other', runner: 'claude', transport: 'local', claudeHomeExplicit: true, claudeHome: other }],
  ]);
  const owner = new ClaudeLoginExpiry({
    provider: async () => ({ loggedIn: false }), notify: async () => {},
    clock: { setTimeout: () => ({ unref() {} }), clearTimeout() {} },
  });
  const handles = new Map([...configs].map(([id, config]) => [id, owner.register(config, () => {})]));
  for (const handle of handles.values()) handle.required('Login expired');
  const loginDirs = [];
  let fetchCalls = 0;
  const { service } = makeService({
    claude: {
      async provider() { return { id: 'claude', authTypes: ['oauth'] }; },
      async login(_interaction, configDir) { loginDirs.push(configDir); return { runner: 'claude' }; },
      destroy() {},
    },
    completed: ({ configDir }) => owner.complete(configDir),
    windowConfig: id => configs.get(id) || null,
    configDirForWindow: config => owner.configDir(config),
    fetchImpl: async () => { fetchCalls++; return response({ ok: true }); },
  });
  const beforeCount = configs.size;
  const { call } = await startHttp(t, service);
  const started = await call('POST', '/api/login/relogin', { windowId: 'a' });
  assert.equal(started.status, 202);
  await waitFor(() => service.state().last?.loginId === started.body.loginId);
  assert.deepEqual(service.state().last, {
    type: 'login_completed', ok: true, windowId: 'a', relogin: true,
    loginId: started.body.loginId,
  });
  assert.deepEqual(loginDirs, [path.resolve(account)]);
  assert.equal(handles.get('a').locked(), false);
  assert.equal(handles.get('b').locked(), false);
  assert.equal(handles.get('other').locked(), true);
  assert.equal(configs.size, beforeCount);
  assert.equal(fetchCalls, 0, 'relogin does not call create/replace HTTP');

  const unlocked = await call('POST', '/api/login/relogin', { windowId: 'a' });
  assert.equal(unlocked.status, 202, 'an unlocked Claude window may still relogin');
  await waitFor(() => service.state().last?.loginId === unlocked.body.loginId);
  assert.deepEqual(loginDirs, [path.resolve(account), path.resolve(account)]);
  assert.equal(fetchCalls, 0);
});

test('startLogin passes replace through to the pi login and validates its type', async () => {
  const seen = [];
  const { service } = makeService({
    pi: {
      async listProviders() { return { pi: { available: true, version: '0.87.0' }, providers: [] }; },
      async listModels() { return []; },
      async login(provider, authType, interaction, modelId, options) {
        seen.push({ provider, authType, modelId, options });
        return { runner: 'pi', pi: { provider, model: 'm' } };
      },
    },
  });
  await service.startLogin({ ...loginArgs(), replace: true });
  await waitFor(() => service.state().last?.type === 'login_completed');
  assert.deepEqual(seen, [{ provider: 'example', authType: 'api_key', modelId: undefined, options: { replace: true } }]);
  await assert.rejects(service.startLogin({ ...loginArgs(), replace: 'yes' }), TypeError);
  assert.equal(seen.length, 1); // invalid replace never reached pi
});

test('login owner covers idle, busy, prompt answer/cancel, success, failure, stale cancel, and window failure', async () => {
  const { service, events, answers } = makeService();
  assert.deepEqual(service.state(), { active: null, last: null, links: [] });
  assert.equal(service.respondPrompt('absent', 'x'), false);
  assert.equal(service.cancelPrompt('absent'), false);
  assert.equal(service.cancelLogin('absent'), false);

  const first = await service.startLogin(loginArgs());
  assert.equal(first, 'login-1');
  await assert.rejects(service.startLogin(loginArgs()), error => (
    error.code === 'login_in_progress' && error.loginId === first
  ));
  await waitFor(() => service.state().active?.prompts.length === 1);
  const snapshot = service.state();
  assert.deepEqual(snapshot.active.notifications, [{ type: 'auth_url', url: 'https://login.example/authorize' }]);
  assert.deepEqual(snapshot.links, ['https://login.example/authorize']);
  assert.equal(service.respondPrompt(snapshot.active.prompts[0].promptId, 'literal-secret'), true);
  await waitFor(() => service.state().last?.type === 'login_completed');
  assert.deepEqual(answers, ['literal-secret']);
  assert.equal(service.state().active, null);

  const cancelled = await service.startLogin(loginArgs());
  await waitFor(() => service.state().active?.prompts.length === 1);
  assert.equal(service.cancelLogin(first), false, 'an old id cannot cancel the new login');
  assert.equal(service.cancelPrompt(service.state().active.prompts[0].promptId), true);
  await waitFor(() => service.state().last?.loginId === cancelled);
  assert.equal(service.state().last.type, 'login_cancelled');

  await service.startLogin(loginArgs('failed'));
  await waitFor(() => service.state().last?.loginId === 'login-3');
  assert.deepEqual(service.state().last, {
    type: 'login_error', code: 'login_failed', message: 'Login failed: Error', loginId: 'login-3',
  });

  await service.startLogin(loginArgs('missing'));
  await waitFor(() => service.state().last?.loginId === 'login-4');
  assert.equal(service.state().last.code, 'pi_not_found');

  await service.startLogin({ ...loginArgs(), displayName: 'Fail window' });
  await waitFor(() => service.state().active?.prompts.length === 1);
  service.respondPrompt(service.state().active.prompts[0].promptId, 'key');
  await waitFor(() => service.state().last?.loginId === 'login-5');
  assert.deepEqual(service.state().last.window, {
    error: '这个工作区已经有鼠了', code: 'locked_workspace_occupied',
  });
  assert.equal(service.state().last.code, 'window_failed');

  for (const displayName of ['No JSON', 'No server']) {
    await service.startLogin({ ...loginArgs(), displayName });
    await waitFor(() => service.state().active?.prompts.length === 1);
    service.respondPrompt(service.state().active.prompts[0].promptId, 'key');
    await waitFor(() => service.state().last?.loginId === `login-${displayName === 'No JSON' ? 6 : 7}`);
    assert.deepEqual(service.state().last, {
      type: 'login_error', code: 'window_failed', message: 'Window setup failed.',
      window: {}, loginId: `login-${displayName === 'No JSON' ? 6 : 7}`,
    });
  }
  assert.ok(events.every(event => !JSON.stringify(event).includes('literal-secret')));
});

test('locked create, replacement, Claude installed/missing, and explicit cancel settle through the same state owner', async () => {
  const replaced = [];
  const claude = {
    mode: 'ok', destroyed: false,
    async provider() {
      return { id: 'claude', name: 'Claude', authTypes: ['oauth'], installed: this.mode !== 'missing', loggedIn: false };
    },
    async login() {
      if (this.mode === 'missing') throw Object.assign(new Error('missing'), {
        code: 'claude_not_installed', installUrl: 'https://install.example/',
      });
      if (this.mode === 'failed') throw new Error('raw claude output must not escape');
      return { runner: 'claude', cliCommand: '/fake/claude' };
    },
    destroy() { this.destroyed = true; },
  };
  const { service } = makeService({
    claude,
    fetchImpl: async (url, options = {}) => {
      const pathname = new URL(url).pathname;
      if (pathname === '/api/workspaces') {
        return response({ workspaces: [{ id: 'desk', displayName: 'Desk', lockedMouse: true }] });
      }
      if (pathname === '/api/workspaces/desk/windows') return response({ id: 'locked-window' }, 201);
      if (pathname === '/api/agents/existing/mouse') {
        replaced.push(JSON.parse(options.body));
        return response({ ok: true });
      }
      throw new Error(`unexpected ${pathname}`);
    },
  });
  await service.startLogin({ workspaceId: 'desk' });
  await waitFor(() => service.state().last?.loginId === 'login-1');
  assert.equal(service.state().last.windowId, 'locked-window');

  await service.startLogin({
    workspaceId: 'desk', windowId: 'existing', provider: 'claude', authType: 'oauth',
  });
  await waitFor(() => service.state().last?.loginId === 'login-2');
  assert.deepEqual(replaced, [{ runner: 'claude', cliCommand: '/fake/claude' }]);

  claude.mode = 'missing';
  await service.startLogin({ workspaceId: 'desk', provider: 'claude', authType: 'oauth' });
  await waitFor(() => service.state().last?.loginId === 'login-3');
  assert.equal(service.state().last.code, 'claude_not_installed');
  assert.deepEqual(service.state().links, ['https://install.example/']);

  claude.mode = 'failed';
  await service.startLogin({ workspaceId: 'desk', provider: 'claude', authType: 'oauth' });
  await waitFor(() => service.state().last?.loginId === 'login-4');
  assert.equal(service.state().last.code, 'login_failed');
  assert.equal(JSON.stringify(service.state()).includes('raw claude output'), false);

  const pendingPi = {
    listProviders: async () => ({ pi: { available: true, version: 'x' }, providers: [] }),
    listModels: async () => [],
    login: async (_provider, _authType, interaction) => new Promise((_resolve, reject) => {
      interaction.signal.addEventListener('abort', () => reject(Object.assign(new Error('cancel'), { code: 'login_cancelled' })), { once: true });
    }),
  };
  const pending = makeService({ pi: pendingPi, claude }).service;
  const id = await pending.startLogin(loginArgs());
  assert.equal(pending.cancelLogin(id), true);
  assert.equal(pending.state().active, null);
  assert.equal(pending.state().last.type, 'login_cancelled');
  pending.destroy();
  assert.equal(claude.destroyed, true);
});

test('Kiro models and its login row come from the Kiro owner', async () => {
  const asked = [];
  const { service } = makeService({
    pi: {
      async listProviders() {
        return {
          pi: { available: true, version: '0.87.0' },
          providers: [{
            id: 'example', name: 'Example', authTypes: ['api_key'], loggedIn: false, authSource: null,
          }],
        };
      },
      async listModels(provider) { asked.push(provider); return [{ id: 'pi-model', name: 'Pi model' }]; },
    },
    acp: {
      kiro: {
        async provider() { return { id: 'kiro', name: 'Kiro', authTypes: ['oauth'], credential: 'kiro', installed: true, loggedIn: true, command: '/fake/kiro-cli' }; },
        async listModels() {
          asked.push('kiro');
          return [{ id: 'auto', name: 'auto', thinkingLevels: [], contextWindow: 1_000_000 }];
        },
      },
    },
  });
  assert.deepEqual(await service.listProviders(), {
    pi: { available: true, version: '0.87.0' },
    providers: [
      { id: 'example', name: 'Example', authTypes: ['api_key'], loggedIn: false, authSource: null },
      {
        id: 'claude', name: 'Claude', authTypes: ['oauth'], installed: true, loggedIn: false,
        credential: 'claude', accounts: [],
      },
      { id: 'kiro', name: 'Kiro', authTypes: ['oauth'], credential: 'kiro', installed: true, loggedIn: true, command: '/fake/kiro-cli' },
    ],
  });
  assert.deepEqual(await service.listModels('kiro'), [
    { id: 'auto', name: 'auto', thinkingLevels: [], contextWindow: 1_000_000 },
  ]);
  assert.deepEqual(asked, ['kiro']);
  assert.deepEqual(await service.listModels('example'), [{ id: 'pi-model', name: 'Pi model' }]);
  assert.deepEqual(asked, ['kiro', 'example']);
  service.destroy();
});

test('provider list cut off by server shutdown answers 503 server_stopping; other failures stay 500', async (t) => {
  let failure;
  const service = { async listProviders() { throw failure; }, destroy() {} };
  const { call } = await startHttp(t, service);
  failure = Object.assign(new Error('Login cancelled.'), { code: 'login_cancelled' });
  assert.deepEqual(await call('GET', '/api/login/providers'), {
    status: 503, body: { error: 'the server is stopping', code: 'server_stopping' },
  });
  failure = new Error('catalog unreadable');
  assert.deepEqual(await call('GET', '/api/login/providers'), {
    status: 500, body: { error: 'login providers are unavailable' },
  });
});

test('all login HTTP surfaces require a token; SSE disconnect keeps the login and reconnect starts from state', async (t) => {
  const { service } = makeService();
  const { base, call } = await startHttp(t, service);
  const unauthorized = [
    ['GET', '/api/login/providers'],
    ['GET', '/api/login/models?provider=example'],
    ['POST', '/api/login/providers', {}],
    ['PUT', '/api/login/providers/example', {}],
    ['DELETE', '/api/login/providers/example'],
    ['POST', '/api/login/models/probe', {}],
    ['POST', '/api/login', loginArgs()],
    ['POST', '/api/login/relogin', { windowId: 'claude' }],
    ['GET', '/api/login/events'],
    ['GET', '/api/login/state'],
    ['POST', '/api/login/prompts/nope', { value: 'x' }],
    ['DELETE', '/api/login/prompts/nope'],
    ['DELETE', '/api/login/nope'],
  ];
  for (const [method, route, body] of unauthorized) {
    assert.equal((await call(method, route, body, null)).status, 401, `${method} ${route}`);
  }

  assert.deepEqual((await call('GET', '/api/login/providers')).body.pi, {
    available: true, version: '0.87.0',
  });
  assert.equal((await call('GET', '/api/login/models?provider=example')).body.models.length, 1);
  assert.equal((await call('POST', '/api/login', {})).body.code, 'invalid_login_request');
  const started = await call('POST', '/api/login', loginArgs());
  assert.equal(started.status, 202);
  await waitFor(() => service.state().active?.prompts.length === 1);
  const busy = await call('POST', '/api/login', loginArgs());
  assert.deepEqual({ status: busy.status, code: busy.body.code, loginId: busy.body.loginId }, {
    status: 409, code: 'login_in_progress', loginId: started.body.loginId,
  });

  const controller = new AbortController();
  const stream = await fetch(`${base}/api/login/events`, {
    headers: { Authorization: `Bearer ${TOKEN}` }, signal: controller.signal,
  });
  const initial = await firstSseEvent(stream);
  assert.deepEqual(initial, { type: 'login_state', ...service.state() });
  controller.abort();
  await new Promise(resolve => setTimeout(resolve, 50));
  assert.equal(service.state().active.loginId, started.body.loginId);

  const promptId = service.state().active.prompts[0].promptId;
  assert.deepEqual(await call('POST', `/api/login/prompts/${promptId}`, { value: 'secret' }), {
    status: 200, body: { ok: true },
  });
  await waitFor(() => service.state().last?.type === 'login_completed');
  assert.equal((await call('DELETE', `/api/login/${started.body.loginId}`)).status, 404);
  assert.deepEqual((await call('GET', '/api/login/state')).body, service.state());
});

test('custom provider HTTP delegates management, probes, and checks every Pi seat before delete', async t => {
  const calls = [];
  const pi = {
    async listProviders() { return { pi: { available: true }, providers: [] }; },
    async addProvider(input) { calls.push(['add', input]); return { id: 'custom-1' }; },
    async updateProvider(id, input) { calls.push(['update', id, input]); return { id }; },
    async probeModels(input) { calls.push(['probe', input]); return ['one']; },
    async deleteProvider(id, windows) { calls.push(['delete', id, windows]); return { id, custom: true }; },
  };
  const seats = {
    ordinary: { id: 'ordinary', displayName: 'Ordinary', runner: 'pi', pi: { provider: 'custom-1' } },
    locked: { id: 'locked', displayName: 'Locked Mouse', runner: 'pi', pi: { provider: 'custom-1' } },
    claude: { id: 'claude', displayName: 'Claude', runner: 'claude' },
  };
  const h = makeService({
    pi,
    fetchImpl: async (url) => {
      const pathname = new URL(url).pathname;
      if (pathname === '/api/agents/seats') return response({ seats: Object.values(seats), nextCursor: null });
      throw new Error(`unexpected request ${pathname}`);
    },
  });
  const api = await startHttp(t, h.service);
  assert.equal((await api.call('POST', '/api/login/providers', { name: 'N' })).status, 201);
  assert.equal((await api.call('PUT', '/api/login/providers/custom-1', { name: 'M' })).status, 200);
  assert.deepEqual((await api.call('POST', '/api/login/models/probe', { providerId: 'custom-1' })).body, { models: ['one'] });
  assert.deepEqual((await api.call('DELETE', '/api/login/providers/custom-1')).body, { id: 'custom-1', custom: true });
  assert.deepEqual(calls, [
    ['add', { name: 'N' }], ['update', 'custom-1', { name: 'M' }],
    ['probe', { providerId: 'custom-1' }],
    ['delete', 'custom-1', [{ id: 'ordinary', name: 'Ordinary' }, { id: 'locked', name: 'Locked Mouse' }]],
  ]);
});

test('the auto magpie provider refuses edits with 409 magpie_provider_auto and still deletes', async t => {
  const calls = [];
  const pi = {
    async listProviders() { return { pi: { available: true }, providers: [] }; },
    async updateProvider(id) {
      calls.push(['update', id]);
      throw Object.assign(new Error('local magpie auto'), { code: 'magpie_provider_auto' });
    },
    async deleteProvider(id) { calls.push(['delete', id]); return { id, custom: true }; },
  };
  const api = await startHttp(t, makeService({ pi, fetchImpl: async () => response({ seats: [], nextCursor: null }) }).service);
  assert.deepEqual(await api.call('PUT', '/api/login/providers/mousecrew-3de6cfa2-2119-4b2d-bc53-8ee3f62a6938', { name: 'M' }), {
    status: 409,
    body: { error: '这台服务商跟着本机 magpie 自动同步，不能在这里改', code: 'magpie_provider_auto' },
  });
  assert.deepEqual((await api.call('DELETE', '/api/login/providers/mousecrew-3de6cfa2-2119-4b2d-bc53-8ee3f62a6938')).body,
    { id: 'mousecrew-3de6cfa2-2119-4b2d-bc53-8ee3f62a6938', custom: true });
  assert.deepEqual(calls, [['update', 'mousecrew-3de6cfa2-2119-4b2d-bc53-8ee3f62a6938'],
    ['delete', 'mousecrew-3de6cfa2-2119-4b2d-bc53-8ee3f62a6938']]);
});

test('Claude child ownership lasts until close and destroy force-kills every live login child', async () => {
  const children = [];
  const spawnImpl = () => {
    const child = new EventEmitter();
    child.stdout = new EventEmitter();
    child.stderr = new EventEmitter();
    child.stdin = { write() {} };
    child.signals = [];
    child.kill = signal => { child.signals.push(signal); return true; };
    children.push(child);
    return child;
  };
  const claude = new ClaudeLogin({
    locator: { locate: async () => '/fake/claude' },
    execFileImpl: (_command, _args, _opts, callback) => callback(null, '{"loggedIn":false}'),
    spawnImpl,
  });
  const controller = new AbortController();
  const pending = claude.login({
    signal: controller.signal, notify() {}, prompt: () => new Promise(() => {}),
  });
  await waitFor(() => children.length === 1);
  controller.abort();
  assert.deepEqual(children[0].signals, ['SIGTERM']);
  claude.destroy();
  assert.deepEqual(children[0].signals, ['SIGTERM', 'SIGKILL']);
  children[0].emit('close', null);
  await assert.rejects(pending, error => error.code === 'login_cancelled');

  const statusChild = new EventEmitter();
  statusChild.signals = [];
  statusChild.kill = signal => statusChild.signals.push(signal);
  const statusClaude = new ClaudeLogin({
    locator: { locate: async () => '/fake/claude', destroyed: false, destroy() { this.destroyed = true; } },
    execFileImpl: () => statusChild,
  });
  const provider = statusClaude.provider();
  await waitFor(() => statusClaude.children.has(statusChild));
  statusClaude.destroy();
  await assert.rejects(provider, error => error.code === 'login_cancelled');
  assert.deepEqual(statusChild.signals, ['SIGTERM', 'SIGKILL']);
  assert.equal(statusClaude.locator.destroyed, true);
  statusChild.emit('close');
  assert.equal(statusClaude.children.size, 0);
});

test('Claude cancellation after a late executable lookup cannot start status', async () => {
  let release;
  let statusCalls = 0;
  const claude = new ClaudeLogin({
    locator: { locate: () => new Promise(resolve => { release = resolve; }), destroy() {} },
    execFileImpl: () => { statusCalls += 1; },
  });
  const controller = new AbortController();
  const pending = claude.login({ signal: controller.signal });
  await waitFor(() => typeof release === 'function');
  controller.abort();
  claude.destroy();
  release('/fake/claude');
  await assert.rejects(pending, error => error.code === 'login_cancelled');
  assert.equal(statusCalls, 0);
});

test('Claude login cancellation stops only its status child and never starts auth', async () => {
  const statuses = [];
  let authStarts = 0;
  const claude = new ClaudeLogin({
    locator: { locate: async () => '/fake/claude', destroy() {} },
    execFileImpl: (_command, _args, _options, callback) => {
      const child = fakeChild();
      statuses.push({ child, callback });
      return child;
    },
    spawnImpl: () => { authStarts += 1; return fakeChild(); },
  });
  const provider = claude.provider();
  await waitFor(() => statuses.length === 1);
  const service = new LoginService({
    pi: {}, claude, acp: { kiro: { async provider() { return { id: 'kiro', loggedIn: false }; }, async listModels() { return []; }, destroy() {} } },
    connection: () => ({ baseUrl: 'http://127.0.0.1:1', token: 'fake' }),
    idFactory: () => 'claude-login',
  });
  const loginId = await service.startLogin({
    workspaceId: 'desk', provider: 'claude', authType: 'oauth',
  });
  await waitFor(() => statuses.length === 2);
  assert.equal(service.cancelLogin(loginId), true);
  await waitFor(() => statuses[1].child.signals.length === 1);
  assert.deepEqual(statuses[0].child.signals, []);
  assert.deepEqual(statuses[1].child.signals, ['SIGTERM']);
  assert.equal(authStarts, 0);

  statuses[1].callback(null, '{"loggedIn":false}');
  statuses[1].child.emit('close');
  statuses[0].callback(null, '{"loggedIn":false}');
  statuses[0].child.emit('close');
  assert.equal((await provider).loggedIn, false);
  await waitFor(() => service.state().last?.type === 'login_cancelled');
  assert.equal(claude.children.size, 0);
  service.destroy();
});

test('cancelling a Claude code prompt force-kills a stubborn child and releases the login', async () => {
  const child = fakeChild();
  const claude = new ClaudeLogin({
    locator: { locate: async () => '/fake/claude', destroy() {} },
    execFileImpl: (_command, _args, _options, callback) => callback(null, '{"loggedIn":false}'),
    spawnImpl: () => child,
  });
  const service = new LoginService({
    pi: {}, claude, acp: { kiro: { async provider() { return { id: 'kiro', loggedIn: false }; }, async listModels() { return []; }, destroy() {} } },
    connection: () => ({ baseUrl: 'http://127.0.0.1:1', token: 'fake' }),
    idFactory: () => 'claude-login',
  });
  await service.startLogin({ workspaceId: 'desk', provider: 'claude', authType: 'oauth' });
  await waitFor(() => claude.children.has(child));
  child.stdout.emit('data', Buffer.from('Paste code here\n'));
  await waitFor(() => service.state().active?.prompts.length === 1);
  assert.equal(service.cancelPrompt(service.state().active.prompts[0].promptId), true);
  await waitFor(() => child.signals.includes('SIGKILL'));
  assert.deepEqual(child.signals, ['SIGTERM', 'SIGKILL']);
  child.emit('close', null);
  await waitFor(() => service.state().last?.type === 'login_cancelled');
  assert.equal(service.state().active, null);
  assert.equal(claude.children.size, 0);
  service.destroy();
});

async function keyOnlyFixture(t, statusCode = null) {
  let stored = KEY_A;
  const requests = [], checks = [], writes = [];
  const box = http.createServer((_req, res) => {
    res.writeHead(statusCode, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: KEY_B }));
  });
  await new Promise(resolve => box.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => box.close(resolve)));
  const providers = [EXAMPLE, { id: 'browser-only', auth: { oauth: true } }];
  const runtime = {
    async refresh() {},
    getProviders: () => providers,
    getProvider: id => providers.find(provider => provider.id === id),
    getProviderAuthStatus: id => ({ configured: id === 'example', source: 'stored' }),
    listCredentials: async () => [{ providerId: 'example', type: 'api_key' }],
    getModels: () => [{ id: 'model', name: 'Model', provider: 'example', contextWindow: 1000 }],
    async completeSimple(_model, _context, options) {
      checks.push(options.apiKey);
      if (statusCode === null) return { stopReason: 'stop' };
      await options.fetch(`http://127.0.0.1:${box.address().port}/check`);
      return { stopReason: 'error', errorMessage: KEY_B };
    },
    async login(_provider, _authType, interaction) {
      interaction.signal.throwIfAborted();
      stored = await interaction.prompt({ type: 'secret', message: 'store' });
      writes.push(stored);
    },
  };
  const pi = new PiLogin({ source: { locate: () => ({ entry: '/fake/index.js', version: '0.87.0', appContext: false }) },
    importModule: async () => ({ ModelRuntime: { create: async () => runtime } }) });
  const h = makeService({ pi, fetchImpl: async (url, options) => {
    requests.push({ url, options }); throw new Error('key-only must not request windows');
  } });
  return { ...h, ...(await startHttp(t, h.service)), requests, checks, writes, stored: () => stored };
}

const keyOnlyArgs = { provider: 'example', authType: 'api_key', keyOnly: true };

test('Anthropic is API-key-only in Pi and keyOnly proves then stores it against an Anthropic upstream', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mousecrew-anthropic-key-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const key = 'anthropic-keyonly-fixture-key';
  const seen = [];
  const upstream = http.createServer((req, res) => {
    seen.push({ url: req.url, apiKey: req.headers['x-api-key'], authorization: req.headers.authorization });
    req.resume();
    req.on('end', () => {
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      const event = (type, data) => res.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`);
      event('message_start', { message: { id: 'message-fixture', type: 'message', role: 'assistant', model: 'claude-fixture', content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 1, output_tokens: 0 } } });
      event('content_block_start', { index: 0, content_block: { type: 'text', text: '' } });
      event('content_block_delta', { index: 0, delta: { type: 'text_delta', text: 'ok' } });
      event('content_block_stop', { index: 0 });
      event('message_delta', { delta: { stop_reason: 'end_turn', stop_sequence: null }, usage: { output_tokens: 1 } });
      event('message_stop', {});
      res.end();
    });
  });
  await new Promise(resolve => upstream.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => upstream.close(resolve)));
  const baseUrl = `http://127.0.0.1:${upstream.address().port}`;
  fs.writeFileSync(path.join(root, 'models.json'), JSON.stringify({ providers: {
    anthropic: { baseUrl, api: 'anthropic-messages', models: [{ id: 'claude-fixture' }] },
  } }));
  const pi = new PiLogin({ source: { locate: () => ({
    entry: path.resolve(__dirname, '..', 'desktop', 'node_modules', '@earendil-works', 'pi-coding-agent', 'dist', 'index.js'),
    cli: '/fixture/pi.js', executable: process.execPath, authDir: root, version: '0.87.0', appContext: true,
  }) } });
  const h = makeService({ pi });
  const api = await startHttp(t, h.service);
  const providers = await api.call('GET', '/api/login/providers');
  const anthropic = providers.body.providers.find(provider => provider.id === 'anthropic');
  assert.deepEqual(anthropic.authTypes, ['api_key']);
  assert.equal((await api.call('GET', '/api/login/models?provider=anthropic')).status, 200);
  assert.equal((await api.call('POST', '/api/login', {
    workspaceId: 'desk', displayName: 'No OAuth', provider: 'anthropic', authType: 'oauth',
  })).status, 400);

  const started = await api.call('POST', '/api/login', { provider: 'anthropic', authType: 'api_key', keyOnly: true });
  assert.equal(started.status, 202);
  await waitFor(() => h.service.state().active?.prompts.length === 1);
  await api.call('POST', `/api/login/prompts/${h.service.state().active.prompts[0].promptId}`, { value: key });
  await waitFor(() => h.service.state().last?.type === 'login_completed');
  assert.equal(h.service.state().last.provider, 'anthropic');
  assert.deepEqual(seen, [{ url: '/v1/messages?beta=true', apiKey: key, authorization: undefined }]);
  assert.equal(JSON.stringify([providers.body, h.events, h.service.state()]).includes(key), false);
  assert.equal(JSON.parse(fs.readFileSync(path.join(root, 'auth.json'), 'utf8')).anthropic.type, 'api_key');
});

test('keyOnly HTTP replaces a checked key, reports completion and credential, and never requests a window', async t => {
  const h = await keyOnlyFixture(t);
  const login = t.mock.method(h.pi, 'login');
  const run = h.service._run;
  let runFinished;
  t.mock.method(h.service, '_run', function (...args) {
    runFinished = run.apply(this, args);
    return runFinished;
  });
  const before = await h.call('GET', '/api/login/providers');
  assert.equal(before.body.providers.find(provider => provider.id === 'example').credential, 'key');
  assert.equal(before.body.providers.find(provider => provider.id === 'claude').credential, 'claude');
  const started = await h.call('POST', '/api/login', keyOnlyArgs);
  assert.equal(started.status, 202);
  await waitFor(() => h.service.state().active?.prompts.length === 1);
  assert.equal(h.service.state().active.keyOnly, true);
  assert.equal(Object.hasOwn(h.service.state().active, 'workspaceId'), false);
  assert.equal(h.stored(), KEY_A);
  const busy = await h.call('POST', '/api/login', keyOnlyArgs);
  assert.equal(busy.status, 409); assert.equal(busy.body.code, 'login_in_progress');
  const prompt = h.service.state().active.prompts[0];
  await h.call('POST', `/api/login/prompts/${prompt.promptId}`, { value: KEY_B });
  await waitFor(() => h.service.state().last?.type === 'login_completed');
  assert.deepEqual(h.service.state().last, { type: 'login_completed', ok: true, keyOnly: true,
    provider: 'example', loginId: started.body.loginId });
  await runFinished;
  assert.equal(login.mock.callCount(), 1);
  assert.equal(h.stored(), KEY_B); assert.deepEqual(h.checks, [KEY_B]); assert.deepEqual(h.writes, [KEY_B]);
  assert.deepEqual(h.requests, []);
  const after = await h.call('GET', '/api/login/providers');
  assert.equal(after.body.providers.find(provider => provider.id === 'example').credential, 'key');
  const surface = JSON.stringify([h.events, h.service.state(), before.body, after.body]);
  assert.ok(!surface.includes(KEY_A)); assert.ok(!surface.includes(KEY_B));
});

for (const statusCode of [401, 429]) {
  test(`keyOnly HTTP failed check ${statusCode} then cancellation preserves the old credential`, async t => {
    const h = await keyOnlyFixture(t, statusCode);
    const started = await h.call('POST', '/api/login', keyOnlyArgs);
    await waitFor(() => h.service.state().active?.prompts.length === 1);
    const first = h.service.state().active.prompts[0];
    await h.call('POST', `/api/login/prompts/${first.promptId}`, { value: KEY_B });
    await waitFor(() => h.service.state().active?.prompts.some(prompt => prompt.promptId !== first.promptId));
    const next = h.service.state().active.prompts[0];
    if (statusCode === 401) await h.call('DELETE', `/api/login/${started.body.loginId}`);
    else await h.call('POST', `/api/login/prompts/${next.promptId}`, { value: 'cancel' });
    await waitFor(() => h.service.state().last?.type === 'login_cancelled');
    assert.equal(h.stored(), KEY_A); assert.deepEqual(h.writes, []); assert.deepEqual(h.requests, []);
    assert.ok(!JSON.stringify(h.events).includes(KEY_B));
  });
}

test('keyOnly rejects non-key and window-bearing requests as HTTP 400 before starting a flow', async t => {
  const h = await keyOnlyFixture(t);
  for (const args of [
    { ...keyOnlyArgs, provider: 'claude' }, { ...keyOnlyArgs, authType: 'oauth' },
    { ...keyOnlyArgs, provider: 'browser-only' }, { ...keyOnlyArgs, provider: 'unknown' },
    { ...keyOnlyArgs, workspaceId: 'desk' }, { ...keyOnlyArgs, windowId: 'existing' },
    { ...keyOnlyArgs, displayName: 'Name' }, { ...keyOnlyArgs, keyOnly: 'true' },
  ]) {
    assert.equal((await h.call('POST', '/api/login', args)).status, 400);
    assert.equal(h.service.state().active, null); assert.equal(h.service.state().last, null);
  }
  assert.deepEqual(h.events, []); assert.deepEqual(h.checks, []); assert.deepEqual(h.requests, []);
  assert.equal((await h.call('POST', '/api/login', {
    workspaceId: 'desk', displayName: 'Anthropic', provider: 'anthropic', authType: 'oauth',
  })).status, 400);
});

test('asynchronous keyOnly provider checks cannot bypass the one-login lock or revive a destroyed owner', async () => {
  for (const destroy of [false, true]) {
    const { service, pi, events } = makeService();
    let release;
    const wait = new Promise(resolve => { release = resolve; });
    const listing = pi.listProviders;
    pi.listProviders = async () => { await wait; return listing(); };
    const first = service.startLogin(keyOnlyArgs), second = service.startLogin(keyOnlyArgs);
    if (destroy) service.destroy();
    release();
    const settled = await Promise.allSettled([first, second]);
    if (destroy) {
      assert.ok(settled.every(result => result.status === 'rejected'));
      assert.deepEqual(events, []); assert.equal(service.state().active, null);
    } else {
      assert.equal(settled[0].status, 'fulfilled');
      assert.equal(settled[1].reason.code, 'login_in_progress');
      assert.equal(events.filter(event => event.type === 'login_started').length, 1);
      service.cancelLogin(settled[0].value); service.destroy();
    }
  }
});

test('Claude provider shutdown stops pending lookup and active status without late continuation', async () => {
  let release;
  let lateStatusCalls = 0;
  const locatingClaude = new ClaudeLogin({
    locator: { locate: () => new Promise(resolve => { release = resolve; }), destroy() {} },
    execFileImpl: () => { lateStatusCalls += 1; },
  });
  const locating = locatingClaude.provider();
  await waitFor(() => typeof release === 'function');
  locatingClaude.destroy();
  release('/fake/claude');
  await assert.rejects(locating, error => error.code === 'login_cancelled');
  assert.equal(lateStatusCalls, 0);

  const statusChild = fakeChild();
  const statusClaude = new ClaudeLogin({
    locator: { locate: async () => '/fake/claude', destroy() {} },
    execFileImpl: () => statusChild,
  });
  const checking = statusClaude.provider();
  await waitFor(() => statusClaude.children.has(statusChild));
  statusClaude.destroy();
  await assert.rejects(checking, error => error.code === 'login_cancelled');
  assert.deepEqual(statusChild.signals, ['SIGTERM', 'SIGKILL']);
  statusChild.emit('close');
  assert.equal(statusClaude.children.size, 0);
});

test('DeepSeek login without a model lands on deepseek-v4-pro; other providers keep their defaults', async () => {
  const loginWith = async (providerId, models, modelId) => {
    const runtime = {
      async refresh() {},
      getProvider: () => ({ id: providerId, auth: { apiKey: true } }),
      getProviderAuthStatus: () => ({ configured: false }),
      getModels: () => models,
      async completeSimple() { return { stopReason: 'stop' }; },
      async login() {},
    };
    const pi = new PiLogin({
      source: { locate: () => ({ entry: '/fake/index.js' }) },
      importModule: async () => ({ ModelRuntime: { create: async () => runtime } }),
    });
    const result = await pi.login(providerId, 'api_key', {
      prompt: async () => 'fixture-key', signal: new AbortController().signal,
    }, modelId);
    return result.pi.model;
  };

  const deepseekModels = [
    { id: 'deepseek-flash', provider: 'deepseek', contextWindow: 1_000_000 },
    { id: 'deepseek-v4-pro', provider: 'deepseek', contextWindow: 1_000_000 },
  ];
  assert.equal(await loginWith('deepseek', deepseekModels), 'deepseek-v4-pro',
    'unspecified lands on v4-pro, not the list head (flash)');
  assert.equal(await loginWith('deepseek', deepseekModels, 'deepseek-flash'), 'deepseek-flash',
    'an explicit choice is honored');
  assert.equal(await loginWith('openai-codex', [
    { id: 'gpt-5.6-sol', provider: 'openai-codex', contextWindow: 272_000 },
    { id: 'gpt-6-astra', provider: 'openai-codex', contextWindow: 272_000 },
  ]), 'gpt-6-astra', 'codex lands on the configured installed default');
  assert.equal(await loginWith('kimi-coding', [
    { id: 'k3', provider: 'kimi-coding', contextWindow: 1_048_576 },
    { id: 'kimi-for-coding', provider: 'kimi-coding', contextWindow: 262_144 },
  ]), 'kimi-for-coding', 'kimi default unchanged');
});

test('a typed pi model missing from the catalog stops before any key prompt, with a plain reason', async () => {
  const calls = [];
  const runtime = {
    async refresh() {},
    getProvider: () => ({ id: 'deepseek', auth: { apiKey: true } }),
    getProviderAuthStatus: () => ({ configured: false }),
    getModels: () => [{ id: 'deepseek-v4-pro', provider: 'deepseek', contextWindow: 1_000_000 }],
    async completeSimple() { calls.push('check'); return { stopReason: 'stop' }; },
    async login() { calls.push('login'); },
  };
  const pi = new PiLogin({
    source: { locate: () => ({ entry: '/fake/index.js' }) },
    importModule: async () => ({ ModelRuntime: { create: async () => runtime } }),
  });
  await assert.rejects(pi.login('deepseek', 'api_key', {
    prompt: async () => { calls.push('prompt'); return 'fixture-key'; }, signal: new AbortController().signal,
  }, 'deepseek-v9'), error => error.code === 'pi_model_unknown' && error.message.includes('「deepseek-v9」'));
  assert.deepEqual(calls, []);
});

test('the unknown pi model reason reaches the dialog as-is, not as a bare login failure', async () => {
  const reason = '型号目录里没有「deepseek-v9」，请从列表里选一个；刚出的型号要等目录更新以后才选得到。';
  const { service } = makeService({
    pi: {
      async listProviders() { return { pi: { available: true, version: '0.87.0' }, providers: [] }; },
      async listModels() { return []; },
      async login() { throw Object.assign(new TypeError(reason), { code: 'pi_model_unknown' }); },
    },
  });
  await service.startLogin(loginArgs());
  await waitFor(() => service.state().last?.type === 'login_error');
  const last = service.state().last;
  assert.equal(last.code, 'pi_model_unknown');
  assert.equal(last.message, reason);
  service.destroy();
});

test('login validates topic and project shapes and forwards them to window creation', async () => {
  const windows = [];
  const { service } = makeService({
    fetchImpl: async (url, options = {}) => {
      if (new URL(url).pathname === '/api/workspaces/desk/windows') {
        windows.push(JSON.parse(options.body));
        return response({ id: 'side-1' }, 201);
      }
      return response({ ok: true });
    },
  });

  for (const bad of [
    { topic: 5 }, { topic: '  ' }, { project: 'app' },
    { topic: '线', windowId: 'w-1' }, { topic: '线', project: 3 },
  ]) {
    await assert.rejects(service.startLogin({ ...loginArgs(), ...bad }), TypeError, JSON.stringify(bad));
  }
  assert.equal(windows.length, 0, 'invalid topic/project never reaches the window route');

  await service.startLogin({ ...loginArgs(), topic: '新主题', project: 'p-1' });
  await waitFor(() => service.state().active?.prompts.length === 1);
  service.respondPrompt(service.state().active.prompts[0].promptId, 'k');
  await waitFor(() => service.state().last?.type === 'login_completed');
  assert.equal(service.state().last.windowId, 'side-1');
  assert.equal(service.state().last.queued, undefined);
  assert.equal(windows[0].topic, '新主题');
  assert.equal(windows[0].project, 'p-1');
  service.destroy();
});

test('login wake validation returns its original detail through the real POST route', async t => {
  const { service } = makeService();
  const { call } = await startHttp(t, service);
  const invalid = await call('POST', '/api/login', { ...loginArgs(), wakeItems: [{ name: 'notes', mode: 'file', path: '', maxBytes: 9000 }] });
  assert.equal(invalid.status, 400);
  assert.deepEqual(invalid.body, { error: 'wakeItems[0].path must be a non-empty string', details: ['wakeItems[0].path must be a non-empty string'], code: 'invalid_wake_items' });
  assert.equal(service.state().active, null);
  const unrelated = await call('POST', '/api/login', { ...loginArgs(), provider: 42 });
  assert.equal(unrelated.status, 400);
  assert.deepEqual(unrelated.body, { error: 'Invalid login request.', code: 'invalid_login_request' });
});

test('login rejects wake files on replacement, locked creation and key-only before starting', async t => {
  const { service } = makeService();
  const { call } = await startHttp(t, service);
  for (const args of [{ ...loginArgs(), windowId: 'existing' }, { workspaceId: 'desk' }, { provider: 'example', authType: 'api_key', keyOnly: true }]) {
    assert.equal((await call('POST', '/api/login', { ...args, wakeItems: [] })).status, 400);
    assert.equal(service.state().active, null);
  }
});

test('locked workspace with an explicit provider cannot silently discard wake files', async t => {
  const requests = [];
  const { service } = makeService({ fetchImpl: async (url, options = {}) => {
    requests.push([new URL(url).pathname, options.method || 'GET']);
    return response({ workspaces: [{ id: 'desk', displayName: 'Desk', lockedMouse: true }] });
  } });
  const { call } = await startHttp(t, service);
  for (const displayName of [undefined, 'Explicit']) {
    const args = { ...loginArgs(), wakeItems: [] }; delete args.displayName;
    if (displayName) args.displayName = displayName;
    assert.equal((await call('POST', '/api/login', args)).status, 400);
  }
  assert.equal(service.state().active, null);
  assert.ok(requests.every(([route, method]) => route === '/api/workspaces' && method === 'GET'));
});

test('login carries wake files unchanged in the first window creation request', async () => {
  const windows = [], wakeItems = [{ name: 'notes.md', mode: 'file', path: '/tmp/notes.md', maxBytes: 9000 }];
  const { service } = makeService({ fetchImpl: async (url, options = {}) => {
    if (new URL(url).pathname === '/api/workspaces') return response({ workspaces: [{ id: 'desk', displayName: 'Desk' }] });
    windows.push(JSON.parse(options.body)); return response({ id: 'main-1' }, 201);
  } });
  const last = await runLogin(service, { ...loginArgs(), wakeItems });
  assert.equal(last.type, 'login_completed'); assert.equal(windows.length, 1);
  assert.deepEqual(windows[0].wakeItems, wakeItems);
  service.destroy();
});

test('login without a topic posts exactly the window body it always did', async () => {
  const windows = [], requests = [];
  const { service } = makeService({
    fetchImpl: async (url, options = {}) => {
      requests.push([new URL(url).pathname, options.method || 'GET']);
      if (new URL(url).pathname === '/api/workspaces/desk/windows') {
        windows.push(JSON.parse(options.body));
        return response({ id: 'main-1' }, 201);
      }
      return response({ ok: true });
    },
  });
  await service.startLogin(loginArgs());
  await waitFor(() => service.state().active?.prompts.length === 1);
  service.respondPrompt(service.state().active.prompts[0].promptId, 'k');
  await waitFor(() => service.state().last?.type === 'login_completed');
  assert.equal(service.state().last.windowId, 'main-1');
  assert.deepEqual(windows[0], { runner: 'pi', pi: { provider: 'example', model: 'm' }, displayName: 'Mouse' });
  assert.deepEqual(requests, [['/api/workspaces/desk/windows', 'POST']], 'no wakeItems adds no GET or other request');
  service.destroy();
});

test('a queued side window (202) finishes login_completed with queued, not window_failed', async () => {
  const { service } = makeService({
    fetchImpl: async (url) => {
      if (new URL(url).pathname === '/api/workspaces/desk/windows') {
        return response({ queued: true, entry: { thread: '排队线', workspace: 'desk' } }, 202);
      }
      return response({ ok: true });
    },
  });
  await service.startLogin({ ...loginArgs(), topic: '排队线', project: 'p' });
  await waitFor(() => service.state().active?.prompts.length === 1);
  service.respondPrompt(service.state().active.prompts[0].promptId, 'k');
  await waitFor(() => service.state().last?.type === 'login_completed');
  assert.deepEqual(service.state().last, {
    type: 'login_completed', ok: true, queued: true,
    workspaceId: 'desk', thread: '排队线', loginId: 'login-1',
  });
  assert.equal(Object.hasOwn(service.state().last, 'windowId'), false);
  service.destroy();
});

test('a 409 from the window route still fails the login with window_failed', async () => {
  const { service } = makeService({
    fetchImpl: async (url) => {
      if (new URL(url).pathname === '/api/workspaces/desk/windows') {
        return response({ error: '这个工作区已经有主窗了', code: 'main_window_exists' }, 409);
      }
      return response({ ok: true });
    },
  });
  await service.startLogin({ ...loginArgs(), topic: '撞主线', project: 'p' });
  await waitFor(() => service.state().active?.prompts.length === 1);
  service.respondPrompt(service.state().active.prompts[0].promptId, 'k');
  await waitFor(() => service.state().last?.type === 'login_error');
  assert.equal(service.state().last.code, 'window_failed');
  assert.equal(service.state().last.window.code, 'main_window_exists');
  service.destroy();
});

test('a rejected window carries the failed checks as details, strings only', async () => {
  const { service } = makeService({
    fetchImpl: async (url) => {
      if (new URL(url).pathname === '/api/workspaces/desk/windows') {
        return response({
          error: 'agent roster is invalid',
          details: ['mention "@Desk" is claimed by both "a" and "b"', 'agent "b": permissions must be "ask" or "never"', 3],
        }, 400);
      }
      return response({ ok: true });
    },
  });
  await service.startLogin(loginArgs());
  await waitFor(() => service.state().active?.prompts.length === 1);
  service.respondPrompt(service.state().active.prompts[0].promptId, 'k');
  await waitFor(() => service.state().last?.type === 'login_error');
  assert.equal(service.state().last.code, 'window_failed');
  assert.deepEqual(service.state().last.window, {
    error: 'agent roster is invalid',
    details: ['mention "@Desk" is claimed by both "a" and "b"', 'agent "b": permissions must be "ask" or "never"'],
  });
  service.destroy();
});

// 生和死的表 · 登录行补格（C-002）：每组都走真 LoginService → 假口子。

async function runLogin(service, args) {
  await service.startLogin(args);
  await waitFor(() => service.state().active?.prompts.length === 1);
  service.respondPrompt(service.state().active.prompts[0].promptId, 'k');
  await waitFor(() => ['login_completed', 'login_error'].includes(service.state().last?.type));
  return service.state().last;
}

test('login with a topic reuses an awake or collected side window on that thread', async () => {
  for (const reply of [
    { id: 'side-awake', existing: true },
    { id: 'side-held', resumed: true },
  ]) {
    const { service } = makeService({
      fetchImpl: async (url) => {
        if (new URL(url).pathname === '/api/workspaces/desk/windows') {
          return response(reply, 200);
        }
        return response({ ok: true });
      },
    });
    const last = await runLogin(service, { ...loginArgs(), topic: '已有线', project: 'p' });
    assert.equal(last.type, 'login_completed', JSON.stringify(reply));
    assert.equal(last.ok, true);
    assert.equal(last.windowId, reply.id);
    assert.equal(last.queued, undefined);
    service.destroy();
  }
});

test('login with a topic maps workspace-level 409s to window_failed', async () => {
  for (const [code, error] of [
    ['locked_workspace', '锁定工作区不开副窗'],
    ['home_identity_pending', '这个工作区还没有家里身份'],
    ['parent_not_local', '只有本机窗能开副窗'],
  ]) {
    const { service } = makeService({
      fetchImpl: async (url) => {
        if (new URL(url).pathname === '/api/workspaces/desk/windows') {
          return response({ error, code }, 409);
        }
        return response({ ok: true });
      },
    });
    const last = await runLogin(service, { ...loginArgs(), topic: '被拒的线', project: 'p' });
    assert.equal(last.type, 'login_error', code);
    assert.equal(last.code, 'window_failed', code);
    assert.equal(last.window.code, code, code);
    service.destroy();
  }
});

test('login without a topic maps a main-window 409 to window_failed', async () => {
  const windows = [];
  const { service } = makeService({
    fetchImpl: async (url, options = {}) => {
      if (new URL(url).pathname === '/api/workspaces/desk/windows') {
        windows.push(JSON.parse(options.body));
        return response({ error: '这个工作区已经有主窗了', code: 'main_window_exists' }, 409);
      }
      return response({ ok: true });
    },
  });
  const last = await runLogin(service, loginArgs());
  assert.equal(last.type, 'login_error');
  assert.equal(last.code, 'window_failed');
  assert.equal(last.window.code, 'main_window_exists');
  assert.equal(Object.hasOwn(windows[0], 'topic'), false, 'no topic was posted');
  service.destroy();
});

test('a locked workspace keeps the side intent without the config and fails at the route', async () => {
  // C-001 二：锁定 + 带主题只递主题和项目，口子回 409 locked_workspace ⇒ window_failed。
  for (const displayName of [undefined, 'Mouse']) {
    const windows = [];
    const { service } = makeService({
      fetchImpl: async (url, options = {}) => {
        const pathname = new URL(url).pathname;
        if (pathname === '/api/workspaces') {
          return response({ workspaces: [{ id: 'desk', displayName: 'Locked Desk', lockedMouse: true }] });
        }
        if (pathname === '/api/workspaces/desk/windows') {
          windows.push(JSON.parse(options.body));
          return response({ error: '锁定工作区不开副窗', code: 'locked_workspace' }, 409);
        }
        return response({ ok: true });
      },
    });
    const args = { ...loginArgs(), topic: '被拒的线', project: 'p' };
    if (displayName === undefined) delete args.displayName;
    const last = await runLogin(service, args);
    assert.equal(last.type, 'login_error', String(displayName));
    assert.equal(last.code, 'window_failed');
    assert.equal(last.window.code, 'locked_workspace');
    if (displayName === undefined) {
      assert.deepEqual(windows[0], { topic: '被拒的线', project: 'p' },
        'locked workspace posts only the topic/project intent, never the login config');
    } else {
      assert.equal(windows[0].topic, '被拒的线', 'the optional displayName never drops the side intent');
      assert.equal(windows[0].project, 'p');
    }
    service.destroy();
  }
});

test('拷贝之前点了取消：号文件夹一份都没多，也没去拷', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mousecrew-inherit-cancel-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const defaultHome = path.join(root, 'default');
  fs.mkdirSync(defaultHome, { recursive: true });
  fs.writeFileSync(path.join(defaultHome, 'settings.json'), '{"theme":"dark"}\n');
  const previous = process.env.CLAUDE_CONFIG_DIR;
  process.env.CLAUDE_CONFIG_DIR = defaultHome;
  t.after(() => { if (previous === undefined) delete process.env.CLAUDE_CONFIG_DIR; else process.env.CLAUDE_CONFIG_DIR = previous; });
  const inherit = require('../src/lib/claude-account-inherit');
  const original = inherit.inheritClaudeSettings;
  let handed = 0;
  inherit.inheritClaudeSettings = async (...args) => { handed += 1; return original(...args); };
  t.after(() => { inherit.inheritClaudeSettings = original; });
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  const claudeAccountsDir = path.join(root, 'claude-accounts');
  const { service } = makeService({
    claude: {
      async provider() { return { id: 'claude', authTypes: ['oauth'], installed: true, loggedIn: true }; },
      async login() { await gate; return { runner: 'claude', cliCommand: '/fake/claude' }; },
      destroy() {},
    },
    claudeAccountsDir, accountIdFactory: () => 'fixed-1',
    fetchImpl: async () => response({ id: 'window-created' }, 201),
  });
  const loginId = await service.startLogin({ workspaceId: 'desk', displayName: 'Claude', provider: 'claude', authType: 'oauth', claudeAccountId: 'new', inheritClaudeSettings: true });
  service.cancelLogin(loginId);
  release();
  await waitFor(() => service.state().last?.type === 'login_cancelled');
  assert.equal(handed, 0, '取消以后不再拷');
  const accountDir = path.join(claudeAccountsDir, 'account-fixed-1');
  assert.deepEqual(fs.existsSync(accountDir) ? fs.readdirSync(accountDir) : [], [], '号文件夹里一份都没多');
  service.destroy();
});

test('勾了沿用、登录本身报错：号文件夹一份都没多', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mousecrew-inherit-fail-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const defaultHome = path.join(root, 'default');
  fs.mkdirSync(defaultHome, { recursive: true });
  fs.writeFileSync(path.join(defaultHome, 'settings.json'), '{"theme":"dark"}\n');
  const previous = process.env.CLAUDE_CONFIG_DIR;
  process.env.CLAUDE_CONFIG_DIR = defaultHome;
  t.after(() => { if (previous === undefined) delete process.env.CLAUDE_CONFIG_DIR; else process.env.CLAUDE_CONFIG_DIR = previous; });
  const claudeAccountsDir = path.join(root, 'claude-accounts');
  const { service } = makeService({
    claude: {
      async provider() { return { id: 'claude', authTypes: ['oauth'], installed: true, loggedIn: true }; },
      async login() { throw Object.assign(new Error('boom'), { code: 'login_failed' }); },
      destroy() {},
    },
    claudeAccountsDir, accountIdFactory: () => 'fixed-1',
    fetchImpl: async () => response({ id: 'window-created' }, 201),
  });
  await service.startLogin({ workspaceId: 'desk', displayName: 'Claude', provider: 'claude', authType: 'oauth', claudeAccountId: 'new', inheritClaudeSettings: true });
  await waitFor(() => service.state().last?.type === 'login_error');
  const accountDir = path.join(claudeAccountsDir, 'account-fixed-1');
  assert.deepEqual(fs.existsSync(accountDir) ? fs.readdirSync(accountDir) : [], [], '号文件夹里一份文件都没多');
  service.destroy();
});

test('拷贝中途取消：先让拷贝停下，再回一句只拷了一部分', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mousecrew-inherit-midcancel-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const defaultHome = path.join(root, 'default');
  fs.mkdirSync(defaultHome, { recursive: true });
  const previous = process.env.CLAUDE_CONFIG_DIR;
  process.env.CLAUDE_CONFIG_DIR = defaultHome;
  t.after(() => { if (previous === undefined) delete process.env.CLAUDE_CONFIG_DIR; else process.env.CLAUDE_CONFIG_DIR = previous; });
  const inherit = require('../src/lib/claude-account-inherit');
  const original = inherit.inheritClaudeSettings;
  let service = null;
  let sawActive = false;
  inherit.inheritClaudeSettings = async () => {
    sawActive = Boolean(service.active?.loginId) && service.active.inheriting === true;
    service.cancelLogin(service.active.loginId);
    await new Promise(resolve => setImmediate(resolve));
    return '取消了，设置只拷了一部分（2 份），下次勾「从默认号再拷一次设置」能补齐';
  };
  t.after(() => { inherit.inheritClaudeSettings = original; });
  const claudeAccountsDir = path.join(root, 'claude-accounts');
  const made = makeService({
    claude: {
      async provider() { return { id: 'claude', authTypes: ['oauth'], installed: true, loggedIn: true }; },
      async login() { return { runner: 'claude', cliCommand: '/fake/claude' }; },
      destroy() {},
    },
    claudeAccountsDir, accountIdFactory: () => 'fixed-1',
    fetchImpl: async () => response({ id: 'window-created' }, 201),
  });
  service = made.service;
  await service.startLogin({ workspaceId: 'desk', displayName: 'Claude', provider: 'claude', authType: 'oauth', claudeAccountId: 'new', inheritClaudeSettings: true });
  await waitFor(() => service.state().last?.type === 'login_cancelled');
  assert.equal(sawActive, true, '取消落在拷贝那一段里');
  assert.match(service.state().last.inheritWarning, /只拷了一部分（2 份）/);
  service.destroy();
});

test('登录换窗口时调方还带 sessionCarry 也不透传出去', async t => {
  const replaced = [];
  const { service } = makeService({
    fetchImpl: async (url, options = {}) => {
      const pathname = new URL(url).pathname;
      if (pathname === '/api/workspaces') {
        return response({ workspaces: [{ id: 'desk', displayName: 'Desk', lockedMouse: false }] });
      }
      if (pathname === '/api/agents/existing/mouse') {
        replaced.push(JSON.parse(options.body));
        return response({ ok: true });
      }
      throw new Error(`unexpected ${pathname}`);
    },
  });
  await service.startLogin({
    workspaceId: 'desk', windowId: 'existing', provider: 'claude', authType: 'oauth', claudeAccountId: null, sessionCarry: 'summary',
  });
  await waitFor(() => service.state().last?.loginId === 'login-1');
  assert.equal(replaced.length, 1);
  assert.equal(Object.hasOwn(replaced[0], 'sessionCarry'), false);
  assert.equal(replaced[0].runner, 'claude');
});

test('login HTTP forwards only explicit carry to the replacement request and keeps the default bytes unchanged', async t => {
  for (const carry of ['transcribe', undefined]) {
    const requests = [];
    const { service } = makeService({
      fetchImpl: async (url, options) => {
        requests.push({ url, ...options });
        return response({ ok: true });
      },
    });
    const { call } = await startHttp(t, service);
    const started = await call('POST', '/api/login', {
      workspaceId: 'desk', windowId: 'existing', provider: 'claude', authType: 'oauth',
      ...(carry === undefined ? {} : { carry }),
    });
    assert.equal(started.status, 202);
    await waitFor(() => service.state().last?.type === 'login_completed');
    assert.equal(requests.length, 1);
    assert.equal(requests[0].url, 'http://127.0.0.1:1/api/agents/existing/mouse');
    assert.equal(requests[0].method, 'PUT');
    assert.equal(requests[0].body, JSON.stringify({
      runner: 'claude', cliCommand: '/fake/claude', ...(carry === undefined ? {} : { carry }),
    }));
    assert.equal((await call('GET', '/api/login/state')).body.last.windowId, 'existing');
  }
});

test('replacement phase begins only after authorization and survives HTTP and SSE state replay', async t => {
  let finishAuthorization, finishReplacement;
  const authorization = new Promise(resolve => { finishAuthorization = resolve; });
  const replacement = new Promise(resolve => { finishReplacement = resolve; });
  t.after(() => { finishAuthorization(); finishReplacement(response({ ok: true })); });
  const requests = [];
  const { service, events } = makeService({
    claude: {
      async login(interaction) {
        interaction.notify({ type: 'auth_url', url: 'https://login.example/authorize' });
        await interaction.prompt({ type: 'manual_code', message: 'Authorization code' });
        await authorization;
        return { runner: 'claude', cliCommand: '/fake/claude' };
      },
    },
    fetchImpl: async (url, options) => { requests.push({ url, ...options }); return replacement; },
  });
  const { base, call } = await startHttp(t, service);
  assert.equal((await call('POST', '/api/login', {
    workspaceId: 'desk', windowId: 'existing', provider: 'claude', authType: 'oauth', carry: 'transcribe',
  })).status, 202);
  await waitFor(() => service.state().active?.prompts.length === 1);
  const before = (await call('GET', '/api/login/state')).body;
  assert.equal(before.active.phase, undefined);
  assert.deepEqual(before.active.notifications, [{ type: 'auth_url', url: 'https://login.example/authorize' }]);
  await call('POST', `/api/login/prompts/${before.active.prompts[0].promptId}`, { value: 'example-code' });
  assert.equal((await call('GET', '/api/login/state')).body.active.phase, undefined);
  assert.equal(requests.length, 0);
  finishAuthorization();
  await waitFor(() => requests.length === 1);
  const pending = (await call('GET', '/api/login/state')).body;
  assert.equal(pending.active.phase, 'switching');
  assert.deepEqual(pending.active.notifications, []);
  assert.deepEqual(pending.active.prompts, []);
  assert.equal(pending.last, null);
  assert.equal(JSON.parse(requests[0].body).carry, 'transcribe');
  assert.deepEqual(events.find(event => event.type === 'login_state'), { type: 'login_state', ...pending });
  const controller = new AbortController();
  t.after(() => controller.abort());
  const stream = await fetch(`${base}/api/login/events`, { headers: { Authorization: `Bearer ${TOKEN}` }, signal: controller.signal });
  const replay = await firstSseEvent(stream);
  controller.abort();
  assert.deepEqual(replay.active, pending.active);
  finishReplacement(response({ ok: true }));
  await waitFor(() => service.state().last?.type === 'login_completed');
});

test('replacement continuation conflicts survive the login HTTP state read without retrying the request', async t => {
  for (const code of ['transcribe_unreadable', 'transcribe_size_unknown', 'transcribe_unsupported']) {
    const requests = [];
    const { service } = makeService({
      fetchImpl: async (url, options) => {
        requests.push({ url, ...options });
        return response({ error: 'continuation failed', code }, 409);
      },
    });
    const { call } = await startHttp(t, service);
    assert.equal((await call('POST', '/api/login', {
      workspaceId: 'desk', windowId: 'existing', provider: 'claude', authType: 'oauth', carry: 'transcribe',
    })).status, 202);
    await waitFor(() => service.state().last?.type === 'login_error');
    const state = (await call('GET', '/api/login/state')).body;
    assert.equal(state.last.code, 'window_failed');
    assert.equal(state.last.window.code, code);
    assert.equal(state.active, null);
    assert.equal(requests.length, 1);
  }
});
