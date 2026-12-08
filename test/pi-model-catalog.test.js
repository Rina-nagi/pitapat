const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const { fork } = require('node:child_process');
const { pathToFileURL } = require('node:url');
const PiLogin = require('../src/lib/PiLogin');
const LoginService = require('../src/lib/LoginService');
const { createWorkspaceBrain } = require('../src/lib/workspace-brain');

const ENTRY = path.resolve(__dirname, '../desktop/node_modules/@earendil-works/pi-coding-agent/dist/index.js');
const AI = path.resolve(__dirname, '../desktop/node_modules/@earendil-works/pi-ai/dist/index.js');
const BUILTINS = path.resolve(__dirname, '../desktop/node_modules/@earendil-works/pi-ai/dist/providers/all.js');
const KEY = 'mou575-fake-key-not-real';
const delay = ms => new Promise(resolve => setTimeout(resolve, ms));

async function waitFor(check, ms = 3000) {
  const start = performance.now();
  while (!check()) {
    if (performance.now() - start > ms) assert.fail('condition was not reached');
    await delay(5);
  }
}

async function fixture(t, options = {}) {
  const { getBuiltinModels } = await import(pathToFileURL(BUILTINS).href);
  const template = getBuiltinModels('openai')[0];
  const oldModel = { ...template, id: 'mou575-old-remote', name: 'MOU575 old remote' };
  const newModel = { ...template, id: 'mou575-new-remote', name: 'MOU575 new remote', reasoning: true,
    thinkingLevelMap: { xhigh: 'xhigh', max: 'max' } };
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-model-catalog-'));
  const state = { status: 200, hold: false, disconnect: false, modified: true, time: 0, ...options };
  const hits = [], pending = [], logs = [];
  const server = http.createServer((req, res) => {
    if (req.url === '/oauth-token') {
      state.oauthRequests = (state.oauthRequests || 0) + 1;
      req.resume();
      req.on('end', () => {
        state.oauthResponse = () => {
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ access_token: 'mou575-new-access', refresh_token: 'mou575-new-refresh',
            id_token: 'mou575-fake-id-token', expires_in: 3600, scope: 'chatgpt.tokens.use.direct' }));
        };
        if (!state.oauthHold) state.oauthResponse();
      });
      return;
    }
    hits.push({ provider: decodeURIComponent(new URL(req.url, 'http://localhost').pathname.split('/').at(-1)),
      authorization: req.headers.authorization });
    if (state.disconnect) { req.socket.destroy(); return; }
    const respond = () => {
      res.writeHead(state.status, { 'content-type': 'application/json', etag: 'mou575-new',
        ...(state.modified ? { 'last-modified': new Date(Date.UTC(2099, 0, 1)).toUTCString() } : {}) });
      res.end(state.status === 304 ? undefined : JSON.stringify({ models: [newModel, { ...template, id: 'mou575-no-thinking', reasoning: false }] }));
    };
    if (state.hold && (!state.holdProvider || hits.at(-1).provider === state.holdProvider)) pending.push(respond);
    else respond();
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  const authPath = path.join(root, 'auth.json'), storePath = path.join(root, 'models-store.json');
  fs.writeFileSync(authPath, JSON.stringify(options.auth || { openai: { type: 'api_key', key: KEY } }));
  fs.writeFileSync(path.join(root, 'models.json'), JSON.stringify({ providers: options.custom ? {
    'mousecrew-custom': { name: 'Custom', mousecrewManaged: true, baseUrl: `${base}/custom`, api: 'openai-completions', models: [{ id: 'custom-model' }] },
  } : {} }), { mode: 0o600 });
  if (options.stored !== false) fs.writeFileSync(storePath, JSON.stringify({ openai: {
    models: [oldModel], checkedAt: options.checkedAt ?? 0, lastModified: Date.UTC(2099, 0, 1), etag: 'mou575-old',
  } }));
  const nativeFetch = globalThis.fetch;
  if (options.oauth) {
    globalThis.fetch = (url, init) => String(url) === 'https://auth.openai.com/api/accounts/oauth/token'
      ? nativeFetch(`${base}/oauth-token`, init) : nativeFetch(url, init);
    const { ModelRuntime } = await import(pathToFileURL(ENTRY).href);
    const before = fs.readFileSync(authPath, 'utf8');
    const offline = await ModelRuntime.create({ authPath, modelsPath: path.join(root, 'models.json'),
      refreshOnCreate: false, catalogBaseUrl: base });
    await offline.refresh({ allowNetwork: false });
    state.offlineAuthUnchanged = before === fs.readFileSync(authPath, 'utf8');
  }
  const pi = new PiLogin({ source: { locate: () => ({ entry: ENTRY, cli: ENTRY, executable: process.execPath,
    authDir: root, version: '1.4.0', appContext: true }) }, catalogBaseUrl: base,
    importModule: async specifier => {
      const module = await import(specifier);
      return { ...module, ModelRuntime: { async create(settings) {
        const runtime = await module.ModelRuntime.create(settings);
        state.refreshSpy = t.mock.method(runtime, 'refresh');
        return runtime;
      } } };
    },
    catalogOptions: { now: () => state.time, say: (level, text) => logs.push({ level, text }),
      ...(options.timeoutMs === undefined ? {} : { timeoutMs: options.timeoutMs }) } });
  const service = new LoginService({ pi, claude: { async provider() { return { id: 'claude', loggedIn: false }; } },
    acp: { kiro: { async provider() { return { id: 'kiro', name: 'Kiro', authTypes: ['oauth'], loggedIn: false }; }, async listModels() { return []; }, destroy() {} } },
    connection: () => null, claudeAccountsDir: path.join(root, 'claude-accounts') });
  const brain = createWorkspaceBrain({ rosterStore: { workspaces: [] }, validateConfig: () => null,
    claudeAccountsDir: root, login: service });
  t.after(async () => {
    service.destroy();
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
    await waitFor(() => !pi.catalog.refreshing);
    if (options.oauth) globalThis.fetch = nativeFetch;
    fs.rmSync(root, { recursive: true, force: true });
  });
  const idle = async () => { await pi._context(); await waitFor(() => !pi.catalog.refreshing); };
  const stale = () => {
    const data = JSON.parse(fs.readFileSync(storePath, 'utf8'));
    data.openai.checkedAt = 0;
    fs.writeFileSync(storePath, JSON.stringify(data));
    state.time += 60_000;
  };
  return { pi, service, brain, root, authPath, storePath, state, hits, logs, oldModel, newModel, idle, stale,
    release() { state.hold = false; for (const respond of pending.splice(0)) respond(); } };
}

function has(models, id) { return models.some(model => model.id === id); }

test('startup refresh runs without a list read; both lists use pi thinking levels and checkedAt', async t => {
  const h = await fixture(t);
  assert.equal(h.pi.catalog.timeoutMs, 15_000);
  assert.equal(h.pi.catalog.intervalMs, 60_000);
  await h.idle();
  assert.equal(h.hits.length, 1);
  assert.equal(h.hits[0].authorization, undefined);
  const models = await h.service.listModels('openai');
  assert.ok(has(models, h.newModel.id));
  const { getSupportedThinkingLevels } = await import(pathToFileURL(AI).href);
  assert.deepEqual(models.find(model => model.id === h.newModel.id).thinkingLevels, getSupportedThinkingLevels(h.newModel));
  assert.deepEqual(models.find(model => model.id === 'mou575-no-thinking').thinkingLevels, ['off']);
  const row = (await h.brain.list()).providers.find(provider => provider.id === 'openai');
  assert.deepEqual(row.models.find(model => model.id === h.newModel.id).thinkingLevels, getSupportedThinkingLevels(h.newModel));
  const stored = JSON.parse(fs.readFileSync(h.storePath, 'utf8')).openai;
  assert.equal(row.catalogCheckedAt, stored.checkedAt);
  assert.equal(h.logs.length, 1);
  assert.match(h.logs[0].text, /openai：成了/);
  assert.equal(JSON.stringify(h.logs).includes(KEY), false);
});

test('ten concurrent list reads all come back while real pi catalog hangs ten seconds', async t => {
  const h = await fixture(t, { hold: true });
  await waitFor(() => h.hits.length === 1);
  const blocked = delay(5_000).then(() => null);
  const snapshots = await Promise.race([Promise.all(Array.from({ length: 10 }, (_, index) => index % 2
    ? h.service.listModels('openai') : h.service.listProviders())), blocked]);
  assert.ok(snapshots, '读被挂着的目录刷新挡住了');
  assert.ok(has(snapshots[1], h.oldModel.id));
  assert.equal(h.hits.length, 1);
  await delay(10_000);
  h.release();
  await h.idle();
  assert.ok(has(await h.service.listModels('openai'), h.newModel.id));
  assert.equal(h.state.refreshSpy.mock.calls.filter(call => call.arguments[0]?.allowNetwork === true).length, 1);
});

test('pi owns the four-hour skip; checkedAt is read from disk rather than an App cache', async t => {
  const checkedAt = Date.now();
  const h = await fixture(t, { checkedAt });
  await h.idle();
  assert.equal(h.hits.length, 0);
  assert.equal(h.logs.length, 0);
  assert.equal((await h.service.listProviders()).providers.find(row => row.id === 'openai').catalogCheckedAt, checkedAt);
  const data = JSON.parse(fs.readFileSync(h.storePath, 'utf8'));
  data.openai.checkedAt = checkedAt - 1000;
  fs.writeFileSync(h.storePath, JSON.stringify(data));
  assert.equal((await h.brain.list()).providers.find(row => row.id === 'openai').catalogCheckedAt, checkedAt - 1000);
});

test('unauthenticated providers have no catalog requests or logs; login then next eligible read refreshes', async t => {
  const h = await fixture(t, { auth: {}, stored: false });
  await h.idle();
  assert.equal(h.hits.length, 0);
  assert.equal(h.logs.length, 0);
  assert.equal((await h.service.listProviders()).providers.find(row => row.id === 'openai').catalogCheckedAt, null);
  assert.equal(has(await h.service.listModels('openai'), h.newModel.id), false);
  const { runtime } = await h.pi._context();
  await runtime.login('openai', 'api_key', { prompt: async () => KEY });
  h.state.time += 60_000;
  await h.service.listModels('openai');
  await h.idle();
  assert.equal(h.hits.length, 1);
  assert.ok(has(await h.service.listModels('openai'), h.newModel.id));
  assert.ok(has((await h.brain.list()).providers.find(row => row.id === 'openai').models, h.newModel.id));
});

test('304 advances checkedAt without replacing the old catalog', async t => {
  const h = await fixture(t, { status: 304 });
  await h.idle();
  assert.ok(has(await h.service.listModels('openai'), h.oldModel.id));
  assert.ok(JSON.parse(fs.readFileSync(h.storePath, 'utf8')).openai.checkedAt > 0);
  assert.match(h.logs[0].text, /成了 1 家/);
});

for (const status of [401, 500]) test(`HTTP ${status} retains the old list and logs one safe status reason`, async t => {
  const h = await fixture(t, { status });
  const before = fs.readFileSync(h.authPath, 'utf8');
  await h.idle();
  assert.ok(has(await h.service.listModels('openai'), h.oldModel.id));
  assert.equal(h.logs.length, 1);
  assert.match(h.logs[0].text, new RegExp(`HTTP ${status}`));
  assert.equal(fs.readFileSync(h.authPath, 'utf8'), before);
});

for (const mode of ['timeout', 'disconnect']) test(`${mode} retains the old catalog and releases the in-flight gate`, async t => {
  const h = await fixture(t, mode === 'timeout' ? { hold: true, timeoutMs: 60 } : { disconnect: true });
  await h.idle();
  assert.ok(has(await h.service.listModels('openai'), h.oldModel.id));
  assert.equal(h.logs.length, 1);
  assert.match(h.logs[0].text, mode === 'timeout' ? /超时/ : /断网/);
  if (mode === 'timeout') assert.doesNotMatch(h.logs[0].text, /openai/);
  assert.equal(h.pi.catalog.refreshing, false);
});

test('App timeout logs the timeout and only providers whose pi record advanced', async t => {
  const h = await fixture(t, { hold: true, holdProvider: 'openai', timeoutMs: 250,
    auth: { openai: { type: 'api_key', key: KEY }, deepseek: { type: 'api_key', key: 'mou575-another-key' } } });
  await h.idle();
  assert.equal(h.logs.length, 1);
  assert.match(h.logs[0].text, /超时/);
  assert.match(h.logs[0].text, /成了 1 家.*deepseek：成了/);
  assert.doesNotMatch(h.logs[0].text, /openai/);
  assert.ok(has(await h.service.listModels('deepseek'), h.newModel.id));
});

for (const status of [404, 501, 200]) test(`unusable HTTP ${status} catalog is not counted successful and obeys pi's four-hour rule`, async t => {
  const h = await fixture(t);
  await h.idle();
  assert.ok(has(await h.service.listModels('openai'), h.newModel.id));
  h.state.status = status;
  if (status === 200) h.state.modified = false;
  h.stale();
  await h.service.listModels('openai');
  await h.idle();
  assert.equal(has(await h.service.listModels('openai'), h.newModel.id), false);
  assert.match(h.logs.at(-1).text, /成了 0 家.*目录没给能用的/);
  const requests = h.hits.length, logs = h.logs.length;
  h.state.time += 60_000;
  await h.service.listProviders();
  await h.idle();
  assert.equal(h.hits.length, requests);
  assert.equal(h.logs.length, logs);
});

test('custom deletion and key replacement interrupt refresh; new key survives and a later refresh recovers', async t => {
  const h = await fixture(t, { hold: true, custom: true,
    auth: { openai: { type: 'api_key', key: KEY }, 'mousecrew-custom': { type: 'api_key', key: 'custom-fake-key' } } });
  await waitFor(() => h.hits.length === 1);
  await h.pi.deleteProvider('mousecrew-custom');
  const afterDelete = fs.readFileSync(h.authPath, 'utf8');
  await h.idle();
  assert.equal(fs.readFileSync(h.authPath, 'utf8'), afterDelete);
  assert.equal((await h.service.listProviders()).providers.some(row => row.id === 'mousecrew-custom'), false);
  assert.match(h.logs[0].text, /被登录 \/ 改服务商打断/);
  assert.doesNotMatch(h.logs[0].text, /openai：成了/);
  assert.equal(h.hits.some(hit => hit.provider === 'mousecrew-custom'), false);
  h.state.time += 60_000;
  await h.service.listModels('openai');
  await waitFor(() => h.hits.length === 2);
  t.mock.method(h.pi, '_checkKey', async () => ({ ok: true }));
  await h.pi.login('openai', 'api_key', { prompt: async () => 'mou575-new-key' }, undefined, { replace: true });
  await h.idle();
  assert.equal(JSON.parse(fs.readFileSync(h.authPath, 'utf8')).openai.key, 'mou575-new-key');
  assert.match(h.logs.at(-1).text, /被登录 \/ 改服务商打断/);
  const afterLogin = fs.readFileSync(h.authPath, 'utf8');
  h.release();
  h.state.time += 60_000;
  await h.service.listModels('openai');
  await h.idle();
  assert.ok(has(await h.service.listModels('openai'), h.newModel.id));
  assert.equal((await h.service.listProviders()).providers.some(row => row.id === 'mousecrew-custom'), false);
  assert.equal(JSON.parse(fs.readFileSync(h.authPath, 'utf8')).openai.key, 'mou575-new-key');
  assert.equal(fs.readFileSync(h.authPath, 'utf8'), afterLogin);
});

test('only pi rotates expired OAuth; offline and other API-key credentials stay unchanged', async t => {
  const other = { type: 'api_key', key: 'mou575-other-provider-key' };
  const h = await fixture(t, { oauth: true, auth: { deepseek: other, openai: {
    type: 'oauth', access: 'mou575-old-access', refresh: 'mou575-old-refresh', expires: 0,
    clientId: 'fake-client', scopes: ['chatgpt.tokens.use.direct'],
  } } });
  await h.idle();
  assert.equal(h.state.offlineAuthUnchanged, true);
  assert.equal(h.state.oauthRequests, 1);
  const auth = JSON.parse(fs.readFileSync(h.authPath, 'utf8'));
  assert.deepEqual(auth.deepseek, other);
  assert.equal(auth.openai.access, 'mou575-new-access');
  assert.equal(auth.openai.refresh, 'mou575-new-refresh');
  assert.equal(auth.openai.clientId, 'fake-client');
  assert.deepEqual(auth.openai.scopes, ['chatgpt.tokens.use.direct']);
  assert.ok(auth.openai.expires > Date.now());
  assert.ok(has(await h.service.listModels('openai'), h.newModel.id));
  assert.doesNotMatch(JSON.stringify(h.logs), /mou575-new-access|mou575-new-refresh|mou575-other-provider-key/);
});

for (const mode of ['api_key', 'oauth', 'cancel']) test(`write started before refresh: ${mode} completion reports the pi outcome and the next minute reads normally`, async t => {
  const h = await fixture(t, mode === 'oauth' ? { oauth: true, oauthHold: true } : {});
  await h.idle();
  h.stale();
  h.state.hold = true;
  const logsBefore = h.logs.length;
  const authBefore = fs.readFileSync(h.authPath);
  let resumePrompt;
  if (mode === 'oauth') {
    const { syncBuiltinESMExports } = require('node:module');
    const create = http.createServer;
    const mocked = t.mock.method(http, 'createServer', (...args) => {
      const server = create(...args), listen = server.listen;
      server.listen = function(port, ...options) { return listen.call(this, port === 1455 ? 0 : port, ...options); };
      return server;
    });
    syncBuiltinESMExports();
    t.after(() => { mocked.mock.restore(); syncBuiltinESMExports(); });
  } else {
    t.mock.method(h.pi, '_checkKey', async () => ({ ok: mode !== 'cancel', auth: false, label: 'local fake check' }));
  }
  let authorize;
  const completed = h.pi.login('openai', mode === 'oauth' ? 'oauth' : 'api_key', {
    notify: event => { if (event.type === 'auth_url') authorize = new URL(event.url); },
    prompt: async question => {
      if (question.type === 'manual_code') return `http://127.0.0.1:1455/auth/callback?code=fake-code&client_id=fake-client&state=${authorize.searchParams.get('state')}`;
      if (question.type === 'select') return 'cancel';
      return new Promise(resolve => { resumePrompt = resolve; });
    },
  }, undefined, { replace: true }).then(value => ({ value }), error => ({ error }));
  await waitFor(() => mode === 'oauth' ? Boolean(h.state.oauthResponse) : Boolean(resumePrompt));
  await h.service.listModels('openai');
  await waitFor(() => h.hits.length === 2);
  if (mode === 'oauth') h.state.oauthResponse();
  else resumePrompt('mou575-late-replacement-key');
  const outcome = await completed;
  if (mode === 'cancel') {
    assert.equal(outcome.error?.code, 'login_cancelled');
    assert.deepEqual(fs.readFileSync(h.authPath), authBefore);
  } else {
    assert.equal(outcome.error, undefined);
    const saved = JSON.parse(fs.readFileSync(h.authPath, 'utf8')).openai;
    if (mode === 'oauth') assert.equal(saved.access, 'mou575-new-access');
    else assert.equal(saved.key, 'mou575-late-replacement-key');
  }
  h.release();
  await h.idle();
  assert.equal(h.logs.length, logsBefore + 1);
  if (mode === 'cancel') {
    assert.match(h.logs.at(-1).text, /成了 1 家.*openai：成了/);
    assert.doesNotMatch(h.logs.at(-1).text, /撞上|打断/);
  } else {
    assert.match(h.logs.at(-1).text, /^模型目录：成了 0 家；openai：和登录 \/ 改服务商撞上，这次没刷成$/);
    assert.doesNotMatch(h.logs.at(-1).text, /openai：成了/);
  }
  assert.ok(has(await h.service.listModels('openai'), h.newModel.id));
  h.state.time += 60_000;
  await h.service.listModels('openai');
  await h.idle();
  assert.equal(h.hits.length, mode === 'cancel' ? 2 : 3);
  if (mode === 'cancel') assert.equal(h.logs.length, logsBefore + 1);
  else assert.match(h.logs.at(-1).text, /成了 1 家.*openai：成了/);
});

test('refresh completing while a login prompt waits still logs real success', async t => {
  const h = await fixture(t);
  await h.idle();
  h.stale();
  t.mock.method(h.pi, '_checkKey', async () => ({ ok: true }));
  let resumePrompt, settled = false;
  const login = h.pi.login('openai', 'api_key', {
    prompt: () => new Promise(resolve => { resumePrompt = resolve; }),
  }, undefined, { replace: true }).finally(() => { settled = true; });
  await waitFor(() => Boolean(resumePrompt));
  await h.service.listModels('openai');
  await h.idle();
  assert.equal(h.hits.length, 2);
  assert.equal(settled, false);
  assert.equal(h.logs.length, 2);
  assert.match(h.logs.at(-1).text, /成了 1 家.*openai：成了/);
  assert.doesNotMatch(h.logs.at(-1).text, /撞上|打断/);
  assert.equal(JSON.parse(fs.readFileSync(h.authPath, 'utf8')).openai.key, KEY);
  resumePrompt('mou575-after-completed-refresh');
  await login;
  assert.equal(JSON.parse(fs.readFileSync(h.authPath, 'utf8')).openai.key, 'mou575-after-completed-refresh');
  h.state.time += 60_000;
  await h.service.listModels('openai');
  await h.idle();
  assert.equal(h.logs.length, 2);
});

test('waiting login logs at most one collision per continuous write segment', async t => {
  const h = await fixture(t);
  await h.idle();
  const logsBefore = h.logs.length, requestsBefore = h.hits.length;
  t.mock.method(h.pi, '_checkKey', async () => ({ ok: true }));
  let resumePrompt;
  const beginLogin = () => {
    resumePrompt = null;
    return h.pi.login('openai', 'api_key', {
      prompt: () => new Promise(resolve => { resumePrompt = resolve; }),
    }, undefined, { replace: true });
  };
  const first = beginLogin();
  await waitFor(() => Boolean(resumePrompt));
  for (let minute = 0; minute < 5; minute++) {
    h.state.time += 60_000;
    await h.service.listModels('openai');
    await h.idle();
  }
  assert.equal(h.hits.length, requestsBefore);
  assert.equal(h.logs.length, logsBefore + 1);
  assert.match(h.logs.at(-1).text, /^模型目录：成了 0 家；openai：和登录 \/ 改服务商撞上，这次没刷成$/);
  resumePrompt('mou575-first-segment-key');
  await first;
  assert.equal(JSON.parse(fs.readFileSync(h.authPath, 'utf8')).openai.key, 'mou575-first-segment-key');
  h.state.time += 60_000;
  await h.service.listModels('openai');
  await h.idle();
  assert.equal(h.hits.length, requestsBefore);
  assert.equal(h.logs.length, logsBefore + 1);
  const second = beginLogin();
  await waitFor(() => Boolean(resumePrompt));
  h.state.time += 60_000;
  await h.service.listModels('openai');
  await h.idle();
  assert.equal(h.hits.length, requestsBefore);
  assert.equal(h.logs.length, logsBefore + 2);
  assert.match(h.logs.at(-1).text, /openai：和登录 \/ 改服务商撞上，这次没刷成/);
  h.stale();
  await h.service.listModels('openai');
  await h.idle();
  assert.equal(h.hits.length, requestsBefore + 1);
  assert.equal(h.logs.length, logsBefore + 3);
  assert.match(h.logs.at(-1).text, /成了 1 家.*openai：成了/);
  resumePrompt('mou575-second-segment-key');
  await second;
  assert.equal(JSON.parse(fs.readFileSync(h.authPath, 'utf8')).openai.key, 'mou575-second-segment-key');
});

test('two write actions overlapping log one collision for the whole segment', async t => {
  const h = await fixture(t);
  await h.idle();
  const logsBefore = h.logs.length;
  t.mock.method(h.pi, '_checkKey', async () => ({ ok: true }));
  const beginLogin = providerId => {
    const login = { resume: null, done: null };
    login.done = h.pi.login(providerId, 'api_key', {
      prompt: () => new Promise(resolve => { login.resume = resolve; }),
    }, undefined, { replace: true });
    return login;
  };
  const first = beginLogin('openai');
  await waitFor(() => Boolean(first.resume));
  assert.equal(h.pi.catalog.writes, 1);
  h.state.time += 60_000;
  await h.service.listModels('openai');
  await h.idle();
  assert.equal(h.logs.length, logsBefore + 1);
  assert.match(h.logs.at(-1).text, /^模型目录：成了 0 家；openai：和登录 \/ 改服务商撞上，这次没刷成$/);
  const second = beginLogin('anthropic');
  await waitFor(() => Boolean(second.resume));
  assert.equal(h.pi.catalog.writes, 2);
  h.state.time += 60_000;
  await h.service.listModels('openai');
  await h.idle();
  assert.equal(h.logs.length, logsBefore + 1);
  first.resume('mou579-first-segment-key');
  await first.done;
  assert.equal(h.pi.catalog.writes, 1);
  second.resume('mou579-second-segment-key');
  await second.done;
  assert.equal(h.pi.catalog.writes, 0);
  const third = beginLogin('openai');
  await waitFor(() => Boolean(third.resume));
  assert.equal(h.pi.catalog.writes, 1);
  h.state.time += 60_000;
  await h.service.listModels('openai');
  await h.idle();
  assert.equal(h.logs.length, logsBefore + 2);
  assert.match(h.logs.at(-1).text, /openai：和登录 \/ 改服务商撞上，这次没刷成/);
  third.resume('mou579-third-segment-key');
  await third.done;
});

test('lists survive a real pi child writing models-store in place and recover the next checkedAt', async t => {
  const h = await fixture(t, { hold: true });
  await waitFor(() => h.hits.length === 1);
  const express = require('express');
  const { createLoginRouter } = require('../src/routes/login');
  const { createSideWindowsRouter } = require('../src/routes/side-windows');
  const app = express();
  app.use((req, _res, next) => { req.mousecrewAuth = { kind: 'server' }; next(); });
  app.use(createLoginRouter({ login: h.service, requireToken: (_req, _res, next) => next() }));
  app.use(createSideWindowsRouter({ workspaceBrain: h.brain }));
  const server = http.createServer(app);
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => { server.closeAllConnections(); server.close(resolve); }));
  const release = h.storePath + '.release';
  t.after(() => fs.rmSync(release, { force: true }));
  const child = fork('-e', [String.raw`
    const fs = require('node:fs');
    const { syncBuiltinESMExports } = require('node:module');
    const target = process.argv[1];
    const original = fs.writeFileSync;
    fs.writeFileSync = function(file, data, ...options) {
      if (file !== target) return original.call(this, file, data, ...options);
      const fd = fs.openSync(file, 'w', 0o600);
      const bytes = Buffer.from(data, 'utf8'), mid = Math.floor(bytes.length / 2);
      fs.writeSync(fd, bytes.subarray(0, mid));
      process.send({ lockPresent: fs.existsSync(target + '.lock') });
      const releasePath = target + '.release', deadline = Date.now() + 30_000;
      const step = new Int32Array(new SharedArrayBuffer(4));
      while (!fs.existsSync(releasePath)) {
        if (Date.now() >= deadline) {
          fs.writeFileSync(2, 'write stayed mid-file: ' + releasePath + ' did not appear within 30s\n');
          process.exit(1);
        }
        Atomics.wait(step, 0, 0, 20);
      }
      fs.writeSync(fd, bytes.subarray(mid));
      fs.closeSync(fd);
    };
    syncBuiltinESMExports();
    import(process.argv[2]).then(async ({ FileModelsStore }) => {
      await new FileModelsStore(target).write('openai', JSON.parse(process.argv[3]));
      process.disconnect();
    }).catch(error => { console.error(error); process.exitCode = 1; process.disconnect(); });
  `, h.storePath, pathToFileURL(path.join(path.dirname(ENTRY), 'core/models-store.js')).href,
  JSON.stringify({ models: [h.oldModel], checkedAt: 2, lastModified: Date.UTC(2099, 0, 1) })],
  { stdio: ['ignore', 'pipe', 'pipe', 'ipc'] });
  let output = '';
  child.stderr.on('data', data => { output += data; });
  const exit = new Promise(resolve => child.once('exit', code => resolve(code)));
  t.after(() => { if (child.exitCode === null && child.signalCode === null) child.kill(); });
  const writing = await new Promise((resolve, reject) => {
    child.once('message', resolve);
    child.once('error', reject);
    child.once('exit', () => reject(new Error(`writer exited before its write: ${output}`)));
  });
  assert.equal(writing.lockPresent, true);
  const base = `http://127.0.0.1:${server.address().port}`;
  const responses = await Promise.all(['/api/login/providers', '/api/login/models?provider=openai', '/api/main-agent/brains']
    .map(async route => { const response = await fetch(base + route); return { status: response.status, body: await response.json() }; }));
  fs.writeFileSync(release, '');
  assert.deepEqual(responses.map(response => response.status), [200, 200, 200]);
  assert.equal(responses[0].body.providers.find(row => row.id === 'openai').catalogCheckedAt, null);
  assert.equal(responses[2].body.providers.find(row => row.id === 'openai').catalogCheckedAt, null);
  assert.ok(has(responses[1].body.models, h.oldModel.id));
  assert.ok(has(responses[2].body.providers.find(row => row.id === 'openai').models, h.oldModel.id));
  assert.ok(responses[1].body.models.find(model => model.id === h.oldModel.id).thinkingLevels.length);
  assert.equal(h.logs.filter(log => /models-store/.test(log.text)).length, 1);
  assert.equal(await exit, 0, output);
  assert.equal((await h.service.listProviders()).providers.find(row => row.id === 'openai').catalogCheckedAt, 2);
});

test('models-store read failures warn once until a successful read and never expose file content', async t => {
  const h = await fixture(t, { hold: true });
  await waitFor(() => h.hits.length === 1);
  const read = fs.readFileSync;
  let broken = true, denied = false;
  t.mock.method(fs, 'readFileSync', (file, ...options) => {
    if (file === h.storePath && broken) {
      if (denied) throw Object.assign(new Error(KEY), { code: 'EACCES' });
      return '{"incomplete":' + KEY;
    }
    return read(file, ...options);
  });
  for (let i = 0; i < 3; i += 1) {
    assert.equal((await h.service.listProviders()).providers.find(row => row.id === 'openai').catalogCheckedAt, null);
  }
  assert.equal(h.logs.length, 1);
  assert.equal(h.logs[0].level, 'warn');
  assert.match(h.logs[0].text, /models-store 读不出来/);
  broken = false;
  assert.equal((await h.service.listProviders()).providers.find(row => row.id === 'openai').catalogCheckedAt, 0);
  broken = denied = true;
  await h.service.listProviders();
  await h.service.listProviders();
  assert.equal(h.logs.length, 2);
  assert.equal(JSON.stringify(h.logs).includes(KEY), false);
});

test('refresh completion still reports pi errors and unknown outcome when models-store cannot be read', async t => {
  const h = await fixture(t, { hold: true, status: 500 });
  await waitFor(() => h.hits.length === 1);
  const read = fs.readFileSync;
  t.mock.method(fs, 'readFileSync', (file, ...options) => {
    if (file === h.storePath) throw Object.assign(new Error(KEY), { code: 'EACCES' });
    return read(file, ...options);
  });
  h.release();
  await h.idle();
  const result = h.logs.filter(log => log.level === 'info');
  assert.equal(result.length, 1);
  assert.match(result[0].text, /openai：HTTP 500，读不到 pi 的目录记录，这次没法判/);
  assert.equal(h.logs.filter(log => log.level === 'warn').length, 1);
  assert.equal(JSON.stringify(h.logs).includes(KEY), false);
});

test('a new API key wins over an already-started OAuth rotation without reviving the old credential', async t => {
  const h = await fixture(t, { oauth: true, oauthHold: true, auth: { openai: {
    type: 'oauth', access: 'mou575-old-access', refresh: 'mou575-old-refresh', expires: 0,
    clientId: 'fake-client', scopes: ['chatgpt.tokens.use.direct'],
  } } });
  await waitFor(() => Boolean(h.state.oauthResponse));
  t.mock.method(h.pi, '_checkKey', async () => ({ ok: true }));
  const replacement = h.pi.login('openai', 'api_key', { prompt: async () => 'mou575-replacement-key' }, undefined, { replace: true });
  await delay(20);
  h.state.oauthResponse();
  await replacement;
  await h.idle();
  assert.deepEqual(JSON.parse(fs.readFileSync(h.authPath, 'utf8')).openai, { type: 'api_key', key: 'mou575-replacement-key' });
  assert.match(h.logs.at(-1).text, /被登录 \/ 改服务商打断/);
});

test('thinking levels resolve from the located Pi dependency, not the App package', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-tools-located-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const pkg = path.join(root, 'pi/node_modules/@earendil-works/pi-ai');
  fs.mkdirSync(path.join(pkg, 'providers'), { recursive: true });
  fs.writeFileSync(path.join(pkg, 'package.json'), JSON.stringify({ type: 'module', exports: {
    '.': { import: './index.js' }, './providers/*': { import: './providers/*.js' },
  } }));
  fs.writeFileSync(path.join(pkg, 'index.js'), 'export const getSupportedThinkingLevels = model => [model.fromLocated];');
  fs.writeFileSync(path.join(pkg, 'providers/all.js'), 'export const getBuiltinProviders = () => [];');
  const runtime = { async refresh() {}, getProvider: () => true,
    getModels: () => [{ id: 'm', reasoning: true, fromLocated: 'from-located-pi' }] };
  const pi = new PiLogin({ source: { locate: () => ({ entry: path.join(root, 'pi/dist/index.js') }) },
    importModule: async () => ({ ModelRuntime: { create: async () => runtime } }) });
  t.after(() => pi.destroy());
  assert.deepEqual((await pi.listModels('p'))[0].thinkingLevels, ['from-located-pi']);
});

test('standalone construction leaves the runtime lazy until the first list read', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-standalone-lazy-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const runtime = { async refresh() {}, getProvider: () => ({ id: 'example' }), getModels: () => [{ id: 'example' }] };
  const imported = t.mock.fn(async () => ({ ModelRuntime: { create: async () => runtime } }));
  const pi = new PiLogin({ source: { locate: () => ({ entry: path.join(root, 'index.js'), appContext: false }) },
    importModule: imported, catalogOptions: { say: () => {} } });
  t.after(() => pi.destroy());
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(imported.mock.calls.length, 0);
  assert.equal((await pi.listModels('example'))[0].id, 'example');
  assert.equal(imported.mock.calls.length, 1);
});

test('missing pi-ai export leaves levels empty, does not block a list, and logs once', async t => {
  const logs = [];
  const runtime = { async refresh() {}, getProvider: () => ({ id: 'example' }),
    getModels: () => [{ id: 'example', reasoning: true }] };
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-tools-missing-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const pi = new PiLogin({ source: { locate: () => ({ entry: path.join(root, 'index.js') }) },
    importModule: async () => ({ ModelRuntime: { create: async () => runtime } }),
    catalogOptions: { say: (level, text) => logs.push(text) } });
  t.after(() => pi.destroy());
  assert.deepEqual((await pi.listModels('example'))[0].thinkingLevels, []);
  assert.deepEqual((await pi.listModels('example'))[0].thinkingLevels, []);
  assert.equal(logs.length, 1);
  assert.match(logs[0], /档位解析不到.*档位为空.*没联网刷/);
});

for (const oauth of [false, true]) test(`destroy lets the process exit ${oauth ? 'after the started OAuth rotation persists' : 'within two seconds with a hung catalog'}`, { timeout: 60_000 }, async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-catalog-exit-'));
  const authPath = path.join(root, 'auth.json');
  const other = { type: 'api_key', key: 'mou575-other-key' };
  fs.writeFileSync(authPath, JSON.stringify({ deepseek: other, openai: oauth ? {
    type: 'oauth', access: 'old-fake-access', refresh: 'old-fake-refresh', expires: 0,
    clientId: 'fake-client', scopes: ['chatgpt.tokens.use.direct'],
  } : { type: 'api_key', key: KEY } }));
  fs.writeFileSync(path.join(root, 'models.json'), '{"providers":{}}');
  let reached, respondToken;
  const requestSeen = new Promise(resolve => { reached = resolve; });
  const server = http.createServer((req, res) => {
    req.resume();
    req.on('end', () => {
      if (req.url === '/oauth-token') {
        respondToken = () => { res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify({
          access_token: 'new-fake-access', refresh_token: 'new-fake-refresh', expires_in: 3600, scope: 'chatgpt.tokens.use.direct',
        })); };
        reached();
      } else if (!oauth) reached();
      else { res.writeHead(404); res.end(); }
    });
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  const child = fork('-e', [`
    const PiLogin = require(${JSON.stringify(path.resolve(__dirname, '../src/lib/PiLogin'))});
    const LoginService = require(${JSON.stringify(path.resolve(__dirname, '../src/lib/LoginService'))});
    const nativeFetch = globalThis.fetch;
    globalThis.fetch = (url, init) => String(url) === 'https://auth.openai.com/api/accounts/oauth/token'
      ? nativeFetch(${JSON.stringify(base + '/oauth-token')}, init) : nativeFetch(url, init);
    const pi = new PiLogin({ source: { locate: () => ({ entry: ${JSON.stringify(ENTRY)},
      authDir: ${JSON.stringify(root)}, appContext: true }) }, catalogBaseUrl: ${JSON.stringify(base)} });
    const service = new LoginService({ pi, claude: {},
      acp: { kiro: { async provider() { return { id: 'kiro', name: 'Kiro', authTypes: ['oauth'], loggedIn: false }; }, async listModels() { return []; }, destroy() {} } }, connection: () => null });
    process.on('message', () => { service.destroy(); process.disconnect(); });
  `], { stdio: ['ignore', 'pipe', 'pipe', 'ipc'] });
  let output = '';
  child.stdout.on('data', data => { output += data; });
  child.stderr.on('data', data => { output += data; });
  let exited = false;
  const exit = new Promise(resolve => child.once('exit', (code, signal) => { exited = true; resolve({ code, signal }); }));
  t.after(async () => {
    if (!exited) child.kill('SIGKILL');
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
    fs.rmSync(root, { recursive: true, force: true });
  });
  // 子进程起步 + 第一发请求的预算：忙机器上 4 秒不够（全量负载下翻过三次，都停在
  // 「子进程没来及请求」），放宽到 30 秒；destroy 后的 2 秒退出格是产品时限，不动。
  await Promise.race([requestSeen, delay(30000).then(() => assert.fail(`child never requested local endpoint: ${output}`))]);
  const start = performance.now();
  child.send('destroy');
  if (oauth) { await delay(100); respondToken(); }
  const result = await Promise.race([exit, delay(2000).then(() => assert.fail(`destroy did not exit: ${output}`))]);
  assert.equal(result.code, 0, output);
  assert.equal(result.signal, null, output);
  assert.ok(performance.now() - start < 2000);
  const data = JSON.parse(fs.readFileSync(authPath, 'utf8'));
  assert.deepEqual(data.deepseek, other);
  if (oauth) {
    assert.equal(data.openai.access, 'new-fake-access');
    assert.equal(data.openai.refresh, 'new-fake-refresh');
  } else assert.equal(data.openai.key, KEY);
});
