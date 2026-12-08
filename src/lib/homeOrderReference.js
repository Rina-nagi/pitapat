// The order a home message points at, read only from what the home sent. One rule
// for both readings below: every source that mentions the field has to agree, and
// the agreed value has to look like that field.
const orderReferencePattern = require('./order-reference-pattern');
const ORDER_ID = new RegExp(`^${orderReferencePattern()}$`);
const ID_FIELDS = ['order_id', 'orderId'];

function pick(message, names, { numeric = false, upper = false } = {}) {
  let metadata = message?.metadata;
  if (typeof metadata === 'string') {
    try { metadata = JSON.parse(metadata); } catch { metadata = {}; }
  }
  const values = [message, metadata].flatMap(source => source && typeof source === 'object'
    ? names.filter(name => source[name] !== undefined).map(name => source[name]) : []);
  if (!values.length || values.some(value => typeof value !== 'string' && !(numeric && typeof value === 'number'))) return null;
  const normalized = values.map(value => upper ? String(value).trim().toUpperCase() : String(value).trim());
  return new Set(normalized).size === 1 ? normalized[0] : null;
}

function resolve(message, names, pattern, options) {
  const value = pick(message, names, options);
  return value !== null && pattern.test(value) ? value : null;
}

module.exports = function homeOrderReference(message, orderPrefixes = []) {
  const orderPattern = orderPrefixes.length ? orderReferencePattern(orderPrefixes) : null;
  const id = orderPattern ? resolve(message, ID_FIELDS, new RegExp(`^${orderPattern}$`), { upper: true }) : null;
  const revision = resolve(message, ['revision', 'audit_revision'], /^[1-9]\d*$/, { numeric: true });
  const kind = resolve(message, ['orderKind', 'order_kind', 'kind'], /^[a-z][a-z0-9-]*$/);
  const mentions = orderPattern ? [...new Set([...(id ? [id] : []), ...(String(message?.content || '').toUpperCase().match(new RegExp(orderReferencePattern.words(orderPrefixes), 'g')) || [])])] : [];
  return { id, revision, kind, mentions };
};

// An order number the prefix table here does not cover yet — the shape a real
// order number has, so the caller may read the table once more and look again.
module.exports.rawOrderId = message => resolve(message, ID_FIELDS, ORDER_ID, { upper: true });
