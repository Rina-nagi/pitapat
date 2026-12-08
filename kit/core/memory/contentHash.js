'use strict';

const { createHash } = require('node:crypto');
const normalizeText = require('./normalizeText');

// 规范化后是空串（整条只有标点和空白）时退回原文，否则所有这样的条目都会撞成一个 hash。
function contentHash(content) {
  const normalized = normalizeText(content);
  return createHash('sha256').update(normalized || String(content ?? '').trim()).digest('hex');
}

module.exports = contentHash;