'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const { once } = require('node:events');
const { TOKEN, LOCAL, fixture, cli } = require('./home-recall-fixture.cjs');
const { setImmediate: next } = require('node:timers/promises');
const { ready, control } = require('./message-search-fixture.cjs');
const createHomeRecallRouter = require('../src/routes/home-recall');

const SIBLING = { ...LOCAL, id: 'local-two', displayName: '本机二号窗' };
const OTHER = { ...LOCAL, id: 'other-window', workspace: 'other-mouse', displayName: '别的工作区窗' };

async function desk(t) {
  const h = await fixture(t, undefined, [LOCAL, SIBLING, OTHER]);
  let serial = 0;
  const put = (windowId, content, { role = 'user', metadata = {}, archived = true } = {}) => {
    serial += 1;
    const ts = new Date(Date.UTC(2026, 0, 1) + serial * 1000).toISOString();
    const row = { channel: `dm-${windowId}`, role, content, ts, metadata: JSON.stringify(metadata) };
    row.id = Number(h.ctx.store.msg.insert.run(row.channel, role, content, ts, row.metadata).lastInsertRowid);
    if (archived) assert.equal(h.ctx.conversationArchive.record(row, h.ctx.manager.get(windowId)), 1);
    return row.id;
  };
  const tokens = Object.fromEntries([LOCAL, SIBLING, OTHER].map(({ id }) => [id, h.ctx.scopedTokens.create(id)]));
  const recall = async (query, windowId = 'local-window') => {
    const response = await h.request('GET', `/api/windows/self/recall?${new URLSearchParams(query)}`, undefined, tokens[windowId]);
    return { status: response.status, body: await response.json() };
  };
  return { h, put, recall };
}

test('the scope table holds for search, mine and open through a window token and a device key', async t => {
  const { h, put, recall } = await desk(t);
  const record = await h.issue();
  await h.register(record.key, 'member-device', 'home-window', 'local-mouse');
  const own = put('local-window', 'scope-word own-row');
  const reply = put('local-window', 'scope-word reply-row', { role: 'assistant', metadata: { caller: 'dm' } });
  const sibling = put('local-two', 'scope-word sibling-row');
  const otherDesk = put('other-window', 'scope-word other-desk-row');
  const otherPartition = put('home-window', 'scope-word other-partition-row');
  const system = put('local-window', 'scope-word system-row', { role: 'system' });
  const bridged = put('local-window', 'scope-word bridged-row', { role: 'assistant', metadata: { caller: 'group:bridge' } });
  const unscoped = put('local-window', 'scope-word unscoped-row', { archived: false });
  const without = put('local-window', 'nothing to find here');
  await ready(h.ctx);

  const all = await recall({ term: 'scope-word' });
  assert.equal(all.status, 200);
  assert.match(all.body.output, /这一页 3 条命中/);
  for (const id of [own, reply, sibling]) assert.match(all.body.output, new RegExp(`^\\[${id}\\] `, 'm'));
  assert.doesNotMatch(all.body.output, /other-desk-row|other-partition-row|system-row|bridged-row|unscoped-row/);
  const mine = await recall({ term: 'scope-word', mine: '1' });
  assert.match(mine.body.output, /这一页 2 条命中/);
  assert.doesNotMatch(mine.body.output, /sibling-row/);
  const home = await h.request('GET', '/api/agent/home-window/recall?term=scope-word', undefined, record.key);
  assert.equal(home.status, 200);
  const homeOutput = (await home.json()).output;
  assert.match(homeOutput, /这一页 1 条命中/);
  assert.match(homeOutput, /other-partition-row/);

  const opened = await recall({ term: 'scope-word', message: String(own) });
  assert.equal(opened.status, 200);
  assert.match(opened.body.output, new RegExp(`^第 ${own} 条 · `));
  assert.match(opened.body.output, /scope-word own-row/);
  const missing = without + 1000;
  for (const [id, mineOnly] of [[otherDesk, false], [otherPartition, false], [system, false], [bridged, false],
    [unscoped, false], [missing, false], [sibling, true]]) {
    const refused = await recall({ term: 'scope-word', ...(mineOnly ? { mine: '1' } : {}), message: String(id) });
    assert.equal(refused.status, 200);
    assert.equal(refused.body.output, `没有第 ${id} 条。`, `message ${id}`);
  }
  const absent = await recall({ term: 'scope-word', message: String(without) });
  assert.equal(absent.body.output, `第 ${without} 条里没有「scope-word」。`);
});

test('a cursor only continues the same term, mine, workspace and window, and a bad one leaves the message index alive', async t => {
  const { h, put, recall } = await desk(t);
  for (let index = 0; index < 10; index += 1) put('local-window', `page-word ${index}`);
  put('other-window', 'page-word elsewhere');
  await ready(h.ctx);
  const first = await recall({ term: 'page-word' });
  assert.match(first.body.output, /这一页 8 条命中/);
  const cursor = first.body.output.match(/--before (\S+) page-word/)?.[1];
  assert.ok(cursor, first.body.output);
  const older = await recall({ term: 'page-word', before: cursor });
  assert.equal(older.status, 200);
  assert.match(older.body.output, /这一页 2 条命中/);
  assert.match(older.body.output, /page-word 0/);
  assert.match(older.body.output, /没有更早的了/);
  for (const [query, windowId] of [[{ term: 'other-word', before: cursor }, 'local-window'],
    [{ term: 'page-word', mine: '1', before: cursor }, 'local-window'], [{ term: 'page-word', before: cursor }, 'other-window'],
    [{ term: 'page-word', before: cursor }, 'local-two'], [{ term: 'page-word', before: 'broken-cursor' }, 'local-window']]) {
    const refused = await recall(query, windowId);
    assert.equal(refused.status, 400, JSON.stringify([query, windowId]));
    assert.deepEqual(refused.body, { error: 'invalid_recall_cursor' });
  }
  const old = await recall({ term: 'page-word', open: '1' });
  assert.equal(old.status, 400);
  assert.deepEqual(old.body, { error: 'invalid_recall_query' });
  const searched = await h.request('GET', '/api/messages/search?q=page-word&window=local-window', undefined, TOKEN);
  assert.equal(searched.status, 200);
  assert.match(JSON.stringify(await searched.json()), /page-word 9/);
});

test('recall searches and opens run in the search worker, not on the main connection', async t => {
  const { h, put, recall } = await desk(t);
  const id = put('local-window', '壳子 short-word-row');
  await ready(h.ctx);
  const prepare = h.ctx.store.db.prepare.bind(h.ctx.store.db);
  let mainThreadReads = 0;
  h.ctx.store.db.prepare = sql => {
    if (sql.includes('conversation_message_origins')) mainThreadReads += 1;
    return prepare(sql);
  };
  const short = await recall({ term: '壳子' });
  assert.match(short.body.output, /short-word-row/);
  assert.match(short.body.output, /词不到 3 个字/);
  const indexed = await recall({ term: 'short-word-row' });
  assert.match(indexed.body.output, new RegExp(`^\\[${id}\\] `, 'm'));
  const opened = await recall({ term: 'short-word-row', message: String(id) });
  assert.match(opened.body.output, new RegExp(`^第 ${id} 条 · `));
  assert.equal(mainThreadReads, 0);
});

test('with the full-text index unavailable, recall still searches and opens off the main connection', async t => {
  control(t, { failSearchInstall: 'fts5' });
  const { h, put, recall } = await desk(t);
  const id = put('local-window', 'fallback-word row');
  const prepare = h.ctx.store.db.prepare.bind(h.ctx.store.db);
  let mainThreadReads = 0;
  h.ctx.store.db.prepare = sql => {
    if (sql.includes('conversation_message_origins')) mainThreadReads += 1;
    return prepare(sql);
  };
  const page = await recall({ term: 'fallback-word' });
  assert.equal(page.status, 200);
  assert.match(page.body.output, /全文索引不可用/);
  assert.match(page.body.output, new RegExp(`^\\[${id}\\] `, 'm'));
  assert.match(page.body.output, /fallback-word row/);
  const opened = await recall({ term: 'fallback-word', message: String(id) });
  assert.match(opened.body.output, new RegExp(`^第 ${id} 条 · `));
  assert.equal(mainThreadReads, 0);
});

test('with the full-text index unavailable, a second recall while one runs is told the search is busy', async t => {
  const gate = new Int32Array(new SharedArrayBuffer(8));
  const release = () => { Atomics.store(gate, 0, 1); Atomics.notify(gate, 0); };
  t.after(release);
  control(t, { failSearchInstall: 'fts5', recallGate: gate.buffer });
  const { put, recall } = await desk(t);
  put('local-window', 'busy-word row');
  const first = recall({ term: 'busy-word' });
  const deadline = Date.now() + 5000;
  while (Atomics.load(gate, 1) === 0) {
    assert.ok(Date.now() < deadline, 'the first fallback worker never started');
    await next();
  }
  const second = await recall({ term: 'busy-word' });
  assert.equal(second.status, 503);
  assert.deepEqual(second.body, { error: 'recall_busy' });
  release();
  const answered = await first;
  assert.equal(answered.status, 200);
  assert.match(answered.body.output, /busy-word row/);
  assert.equal(Atomics.load(gate, 1), 1);
});

test('with the full-text index unavailable, a fallback worker that fails to start leaves the next recall free to try', async t => {
  control(t, { failSearchInstall: 'fts5', failFallbackStarts: 1 });
  const { put, recall } = await desk(t);
  put('local-window', 'retry-word row');
  const failed = await recall({ term: 'retry-word' });
  assert.equal(failed.status, 500);
  assert.deepEqual(failed.body, { error: 'archive_unavailable' });
  const retried = await recall({ term: 'retry-word' });
  assert.equal(retried.status, 200);
  assert.match(retried.body.output, /retry-word row/);
});

test('a completed fallback releases only its own slot before the worker exits', async t => {
  for (const recallError of [false, true]) {
    await t.test(recallError ? 'an error releases the slot' : 'a result releases the slot', async t => {
      const finishing = new Int32Array(new SharedArrayBuffer(8));
      const working = new Int32Array(new SharedArrayBuffer(8));
      const release = gate => { Atomics.store(gate, 0, 1); Atomics.notify(gate, 0); };
      const workers = control(t, { failSearchInstall: 'fts5', fallbackWorkers: [
        { recallError, recallExitGate: finishing.buffer }, { recallGate: working.buffer },
      ] });
      let opening;
      t.after(async () => {
        release(finishing); release(working);
        await Promise.allSettled([opening]);
        for (const worker of workers) if (worker.threadId !== -1) await once(worker, 'exit');
      });
      const { put, recall } = await desk(t);
      const id = put('local-window', 'slot-word row');
      const first = await recall({ term: 'slot-word' });
      assert.equal(first.status, recallError ? 500 : 200);
      if (recallError) assert.deepEqual(first.body, { error: 'archive_unavailable' });
      else assert.match(first.body.output, /slot-word row/);
      assert.ok(workers[0].threadId > 0, 'the completed worker is still alive');

      let early;
      opening = recall({ term: 'slot-word', message: String(id) }).then(result => (early = result));
      const deadline = Date.now() + 5000;
      while (!early && Atomics.load(working, 1) === 0) {
        assert.ok(Date.now() < deadline, 'the second fallback never started or answered');
        await next();
      }
      if (early) assert.equal(early.status, 200, 'the second fallback must return output, not recall_busy');
      const exited = once(workers[0], 'exit');
      release(finishing);
      await exited;
      const third = await recall({ term: 'slot-word' });
      assert.equal(third.status, 503, 'the old exit must not release the running worker');
      assert.deepEqual(third.body, { error: 'recall_busy' });
      release(working);
      const opened = await opening;
      assert.equal(opened.status, 200);
      assert.match(opened.body.output, new RegExp(`^第 ${id} 条 · `));
    });
  }
  await t.test('exit before any result releases the slot', async t => {
    control(t, { failSearchInstall: 'fts5', fallbackWorkers: [{ exitBeforeResult: true }] });
    const { put, recall } = await desk(t);
    put('local-window', 'exit-word row');
    const failed = await recall({ term: 'exit-word' });
    assert.equal(failed.status, 500);
    assert.deepEqual(failed.body, { error: 'archive_unavailable' });
    const retried = await recall({ term: 'exit-word' });
    assert.equal(retried.status, 200);
    assert.match(retried.body.output, /exit-word row/);
  });
});

async function memberOf(t, answer) {
  const home = http.createServer(answer);
  await new Promise(resolve => home.listen(0, '127.0.0.1', resolve));
  t.after(() => { home.closeAllConnections(); return new Promise(resolve => home.close(resolve)); });
  const tokenFile = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'recall-pages-key-')), 'key.json');
  fs.writeFileSync(tokenFile, JSON.stringify({ token: 'fake-home-key' }), { mode: 0o600 });
  t.after(() => fs.rmSync(path.dirname(tokenFile), { recursive: true, force: true }));
  const h = await fixture(t, { kind: 'mousecrew', privateUrl: `http://127.0.0.1:${home.address().port}`, tokenFile }, [
    { ...LOCAL, homeIdentity: { id: 'home-window', name: '家里窗', aliases: [] } },
  ]);
  const token = h.ctx.scopedTokens.create('local-window');
  return { h, token, env: { ...process.env, MOUSECREW_URL: h.base, MOUSECREW_TOKEN: token, MOUSECREW_RECALL_HOME: '1' } };
}

test('every parameter the recall check accepts reaches home through the member, and the old open stops at the member', async t => {
  const received = [];
  const { h, token } = await memberOf(t, (req, res) => {
    received.push(new URL(req.url, 'http://home').searchParams);
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end('{"output":"from home"}');
  });
  const sent = [{ term: 'word', mine: '1', message: '7', page: '1' }, { term: 'word', mine: '1', before: 'some-cursor' }];
  assert.deepEqual(new Set(sent.flatMap(Object.keys)), new Set(createHomeRecallRouter.QUERY_KEYS));
  for (const query of sent) {
    const response = await h.request('GET', `/api/windows/self/recall?${new URLSearchParams(query)}`, undefined, token);
    assert.equal(response.status, 200, JSON.stringify(query));
    assert.deepEqual(Object.fromEntries(received.at(-1)), query);
  }
  const old = await h.request('GET', '/api/windows/self/recall?term=word&open=1', undefined, token);
  assert.equal(old.status, 400);
  assert.deepEqual(await old.json(), { error: 'invalid_recall_query' });
  assert.equal(received.length, sent.length);
});

test('the CLI tells an old home, a mismatched cursor and a busy home apart', async t => {
  let reply;
  let asked;
  const { env } = await memberOf(t, (req, res) => {
    asked = new URL(req.url, 'http://home').searchParams;
    res.writeHead(reply.status, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: reply.error }));
  });
  for (const [status, error, args, said] of [
    [400, 'invalid_recall_query', ['--open', '7', 'word'], /家那台的后台还是旧版，不认新的翻找参数，未翻找本机档案/],
    [400, 'invalid_recall_cursor', ['--before', 'other-window-cursor', 'word'], /这个记号跟这次的词或窗口对不上，去掉 --before 从头搜/],
    [503, 'recall_busy', ['word'], /家里这只鼠的检索正忙/]]) {
    reply = { status, error };
    const result = await cli(args, env);
    assert.equal(result.status, 2, result.stderr);
    assert.match(result.stderr, said);
    if (error !== 'invalid_recall_query') assert.doesNotMatch(result.stderr, /旧版/);
    if (args[0] === '--before') assert.equal(asked.get('before'), 'other-window-cursor');
    assert.equal(result.stdout, '');
  }
});

test('the CLI tells a silent backend apart from an unreachable one', async t => {
  const silent = http.createServer(() => {});
  await new Promise(resolve => silent.listen(0, '127.0.0.1', resolve));
  t.after(() => { silent.closeAllConnections(); return new Promise(resolve => silent.close(resolve)); });
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'recall-pages-timeout-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const shortTimeout = path.join(dir, 'short-timeout.cjs');
  fs.writeFileSync(shortTimeout, 'const timeout = AbortSignal.timeout.bind(AbortSignal);\nAbortSignal.timeout = () => timeout(200);\n');
  const env = { ...process.env, MOUSECREW_URL: `http://127.0.0.1:${silent.address().port}`, MOUSECREW_TOKEN: 'window-token' };
  const result = await cli(['word'], env, ['--require', shortTimeout]);
  assert.equal(result.status, 2, result.stderr);
  assert.match(result.stderr, /本机后台 10 秒没回（可能正忙），未翻找本机档案/);
  assert.doesNotMatch(result.stderr, /连不上/);
});
