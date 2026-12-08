'use strict';

function orderReferencePattern(prefixes) {
  const prefix = prefixes?.length ? `(?:${prefixes.join('|')})` : '[A-Z]{2,5}';
  return `${prefix}-\\d+`;
}

orderReferencePattern.words = prefixes => `\\b${orderReferencePattern(prefixes)}\\b`;
module.exports = orderReferencePattern;
