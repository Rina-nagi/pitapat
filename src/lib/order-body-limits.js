'use strict';

const LIMITS = Object.freeze({ 留言: 600, 交审: 1500, 退回: 1000, 通过: 600 });

const segmenter = new Intl.Segmenter('zh', { granularity: 'grapheme' });

function bodyLength(text) {
  const trimmed = String(text ?? '').trim();
  let count = 0;
  for (const _ of segmenter.segment(trimmed)) count += 1;
  return count;
}

function archiveHint(orderId) {
  return `长的日志、报告、证据原文放进 ~/order-archive/${orderId}/，单上只写结论和要谁做什么`;
}

function overLimit(kind, text, orderId) {
  const max = LIMITS[kind];
  const length = bodyLength(text);
  if (max === undefined || length <= max) return null;
  return { error: `${kind}太长了（${length} 字，上限 ${max}）：${archiveHint(orderId)}`, kind, max, length };
}

function transitionKind(from, to) {
  if (to === 'submitted') return '交审';
  if (to === 'rejected' && ['submitted', 'auditing', 'accepted'].includes(from)) return '退回';
  if (from === 'auditing' && to === 'accepted') return '通过';
  return null;
}

module.exports = { LIMITS, bodyLength, overLimit, transitionKind };