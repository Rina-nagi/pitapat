'use strict';

const LIMITS = {
  content: [1, 2000],
  title: [0, 60],
  focus: [0, 60],
  type: [0, 60],
  quote: [0, 500],
  happenedAt: [0, 40],
};

const RAW_FIELDS = new Set(['happenedAt']);

// 字段长度一律按码点数；日期按原输入算（能原样存回），别的去首尾空白后算。
// 回第一个不合规的字段，全都合规回 null。
function entryFieldError(fields) {
  for (const [field, [minimum, maximum]] of Object.entries(LIMITS)) {
    const value = fields?.[field];
    if (value === undefined || value === null) {
      if (field === 'content') return { code: 'content_required', field };
      continue;
    }
    if (typeof value !== 'string') return { code: 'invalid_field', field };
    const characters = Array.from(RAW_FIELDS.has(field) ? value : value.trim()).length;
    if (characters < minimum) return { code: 'content_required', field };
    if (characters > maximum) return { code: 'too_long', field };
  }
  return null;
}

module.exports = entryFieldError;