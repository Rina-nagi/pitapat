'use strict';

const normalizeText = require('./normalizeText');

const MINIMUM_FRAGMENTS = 4;

function fragmentsOf(content) {
  const characters = Array.from(normalizeText(content));
  const fragments = new Set();
  for (let index = 0; index + 1 < characters.length; index += 1) {
    fragments.add(characters[index] + characters[index + 1]);
  }
  return fragments;
}

// 规范化正文的两字片段 Dice；任一边不足 4 个片段就不比（回 null）。
function dice(first, second) {
  const left = fragmentsOf(first);
  const right = fragmentsOf(second);
  if (left.size < MINIMUM_FRAGMENTS || right.size < MINIMUM_FRAGMENTS) return null;
  let shared = 0;
  for (const fragment of left) if (right.has(fragment)) shared += 1;
  return (2 * shared) / (left.size + right.size);
}

module.exports = dice;