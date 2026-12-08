module.exports = function estimateMessageTokens(text) {
  return Math.ceil(Buffer.byteLength(text, 'utf8') / 3);
};
