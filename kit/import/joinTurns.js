const estimateMessageTokens = require('./estimateMessageTokens');

module.exports = function joinTurns(turns) {
  const joined = [];
  for (const { role, text, timestamp } of turns) {
    if (!text.trim()) continue;
    const previous = joined[joined.length - 1];
    if (previous && previous.role === role) previous.text += `\n\n${text}`;
    else joined.push({ role, text, timestamp });
  }
  return joined.map((message) => ({ ...message, estimatedTokens: estimateMessageTokens(message.text) }));
};
