'use strict';

const assert = require('node:assert/strict');
const http = require('node:http');
const { test } = require('node:test');
const { setTimeout: wait, setImmediate: turn } = require('node:timers/promises');
const observeRetractionWork = new WeakMap();
const { boot, fs, normalizeAgent, path, os } = loadRoutesFixture();

function loadRoutesFixture() {
  const filename = require.resolve('../src/lib/local-dm-delivery');
  const createDelivery = require(filename);
  // Capture the promise the real HTTP route gets, not its public acknowledgement.
  require.cache[filename].exports = function (deps) {
    const delivery = createDelivery(deps);
    const { enqueueMessage } = delivery;
    delivery.enqueueMessage = (id, message, ...args) => {
      const work = enqueueMessage(id, message, ...args);
      observeRetractionWork.get(deps.manager)?.(message, work);
      return work;
    };
    return delivery;
  };
  try {
    return require('./routes-helpers.cjs');
  } finally {
    require.cache[filename].exports = createDelivery;
  }
}
const MemoryLibrary = require('../src/lib/memory-library');
const MemoryVectorKeyFile = require('../src/lib/memory-vector-key');
const MemoryVectorClient = require('../src/lib/memory-vector-client');
const MemoryRecallLog = require('../src/lib/MemoryRecallLog');
const { indexFor } = require('../src/lib/memory-vector-index');

const SCOPE = { partition: '', workspaceId: 'desk' };
const ASK = '北海道还下雪吗';
const BODY = '那年在木屋过冬，窗外是白桦林。';
const HEADER = '【记忆库翻出来的旧事，不是她刚说的话】';
const KEY = 'test-only-vector';
const RECALL_WINDOW_MS = 1500;
const CHAT = '/api/agent/one/chat';
const COMMAND = '/api/agent/one/command';
const LOG = '/api/workspaces/desk/memory/recall-log';

async function until(check) {
  const stop = performance.now() + 4000;
  while (!check()) {
    if (performance.now() > stop) assert.fail('fixture did not reach expected stage');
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
    const request = { url: req.url, body, auth: req.headers.authorization, res };
    requests.push(request);
    if (await respond?.(request)) return;
    const payload = req.url === '/embeddings' ? { data: body.input.map((_, index) => ({ index, embedding: [1, 0] })) }
      : { results: body.documents.map((_, index) => ({ index, relevance_score: 0.9 })) };
    res.end(JSON.stringify(payload));
  };
  const service = http.createServer((req, res) => {
    read(req, res).catch(() => { res.statusCode = 500; res.end(); });
  });
  await new Promise((resolve, reject) => service.once('error', reject).listen(0, '127.0.0.1', resolve));
  const baseUrl = `http://127.0.0.1:${service.address().port}`;
  t.after(() => { service.closeAllConnections(); return new Promise(resolve => service.close(resolve)); });
  const h = await boot(t, agents.map(cfg => normalizeAgent(cfg, workspaces)), {}, { agents, workspaces });
  const file = new MemoryVectorKeyFile({ file: MemoryVectorKeyFile.keyFileFor(path.join(h.dir, 'auth.json')) });
  const key = { apiKey: KEY, baseUrl, embedModel: 'embed-model', rerankModel: 'rerank-model', savedAt: new Date().toISOString() };
  // Let startup reconciliation see the unconfigured store before activating this fixture's key.
  await turn();
  if (configured) file.write(key);
  const store = h.ctx.store;
  const index = indexFor(store, file.file);
  const library = new MemoryLibrary({ store, archive: { exportFor: () => [] } });
  const seed = (items, scope = SCOPE) => library.write(scope, items, { source: 'import' }).map(row => {
    assert.ok(row.id, JSON.stringify(row));
    return row.id;
  });
  const vector = (entryId, values = [1, 0], model = key.embedModel) => index.repository.upsert({
    entryId, vector: values, model, contentHash: index.repository.entry(entryId).content_hash, updatedAt: key.savedAt,
  });
  const sent = [];
  let reply = Promise.resolve({ text: '' });
  for (const id of ['one', 'two']) {
    const rt = h.ctx.manager.runtime(id);
    t.mock.method(rt, 'readCommands', async () => ({ known: true, commands: [{ name: 'usage' }] }));
    t.mock.method(rt, 'interject', (message) => {
      if (message !== '/usage') return null;
      sent.push({ id, message, via: 'interject' });
      return reply;
    });
    t.mock.method(rt, 'send', (message, options) => {
      sent.push({ id, message, via: 'send', options });
      return reply;
    });
  }
  const chat = (message = ASK, id = 'one') => h.call('POST', id === 'one' ? CHAT : '/api/agent/two/chat', { message });
  const rounds = async () => {
    const result = await h.call('GET', LOG);
    assert.equal(result.status, 200);
    return result.body.rounds;
  };
  const records = () => store.db.prepare('SELECT * FROM memory_recall_log ORDER BY id').all();
  return { ...h, requests, file, key, index, library, seed, vector, chat, rounds, records, sent, db: store.db, service,
    holdReply: () => { const deferred = Promise.withResolvers(); reply = deferred.promise; t.after(() => deferred.resolve({ text: '' })); } };
}

const snow = (overrides = {}) => ({ content: BODY, triggers: ['北海道'], ...overrides });
const replyScores = (res, scores) => res.end(JSON.stringify({ results: scores.map((score, index) => ({ index, relevance_score: score })) }));
const replyEmbed = (res) => res.end(JSON.stringify({ data: [{ index: 0, embedding: [1, 0] }] }));

test('keys-only injection reaches runtime in the same call stack', async (t) => {
  const createDelivery = require('../src/lib/local-dm-delivery');
  const sent = [];
  const runtime = { interject: () => null, send: message => { sent.push(message); return Promise.resolve({}); } };
  const dm = createDelivery({ manager: { runtime: () => runtime }, dmMetadata: () => '{}',
    insertDirectMessage: () => ({ lastInsertRowid: 1 }), memoryRecall: { prepare: () => null, prefix: () => 'old\n' } });
  const work = dm.enqueueMessage('desk', ASK);
  assert.deepEqual(sent, [`old\n${ASK}`]);
  assert.equal(work.interjected, false);
  await work.dispatched;
  await work;
});

test('no key uses the old synchronous keys-only path', async (t) => {
  const h = await fixture(t, { configured: false });
  h.seed([snow()]);
  assert.equal((await h.chat()).status, 200);
  assert.deepEqual(h.requests, []);
  assert.equal(h.sent[0].message, `${HEADER}\n· ${BODY}\n\n${ASK}`);
  assert.equal((await h.rounds())[0].mode, 'keys');
});

test('calculations overlap but later same-window speech cannot overtake, even with another window free', async (t) => {
  const second = '候选第二句问雪';
  const other = '别的窗口问雪';
  const h = await fixture(t, { respond: ({ body }) => body.input?.[0] === ASK });
  h.holdReply();
  const first = h.chat();
  await until(() => h.requests[0]);
  const later = h.chat(second);
  await until(() => h.requests.some(request => request.body.input?.[0] === second));
  assert.equal((await h.chat(other, 'two')).status, 200);
  assert.deepEqual(h.sent.map(call => call.message), [other]);
  replyEmbed(h.requests[0].res);
  assert.equal((await first).status, 200);
  assert.equal((await later).status, 200);
  assert.deepEqual(h.sent.map(call => call.message), [other, ASK, second]);
});

test('a three-character message skips recall but waits behind the earlier embedding', async (t) => {
  const short = '下雪吗';
  const h = await fixture(t, { respond: ({ body }) => body.input?.[0] === ASK });
  const first = h.chat();
  await until(() => h.requests[0]);
  const later = h.chat(short);
  await until(() => h.db.prepare('SELECT 1 FROM messages WHERE content = ?').get(short));
  assert.deepEqual(h.sent, []);
  replyEmbed(h.requests[0].res);
  assert.deepEqual((await Promise.all([first, later])).map(result => result.status), [200, 200]);
  assert.deepEqual(h.sent.map(call => call.message), [ASK, short]);
  assert.deepEqual(h.requests.map(request => request.body.input), [[ASK]]);
});

test('HTTP slash command waits for slow speech and returns the actual interjection receipt', async (t) => {
  const h = await fixture(t, { respond: ({ body }) => body.input?.[0] === ASK });
  h.holdReply();
  const first = h.chat();
  await until(() => h.requests[0]);
  let returned = false;
  const command = h.call('POST', COMMAND, { command: '/usage' }).then(result => { returned = true; return result; });
  const commandRow = h.db.prepare("SELECT 1 FROM messages WHERE channel = 'dm-one' AND content = '/usage'");
  await until(() => commandRow.get());
  await turn();
  assert.equal(returned, false);
  assert.deepEqual(h.sent, []);
  replyEmbed(h.requests[0].res);
  assert.equal((await first).status, 200);
  assert.deepEqual((await command).body, { ok: true, interjected: true });
  assert.deepEqual(h.sent.map(({ message, via }) => [message, via]), [[ASK, 'send'], ['/usage', 'interject']]);
});

for (const failure of ['embed deadline', 'round deadline', '401', 'offline', 'invalid embedding', 'zero embedding']) {
  test(`${failure} still delivers keys and logs only a fixed code`, async (t) => {
    const h = await fixture(t, { respond: ({ url, res }) => {
      if (failure === 'round deadline') return url === '/rerank';
      if (failure === 'embed deadline') return true;
      if (failure === '401') { res.statusCode = 401; res.end('upstream private diagnostic'); }
      if (failure === 'offline') res.destroy();
      if (failure === 'invalid embedding' || failure === 'zero embedding') {
        res.end(JSON.stringify({ data: [{ index: 0, embedding: failure === 'zero embedding' ? [0, 0] : null }] }));
      }
      return true;
    } });
    h.vector(h.seed([snow()])[0]);
    let embedDeadline;
    if (failure === 'embed deadline') {
      const embed = MemoryVectorClient.prototype.embed;
      const arm = globalThis.setTimeout;
      t.mock.method(MemoryVectorClient.prototype, 'embed', function (connection, texts, options) {
        // Drive only the client's own timer; a slow HTTP client or Windows scheduler is not the deadline.
        const timer = t.mock.method(globalThis, 'setTimeout', (callback, delay, ...args) => {
          if (embedDeadline !== undefined) return arm(callback, delay, ...args);
          embedDeadline = delay;
          queueMicrotask(callback);
          return arm(() => {}, 10_000);
        });
        try { return embed.call(this, connection, texts, options); }
        finally { timer.mock.restore(); }
      });
    }
    const start = performance.now();
    assert.equal((await h.chat()).status, 200);
    if (failure === 'embed deadline') assert.equal(embedDeadline, 1000);
    const elapsed = performance.now() - start;
    if (failure === 'round deadline') assert.ok(elapsed >= 1350 && elapsed < 3000, `round deadline: ${elapsed}`);
    assert.equal(h.sent[0].message, `${HEADER}\n· ${BODY}\n\n${ASK}`);
    const expected = { '401': 'unauthorized', offline: 'unreachable', 'invalid embedding': 'bad_response', 'zero embedding': 'bad_response' };
    assert.deepEqual(h.records().map(row => [row.mode, row.error_code]), [['keys', expected[failure] || 'vector_timeout']]);
    assert.equal(h.index.settings().error, failure === '401' ? 'unauthorized' : null);
    if (failure === '401') {
      assert.equal((await h.chat('下一句继续问雪')).status, 200);
      assert.equal(h.requests.length, 1);
    }
  });
}

test('the vector client reports cancelled for active and already cancelled requests', async t => {
  const h = await fixture(t, { respond: () => true });
  const client = new MemoryVectorClient();
  const controller = new AbortController();
  const connection = { ...h.key, model: h.key.embedModel };
  const check = assert.rejects(client.embed(connection, [ASK], { signal: controller.signal }), { code: 'cancelled' });
  await until(() => h.requests.length === 1);
  controller.abort();
  await check;
  await assert.rejects(client.embed(connection, [ASK], { signal: controller.signal }), { code: 'cancelled' });
  assert.equal(h.requests.length, 1);
});

async function retractionFixture(t) {
  const h = await fixture(t, { respond: ({ body }) => body.input?.[0] === ASK });
  const rt = h.ctx.manager.runtime('one');
  rt._ensureSessionState();
  const file = path.join(h.dir, 'retraction-session.jsonl');
  fs.writeFileSync(file, '{"type":"session","id":"fixture-session"}\n');
  h.ctx.conversationArchive.ready = true;
  t.mock.method(rt, 'currentSessionFile', () => file);
  const calls = [];
  const interject = rt.interject;
  const send = rt.send;
  t.mock.method(rt, 'interject', (message, options) => {
    calls.push({ via: 'interject', rowId: options.messageRowId });
    return interject.call(rt, message, options);
  });
  t.mock.method(rt, 'send', (message, options) => {
    calls.push({ via: 'send', rowId: options.messageRowId });
    options.onStart(rt.localSessionId, `fixture-turn-${options.messageRowId}`, new Date().toISOString());
    return send.call(rt, message, options);
  });
  let pendingWork;
  observeRetractionWork.set(h.ctx.manager, (message, work) => {
    if (message === ASK) pendingWork = work;
  });
  t.after(() => observeRetractionWork.delete(h.ctx.manager));
  const row = message => h.db.prepare("SELECT * FROM messages WHERE channel = 'dm-one' AND content = ?").get(message);
  const earlier = '先说过的话';
  assert.equal((await h.chat(earlier)).status, 200);
  fs.appendFileSync(file, '{"type":"message","id":"earlier-entry","parentId":null}\n');
  const target = row(earlier);
  const retract = messageId => h.call('POST', '/api/agent/one/rounds/retract', { messageId });
  const pending = h.chat();
  await until(() => h.requests.find(request => request.body.input?.[0] === ASK));
  return { h, rt, target, row, retract, pending, pendingWork, calls,
    response: h.requests.find(request => request.body.input?.[0] === ASK).res };
}

test('actual retraction of an earlier round deletes the pending message without sending it', async t => {
  const { h, target, row, retract, pending, pendingWork, calls, response } = await retractionFixture(t);
  const queued = row(ASK);
  const alone = await retract(queued.id);
  assert.equal(alone.status, 409);
  assert.equal(alone.body.code, 'missing_boundary');
  const removed = await retract(target.id);
  assert.equal(removed.status, 200, JSON.stringify(removed.body));
  assert.ok(removed.body.removed.messageIds.includes(queued.id));
  assert.equal(row(ASK), undefined);
  replyEmbed(response);
  assert.deepEqual((await pending).body, { ok: true, inbox: 'one' });
  assert.deepEqual(calls.filter(call => call.rowId === queued.id), [], 'must not call send or interject for the deleted row');
  assert.deepEqual(await pendingWork, { text: '', retracted: true });
  assert.deepEqual(h.sent.map(call => call.message), [target.content]);
});

for (const removed of [true, false]) {
  test(`embedding completed during real retraction waits; pending row ${removed ? 'deleted' : 'retained'}`, async t => {
    const embedded = Promise.withResolvers();
    const embed = MemoryVectorClient.prototype.embed;
    t.mock.method(MemoryVectorClient.prototype, 'embed', async function (connection, texts, options) {
      const result = await embed.call(this, connection, texts, options);
      if (texts[0] === ASK) embedded.resolve();
      return result;
    });
    const { h, rt, target, row, retract, pending, pendingWork, calls, response } = await retractionFixture(t);
    const stopped = Promise.withResolvers();
    t.after(() => stopped.resolve());
    const stop = rt.stopForRetraction.bind(rt);
    t.mock.method(rt, 'stopForRetraction', async token => {
      await stopped.promise;
      if (!removed) throw new Error('fixture runner stop failed');
      return stop(token);
    });
    const retracting = retract(target.id);
    await until(() => rt.retractionActive());
    const queued = row(ASK);
    replyEmbed(response);
    try {
      // A completed real upstream response; no rerank candidates and no other await in preparation.
      await Promise.race([embedded.promise, pending.then(() => assert.fail('message settled before embedding'))]);
      await turn();
      assert.ok(rt.retractionActive());
      assert.equal(row(ASK).id, queued.id, 'the row still exists while retract holds the lock');
      assert.deepEqual(h.sent.map(call => call.message), [target.content], 'must not dispatch inside retraction');
    } finally { stopped.resolve(); }
    const result = await retracting;
    assert.equal(result.status, removed ? 200 : 500, JSON.stringify(result.body));
    if (removed) assert.ok(result.body.removed.messageIds.includes(queued.id));
    assert.equal((await pending).status, 200);
    assert.equal(row(ASK)?.id, removed ? undefined : queued.id);
    if (removed) {
      assert.deepEqual(calls.filter(call => call.rowId === queued.id), [], 'must not call send or interject for the deleted row');
      assert.deepEqual(await pendingWork, { text: '', retracted: true });
    }
    assert.deepEqual(h.sent.map(call => call.message), removed ? [target.content] : [target.content, ASK]);
  });
}

for (const replacement of [false, true]) {
  test(`removed pending row is not dispatched or logged${replacement ? ' even if its id was reused' : ''}`, async (t) => {
    const h = await fixture(t, { respond: ({ body }) => body.input?.[0] === ASK });
    new MemoryRecallLog(h.ctx.store);
    h.seed([snow()]);
    const chat = h.chat();
    await until(() => h.requests[0]);
    const row = h.db.prepare("SELECT * FROM messages WHERE channel = 'dm-one' AND role = 'user'").get();
    h.ctx.store.transaction(() => h.ctx.conversationArchive.repository.deleteMessages('one', [row.id]))();
    if (replacement) h.db.prepare('INSERT INTO messages (id, channel, role, content, ts, metadata) VALUES (?, ?, ?, ?, ?, ?)')
      .run(row.id, row.channel, row.role, '同窗后来那句', row.ts, row.metadata);
    replyEmbed(h.requests[0].res);
    assert.equal((await chat).status, 200);
    assert.deepEqual(h.sent, []);
    assert.deepEqual(h.records(), []);
  });
}

test('rerank logs scores, blocks review and anti-triggers, applies both floors and bonus, and surfaces only three', async (t) => {
  const doc = (title, overrides) => ({ title, content: `${title}的私密正文片段`, triggers: ['白桦'], ...overrides });
  const scores = { first: .88, second: .87, third: .86, fourth: .58, anti: .95, keyed: .24, alias: .72, floor: .42 };
  const h = await fixture(t, { respond: ({ body, res }) => {
    if (!body.documents) return false;
    replyScores(res, body.documents.map(text => scores[text.split('\n')[0]]));
    return true;
  } });
  const ids = h.seed([
    ...['first', 'second', 'third', 'fourth'].map(title => doc(title)),
    doc('anti', { antiTriggers: ['雪屋'] }), doc('keyed', { triggers: ['北海道'] }),
    doc('alias', { aliases: ['雪屋'] }), doc('floor'), doc('review', { triggers: [] }),
  ]);
  const reviewId = ids.at(-1);
  const entries = h.library.list(SCOPE);
  assert.equal(entries.find(entry => entry.id === reviewId).status, 'review');
  for (const entry of entries) {
    if (entry.id !== reviewId && entry.status === 'review') h.library.approve(SCOPE, entry.id);
    h.vector(entry.id);
  }
  const query = '北海道雪屋还在吗';
  assert.equal((await h.chat(query)).status, 200);
  assert.equal(h.requests.length, 2);
  assert.equal(h.requests[0].auth, `Bearer ${KEY}`);
  assert.equal(h.requests[1].body.documents.some(text => text.startsWith('review\n')), false);
  const [round] = await h.rounds();
  assert.equal(round.mode, 'keys+vector');
  assert.deepEqual(round.surfaced.map(({ entryId }) => entryId), [ids[0], ids[6], ids[1]]);
  assert.equal(round.surfaced[1].score, .72 + .15);
  assert.deepEqual(Object.fromEntries(round.blocked.map(({ title, reason, score }) => [title, [reason, score]])), {
    keyed: ['below_threshold', .24], anti: ['anti_trigger', .95], floor: ['below_threshold', .42],
    third: ['per_turn_limit', .86], fourth: ['per_turn_limit', .58],
  });
  assert.equal(h.sent[0].message.split('\n').filter(line => line.startsWith('· ')).length, 3);
  assert.equal(h.sent[0].options.originalMessage, query);
  const stored = JSON.stringify(h.records());
  for (const secret of [query, KEY, '私密正文片段']) assert.equal(stored.includes(secret), false);
});

for (const keyChange of ['remove', 'replace', 'unreadable']) {
  test(`recall never uses ${keyChange} key for reranking`, async (t) => {
    const { fs } = require('./routes-helpers.cjs');
    const h = await fixture(t, { respond: ({ body }) => body.input?.[0] === ASK });
    h.vector(h.seed([snow()])[0]);
    if (keyChange === 'unreadable') fs.writeFileSync(h.file.file, 'bad json');
    const startedAt = Date.now();
    const chat = h.chat();
    if (keyChange !== 'unreadable') {
      await until(() => h.requests[0]);
      if (keyChange === 'remove') h.file.remove();
      else h.file.write({ ...h.key, apiKey: 'replacement-test-key' });
      replyEmbed(h.requests[0].res);
    }
    assert.equal((await chat).status, 200);
    const elapsedMs = Date.now() - startedAt;
    assert.deepEqual(h.requests.map(request => request.url), keyChange === 'unreadable' ? [] : ['/embeddings']);
    if (keyChange !== 'unreadable') assert.equal(h.requests[0].auth, `Bearer ${KEY}`, '这一轮只许用换之前那把钥匙');
    assert.equal(h.sent[0].message, `${HEADER}\n· ${BODY}\n\n${ASK}`);
    const errorCode = h.records()[0].error_code;
    if (keyChange === 'unreadable') {
      assert.equal(errorCode, null);
    } else if (keyChange === 'remove' || elapsedMs < RECALL_WINDOW_MS) {
      assert.equal(errorCode, 'vector_key_changed',
        `chat 起到回来只用 ${elapsedMs} ms，没跑出召回窗口，错误码不该是 ${errorCode}`);
    } else {
      assert.ok(['vector_key_changed', 'vector_timeout'].includes(errorCode), `回合用了 ${elapsedMs} ms，错误码是 ${errorCode}`);
    }
    assert.notEqual(h.index.settings().error, 'unauthorized');
  });
}

for (const keyCount of [41, 1]) {
  test(`rerank respects key priority and both caps with ${keyCount} key hits`, async (t) => {
    const h = await fixture(t);
    const title = i => `档案 ${i}`;
    const ids = h.seed(Array.from({ length: keyCount + 27 }, (_, i) => ({ title: title(i),
      content: Array.from({ length: 12 }, (_, j) => String.fromCodePoint(0x4e00 + i * 12 + j)).join(''),
      triggers: [i < keyCount ? '北海道' : '白桦'] })));
    assert.equal(new Set(ids).size, keyCount + 27);
    assert.ok(h.library.list(SCOPE).every(entry => entry.status === 'current'));
    const keys = ids.slice(0, keyCount);
    const vectors = ids.slice(keyCount);
    for (const id of vectors) h.vector(id);
    assert.equal((await h.chat()).status, 200);
    const req = h.requests.find(request => request.url === '/rerank').body;
    const [round] = await h.rounds();
    const expectedKeys = keys.toReversed().slice(0, 40);
    const expectedVectors = vectors.toReversed().slice(0, Math.min(24, 40 - expectedKeys.length));
    assert.deepEqual(req.documents.map(doc => doc.split('\n')[0]), [...expectedKeys, ...expectedVectors].map(id => title(ids.indexOf(id))));
    assert.equal(req.top_n, expectedKeys.length + expectedVectors.length);
    assert.deepEqual(round.blocked.filter(hit => hit.reason === 'rerank_limit').map(hit => [hit.entryId, hit.score]),
      keyCount > 40 ? [[keys[0], null]] : []);
  });
}
