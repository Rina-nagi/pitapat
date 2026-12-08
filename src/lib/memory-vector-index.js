'use strict';

// 记忆条目的向量这一档的台子：key 文件的状态、算向量的后台队、补算。
// 写入 / 修改只把条目号丢进来（queue），算的时候另起一条链，⛔ 让写等它、⛔ 它失败连带写失败。

const MemoryVectorKeyFile = require('./memory-vector-key');
const MemoryVectorClient = require('./memory-vector-client');
const MemoryVectorRepository = require('./MemoryVectorRepository');
const { DEFAULTS } = MemoryVectorKeyFile;
const { scrubSecrets } = MemoryVectorKeyFile;

const BATCH = 16;
const CANDIDATE_PAGE = 200;
const TEXT_LIMIT = 1000;

function invalid(message) {
  return Object.assign(new Error(message), { code: 'invalid_request' });
}

const textOf = (row) => {
  const head = row.title ? `${row.title}\n` : '';
  return Array.from(`${head}${row.content || ''}`).slice(0, TEXT_LIMIT).join('');
};

function createMemoryVectorIndex({ store, keyFile, client, privateFiles, say, now, batch = BATCH }) {
  const repository = new MemoryVectorRepository(store);
  const file = new MemoryVectorKeyFile({ file: keyFile, privateFiles });
  const http = client || new MemoryVectorClient();
  const clock = now || (() => new Date().toISOString());
  let running = false;
  let error = null;
  // 服务商说这把 key 不认了：停在这儿，⛔ 再拿它去敲门（她把 key 换掉才重开）。
  let halted = false;

  const keyOf = () => file.read();

  const settings = () => {
    const { key, error: fileError } = keyOf();
    const shown = key || { ...DEFAULTS, savedAt: null };
    let vectors = { ready: 0, missing: 0 };
    if (key) vectors = repository.status({ model: key.embedModel });
    return scrubSecrets({
      configured: !!key,
      baseUrl: shown.baseUrl,
      embedModel: shown.embedModel,
      rerankModel: shown.rerankModel,
      savedAt: shown.savedAt,
      error: fileError || (key ? (halted ? 'unauthorized' : error) : null),
      vectors,
    }, key ? [key.apiKey] : []);
  };

  // 一批开工时手里那份 key 就是这批的身份（savedAt 变了就是换了 / 删了）。
  // 日志只写条目号和码，⛔ 正文、⛔ key；同一条重试也只记一行（下次触发它再坏才再记）。
  const skippedIds = new Set();
  const skipOne = (entryId, code) => {
    if (skippedIds.has(entryId)) return;
    skippedIds.add(entryId);
    if (say) say('error', `memory vector skipped: entry=${entryId} code=${code}`);
  };

  const sameKey = (key) => {
    const { key: current } = keyOf();
    return !!current && current.savedAt === key.savedAt;
  };

  const embedBatch = async (ids, key) => {
    const rows = ids.map((id) => repository.entry(id)).filter(Boolean);
    if (rows.length === 0) return 'continue';
    let vectors;
    try {
      vectors = await http.embed({ baseUrl: key.baseUrl, apiKey: key.apiKey, model: key.embedModel },
        rows.map(textOf));
    } catch (failure) {
      // 算的工夫她把 key 换了或者删了：这批连报错都不算，⛔ 把旧 key 的 401 记到新 key 头上。
      if (!sameKey(key)) return 'discard';
      // 生死表：补算时 401 ⇒ unauthorized；网络断、超时 ⇒ unreachable。
      const code = failure?.code;
      error = code === 'unauthorized' ? 'unauthorized'
        : code === 'bad_response' ? 'bad_response' : 'unreachable';
      if (error === 'unauthorized') halted = true;
      if (say) say('error', `memory vectors stopped: ${error}`);
      return 'stop';
    }
    // 这批不认：⛔ 写库、⛔ 改状态（换了 key 照新 key 从缺的重补，删了就停）。
    if (!sameKey(key)) return 'discard';
    const at = clock();
    rows.forEach((row, offset) => {
      // 在途被删掉的跳过它，⛔ 整批失败（外键会拦，先看一眼在不在）。
      if (!repository.entry(row.id)) return;
      // 这一条算坏了（回全零 / 非有限数）或写不进库：只跳过它，记一行，同批别的照写。
      if (vectors[offset] === null) return skipOne(row.id, 'bad_response');
      try {
        repository.transaction(() => repository.upsert({
          entryId: row.id, model: key.embedModel, contentHash: row.content_hash,
          vector: vectors[offset], updatedAt: at,
        }));
      } catch {
        skipOne(row.id, 'write_failed');
      }
    });
    error = null;
    return 'continue';
  };

  // 挑谁算：每次照库里现算缺的（没向量 / model、hash 对不上），⛔ 只认内存里那串号——
  // 一批真失败了，这几条下次触发（写条目、存 key、后台起来）自己回来。
  // 一页 200 条挑完了还没挑到没算过的（库比一页大），游标往后挪再挑，⛔ 挑满一页就收工。
  const nextBatch = (model, seen, cursor) => {
    let after = cursor;
    for (;;) {
      const page = repository.stale({ model, limit: CANDIDATE_PAGE, after });
      const fresh = page.filter((id) => !seen.has(id));
      if (fresh.length > 0) return { ids: fresh.slice(0, batch), cursor: after };
      if (page.length < CANDIDATE_PAGE) return { ids: [], cursor: after };
      after = page[page.length - 1];
    }
  };

  // 跑到一半又有人叫（比如她正好这段时间存了把新 key）：记下来，这一趟收尾时再跑一趟。
  let again = false;

  const drain = async () => {
    if (running) { again = true; return; }
    running = true;
    const seen = new Set();
    let cursor = 0;
    try {
      while (!halted) {
        const { key } = keyOf();
        if (!key) break;
        const picked = nextBatch(key.embedModel, seen, cursor);
        cursor = picked.cursor;
        const ids = picked.ids;
        if (ids.length === 0) break;
        ids.forEach((id) => seen.add(id));
        const outcome = await embedBatch(ids, key);
        if (outcome !== 'continue') break;
      }
    } finally {
      running = false;
      if (again) { again = false; queue(); }
    }
  };

  // 写入 / 改完正文 / 刚存好 key / 后台起来，都只是「叫一声」：挑谁算由库里现算。
  const queue = () => { setImmediate(() => { drain().catch(() => {}); }); };

  const reconcile = () => { if (!halted) queue(); };

  const save = async ({ apiKey, baseUrl, embedModel, rerankModel }) => {
    if (typeof apiKey !== 'string' || !apiKey.trim()) throw invalid('「apiKey」不能空。');
    const chosenBase = baseUrl === undefined ? DEFAULTS.baseUrl : MemoryVectorKeyFile.checkedBaseUrl(baseUrl);
    if (!chosenBase) throw invalid('「baseUrl」只许 https: 或本机的 http:，不能带账号密码。');
    const chosenEmbed = embedModel === undefined ? DEFAULTS.embedModel : embedModel;
    const chosenRerank = rerankModel === undefined ? DEFAULTS.rerankModel : rerankModel;
    for (const value of [chosenEmbed, chosenRerank]) {
      if (typeof value !== 'string' || !value.trim() || value.trim().length > 200) {
        throw invalid('模型名要是 1 到 200 字的文本。');
      }
    }
    const probe = { baseUrl: chosenBase, apiKey: apiKey.trim() };
    const [probeVector] = await http.embed({ ...probe, model: chosenEmbed.trim() }, ['今天天气不错。']);
    if (probeVector === null) throw new MemoryVectorClient.MemoryVectorFailure('bad_response');
    await http.rerank({ ...probe, model: chosenRerank.trim() }, '今天天气不错。', ['今天天气不错。', '明天可能要下雨。']);
    try {
      file.write({ baseUrl: chosenBase, apiKey: apiKey.trim(),
        embedModel: chosenEmbed.trim(), rerankModel: chosenRerank.trim(), savedAt: clock() });
    } catch (failure) {
      if (say) say('error', `memory vector key not saved: errno=${failure?.errno ?? 'unknown'}`);
      throw Object.assign(new Error('key 文件存不进去。'), { code: 'key_file_write_failed' });
    }
    error = null;
    halted = false;
    queue();
    return settings();
  };

  const remove = () => {
    file.remove();
    error = null;
    halted = false;
    return settings();
  };

  const beginRecall = () => {
    if (halted) return null;
    const { key } = keyOf();
    if (!key) return null;
    const current = () => {
      const state = keyOf().key;
      return state && Object.keys(key).every(field => state[field] === key[field]);
    };
    const guard = () => {
      if (!current()) throw new MemoryVectorClient.MemoryVectorFailure('vector_key_changed');
      if (halted) throw new MemoryVectorClient.MemoryVectorFailure('unauthorized');
    };
    const request = async (model, options, perform) => {
      guard();
      const connection = { baseUrl: key.baseUrl, apiKey: key.apiKey, model };
      let result;
      try {
        result = await perform(connection);
      } catch (failure) {
        if (failure?.code === 'unauthorized' && !options?.signal?.aborted && current()) {
          halted = true;
          error = 'unauthorized';
        }
        throw failure;
      }
      guard();
      return result;
    };
    return {
      embed: (text, options) => request(key.embedModel, options, connection => http.embed(connection, [text], options)),
      rerank: (text, documents, options) => request(key.rerankModel, options,
        connection => http.rerank(connection, text, documents, documents.length, options)),
      vectors(scope, dims) {
        guard();
        return repository.snapshot({ ...scope, model: key.embedModel, dims });
      },
    };
  };

  const index = { settings, save, remove, queue, reconcile, repository, beginRecall };
  setImmediate(() => { queue(); });
  return index;
}

const registry = new WeakMap();

function indexFor(store, keyFile, options = {}) {
  if (!registry.has(store)) {
    registry.set(store, createMemoryVectorIndex({ store, keyFile, ...options }));
  }
  return registry.get(store);
}

module.exports = createMemoryVectorIndex;
module.exports.indexFor = indexFor;