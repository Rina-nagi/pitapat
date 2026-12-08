'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { open } = require('../src/db');
const MemoryLibrary = require('../src/lib/memory-library');
const MemoryRepository = require('../src/lib/MemoryRepository');
const createMemoryVectorIndex = require('../src/lib/memory-vector-index');
const { indexFor } = createMemoryVectorIndex;
const MemoryVectorKeyFile = require('../src/lib/memory-vector-key');
const { keyFileFor } = require('../src/lib/memory-vector-key');
const MemoryVectorClient = require('../src/lib/memory-vector-client');
const conversationScope = require('../kit/core/conversationArchive/conversationScope');

const SCOPE = { partition: '', workspaceId: 'desk' };
const HER = '昨天我们去看了海，风很大。她今天加班到很晚才回家。';
const DIMS = 8;

const fakeClient = (overrides = {}) => ({
  embed: async ({ model }, texts) => texts.map(() => Array.from({ length: DIMS }, (_, index) => (index + 1) * (model ? 1 : 1))),
  rerank: async () => [{ index: 0, score: 0.9 }, { index: 1, score: 0.1 }],
  ...overrides,
});

// 真客户端配本机假 fetch：记下每次调了哪儿、带了哪几句；不是 127.0.0.1 的地址当场抛，⛔ 出网。
// respond 回 JSON 原文（1e999 这种只能写在原文里）。
const localClient = (respond) => {
  const calls = [];
  const fetchImpl = async (url, init) => {
    const body = JSON.parse(init.body);
    calls.push({ url, body });
    if (new URL(url).hostname !== '127.0.0.1') throw new Error('off-box fetch refused');
    return new Response(respond(new URL(url).pathname, body), { status: 200, headers: { 'content-type': 'application/json' } });
  };
  return { calls, client: new MemoryVectorClient({ fetchImpl }) };
};

const GOOD = '[0.1,0.2,0.3]';
const embeddingsText = (input, embeddingOf = () => GOOD) => `{"data":[${input
  .map((text, index) => `{"index":${index},"embedding":${embeddingOf(text)}}`).join(',')}]}`;
const rerankText = (documents) => JSON.stringify({ results: documents.map((_, index) => ({ index, relevance_score: 0.5 })) });
const provider = (embeddingOf) => (pathname, body) => (pathname.endsWith('/embeddings')
  ? embeddingsText(body.input, embeddingOf) : rerankText(body.documents));

async function until(check, timeoutMs = 5000) {
  const started = Date.now();
  for (;;) {
    const value = await check();
    if (value) return value;
    if (Date.now() - started > timeoutMs) throw new Error('timed out waiting');
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

async function fixture(t, { client = fakeClient(), key = 'probe', say } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'memory-vectors-'));
  const store = open(path.join(root, 'store.db'));
  const tokenFile = path.join(root, 'token');
  fs.writeFileSync(tokenFile, 'x');
  const archive = {
    error: null,
    exportFor: () => {
      if (archive.error) throw archive.error;
      return [{ speaker: '她', content: HER }, { speaker: '小机', content: '我知道啦。' }];
    },
  };
  new MemoryRepository(store);
  const index = indexFor(store, keyFileFor(tokenFile), { client, ...(say ? { say } : {}) });
  if (key === 'probe') await index.save({ apiKey: 'test-vector-key', baseUrl: 'http://127.0.0.1:9/v1' });
  if (key === 'file') {
    new MemoryVectorKeyFile({ file: keyFileFor(tokenFile) }).write({
      baseUrl: 'http://127.0.0.1:9/v1', apiKey: 'test-vector-key',
      embedModel: 'BAAI/bge-m3', rerankModel: 'BAAI/bge-reranker-v2-m3', savedAt: new Date().toISOString() });
  }
  const library = new MemoryLibrary({ store, archive, tokenFile });
  t.after(() => {
    store.close();
    fs.rmSync(root, { recursive: true, force: true });
  });
  const rows = () => store.db.prepare('SELECT COUNT(*) AS n FROM memory_entries').get().n;
  const vectors = () => {
    try { return store.db.prepare('SELECT COUNT(*) AS n FROM memory_vectors').get().n; }
    catch { return 0; }
  };
  const seed = (content, hash) => store.db.prepare(`INSERT INTO memory_entries (partition, workspace_id, content, content_hash, title, source, status, created_at, updated_at)
    VALUES ('', 'desk', ?, ?, NULL, 'hand', 'current', '2026-01-01', '2026-01-01')`).run(content, hash);
  return { root, store, tokenFile, index, library, rows, vectors, seed };
}

test('召回快照只读当下工作区同模型同维且未过期的 current，向量写及级联删后不复用旧块', async (t) => {
  const h = await fixture(t, { key: null });
  const model = 'snapshot-model';
  const seed = (name, vector = [1, 0], overrides = {}) => {
    const id = Number(h.seed(name, name).lastInsertRowid);
    h.index.repository.upsert({ entryId: id, vector, model, contentHash: name, updatedAt: '2026-01-01', ...overrides });
    return id;
  };
  const current = seed('current');
  const review = seed('review');
  const foreign = seed('foreign');
  const stale = seed('stale', [1, 0], { contentHash: 'past' });
  const dimensional = seed('dimensional', [1, 0, 0]);
  const oldModel = seed('model', [1, 0], { model: 'old' });
  h.store.db.prepare("UPDATE memory_entries SET status = 'review' WHERE id = ?").run(review);
  h.store.db.prepare("UPDATE memory_entries SET workspace_id = 'other' WHERE id = ?").run(foreign);
  const snapshot = () => [...h.index.repository.snapshot({ ...SCOPE, model, dims: 2 })];
  assert.deepEqual(snapshot().map(row => row.entryId), [current]);
  snapshot()[0].vector[0] = -99;
  assert.deepEqual(Array.from(snapshot()[0].vector), [1, 0]);
  h.index.repository.upsert({ entryId: current, vector: [0, 1], model, contentHash: 'current', updatedAt: '2026-01-01' });
  assert.deepEqual(Array.from(snapshot()[0].vector), [0, 1]);
  h.library.remove(SCOPE, current);
  assert.equal(h.index.repository.get(current), null);
  assert.deepEqual(snapshot(), []);
  assert.ok([review, foreign, stale, dimensional, oldModel].every(id => h.index.repository.get(id)));
});

const three = [
  { content: '她喜欢在加班之后喝热的豆浆。', triggers: ['豆浆'] },
  { content: '周末我们去了海边看日落。', triggers: ['海边'] },
  { content: '她的猫叫团子，晚上睡在窗台上。', triggers: ['团子'] },
];

test('写进去的条目光算向量：写 3 条就有 3 条，再写 1 条变 4 条；向量归一化、BLOB 读回来是独立的拷贝', async (t) => {
  const h = await fixture(t);
  h.library.write(SCOPE, three, { source: 'import' });
  await until(() => h.index.settings().vectors.ready === 3);
  assert.deepEqual(h.index.settings().vectors, { ready: 3, missing: 0 });

  h.library.write(SCOPE, [{ content: '她又开始说想去北方看雪了。', triggers: ['看雪'] }], { source: 'import' });
  await until(() => h.index.settings().vectors.ready === 4);

  const first = h.store.db.prepare('SELECT * FROM memory_vectors ORDER BY entry_id').get();
  assert.equal(first.dims, DIMS);
  assert.equal(first.model, 'BAAI/bge-m3');
  const stored = h.index.repository.get(first.entry_id);
  assert.equal(stored.vector.length, DIMS);
  const length = Math.hypot(...stored.vector);
  assert.ok(Math.abs(length - 1) < 1e-6, '存的是归一化以后的');
  stored.vector[0] = 99;
  assert.notEqual(h.index.repository.get(first.entry_id).vector[0], 99, '读出来是拷贝，不是共享视图');
});

test('家里本机和bridged范围的条目都补向量，召回快照仍按范围隔离', async (t) => {
  const h = await fixture(t, { key: 'none' });
  const bridged = conversationScope({ bridged: true, bridgedDevice: 'member-a', workspaceIdentity: { id: 'desk' } });
  const localId = Number(h.seed(three[0].content, 'local-vector').lastInsertRowid);
  const remoteId = Number(h.seed(three[1].content, 'bridged-vector').lastInsertRowid);
  h.store.db.prepare('UPDATE memory_entries SET partition = ?, workspace_id = ? WHERE id = ?')
    .run(bridged.partition, bridged.workspaceId, remoteId);
  await h.index.save({ apiKey: 'test-vector-key', baseUrl: 'http://127.0.0.1:9/v1' });
  await until(() => h.index.repository.get(localId));
  assert.equal(h.index.repository.get(localId).dims, DIMS);
  assert.equal(h.index.repository.get(remoteId)?.dims, DIMS, 'bridged条目的向量必须真正落库');
  const recall = h.index.beginRecall();
  assert.deepEqual([...recall.vectors(SCOPE, DIMS)].map(row => row.entryId), [localId]);
  assert.deepEqual([...recall.vectors(bridged, DIMS)].map(row => row.entryId), [remoteId]);
  assert.deepEqual(h.index.settings().vectors, { ready: 2, missing: 0 });
});

test('dryRun 的那一轮不算向量；update 只有正文变了才重算', async (t) => {
  const h = await fixture(t);
  const preview = h.library.write(SCOPE, three, { source: 'import', dryRun: true });
  assert.equal(preview.length, 3);
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.equal(h.vectors(), 0);
  assert.deepEqual(h.index.settings().vectors, { ready: 0, missing: 0 });

  const [created] = h.library.write(SCOPE, [three[0]], { source: 'import' });
  await until(() => h.vectors() === 1);
  const before = h.index.repository.get(created.id);
  h.library.update(SCOPE, created.id, { triggers: ['热豆浆'] });
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.equal(h.index.repository.get(created.id).updatedAt, before.updatedAt, '只改触发词不算');

  h.library.update(SCOPE, created.id, { content: '她喜欢在加班之后喝冰的豆浆。' });
  await until(() => h.index.repository.get(created.id).contentHash !== before.contentHash);
});

test('向量服务挂了、回 401：条目照写进去，状态报得出来，写不跟着失败', async (t) => {
  const down = await fixture(t, { key: 'file', client: fakeClient({ embed: async () => { throw Object.assign(new Error('x'), { code: 'unreachable' }); } }) });
  const written = down.library.write(SCOPE, three, { source: 'import' });
  assert.equal(written.filter((result) => result.inserted).length, 3);
  assert.equal(down.rows(), 3);
  await until(() => down.index.settings().error === 'unreachable');
  assert.equal(down.vectors(), 0);

  const denied = await fixture(t, { key: 'file', client: fakeClient({ embed: async () => { throw Object.assign(new Error('x'), { code: 'unauthorized', upstreamStatus: 401 }); } }) });
  denied.library.write(SCOPE, three, { source: 'import' });
  await until(() => denied.index.settings().error === 'unauthorized');
  assert.equal(denied.rows(), 3);
  assert.equal(denied.vectors(), 0);
  // 已经知道服务商拒了，接着写照样成——写这条路不拿向量的状态当门槛。
  const later = denied.library.write(SCOPE, [{ content: '第二天她还是照常去上班了。', triggers: ['上班'] }], { source: 'import' });
  assert.equal(later.filter((result) => result.inserted).length, 1);
  assert.equal(denied.rows(), 4);
  assert.equal(denied.index.settings().error, 'unauthorized');
});

test('服务商拒了这一把以后不再去敲门：接着写条目也不调它，换钥匙才重开', async (t) => {
  let calls = 0;
  let denied = true;
  const h = await fixture(t, { key: 'file', client: fakeClient({
    embed: async ({ model }, texts) => {
      calls += 1;
      if (denied) throw Object.assign(new Error('x'), { code: 'unauthorized', upstreamStatus: 401 });
      return texts.map(() => Array.from({ length: DIMS }, (_, index) => index + 1));
    },
  }) });
  h.library.write(SCOPE, three, { source: 'import' });
  await until(() => h.index.settings().error === 'unauthorized');
  const afterDenied = calls;
  assert.ok(afterDenied > 0);
  h.library.write(SCOPE, [{ content: '知道了也不打招呼，还是照常去上班。', triggers: ['上班'] }], { source: 'import' });
  await new Promise((resolve) => setTimeout(resolve, 60));
  assert.equal(h.rows(), 4);
  assert.equal(calls, afterDenied, '401 之后普通写入不该再拿这把 key 去敲门');

  denied = false;
  await h.index.save({ apiKey: 'test-vector-key', baseUrl: 'http://127.0.0.1:9/v1' });
  assert.equal(h.index.settings().error, null);
  await until(() => h.vectors() === 4);
});

test('补算按页走：一页一页排完，「没向量」的比一页多也一个不落', async (t) => {
  const h = await fixture(t, { key: 'none', reconcilePage: 2 });
  // 直接进库：这些条目从没经过写入那条路，只有补算能把它们扫出来。
  const insert = h.store.db.prepare(`INSERT INTO memory_entries (partition, workspace_id, content, content_hash, title, source, status, created_at, updated_at)
    VALUES ('', 'desk', ?, ?, NULL, 'hand', 'current', '2026-01-01', '2026-01-01')`);
  for (let index = 1; index <= 5; index += 1) insert.run(`第 ${index} 条很早以前的记忆。`, `hash-early-${index}`);
  assert.equal(h.rows(), 5);
  await h.index.save({ apiKey: 'test-vector-key', baseUrl: 'http://127.0.0.1:9/v1' });
  await until(() => h.vectors() === 5);
  assert.deepEqual(h.index.settings().vectors, { ready: 5, missing: 0 });
});

test('补算赶上超时：状态报 unreachable（PUT 那边才是 timeout）', async (t) => {
  const slow = await fixture(t, { key: 'file', client: fakeClient({
    embed: async () => { throw Object.assign(new Error('x'), { code: 'timeout' }); },
  }) });
  slow.library.write(SCOPE, three, { source: 'import' });
  await until(() => slow.index.settings().error === 'unreachable');
  assert.equal(slow.vectors(), 0);
});

test('补算：库里本来就有的条目（没向量、或者换了模型）按批算回来', async (t) => {
  const h = await fixture(t);
  h.store.db.prepare(`INSERT INTO memory_entries (partition, workspace_id, content, content_hash, title, source, status, created_at, updated_at)
    VALUES ('', 'desk', '很早就有的一条记忆。', 'hash-early', NULL, 'hand', 'current', '2026-01-01', '2026-01-01')`).run();
  assert.deepEqual(h.index.settings().vectors, { ready: 0, missing: 1 });
  h.index.reconcile();
  await until(() => h.index.settings().vectors.ready === 1);

  h.store.db.prepare('UPDATE memory_vectors SET model = ?').run('old-model');
  assert.deepEqual(h.index.settings().vectors, { ready: 0, missing: 1 });
  h.index.reconcile();
  await until(() => h.index.settings().vectors.ready === 1);
});

test('没配 key 的时候写条目：条目照写，不算向量', async (t) => {
  const h = await fixture(t, { key: 'none' });
  const written = h.library.write(SCOPE, three, { source: 'import' });
  assert.equal(written.filter((result) => result.inserted).length, 3);
  assert.equal(h.rows(), 3);
  assert.equal(h.vectors(), 0);
  assert.deepEqual(h.index.settings().vectors, { ready: 0, missing: 0 });
});

test('key 文件权限松了：写条目照写，不拿它去算', async (t) => {
  if (process.platform === 'win32') {
    t.skip('Windows 上私有文件走 ACL，chmod 造不出「松了」的前提');
    return;
  }
  const h = await fixture(t, { key: 'file' });
  fs.chmodSync(keyFileFor(h.tokenFile), 0o644);
  h.library.write(SCOPE, three, { source: 'import' });
  await new Promise((resolve) => setTimeout(resolve, 60));
  assert.equal(h.rows(), 3);
  assert.equal(h.vectors(), 0);
  assert.equal(h.index.settings().error, 'key_file_unsafe');
});

test('补算撞 401：一批（16 条）之后就不再调了，剩下的等换了 key 再补', async (t) => {
  let calls = 0;
  let denied = true;
  const h = await fixture(t, { key: 'file', client: fakeClient({
    embed: async ({ model }, texts) => {
      calls += 1;
      if (denied) throw Object.assign(new Error('x'), { code: 'unauthorized', upstreamStatus: 401 });
      return texts.map(() => Array.from({ length: DIMS }, (_, index) => index + 1));
    },
  }) });
  for (let index = 1; index <= 20; index += 1) h.seed(`很早以前的第 ${index} 条。`, `hash-old-${index}`);
  h.index.queue();
  await until(() => h.index.settings().error === 'unauthorized');
  assert.equal(calls, 1, '一批 16 条撞 401 就停，后面的批没再去敲');
  assert.equal(h.vectors(), 0);

  denied = false;
  await h.index.save({ apiKey: 'test-vector-key', baseUrl: 'http://127.0.0.1:9/v1' });
  await until(() => h.vectors() === 20);
});

test('重起以后自己补算：新的一座台子起来就把缺的排上', async (t) => {
  const h = await fixture(t, { key: 'none' });
  for (let index = 1; index <= 3; index += 1) h.seed(`上次没算完的第 ${index} 条。`, `hash-restart-${index}`);
  new MemoryVectorKeyFile({ file: keyFileFor(h.tokenFile) }).write({
    baseUrl: 'http://127.0.0.1:9/v1', apiKey: 'test-vector-key',
    embedModel: 'BAAI/bge-m3', rerankModel: 'BAAI/bge-reranker-v2-m3', savedAt: '2026-11-18T02:00:00.000Z' });
  const fresh = createMemoryVectorIndex({ store: h.store, keyFile: keyFileFor(h.tokenFile), client: fakeClient() });
  await until(() => fresh.settings().vectors.ready === 3);
});

test('算的工夫她把 key 换了：旧批的 401 不算到新 key 头上', async (t) => {
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  let blocking = 0;
  const h = await fixture(t, { key: 'file', client: fakeClient({
    embed: async ({ model }, texts) => {
      blocking += 1;
      if (blocking === 1) {
        await gate;
        throw Object.assign(new Error('x'), { code: 'unauthorized', upstreamStatus: 401 });
      }
      return texts.map(() => Array.from({ length: DIMS }, (_, index) => index + 1));
    },
  }) });
  h.library.write(SCOPE, three, { source: 'import' });
  await until(() => blocking === 1);
  new MemoryVectorKeyFile({ file: keyFileFor(h.tokenFile) }).write({
    baseUrl: 'http://127.0.0.1:9/v1', apiKey: 'a-new-key', embedModel: 'BAAI/bge-m3',
    rerankModel: 'BAAI/bge-reranker-v2-m3', savedAt: '2026-11-18T03:00:00.000Z' });
  release();
  await new Promise((resolve) => setTimeout(resolve, 80));
  assert.equal(h.index.settings().error, null, '旧 key 的 401 不该记到新 key 头上');
  h.index.queue();   // 她换 key 走 PUT 那条路时由 save() 叫这一声；这里直接改写文件，补一次
  await until(() => h.vectors() === 3, 8000);
});

test('算的工夫她把 key 换了（这批还算得出来）：旧批不写库，新 key 自己重补', async (t) => {
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  let releaseRest;
  const rest = new Promise((resolve) => { releaseRest = resolve; });
  let attempt = 0;
  const h = await fixture(t, { key: 'file', client: fakeClient({
    embed: async ({ model }, texts) => {
      attempt += 1;
      const made = texts.map(() => Array.from({ length: DIMS }, (_, index) => index + 1));
      if (attempt === 1) {
        await gate;
        return made;
      }
      // 换 key 之后的那几批，断言完再放：不然别的路数（后台起来时那一声）抢先算完就成了噪声。
      await rest;
      return made;
    },
  }) });
  h.library.write(SCOPE, three, { source: 'import' });
  await until(() => attempt >= 1);
  new MemoryVectorKeyFile({ file: keyFileFor(h.tokenFile) }).write({
    baseUrl: 'http://127.0.0.1:9/v1', apiKey: 'a-new-key', embedModel: 'BAAI/bge-m3',
    rerankModel: 'BAAI/bge-reranker-v2-m3', savedAt: '2026-11-18T03:00:00.000Z' });
  release();
  await new Promise((resolve) => setTimeout(resolve, 120));
  assert.equal(h.vectors(), 0, '旧 key 算出来的那批不写库');
  h.index.queue();
  releaseRest();
  await until(() => h.vectors() === 3, 8000);
});

test('旧批还在途时她存了新 key：旧批丢掉，新的一批自己就起来了', async (t) => {
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  let attempt = 0;
  const h = await fixture(t, { key: 'file', client: fakeClient({
    embed: async ({ model }, texts) => {
      attempt += 1;
      const made = texts.map(() => Array.from({ length: DIMS }, (_, index) => index + 1));
      // 第一发是旧 key 那批（卡住）；第二、三发是 PUT 的两个真调；之后是算向量。
      if (attempt === 1) { await gate; return made; }
      if (attempt <= 3) return made;
      return made;
    },
    rerank: async () => [{ index: 0, score: 0.9 }, { index: 1, score: 0.1 }],
  }) });
  h.library.write(SCOPE, three, { source: 'import' });
  await until(() => attempt === 1);
  await h.index.save({ apiKey: 'a-new-key', baseUrl: 'http://127.0.0.1:9/v1' });   // 存新 key 时旧批还在途
  assert.equal(h.index.settings().configured, true);
  await new Promise((resolve) => setTimeout(resolve, 50));   // 让存 key 时叫的那一声在没有「收尾再跑」的情况下也先落地
  release();
  await until(() => h.vectors() === 3, 8000);   // 不用谁再叫一声
});

test('算的工夫条目被删了：只跳过它，同批别的照写', async (t) => {
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  let attempt = 0;
  const h = await fixture(t, { key: 'file', client: fakeClient({
    embed: async ({ model }, texts) => {
      attempt += 1;
      if (attempt === 1) await gate;
      return texts.map(() => Array.from({ length: DIMS }, (_, index) => index + 1));
    },
  }) });
  const written = h.library.write(SCOPE, three, { source: 'import' });
  const ids = written.map((result) => result.id);
  await until(() => attempt === 1);
  assert.equal(h.library.remove(SCOPE, ids[1]), true);
  release();
  await until(() => h.vectors() === 2, 8000);
  const left = h.store.db.prepare('SELECT entry_id FROM memory_vectors ORDER BY entry_id').all().map((row) => row.entry_id);
  assert.deepEqual(left, [ids[0], ids[2]]);
});

test('一批真失败了：那几条下次被触发（写条目、存 key）自己回来，失败只记一行日志', async (t) => {
  const lines = [];
  let down = true;
  const h = await fixture(t, { key: 'file', say: (level, text) => lines.push({ level, text }), client: fakeClient({
    embed: async ({ model }, texts) => {
      if (down) throw Object.assign(new Error('x'), { code: 'unreachable' });
      return texts.map(() => Array.from({ length: DIMS }, (_, index) => index + 1));
    },
  }) });
  h.library.write(SCOPE, three, { source: 'import' });
  await until(() => h.index.settings().error === 'unreachable');
  assert.equal(h.vectors(), 0);
  assert.equal(h.index.settings().vectors.missing, 3, '缺几条照实报');
  assert.ok(lines.length >= 1);
  assert.equal(lines[0].level, 'error');
  assert.ok(lines.every((line) => !line.text.includes(HER) && !line.text.includes('test-vector-key')), '日志里没有正文、没有 key');

  down = false;
  h.library.write(SCOPE, [{ content: '又想起来一件事：明天下班去买豆浆。', triggers: ['豆浆'] }], { source: 'import' });
  await until(() => h.vectors() === 4, 8000);
  assert.equal(h.index.settings().error, null);
});

test('删掉条目，向量跟着删（外键级联）', async (t) => {
  const h = await fixture(t);
  const [created] = h.library.write(SCOPE, [three[0]], { source: 'import' });
  await until(() => h.vectors() === 1);
  assert.equal(h.library.remove(SCOPE, created.id), true);
  assert.equal(h.vectors(), 0);
});
test('待审（review）的条目也算向量，不只是 current', async (t) => {
  const h = await fixture(t);
  const [pending] = h.library.write(SCOPE, [{ content: '她喜欢喝豆浆。', triggers: [] }], { source: 'import' });
  assert.equal(pending.status, 'review');
  await until(() => h.index.settings().vectors.ready === 1);
  assert.equal(h.index.repository.get(pending.id).dims, DIMS);
});

test('客户端说这一格算坏了（null）：只跳过它、记一行，同批别的照写，⛔ 整批回滚', async (t) => {
  const lines = [];
  const h = await fixture(t, {
    key: 'file',
    say: (level, message) => lines.push([level, message]),
    client: fakeClient({
      embed: async ({ model }, texts) => texts.map((text) => (
        text.includes('豆浆') || text.includes('海边') ? null : Array.from({ length: DIMS }, () => 0.5))),
    }),
  });
  const written = h.library.write(SCOPE, three, { source: 'import' });
  const ids = written.map((result) => result.id);
  await until(() => h.vectors() === 1, 8000);
  const left = h.store.db.prepare('SELECT entry_id FROM memory_vectors ORDER BY entry_id').all().map((row) => row.entry_id);
  assert.deepEqual(left, [ids[2]], '算坏的两条都不写，好的那条照写');
  assert.equal(h.index.settings().error, null, '不算整批失败');
  const skipped = lines.filter(([level, message]) => level === 'error' && message.includes('memory vector skipped'));
  assert.equal(skipped.length, 2);
  for (const [, message] of skipped) {
    assert.ok(message.includes('code=bad_response'));
    assert.ok(!message.includes(HER) && !message.includes('test-vector-key'), '日志不带正文、不带 key');
  }
});

test('仓库比一页大（250 条没向量）：一页一页挑完，全补上', async (t) => {
  const h = await fixture(t, { key: 'file' });
  for (let index = 0; index < 250; index += 1) {
    h.store.db.prepare(`INSERT INTO memory_entries (partition, workspace_id, content, content_hash, title, source, status, created_at, updated_at)
      VALUES ('', 'desk', ?, ?, NULL, 'hand', 'current', '2026-01-01', '2026-01-01')`).run(`第 ${index} 条老条目。`, `h${index}`);
  }
  h.index.queue();
  await until(() => h.vectors() === 250, 30000);
  assert.equal(h.index.settings().vectors.missing, 0);
});

test('一页都算不动的条目（客户端回 null）+ 后面的好条目：游标往后挪，好的那 50 条照补上，⛔ 挑满一页就收工', async (t) => {
  const lines = [];
  const h = await fixture(t, {
    key: 'file',
    say: (level, message) => lines.push([level, message]),
    client: fakeClient({
      embed: async ({ model }, texts) => texts.map((text) => (
        text.includes('坏') ? null : Array.from({ length: DIMS }, () => 0.5))),
    }),
  });
  for (let index = 0; index < 250; index += 1) {
    h.store.db.prepare(`INSERT INTO memory_entries (partition, workspace_id, content, content_hash, title, source, status, created_at, updated_at)
      VALUES ('', 'desk', ?, ?, NULL, 'hand', 'current', '2026-01-01', '2026-01-01')`)
      .run(index < 200 ? `第 ${index} 坏条目。` : `第 ${index} 好条目。`, `h${index}`);
  }
  h.index.queue();
  await until(() => h.vectors() === 50, 30000);
  assert.equal(h.index.settings().vectors.missing, 200);
  assert.equal(lines.filter(([level, message]) => level === 'error' && message.includes('code=bad_response')).length, 200);
});

test('真客户端：一批里一条向量带 1e999、一条好的 ⇒ 只跳过坏的那条，好的照写，补算不停', async (t) => {
  const lines = [];
  const local = localClient(provider((text) => (text.includes('豆浆') ? '[1e999,0.5,0.5]' : GOOD)));
  const h = await fixture(t, { key: 'file', client: local.client, say: (level, message) => lines.push([level, message]) });
  const written = h.library.write(SCOPE, three.slice(0, 2), { source: 'import' });
  const [bad, good] = written.map((result) => result.id);
  await until(() => h.vectors() === 1);
  const embedCalls = local.calls.filter((call) => call.url.endsWith('/embeddings'));
  assert.equal(embedCalls.length, 1, '两条在同一批里算');
  assert.equal(embedCalls[0].body.input.length, 2);
  const left = h.store.db.prepare('SELECT entry_id FROM memory_vectors').all().map((row) => row.entry_id);
  assert.deepEqual(left, [good]);
  assert.equal(h.index.settings().error, null, '不算整批失败');
  const skipped = lines.filter(([level, message]) => level === 'error' && message.includes('memory vector skipped'));
  assert.deepEqual(skipped.map(([, message]) => message), [`memory vector skipped: entry=${bad} code=bad_response`]);
  assert.ok(!lines.some(([, message]) => message.includes('豆浆') || message.includes('test-vector-key')), '日志不带正文、不带 key');

  h.library.write(SCOPE, [three[2]], { source: 'import' });
  await until(() => h.vectors() === 2);
  assert.ok(local.calls.every((call) => new URL(call.url).hostname === '127.0.0.1'));
});

test('真客户端 embed：单独一格坏了回 null，外形不对整批抛 bad_response', async () => {
  const raw = { text: '' };
  const { client } = localClient(() => raw.text);
  const opts = { baseUrl: 'http://127.0.0.1:9/v1', apiKey: 'test-vector-key', model: 'm' };
  const cells = ['[]', '[0.1,null]', '[0.1,"0.2"]', '[1e999,0.1]', '[0,0,0]', GOOD];
  raw.text = `{"data":[${cells.map((cell, index) => `{"index":${index},"embedding":${cell}}`).join(',')}]}`;
  assert.deepEqual(await client.embed(opts, cells.map((_, index) => `第 ${index} 句`)),
    [null, null, null, null, null, [0.1, 0.2, 0.3]]);

  const shapes = [
    ['data 不是数组', '{"data":"x"}', 1],
    ['条数对不上', `{"data":[{"index":0,"embedding":${GOOD}}]}`, 2],
    ['index 乱序', `{"data":[{"index":1,"embedding":${GOOD}},{"index":0,"embedding":${GOOD}}]}`, 2],
    ['embedding 不是数组', '{"data":[{"index":0,"embedding":"x"}]}', 1],
  ];
  for (const [name, text, count] of shapes) {
    raw.text = text;
    await assert.rejects(client.embed(opts, Array.from({ length: count }, () => '一句')),
      (error) => error.code === 'bad_response', name);
  }
});

test('写库失败：只跳过那一条、记一行 write_failed，同批别的照写', async (t) => {
  const lines = [];
  const local = localClient(provider());
  const h = await fixture(t, { key: 'file', client: local.client, say: (level, message) => lines.push([level, message]) });
  const bad = Number(h.seed('她第一次去北海道是冬天。', 'w1').lastInsertRowid);
  const good = Number(h.seed('她最喜欢的面包是可颂。', 'w2').lastInsertRowid);
  const upsert = h.index.repository.upsert.bind(h.index.repository);
  h.index.repository.upsert = (row) => {
    if (row.entryId === bad) throw new Error('SQLITE_FULL: database or disk is full');
    return upsert(row);
  };
  h.index.queue();
  await until(() => h.vectors() === 1);
  const left = h.store.db.prepare('SELECT entry_id FROM memory_vectors').all().map((row) => row.entry_id);
  assert.deepEqual(left, [good]);
  const failed = lines.filter(([, message]) => message.includes('code=write_failed'));
  assert.deepEqual(failed.map(([level, message]) => [level, message]),
    [['error', `memory vector skipped: entry=${bad} code=write_failed`]]);
  assert.ok(!lines.some(([, message]) => message.includes('北海道') || message.includes('SQLITE_FULL') || message.includes('test-vector-key')));
  assert.equal(h.index.settings().error, null);
});

test('没配 key：排上的那一趟真跑完也不调服务商、不算；随后配上 key 就补齐', async (t) => {
  const local = localClient(provider());
  const h = await fixture(t, { key: 'none', client: local.client });
  h.library.write(SCOPE, three, { source: 'import' });
  // 写条目只是叫一声，补算在 setImmediate 里另起；等它那一趟跑完再断言。
  await new Promise((resolve) => setTimeout(resolve, 150));
  assert.equal(local.calls.length, 0, '没配 key 一次都不调');
  assert.equal(h.vectors(), 0);

  await h.index.save({ apiKey: 'test-vector-key', baseUrl: 'http://127.0.0.1:9/v1' });
  await until(() => h.vectors() === 3);
  assert.ok(local.calls.every((call) => new URL(call.url).hostname === '127.0.0.1'));
});
