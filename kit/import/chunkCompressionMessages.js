module.exports = function chunkCompressionMessages(messages, {
  keepFromIndex, contextWindow,
}) {
  if (!Number.isInteger(contextWindow) || contextWindow < 1) {
    throw new TypeError('contextWindow must be a positive integer');
  }
  if (!Number.isInteger(keepFromIndex) || keepFromIndex < 0 || keepFromIndex > messages.length) {
    throw new TypeError('keepFromIndex must be an index in messages');
  }

  const limit = contextWindow * 0.5;
  const chunks = [];
  let chunk = [];
  let tokens = 0;
  for (const message of messages.slice(0, keepFromIndex)) {
    if (chunk.length && tokens + message.estimatedTokens > limit) {
      chunks.push(chunk);
      chunk = [];
      tokens = 0;
    }
    chunk.push(message);
    tokens += message.estimatedTokens;
  }
  if (chunk.length) chunks.push(chunk);
  return chunks;
};
