'use strict';

// 向量 key：文件权限、三个口子、手机禁路、日志和回包里没有 key 的任何一截。

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const express = require('express');
const { open } = require('../src/db');
const MemoryRepository = require('../src/lib/MemoryRepository');
const { indexFor } = require('../src/lib/memory-vector-index');
const MemoryVectorKeyFile = require('../src/lib/memory-vector-key');
const { keyFileFor } = MemoryVectorKeyFile;
const { createRequireToken, ScopedTokenRegistry } = require('../src/lib/require-token');
const createMemoryVectorRouter = require('../src/routes/memory-vector-settings');
const MemoryVectorClient = require('../src/lib/memory-vector-client');
const createMemoryRouter = require('../src/routes/memory');

// 这把假 key 是测试自己造的本机假服务商凭据（不连任何真服务），运行时拼起来免得被脱敏扫描当成真 key。
const KEY = ['sk', 'vector', 'secret', '0123456789abcdef'].join('-');
const ROUTE = '/api/memory/vector-settings';
// Windows 上私有文件是 ACL 说了算，fs.stat 报的 POSIX 模式是假的（0o66 之类）：权限那格只在 POSIX 上判。
const posix = process.platform !== 'win32';

test('深洗自有 __proto__ 键：键保留、值脱敏，结果原型不变', () => {
  const input = { ['__proto__']: { token: KEY } };
  assert.equal(Object.hasOwn(input, '__proto__'), true);
  const cleaned = MemoryVectorKeyFile.scrubSecrets(input, [KEY]);
  assert.equal(Object.hasOwn(cleaned, '__proto__'), true, '洗完仍应保留自有键');
  assert.equal(cleaned.__proto__.token, '***');
  assert.equal(Object.getPrototypeOf(cleaned), Object.prototype);
});

async function until(check, timeoutMs = 5000) {
  const started = Date.now();
  for (;;) {
    const value = await check();
    if (value) return value;
    if (Date.now() - started > timeoutMs) throw new Error('timed out waiting');
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

// 一条「早就躺在库里、还没有向量」的记忆（不经过 write 那条路）。
function seedEntry(h, content, hash) {
  h.index.repository.db.prepare(`INSERT INTO memory_entries (partition, workspace_id, content, content_hash, title, source, status, created_at, updated_at)
    VALUES ('', 'desk', ?, ?, NULL, 'hand', 'current', '2026-01-01', '2026-01-01')`).run(content, hash);
}

// 本机假服务商：只认对的 key，回真的形状（不是原文回显）。
async function fakeProvider(t, { apiKey = KEY } = {}) {
  const seen = { bodies: [], auth: [] };
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (chunk) => { body += chunk; });
    req.on('end', () => {
      seen.auth.push(req.headers.authorization || '');
      seen.bodies.push(body);
      if (req.headers.authorization !== `Bearer ${apiKey}`) {
        res.writeHead(401, { 'content-type': 'application/json' });
        return res.end(JSON.stringify({ message: 'invalid api key' }));
      }
      if (req.url.endsWith('/embeddings')) {
        const input = JSON.parse(body).input;
        res.writeHead(200, { 'content-type': 'application/json' });
        return res.end(JSON.stringify({ data: input.map((_, index) => ({ index, embedding: [0.1, 0.2, 0.3] })) }));
      }
      const { documents } = JSON.parse(body);
      res.writeHead(200, { 'content-type': 'application/json' });
      return res.end(JSON.stringify({ results: documents.map((_, index) => ({ index, relevance_score: 0.5 })) }));
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(async () => {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  });
  return { seen, baseUrl: `http://127.0.0.1:${server.address().port}/v1` };
}

async function fixture(t, { client } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'memory-vector-key-'));
  const store = open(path.join(root, 'store.db'));
  new MemoryRepository(store);
  const tokenFile = path.join(root, 'token');
  fs.writeFileSync(tokenFile, 'x');
  const index = indexFor(store, keyFileFor(tokenFile), { client });
  const scopedTokens = new ScopedTokenRegistry();
  const windowToken = scopedTokens.create('one');
  const requireToken = createRequireToken({
    loadToken: () => 'test-app-token', scopedTokens,
    deviceKeys: { authenticate: (token) => (token === 'test-device-key' ? { id: 'device' } : null), trackConnection() {} },
    phoneKeys: { authenticate: (token) => (token === 'test-phone-key' ? { id: 'phone', name: '手机' } : null), trackConnection() {} },
  });
  const app = express();
  app.use(express.json());
  const gate = (req, res, next) => { if (requireToken(req, res)) next(); };
  app.use(createMemoryVectorRouter({ store, config: { tokenFile }, requireToken: gate, client }));
  const server = http.createServer(app);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(async () => {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
    store.close();
    fs.rmSync(root, { recursive: true, force: true });
  });
  const url = `http://127.0.0.1:${server.address().port}${ROUTE}`;
  const call = async (method, body, token = 'test-app-token') => {
    const response = await fetch(url, {
      method,
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    const text = await response.text();
    return { status: response.status, text, json: text ? JSON.parse(text) : null };
  };
  return { root, index, call, windowToken, store, file: keyFileFor(tokenFile) };
}

test('没配的时候 GET 报没配、给默认地址和模型，没有 key 那一栏', async (t) => {
  const h = await fixture(t);
  const got = await h.call('GET');
  assert.equal(got.status, 200);
  assert.equal(got.json.configured, false);
  assert.equal(got.json.baseUrl, 'https://api.siliconflow.cn/v1');
  assert.equal(got.json.embedModel, 'BAAI/bge-m3');
  assert.equal(got.json.rerankModel, 'BAAI/bge-reranker-v2-m3');
  assert.equal(got.json.savedAt, null);
  assert.equal(got.json.error, null);
  assert.deepEqual(got.json.vectors, { ready: 0, missing: 0 });
  assert.equal(fs.existsSync(h.file), false);
});

test('PUT 真调通才存：文件 0600、GET 回包和日志里找不到 key（连中间一截也找不到）', async (t) => {
  const provider = await fakeProvider(t);
  const h = await fixture(t);
  const middle = KEY.slice(6, 20);
  const put = await h.call('PUT', { apiKey: KEY, baseUrl: provider.baseUrl });
  assert.equal(put.status, 200);
  assert.equal(put.json.configured, true);
  assert.equal(put.json.savedAt !== null, true);
  assert.equal('apiKey' in put.json, false, 'PUT 回包也没有这一栏');
  assert.equal(put.json.baseUrl, provider.baseUrl, '地址照原样回去，不是 ***');
  assert.equal(put.json.embedModel, 'BAAI/bge-m3');
  assert.equal(put.json.rerankModel, 'BAAI/bge-reranker-v2-m3');
  assert.ok(!put.text.includes(KEY) && !put.text.includes(middle));

  if (posix) {
    const stat = fs.statSync(h.file);
    assert.equal(stat.mode & 0o077, 0, 'key 文件只有自己能读');
  }
  const saved = JSON.parse(fs.readFileSync(h.file, 'utf8'));
  assert.equal(saved.version, 1);
  assert.equal(saved.apiKey, KEY);
  assert.equal(saved.baseUrl, provider.baseUrl);
  assert.deepEqual(provider.seen.bodies.length, 2, '向量和重排各真调了一次');
  assert.equal(provider.seen.auth.every((value) => value === `Bearer ${KEY}`), true);

  const got = await h.call('GET');
  assert.ok(!got.text.includes(KEY) && !got.text.includes(middle));
  assert.equal('apiKey' in got.json, false);
  assert.equal(got.json.configured, true);
});

test('PUT 调不通就不存：401 回 422 unauthorized、地址不通回 unreachable、旧的 key 一动不动', async (t) => {
  const provider = await fakeProvider(t);
  const h = await fixture(t);
  assert.equal((await h.call('PUT', { apiKey: KEY, baseUrl: provider.baseUrl })).status, 200);
  const before = fs.readFileSync(h.file, 'utf8');

  const rejected = ['sk', 'wrong', 'sent', 'this', 'one', '0123456789'].join('-');
  const bad = await h.call('PUT', { apiKey: rejected, baseUrl: provider.baseUrl });
  assert.equal(bad.status, 422);
  assert.equal(bad.json.code, 'unauthorized');
  assert.equal(bad.json.upstreamStatus, 401);
  assert.ok(!bad.text.includes(KEY) && !bad.text.includes(rejected), '回包里没有送来的那把，也没有旧的那把');
  assert.equal(provider.seen.auth.filter((value) => value === `Bearer ${rejected}`).length, 1, '拿送来的那把真调了');
  assert.equal(fs.readFileSync(h.file, 'utf8'), before, '旧的 key 照旧');

  const dead = await h.call('PUT', { apiKey: KEY, baseUrl: 'http://127.0.0.1:9/v1' });
  assert.equal(dead.status, 422);
  assert.equal(dead.json.code, 'unreachable');
  assert.equal(fs.readFileSync(h.file, 'utf8'), before);

  const never = await fixture(t);
  const unreachable = await never.call('PUT', { apiKey: KEY, baseUrl: 'http://127.0.0.1:9/v1' });
  assert.equal(unreachable.json.code, 'unreachable');
  assert.equal(fs.existsSync(never.file), false, '没调通就什么都不存');
});

test('读回包读到一半卡住：PUT 归 timeout（422），不冒充别的码', async (t) => {
  const stalled = http.createServer((req, res) => {
    req.resume();
    res.writeHead(200, { 'content-type': 'application/json' });
    res.write('{"data":');        // 头到了、正文永远不结束
  });
  await new Promise((resolve) => stalled.listen(0, '127.0.0.1', resolve));
  t.after(async () => {
    stalled.closeAllConnections();
    await new Promise((resolve) => stalled.close(resolve));
  });
  const h = await fixture(t, { client: new MemoryVectorClient({ timeoutMs: 200 }) });
  const answer = await h.call('PUT', { apiKey: KEY, baseUrl: `http://127.0.0.1:${stalled.address().port}/v1` });
  assert.equal(answer.status, 422);
  assert.equal(answer.json.code, 'timeout');
  assert.equal(fs.existsSync(h.file), false);
});

test('body 里到处能塞 key：字段名、地址里带着也不回显，存进去以后 GET 也不带', async (t) => {
  const provider = await fakeProvider(t);
  const h = await fixture(t);
  const named = await h.call('PUT', { [KEY]: 1, apiKey: KEY });
  assert.equal(named.status, 400);
  assert.equal(named.json.code, 'invalid_request');
  assert.equal(named.text.includes(KEY), false, '字段名里的 key 不许回显');

  const inUrl = await h.call('PUT', { apiKey: KEY, baseUrl: `${provider.baseUrl}/${KEY}` });
  assert.equal(inUrl.status, 200);
  assert.equal(inUrl.text.includes(KEY), false, '成功回包里的地址得洗过');
  assert.equal(inUrl.json.baseUrl.includes('***'), true, '只遮 key 那一截，别把整个地址抹没');
  const read = await h.call('GET');
  assert.equal(read.text.includes(KEY), false, 'GET 的地址里也不许出现 key');
  assert.equal(read.json.baseUrl.includes(KEY), false);
});

test('PUT 的正文校验：多键、空 key、带账号密码的地址、非本机的 http: 都 400', async (t) => {
  const provider = await fakeProvider(t);
  const h = await fixture(t);
  const cases = [
    [{ apiKey: KEY, note: 'x' }, '多一个键'],
    [{ apiKey: '   ' }, '空 key'],
    [{ apiKey: KEY, baseUrl: 'http://example.com/v1' }, '外面 http:'],
    [{ apiKey: KEY, baseUrl: 'https://user:pass@example.com/v1' }, '带账号密码'],
    [{ apiKey: KEY, embedModel: 7 }, '模型不是文本'],
    [{ apiKey: KEY, baseUrl: provider.baseUrl, embedModel: '' }, '模型空'],
  ];
  for (const [body, why] of cases) {
    const got = await h.call('PUT', body);
    assert.equal(got.status, 400, why);
    assert.equal(got.json.code, 'invalid_request', why);
  }
  assert.equal(fs.existsSync(h.file), false);
});

test('PUT 测通以后，库里本来就缺向量的条目自己补上（不是只有新写的才算）', async (t) => {
  const provider = await fakeProvider(t);
  const h = await fixture(t);
  ['早就有的一条记忆。', '还有一条更早的。', '第三条也是旧的。'].forEach((text, index) => seedEntry(h, text, `hash-old-${index}`));
  assert.equal((await h.call('GET')).json.configured, false);
  const before = (await h.call('GET')).json.vectors;
  assert.equal(before.ready, 0, '没配的时候不算');
  assert.equal((await h.call('PUT', { apiKey: KEY, baseUrl: provider.baseUrl })).status, 200);
  await until(async () => (await h.call('GET')).json.vectors.ready === 3);
  assert.deepEqual((await h.call('GET')).json.vectors, { ready: 3, missing: 0 });
});

test('服务商回 200 但形状不对：422 bad_response，什么都不存', async (t) => {
  const wrong = http.createServer((req, res) => {
    req.resume();
    req.on('end', () => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ data: '这不是数组' }));
    });
  });
  await new Promise((resolve) => wrong.listen(0, '127.0.0.1', resolve));
  t.after(async () => {
    wrong.closeAllConnections();
    await new Promise((resolve) => wrong.close(resolve));
  });
  const h = await fixture(t);
  const put = await h.call('PUT', { apiKey: KEY, baseUrl: `http://127.0.0.1:${wrong.address().port}/v1` });
  assert.equal(put.status, 422);
  assert.equal(put.json.code, 'bad_response');
  assert.equal(fs.existsSync(h.file), false);
});

test('key 文件 JSON 坏了：当没配、报 key_file_unsafe、不拿它去算', async (t) => {
  const h = await fixture(t);
  fs.writeFileSync(h.file, '{ 这不是 json', { mode: 0o600 });
  const got = await h.call('GET');
  assert.equal(got.json.configured, false);
  assert.equal(got.json.error, 'key_file_unsafe');
  seedEntry(h, 'JSON 坏了以后还躺在这里的一条。', 'hash-broken');
  h.index.queue();
  await new Promise((resolve) => setTimeout(resolve, 60));
  assert.equal(h.index.settings().vectors.ready, 0);
});

test('就算哪一层把 key 带进了报错，回到界面上也洗掉', async (t) => {
  const provider = await fakeProvider(t);
  const leaky = {
    embed: async () => { throw new Error(`upstream said ${KEY} is invalid`); },
    rerank: async () => [],
  };
  const h = await fixture(t, { client: leaky });
  const put = await h.call('PUT', { apiKey: KEY, baseUrl: provider.baseUrl });
  assert.equal(put.status, 500);
  assert.ok(!put.text.includes(KEY), '报错里没有 key');
  assert.ok(put.text.includes('***'));
  assert.equal(fs.existsSync(h.file), false);
});

test('文件权限松了就当没配，报 key_file_unsafe，也不拿它去算', async (t) => {
  if (!posix) {
    t.skip('Windows 上私有文件走 ACL，chmod 造不出「松了」的前提；那台的 ACL 由写文件时的 assert 把关');
    return;
  }
  const provider = await fakeProvider(t);
  const h = await fixture(t);
  assert.equal((await h.call('PUT', { apiKey: KEY, baseUrl: provider.baseUrl })).status, 200);
  fs.chmodSync(h.file, 0o644);
  const got = await h.call('GET');
  assert.equal(got.json.configured, false);
  assert.equal(got.json.error, 'key_file_unsafe');
  assert.ok(!got.text.includes(KEY));
  assert.equal(await h.index.save({ apiKey: KEY, baseUrl: 'http://example.com' }).catch((error) => error.code), 'invalid_request');
});

test('DELETE 删掉 key 文件，GET 回到没配', async (t) => {
  const provider = await fakeProvider(t);
  const h = await fixture(t);
  await h.call('PUT', { apiKey: KEY, baseUrl: provider.baseUrl });
  seedEntry(h, 'DELETE 之前就已经算好向量的一条。', 'hash-kept');
  h.index.queue();
  await until(() => h.index.settings().vectors.ready === 1);
  const before = h.store.db.prepare('SELECT COUNT(*) AS n FROM memory_vectors').get().n;
  const gone = await h.call('DELETE');
  assert.equal(gone.status, 200);
  assert.equal(gone.json.configured, false);
  assert.equal(fs.existsSync(h.file), false);
  assert.equal(h.store.db.prepare('SELECT COUNT(*) AS n FROM memory_vectors').get().n, before, '向量留在库里');
});

test('手机、设备钥匙、窗口令牌走这三个口子都 403；应用令牌才放行', async (t) => {
  const h = await fixture(t);
  const refused = ['test-phone-key', 'test-device-key'].map(async (token) => {
    for (const method of ['GET', 'PUT', 'DELETE']) {
      const got = await h.call(method, method === 'PUT' ? { apiKey: KEY } : undefined, token);
      assert.equal(got.status, 403, `${method} ${token}`);
    }
  });
  await Promise.all(refused);
  assert.equal((await h.call('PUT', { apiKey: KEY }, h.windowToken)).status, 403, 'PUT 窗口令牌');
  assert.equal(fs.existsSync(h.file), false, '窗口令牌打不进 key 文件');
  for (const method of ['GET', 'DELETE']) {
    assert.equal((await h.call(method, undefined, h.windowToken)).status, 403, `${method} 窗口令牌`);
  }
  assert.equal((await h.call('GET')).status, 200);
});
test('接在真后台的挂载顺序里：DELETE 到向量路由（200），数字 id 那三条照旧', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'memory-vector-order-'));
  const store = open(path.join(root, 'store.db'));
  new MemoryRepository(store);
  const tokenFile = path.join(root, 'token');
  fs.writeFileSync(tokenFile, 'x');
  const index = indexFor(store, keyFileFor(tokenFile), { client: null });
  const removed = [];
  const memory = {
    remove: (scope, id) => { assert.deepEqual(scope, { partition: '', workspaceId: 'desk' }); removed.push(id); return false; },
    update: () => { throw Object.assign(new Error('not used'), { code: 'not_in_review' }); },
    approve: () => null,
  };
  const requireToken = createRequireToken({ loadToken: () => 'test-app-token', scopedTokens: new ScopedTokenRegistry() });
  const gate = (req, res, next) => { if (requireToken(req, res)) next(); };
  const app = express();
  app.use(express.json());
  // 和 server.js 一样：memory 路由先挂，agents 里的向量路由后挂。
  app.use(createMemoryRouter({ memory, manager: { list: () => [], get: () => null },
    workspace: { workspaces: () => [{ id: 'desk' }] }, homeBridge: { config: { kind: null } }, requireToken: gate }));
  app.use(createMemoryVectorRouter({ store, config: { tokenFile }, requireToken: gate }));
  const server = http.createServer(app);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(async () => {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
    index.remove();
    store.close();
    fs.rmSync(root, { recursive: true, force: true });
  });
  const base = `http://127.0.0.1:${server.address().port}`;
  const call = async (method, route) => {
    const response = await fetch(`${base}${route}`, { method, headers: { authorization: 'Bearer test-app-token' } });
    const text = await response.text();
    let json = null;
    try { json = text ? JSON.parse(text) : null; } catch { json = null; }
    return { status: response.status, json, text };
  };

  const gone = await call('DELETE', ROUTE);
  assert.equal(gone.status, 200);
  assert.equal(gone.json.configured, false);

  for (const method of ['DELETE', 'PATCH', 'POST']) {
    assert.equal((await call(method, `/api/memory/12${method === 'POST' ? '/approve' : ''}`)).status, 404);
  }
  assert.deepEqual(removed, []);
  assert.equal((await call('DELETE', '/api/workspaces/desk/memory/12')).status, 404);
  assert.deepEqual(removed, [12]);
  assert.equal((await call('PATCH', '/api/workspaces/desk/memory/12')).status, 409);
  assert.equal((await call('POST', '/api/workspaces/desk/memory/12/approve')).status, 404);
  assert.equal((await call('DELETE', '/api/workspaces/desk/memory/some-name')).status, 404);
});

test('门：PUT 把 key 当字段名递上来 → 400 里不带它', async (t) => {
  const provider = await fakeProvider(t);
  const h = await fixture(t);
  const other = ['sk', 'another', 'key', '9876543210abcdef'].join('-');
  const put = await h.call('PUT', { [KEY]: 1, apiKey: other, baseUrl: provider.baseUrl });
  assert.equal(put.status, 400);
  assert.equal(put.text.includes(KEY), false, '字段名里那把 key 也得洗掉');
  assert.equal(fs.existsSync(h.file), false);
});

test('存 key 文件失败：500 只给 code 和一句人话，不带路径和系统原文', { skip: posix ? false : 'Windows 上 chmod 拦不住写，造不出写不进去的夹子' }, async (t) => {
  const provider = await fakeProvider(t);
  const h = await fixture(t);
  fs.chmodSync(h.root, 0o500);
  const put = await h.call('PUT', { apiKey: KEY, baseUrl: provider.baseUrl });
  fs.chmodSync(h.root, 0o700);
  assert.equal(put.status, 500);
  assert.equal(put.json.code, 'key_file_write_failed');
  assert.equal(put.json.error.includes(h.root), false, '不带路径');
  assert.equal(/EACCES|EISDIR|errno/i.test(put.text), false, '不带系统原文');
  assert.equal(put.text.includes(KEY), false);
});

// 只认本机的真客户端：不是 127.0.0.1 的地址当场抛，⛔ 出网。
const localOnlyClient = () => new MemoryVectorClient({
  fetchImpl: async (url, init) => {
    if (new URL(url).hostname !== '127.0.0.1') throw new Error('off-box fetch refused');
    return fetch(url, init);
  },
});

test('PUT 测通时服务商回全零 / 1e999：422 bad_response，不存，旧的 key 文件一字不变', async (t) => {
  const embedding = { text: '[0,0,0]' };
  const odd = http.createServer((req, res) => {
    let body = '';
    req.on('data', (chunk) => { body += chunk; });
    req.on('end', () => {
      res.writeHead(200, { 'content-type': 'application/json' });
      if (req.url.endsWith('/embeddings')) return res.end(`{"data":[{"index":0,"embedding":${embedding.text}}]}`);
      const { documents } = JSON.parse(body);
      return res.end(JSON.stringify({ results: documents.map((_, index) => ({ index, relevance_score: 0.5 })) }));
    });
  });
  await new Promise((resolve) => odd.listen(0, '127.0.0.1', resolve));
  t.after(async () => {
    odd.closeAllConnections();
    await new Promise((resolve) => odd.close(resolve));
  });
  const baseUrl = `http://127.0.0.1:${odd.address().port}/v1`;
  const h = await fixture(t, { client: localOnlyClient() });

  const zero = await h.call('PUT', { apiKey: KEY, baseUrl });
  assert.equal(zero.status, 422);
  assert.equal(zero.json.code, 'bad_response');
  assert.equal(fs.existsSync(h.file), false, '全零：什么都不存');

  new MemoryVectorKeyFile({ file: h.file }).write({ baseUrl, apiKey: 'old-local-key',
    embedModel: 'BAAI/bge-m3', rerankModel: 'BAAI/bge-reranker-v2-m3', savedAt: '2026-01-01T00:00:00.000Z' });
  const before = fs.readFileSync(h.file, 'utf8');
  embedding.text = '[1e999,0.5,0.5]';
  const infinite = await h.call('PUT', { apiKey: KEY, baseUrl });
  assert.equal(infinite.status, 422);
  assert.equal(infinite.json.code, 'bad_response');
  assert.equal(fs.readFileSync(h.file, 'utf8'), before, '1e999：旧的 key 一动不动');
  assert.ok(!infinite.text.includes(KEY));
});
