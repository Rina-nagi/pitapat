const isObject = require('./isObject');

module.exports = function exportTime(value) {
  let raw = value;
  if (isObject(raw)) raw = isObject(raw.$date) ? Number(raw.$date.$numberLong) : raw.$date;
  if (typeof raw !== 'number' && typeof raw !== 'string') return null;
  const date = new Date(raw);
  return Number.isNaN(date.getTime()) ? null : date.toISOString();
};
