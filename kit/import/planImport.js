module.exports = function planImport(messages, { contextWindow }) {
  if (!Number.isInteger(contextWindow) || contextWindow < 1) {
    throw new TypeError('contextWindow must be a positive integer');
  }

  const estimatedTokens = messages.reduce((total, message) => total + message.estimatedTokens, 0);
  if (estimatedTokens <= contextWindow * 0.8) {
    return {
      fits: true,
      estimatedTokens,
      keepFromIndex: 0,
      keepCount: messages.length,
      compressCount: 0,
    };
  }

  let keepFromIndex = Math.max(0, messages.length - 1);
  let keptTokens = messages[keepFromIndex]?.estimatedTokens || 0;
  while (keepFromIndex > 0
      && keptTokens + messages[keepFromIndex - 1].estimatedTokens <= contextWindow * 0.5) {
    keepFromIndex -= 1;
    keptTokens += messages[keepFromIndex].estimatedTokens;
  }
  return {
    fits: false,
    estimatedTokens,
    keepFromIndex,
    keepCount: messages.length - keepFromIndex,
    compressCount: keepFromIndex,
  };
};
