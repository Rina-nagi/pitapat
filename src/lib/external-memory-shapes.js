'use strict';

// 工作区里那两份外部记忆库文件的一行到底合不合规：长度问 kit/core/memory/entryFieldError，
// 四个数问 kit/core/memory/bonusFields，其余照出厂 file-format.md 判。
// 坏行只回一句固定人话：⛔ 不把这一行的原文、也不把 JSON.parse 的报错带出去
// （链到钥匙的那种行会把原文带出来）。
const entryFieldError = require('../../kit/core/memory/entryFieldError');
const bonusFields = require('../../kit/core/memory/bonusFields');

const MAX_LINE = 64 * 1024;
const MESSAGE_MAX = 120;
const ENTRY_KEYS = new Set([
  'id', 'content', 'title', 'focus', 'type', 'happenedAt', 'quote', 'triggers', 'aliases',
  'antiTriggers', 'updatedAt', 'topics', 'confidence', 'valence', 'arousal', 'tension', 'links', 'extra',
]);
// 召回记录一轮：内置 memoryRecall.list 的那套键之外，App 自己只认 at / message / surfaced / blocked / window / error。
const RECALL_KEYS = new Set(['at', 'message', 'surfaced', 'blocked', 'window', 'error']);
const TEXT_FIELDS = ['title', 'focus', 'type', 'quote'];
const WORD_FIELDS = ['triggers', 'aliases', 'antiTriggers'];
const NUMBER_FIELDS = ['valence', 'arousal', 'tension', 'confidence'];
const text = (value) => (typeof value === 'string' ? value : null);
const wordList = (value) => (Array.isArray(value) && value.every((item) => typeof item === 'string') ? value : null);
const number = (value) => (typeof value === 'number' && Number.isFinite(value) ? value : null);
const instant = (value) => (typeof value === 'string' && !Number.isNaN(Date.parse(value)) ? value : null);
const object = (value) => (value && typeof value === 'object' && !Array.isArray(value) ? value : null);

const tooLong = '这一行超过 64 KiB。';
const notJson = '这一行不是 JSON。';
const notObject = '这一行不是 JSON 对象。';
const unknownKey = '这一行有格式外的字段。';
const emptyLine = '这一行是空的。';

function parseLine(text) {
  if (Buffer.byteLength(text, 'utf8') > MAX_LINE) return { why: tooLong };
  if (!text.trim()) return { why: emptyLine };
  let value;
  try {
    value = JSON.parse(text);
  } catch {
    return { why: notJson };
  }
  const row = object(value);
  return row ? { row } : { why: notObject };
}

function entryProblem(row) {
  for (const key of Object.keys(row)) if (!ENTRY_KEYS.has(key)) return unknownKey;
  if (typeof row.id !== 'string' || !row.id.trim()) return '这一行缺 id 或 id 不是文本。';
  const fields = entryFieldError({
    content: row.content, title: row.title, focus: row.focus, type: row.type,
    quote: row.quote, happenedAt: row.happenedAt,
  });
  if (fields) {
    return fields.code === 'content_required' && fields.field === 'content'
      ? 'content 缺或为空。' : '有一栏的字数或类型不对。';
  }
  for (const field of TEXT_FIELDS) if (row[field] !== undefined && text(row[field]) === null) return '有字段不是文本。';
  for (const field of WORD_FIELDS) if (row[field] !== undefined && !wordList(row[field])) return `${field} 要是字符串数组。`;
  if (row.updatedAt !== undefined && instant(row.updatedAt) === null) return 'updatedAt 不是时间。';
  if (row.topics !== undefined && !wordList(row.topics)) return 'topics 要是字符串数组。';
  const numbers = {};
  for (const field of NUMBER_FIELDS) if (row[field] !== undefined) numbers[field] = row[field];
  if (bonusFields(numbers).error) return '有加成字段不在范围里。';
  if (row.links !== undefined) {
    const links = Array.isArray(row.links) ? row.links : null;
    if (!links || !links.every((link) => object(link) && typeof link.to === 'string' && typeof link.why === 'string')) {
      return 'links 形状不对。';
    }
  }
  if (row.extra !== undefined && !object(row.extra)) return 'extra 不是对象。';
  return null;
}

function entryOf(row) {
  const entry = {
    id: row.id,
    content: row.content,
    title: text(row.title),
    focus: text(row.focus),
    happenedAt: text(row.happenedAt),
    type: text(row.type),
    quote: text(row.quote),
    updatedAt: instant(row.updatedAt),
    triggers: wordList(row.triggers) ?? [],
    aliases: wordList(row.aliases) ?? [],
    antiTriggers: wordList(row.antiTriggers) ?? [],
    topics: wordList(row.topics) ?? [],
    valence: number(row.valence),
    arousal: number(row.arousal),
    tension: number(row.tension),
    confidence: number(row.confidence),
    links: Array.isArray(row.links) ? row.links.map((link) => ({ ...link })) : [],
  };
  return entry;
}

function entryLine(line) {
  const parsed = parseLine(line);
  if (parsed.why) return { why: parsed.why };
  const problem = entryProblem(parsed.row);
  return problem ? { why: problem } : { entry: entryOf(parsed.row) };
}

function recallProblem(row) {
  for (const key of Object.keys(row)) if (!RECALL_KEYS.has(key)) return unknownKey;
  if (instant(row.at) === null) return 'at 缺或不是时间。';
  if (typeof row.message !== 'string' || Array.from(row.message).length > MESSAGE_MAX) return 'message 缺或超过 120 字。';
  if (!Array.isArray(row.surfaced) || !row.surfaced.every((item) => object(item) && typeof item.id === 'string')) {
    return 'surfaced 缺或形状不对。';
  }
  if (row.blocked !== undefined
    && (!Array.isArray(row.blocked)
      || !row.blocked.every((item) => object(item) && typeof item.id === 'string' && typeof item.reason === 'string'))) {
    return 'blocked 形状不对。';
  }
  if (row.error !== undefined && typeof row.error !== 'string') return 'error 不是文本。';
  if (row.error && row.surfaced.length) return '出错了 surfaced 却不是空。';
  return null;
}

function recallOf(row) {
  const why = (item) => (typeof item.why === 'string' ? item.why : null);
  const score = (item) => (typeof item.score === 'number' && Number.isFinite(item.score) ? item.score : null);
  return {
    at: row.at,
    message: row.message,
    window: text(row.window),
    error: typeof row.error === 'string' && row.error ? row.error : null,
    surfaced: row.surfaced.map((item) => ({ id: item.id, title: text(item.title), why: why(item), score: score(item) })),
    blocked: Array.isArray(row.blocked)
      ? row.blocked.map((item) => ({ id: item.id, why: item.reason }))
      : [],
  };
}

function recallLine(line) {
  const parsed = parseLine(line);
  if (parsed.why) return { why: parsed.why };
  const problem = recallProblem(parsed.row);
  return problem ? { why: problem } : { round: recallOf(parsed.row) };
}

module.exports = { entryLine, recallLine };