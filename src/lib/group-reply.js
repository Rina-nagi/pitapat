function isSilentGroupReply(value) {
  return String(value || '').replace(/^[\s\p{P}\p{Sm}\p{Sk}]+|[\s\p{P}\p{Sm}\p{Sk}]+$/gu, '') === '不回群';
}

module.exports = { isSilentGroupReply };
