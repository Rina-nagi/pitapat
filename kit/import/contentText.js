const isObject = require('./isObject');

module.exports = function contentText(value) {
  if (typeof value === 'string') return value;
  if (Array.isArray(value)) return value.map(contentText).filter((text) => text.length > 0).join('\n\n');
  if (!isObject(value)) return '';
  if (typeof value.text === 'string') return value.text;
  return Array.isArray(value.parts) ? contentText(value.parts) : '';
};
