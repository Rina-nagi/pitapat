'use strict';

// 词表按 \r?\n 切、去首尾空白、跳过空行和 # 开头的行。Windows 上签出可能是 CRLF。
function parseWordList(text) {
  const words = [];
  for (const line of String(text ?? '').split(/\r?\n/)) {
    const word = line.trim();
    if (!word || word.startsWith('#')) continue;
    words.push(word);
  }
  return words;
}

module.exports = parseWordList;