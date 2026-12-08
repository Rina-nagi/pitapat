'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const normalizeText = require('../kit/core/memory/normalizeText');
const contentHash = require('../kit/core/memory/contentHash');
const missingQuoteSegments = require('../kit/core/memory/quoteSegments');
const parseWordList = require('../kit/core/memory/parseWordList');
const triageKeys = require('../kit/core/memory/triageKeys');
const isCallable = require('../kit/core/memory/isCallable');
const isLongAlias = require('../kit/core/memory/isLongAlias');
const dice = require('../kit/core/memory/dice');
const entryFieldError = require('../kit/core/memory/entryFieldError');

const chatOf = (total, matching) => ({
  total,
  texts: Array.from({ length: total }, (_, index) => (index < matching ? '我们去喝咖啡' : '今天没什么事')),
});

test('规范化只留数字、字母、假名和汉字，并转小写', () => {
  assert.equal(normalizeText('「Hello, 世界！」😀 わかる'), 'hello世界わかる');
  assert.equal(normalizeText('  '), '');
  assert.equal(normalizeText(null), '');
});

test('正文 hash 看规范化后的正文；规范化后为空才退回首尾空白后的原文', () => {
  assert.equal(contentHash('（今天）好开心！'), contentHash('今天好开心'));
  assert.notEqual(contentHash('今天好开心'), contentHash('今天不太开心'));
  assert.notEqual(contentHash('！！！'), contentHash('？？？'));
  assert.equal(contentHash('  ！  '), contentHash('！'), '规范化后为空，退回的是首尾空白后的原文');
});

test('原话切段：只核对规范化后 4 个字以上的段，找不到的回原文，每段最多 60 字', () => {
  const corpus = [normalizeText('昨天我们去看了海，风很大。今天她说想你了。')];
  assert.deepEqual(missingQuoteSegments('昨天我们去看了海 / 今天她说想你了', corpus), []);
  assert.deepEqual(missingQuoteSegments('昨天我们去看了海……今天她说想你了', corpus), []);
  assert.deepEqual(missingQuoteSegments('昨天我们去看了海...今天她说想你了', corpus), []);
  const missing = missingQuoteSegments('昨天我们去看了海 / 今天她说了别的', corpus);
  assert.deepEqual(missing, ['今天她说了别的']);
  assert.deepEqual(missingQuoteSegments('海 / 想', corpus), [], '不够 4 个字的段不核');
  const long = missingQuoteSegments('甲'.repeat(80), corpus);
  assert.equal(Array.from(long[0]).length, 60);
});

test('原话切段：分隔符要斜杠两边有空白，裸斜杠不切', () => {
  const corpus = [normalizeText('昨天我们去看了海'), normalizeText('今天她说想你了')];
  assert.deepEqual(missingQuoteSegments('昨天我们去看了海 / 今天她说想你了', corpus), []);
  assert.deepEqual(missingQuoteSegments('昨天我们去看了海/今天她说想你了', corpus),
    ['昨天我们去看了海/今天她说想你了'], '裸斜杠不是分隔符，拼起来那段库里找不到');
});

test('词表按行读：CRLF、首尾空白、空行和 # 行都不算词', () => {
  assert.deepEqual(parseWordList('# 注释\r\n\r\n 学习 \r\n学习\n'), ['学习', '学习']);
  assert.deepEqual(parseWordList(''), []);
});

test('触发词体检：去空白/去空/同栏不分大小写去重', () => {
  const result = triageKeys({
    fields: { triggers: [' Machine ', 'machine', '', '   ', '机器 学习'], aliases: ['Mac', 'mac'], antiTriggers: ['不要'] },
    commonWords: [],
    chat: { total: 0, texts: [] },
  });
  assert.equal(result.ok, true);
  assert.deepEqual(result.triggers, ['Machine', '机器学习']);
  assert.deepEqual(result.aliases, ['Mac']);
  assert.deepEqual(result.antiTriggers, ['不要']);
});

test('触发词体检：短于 2 个字的丢掉，太长（汉字/假名 >4、纯字母数字 >12）降成别名', () => {
  const result = triageKeys({
    fields: {
      triggers: ['猫', '学习', '学习方法', 'machine learning', 'abcdefghijkl', 'abcdefghijklm', '五十音ごじゅうおん'],
      aliases: ['长别名可以很长很长'],
      antiTriggers: [],
    },
    commonWords: [],
    chat: { total: 0, texts: [] },
  });
  assert.deepEqual(result.triggers, ['学习', '学习方法', 'abcdefghijkl']);
  assert.deepEqual(result.aliases, ['长别名可以很长很长', 'machinelearning', 'abcdefghijklm', '五十音ごじゅうおん']);
  assert.deepEqual(result.demoted.map((item) => [item.word, item.reason]), [
    ['猫', 'too_short'],
    ['machinelearning', 'too_long'],
    ['abcdefghijklm', 'too_long'],
    ['五十音ごじゅうおん', 'too_long'],
  ]);
});

test('触发词体检：常用词降成别名；别名栏里的常用词本身不动', () => {
  const result = triageKeys({
    fields: { triggers: ['学习', '面试'], aliases: ['吃饭'], antiTriggers: [] },
    commonWords: new Set(['学习', '吃饭']),
    chat: { total: 0, texts: [] },
  });
  assert.deepEqual(result.triggers, ['面试']);
  assert.deepEqual(result.aliases, ['吃饭', '学习']);
  assert.deepEqual(result.demoted, [{ word: '学习', reason: 'common_word' }]);
});

test('触发词体检：说得多不多要满 3000 句才看，且比例要真的超过 0.3%', () => {
  const under = triageKeys({ fields: { triggers: ['咖啡'], aliases: [], antiTriggers: [] },
    commonWords: [], chat: chatOf(2999, 20) });
  assert.deepEqual(under.triggers, ['咖啡'], '不满 3000 句不算比例');

  const boundary = triageKeys({ fields: { triggers: ['咖啡'], aliases: [], antiTriggers: [] },
    commonWords: [], chat: chatOf(3000, 9) });
  assert.deepEqual(boundary.triggers, ['咖啡'], '9/3000 = 0.3%，不高于 0.3%');

  const over = triageKeys({ fields: { triggers: ['咖啡'], aliases: [], antiTriggers: [] },
    commonWords: [], chat: chatOf(3000, 10) });
  assert.deepEqual(over.triggers, []);
  assert.equal(over.demoted.length, 1);
  assert.equal(over.demoted[0].reason, 'common_in_chat');
  assert.equal(over.demoted[0].ratio, 10 / 3000);
});

test('触发词体检：任何一栏超过 20 个整条拒，降级加的别名也算进去', () => {
  const many = Array.from({ length: 21 }, (_, index) => `学习${index}`);
  const rejected = triageKeys({ fields: { triggers: many, aliases: [], antiTriggers: [] }, commonWords: [], chat: { total: 0, texts: [] } });
  assert.equal(rejected.ok, false);
  assert.equal(rejected.code, 'too_many_keys');
  assert.equal(rejected.column, 'triggers');

  const anti = triageKeys({ fields: { triggers: ['学习'], aliases: [], antiTriggers: Array.from({ length: 21 }, (_, index) => `词${index}`) }, commonWords: [], chat: { total: 0, texts: [] } });
  assert.equal(anti.ok, false);
  assert.equal(anti.column, 'antiTriggers');

  const demotedOverflow = triageKeys({
    fields: { triggers: Array.from({ length: 20 }, (_, index) => `学习${index}`), aliases: ['另一个'], antiTriggers: [] },
    commonWords: new Set(Array.from({ length: 20 }, (_, index) => `学习${index}`)),
    chat: { total: 0, texts: [] },
  });
  assert.equal(demotedOverflow.ok, false);
  assert.equal(demotedOverflow.column, 'aliases');
});

test('长别名：含汉字/假名 ≥6 个字，纯字母数字 ≥12 个字，别的写法不算', () => {
  assert.equal(isLongAlias('她加班到很晚'), true);
  assert.equal(isLongAlias('ごじゅうおん'), true);
  assert.equal(isLongAlias('她加班很晚'), false);
  assert.equal(isLongAlias('abcdefghijkl'), true);
  assert.equal(isLongAlias('abcdef'), false);
  assert.equal(isLongAlias('机器abc'), false);
});

test('叫得出：至少一个触发词，或者一个长别名', () => {
  assert.equal(isCallable({ triggers: ['学习'], aliases: [] }), true);
  assert.equal(isCallable({ triggers: [], aliases: ['她加班到很晚'] }), true);
  assert.equal(isCallable({ triggers: [], aliases: ['abcdefghijkl'] }), true);
  assert.equal(isCallable({ triggers: [], aliases: ['abcdef'] }), false);
  assert.equal(isCallable({ triggers: [], aliases: ['加班'] }), false);
  assert.equal(isCallable({ triggers: [], aliases: [] }), false);
});

test('两字片段 Dice：两边都够 4 个片段才比，够才回系数', () => {
  assert.equal(dice('今天', '今天好'), null, '片段不够不比');
  assert.equal(dice('今天天气很好', '今天天气很好'), 1);
  assert.equal(dice('abcdef', 'abcxyz'), 0.4);
  assert.ok(dice('她今天加班到很晚才回家', '她今天加班到很晚才回来') >= 0.6);
  assert.ok(dice('她今天加班到很晚才回家', '周末去海边看了日落') < 0.6);
});

test('字段长度：content 必填、去首尾空白后 1～2000 字；别的字段按上限；码点数', () => {
  assert.equal(entryFieldError({ content: '好' }), null);
  assert.equal(entryFieldError({ content: '   ' }).code, 'content_required');
  assert.equal(entryFieldError({ content: '字'.repeat(2000) }), null);
  assert.deepEqual(entryFieldError({ content: '字'.repeat(2001) }), { code: 'too_long', field: 'content' });
  assert.deepEqual(entryFieldError({ content: '好', title: '字'.repeat(61) }), { code: 'too_long', field: 'title' });
  assert.deepEqual(entryFieldError({ content: '好', quote: '字'.repeat(501) }), { code: 'too_long', field: 'quote' });
  assert.deepEqual(entryFieldError({ content: '好', happenedAt: '字'.repeat(41) }), { code: 'too_long', field: 'happenedAt' });
  assert.equal(entryFieldError({ content: '好', happenedAt: ` 2026-11-01 ` }), null, '日期按原输入算，首尾空白不算没写');
  assert.deepEqual(entryFieldError({ content: '好', happenedAt: `${' '.repeat(40)}字` }),
    { code: 'too_long', field: 'happenedAt' }, '40 个空格加 1 个字是 41 个码点');
  assert.equal(entryFieldError({ content: '😀'.repeat(2000) }), null);
  assert.equal(entryFieldError({ content: '好', title: null, quote: null }), null);
  assert.deepEqual(entryFieldError({ content: '好', type: 7 }), { code: 'invalid_field', field: 'type' });
});