'use strict';

const HAS_CJK = /[\u3040-\u30FF\u4E00-\u9FFF]/;
const PURE_ALPHANUMERIC = /^[0-9a-zA-Z]+$/;
const MINIMUM_CHARACTERS = 2;
const MAX_KEYS_PER_COLUMN = 20;
const TRIGGER_HAN_LIMIT = 4;
const TRIGGER_ALNUM_LIMIT = 12;

const chatRatio = require('./chatRatio');

const lengthOf = (value) => Array.from(value).length;

// 去空白、去空、同一栏不分大小写去重；非文本的项跳过（调用方负责先挡类型）。
function cleanColumn(list) {
  const words = [];
  const seen = new Set();
  for (const raw of Array.isArray(list) ? list : []) {
    if (typeof raw !== 'string') continue;
    const word = raw.replace(/\s+/g, '');
    if (!word) continue;
    const key = word.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    words.push(word);
  }
  return words;
}

function tooLong(word) {
  const characters = lengthOf(word);
  if (HAS_CJK.test(word)) return characters > TRIGGER_HAN_LIMIT;
  if (PURE_ALPHANUMERIC.test(word)) return characters > TRIGGER_ALNUM_LIMIT;
  return false;
}

// 触发词体检：较短的、常用词、她聊天里出现比例过高的降成别名；一栏超过 20 个整条拒。
// 别名可以长、可以是常用词的一部分，anti 是排除词——这三条降级只对 triggers 用。
function triageKeys({ fields, commonWords, chat }) {
  const aliases = cleanColumn(fields?.aliases).filter((word) => lengthOf(word) >= MINIMUM_CHARACTERS);
  const antiTriggers = cleanColumn(fields?.antiTriggers).filter((word) => lengthOf(word) >= MINIMUM_CHARACTERS);
  const aliasKeys = new Set(aliases.map((word) => word.toLowerCase()));
  const common = commonWords && typeof commonWords.has === 'function'
    ? commonWords
    : new Set((Array.isArray(commonWords) ? commonWords : []).map((word) => String(word).toLowerCase()));
  const ratio = chatRatio(chat);

  const triggers = [];
  const demoted = [];
  const demote = (word, reason, extra = {}) => {
    demoted.push({ word, reason, ...extra });
    if (!aliasKeys.has(word.toLowerCase())) {
      aliases.push(word);
      aliasKeys.add(word.toLowerCase());
    }
  };

  for (const word of cleanColumn(fields?.triggers)) {
    if (lengthOf(word) < MINIMUM_CHARACTERS) {
      demoted.push({ word, reason: 'too_short' });
      continue;
    }
    if (tooLong(word)) {
      demote(word, 'too_long');
      continue;
    }
    if (common.has(word.toLowerCase())) {
      demote(word, 'common_word');
      continue;
    }
    if (ratio.overLimit(word)) {
      demote(word, 'common_in_chat', { ratio: ratio.share(word) });
      continue;
    }
    triggers.push(word);
  }

  for (const [column, words] of [['triggers', triggers], ['aliases', aliases], ['antiTriggers', antiTriggers]]) {
    if (words.length > MAX_KEYS_PER_COLUMN) return { ok: false, code: 'too_many_keys', column };
  }
  return { ok: true, triggers, aliases, antiTriggers, demoted };
}

module.exports = triageKeys;