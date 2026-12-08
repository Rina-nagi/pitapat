'use strict';

const HAS_CJK = /[\u3040-\u30FF\u4E00-\u9FFF]/;
const PURE_ALPHANUMERIC = /^[0-9a-zA-Z]+$/;
const HAN_CHARACTERS = 6;
const ALNUM_CHARACTERS = 12;

// 长别名：含汉字或假名的 ≥6 个字；纯字母数字的 ≥12 个字（纯英文 6 个字母太容易撞）。
// 召回那张的「长别名直达」也用这一份，⛔ 各写一份。
function isLongAlias(word) {
  const value = String(word ?? '');
  const characters = Array.from(value).length;
  if (HAS_CJK.test(value)) return characters >= HAN_CHARACTERS;
  if (PURE_ALPHANUMERIC.test(value)) return characters >= ALNUM_CHARACTERS;
  return false;
}

module.exports = isLongAlias;