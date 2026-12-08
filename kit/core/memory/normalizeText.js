'use strict';

// 只留数字、字母、平假名/片假名和汉字，转小写。原话核对和正文查重共用这一份。
function normalizeText(value) {
  return String(value ?? '')
    .replace(/[^0-9a-zA-Z\u3040-\u30FF\u4E00-\u9FFF]/g, '')
    .toLowerCase();
}

module.exports = normalizeText;