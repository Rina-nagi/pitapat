const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');

const PiLogin = require('../src/lib/PiLogin');
const CustomPiProviders = require('../src/lib/CustomPiProviders');
const PrivateFileError = require('../kit/core/private-file/PrivateFileError');
const getWindowsPrivateFiles = require('../kit/core/private-file/getWindowsPrivateFiles');
const assertPrivateFile = require('./assert-private-file');
const WindowsAclFixture = require('./fixtures/private-file/WindowsAclFixture.cjs');

const PI_ENTRY = path.resolve(__dirname, '..', 'desktop', 'node_modules', '@earendil-works', 'pi-coding-agent', 'dist', 'index.js');
const KEY = 'custom-provider-fixture-key';

function fixture(t, { idFactory } = {}) {
  const authDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mousecrew-custom-pi-'));
  t.after(() => fs.rmSync(authDir, { recursive: true, force: true }));
  const pi = new PiLogin({
    source: { locate: () => ({
      entry: PI_ENTRY, cli: '/fixture/pi.js', executable: process.execPath,
      authDir, version: '0.87.0', appContext: true,
    }) },
    ...(idFactory ? { providerIdFactory: idFactory } : {}),
  });
  return { pi, authDir, modelsPath: path.join(authDir, 'models.json'), authPath: path.join(authDir, 'auth.json') };
}

const openai = (name = 'OpenAI') => ({
  name, baseUrl: 'https://openai.fixture/v1', api: 'openai-completions',
  models: [{ id: 'open-model' }],
});
const anthropic = (name = 'Anthropic') => ({
  name, baseUrl: 'https://anthropic.fixture', api: 'anthropic-messages',
  models: [{ id: 'claude-model', contextWindow: 64_000 }],
});

async function openaiServer(t, label, hits) {
  const instance = http.createServer((req, res) => {
    hits.push({ label, url: req.url, authorization: req.headers.authorization });
    req.resume();
    req.on('end', () => {
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      const chunk = (delta, finish) => `data: ${JSON.stringify({ id: 'fixture', object: 'chat.completion.chunk', created: 1, model: 'fixture', choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`;
      res.write(chunk({ role: 'assistant', content: 'ok' }, null));
      res.write(chunk({}, 'stop'));
      res.end('data: [DONE]\n\n');
    });
  });
  await new Promise(resolve => instance.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => instance.close(resolve)));
  return `http://127.0.0.1:${instance.address().port}/v1`;
}

test('custom Pi providers preserve foreign JSON, use true runtime refresh, and write owner-only', async t => {
  const h = fixture(t, { idFactory: () => 'fixture-one' });
  const foreign = {
    name: 'Handwritten', baseUrl: 'https://handwritten.fixture/v1', api: 'openai-completions',
    mystery: { keep: ['every', 'field'] }, models: [{ id: 'hand-model', anotherUnknown: true }],
  };
  fs.writeFileSync(h.modelsPath, `// Pi accepts comments and trailing commas here.\n${JSON.stringify({ rootUnknown: 7, providers: { handwritten: foreign } }, null, 2).replace(/\n\}$/u, ',\n}')}\n`);

  const first = await h.pi.addProvider(openai());
  assert.equal(first.id, 'mousecrew-fixture-one');
  assert.equal(first.custom, true);
  assert.equal(first.loggedIn, false);
  assert.deepEqual(await h.pi.listModels(first.id), [{
    id: 'open-model', name: 'open-model', provider: first.id,
    reasoning: false, input: ['text'], thinkingLevels: ['off'], contextWindow: 128_000,
  }]);
  const listed = (await h.pi.listProviders()).providers.find(provider => provider.id === first.id);
  assert.deepEqual(listed, first, 'the cached runtime was refreshed without a backend restart');
  const disk = JSON.parse(fs.readFileSync(h.modelsPath, 'utf8'));
  assert.deepEqual(disk.providers.handwritten, foreign);
  assert.equal(disk.rootUnknown, 7);
  assert.equal(Object.hasOwn(disk.providers[first.id], 'apiKey'), false);
  assertPrivateFile(h.modelsPath, () => assert.equal(fs.statSync(h.modelsPath).mode & 0o777, 0o600));

  const secondFixture = fixture(t, { idFactory: () => 'fixture-two' });
  const second = await secondFixture.pi.addProvider(anthropic());
  assert.equal(second.api, 'anthropic-messages');
  assert.equal((await secondFixture.pi.listModels(second.id))[0].contextWindow, 64_000);
});

test('custom update keeps the stored key; occupied delete changes neither file nor credential; free delete removes both', async t => {
  const h = fixture(t, { idFactory: () => 'keyed' });
  const hits = [];
  const firstBaseUrl = await openaiServer(t, 'before', hits);
  const secondBaseUrl = await openaiServer(t, 'after', hits);
  const provider = await h.pi.addProvider({ ...openai('Before'), baseUrl: firstBaseUrl });
  const context = await h.pi._context();
  await context.runtime.login(provider.id, 'api_key', { prompt: async () => KEY });
  await context.runtime.completeSimple(context.runtime.getModels(provider.id)[0], {
    messages: [{ role: 'user', content: [{ type: 'text', text: 'ping' }] }],
  });
  const authBefore = fs.readFileSync(h.authPath);

  const updated = await h.pi.updateProvider(provider.id, {
    ...openai('After'), baseUrl: secondBaseUrl, models: [{ id: 'changed-model' }],
  });
  assert.equal(updated.id, provider.id);
  assert.equal(updated.baseUrl, secondBaseUrl);
  assert.deepEqual(fs.readFileSync(h.authPath), authBefore);
  await context.runtime.completeSimple(context.runtime.getModels(provider.id)[0], {
    messages: [{ role: 'user', content: [{ type: 'text', text: 'ping' }] }],
  });
  assert.deepEqual(hits.map(hit => ({ label: hit.label, authorization: hit.authorization })), [
    { label: 'before', authorization: `Bearer ${KEY}` },
    { label: 'after', authorization: `Bearer ${KEY}` },
  ]);

  const modelsBeforeBlockedDelete = fs.readFileSync(h.modelsPath);
  await assert.rejects(
    h.pi.deleteProvider(provider.id, [{ id: 'window-1', name: 'Window One' }]),
    error => error.code === 'provider_in_use' && error.windows[0].name === 'Window One',
  );
  assert.deepEqual(fs.readFileSync(h.modelsPath), modelsBeforeBlockedDelete);
  assert.deepEqual(fs.readFileSync(h.authPath), authBefore);

  const logout = t.mock.method(context.runtime, 'logout', async () => { throw new Error('fixture logout failed'); });
  await assert.rejects(h.pi.deleteProvider(provider.id), /fixture logout failed/);
  assert.deepEqual(fs.readFileSync(h.modelsPath), modelsBeforeBlockedDelete);
  assert.deepEqual(fs.readFileSync(h.authPath), authBefore);
  logout.mock.restore();

  assert.deepEqual(await h.pi.deleteProvider(provider.id), { id: provider.id, custom: true });
  assert.equal((await h.pi.listProviders()).providers.some(item => item.id === provider.id), false);
  assert.equal(Object.hasOwn(JSON.parse(fs.readFileSync(h.authPath, 'utf8')), provider.id), false);
});

test('invalid models.json is never overwritten, and built-ins lose only their own stored credential', async t => {
  const broken = fixture(t);
  const bytes = Buffer.from('{"providers":');
  fs.writeFileSync(broken.modelsPath, bytes);
  await assert.rejects(broken.pi.addProvider(openai()), error => error.code === 'invalid_models_file');
  assert.deepEqual(fs.readFileSync(broken.modelsPath), bytes);

  const h = fixture(t);
  const context = await h.pi._context();
  await context.runtime.login('anthropic', 'api_key', { prompt: async () => KEY });
  await context.runtime.login('deepseek', 'api_key', { prompt: async () => `${KEY}-other` });
  assert.deepEqual(await h.pi.deleteProvider('anthropic'), { id: 'anthropic', custom: false });
  const credentials = (await context.runtime.listCredentials()).map(item => item.providerId);
  assert.equal(credentials.includes('anthropic'), false);
  assert.equal(credentials.includes('deepseek'), true);
  assert.ok(context.runtime.getProvider('anthropic'), 'the built-in provider remains');
});

test('every provider file operation revalidates current disk state and recovers after repair', async t => {
  const h = fixture(t, { idFactory: () => 'recovered' });
  const provider = await h.pi.addProvider(openai());
  const valid = fs.readFileSync(h.modelsPath);
  const broken = Buffer.from('// changed after runtime load\n{"providers":{"handwritten":{"models":"bad"}}}\n');

  for (const action of [
    () => h.pi.listProviders(),
    () => h.pi.addProvider(anthropic()),
    () => h.pi.updateProvider(provider.id, openai('Changed')),
    () => h.pi.deleteProvider(provider.id),
  ]) {
    fs.writeFileSync(h.modelsPath, broken);
    await assert.rejects(action(), error => error.code === 'invalid_models_file');
    assert.deepEqual(fs.readFileSync(h.modelsPath), broken);
  }

  fs.writeFileSync(h.modelsPath, valid);
  assert.equal((await h.pi.updateProvider(provider.id, openai('Recovered'))).name, 'Recovered');

  const startup = fixture(t, { idFactory: () => 'startup-recovered' });
  fs.writeFileSync(startup.modelsPath, '{"providers":');
  await assert.rejects(startup.pi.listProviders(), error => error.code === 'invalid_models_file');
  fs.writeFileSync(startup.modelsPath, '{"providers":{}}\n');
  assert.equal((await startup.pi.addProvider(openai())).id, 'mousecrew-startup-recovered');
});

test('custom models can declare they reason, updates keep it, booleans only', async t => {
  let nextId = 0;
  const h = fixture(t, { idFactory: () => `reasoning-${++nextId}` });
  const provider = await h.pi.addProvider({
    ...openai('Reasoning'),
    models: [
      { id: 'thinking-model', reasoning: true },
      { id: 'plain-model', reasoning: false },
      { id: 'silent-model' },
    ],
  });
  const diskModels = () => JSON.parse(fs.readFileSync(h.modelsPath, 'utf8')).providers[provider.id].models;
  assert.deepEqual(diskModels(), [
    { id: 'thinking-model', reasoning: true },
    { id: 'plain-model' },
    { id: 'silent-model' },
  ]);
  assert.deepEqual((await h.pi.listModels(provider.id)).map(model => [model.id, model.reasoning]), [
    ['thinking-model', true],
    ['plain-model', false],
    ['silent-model', false],
  ]);

  const plain = await h.pi.addProvider(openai('Plain'));
  assert.deepEqual(
    JSON.parse(fs.readFileSync(h.modelsPath, 'utf8')).providers[plain.id].models,
    [{ id: 'open-model' }],
  );

  const before = fs.readFileSync(h.modelsPath);
  await assert.rejects(
    h.pi.updateProvider(provider.id, { ...openai('Bad'), models: [{ id: 'bad-model', reasoning: 'yes' }] }),
    error => error.code === 'invalid_custom_provider' && /boolean/u.test(error.message),
  );
  assert.deepEqual(fs.readFileSync(h.modelsPath), before);

  await h.pi.updateProvider(provider.id, {
    ...openai('Renamed'),
    models: [{ id: 'thinking-model' }, { id: 'plain-model' }, { id: 'silent-model' }, { id: 'added-model' }],
  });
  assert.deepEqual(diskModels(), [
    { id: 'thinking-model', reasoning: true },
    { id: 'plain-model' },
    { id: 'silent-model' },
    { id: 'added-model' },
  ]);

  await h.pi.updateProvider(provider.id, {
    ...openai('Removed'),
    models: [{ id: 'thinking-model', reasoning: false }, { id: 'plain-model' }],
  });
  assert.deepEqual(diskModels(), [{ id: 'thinking-model' }, { id: 'plain-model' }]);
});

test('custom models can declare they take images, updates keep it, only text or text and image', async t => {
  let nextId = 0;
  const h = fixture(t, { idFactory: () => `images-${++nextId}` });
  const provider = await h.pi.addProvider({
    ...openai('Images'),
    models: [
      { id: 'seeing-model', input: ['image', 'text'], reasoning: true },
      { id: 'text-model', input: ['text'] },
      { id: 'silent-model' },
    ],
  });
  const diskModels = () => JSON.parse(fs.readFileSync(h.modelsPath, 'utf8')).providers[provider.id].models;
  assert.deepEqual(diskModels(), [
    { id: 'seeing-model', reasoning: true, input: ['text', 'image'] },
    { id: 'text-model' },
    { id: 'silent-model' },
  ]);
  assert.deepEqual((await h.pi.listModels(provider.id)).map(model => [model.id, model.input]), [
    ['seeing-model', ['text', 'image']],
    ['text-model', ['text']],
    ['silent-model', ['text']],
  ]);

  const before = fs.readFileSync(h.modelsPath);
  for (const input of ['image', [], ['image'], ['text', 'text'], ['text', 'audio'], ['text', 'image', 'image']]) {
    await assert.rejects(
      h.pi.updateProvider(provider.id, { ...openai('Bad'), models: [{ id: 'seeing-model', input }] }),
      error => error.code === 'invalid_custom_provider' && /input/u.test(error.message),
      JSON.stringify(input),
    );
    assert.deepEqual(fs.readFileSync(h.modelsPath), before, JSON.stringify(input));
  }

  await h.pi.updateProvider(provider.id, {
    ...openai('Renamed'),
    models: [{ id: 'seeing-model' }, { id: 'text-model' }, { id: 'added-model' }],
  });
  assert.deepEqual(diskModels(), [
    { id: 'seeing-model', reasoning: true, input: ['text', 'image'] },
    { id: 'text-model' },
    { id: 'added-model' },
  ]);

  await h.pi.updateProvider(provider.id, {
    ...openai('Removed'),
    models: [{ id: 'seeing-model', input: ['text'] }, { id: 'text-model', input: ['text', 'image'] }],
  });
  assert.deepEqual(diskModels(), [
    { id: 'seeing-model', reasoning: true },
    { id: 'text-model', input: ['text', 'image'] },
  ]);
});

test('an old file listing one model twice keeps reasoning and images if any of its lines declared them', async t => {
  const h = fixture(t);
  const id = 'mousecrew-legacy';
  fs.writeFileSync(h.modelsPath, JSON.stringify({ providers: { [id]: {
    ...openai('Legacy'), mousecrewManaged: true,
    models: [
      { id: 'thinking-model', reasoning: true }, { id: 'thinking-model', reasoning: false },
      { id: 'seeing-model', input: ['text', 'image'] }, { id: 'seeing-model' },
    ],
  } } }), { mode: 0o600 });
  await h.pi.updateProvider(id, { ...openai('Renamed'), models: [{ id: 'thinking-model' }, { id: 'seeing-model' }] });
  assert.deepEqual(JSON.parse(fs.readFileSync(h.modelsPath, 'utf8')).providers[id].models, [
    { id: 'thinking-model', reasoning: true },
    { id: 'seeing-model', input: ['text', 'image'] },
  ]);
});

// ---------- B: models.json is read only while nobody else can read it ----------

const MANAGED_MODELS = '{\n  "providers": {\n    "mousecrew-foreign": {\n      "name": "Foreign",'
  + ' "mousecrewManaged": true, "baseUrl": "https://foreign.fixture/v1",'
  + ' "api": "openai-completions", "models": [{ "id": "foreign-model" }]\n    }\n  }\n}\n';

function privateFixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mousecrew-custom-pi-private-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const logs = [];
  const pi = new PiLogin({
    source: { locate: () => ({
      entry: PI_ENTRY, cli: '/fixture/pi.js', executable: process.execPath,
      authDir: dir, version: '0.87.0', appContext: true,
    }) },
    catalogOptions: { say: (level, text) => logs.push({ level, text }) },
  });
  t.after(() => pi.destroy());
  return { pi, dir, modelsPath: path.join(dir, 'models.json'), logs };
}

const posixOnly = process.platform === 'win32' && 'models.json 的权限位只在 POSIX 上有';
const windowsOnly = process.platform !== 'win32' && 'models.json 的 ACL 只在 Windows 上判';

for (const mode of [0o644, 0o640, 0o666]) {
  test(`models.json at ${mode.toString(8)} is tightened to 0600 before the first read`, { skip: posixOnly }, async t => {
    const h = privateFixture(t);
    fs.writeFileSync(h.modelsPath, MANAGED_MODELS, { mode });
    fs.chmodSync(h.modelsPath, mode);
    const before = fs.readFileSync(h.modelsPath);

    const { providers } = await h.pi.listProviders();

    assert.equal(fs.statSync(h.modelsPath).mode & 0o777, 0o600);
    assert.deepEqual(fs.readFileSync(h.modelsPath), before, 'the bytes are untouched');
    assert.equal(providers.find(provider => provider.id === 'mousecrew-foreign')?.custom, true);
    const logged = h.logs.filter(entry => /models\.json/.test(entry.text));
    assert.equal(logged.length, 1, 'one line for one tightening');
    assert.equal(logged[0].level, 'warn');
    assert.match(logged[0].text, /已收成只有本人能读写/);
    assert.equal(logged[0].text.includes('foreign-model'), false, 'no file content in the line');
  });
}

test('a 0644 models.json whose JSON is broken is tightened to 0600 before the parse fails', { skip: posixOnly }, t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mousecrew-custom-pi-order-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const modelsPath = path.join(dir, 'models.json');
  const broken = '{"providers": {';
  fs.writeFileSync(modelsPath, broken, { mode: 0o644 });
  fs.chmodSync(modelsPath, 0o644);
  const providers = new CustomPiProviders({ modelsPath, say: () => {} });
  assert.throws(() => providers.managedIds(), error => error.code === 'invalid_models_file');
  assert.equal(fs.statSync(modelsPath).mode & 0o777, 0o600, 'the mode is tightened before the parse');
  assert.equal(fs.readFileSync(modelsPath, 'utf8'), broken, 'the bytes are untouched');
});

test('a models.json that cannot be tightened is refused, content and mode untouched', { skip: posixOnly }, t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mousecrew-custom-pi-refuse-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const modelsPath = path.join(dir, 'models.json');
  fs.writeFileSync(modelsPath, MANAGED_MODELS, { mode: 0o644 });
  fs.chmodSync(modelsPath, 0o644);
  const providers = new CustomPiProviders({
    modelsPath,
    say: () => {},
    fsImpl: {
      ...fs,
      chmodSync: () => { throw Object.assign(new Error('EPERM: operation not permitted'), { code: 'EPERM' }); },
    },
  });
  assert.throws(() => providers.managedIds(), error => error.code === 'models_file_not_private');
  assert.equal(fs.statSync(modelsPath).mode & 0o777, 0o644);
  assert.equal(fs.readFileSync(modelsPath, 'utf8'), MANAGED_MODELS);
  assert.deepEqual(fs.readdirSync(dir), ['models.json']);
});

test('a symlinked models.json is judged by its target and the target is never chmodded', { skip: posixOnly }, t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mousecrew-custom-pi-link-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const target = path.join(dir, 'real-models.json');
  const modelsPath = path.join(dir, 'models.json');
  fs.writeFileSync(target, MANAGED_MODELS, { mode: 0o644 });
  fs.chmodSync(target, 0o644);
  fs.symlinkSync(target, modelsPath);
  const providers = new CustomPiProviders({ modelsPath, say: () => {} });

  assert.throws(() => providers.managedIds(), error => error.code === 'models_file_not_private');
  assert.equal(fs.statSync(target).mode & 0o777, 0o644, 'the target keeps its mode');
  assert.equal(fs.lstatSync(modelsPath).isSymbolicLink(), true);

  fs.chmodSync(target, 0o600);
  assert.deepEqual(providers.managedIds(), new Set(['mousecrew-foreign']));
  assert.equal(fs.statSync(target).mode & 0o777, 0o600);
});

test('models.json readable by other users on Windows is refused without touching the ACL', { skip: windowsOnly }, async t => {
  const h = privateFixture(t);
  fs.writeFileSync(h.modelsPath, MANAGED_MODELS, { mode: 0o600 });
  new WindowsAclFixture().grantRead(h.modelsPath, 'S-1-5-32-545');
  await assert.rejects(h.pi.listProviders(), error => error.code === 'models_file_not_private');
  assert.equal(h.logs.filter(entry => /models\.json/.test(entry.text)).length, 1);
});

test('models.json the App wrote itself reads back on Windows', { skip: windowsOnly }, async t => {
  const h = privateFixture(t);
  const created = await h.pi.addProvider(openai('AppWritten'));
  const { providers } = await h.pi.listProviders();
  assert.equal(providers.find(provider => provider.id === created.id)?.custom, true);
});

test('an unjudgeable models.json on Windows is refused', { skip: windowsOnly }, async t => {
  const h = privateFixture(t);
  fs.writeFileSync(h.modelsPath, MANAGED_MODELS, { mode: 0o600 });
  t.mock.method(getWindowsPrivateFiles(), 'assert', () => {
    throw new PrivateFileError(h.modelsPath, 'unknown');
  });
  await assert.rejects(h.pi.listProviders(), error => error.code === 'models_file_not_private');
  assert.equal(h.logs.filter(entry => /models\.json/.test(entry.text)).length, 1);
});

test('a models.json symlink pointing at a missing file is read as an empty table', { skip: posixOnly }, async t => {
  const h = privateFixture(t);
  fs.symlinkSync(path.join(h.dir, 'missing-models.json'), h.modelsPath);
  const { providers } = await h.pi.listProviders();
  assert.ok(providers.length > 0, 'builtin providers are still listed');
  assert.equal(providers.some(provider => provider.custom), false, 'no custom providers');
  assert.equal(fs.existsSync(path.join(h.dir, 'missing-models.json')), false, 'no models.json was created for the link');
  assert.equal(h.logs.filter(entry => /models\.json/.test(entry.text)).length, 0);
});
