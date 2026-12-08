'use strict';

const isLongAlias = require('./isLongAlias');

// 体检后还剩至少一个触发词，或有一个长别名（那个判断只放在 isLongAlias.js），才叫得出这条记忆。
function isCallable({ triggers, aliases }) {
  if ((Array.isArray(triggers) ? triggers : []).length > 0) return true;
  return (Array.isArray(aliases) ? aliases : []).some(isLongAlias);
}

module.exports = isCallable;