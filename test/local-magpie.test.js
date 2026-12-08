const test = require('node:test');
const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { pathToFileURL } = require('node:url');

const PiLogin = require('../src/lib/PiLogin');
const LocalMagpie = require('../src/lib/LocalMagpie');

const PI_ENTRY = path.resolve(__dirname, '..', 'desktop', 'node_modules', '@earendil-works', 'pi-coding-agent', 'dist', 'index.js');
const HER = 'mousecrew-3de6cfa2-2119-4b2d-bc53-8ee3f62a6938';
const HER_KEY = 'her-stored-magpie-key';

function row(id, displayName, { contextWindow = 1_048_576, reasoning = true, label } = {}) {
  return { id, display_name: displayName, context_window: contextWindow, reasoning,
    magpie_label: label || `${displayName} · ${id.split('/')[0]}` };
}

function magpieRows() {
  return [
    row('auto/deepseek-v4.1-flash', 'DeepSeek V4.1 Flash', { label: 'DeepSeek V4.1 Flash · routing group' }),
    row('devin/swe-2-1', 'SWE-2.1', { contextWindow: 500_000, label: 'SWE-2.1 · Devin' }),
    row('codearts/kimi-k3', 'Kimi-K3', { label: 'Kimi-K3 · 码道 CodeArts' }),
    row('codearts/glm-5.3', 'GLM-5.3', { contextWindow: 200_000, reasoning: false, label: 'GLM-5.3 · 码道 CodeArts' }),
    row('codex/gpt-6-astra', 'GPT-6-Astra', { label: 'GPT-6-Astra · Codex' }),
  ];
}

async function gateway(t) {
  const state = { rows: magpieRows(), root: { name: 'magpie' }, raw: null, hang: false, redirect: null,
    hits: [], chats: [] };
  const server = http.createServer((req, res) => {
    state.hits.push(req.url);
    let body = '';
    req.on('data', chunk => { body += chunk; });
    req.on('end', () => {
      if (state.redirect) {
        res.writeHead(302, { Location: state.redirect });
        return res.end();
      }
      if (req.url === '/') return res.end(JSON.stringify(state.root));
      if (req.url === '/v1/models') {
        if (state.hang) return undefined;
        if (state.raw !== null) return res.end(state.raw);
        return res.end(JSON.stringify({ data: state.rows }));
      }
      if (req.url === '/v1/chat/completions') {
        state.chats.push({ authorization: req.headers.authorization, body: JSON.parse(body) });
        res.writeHead(200, { 'Content-Type': 'text/event-stream' });
        const chunk = (delta, finish) => `data: ${JSON.stringify({ id: 'fixture', object: 'chat.completion.chunk',
          created: 1, model: 'fixture', choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`;
        res.write(chunk({ role: 'assistant', content: 'ok' }, null));
        res.write(chunk({}, 'stop'));
        return res.end('data: [DONE]\n\n');
      }
      res.writeHead(404);
      return res.end('{}');
    });
    return undefined;
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => { server.closeAllConnections(); server.close(); });
  return { state, baseUrl: `http://127.0.0.1:${server.address().port}/v1` };
}

function piFixture(t, { baseUrl, seed = null, auth = null, enabled = true }) {
  const authDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mousecrew-local-magpie-'));
  t.after(() => fs.rmSync(authDir, { recursive: true, force: true }));
  const modelsPath = path.join(authDir, 'models.json');
  const authPath = path.join(authDir, 'auth.json');
  if (seed) fs.writeFileSync(modelsPath, JSON.stringify(seed, null, 2), { mode: 0o600 });
  if (auth) fs.writeFileSync(authPath, JSON.stringify(auth), { mode: 0o600 });
  const logs = [];
  const pi = new PiLogin({
    source: { locate: () => ({ entry: PI_ENTRY, cli: '/fixture/pi.js', executable: process.execPath,
      authDir, version: '0.87.0', appContext: true }) },
    ...(enabled ? { localMagpie: { baseUrl } } : {}),
    say: (level, text) => logs.push({ level, text }),
  });
  t.after(() => pi.destroy());
  return { pi, logs, authDir, modelsPath, authPath };
}

const readModels = file => JSON.parse(fs.readFileSync(file, 'utf8'));
const bytes = file => (fs.existsSync(file) ? fs.readFileSync(file) : null);
const magpieViews = providers => providers.filter(provider => provider.magpie === true);

async function waitFor(check, ms = 3000) {
  const start = performance.now();
  while (!check()) {
    if (performance.now() - start > ms) assert.fail('condition was not reached');
    await new Promise(resolve => setTimeout(resolve, 5));
  }
}

function holdStaleModelsReads(freshWhen = 'mousecrewMagpie') {
  const { syncBuiltinESMExports } = require('node:module');
  const original = fs.promises.readFile;
  const held = [];
  const release = () => { for (const resolve of held.splice(0)) resolve(); };
  const state = { staleReads: 0 };
  fs.promises.readFile = async function (file, ...rest) {
    const content = await original.call(this, file, ...rest);
    if (path.basename(String(file)) !== 'models.json') return content;
    if (String(content).includes(freshWhen)) {
      setImmediate(release);
      return content;
    }
    state.staleReads += 1;
    await new Promise(resolve => {
      held.push(resolve);
      setTimeout(resolve, 1000).unref();
    });
    return content;
  };
  syncBuiltinESMExports();
  return {
    state,
    restore() {
      release();
      fs.promises.readFile = original;
      syncBuiltinESMExports();
    },
  };
}

const herSeed = () => ({
  providers: {
    'mousecrew-handwritten': {
      name: 'Handmade', baseUrl: 'https://handmade.fixture/v1', api: 'openai-completions',
      mousecrewManaged: true, models: [{ id: 'handmade/one', contextWindow: 64_000 }],
    },
    [HER]: {
      name: 'magpie（码道）', baseUrl: 'http://127.0.0.1:3425/v1', api: 'openai-completions',
      mousecrewManaged: true,
      models: [
        { id: 'codearts/deepseek-v4.1-flash-1017', contextWindow: 1_048_576, reasoning: true },
        { id: 'codearts/kimi-k3', contextWindow: 200_000 },
        { id: 'codearts/glm-5.3', contextWindow: 200_000 },
      ],
    },
  },
});

test('本机没开 magpie：providers 跟改前一样，不建那家；关掉探也不发请求', async t => {
  const gone = http.createServer();
  await new Promise(resolve => gone.listen(0, '127.0.0.1', resolve));
  const deadUrl = `http://127.0.0.1:${gone.address().port}/v1`;
  await new Promise(resolve => gone.close(resolve));

  const wrong = await gateway(t);
  wrong.state.root = { name: 'something-else' };
  for (const baseUrl of [deadUrl, wrong.baseUrl]) {
    const h = piFixture(t, { baseUrl });
    const listed = await h.pi.listProviders();
    assert.deepEqual(magpieViews(listed.providers), []);
    assert.equal(fs.existsSync(h.modelsPath), false);
  }

  const off = await gateway(t);
  const h = piFixture(t, { baseUrl: off.baseUrl, enabled: false });
  const listed = await h.pi.listProviders();
  assert.deepEqual(magpieViews(listed.providers), []);
  assert.deepEqual(off.state.hits, []);
});

test('本机开着 magpie：自动出一家，字段照合同，不用她填钥匙就 loggedIn', async t => {
  const gw = await gateway(t);
  const h = piFixture(t, { baseUrl: gw.baseUrl });
  const listed = await h.pi.listProviders();
  const [magpie] = magpieViews(listed.providers);
  assert.equal(magpieViews(listed.providers).length, 1);
  assert.deepEqual({
    name: magpie.name, baseUrl: magpie.baseUrl, api: magpie.api, custom: magpie.custom,
    loggedIn: magpie.loggedIn, authSource: magpie.authSource,
  }, { name: 'magpie', baseUrl: gw.baseUrl, api: 'openai-completions', custom: true, loggedIn: true, authSource: null });

  const saved = readModels(h.modelsPath).providers[magpie.id];
  assert.equal(saved.apiKey, LocalMagpie.PLACEHOLDER_KEY);
  assert.ok(!saved.apiKey.startsWith('!') && !saved.apiKey.startsWith('$'));
  assert.deepEqual(saved.models, [
    { id: 'auto/deepseek-v4.1-flash', name: 'DeepSeek V4.1 Flash', contextWindow: 1_048_576, reasoning: true },
    { id: 'devin/swe-2-1', name: 'SWE-2.1', contextWindow: 500_000, reasoning: true },
    { id: 'codearts/kimi-k3', name: 'Kimi-K3', contextWindow: 1_048_576, reasoning: true },
    { id: 'codearts/glm-5.3', name: 'GLM-5.3', contextWindow: 200_000 },
    { id: 'codex/gpt-6-astra', name: 'GPT-6-Astra', contextWindow: 1_048_576, reasoning: true },
  ]);
  const authWritten = bytes(h.authPath) || Buffer.from('{}');
  assert.ok(!authWritten.toString().includes(LocalMagpie.PLACEHOLDER_KEY), '⛔ 写 auth.json');
  assert.deepEqual(Object.keys(JSON.parse(authWritten.toString())), [], '新设备不往 auth.json 里存东西');

  const models = await h.pi.listModels(magpie.id);
  assert.deepEqual(models.map(model => [model.id, model.supplier, model.supplierName]), [
    ['auto/deepseek-v4.1-flash', 'auto', 'routing group'],
    ['devin/swe-2-1', 'devin', 'Devin'],
    ['codearts/kimi-k3', 'codearts', '码道 CodeArts'],
    ['codearts/glm-5.3', 'codearts', '码道 CodeArts'],
    ['codex/gpt-6-astra', 'codex', 'Codex'],
  ]);
  assert.deepEqual(gw.state.hits, ['/', '/v1/models', '/', '/v1/models'], '建那家先认再拉、读清单每次也先认');
  const settled = gw.state.hits.length;
  await h.pi.listProviders();
  assert.equal(gw.state.hits.length, settled, '有了那家就不再探');
  assert.deepEqual(await h.pi.listModels(magpie.id), models);
});

test('并进她那家：id 不变、auth.json 字节不变、1017 排最前、别的服务商一字不差', async t => {
  const gw = await gateway(t);
  const seed = herSeed();
  const h = piFixture(t, { baseUrl: gw.baseUrl, seed, auth: { [HER]: { type: 'api_key', key: HER_KEY } } });
  const authBefore = bytes(h.authPath);
  const listed = await h.pi.listProviders();
  assert.deepEqual(gw.state.hits, ['/', '/v1/models'], '没标记的旧条目先确认、再并进来');
  await h.pi.listProviders();
  assert.deepEqual(gw.state.hits, ['/', '/v1/models'], '有了标记就不再探');
  const [magpie] = magpieViews(listed.providers);
  assert.equal(magpie.id, HER);
  assert.equal(magpie.name, 'magpie');
  assert.equal(magpie.loggedIn, true);

  const models = await h.pi.listModels(HER);
  assert.equal(models[0].id, 'codearts/deepseek-v4.1-flash-1017');
  assert.deepEqual({ name: models[0].name, contextWindow: models[0].contextWindow, reasoning: models[0].reasoning },
    { name: 'codearts/deepseek-v4.1-flash-1017', contextWindow: 1_048_576, reasoning: true });
  assert.deepEqual(models.slice(1, 3).map(model => model.id), ['auto/deepseek-v4.1-flash', 'devin/swe-2-1']);
  assert.deepEqual(models[0].supplierName, '码道 CodeArts');

  const saved = readModels(h.modelsPath);
  assert.deepEqual(Object.keys(saved.providers), ['mousecrew-handwritten', HER], '⛔ 另建第二家');
  assert.deepEqual(saved.providers['mousecrew-handwritten'], seed.providers['mousecrew-handwritten']);
  assert.deepEqual(saved.providers[HER].models[0], seed.providers[HER].models[0], '手加的条目原样不动');
  assert.deepEqual(saved.providers[HER].mousecrewMagpie, { kept: ['codearts/deepseek-v4.1-flash-1017'] });
  assert.equal(saved.providers[HER].name, 'magpie');
  assert.equal(saved.providers[HER].apiKey, undefined, '存着钥匙的设备不写占位');
  assert.deepEqual(bytes(h.authPath), authBefore, 'auth.json 字节不变');
});

test('magpie 里关掉一组再读：那组没了，手加的还在；关掉又开回来照旧', async t => {
  const gw = await gateway(t);
  const h = piFixture(t, { baseUrl: gw.baseUrl, seed: herSeed() });
  await h.pi.listProviders();
  await h.pi.listModels(HER);

  gw.state.rows = gw.state.rows.filter(item => !item.id.startsWith('codex/'));
  const afterDrop = await h.pi.listModels(HER);
  assert.equal(afterDrop.some(model => model.id === 'codex/gpt-6-astra'), false);
  assert.equal(afterDrop[0].id, 'codearts/deepseek-v4.1-flash-1017');
  assert.deepEqual(afterDrop.filter(model => model.supplier === 'codex'), []);

  gw.state.rows = magpieRows();
  const back = await h.pi.listModels(HER);
  assert.equal(back.length, magpieRows().length + 1);
  assert.equal(back[0].id, 'codearts/deepseek-v4.1-flash-1017');
});

test('magpie 清单写了收图的模型：写进 input、清单回 input；没写、写坏的不带，也不判清单坏', async t => {
  const gw = await gateway(t);
  const h = piFixture(t, { baseUrl: gw.baseUrl });
  const [magpie] = magpieViews((await h.pi.listProviders()).providers);
  const saved = () => readModels(h.modelsPath).providers[magpie.id].models
    .filter(model => Object.hasOwn(model, 'input')).map(model => [model.id, model.input]);
  assert.deepEqual(saved(), []);

  gw.state.rows = [
    { ...row('devin/gemini-4-neon', 'Gemini 4 Neon', { label: 'Gemini 4 Neon · Devin' }),
      modalities: { input: ['text', 'image'], output: ['text'] } },
    { ...row('devin/swe-2-flash', 'SWE-2 Flash', { label: 'SWE-2 Flash · Devin' }), modalities: { input: ['text'] } },
    row('codex/gpt-6-astra', 'GPT-6-Astra', { label: 'GPT-6-Astra · Codex' }),
    { ...row('kiro/odd-shape', 'Odd Shape', { label: 'Odd Shape · Kiro' }), modalities: 'image' },
    { ...row('kiro/odd-input', 'Odd Input', { label: 'Odd Input · Kiro' }), modalities: { input: 'image' } },
  ];
  const models = await h.pi.listModels(magpie.id);
  assert.deepEqual(models.map(model => [model.id, model.input]), [
    ['devin/gemini-4-neon', ['text', 'image']],
    ['devin/swe-2-flash', ['text']],
    ['codex/gpt-6-astra', ['text']],
    ['kiro/odd-shape', ['text']],
    ['kiro/odd-input', ['text']],
  ]);
  assert.deepEqual(saved(), [['devin/gemini-4-neon', ['text', 'image']]]);
});

test('地址相同的旧手填项、本机没开 magpie：名字照旧、还能改设置，文件不动', async t => {
  const gone = http.createServer();
  await new Promise(resolve => gone.listen(0, '127.0.0.1', resolve));
  const deadUrl = `http://127.0.0.1:${gone.address().port}/v1`;
  await new Promise(resolve => gone.close(resolve));

  const seed = herSeed();
  const h = piFixture(t, { baseUrl: deadUrl, seed });
  const before = bytes(h.modelsPath);
  const listed = await h.pi.listProviders();
  assert.deepEqual(magpieViews(listed.providers), []);
  const raw = listed.providers.find(provider => provider.id === HER);
  assert.equal(raw.name, 'magpie（码道）', '没确认前不改名');
  assert.deepEqual(bytes(h.modelsPath), before, '文件一字不差');

  const edited = await h.pi.updateProvider(HER, { name: '改一下', baseUrl: 'https://elsewhere.fixture/v1',
    api: 'openai-completions', models: [{ id: 'codearts/kimi-k3' }] });
  assert.equal(edited.name, '改一下', '没确认前照旧能改');
});

test('并进没钥匙的旧条目：首次列表就可用，占位写进去，id 和 auth.json 都不动', async t => {
  const gw = await gateway(t);
  const seed = herSeed();
  const h = piFixture(t, { baseUrl: gw.baseUrl, seed });
  const listed = await h.pi.listProviders();
  const [magpie] = magpieViews(listed.providers);
  assert.equal(magpie.id, HER);
  assert.equal(magpie.loggedIn, true, '不用她填钥匙就可用');

  const saved = readModels(h.modelsPath).providers[HER];
  assert.equal(saved.apiKey, LocalMagpie.PLACEHOLDER_KEY);
  const authWritten = bytes(h.authPath) || Buffer.from('{}');
  assert.deepEqual(Object.keys(JSON.parse(authWritten.toString())), [], '不往 auth.json 里存东西');
  assert.deepEqual(Object.keys(readModels(h.modelsPath).providers), ['mousecrew-handwritten', HER]);
});

test('写 models.json 之前发出去的那次目录读晚落地，也不会把写之后的那个家盖回去', async t => {
  const gw = await gateway(t);
  const h = piFixture(t, { baseUrl: gw.baseUrl, seed: herSeed() });
  const context = await h.pi._context();
  const hold = holdStaleModelsReads();
  try {
    h.pi.catalog.refresh(context);
    await waitFor(() => hold.state.staleReads >= 1);
    const listed = await h.pi.listProviders();
    const [magpie] = magpieViews(listed.providers);
    assert.equal(magpie.loggedIn, true, '不用她填钥匙就可用');
    assert.equal(readModels(h.modelsPath).providers[HER].apiKey, LocalMagpie.PLACEHOLDER_KEY);
  } finally {
    hold.restore();
  }
});

test('普通模型清单那次读晚落地时，写之后的那次读要等它，首次 magpie 列表照旧 loggedIn', async t => {
  const gw = await gateway(t);
  const h = piFixture(t, { baseUrl: gw.baseUrl, seed: herSeed() });
  const context = await h.pi._context();
  await waitFor(() => !h.pi.catalog.refreshing && h.pi.catalog.finishedAt !== null);
  const spans = [];
  const refresh = context.runtime.refresh.bind(context.runtime);
  context.runtime.refresh = async options => {
    const span = { offline: options?.allowNetwork === false, start: performance.now(), end: null };
    spans.push(span);
    try {
      return await refresh(options);
    } finally {
      span.end = performance.now();
    }
  };
  const hold = holdStaleModelsReads();
  let plain;
  try {
    plain = h.pi.listModels('openai');
    await waitFor(() => hold.state.staleReads >= 1);
    const listed = await h.pi.listProviders();
    const [magpie] = magpieViews(listed.providers);
    assert.equal(magpie.loggedIn, true, '不用她填钥匙就可用');
  } finally {
    hold.restore();
    await plain?.catch(() => {});
  }
  const offline = spans.filter(span => span.offline);
  for (let index = 1; index < offline.length; index += 1) {
    assert.equal(offline[index].start >= offline[index - 1].end, true,
      `第 ${index + 1} 次配置读在第 ${index} 次还没落地时就开始了`);
  }
});

test('3425 上换了别的服务：读模型照上次回、文件不动、供应商显示名空', async t => {
  const gw = await gateway(t);
  const h = piFixture(t, { baseUrl: gw.baseUrl, seed: herSeed() });
  await h.pi.listProviders();
  const good = await h.pi.listModels(HER);
  const before = bytes(h.modelsPath);

  gw.state.root = { name: 'something-else' };
  const listed = await h.pi.listModels(HER);
  assert.deepEqual(listed.map(model => model.id), good.map(model => model.id));
  assert.deepEqual(listed.map(model => model.supplierName), good.map(() => null));
  assert.deepEqual(bytes(h.modelsPath), before, '不是 magpie 就不许改写');
});

test('地址相同的旧手填项、3425 上不是 magpie：读模型照旧，不带供应商字段、不探它', async t => {
  const wrong = await gateway(t);
  wrong.state.root = { name: 'something-else' };
  const seed = herSeed();
  const h = piFixture(t, { baseUrl: wrong.baseUrl, seed });
  const before = bytes(h.modelsPath);
  const models = await h.pi.listModels(HER);
  assert.deepEqual(models.map(model => model.id), ['codearts/deepseek-v4.1-flash-1017',
    'codearts/kimi-k3', 'codearts/glm-5.3']);
  assert.ok(models.every(model => !('supplier' in model) && !('supplierName' in model)), '没确认那家就不带字段');
  assert.deepEqual(wrong.state.hits, [], '没确认那家就不探它');
  assert.deepEqual(bytes(h.modelsPath), before);
  assert.deepEqual(h.logs, []);
});

test('3425 回 302 跳出去：不跟随，照上次回', async t => {
  const outside = http.createServer((req, res) => {
    outside.hits += 1;
    res.end('{}');
  });
  outside.hits = 0;
  await new Promise(resolve => outside.listen(0, '127.0.0.1', resolve));
  t.after(() => { outside.closeAllConnections(); outside.close(); });

  const gw = await gateway(t);
  const h = piFixture(t, { baseUrl: gw.baseUrl, seed: herSeed() });
  await h.pi.listProviders();
  const good = await h.pi.listModels(HER);
  const before = bytes(h.modelsPath);

  gw.state.redirect = `http://127.0.0.1:${outside.address().port}/v1/models`;
  assert.deepEqual((await h.pi.listModels(HER)).map(model => model.id), good.map(model => model.id));
  assert.equal(outside.hits, 0, '请求不许跳出本机');
  assert.deepEqual(bytes(h.modelsPath), before);
});

test('拉不到就照上次存的回、文件字节不变，日志只说哪一步、几个', async t => {
  const gw = await gateway(t);
  const h = piFixture(t, { baseUrl: gw.baseUrl, seed: herSeed() });
  await h.pi.listProviders();
  const good = await h.pi.listModels(HER);
  const before = bytes(h.modelsPath);

  gw.state.raw = '{"data":[{"id":';
  const broken = await h.pi.listModels(HER);
  assert.deepEqual(broken.map(model => model.id), good.map(model => model.id));
  assert.deepEqual(bytes(h.modelsPath), before);

  gw.state.raw = JSON.stringify({ data: Array.from({ length: 501 }, (_, index) => row(`auto/m${index}`, `M${index}`)) });
  assert.equal((await h.pi.listModels(HER)).length, good.length);
  assert.deepEqual(bytes(h.modelsPath), before);

  gw.state.raw = null;
  gw.state.rows = [row('auto/only', 'Only'), { id: 'broken', display_name: 'Broken' }];
  assert.equal((await h.pi.listModels(HER)).length, good.length);
  assert.deepEqual(bytes(h.modelsPath), before);
  assert.equal((await h.pi.listModels(HER))[0].supplierName, null, '拉不到时 supplierName 是 null');

  gw.state.rows = magpieRows();
  gw.state.hang = true;
  const started = Date.now();
  const hung = await h.pi.listModels(HER);
  assert.equal(hung.length, good.length);
  assert.ok(Date.now() - started < 5_000, '清单拉取限时 3 秒');
  assert.deepEqual(bytes(h.modelsPath), before);

  assert.ok(h.logs.every(line => !line.text.includes('magpie_label') && !line.text.includes('display_name')));
  assert.ok(h.logs.some(line => line.text.includes('清单拉不到') && line.text.includes('501 个')));
  assert.ok(h.logs.some(line => line.text.includes('清单拉不到') && line.text.includes('shape')));
});

test('那家走改设置不接：409 magpie_provider_auto，文件字节不变', async t => {
  const gw = await gateway(t);
  const h = piFixture(t, { baseUrl: gw.baseUrl, seed: herSeed() });
  await h.pi.listProviders();
  const before = bytes(h.modelsPath);
  const attempt = { name: '改名', baseUrl: 'https://elsewhere.fixture/v1', api: 'openai-completions',
    models: [{ id: 'codearts/kimi-k3' }] };
  await assert.rejects(h.pi.updateProvider(HER, attempt), error => error.code === 'magpie_provider_auto');
  assert.deepEqual(bytes(h.modelsPath), before);

  const hand = await h.pi.updateProvider('mousecrew-handwritten', attempt);
  assert.equal(hand.name, '改名', '别的服务商照旧改');
});

test('同时来：自动同步和她手动加一家，两边写的都在', async t => {
  const gw = await gateway(t);
  const h = piFixture(t, { baseUrl: gw.baseUrl });
  const [added, listed] = await Promise.all([
    h.pi.addProvider({ name: '手动加的', baseUrl: 'https://manual.fixture/v1', api: 'openai-completions',
      models: [{ id: 'manual/one' }] }),
    h.pi.listProviders(),
  ]);
  assert.deepEqual(magpieViews(listed.providers).length, 1);
  const saved = readModels(h.modelsPath).providers;
  assert.ok(saved[added.id], '手动加的那家还在');
  assert.deepEqual(saved[added.id].models, [{ id: 'manual/one' }]);
  const [magpie] = Object.entries(saved).filter(([, provider]) => LocalMagpie.isMarkedMagpie(provider));
  assert.equal(magpie[1].models.length, magpieRows().length);
});

test('新设备：pi 的库读回写出来的那家，对假网关发一轮，收到占位钥匙和选的那个 id', async t => {
  const gw = await gateway(t);
  const h = piFixture(t, { baseUrl: gw.baseUrl });
  const [magpie] = magpieViews((await h.pi.listProviders()).providers);
  await h.pi.listModels(magpie.id);

  const module = await import(pathToFileURL(PI_ENTRY).href);
  const runtime = await module.ModelRuntime.create({ authPath: h.authPath, modelsPath: h.modelsPath });
  await runtime.refresh({ allowNetwork: false });
  assert.equal(runtime.config?.getError?.()?.message, undefined, 'pi 读这份 models.json 不报错');
  const models = runtime.getModels(magpie.id);
  assert.deepEqual(models.map(model => model.id), magpieRows().map(item => item.id));
  assert.deepEqual(runtime.getProviderAuthStatus(magpie.id), { configured: true, source: 'models_json_key' });

  const chosen = models.find(model => model.id === 'devin/swe-2-1');
  await runtime.completeSimple(chosen, { messages: [{ role: 'user', content: [{ type: 'text', text: 'ping' }] }] },
    { maxTokens: 1 });
  assert.equal(gw.state.chats.length, 1);
  assert.equal(gw.state.chats[0].authorization, `Bearer ${LocalMagpie.PLACEHOLDER_KEY}`);
  assert.equal(gw.state.chats[0].body.model, 'devin/swe-2-1');
});

test('测试进程里本机默认地址的 magpie 一律当没开：认身份那步就连不上，别的本机端口照常通', () => {
  const script = `const native = globalThis.fetch;
    require('./test/clean-caller-env.js');
    const http = require('node:http');
    const LocalMagpie = require('./src/lib/LocalMagpie');
    const port = new URL(new LocalMagpie().baseUrl).port;
    (async () => {
      try { await new LocalMagpie().pull(); console.log('pull reached'); }
      catch (error) { console.log('pull', error.step, error.reason); }
      for (const host of ['127.0.0.1', 'localhost']) {
        try { await fetch('http://' + host + ':' + port + '/'); console.log(host, 'reached'); }
        catch (error) { console.log(host, error.cause && error.cause.message); }
      }
      const other = http.createServer((req, res) => res.end('other'));
      await new Promise(resolve => other.listen(0, '127.0.0.1', resolve));
      console.log('other', await (await fetch('http://127.0.0.1:' + other.address().port + '/')).text());
      other.close();
      try { await fetch(new Request('http://127.0.0.1:' + port + '/v1/models')); console.log('request reached'); }
      catch (error) { console.log('request', error.cause && error.cause.code); }
      for (const [label, input] of [['url-like', { toString: () => 'data:text/plain,ok' }], ['invalid', 'not-a-url']]) {
        const outcomes = [];
        for (const fn of [native, fetch]) {
          let pending;
          try { pending = fn(input); } catch (error) { outcomes.push('sync ' + error.code); continue; }
          try { outcomes.push('body ' + await (await pending).text()); }
          catch (error) { outcomes.push('rejected ' + (error.cause && error.cause.code)); }
        }
        console.log(label, outcomes.join(' | '));
      }
    })();`;
  const child = spawnSync(process.execPath, ['-e', script], {
    cwd: path.resolve(__dirname, '..'), encoding: 'utf8', env: { ...process.env, HOME: os.tmpdir() },
  });
  assert.equal(child.status, 0, child.stderr);
  const lines = child.stdout.trim().split('\n');
  assert.equal(lines[0], 'pull identify unreachable');
  assert.match(lines[1], /^127\.0\.0\.1 Test isolation: local magpie at 127\.0\.0\.1:\d+ treated as not running$/);
  assert.match(lines[2], /^localhost Test isolation: local magpie at localhost:\d+ treated as not running$/);
  assert.equal(lines[3], 'other other');
  assert.equal(lines[4], 'request ECONNREFUSED', '用 Request 打这个地址也拦');
  assert.equal(lines[5], 'url-like body ok | body ok', '能转成网址的对象照原生读到内容');
  assert.equal(lines[6], 'invalid rejected ERR_INVALID_URL | rejected ERR_INVALID_URL', '写错的地址照原生返回被拒的 Promise，不同步抛');
});
