const BYTE_ORDER_MARK = 0xfeff;

module.exports = function exportText(bytes) {
  const text = bytes.toString('utf8');
  return text.charCodeAt(0) === BYTE_ORDER_MARK ? text.slice(1) : text;
};
