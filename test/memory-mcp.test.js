'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const express = require('express');
const { Client } = require('@modelcontextprotocol/sdk/client/index.js');
const { StreamableHTTPClientTransport } = require('@modelcontextprotocol/sdk/client/streamableHttp.js');
const { open } = require('../src/db');
const { createRequireToken, ScopedTokenRegistry } = require('../src/lib/require-token');
const MemoryLibrary = require('../src/lib/memory-library');
const archiveLocality = require('../src/lib/archive-locality');
const createMemoryMcpRouter = require('../src/routes/memory-mcp');

const QUOTE = '我给试验里的鲸鱼挂了一个橙色风铃。';
const ITEM = { content: '她在鲸鱼模型上挂了一个橙色风铃，下次去看时想听它响。', quote: QUOTE,
  title: '橙色风铃', triggers: ['鲸鱼风铃', '学习'] };
const HERE = { partition: '', workspaceId: 'here' };
const AWAY = { partition: '', workspaceId: 'away' };

async function fixture(t, { kind = 'companion', runner = 'pi', missingWords = false, afterAuth } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'memory-mcp-'));
  const store = open(path.join(root, 'test.db'));
  const deps = { homeKind: null, archiveLocality };
  const library = new MemoryLibrary({ store,
    ...(missingWords ? { wordListDir: path.join(root, 'missing') } : {}),
    archive: { exportFor() { if (deps.archiveError) throw Object.assign(new Error(), { code: deps.archiveError });
      return [{ speaker: '她', content: QUOTE }]; } },
  });
  const window = { id: 'one', workspace: HERE.workspaceId, compactKind: kind, runner, transport: 'local' };
  const windows = [window, { ...window, id: 'two', workspace: AWAY.workspaceId }];
  const manager = { get: id => windows.find(w => w.id === id), list: () => windows, deps };
  let lookups = 0;
  deps.getMemory = () => { lookups += 1; return library; };
  const scoped = new ScopedTokenRegistry();
  const token = scoped.create('one');
  const authorize = createRequireToken({ loadToken: () => 'server-fixture', scopedTokens: scoped,
    deviceKeys: { authenticate: value => value === 'device-fixture' ? { id: 'device' } : null, trackConnection() {} },
    phoneKeys: { authenticate: value => value === 'phone-fixture' ? { id: 'phone' } : null, trackConnection() {} },
  });
  const app = express();
  app.use(express.json());
  app.use(createMemoryMcpRouter({ manager, requireToken(req, res, next) {
    if (!authorize(req, res)) return;
    afterAuth?.(req);
    next();
  } }));
  const server = await new Promise(resolve => { const started = app.listen(0, '127.0.0.1', () => resolve(started)); });
  const url = new URL(`http://127.0.0.1:${server.address().port}/mcp/memory`);
  const clients = [];
  t.after(async () => {
    for (const client of clients) await client.close();
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
    store.close();
    fs.rmSync(root, { recursive: true, force: true });
  });
  const headers = (credential, claimed) => ({ 'X-Mousecrew-Agent': claimed,
    ...(credential ? { Authorization: `Bearer ${credential}` } : {}) });
  return { library, deps, window, windows, scoped, lookups: () => lookups,
    delegated: () => scoped.delegate(token),
    request: (credential = token, claimed = 'one', method = 'POST') => fetch(url, { method,
      headers: { ...headers(credential, claimed), Accept: 'application/json, text/event-stream', 'Content-Type': 'application/json' },
      ...(method === 'POST' ? { body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call',
        params: { name: 'memory_search', arguments: { query: '风铃' } } }) } : {}),
    }),
    client: async (credential = token, claimed = 'one') => {
      const client = new Client({ name: 'memory-fixture', version: '1.0.0' });
      clients.push(client);
      await client.connect(new StreamableHTTPClientTransport(url, { requestInit: { headers: headers(credential, claimed) } }));
      return client;
    },
  };
}

const add = (client, args = ITEM) => client.callTool({ name: 'memory_add', arguments: args });
const search = (client, args = { query: '风铃' }) => client.callTool({ name: 'memory_search', arguments: args });
const text = result => result.content[0].text;
const errorCode = (value, code) => {
  assert.equal(value.isError, true);
  assert.equal(value.structuredContent.code, code);
};

for (const [name, token, claimed] of [
  ['服务器令牌不可声明窗口', 'server-fixture', 'one'], ['设备钥匙', 'device-fixture', 'one'],
  ['手机钥匙', 'phone-fixture', 'one'], ['没令牌', null, 'one'], ['窗口头报别的窗口', undefined, 'two'],
]) {
  test(`memory MCP 拒绝${name}`, async t => {
    const h = await fixture(t);
    assert.equal((await h.request(token, claimed)).status, 403);
    assert.equal(h.lookups(), 0);
  });
}

test('即使上游已绑定窗口，MCP 路由也独立拒绝非进程身份', async t => {
  const h = await fixture(t, { afterAuth(req) { req.mousecrewAgent = 'one'; } });
  assert.equal((await h.request('server-fixture')).status, 403);
  assert.equal(h.lookups(), 0);
});

test('即使上游已绑定窗口，MCP 路由也独立拒绝委派身份', async t => {
  const h = await fixture(t, { afterAuth(req) {
    req.mousecrewAgent = 'one';
    req.mousecrewAuth = { kind: 'scoped', scope: 'crew-delegation' };
  } });
  assert.equal((await h.request()).status, 403);
  assert.equal(h.lookups(), 0);
});

test('已删窗口和委派令牌均 403；有效窗口 GET 与 DELETE 405', async t => {
  const h = await fixture(t);
  assert.equal((await h.request(h.delegated())).status, 403);
  for (const method of ['GET', 'DELETE']) assert.equal((await h.request(undefined, 'one', method)).status, 405);
  h.windows.shift();
  assert.equal((await h.request()).status, 403);
  assert.equal(h.lookups(), 0);
});

for (const [kind, runner] of [['work', 'claude'], ['work', 'acp']]) {
  test(`${kind}/${runner} 即使持自己的令牌也不触碰记忆库`, async t => {
    const h = await fixture(t, { kind, runner });
    const client = await h.client();
    errorCode(await add(client), 'not_companion');
    errorCode(await search(client), 'not_companion');
    assert.equal(h.lookups(), 0);
  });
}

for (const [code, remote] of [
  ['home_required', { homeIdentity: { id: 'home-only' } }], ['not_local', { transport: 'ssh' }],
]) {
  test(`同工作区非本机：${code}，两工具都不读不写`, async t => {
    const h = await fixture(t);
    h.deps.homeKind = 'mousecrew';
    h.windows.push({ ...h.window, id: 'remote', ...remote });
    const client = await h.client();
    errorCode(await add(client), code);
    errorCode(await search(client), code);
    assert.equal(h.lookups(), 0);
  });
}

for (const [kind, runner] of [['companion', 'pi'], ['work-companion', 'claude'], ['companion', 'acp']]) {
  test(`${kind}/${runner} 打结核原话、回条目号和降词；翻绳搜得到`, async t => {
    const h = await fixture(t, { kind, runner });
    const client = await h.client();
    assert.deepEqual((await client.listTools()).tools.map(tool => tool.name), ['memory_add', 'memory_search']);
    const inserted = await add(client);
    assert.equal(inserted.isError, undefined);
    const [entry] = h.library.list(HERE);
    assert.deepEqual(inserted.structuredContent, { id: entry.id, demoted: [{ word: '学习', reason: 'common_word' }] });
    assert.equal(entry.status, 'current');
    assert.equal(entry.quote, QUOTE);
    assert.equal(entry.source, 'hand');
    assert.equal(text(await search(client)), `#${entry.id}｜橙色风铃：${ITEM.content}｜触发词：鲸鱼风铃`);
  });
}

test('打结回执区分降成别名和太短未保存，且与落库一致', async t => {
  const h = await fixture(t);
  const client = await h.client();
  const inserted = await add(client, { ...ITEM, triggers: ['猫', '鲸鱼风铃', '学习'] });
  assert.equal(inserted.isError, undefined);
  const [entry] = h.library.list(HERE);
  assert.deepEqual(entry.triggers, ['鲸鱼风铃']);
  assert.deepEqual(entry.aliases, ['学习']);
  assert.deepEqual(inserted.structuredContent, {
    id: entry.id,
    demoted: [{ word: '学习', reason: 'common_word' }],
    discarded: [{ word: '猫', reason: 'too_short' }],
  });
  assert.equal(text(inserted), `记下了（#${entry.id}）。降成别名：学习；太短未保存：猫`);
});

test('打结的重复、很像和叫不出均不写，原样回拒绝原因', async t => {
  const h = await fixture(t);
  const client = await h.client();
  const original = (await add(client)).structuredContent;
  assert.deepEqual((await add(client)).structuredContent, { code: 'duplicate', id: original.id });
  const similar = await add(client, { ...ITEM, content: `${ITEM.content}她想录下来。` });
  errorCode(similar, 'similar');
  assert.match(text(similar), /跟已有的一条很像/);
  const uncallable = await add(client, { ...ITEM, content: '她想带竹篮去博物馆。', triggers: ['学习'] });
  errorCode(uncallable, 'not_callable');
  assert.match(text(uncallable), /触发词|别名/);
  assert.deepEqual(h.library.list(HERE).map(entry => entry.id), [original.id]);
});

test('打结原话对不上会拒绝，不能走导入通道', async t => {
  const h = await fixture(t);
  const response = await add(await h.client(), { ...ITEM, quote: '这句话没在假库里说过。' });
  errorCode(response, 'quote_not_found');
  assert.match(text(response), /原话里找不到/);
  assert.deepEqual(h.library.list(HERE), []);
});

for (const code of ['archive_not_ready', 'archive_unavailable', 'word_list_unavailable']) {
  test(`打结依赖缺失：${code}，不落库`, async t => {
    const h = await fixture(t, { missingWords: code === 'word_list_unavailable' });
    h.deps.archiveError = code;
    errorCode(await add(await h.client()), code);
    assert.deepEqual(h.library.list(HERE), []);
  });
}

test('工具不接受工作区；打结必须带原话；翻绳拒绝空词和超过 50 字', async t => {
  const h = await fixture(t);
  const client = await h.client();
  errorCode(await add(client, { ...ITEM, workspace: 'away' }), 'invalid_request');
  errorCode(await add(client, { content: ITEM.content }), 'invalid_request');
  errorCode(await search(client, { query: '风铃', workspace: 'away' }), 'invalid_request');
  errorCode(await search(client, { query: ' ' }), 'invalid_request');
  errorCode(await search(client, { query: '字'.repeat(51) }), 'invalid_request');
  assert.equal(h.lookups(), 0);
});

test('换窗分叉照起分叉那样拿令牌（先建成未激活、起分叉时激活），翻绳回本工作区的条目', async t => {
  const h = await fixture(t);
  await add(await h.client());
  h.library.write(AWAY, [{ ...ITEM, content: '别的工作区的风铃。' }], { source: 'hand' });
  const fork = h.scoped.create('one', { active: false });
  assert.equal((await h.request(fork)).status, 401);
  h.scoped.activate(fork);
  const output = text(await search(await h.client(fork)));
  const [answer] = h.library.list(HERE);
  assert.match(output, new RegExp(`^#${answer.id}｜橙色风铃：`));
  assert.ok(!output.includes('别的工作区'), output);
});

test('翻绳只回本工作区 current，隐藏待审、原话和其他工作区', async t => {
  const h = await fixture(t);
  const client = await h.client();
  await add(client);
  const [pending] = h.library.write(HERE, [{ content: '风铃：待审的纸样。' }], { source: 'import' });
  assert.equal(pending.status, 'review');
  const [elsewhere] = h.library.write(AWAY, [{ ...ITEM, content: '别的工作区的风铃。' }], { source: 'hand' });
  assert.equal(elsewhere.status, 'current');
  const [answer] = h.library.list(HERE).filter(entry => entry.status === 'current');
  const output = text(await search(client));
  assert.match(output, new RegExp(`^#${answer.id}｜`));
  for (const excluded of [QUOTE, '待审的纸样', '别的工作区']) assert.ok(!output.includes(excluded), output);
  assert.equal(text(await search(client, { query: '无关蓝莓' })), '没找到');
  assert.deepEqual(h.library.list(HERE).map(entry => entry.id).sort(), [answer.id, pending.id].sort());
});

test('打结收六个加成字段：读回一致；连线目标不在本工作区的只丢那条，回话里说哪几条', async t => {
  const h = await fixture(t);
  const client = await h.client();
  const inserted = await add(client, { ...ITEM, topics: [' 风铃 ', '鲸鱼', '风铃'],
    valence: 0.7, arousal: 0.3, tension: 0.2, confidence: 0.8,
    links: [{ to: 9999, label: '先前那条', why: '同一只鲸鱼' }, { to: 8888, why: '不在了' }] });
  assert.equal(inserted.isError, undefined);
  const [entry] = h.library.list(HERE);
  assert.deepEqual(inserted.structuredContent, { id: entry.id, demoted: [{ word: '学习', reason: 'common_word' }],
    droppedLinks: [9999, 8888] });
  assert.equal(text(inserted),
    `记下了（#${entry.id}）。降成别名：学习；没连上：#9999、#8888（不在这个工作区的库里）`);
  assert.deepEqual(entry.topics, ['风铃', '鲸鱼']);
  assert.deepEqual(entry.links, []);
  assert.equal(entry.valence, 0.7);
  assert.equal(entry.arousal, 0.3);
  assert.equal(entry.tension, 0.2);
  assert.equal(entry.confidence, 0.8);
});

test('打结的加成字段：范围不对回 invalid_bonus（说字段），JSON 类型不对回 invalid_request，都不落库', async t => {
  const h = await fixture(t);
  const client = await h.client();
  const range = await add(client, { ...ITEM, valence: 2 });
  errorCode(range, 'invalid_bonus');
  assert.match(text(range), /「valence」要在 -1 到 1 之间/);
  const topicWords = await add(client, { ...ITEM, topics: ['字'.repeat(31)] });
  errorCode(topicWords, 'invalid_bonus');
  assert.match(text(topicWords), /「topics」里每个话题去首尾空白后要 1～30 字/);
  const notArray = await add(client, { ...ITEM, topics: '风铃' });
  errorCode(notArray, 'invalid_request');
  assert.match(text(notArray), /「topics」（must be array/);
  const badTo = await add(client, { ...ITEM, links: [{ to: '3', why: '好' }] });
  errorCode(badTo, 'invalid_request');
  assert.match(text(badTo), /「links\[0\]\.to」（must be integer）/);
  assert.deepEqual(h.library.list(HERE), []);
});

// 工作区两个开关。关着的那份不出现在 tools/list，硬调回一句人话；没碰别的那份。
test('记忆库关着：工具单里没有 memory_add，调它回 memory_off，翻绳照常', async t => {
  const h = await fixture(t);
  h.window.memory = { library: false, recall: true };
  const client = await h.client();
  assert.deepEqual((await client.listTools()).tools.map(tool => tool.name), ['memory_search']);
  const off = await add(client);
  errorCode(off, 'memory_off');
  assert.equal(text(off), '这个工作区的记忆库关着，不记新条目。');
  assert.equal(h.lookups(), 0);
  assert.equal(text(await search(client)), '没找到');
});

test('召回关着：工具单里没有 memory_search，调它回 recall_off，打结照常', async t => {
  const h = await fixture(t);
  h.window.memory = { library: true, recall: false };
  const client = await h.client();
  assert.deepEqual((await client.listTools()).tools.map(tool => tool.name), ['memory_add']);
  const off = await search(client);
  errorCode(off, 'recall_off');
  assert.equal(text(off), '这个工作区的召回关着，不翻记忆库。');
  assert.equal(h.lookups(), 0);
  assert.equal((await add(client)).isError, undefined);
  assert.equal(h.library.list(HERE).length, 1);
});

test('窗口起来以后才关的：已经挂上的那个工具下一次调用就拒；关了再开，下一次照常', async t => {
  const h = await fixture(t);
  const client = await h.client();
  assert.deepEqual((await client.listTools()).tools.map(tool => tool.name), ['memory_add', 'memory_search']);
  h.window.memory = { library: false, recall: false };
  errorCode(await add(client), 'memory_off');
  errorCode(await search(client), 'recall_off');
  h.window.memory = { library: true, recall: true };
  assert.equal((await add(client)).isError, undefined);
  assert.match(text(await search(client)), /^#\d+｜橙色风铃：/);
});

test('同一工作区主窗、副窗各用自己的令牌：关后两份工具单和实收都拒，再开后都恢复', async t => {
  const h = await fixture(t);
  h.windows.push({ ...h.window, id: 'sub' });
  const subToken = h.scoped.create('sub');
  const clients = { one: await h.client(), sub: await h.client(subToken, 'sub') };
  const names = async client => (await client.listTools()).tools.map(tool => tool.name);
  for (const id of Object.keys(clients)) {
    assert.deepEqual(await names(clients[id]), ['memory_add', 'memory_search'], id);
  }
  for (const window of h.windows.filter(candidate => candidate.workspace === HERE.workspaceId)) {
    window.memory = { library: false, recall: false };
  }
  for (const id of Object.keys(clients)) {
    const client = clients[id];
    assert.deepEqual(await names(client), [], id);
    errorCode(await add(client), 'memory_off');
    errorCode(await search(client), 'recall_off');
  }
  assert.equal(h.lookups(), 0);
  for (const window of h.windows.filter(candidate => candidate.workspace === HERE.workspaceId)) {
    window.memory = { library: true, recall: true };
  }
  for (const id of Object.keys(clients)) {
    assert.deepEqual(await names(clients[id]), ['memory_add', 'memory_search'], id);
  }
  assert.equal((await add(clients.one)).isError, undefined);
  assert.match(text(await search(clients.sub)), /^#\d+｜橙色风铃：/);
  assert.equal(h.library.list(HERE).length, 1);
  assert.equal(h.library.list(AWAY).length, 0);
});
