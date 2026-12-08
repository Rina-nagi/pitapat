'use strict';

const assert = require('node:assert/strict');
const http = require('node:http');
const { test } = require('node:test');
const { setTimeout: wait } = require('node:timers/promises');
const { boot, fs, normalizeAgent, path, os } = require('./routes-helpers.cjs');
const createMemoryRecall = require('../src/lib/memory-recall');
const MemoryLibrary = require('../src/lib/memory-library');
const MemoryVectorClient = require('../src/lib/memory-vector-client');
const MemoryVectorKeyFile = require('../src/lib/memory-vector-key');
const rawRecall = require('../kit/core/memory/rawRecall');

const SCOPE = { partition: '', workspaceId: 'desk' };
const HEADER = '【记忆库翻出来的旧事，不是她刚说的话】';
const KEY = 'test-only-vector';
const DAY = 24 * 60 * 60 * 1000;
const ASK = '昨天那家螺蛳粉还记得吗';
const PAST = '那家螺蛳粉还不错，下次再去';
const REPLY = '我也记得那家，汤底很浓';
const at = (daysAgo) => new Date(Date.now() - daysAgo * DAY).toISOString();
async function until(check) {
  const stop = Date.now() + 4000;
  while (!check()) {
    if (Date.now() > stop) assert.fail('fixture did not reach expected stage');
    await wait(10);
  }
}

async function fixture(t, { configured = true, respond } = {}) {
  const workspaces = [{ id: 'desk', displayName: '这里', workDir: os.tmpdir() }];
  const agents = ['one', 'two'].map(id => ({ id, displayName: id, transport: 'local', runner: 'pi',
    pi: { provider: 'fake', model: 'fake' }, workspace: 'desk', compactKind: 'companion' }));
  const requests = [];
  const read = async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    const request = { url: req.url, body, res };
    requests.push(request);
    if (await respond?.(request)) return;
    const payload = req.url === '/embeddings' ? { data: body.input.map((_, index) => ({ index, embedding: [1, 0] })) }
      : { results: body.documents.map((_, index) => ({ index, relevance_score: 0.9 })) };
    res.end(JSON.stringify(payload));
  };
  const service = http.createServer((req, res) => {
    read(req, res).catch(() => { res.statusCode = 500; res.end(); });
  });
  await new Promise((resolve, reject) => { service.once('error', reject); service.listen(0, '127.0.0.1', resolve); });
  t.after(() => { service.closeAllConnections(); return new Promise(resolve => service.close(resolve)); });
  const h = await boot(t, agents.map(cfg => normalizeAgent(cfg, workspaces)), {}, { agents, workspaces });
  const tokenFile = path.join(h.dir, 'auth.json');
  const file = new MemoryVectorKeyFile({ file: MemoryVectorKeyFile.keyFileFor(tokenFile) });
  const key = { apiKey: KEY, baseUrl: `http://127.0.0.1:${service.address().port}`,
    embedModel: 'embed-model', rerankModel: 'rerank-model', savedAt: new Date().toISOString() };
  // 启动那一趟补算先看见「没配」，再给这份夹具放上 key。
  await wait(0);
  if (configured) file.write(key);
  const store = h.ctx.store;
  const lines = [];
  const logbook = { append: (entry) => lines.push(entry.text) };
  const library = new MemoryLibrary({ store, archive: h.ctx.conversationArchive, tokenFile });
  const recall = createMemoryRecall({ memory: library, store, manager: h.ctx.manager, homeBridge: null, logbook });
  h.ctx.conversationArchive.ready = true;
  const texts = new Set();
  const seed = (text, { when = at(2), role = 'user', window = 'two', name = 'two', session } = {}) => {
    const metadata = JSON.stringify({ dm: true, source: 'App', caller: 'dm', ...(session ? { localSessionId: session } : {}) });
    const info = store.db.prepare('INSERT INTO messages (channel, role, content, ts, metadata) VALUES (?, ?, ?, ?, ?)')
      .run(`dm-${window}`, role, text, when, metadata);
    const row = store.db.prepare('SELECT * FROM messages WHERE id = ?').get(Number(info.lastInsertRowid));
    h.ctx.conversationArchive.repository.bind(row, { id: window, displayName: name, runner: 'pi', model: 'fake',
      workspace: 'desk' }, SCOPE);
    texts.add(Number(info.lastInsertRowid));
    return Number(info.lastInsertRowid);
  };
  const entry = (overrides = {}) => library.write(SCOPE, [{ content: '木屋外下了一夜雪。', triggers: ['北海道'], ...overrides }],
    { source: 'hand' })[0];
  const run = async ({ message = ASK, id = 0, messageAt, window = 'one', session } = {}) => {
    const runtime = h.ctx.manager.runtime(window);
    if (session !== undefined) runtime._sessionLedger.localSessionId = session;
    const ask = { runtime, caller: 'dm', message, messageId: id, messageAt: messageAt || new Date().toISOString() };
    const prepared = await recall.prepare(ask);
    return { prepared, text: recall.prefix(ask, prepared) };
  };
  const rounds = () => recall.list(SCOPE, 50);
  return { ...h, requests, file, key, library, recall, seed, entry, run, rounds, lines, db: store.db, texts };
}

// ── 挑词 / 打分 / 片段（kit 纯判断） ───────────────────────────────

const row = (id, when, content, overrides = {}) => ({ messageId: id, at: when, speaker: '她',
  content, lower: content.toLowerCase(), windowId: 'two', ...overrides });

test('挑词：单字汉字段并成词，停用表 / 长度 / 纯数字丢掉，虚字断开', () => {
  const many = Array.from({ length: 10 }, (_, index) => row(index + 10, at(2), `第${index}条闲话`));
  const hit = rawRecall({ message: '昨天那家螺蛳粉还记得吗 2026 的 这个 一', messageId: 0, messages: many, now: Date.now(), windowId: 'one' });
  assert.deepEqual(hit, []);
  const found = rawRecall({ message: ASK, messageId: 0, messages: [row(1, at(2), PAST)], now: Date.now(), windowId: 'one' });
  assert.equal(found.length, 1);
  assert.equal(found[0].snippet, PAST);
  const split = rawRecall({ message: '螺蛳粉和汤底', messageId: 0, messages: [row(7, at(2), '汤底很浓')],
    now: Date.now(), windowId: 'one' });
  assert.deepEqual(split.map(item => item.messageId), [7]);
});

test('DF 两条线：太常见的词不用，罕见的词一个就够，中频的要两个', () => {
  const now = Date.now();
  const messages = [];
  for (let index = 0; index < 100; index += 1) {
    messages.push(row(index + 1, at(2), index < 31 ? `雪屋记${index}` : `闲话${index}`));
  }
  messages.push(row(101, at(2), '青团很甜'));
  messages.push(row(102, at(2), '青团青团'));
  const common = rawRecall({ message: '雪屋', messageId: 0, messages, now, windowId: 'one' });
  assert.deepEqual(common, []);
  const rare = rawRecall({ message: '青团呢', messageId: 0, messages, now, windowId: 'one' });
  assert.deepEqual(rare.map(item => item.messageId), [102, 101]);
  const middle = [];
  for (let index = 0; index < 100; index += 1) middle.push(row(index + 1, at(2), index < 5 ? `青团${index}` : `闲话${index}`));
  assert.deepEqual(rawRecall({ message: '青团', messageId: 0, messages: middle, now, windowId: 'one' }), []);
  assert.deepEqual(rawRecall({ message: '青团 螺蛳粉', messageId: 0, messages: middle, now, windowId: 'one' }), []);
});

test('打分：分高的在前，同分新的在前；片段前后各 90 码点、空白并一个、截了加省略号', () => {
  const now = Date.now();
  const messages = [row(1, at(4), '青团'), row(2, at(2), '青团'), row(3, at(3), '酸笋')];
  const ranked = rawRecall({ message: '青团 酸笋', messageId: 0, messages, now, windowId: 'one' });
  assert.deepEqual(ranked.map(item => item.messageId), [3, 2, 1]);
  const long = `${'甲'.repeat(100)} 螺蛳粉 ${'乙'.repeat(100)}`;
  const snippet = rawRecall({ message: '螺蛳粉', messageId: 0, messages: [row(9, at(2), long, { lower: long.toLowerCase() })],
    now, windowId: 'one' })[0].snippet;
  assert.equal(snippet, `…${'甲'.repeat(89)} 螺蛳粉 ${'乙'.repeat(89)}…`);
});

// ── 门（生死表每格） ──────────────────────────────────────────────

test('没配 key：不翻原话，869 那条路的递话照旧', async (t) => {
  const h = await fixture(t, { configured: false });
  h.seed(PAST);
  const { prepared, text } = await h.run();
  assert.equal(prepared, null);
  assert.equal(text, '');
  assert.deepEqual(h.requests, []);
  assert.equal(h.rounds().length, 0);
});

test('配了 key、有条目浮了：不翻原话，只往重排送条目的文档', async (t) => {
  const h = await fixture(t);
  h.entry();
  h.seed('北海道下雪的时候很美');
  const { text } = await h.run({ message: '北海道还下雪吗' });
  assert.ok(text.startsWith(`${HEADER}\n· 木屋外下了一夜雪。`), text);
  assert.equal(h.requests.filter(request => request.url === '/rerank').length, 1);
  assert.equal(h.requests.at(-1).body.documents.length, 1);
  const [round] = h.rounds();
  assert.equal(round.mode, 'keys+vector');
  assert.deepEqual(round.raw, []);
});

test('冷却里不翻、她的旧话也不发给重排；这句带了提旧事的词就照翻', async (t) => {
  const h = await fixture(t);
  h.entry();
  await h.run({ message: '北海道还下雪吗' });
  const id = h.seed(PAST);
  const mark = h.requests.length;
  const cooled = await h.run({ message: '那家螺蛳粉的汤底' });
  assert.equal(cooled.text, '');
  assert.deepEqual(h.rounds()[0].raw, []);
  assert.equal(h.requests.slice(mark).some(request => JSON.stringify(request.body).includes(PAST)), false,
    '冷却里原话那步不翻，重排请求里没有她的旧话');
  const past = await h.run({ message: ASK });
  assert.ok(past.text.includes('· 原话｜'), past.text);
  assert.deepEqual(h.rounds()[0].raw.map(item => item.messageId), [id]);
});

test('挑不出词 / 候选都太常见 / 没有候选：不翻，raw 是空数组', async (t) => {
  const h = await fixture(t);
  const none = await h.run({ message: '这个那个就是什么' });
  assert.equal(none.text, '');
  assert.deepEqual(h.rounds()[0].raw, []);
  for (let index = 0; index < 40; index += 1) h.seed(`螺蛳粉第${index}次`);
  const thick = await h.run();
  assert.equal(thick.text, '');
  assert.deepEqual(h.rounds()[0].raw, []);
});

test('同窗两句先算好：第一句拼了原话，第二句没提旧事也不拼（拼块时再核一道）', async (t) => {
  const h = await fixture(t);
  h.seed(PAST);
  const at0 = new Date().toISOString();
  const first = { runtime: h.ctx.manager.runtime('one'), caller: 'dm', message: ASK, messageId: 0, messageAt: at0 };
  const second = { ...first, message: '那家螺蛳粉的汤底' };
  const preparedFirst = await h.recall.prepare(first);
  const preparedSecond = await h.recall.prepare(second);
  assert.equal(preparedFirst.raw.length, 1);
  assert.equal(preparedSecond.raw.length, 1, '两句都在第一句拼块前算好');
  assert.ok(h.recall.prefix(first, preparedFirst).includes('· 原话｜'));
  assert.equal(h.recall.prefix(second, preparedSecond), '');
});

test('原话浮了也算这扇窗浮过：30 分钟冷却从这一刻算', async (t) => {
  const h = await fixture(t);
  h.seed(PAST);
  const first = await h.run();
  assert.equal(first.prepared.raw.length, 1);
  const cooled = await h.run({ message: '那家螺蛳粉的汤底' });
  assert.equal(cooled.text, '');
  assert.deepEqual(h.rounds()[0].raw, []);
});

test('有候选、重排过线：最多 2 段，一行一段，raw 只存号与分，日志没有片段和她的原话', async (t) => {
  const h = await fixture(t);
  for (const text of [PAST, REPLY, '那家店还有酸笋']) h.seed(text);
  h.seed(PAST, { window: 'one', name: 'one' });
  const { text } = await h.run();
  const lines = text.split('\n').filter(Boolean);
  assert.equal(lines[0], HEADER);
  assert.equal(lines.length, 3);
  assert.ok(lines[1].startsWith('· 原话｜'), '原话是块里第一行，前面没有别的东西');
  for (const line of lines.slice(1)) assert.match(line, /^· 原话｜\d{4}-\d{2}-\d{2} \d{2}:\d{2}｜.+：.+/);
  const [round] = h.rounds();
  assert.equal(round.raw.length, 2);
  assert.ok(round.raw.every(item => Number.isInteger(item.messageId) && typeof item.score === 'number'));
  assert.ok(round.raw.every(item => item.excerpt && item.excerpt.length <= 120));
  const stored = JSON.stringify(h.db.prepare('SELECT * FROM memory_recall_log').all());
  assert.equal(stored.includes(PAST), false);
  assert.equal(stored.includes(ASK), false);
  assert.equal(stored.includes('汤底很浓'), false);
});

test('重排都不过 0.43：不拼，raw 是空数组', async (t) => {
  const h = await fixture(t, { respond: ({ body, res }) => {
    if (!body.documents) return false;
    res.end(JSON.stringify({ results: body.documents.map((_, index) => ({ index, relevance_score: 0.2 })) }));
    return true;
  } });
  h.seed(PAST);
  const { text } = await h.run();
  assert.equal(text, '');
  assert.deepEqual(h.rounds()[0].raw, []);
});

test('到点没翻完：不带原话照发，日志记 raw_timeout', async (t) => {
  const h = await fixture(t, { respond: ({ url }) => url === '/rerank' });
  h.seed(PAST);
  const rerank = MemoryVectorClient.prototype.rerank;
  let rawSignal;
  t.mock.method(MemoryVectorClient.prototype, 'rerank', function (...args) {
    if (args[2]?.some(doc => doc.includes('螺蛳粉'))) rawSignal = args[4]?.signal ?? null;
    return rerank.apply(this, args);
  });
  // 上限比先后、不比墙钟：进程被挂起时，到期的计时器醒来按到期先后跑，本轮期限那一刀先于 3 秒的记号才算守住。
  let late = false;
  const marker = setTimeout(() => { late = rawSignal?.aborted !== true; }, 3000);
  const start = performance.now();
  const { text } = await h.run();
  const elapsed = performance.now() - start;
  clearTimeout(marker);
  assert.equal(text, '');
  assert.ok(elapsed >= 1300, `deadline: ${elapsed}`);
  assert.ok(rawSignal, '原话那步真发了重排、带着本轮信号');
  assert.ok(h.requests.some(request => request.url === '/rerank'
    && request.body.documents?.some(doc => doc.includes('螺蛳粉'))), '假上游收到了带原话的重排');
  assert.equal(rawSignal.aborted, true, '原话那步的重排被本轮期限切断');
  assert.equal(late, false, '原话那步的重排到 3 秒还没被本轮期限切断');
  assert.deepEqual(h.rounds()[0].raw, []);
  assert.equal(h.rounds()[0].errorCode, 'raw_timeout');
  assert.ok(h.lines.some(line => line.includes('raw_timeout')), h.lines.join('\n'));
});

test('两步都到点：向量那步已有码就留它的，日志记 vector_timeout 不是 raw_timeout', async (t) => {
  const h = await fixture(t, { respond: ({ url }) => url === '/embeddings' || url === '/rerank' });
  h.seed(PAST);
  const embed = MemoryVectorClient.prototype.embed;
  const arm = globalThis.setTimeout;
  let embedDeadline;
  t.mock.method(MemoryVectorClient.prototype, 'embed', function (...args) {
    // 向量那步照旧由客户端自己的计时器判到点，只是上游一收下请求就让它响：本轮剩下的近 1.5 秒都留给原话那步，
    // 负载下进程卡一下不再吃光原本只有 500 毫秒的余量。
    const timer = t.mock.method(globalThis, 'setTimeout', (callback, delay, ...rest) => {
      if (embedDeadline !== undefined) return arm(callback, delay, ...rest);
      embedDeadline = delay;
      until(() => h.requests.some(request => request.url === '/embeddings')).then(callback, () => {});
      return arm(() => {}, 10_000);
    });
    try { return embed.apply(this, args); }
    finally { timer.mock.restore(); }
  });
  const { text } = await h.run();
  assert.equal(text, '');
  assert.equal(embedDeadline, 1000);
  assert.ok(h.requests.some(request => request.url === '/embeddings'), '向量那步真走到、挂着');
  assert.ok(h.requests.some(request => request.url === '/rerank' && JSON.stringify(request.body).includes('螺蛳粉')),
    '原话那步也发了重排、也挂着');
  const [round] = h.rounds();
  assert.deepEqual(round.raw, []);
  assert.equal(round.errorCode, 'vector_timeout');
});

test('准备后换了一段会话、条目这回浮了：只拼条目，原话不拼', async (t) => {
  const h = await fixture(t);
  h.entry();
  h.seed(PAST);
  const runtime = h.ctx.manager.runtime('one');
  const surfaced = await h.run({ message: '北海道还下雪吗', session: 'S1' });
  assert.ok(surfaced.text.includes('木屋外下了一夜雪'), surfaced.text);
  const ask = { runtime, caller: 'dm', message: ASK, messageId: 0, messageAt: new Date().toISOString() };
  const prepared = await h.recall.prepare(ask);
  assert.equal(prepared.raw.length, 1, 'S1 里条目被「本段已浮」挡着，原话照算');
  runtime._sessionLedger.localSessionId = 'S2';
  const text = h.recall.prefix(ask, prepared);
  assert.ok(text.includes('木屋外下了一夜雪'), text);
  assert.equal(text.includes('· 原话｜'), false, '条目这回浮了，原话不拼');
  assert.deepEqual(h.rounds()[0].raw, []);
});

test('小机回的话也翻：块里署窗口名，监控 speaker 是窗口名、片段非空', async (t) => {
  const h = await fixture(t);
  const id = h.seed('那家螺蛳粉的汤底很浓', { role: 'assistant', window: 'two', name: '小机窗' });
  const { text } = await h.run();
  assert.match(text, /· 原话｜\d{4}-\d{2}-\d{2} \d{2}:\d{2}｜小机窗：那家螺蛳粉的汤底很浓/, text);
  const [round] = h.rounds();
  assert.deepEqual(round.raw.map(item => item.messageId), [id]);
  assert.equal(round.raw[0].speaker, '小机窗');
  assert.equal(round.raw[0].excerpt, '那家螺蛳粉的汤底很浓');
});

test('重排 401 / 回包不对：不带原话照发，后台日志只记码', async (t) => {
  for (const scenario of ['401', 'shape']) {
    const h = await fixture(t, { respond: ({ url, res }) => {
      if (url !== '/rerank') return false;
      if (scenario === '401') { res.statusCode = 401; res.end('upstream private diagnostic'); }
      else res.end(JSON.stringify({ results: [] }));
      return true;
    } });
    h.seed(PAST);
    const { text } = await h.run();
    assert.equal(text, '');
    assert.deepEqual(h.rounds()[0].raw, []);
    const expected = scenario === '401' ? 'unauthorized' : 'bad_response';
    assert.equal(h.rounds()[0].errorCode, expected);
    assert.ok(h.lines.some(line => line.includes(expected)), h.lines.join('\n'));
    assert.equal(JSON.stringify(h.lines).includes(PAST), false);
  }
});

test('原话库读不了 / Segmenter 不在：不翻照发，后台日志一行（不带字）', async (t) => {
  const h = await fixture(t);
  h.seed(PAST);
  h.ctx.conversationArchive.ready = false;
  assert.equal((await h.run()).text, '');
  assert.deepEqual(h.rounds()[0].raw, []);
  h.ctx.conversationArchive.ready = true;
  const original = Intl.Segmenter;
  Object.defineProperty(Intl, 'Segmenter', { value: undefined, configurable: true, writable: true });
  t.after(() => Object.defineProperty(Intl, 'Segmenter', { value: original, configurable: true, writable: true }));
  await h.run({ message: '还记得那家店吗' });
  Object.defineProperty(Intl, 'Segmenter', { value: original, configurable: true, writable: true });
  assert.ok(h.lines.filter(line => line.includes('raw_unavailable')).length >= 2, h.lines.join('\n'));
  assert.equal(JSON.stringify(h.lines).includes(PAST), false);
});

test('删最新原话、插新话复用同号：旧轮 raw 的 excerpt 仍是 null（号 + ts + 频道都对上才算）', async (t) => {
  const h = await fixture(t);
  const id = h.seed(PAST);
  const original = h.db.prepare('SELECT channel, ts FROM messages WHERE id = ?').get(id);
  await h.run();
  assert.ok((await h.rounds())[0].raw[0].excerpt);
  store_transaction(h, () => h.ctx.conversationArchive.repository.deleteMessages('two', [id]));
  h.db.prepare('INSERT INTO messages (id, channel, role, content, ts, metadata) VALUES (?, ?, ?, ?, ?, ?)')
    .run(id, 'dm-two', 'user', '重新说的话', new Date().toISOString(), JSON.stringify({ dm: true, caller: 'dm' }));
  const reused = (await h.rounds())[0].raw[0];
  assert.equal(reused.messageId, id);
  assert.equal(reused.excerpt, null);
  assert.equal(reused.at, null);
  store_transaction(h, () => h.ctx.conversationArchive.repository.deleteMessages('two', [id]));
  h.db.prepare('INSERT INTO messages (id, channel, role, content, ts, metadata) VALUES (?, ?, ?, ?, ?, ?)')
    .run(id, 'dm-one', 'user', PAST, original.ts, JSON.stringify({ dm: true, caller: 'dm' }));
  assert.equal((await h.rounds())[0].raw[0].excerpt, null, '号、ts 一样但频道不同也不认');
});

test('重排在途撤回删掉候选：回包回来也不拼，那一轮 raw 为空', async (t) => {
  let release;
  const h = await fixture(t, { respond: ({ url, body, res }) => {
    if (url !== '/rerank') return false;
    release = () => res.end(JSON.stringify({ results: body.documents.map((_, index) => ({ index, relevance_score: 0.9 })) }));
    return true;
  } });
  const id = h.seed(PAST);
  const ask = { runtime: h.ctx.manager.runtime('one'), caller: 'dm', message: ASK, messageId: 0,
    messageAt: new Date().toISOString() };
  const pending = h.recall.prepare(ask);
  await until(() => Boolean(release));
  store_transaction(h, () => h.ctx.conversationArchive.repository.deleteMessages('two', [id]));
  release();
  const prepared = await pending;
  assert.equal(prepared.raw.length, 1, '回包回来那一刻还没对代号');
  assert.equal(h.recall.prefix(ask, prepared), '');
  assert.deepEqual((await h.rounds())[0].raw, []);
});

test('原话那几行只存号、时刻、频道和分，不存正文', async (t) => {
  const h = await fixture(t);
  h.seed(PAST);
  await h.run();
  const stored = JSON.stringify(h.db.prepare('SELECT raw FROM memory_recall_log').all());
  assert.equal(stored.includes(PAST), false);
  const [item] = JSON.parse(h.db.prepare('SELECT raw FROM memory_recall_log').get().raw);
  assert.deepEqual(Object.keys(item).sort(), ['at', 'channel', 'messageId', 'score']);
  assert.equal(item.channel, 'dm-two');
});

test('撤回删掉的话：下回再也翻不出来，监控里 excerpt 为 null', async (t) => {
  const h = await fixture(t);
  const id = h.seed(PAST);
  const first = await h.run();
  assert.equal(first.prepared.raw.length, 1);
  assert.ok((await h.rounds())[0].raw[0].excerpt);
  store_transaction(h, () => h.ctx.conversationArchive.repository.deleteMessages('two', [id]));
  assert.equal(h.rounds()[0].raw[0].excerpt, null);
  const second = await h.run({ message: ASK });
  assert.equal(second.text, '');
  assert.deepEqual(h.rounds()[0].raw, []);
});

function store_transaction(h, action) {
  return h.ctx.store.transaction(action)();
}

test('她这句本身（时间戳很旧也算）不翻', async (t) => {
  const h = await fixture(t);
  const mine = h.seed('螺蛳粉的汤底很浓', { when: at(2), window: 'one', name: 'one' });
  h.seed('螺蛳粉的汤底刚吃完', { when: new Date(Date.now() - 60 * 60 * 1000).toISOString(), window: 'one', name: 'one' });
  const { prepared } = await h.run({ id: mine, message: '螺蛳粉的汤底还记得吗', messageAt: at(2) });
  assert.deepEqual(prepared.raw, []);
});

test('本窗 3 小时内不翻；别的窗 2 天前照翻', async (t) => {
  const h = await fixture(t);
  const recent = h.seed('螺蛳粉的汤底还在煮', { when: new Date(Date.now() - 60 * 60 * 1000).toISOString(), window: 'one', name: 'one' });
  const other = h.seed('那家螺蛳粉的汤底很浓');
  const { text, prepared } = await h.run({ message: '螺蛳粉的汤底还记得吗' });
  const picked = prepared.raw.map(item => item.messageId);
  assert.ok(picked.includes(other), JSON.stringify(picked));
  assert.equal(picked.includes(recent), false);
  assert.ok(text.includes('那家螺蛳粉的汤底很浓'), text);
});

test('当前这段会话里的话不翻', async (t) => {
  const h = await fixture(t);
  const id = h.seed(PAST, { session: 'fixture-session' });
  const outside = h.seed('那家螺蛳粉的酸笋很脆', { session: 'older-session' });
  const { prepared } = await h.run({ session: 'fixture-session' });
  assert.deepEqual(prepared.raw.map(item => item.messageId), [outside]);
  assert.equal(prepared.raw.some(item => item.messageId === id), false);
});