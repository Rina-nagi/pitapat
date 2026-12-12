'use strict';

// Assembly-level verification of the two ACP description tables. A fake ACP family ("spycli") is
// injected into BOTH description tables — kit/acp-providers.mjs (data) and
// src/lib/acp-providers.js (login owners) — by substituting those two modules
// before the generic product code loads. Then every entry point the contract
// names is exercised through its real production path (createLoginService ->
// LoginService -> authorizeLoginWindow, providerRunner, launchPreview,
// effortLevels, login-text) with the generic files unchanged.
//
// Run as a child process so the module resolution hooks stay out of other tests.
// Exits 0 and prints "OK" only if every check passes.

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { registerHooks } = require('node:module');
const { pathToFileURL } = require('node:url');

const root = path.join(__dirname, '..', '..');
const kitPath = path.join(root, 'kit/acp-providers.mjs');
const backendPath = path.join(root, 'src/lib/acp-providers.js');
const kiroLoginPath = path.join(root, 'src/lib/KiroLogin.js');
const kitUrl = pathToFileURL(kitPath).href;
const backendUrl = pathToFileURL(backendPath).href;

const SPY_DESCRIPTION = Object.freeze({
  name: 'SpyCli',
  command: 'spycli',
  loginArgs: Object.freeze(['authenticate', '--browser']),
  args: Object.freeze(['acp', '--spy-flag']),
  neverArgs: Object.freeze(['--spy-never']),

  billing: 'credits',
  modelAtSpawn: true,
  reportsQuota: false,
  capabilities: { directImages: false, interjectMode: 'none' },
});
const KIRO_DESCRIPTION = Object.freeze({
  name: 'Kiro',
  command: 'kiro-cli',
  installPaths: { win32: [], posix: [] },
  env: {},
  loginArgs: Object.freeze(['login']),
  args: Object.freeze(['acp', '--agent-engine', 'v2']),
  neverArgs: Object.freeze(['-a']),
  billing: 'points',
  modelAtSpawn: true,
  reportsQuota: true,
  capabilities: { directImages: false, interjectMode: 'none' },
});

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'acp-assemble-'));

try {
  const fakeKitFile = path.join(tmp, 'acp-providers.mjs');
  fs.writeFileSync(fakeKitFile, [
    'export const ACP_PROVIDERS = Object.freeze({',
    `  kiro: Object.freeze(${JSON.stringify(KIRO_DESCRIPTION, null, 0)}),`,
    `  spycli: Object.freeze(${JSON.stringify(SPY_DESCRIPTION, null, 0)}),`,
    '});',
    '',
  ].join('\n'));

  const fakeBackendFile = path.join(tmp, 'acp-providers.cjs');
  fs.writeFileSync(fakeBackendFile, `
'use strict';
const KiroLogin = require(${JSON.stringify(kiroLoginPath)});
const KIRO_DESCRIPTION = ${JSON.stringify(KIRO_DESCRIPTION)};
const SPY_DESCRIPTION = ${JSON.stringify(SPY_DESCRIPTION)};
class SpyLogin {
  constructor(options) { this.description = options && options.description; this.state = { installed: true, loggedIn: true }; }
  async provider() {
    return { id: 'spycli', name: 'SpyCli', authTypes: ['oauth'], credential: 'spycli', installed: this.state.installed, loggedIn: this.state.loggedIn, command: '/fake/spycli' };
  }
  async listModels() {
    if (!this.state.installed) throw Object.assign(new Error('SpyCli CLI is not installed.'), { code: 'acp_not_installed', installUrl: 'https://spy.example/', provider: 'spycli', command: 'spycli', name: 'SpyCli' });
    return [{ id: 'spy-model', name: 'Spy model', thinkingLevels: [], contextWindow: null }];
  }
  windowStartup() {
    if (!this.state.installed) throw Object.assign(new Error('SpyCli CLI is not installed.'), { code: 'acp_not_installed', installUrl: 'https://spy.example/', provider: 'spycli', command: 'spycli', name: 'SpyCli' });
    return { command: '/fake/spycli' };
  }
  destroy() {}
}
module.exports = Object.freeze({
  kiro: Object.freeze({ login: KiroLogin, description: KIRO_DESCRIPTION }),
  spycli: Object.freeze({ login: SpyLogin, description: SPY_DESCRIPTION }),
});
`);

  registerHooks({
    resolve(specifier, context, next) {
      const resolved = next(specifier, context);
      if (resolved.url === kitUrl) return { url: pathToFileURL(fakeKitFile).href, shortCircuit: true };
      if (resolved.url === backendUrl) return { url: pathToFileURL(fakeBackendFile).href, shortCircuit: true };
      return resolved;
    },
  });

  const ACP_LOGINS = require(backendPath);
  const ACP_PROVIDERS = require(kitPath).ACP_PROVIDERS;
  const { launchPreview, effortLevels, providerRunner } = require(path.join(root, 'kit/launch-options.mjs'));
  const { createLoginService } = require(path.join(root, 'src/lib/claude-login-runtime.js'));

  function nextFinalEvent(service, start) {
    return new Promise((resolve, reject) => {
      const off = service.onEvent((event) => {
        if (event.type === 'login_error' || event.type === 'login_completed' || event.type === 'login_cancelled') {
          off();
          resolve(event);
        }
      });
      try { start(); } catch (error) { off(); reject(error); }
    });
  }

  async function main() {
    // Both description tables carry the fake family; generic code is unchanged.
    assert.deepEqual(Object.keys(ACP_PROVIDERS).sort(), ['kiro', 'spycli']);
    assert.deepEqual(Object.keys(ACP_LOGINS).sort(), ['kiro', 'spycli']);

    const service = createLoginService({
      pi: { async listProviders() { return { pi: { available: true }, providers: [] }; }, async listModels() { return []; } },
      claudeLogin: {
        async provider() { return { id: 'claude', name: 'Claude', authTypes: ['oauth'], installed: true, loggedIn: true }; },
        async login() {}, destroy() {},
      },
      connection: () => ({ baseUrl: 'http://127.0.0.1:1', token: 'fake' }),
      loginExpiry: { complete() {}, configDir() { return null; } },
      manager: { get() { return null; } },
    });

    // 1. Listing goes through the real default registry -> factory -> owner.
    const listed = await service.listProviders();
    const row = listed.providers.find((item) => item.id === 'spycli');
    assert.deepEqual(row, {
      id: 'spycli', name: 'SpyCli', authTypes: ['oauth'], credential: 'spycli',
      installed: true, loggedIn: true, command: '/fake/spycli',
    });

    // 2. Reading models goes through the real LoginService dispatch.
    assert.deepEqual((await service.listModels('spycli')).map((item) => item.id), ['spy-model']);

    // 3. Launch text and effort levels read the fake family's own facts.
    assert.equal(providerRunner('spycli'), 'acp');
    assert.equal(launchPreview({ provider: 'spycli', permissions: 'never', selectedModel: 'spy-model' }),
      'spycli acp --spy-flag --model spy-model --spy-never');
    assert.deepEqual(effortLevels('spycli', { thinkingLevels: ['spythink'] }), ['spythink']);
    assert.deepEqual(effortLevels('spycli'), []);

    // 4. Not-logged-in travels the real providerRunner -> _run -> authorizeLoginWindow
    //    discrimination (no hand-passed runner), and names the family in its own words.
    const spy = service.acp.spycli;
    spy.state.loggedIn = false;
    const notLoggedIn = await nextFinalEvent(service, () => service.startLogin({ workspaceId: 'desk', provider: 'spycli', authType: 'oauth' }));
    assert.equal(notLoggedIn.type, 'login_error');
    assert.equal(notLoggedIn.code, 'acp_not_logged_in');
    assert.equal(notLoggedIn.provider, 'spycli');
    assert.equal(notLoggedIn.message, 'SpyCli 没登录，请先在终端登录，再重新读取登录状态。');

    // 5. Not-installed carries the family's command, and the visible install
    //    sentence is built from the description (login-text reads the fake table).
    spy.state.installed = false;
    const notInstalled = await service.listModels('spycli').then(() => null, (error) => error);
    assert.equal(notInstalled && notInstalled.code, 'acp_not_installed');
    assert.equal(notInstalled && notInstalled.provider, 'spycli');
    assert.equal(notInstalled && notInstalled.command, 'spycli');
    const loginText = await import(pathToFileURL(path.join(root, 'desktop/renderer/src/login-text.js')).href);
    assert.equal(loginText.loginErrorText({ code: 'acp_not_installed', provider: 'spycli' }),
      '尚未安装 spycli，请先安装再重新读取登录状态。');
    assert.equal(loginText.acpProviderNames().spycli, 'SpyCli');
    assert.deepEqual(loginText.terminalLoginText('spycli', '样张电脑'), {
      intro: '在 样张电脑 的终端登录，凭据由 SpyCli 自己保存。',
      button: '去终端登录 SpyCli', returned: '在终端里完成 SpyCli 登录后，回来重新读取。',
    });
    assert.equal(loginText.terminalLoginCommand(row), '/fake/spycli authenticate --browser');
    assert.equal(loginText.providerInstallText('spycli'), '请先安装 spycli，再继续。');
    assert.equal(loginText.providerModelsErrorText('spycli', {}), 'SpyCli 型号暂时读不到，请重新读取。');
    assert.equal(loginText.acpCredentialText('spycli'), 'SpyCli 自己保存的登录');
    assert.deepEqual(loginText.pointsText('spycli'), {});
    assert.notEqual(loginText.pointsText('kiro').consent, '');
    const { default: LoginFlow } = await import(pathToFileURL(path.join(root, 'desktop/renderer/src/LoginFlow.js')).href);
    const flow = new LoginFlow({ client: { revision: () => 0 }, workspaces: [], transport: { providers: async () => ({ providers: [row] }) } });
    await flow.loadProviders();
    assert.equal(flow.state.providers[0].name, 'SpyCli');
    const { credentialText } = await import(pathToFileURL(path.join(root, 'desktop/renderer/src/device-keys.js')).href);
    assert.equal(credentialText({ ...row, credential: 'spycli' }), 'SpyCli 自己保存的登录');
    flow.dispose();

    // 6. Ordinary providers that happen to be Object.prototype keys are not
    //    mistaken for an ACP family (B3 regression): they still render the pi command.
    for (const provider of ['constructor', 'toString', 'hasOwnProperty', '__proto__']) {
      assert.equal(launchPreview({ provider, selectedModel: 'fixture-model' }),
        `pi --provider ${provider} --model fixture-model`, `普通服务商 ${provider}`);
    }

    service.destroy();
    console.log('OK');
  }

  main().then(() => process.exit(0), (error) => {
    console.error(error && error.stack ? error.stack : error);
    process.exit(1);
  });
} catch (error) {
  fs.rmSync(tmp, { recursive: true, force: true });
  console.error(error && error.stack ? error.stack : error);
  process.exit(1);
} finally {
  process.on('exit', () => fs.rmSync(tmp, { recursive: true, force: true }));
}
