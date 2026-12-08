'use strict';

// 酒馆世界书：SillyTavern world info（entries 是按 uid 的对象）和角色卡里的 character_book
// （entries 是数组）。钥匙、补充钥匙、备注/名字、正文对到 866 的四样；读不懂就抛 unknown_format。

const REGEX_KEY = /^\/.*\/$/;
// 一条世界书记录至少得带这里面的一样；只有 id / text 那是别的格式。
const RECORD_FIELDS = ['content', 'key', 'keys', 'keysecondary', 'secondary_keys',
  'comment', 'name', 'disable', 'enabled'];

function failure(code, message) {
  return Object.assign(new Error(message), { code });
}

const asWords = (value) => (Array.isArray(value) ? value : typeof value === 'string' ? [value] : [])
  .filter((word) => typeof word === 'string')
  .map((word) => word.trim())
  .filter(Boolean);

const text = (value) => (typeof value === 'string' ? value.trim() : '');

function bookOf(parsed) {
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
  const card = parsed.data && typeof parsed.data === 'object' ? parsed.data.character_book : undefined;
  for (const candidate of [card, parsed.character_book, parsed]) {
    if (!candidate || typeof candidate !== 'object' || Array.isArray(candidate)) continue;
    if (Array.isArray(candidate.entries)) return candidate;
    // 清单那种「一行一条」的 entries 也是数组；世界书的 entries 是按 uid 的对象。
    if (candidate.entries && typeof candidate.entries === 'object') return candidate;
  }
  return null;
}

function parseWorldbook(source) {
  let parsed;
  try {
    parsed = JSON.parse(String(source === undefined || source === null ? '' : source));
  } catch {
    throw failure('unknown_format', '这份文件读不出 JSON。');
  }
  const book = bookOf(parsed);
  if (!book) throw failure('unknown_format', '认不出这份世界书。');

  const list = Array.isArray(book.entries) ? book.entries : Object.values(book.entries);
  // 两种记录形状里，每一条都得是对象、且带世界书的字段；出现数字 / 数组 / 只有 id 和 text
  // 这类别的格式，整份就不像世界书。
  const foreign = list.some((entry) => !entry || typeof entry !== 'object' || Array.isArray(entry)
    || !RECORD_FIELDS.some((field) => field in entry));
  if (foreign) throw failure('unknown_format', '认不出这份世界书。');
  const items = [];
  const indexes = [];
  const skipped = [];
  list.forEach((entry, index) => {
    if (entry.disable === true || entry.enabled === false) {
      skipped.push({ index, reason: 'disabled' });
      return;
    }
    const content = text(entry.content);
    if (content === '') {
      skipped.push({ index, reason: 'empty' });
      return;
    }
    // 正则钥匙滤掉、计数；留着的词和条目照下去，叫不叫得出交给 866 判。
    const keys = asWords(entry.keys !== undefined ? entry.keys : entry.key);
    const aliases = asWords(entry.secondary_keys !== undefined ? entry.secondary_keys : entry.keysecondary);
    const triggers = keys.filter((key) => !REGEX_KEY.test(key));
    const kept = aliases.filter((key) => !REGEX_KEY.test(key));
    if (triggers.length !== keys.length || kept.length !== aliases.length) {
      skipped.push({ index, reason: 'regex_key' });
    }
    const title = text(entry.comment) || text(entry.name) || null;
    items.push({ content, triggers, aliases: kept, title });
    indexes.push(index);
  });
  return { items, indexes, skipped };
}

module.exports = parseWorldbook;