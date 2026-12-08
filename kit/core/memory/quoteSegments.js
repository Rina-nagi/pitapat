'use strict';

const normalizeText = require('./normalizeText');

const BREAK = /\s+\/\s+|……|\.\.\.|…/;
const MINIMUM_CHARACTERS = 4;
const DETAIL_LIMIT = 60;

// quote 用「 / 」（斜杠两边要有空白）「……」「...」「…」切段；裸斜杠不切，它在中文里常出现在
// 词里面，切了会把两条消息的半句拼起来当成对得上。规范化后够 4 个字的段要在（已规范化的）原话
// 库里逐字找得到。找不到的段回原文，每段最多 60 字。
function missingQuoteSegments(quote, normalizedCorpus) {
  const corpus = Array.isArray(normalizedCorpus) ? normalizedCorpus.join('\u0000') : '';
  const missing = [];
  for (const raw of String(quote ?? '').split(BREAK)) {
    const segment = raw.trim();
    const normalized = normalizeText(segment);
    if (Array.from(normalized).length < MINIMUM_CHARACTERS) continue;
    if (corpus.includes(normalized)) continue;
    missing.push(Array.from(segment).slice(0, DETAIL_LIMIT).join(''));
  }
  return missing;
}

module.exports = missingQuoteSegments;