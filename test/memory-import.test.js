'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const express = require('express');
const { open } = require('../src/db');
const MemoryLibrary = require('../src/lib/memory-library');
const { createRequireToken, ScopedTokenRegistry } = require('../src/lib/require-token');
const createMemoryRouter = require('../src/routes/memory');
const parseMemoryList = require('../kit/core/memory/parseMemoryList');
const parseWorldbook = require('../kit/core/memory/parseWorldbook');
const parseMemoryEntries = require('../kit/core/memory/parseMemoryEntries');

const SCOPE = { partition: '', workspaceId: 'desk' };
const HER = '昨天我们去看了海，风很大。她今天加班到很晚才回家。';
const ENTRY = '她喜欢在加班之后喝热的豆浆。';
const IMPORT = '/api/workspaces/desk/memory/import';
const PROMPT = '/api/memory/import-prompt';
const JSON_ENTRY = { content: '阿树在聊天里头一回叫小满老公。', title: '头一回叫老公', happenedAt: '2025-12-15', type: '关系', focus: '纪念日', quote: '老公晚安', triggers: ['叫老公'], aliases: ['头一回叫老公'] };
const EXTERNAL_ENTRY = { id: 'note-1', ...JSON_ENTRY, updatedAt: '2025-12-16', antiTriggers: ['别导入'], topics: ['别带的话题'], valence: 0.5, links: [{ to: 2, why: '别带的连线' }], extra: true };
const JSONL = [JSON.stringify(EXTERNAL_ENTRY), '{"title":"缺正文"}', '{bad json}'].join('\n');

const LIST = [
  '这些是我记得的事：',
  '- 2025-12-15 [关系] 阿树在聊天里头一回叫小满老公。「老公晚安」 #纪念日 ⟨叫老公⟩⟨愣住的嗯⟩',
  '* 2025/12 她说下周三要去医院复查。 〈复查〉',
  '・2025 她的猫叫团子。',
].join('\n');

test('清单解析：三种日期、[类型]、#标签、「」、两种尖括号，不认的行跳过并计数', () => {
  const { items, skipped } = parseMemoryList(LIST);
  assert.deepEqual(skipped, [{ line: 1, reason: 'not_item' }]);
  assert.deepEqual(items, [
    {
      content: '阿树在聊天里头一回叫小满老公。「老公晚安」',
      happenedAt: '2025-12-15',
      type: '关系',
      focus: '纪念日',
      quote: '老公晚安',
      triggers: ['叫老公', '愣住的嗯'],
    },
    {
      content: '她说下周三要去医院复查。',
      happenedAt: '2025-12',
      triggers: ['复查'],
    },
    {
      content: '她的猫叫团子。',
      happenedAt: '2025',
      triggers: [],
    },
  ]);
});

test('清单解析：原话取正文里最后一对「」；提示词里的例子照它自己的规矩读得对', () => {
  const prompt = fs.readFileSync(path.join(__dirname, '../kit/core/memory/import-prompt.txt'), 'utf8');
  const examples = prompt.slice(prompt.indexOf('例子：')).split('\n').filter((line) => line.startsWith('- '));
  assert.ok(examples.some((line) => (line.match(/「/g) || []).length > 1), '例子里要有一条正文自己也带「」');
  const { items } = parseMemoryList(examples.join('\n'));
  assert.equal(items.length, examples.length);
  items.forEach((item, index) => {
    assert.equal(item.quote, [...examples[index].matchAll(/「([^」]*)」/g)].at(-1)[1], examples[index]);
    assert.ok(item.triggers.length > 0, examples[index]);
    for (const trigger of item.triggers) assert.ok(trigger.length >= 2 && trigger.length <= 4, `⟨${trigger}⟩ 不是两到四个字`);
  });
});

test('清单解析：触发词、标签里的「」不算原话，照旧留在触发词和标签里', () => {
  const [named] = parseMemoryList('- [名字] 念念给小猫取名。「它叫小白」 #猫 ⟨「小白」⟩').items;
  assert.equal(named.quote, '它叫小白');
  assert.deepEqual(named.triggers, ['「小白」']);
  assert.equal(named.focus, '猫');
  assert.equal(named.content, '念念给小猫取名。「它叫小白」');

  const [tagged] = parseMemoryList('- 正文。「原话」 #「标签」 ⟨触发⟩').items;
  assert.equal(tagged.quote, '原话');
  assert.equal(tagged.focus, '「标签」');
  assert.deepEqual(tagged.triggers, ['触发']);

  const [spaced] = parseMemoryList('- 正文。「看 #这个⟨嗯⟩」 ⟨触发⟩').items;
  assert.equal(spaced.quote, '看 #这个⟨嗯⟩');
  assert.deepEqual(spaced.triggers, ['触发']);
  assert.equal(spaced.focus, undefined);

  const [bare] = parseMemoryList('- 正文没有原话。 ⟨「小白」⟩').items;
  assert.equal(bare.quote, undefined);
  assert.deepEqual(bare.triggers, ['「小白」']);
  assert.equal(bare.content, '正文没有原话。');
});

test('清单解析：单写的一个尖括号不跟别处的配成触发词，正文、原话、触发词各守各的', () => {
  const [lone] = parseMemoryList('- 正文提到左尖括号 ⟨ 这个符号。「我记住了」 #记号 ⟨左括号⟩').items;
  assert.equal(lone.content, '正文提到左尖括号 ⟨ 这个符号。「我记住了」');
  assert.equal(lone.quote, '我记住了');
  assert.deepEqual(lone.triggers, ['左括号']);
  assert.equal(lone.focus, '记号');

  const [closed] = parseMemoryList('- 正文 ⟨ 这里。「原话⟩」 ⟨触发⟩').items;
  assert.equal(closed.quote, '原话⟩');
  assert.deepEqual(closed.triggers, ['触发']);

  const [tail] = parseMemoryList('- 正文。「原话」 ⟨ #记号 ⟨左括号⟩').items;
  assert.equal(tail.quote, '原话');
  assert.deepEqual(tail.triggers, ['左括号']);
  assert.equal(tail.focus, '记号');

  const [middle] = parseMemoryList('- 正文 ⟨「小白」⟩ 尾巴').items;
  assert.equal(middle.quote, undefined);
  assert.deepEqual(middle.triggers, ['「小白」']);
});

test('清单解析：标签中间夹着的「」算标签的字，原话照取正文里的', () => {
  const [wish] = parseMemoryList('- 正文。「我想看极光」 #愿望「极光」 ⟨看极光⟩').items;
  assert.equal(wish.quote, '我想看极光');
  assert.equal(wish.focus, '愿望「极光」');
  assert.deepEqual(wish.triggers, ['看极光']);
});

test('清单解析：# 起头的词里夹着「」时照切字段的读法整个当标签，没有原话（有意的）', () => {
  const [glued] = parseMemoryList('- 正文 #号。「原话」 ⟨触发⟩').items;
  assert.equal(glued.quote, undefined);
  assert.equal(glued.focus, '号。「原话」');
  assert.equal(glued.content, '正文');
});

test('清单解析：尖括号里三种顿号都拆、多个 #标签只留第一个、日期分隔符换成 -', () => {
  const [item] = parseMemoryList('- 2025.12.15 [日常] 正文。 ⟨叫老公、愣住的嗯，晚安⟩ #A #B').items;
  assert.equal(item.happenedAt, '2025-12-15');
  assert.equal(item.type, '日常');
  assert.equal(item.focus, 'A');
  assert.deepEqual(item.triggers, ['叫老公', '愣住的嗯', '晚安']);
  assert.equal(item.content, '正文。');
  assert.equal(item.quote, undefined);
});

const WORLD_INFO = JSON.stringify({
  entries: {
    0: { key: ['豆浆'], keysecondary: ['热豆浆'], comment: '早上', content: '她喜欢加班后喝热豆浆。' },
    1: { key: ['/^她.*/'], content: '只有正则钥匙' },
    2: { key: ['晚饭'], content: '关掉的条目', disable: true },
    3: { key: ['猫'], content: '   ' },
  },
});

const CHARACTER_BOOK = JSON.stringify({
  spec: 'chara_card_v2',
  data: {
    character_book: {
      entries: [
        { keys: ['看日落'], secondary_keys: ['海边'], name: '海边', content: '周末我们去了海边看日落。', enabled: true },
        { keys: ['医院'], content: '关掉的条目', enabled: false },
      ],
    },
  },
});

test('世界书解析：SillyTavern 那种和角色卡那种；disabled / empty / regex_key 各自跳过', () => {
  const world = parseWorldbook(WORLD_INFO);
  assert.deepEqual(world.skipped, [
    { index: 1, reason: 'regex_key' },
    { index: 2, reason: 'disabled' },
    { index: 3, reason: 'empty' },
  ]);
  assert.deepEqual(world.items, [
    { content: '她喜欢加班后喝热豆浆。', triggers: ['豆浆'], aliases: ['热豆浆'], title: '早上' },
    { content: '只有正则钥匙', triggers: [], aliases: [], title: null },
  ]);

  const flat = parseWorldbook(JSON.stringify({ character_book: { entries: [{ keys: ['看日落'], content: '周末我们去了海边看日落。' }] } }));
  assert.deepEqual(flat.items, [{ content: '周末我们去了海边看日落。', triggers: ['看日落'], aliases: [], title: null }]);

  const card = parseWorldbook(CHARACTER_BOOK);
  assert.deepEqual(card.skipped, [{ index: 1, reason: 'disabled' }]);
  assert.deepEqual(card.items, [
    { content: '周末我们去了海边看日落。', triggers: ['看日落'], aliases: ['海边'], title: '海边' },
  ]);
});

test('清单解析：日期只换分隔符、数字一个不改；「」里的字不当标签和钥匙剥', () => {
  const { items } = parseMemoryList([
    '- 2025/02/03 [日常] 挑窗帘的时候她念了一句。「我选 #蓝色 和〈雾蓝〉」 ⟨选颜色⟩⟨配色⟩',
    '- 2025.2.3 普通的一天。 ⟨平常⟩',
  ].join('\n'));
  assert.equal(items[0].happenedAt, '2025-02-03');
  assert.equal(items[1].happenedAt, '2025-2-3');
  assert.equal(items[0].focus, undefined, '引文里的 #蓝色 不算标签');
  assert.equal(items[0].type, '日常');
  assert.deepEqual(items[0].triggers, ['选颜色', '配色']);
  assert.equal(items[0].quote, '我选 #蓝色 和〈雾蓝〉');
  assert.equal(items[0].content, '挑窗帘的时候她念了一句。「我选 #蓝色 和〈雾蓝〉」');
});

test('清单解析：引文里的空白原样留着，只压引文外的间隔', () => {
  const [item] = parseMemoryList('- 她说了两句      就说完了。「  蓝色  留白  」 ⟨留白⟩').items;
  assert.equal(item.content, '她说了两句 就说完了。「  蓝色  留白  」');
  assert.equal(item.quote, '蓝色  留白');
});

test('清单解析：引文后的 #标签和 ⟨钥匙⟩ 照认，紧贴 」 的 # 不算标签', () => {
  const { items } = parseMemoryList([
    '- 她说想去看海。「海边好冷」#不算标签 ⟨看海⟩',
    '- 她说想去看海。「海边好冷」 #算标签 ⟨看海⟩',
  ].join('\n'));
  assert.equal(items[0].focus, undefined);
  assert.deepEqual(items[0].triggers, ['看海']);
  assert.equal(items[0].content, '她说想去看海。「海边好冷」#不算标签');
  assert.equal(items[1].focus, '算标签');
  assert.equal(items[1].content, '她说想去看海。「海边好冷」');
});

test('世界书解析：key 是正则、有有效长别名 ⇒ 条目保住交给 866 判；混合正则也计数', () => {
  const { items, skipped } = parseWorldbook(JSON.stringify({
    entries: {
      0: { key: ['/绿意/'], keysecondary: ['窗台绿萝是谁买的'], content: '她给窗台的绿萝换了盆。' },
      1: { key: ['/绿意/', '绿萝'], keysecondary: ['/^盆/'], content: '她给窗台的绿萝换了盆。' },
      2: { key: ['/绿意/'], content: '她给窗台的绿萝换了盆。' },
    },
  }));
  assert.deepEqual(items, [
    { content: '她给窗台的绿萝换了盆。', triggers: [], aliases: ['窗台绿萝是谁买的'], title: null },
    { content: '她给窗台的绿萝换了盆。', triggers: ['绿萝'], aliases: [], title: null },
    { content: '她给窗台的绿萝换了盆。', triggers: [], aliases: [], title: null },
  ]);
  assert.deepEqual(skipped, [
    { index: 0, reason: 'regex_key' },
    { index: 1, reason: 'regex_key' },
    { index: 2, reason: 'regex_key' },
  ]);
});

test('世界书解析：读不出 JSON、形状不认，都抛 unknown_format', () => {
  for (const text of ['不是 JSON', '{"foo": 1}', '[]', '', '{"entries": [42]}', '{"character_book": {"entries": [null]}}', '{"entries": {"0": 42}}', '{"entries": {"0": {"id": 1, "text": "别的格式"}}}', '{"entries": [{"id": 1, "text": "别的格式"}]}']) {
    assert.throws(() => parseWorldbook(text), { code: 'unknown_format' });
  }
});

test('条目 JSONL：三条进一跳二、行号对，基础字段保留，其它字段忽略', () => {
  assert.deepEqual(parseMemoryEntries(JSONL), {
    items: [JSON_ENTRY], indexes: [1], skipped: [{ line: 2, reason: 'content_required' }, { line: 3, reason: 'invalid_json' }],
  });
});

test('条目 JSONL：首行坏成数组或对象开头，后面的好条目保留并报告坏行', () => {
  for (const head of ['[', '{bad']) {
    assert.deepEqual(parseMemoryEntries(`\uFEFF${head}\r\n${JSON.stringify(EXTERNAL_ENTRY)}`), {
      items: [JSON_ENTRY], indexes: [2], skipped: [{ line: 1, reason: 'invalid_json' }],
    });
  }
});

test('条目 JSON 数组：按对象读，跳过项报原文行号；BOM、CRLF 和开头空行都能读', () => {
  const text = `\uFEFF[\r\n${JSON.stringify(EXTERNAL_ENTRY)},\r\n{"title":"缺正文"}\r\n]`;
  assert.deepEqual(parseMemoryEntries(text), { items: [JSON_ENTRY], indexes: [2], skipped: [{ line: 3, reason: 'content_required' }] });
  assert.deepEqual(parseMemoryEntries(`\uFEFF\r\n${JSONL.replaceAll('\n', '\r\n')}`), {
    items: [JSON_ENTRY], indexes: [2], skipped: [{ line: 3, reason: 'content_required' }, { line: 4, reason: 'invalid_json' }],
  });
  assert.deepEqual(parseMemoryList(`\uFEFF${LIST.replaceAll('\n', '\r\n')}`), parseMemoryList(LIST));
});

test('条目解析：世界书、角色卡和整份坏 JSON 不认，已知字段类型不对报人话', () => {
  for (const text of [WORLD_INFO, CHARACTER_BOOK, '{broken', '[{"content":"缺结尾"}']) {
    assert.throws(() => parseMemoryEntries(text), error => error.code === 'unknown_format' && error.message.includes('酒馆世界书请到「酒馆世界书」那档'));
  }
  assert.deepEqual(parseMemoryEntries(JSON.stringify([{ content: '有正文', triggers: '词' }] )).skipped,
    [{ line: 1, reason: 'invalid_field', detail: '「触发词」要是文本列表。' }]);
});

async function fixture(t, { entries, wordListDir, homeKind = null } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'memory-import-'));
  const store = open(path.join(root, 'store.db'));
  const corpus = entries || [{ speaker: '她', content: HER }, { speaker: '小机', content: '我知道啦。' }];
  const archive = { error: null, exportFor: () => { if (archive.error) throw archive.error; return corpus; } };
  const library = new MemoryLibrary({ store, archive, wordListDir });
  const windows = [{ id: 'one', displayName: '一号', workspace: 'desk', transport: 'local', runner: 'claude', model: 'sample' }];
  const workspace = { workspaces: () => [{ id: 'desk', displayName: '工作:/区' }, { id: 'empty' }] };
  const homeBridge = { config: { kind: homeKind } };
  const scopedTokens = new ScopedTokenRegistry();
  const processToken = scopedTokens.create('one');
  const delegated = scopedTokens.delegate(processToken);
  const requireToken = createRequireToken({
    loadToken: () => 'test-app-token', scopedTokens,
    deviceKeys: { authenticate: (token) => (token === 'test-device-key' ? { id: 'device' } : null), trackConnection() {} },
    phoneKeys: { authenticate: (token) => (token === 'test-phone-key' ? { id: 'phone', name: '手机' } : null), trackConnection() {} },
  });
  const app = express();
  app.use(express.json());
  const gate = (req, res, next) => { if (requireToken(req, res)) next(); };
  app.use(createMemoryRouter({
    memory: library,
    manager: { list: () => windows, get: (id) => windows.find((window) => window.id === id) },
    workspace, homeBridge, requireToken: gate,
  }));
  const server = http.createServer(app);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(async () => {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
    store.close();
    fs.rmSync(root, { recursive: true, force: true });
  });
  const url = (route) => `http://127.0.0.1:${server.address().port}${route}`;
  const request = (route, { method = 'GET', token = 'test-app-token', body } = {}) => fetch(url(route), {
    method,
    headers: { Authorization: `Bearer ${token}`, ...(body === undefined ? {} : { 'Content-Type': 'application/json' }) },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const rows = () => store.db.prepare('SELECT COUNT(*) AS n FROM memory_entries').get().n;
  return { root, store, archive, library, windows, homeBridge, processToken, delegated, request, rows };
}

test('dryRun：同一段代码判、结果照回，库里一条不留', async (t) => {
  const h = await fixture(t);
  const items = [{ content: ENTRY, triggers: ['豆浆'] }, { content: '周末我们去了海边看日落，风很大。', triggers: ['看日落'] }];
  const preview = h.library.write(SCOPE, items, { source: 'import', dryRun: true });
  assert.deepEqual(preview.map((result) => result.inserted), [true, true]);
  assert.equal(h.rows(), 0);

  const real = h.library.write(SCOPE, items, { source: 'import' });
  assert.deepEqual(real.map((result) => result.inserted), [true, true]);
  assert.equal(h.rows(), 2);
});

test('提示词：接口给的就是那一份文件', async (t) => {
  const h = await fixture(t);
  const response = await h.request(PROMPT);
  assert.equal(response.status, 200);
  const { prompt } = await response.json();
  assert.match(prompt, /一条一行/);
  assert.match(prompt, /⟨触发词⟩/);
  assert.equal(prompt, fs.readFileSync(path.join(__dirname, '../kit/core/memory/import-prompt.txt'), 'utf8').trim());
});

test('导入清单：dryRun 和真导 counts 一样；同一份再导全是 duplicate', async (t) => {
  const h = await fixture(t);
  const body = { format: 'list', text: LIST };
  const preview = await (await h.request(IMPORT, { method: 'POST', body: { ...body, dryRun: true } })).json();
  assert.deepEqual(preview.counts, { inserted: 3, review: 1, duplicate: 0, rejected: 0, skipped: 1 });
  assert.equal(h.rows(), 0);

  const real = await (await h.request(IMPORT, { method: 'POST', body })).json();
  assert.deepEqual(real.counts, preview.counts);
  assert.equal(h.rows(), 3);
  assert.deepEqual(real.skipped, [{ line: 1, reason: 'not_item' }]);
  assert.deepEqual(real.results.map((result) => result.index), [2, 3, 4], '结果是行号，和 skipped 同一个索引');
  assert.deepEqual(real.results.map((result) => result.result), ['inserted', 'inserted', 'inserted']);
  assert.equal(real.results[0].title, null);

  const again = await (await h.request(IMPORT, { method: 'POST', body })).json();
  assert.deepEqual(again.counts, { inserted: 0, review: 0, duplicate: 3, rejected: 0, skipped: 1 });
  assert.equal(h.rows(), 3);
});

for (const [name, text, content, reason] of [
  ['Markdown 链接标题', `[记忆清单](./index.md)\n- ${ENTRY} ⟨豆浆⟩`, ENTRY, 'not_item'],
  ['JSONL 数组开头坏行', `[\n${JSON.stringify(EXTERNAL_ENTRY)}`, JSON_ENTRY.content, 'invalid_json'],
  ['JSONL 对象开头坏行', `{bad\n${JSON.stringify(EXTERNAL_ENTRY)}`, JSON_ENTRY.content, 'invalid_json'],
]) test(`list 预览保住好条目：${name}`, async t => {
  const h = await fixture(t);
  const response = await h.request(IMPORT, { method: 'POST', body: { format: 'list', text, dryRun: true } });
  assert.equal(response.status, 200);
  const preview = await response.json();
  assert.equal(preview.results.length, 1); assert.equal(preview.results[0].content, content); assert.equal(preview.results[0].index, 2);
  assert.deepEqual(preview.skipped, [{ line: 1, reason }]); assert.equal(h.rows(), 0);
});

test('Markdown 清单里的 JSON 标量和空数组说明行不吞掉条目', async t => {
  const h = await fixture(t);
  const text = `\uFEFF[记忆清单](./index.md)\r\n2025\r\ntrue\r\nnull\r\n"说明"\r\n[]\r\n- ${ENTRY} ⟨豆浆⟩`;
  const response = await h.request(IMPORT, { method: 'POST', body: { format: 'list', text, dryRun: true } });
  assert.equal(response.status, 200);
  const preview = await response.json();
  assert.equal(preview.results.length, 1); assert.equal(preview.results[0].content, ENTRY); assert.equal(preview.results[0].index, 7);
  assert.deepEqual(preview.skipped, Array.from({ length: 6 }, (_, index) => ({ line: index + 1, reason: 'not_item' })));
  assert.equal(h.rows(), 0);
});

test('list 带 JSONL：预览不落库，真导入从读口取回原话、触发词、别名，其它字段不进入', async t => {
  const h = await fixture(t), body = { format: 'list', text: `\uFEFF ${JSONL.replaceAll('\n', '\r\n')}` };
  const previewResponse = await h.request(IMPORT, { method: 'POST', body: { ...body, dryRun: true } });
  assert.equal(previewResponse.status, 200);
  const preview = await previewResponse.json();
  assert.deepEqual(preview.counts, { inserted: 1, review: 0, duplicate: 0, rejected: 0, skipped: 2 });
  assert.deepEqual(preview.skipped, [{ line: 2, reason: 'content_required' }, { line: 3, reason: 'invalid_json' }]);
  assert.equal(h.rows(), 0);
  const imported = await h.request(IMPORT, { method: 'POST', body });
  assert.equal(imported.status, 200);
  const real = await imported.json();
  assert.deepEqual(real.counts, preview.counts);
  const read = await h.request(`/api/workspaces/desk/memory?ids=${real.results[0].id}`);
  assert.equal(read.status, 200);
  const { entries: [entry] } = await read.json();
  for (const [key, value] of Object.entries(JSON_ENTRY)) assert.deepEqual(entry[key], value, key);
  assert.deepEqual(entry.antiTriggers, []); assert.deepEqual(entry.topics, []); assert.deepEqual(entry.links, []); assert.equal(entry.valence, null);
  assert.equal(typeof entry.id, 'number'); assert.equal(h.rows(), 1);
  const wrong = await h.request(IMPORT, { method: 'POST', body: { format: 'list', text: WORLD_INFO, dryRun: true } });
  assert.equal(wrong.status, 422); assert.match((await wrong.json()).error, /酒馆世界书请到「酒馆世界书」那档/);
});

test('list 的 JSON 数组走家里时也只转交同名同型的基础字段', async t => {
  const h = await fixture(t, { homeKind: 'mousecrew' }), calls = [];
  h.windows[0].homeIdentity = { id: 'home-one' };
  h.homeBridge.requestData = async (method, route, body) => {
    calls.push({ method, route, body });
    return { results: [{ inserted: true, id: 21, status: 'current', reviewReason: null, demoted: [] }] };
  };
  for (const dryRun of [true, false]) {
    const response = await h.request(IMPORT, { method: 'POST', body: { format: 'list', text: JSON.stringify([EXTERNAL_ENTRY]), dryRun } });
    assert.equal(response.status, 200);
    assert.deepEqual(calls.at(-1), { method: 'post', route: '/api/agent/home-one/memory/import', body: { items: [JSON_ENTRY], dryRun } });
  }
  assert.equal(h.rows(), 0);
});

test('导入世界书：两种形状都进库；很像的进待审、叫不出的进待审', async (t) => {
  const h = await fixture(t);
  h.library.write(SCOPE, [{ content: ENTRY, triggers: ['豆浆'] }], { source: 'hand' });
  const world = await (await h.request(IMPORT, { method: 'POST', body: { format: 'worldbook', text: WORLD_INFO } })).json();
  assert.deepEqual(world.counts, { inserted: 2, review: 1, duplicate: 0, rejected: 0, skipped: 3 });
  assert.deepEqual(world.results.map((result) => result.index), [0, 1], '结果是原条目索引，和 skipped 同一个索引');
  assert.deepEqual(world.results.map((result) => result.content), ['她喜欢加班后喝热豆浆。', '只有正则钥匙']);

  const similar = await (await h.request(IMPORT, {
    method: 'POST',
    body: { format: 'worldbook', text: CHARACTER_BOOK.replace('周末我们去了海边看日落。', '她喜欢在加班之后喝冰的豆浆。') },
  })).json();
  assert.equal(similar.results[0].status, 'review');
  assert.match(similar.results[0].reviewReason, /^similar:\d+$/);
  assert.deepEqual(similar.counts, { inserted: 1, review: 1, duplicate: 0, rejected: 0, skipped: 1 });

  const quiet = await (await h.request(IMPORT, {
    method: 'POST',
    body: { format: 'list', text: '- 她最近在学做面包，说发酵总是失败。 ⟨学习⟩⟨吃饭⟩' },
  })).json();
  assert.equal(quiet.results[0].status, 'review');
  assert.equal(quiet.results[0].reviewReason, 'not_callable');
  assert.deepEqual(quiet.counts, { inserted: 1, review: 1, duplicate: 0, rejected: 0, skipped: 0 });
});

test('导入：正文只回前 80 字，报错的码和人话照 866 那几个口子', async (t) => {
  const h = await fixture(t);
  const long = `她最近在学做面包，${'发酵总是失败，'.repeat(300)}`;
  const response = await h.request(IMPORT, { method: 'POST', body: { format: 'list', text: `- ${long} ⟨做面包⟩` } });
  const body = await response.json();
  assert.equal(body.results[0].result, 'rejected');
  assert.equal(body.results[0].code, 'too_long');
  assert.equal(Array.from(body.results[0].content).length, 80);

  h.archive.error = Object.assign(new Error('没切完'), { code: 'archive_not_ready' });
  const blocked = await h.request(IMPORT, { method: 'POST', body: { format: 'list', text: LIST } });
  assert.equal(blocked.status, 409);
  assert.equal((await blocked.json()).code, 'archive_not_ready');
  assert.equal(h.rows(), 0);
});

test('导入的 400 / 422 / 404：键和类型不对 400，认不出 422，超 2000 条 422，工作区不在 404', async (t) => {
  const h = await fixture(t);
  const bad = [
    [{ text: LIST }, 'format'],
    [{ format: 'list' }, 'text'],
    [{ format: 'list', text: LIST, extra: 1 }, 'extra'],
    [{ format: 'list', text: LIST, dryRun: 'yes' }, 'dryRun'],
    [{ format: 'sheet', text: LIST }, 'format'],
  ];
  for (const [body, label] of bad) {
    const response = await h.request(IMPORT, { method: 'POST', body });
    assert.equal(response.status, 400, label);
    assert.equal((await response.json()).code, 'invalid_request');
  }

  const unknown = await h.request(IMPORT, { method: 'POST', body: { format: 'worldbook', text: '不是 JSON' } });
  assert.equal(unknown.status, 422);
  assert.equal((await unknown.json()).code, 'unknown_format');

  const many = Array.from({ length: 2001 }, (_, index) => `- 第${index}条。 ⟨豆浆${index}⟩`).join('\n');
  const tooMany = await h.request(IMPORT, { method: 'POST', body: { format: 'list', text: many } });
  assert.equal(tooMany.status, 422);
  assert.equal((await tooMany.json()).code, 'too_many_items');
  assert.equal(h.rows(), 0);

  const manyEntries = await h.request(IMPORT, { method: 'POST', body: { format: 'list', text: JSON.stringify(Array.from({ length: 2001 }, () => ({ content: '豆浆' }))) } });
  assert.equal(manyEntries.status, 422); assert.equal((await manyEntries.json()).code, 'too_many_items');

  const nowhere = await h.request('/api/workspaces/nope/memory/import', { method: 'POST', body: { format: 'list', text: LIST } });
  assert.equal(nowhere.status, 404);
  assert.equal((await nowhere.json()).code, 'unknown_workspace');
});

test('导入两个口子的门：不带令牌 401、窗口令牌、设备钥匙和手机钥匙 403', async (t) => {
  const h = await fixture(t);
  for (const route of [PROMPT, IMPORT]) {
    const options = route === IMPORT ? { method: 'POST', body: { format: 'list', text: LIST } } : {};
    for (const token of [h.processToken, h.delegated, 'test-device-key']) {
      assert.equal((await h.request(route, { ...options, token })).status, 403, `${token} ${route}`);
    }
    assert.equal((await h.request(route, { ...options, token: '' })).status, 401, route);
    assert.equal((await h.request(route, { ...options, token: 'test-phone-key' })).status, 403, route);
  }
});
test('导入家连不上503、远端窗口409，dryRun一样，一条不写', async (t) => {
  const home = await fixture(t, { homeKind: 'mousecrew' });
  home.windows[0] = { ...home.windows[0], homeIdentity: { id: 'home-one' } };
  for (const dryRun of [true, false]) {
    const response = await home.request(IMPORT, { method: 'POST', body: { format: 'list', text: LIST, dryRun } });
    assert.equal(response.status, 503, `home dryRun=${dryRun}`);
    const body = await response.json();
    assert.equal(body.code, 'home_unreachable');
    assert.match(body.error, /家里的记忆库这次没连上/);
  }
  assert.equal(home.rows(), 0);

  const remote = await fixture(t);
  remote.windows[0] = { ...remote.windows[0], transport: 'ssh' };
  for (const dryRun of [true, false]) {
    const response = await remote.request(IMPORT, { method: 'POST', body: { format: 'list', text: LIST, dryRun } });
    assert.equal(response.status, 409, `remote dryRun=${dryRun}`);
    const body = await response.json();
    assert.equal(body.code, 'not_local');
    assert.match(body.error, /看不到这个工作区的记忆库/);
  }
  assert.equal(remote.rows(), 0);
});
